import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { DiffSourceResult, WsEnvelope } from "../../packages/shared/src/index.js";
import { startDaemon } from "../../packages/server/src/index.js";
import type { RoomRecord } from "../../packages/server/src/storage/store.js";
import { configureTestRoom, installShortTaskTeam, runTaskPeer } from "./short-task-peer.js";

const run = promisify(execFile);
const peerFlag = "--live-diff-watch-peer";

interface DiffInvalidatedPayload {
  mandateEpoch: number;
  unavailable?: true;
}

interface SocketView {
  socket: WebSocket;
  events: WsEnvelope[];
}

function invalidations(events: WsEnvelope[]): WsEnvelope<DiffInvalidatedPayload>[] {
  return events.filter((event): event is WsEnvelope<DiffInvalidatedPayload> => event.type === "diff.invalidated");
}

async function waitForFile(path: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    assert(Date.now() < deadline, "Timed out waiting for " + path);
    await delay(20);
  }
}

async function runPeer(): Promise<void> {
  const control = process.argv[3]!;
  await runTaskPeer(async (cwd) => {
    await writeFile(join(cwd, "peer-started.txt"), "started\n");
    await writeFile(join(control, "ready"), String(Date.now()));
    process.chdir(control);
    await waitForFile(join(control, "release"));
    return "Held the live coding window";
  });
}

async function until<T>(label: string, check: () => T | undefined | Promise<T | undefined>, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await check();
    if (result !== undefined) return result;
    assert(Date.now() < deadline, "Timed out waiting for " + label);
    await delay(25);
  }
}

async function verify(): Promise<void> {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "myharness-live-diff-")));
  const repo = join(scratch, "repo");
  const control = join(scratch, "control");
  const git = (...args: string[]) => run("git", args, { cwd: repo, windowsHide: true });
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  const sockets: WebSocket[] = [];
  const watcherCount = () => process.getActiveResourcesInfo().filter((name) => /FSEvent|Watcher/i.test(name)).length;

  async function request<T>(path: string, status = 200, method = "GET", body?: object): Promise<T> {
    const response = await fetch(daemon!.url + path, {
      method,
      signal: AbortSignal.timeout(10_000),
      ...(body !== undefined && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
    const raw = await response.text();
    assert.equal(response.status, status, `${method} ${path}: ${raw.slice(0, 650)}`);
    return JSON.parse(raw) as T;
  }

  async function connectRoom(roomId: string): Promise<SocketView> {
    const target = new URL("/ws?roomId=" + encodeURIComponent(roomId), daemon!.url);
    target.protocol = "ws:";
    const socket = new WebSocket(target);
    sockets.push(socket);
    const events: WsEnvelope[] = [];
    socket.addEventListener("message", ({ data }) => events.push(JSON.parse(String(data)) as WsEnvelope));
    await once(socket, "open", { signal: AbortSignal.timeout(5000) });
    await until("initial room state", () => events.find((event) => event.type === "room.state_changed"));
    return { socket, events };
  }

  function sendWatch(view: SocketView, enabled: boolean, extra: Record<string, unknown> = {}): void {
    view.socket.send(JSON.stringify({ type: "diff.watch", enabled, ...extra }));
  }

  function assertInvalidation(frame: WsEnvelope, roomId: string, epoch: number, unavailable = false): void {
    assert.equal(frame.type, "diff.invalidated");
    assert.equal(frame.roomId, roomId);
    assert.equal(frame.seq, 0);
    assert.equal(typeof frame.ts, "number");
    const payload = frame.payload as DiffInvalidatedPayload;
    assert.equal(payload.mandateEpoch, epoch);
    assert.equal(payload.unavailable, unavailable ? true : undefined);
  }

  async function waitInvalidation(view: SocketView, previous: number, label: string, roomId: string, epoch: number) {
    const frame = await until(label, () => invalidations(view.events)[previous], 10_000);
    assertInvalidation(frame, roomId, epoch);
    return frame;
  }

  async function waitUnavailable(view: SocketView, previous: number, label: string, roomId: string, epoch: number) {
    const frame = await until(label, () => invalidations(view.events).slice(previous)
      .find((candidate) => (candidate.payload as DiffInvalidatedPayload).unavailable === true), 10_000);
    assertInvalidation(frame, roomId, epoch, true);
    return frame;
  }

  try {
    await mkdir(repo);
    await mkdir(control);
    await git("init", "--initial-branch=main", "--template=");
    await git("config", "user.name", "Fixture");
    await git("config", "user.email", "fixture@example.invalid");
    await writeFile(join(repo, "tracked.txt"), "original\n");
    await git("add", "--", "tracked.txt");
    await git("-c", "commit.gpgsign=false", "commit", "-m", "fixture");

    daemon = await startDaemon(join(scratch, "state"), 0);
    const watcherBaseline = watcherCount();
    const workspace = await request<{ id: string }>("/api/workspaces", 201, "POST", { name: "Live diff", repoRoot: repo });
    const room = await request<RoomRecord>(`/api/workspaces/${workspace.id}/rooms`, 201, "POST", { title: "Live diff watch" });
    const roomPath = "/api/rooms/" + room.id;
    const writer = await request<{ id: string }>("/api/roles", 201, "POST", {
      handle: "writer", displayName: "Writer", rolePrompt: "Controlled live diff fixture",
      acpCommand: process.execPath,
      acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), peerFlag, control],
    });
    const team = await installShortTaskTeam(daemon.url, writer.id);
    await configureTestRoom(daemon.url, room.id, team);
    const baseline = await request<RoomRecord & { streamSeq: number }>(roomPath + "?includeDiff=false");
    assert(Number.isSafeInteger(baseline.streamSeq), "room streamSeq baseline must be an integer");
    const baselineStreamSeq = baseline.streamSeq;

    const first = await connectRoom(room.id);
    sendWatch(first, true);
    await request(roomPath + "/messages", 202, "POST", { text: "Hold a live coding window", mode: "work" });
    await until("controlled peer ready", () => existsSync(join(control, "ready")) ? true : undefined, 25_000);
    const coding = await until("coding room", async () => {
      const current = await request<RoomRecord>(roomPath + "?diff=0");
      return current.status === "coding" && current.taskState.worktreePath ? current : undefined;
    });
    const worktree = coding.taskState.worktreePath!;
    const epoch = coding.taskState.mandateEpoch;
    await waitInvalidation(first, 0, "coding catch-up invalidation", room.id, epoch);
    await delay(350);
    await until("shared watcher open", () => watcherCount() > watcherBaseline ? true : undefined, 5000);

    const second = await connectRoom(room.id);
    assert.equal(invalidations(second.events).length, 0, "a room subscriber is not a diff watcher until enabled");
    const firstBeforeSecondEnable = invalidations(first.events).length;
    sendWatch(second, true, { roomId: "not-" + room.id, path: join(scratch, "not-a-worktree") });
    await waitInvalidation(second, 0, "second client catch-up", room.id, epoch);
    await delay(350);
    assert.equal(invalidations(first.events).length, firstBeforeSecondEnable, "enabling a second client must not refresh existing clients");

    sendWatch(second, false);
    await delay(50);
    const firstBeforeChange = invalidations(first.events).length;
    const secondBeforeChange = invalidations(second.events).length;
    await writeFile(join(worktree, "tracked.txt"), "changed\n");
    await waitInvalidation(first, firstBeforeChange, "file change invalidation", room.id, epoch);
    await delay(350);
    assert.equal(invalidations(second.events).length, secondBeforeChange, "disabled client must not receive invalidations");
    const changedDiff = await request<DiffSourceResult>(roomPath + "/diffs?source=task");
    assert.equal(changedDiff.source, "task");
    assert(changedDiff.files.includes("tracked.txt"), JSON.stringify(changedDiff.files));
    assert(changedDiff.patch.includes("+changed"), changedDiff.patch.slice(0, 500));

    const secondBeforeReenable = invalidations(second.events).length;
    sendWatch(second, true);
    await waitInvalidation(second, secondBeforeReenable, "second client re-enabled catch-up", room.id, epoch);

    const firstBeforeRename = invalidations(first.events).length;
    const secondBeforeRename = invalidations(second.events).length;
    await rename(join(worktree, "tracked.txt"), join(worktree, "renamed.txt"));
    await waitInvalidation(first, firstBeforeRename, "rename invalidation", room.id, epoch);
    await waitInvalidation(second, secondBeforeRename, "second client rename invalidation", room.id, epoch);
    await delay(300);
    const renamedDiff = await request<DiffSourceResult>(roomPath + "/diffs?source=task");
    assert(renamedDiff.files.includes("renamed.txt"), JSON.stringify(renamedDiff.files));

    const firstBeforeDelete = invalidations(first.events).length;
    const secondBeforeDelete = invalidations(second.events).length;
    await rm(join(worktree, "renamed.txt"));
    await waitInvalidation(first, firstBeforeDelete, "delete invalidation", room.id, epoch);
    await waitInvalidation(second, secondBeforeDelete, "second client delete invalidation", room.id, epoch);
    await delay(300);
    const deletedDiff = await request<DiffSourceResult>(roomPath + "/diffs?source=task");
    assert(deletedDiff.files.includes("tracked.txt"), JSON.stringify(deletedDiff.files));
    assert(!deletedDiff.files.includes("renamed.txt"), JSON.stringify(deletedDiff.files));
    assert(deletedDiff.patch.includes("-original"), deletedDiff.patch.slice(0, 800));

    const firstBeforeBurst = invalidations(first.events).length;
    const secondBeforeBurst = invalidations(second.events).length;
    const burstStart = Date.now();
    for (let index = 0; index < 8; index += 1) {
      await writeFile(join(worktree, "burst.txt"), `burst ${index}\n`);
      await delay(100);
    }
    const firstBurst = await waitInvalidation(first, firstBeforeBurst, "burst invalidation", room.id, epoch);
    await delay(400);
    const firstBurstCount = invalidations(first.events).length - firstBeforeBurst;
    const secondBurstCount = invalidations(second.events).length - secondBeforeBurst;
    assert(firstBurstCount >= 2, `sustained writes must not be deferred indefinitely: ${firstBurstCount}`);
    assert(firstBurstCount <= 7, `sustained writes must coalesce: ${firstBurstCount}`);
    assert.equal(secondBurstCount, firstBurstCount, "shared room watcher must broadcast one coalesced stream");
    assert(firstBurst.ts - burstStart <= 700, `first invalidation was delayed: ${firstBurst.ts - burstStart}ms`);

    await delay(350);
    const firstBeforeGit = invalidations(first.events).length;
    const secondBeforeGit = invalidations(second.events).length;
    const gitFile = join(worktree, ".git");
    await writeFile(gitFile, await readFile(gitFile));
    await delay(500);
    assert.equal(invalidations(first.events).length, firstBeforeGit, ".git metadata must be filtered");
    assert.equal(invalidations(second.events).length, secondBeforeGit, ".git metadata must be filtered for every client");

    sendWatch(second, false);
    await delay(50);
    first.socket.close();
    await until("first client closed", () => first.socket.readyState === WebSocket.CLOSED ? true : undefined, 5000);
    await until("watcher closed after last subscriber", () => watcherCount() === watcherBaseline ? true : undefined, 5000);
    const secondBeforeQuiet = invalidations(second.events).length;
    await writeFile(join(worktree, "after-unwatch.txt"), "quiet\n");
    await delay(500);
    assert.equal(invalidations(second.events).length, secondBeforeQuiet, "unsubscribed clients must not receive change frames");

    const third = await connectRoom(room.id);
    sendWatch(third, true);
    await waitInvalidation(third, 0, "reconnected client catch-up", room.id, epoch);
    await until("watcher reopened after reconnect", () => watcherCount() > watcherBaseline ? true : undefined, 5000);

    assert.equal(first.events[0]?.seq, 0, "the first room frame must be the seq-0 subscription snapshot");
    const normalFrames = first.events.filter((event) => event.type !== "diff.invalidated");
    assert(normalFrames.length > 1);
    assert.equal(normalFrames[0]!.seq, 0, "the seq-0 snapshot must be the first normal room frame");
    assert.equal(normalFrames[1]!.seq, baselineStreamSeq + 1,
      `first business frame must follow baseline streamSeq ${baselineStreamSeq}: ${normalFrames[1]!.seq}`);
    for (let index = 2; index < normalFrames.length; index += 1) {
      assert.equal(normalFrames[index]!.seq, normalFrames[index - 1]!.seq + 1,
        `normal room sequence must stay contiguous at ${index}: ${normalFrames.map(({ seq }) => seq).join(",")}`);
    }

    const fourth = await connectRoom(room.id);
    sendWatch(fourth, true);
    await waitInvalidation(fourth, 0, "fourth client catch-up", room.id, epoch);
    const thirdBeforeLoss = invalidations(third.events).length;
    const fourthBeforeLoss = invalidations(fourth.events).length;
    const movedWorktree = join(scratch, "worktree-moved");
    await rename(worktree, movedWorktree);
    await waitUnavailable(third, thirdBeforeLoss, "directory loss unavailable for first watcher", room.id, epoch);
    await waitUnavailable(fourth, fourthBeforeLoss, "directory loss unavailable for second watcher", room.id, epoch);
    await rename(movedWorktree, worktree);
    await until("watcher cleared after directory loss", () => watcherCount() === watcherBaseline ? true : undefined, 5000);
    const thirdBeforeRecovery = invalidations(third.events).length;
    sendWatch(third, false);
    sendWatch(third, true);
    await waitInvalidation(third, thirdBeforeRecovery, "watcher recovery after directory restored", room.id, epoch);
    await until("watcher reopened after directory recovery", () => watcherCount() > watcherBaseline ? true : undefined, 5000);
    sendWatch(fourth, false);
    await delay(50);
    fourth.socket.close();
    await until("fourth client closed", () => fourth.socket.readyState === WebSocket.CLOSED ? true : undefined, 5000);

    await writeFile(join(control, "release"), "release\n");
    await until("coding phase ends", async () => {
      const current = await request<RoomRecord>(roomPath + "?diff=0");
      return current.status !== "coding" ? current : undefined;
    }, 25_000);
    await until("watcher closed after coding ends", () => watcherCount() === watcherBaseline ? true : undefined, 5000);
    const thirdBeforeStopped = invalidations(third.events).length;
    await writeFile(join(worktree, "after-coding.txt"), "quiet\n");
    await delay(500);
    assert.equal(invalidations(third.events).length, thirdBeforeStopped, "leaving coding must stop invalidations");
  } finally {
    await writeFile(join(control, "release"), "release\n").catch(() => undefined);
    for (const socket of sockets) if (socket.readyState === WebSocket.OPEN) socket.close();
    await delay(50);
    try {
      await daemon?.close();
    } finally {
      await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

if (process.argv[2] === peerFlag) await runPeer();
else await verify();
