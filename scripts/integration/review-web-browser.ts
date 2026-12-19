import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { Browser, BrowserContext, Page, Route } from "playwright";
import { startDaemon } from "../../packages/server/src/index.js";
import type { DiffSourceResult, OperatorState, RoleProfile, TeamConfig } from "../../packages/shared/src/index.js";
import type { RoomDetail } from "../../packages/web/src/shared/types.js";
import { launchTestBrowser } from "./fixtures/test-browser.js";

type HttpMethod = "GET" | "POST" | "PATCH" | "DELETE";
interface RoomRef { id: string; title: string }
interface PreviewServer { close(): Promise<void>; resolvedUrls: { local: string[] } | null }
interface ViteModule { preview(options: Record<string, unknown>): Promise<PreviewServer> }
interface SeenFrame { at: number; type: string; payload: unknown }
interface DiffResponse { at: number; status: number; source: string | null; epoch: number | undefined }
interface GetRequest { at: number; path: string; source: string | null }

const run = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", args, { cwd, windowsHide: true });
  return stdout.trimEnd();
}

async function api<T = unknown>(base: string, path: string, method: HttpMethod = "GET", body?: unknown): Promise<T> {
  const response = await fetch(base + "/api" + path, {
    method,
    ...(body !== undefined && { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  assert(response.ok, `${method} ${path}: ${response.status} ${text.slice(0, 400)}`);
  return JSON.parse(text) as T;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((finish) => { resolve = finish; });
  return { promise, resolve };
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    })]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function waitFor<T>(label: string, check: () => T | undefined | Promise<T | undefined>, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    assert(Date.now() < deadline, `Timed out waiting for ${label}`);
    await delay(50);
  }
}

async function registerRole(base: string, handle: string, script: string, args: string[] = []): Promise<RoleProfile> {
  return api<RoleProfile>(base, "/roles", "POST", {
    handle, displayName: handle, rolePrompt: "", acpCommand: process.execPath,
    acpArgs: ["--import", import.meta.resolve("tsx"), script, ...args],
  });
}

async function createRoom(base: string, workspaceId: string, title: string): Promise<RoomRef> {
  return api<RoomRef>(base, `/workspaces/${workspaceId}/rooms`, "POST", { title });
}

function roomButton(page: Page, title: string) {
  const escaped = title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return page.getByRole("button", { name: new RegExp("^" + escaped + "，") });
}

async function produceActivity(base: string, room: RoomRef): Promise<number> {
  const before = await api<RoomDetail>(base, `/rooms/${room.id}?includeDiff=false`);
  const afterId = before.events.at(-1)?.id ?? 0;
  await api(base, `/rooms/${room.id}/messages`, "POST", { text: "@neon 核对已读事件" });
  const event = await waitFor(`agent activity in ${room.title}`, async () => {
    const detail = await api<RoomDetail>(base, `/rooms/${room.id}?includeDiff=false`);
    return detail.hasActiveJob ? undefined : detail.events.findLast((item) => item.kind === "agent_message" && item.id > afterId);
  }, 15_000);
  assert(event, `No new agent activity in ${room.title}`);
  return event.id;
}

function frameEpoch(frame: SeenFrame): number | undefined {
  const payload = frame.payload;
  if (typeof payload !== "object" || payload === null) return undefined;
  const epoch = (payload as { mandateEpoch?: unknown }).mandateEpoch;
  return typeof epoch === "number" ? epoch : undefined;
}

function isUnavailableFrame(frame: SeenFrame, epoch: number): boolean {
  const payload = frame.payload;
  return frame.type === "diff.invalidated" && typeof payload === "object" && payload !== null &&
    (payload as { unavailable?: unknown }).unavailable === true && frameEpoch(frame) === epoch;
}

const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-review-web-")));
const repo = join(root, "repo");
let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
let server: PreviewServer | undefined;
let browser: Browser | undefined;
let context: BrowserContext | undefined;
let batchContext: BrowserContext | undefined;
let releaseHeld: (() => void) | undefined;

try {
  await mkdir(repo);
  await git(repo, "init", "--initial-branch=main", "--template=");
  await writeFile(join(repo, "live.txt"), "before\n");
  await git(repo, "add", "--", "live.txt");
  await git(repo, "-c", "user.name=Review Fixture", "-c", "user.email=review@example.invalid",
    "-c", "commit.gpgsign=false", "commit", "-m", "base");

  daemon = await startDaemon(join(root, "data"), 0);
  const daemonUrl = daemon.url;
  const workspace = await api<{ id: string }>(daemonUrl, "/workspaces", "POST", { name: "Review web", repoRoot: repo });
  const ready = join(root, "ready");
  const peerModule = pathToFileURL(fileURLToPath(new URL("./short-task-peer.ts", import.meta.url))).href;
  await writeFile(join(root, "peer.mjs"), [
    `import { runTaskPeer } from ${JSON.stringify(peerModule)};`,
    `import { writeFile } from "node:fs/promises";`,
    `await runTaskPeer(async (cwd) => { await writeFile(${JSON.stringify(ready)}, cwd); await new Promise(() => {}); });`,
  ].join("\n"));
  const writer = await registerRole(daemonUrl, "astra", join(root, "peer.mjs"));
  const neon = await registerRole(daemonUrl, "neon",
    fileURLToPath(new URL("./ux-room-notifications.ts", import.meta.url)), ["--room-notifications-acp", "dispatcher"]);
  const team: TeamConfig = { astraRoleId: writer.id, neonRoleId: neon.id, subagentRoleIds: [neon.id], maxConcurrency: 2 };
  const roomA = await createRoom(daemonUrl, workspace.id, "Live proof");
  const roomB = await createRoom(daemonUrl, workspace.id, "Second window");
  await api(daemonUrl, `/rooms/${roomA.id}`, "PATCH", { team });

  const webRoot = fileURLToPath(new URL("../../packages/web/", import.meta.url));
  const webRequire = createRequire(new URL("../../packages/web/package.json", import.meta.url));
  const { preview } = (await import(webRequire.resolve("vite"))) as ViteModule;
  const proxy = {
    target: daemonUrl,
    changeOrigin: true,
    bypass: (request: IncomingMessage) => {
      if (request.headers.origin) request.headers.origin = new URL(daemonUrl).origin;
    },
  };
  const previewServer = await preview({ root: webRoot, configFile: false, preview: {
    host: "127.0.0.1", port: 0,
    proxy: { "/api": proxy, "/ws": { target: daemonUrl, changeOrigin: true, ws: true, rewriteWsOrigin: true } },
  } });
  server = previewServer;
  const appOrigin = previewServer.resolvedUrls?.local[0];
  assert(appOrigin, "Vite preview did not expose a local URL");

  const testBrowser = await launchTestBrowser();
  browser = testBrowser;
  context = await testBrowser.newContext({ viewport: { width: 1550, height: 948 } });
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const frames: SeenFrame[] = [];
  page.on("websocket", (socket) => {
    socket.on("framereceived", (frame) => {
      const receivedAt = Date.now();
      try {
        const data = JSON.parse(String(frame.payload)) as { type?: unknown; payload?: unknown };
        if (typeof data.type === "string") frames.push({ at: receivedAt, type: data.type, payload: data.payload });
      } catch { /* Ignore non-JSON frames. */ }
    });
  });
  const roomPath = `/rooms/${roomA.id}`;
  const diffResponses: DiffResponse[] = [];
  let expectedEpoch: number | undefined;
  page.on("response", (response) => {
    const url = new URL(response.url());
    if (response.request().method() === "GET" && url.pathname === `/api${roomPath}/diffs`) {
      diffResponses.push({ at: Date.now(), status: response.status(), source: url.searchParams.get("source"), epoch: expectedEpoch });
    }
  });
  const getRequests: GetRequest[] = [];
  page.on("request", (request) => {
    if (request.method() !== "GET") return;
    const url = new URL(request.url());
    getRequests.push({ at: Date.now(), path: url.pathname, source: url.searchParams.get("source") });
  });
  await page.addInitScript(`
    (() => {
      const NativeWebSocket = window.WebSocket;
      const sockets = [];
      window.WebSocket = class extends NativeWebSocket {
        constructor(url, protocols) {
          super(url, protocols);
          sockets.push(this);
        }
      };
      window.__reviewSockets = sockets;
    })();
  `);

  const appUrl = appOrigin + "?workspace=" + workspace.id + "&room=";
  await page.goto(appUrl + roomA.id);
  await page.getByRole("textbox", { name: "发消息" }).waitFor();

  // 1. 有 review.id 的任务手动刷新必须重新请求真实 task Diff。
  await api(daemonUrl, roomPath + "/messages", "POST", { mode: "work", text: "Run real-time file checks" });
  const cwd = await waitFor("real ACP prompt reached task checkout", async () => {
    const value = await readFile(ready, "utf8").catch(() => "");
    return value ? value : undefined;
  }, 20_000);
  assert.notEqual(cwd, repo);
  await page.getByRole("tab", { name: "变更", exact: true }).click();
  await delay(500);
  await writeFile(join(cwd, "live.txt"), "before\nON-DISK-FOR-REFRESH\n");
  await page.getByRole("button", { name: /live\.txt/ }).first().waitFor();
  const taskDiff = await api<DiffSourceResult>(daemonUrl, roomPath + "/diffs?source=task");
  assert(taskDiff.review?.id, "Task Diff must expose review.id");
  await waitFor("live diff request quiet", () =>
    Date.now() - (diffResponses.filter((entry) => entry.source === "task").at(-1)?.at ?? 0) > 600 ? true : undefined, 8000);
  const clickedAt = Date.now();
  await page.getByRole("button", { name: "刷新 Diff", exact: true }).click();
  const manualResponse = await waitFor("manual GET /diffs?source=task", () =>
    diffResponses.find((entry) => entry.at >= clickedAt && entry.source === "task" && entry.status === 200), 10_000);
  assert(manualResponse);
  assert(getRequests.some((entry) => entry.at >= clickedAt && entry.path === `/api${roomPath}/diffs` && entry.source === "task"),
    "Refresh must issue a real task Diff GET");

  // 2. 断网重连、epoch 变更、快照延迟、工作树缺失触发真实 unavailable，恢复后由 4.5s 降级刷新。
  const original = await api<RoomDetail>(daemonUrl, roomPath + "?includeDiff=false");
  assert(original.taskState.worktreePath, "Task must have a worktree");
  const originalEpoch = original.taskState.mandateEpoch;
  const tracked = await page.evaluate(() => {
    const sockets = (window as Window & { __reviewSockets?: WebSocket[] }).__reviewSockets;
    if (!Array.isArray(sockets)) return { count: -1, open: 0, urls: [] as string[] };
    return { count: sockets.length, open: sockets.filter((socket) => socket.readyState === 1).length,
      urls: sockets.map((socket) => socket.url) };
  });
  assert(tracked.count > 0, "Expected real WebSocket tracking to capture a connection");
  assert(tracked.open > 0, "Expected an open real WebSocket before going offline");
  assert(tracked.urls.some((url) => url.includes("roomId=" + roomA.id)), "Expected captured WebSocket for the active room");
  await context.setOffline(true);
  await page.evaluate(() => {
    const sockets = (window as Window & { __reviewSockets?: WebSocket[] }).__reviewSockets ?? [];
    for (const socket of sockets) socket.close();
  });
  await delay(600);
  await api(daemonUrl, roomPath + "/stop", "POST", {});
  await rm(ready, { force: true });
  await api(daemonUrl, roomPath + "/resume", "POST", { target: "organization" });
  const resumedCwd = await waitFor("resumed ACP prompt reached task checkout", async () => {
    const value = await readFile(ready, "utf8").catch(() => "");
    return value ? value : undefined;
  }, 20_000);
  const worktree = await realpath(resumedCwd);
  assert.notEqual(worktree, repo);
  assert(!relative(root, worktree).startsWith(".."), "Resumed worktree must stay in the temporary fixture");
  const resumed = await waitFor("resumed task epoch", async () => {
    const detail = await api<RoomDetail>(daemonUrl, roomPath + "?includeDiff=false");
    return detail.status === "coding" && detail.taskState.mandateEpoch !== originalEpoch ? detail : undefined;
  }, 15_000);
  assert.notEqual(resumed.taskState.mandateEpoch, originalEpoch);

  const hidden = join(root, "hidden-worktree");
  await rename(worktree, hidden);
  const snapshotPattern = `**/api/rooms/${roomA.id}?**`;
  const delaySnapshot = async (route: Route) => {
    await delay(1000);
    await route.continue();
  };
  await page.route(snapshotPattern, delaySnapshot);
  const snapshotStarted = page.waitForRequest((request) => {
    const url = new URL(request.url());
    return request.method() === "GET" && url.pathname === `/api${roomPath}` && url.searchParams.get("includeDiff") === "false";
  }, { timeout: 20_000 });
  const reconnectEpoch = resumed.taskState.mandateEpoch;
  const reconnectFrameStart = frames.length;
  const reconnectResponseStart = diffResponses.length;
  expectedEpoch = reconnectEpoch;
  const reconnectDiffResponses = () => diffResponses.slice(reconnectResponseStart)
    .filter((entry) => entry.epoch === reconnectEpoch && entry.source === "task");
  await context.setOffline(false);
  await snapshotStarted;
  const firstFailure = await waitFor("first reconnect task Diff 409", () =>
    reconnectDiffResponses().find((entry) => entry.status === 409), 10_000);
  assert.equal(firstFailure, reconnectDiffResponses()[0], "First reconnect task Diff request must be the real 409");
  const unavailableFrame = await waitFor("real unavailable invalidation for resumed epoch", () =>
    frames.slice(reconnectFrameStart).find((frame) => isUnavailableFrame(frame, reconnectEpoch)), 20_000);
  const unavailableAt = unavailableFrame.at;
  await waitFor("fallback attempt failed while worktree missing", () =>
    reconnectDiffResponses().find((entry) => entry.at >= unavailableAt && entry.status === 409), 10_000);
  await delay(500);
  await rename(hidden, worktree);
  await writeFile(join(worktree, "live.txt"), "before\nOFFLINE-REVISION\n");
  const restoredAt = Date.now();
  const fallbackSuccess = await waitFor("4.5s fallback diff refresh", () =>
    reconnectDiffResponses().find((entry) => entry.at >= restoredAt && entry.status === 200), 15_000);
  assert(fallbackSuccess);
  assert(fallbackSuccess.at - unavailableAt >= 3500, `Fallback refresh fired too early: ${fallbackSuccess.at - unavailableAt}ms`);
  await page.getByText(/OFFLINE-REVISION/).first().waitFor({ timeout: 15_000 });
  const inspectorErrors = await page.locator(".mh-inspector-error").allTextContents();
  assert.deepEqual(inspectorErrors, [], "Stale Inspector error must clear after live recovery");
  assert(!(await page.locator("body").innerText()).includes("ENOENT"), "Stale ENOENT error remained in UI");
  await page.unroute(snapshotPattern, delaySnapshot);
  await api(daemonUrl, roomPath + "/stop", "POST", {});
  await waitFor("stopped task before batch", async () => {
    const detail = await api<RoomDetail>(daemonUrl, roomPath + "?includeDiff=false");
    return !detail.hasActiveJob && detail.status !== "coding" && detail.status !== "stopping" ? true : undefined;
  }, 10_000);
  assert.deepEqual(pageErrors, []);
  await context.close();
  context = undefined;

  // 3. 批量 readActivity：首条在途，后两条中一房间删除触发 400，另一个有效游标仍成功。
  const roomC = await createRoom(daemonUrl, workspace.id, "Third room");
  await api(daemonUrl, `/rooms/${roomB.id}`, "PATCH", { team });
  await api(daemonUrl, `/rooms/${roomC.id}`, "PATCH", { team });
  const readIds: Record<string, number> = {};
  for (const room of [roomA, roomB, roomC]) readIds[room.id] = await produceActivity(daemonUrl, room);

  batchContext = await testBrowser.newContext({ viewport: { width: 1560, height: 964 } });
  const batchPage = await batchContext.newPage();
  batchPage.setDefaultTimeout(8000);
  const batchErrors: string[] = [];
  batchPage.on("pageerror", (error) => batchErrors.push(error.message));
  const started = deferred();
  const release = deferred();
  releaseHeld = release.resolve;
  let patchCount = 0;
  const patches: Array<Record<string, number>> = [];
  const patchStatuses: number[] = [];
  await batchPage.route("**/api/operator-state", async (route) => {
    if (route.request().method() === "PATCH") {
      const payload = route.request().postDataJSON() as { readActivity?: Record<string, number> };
      patches.push(payload.readActivity ?? {});
      if (++patchCount === 1) {
        started.resolve();
        await release.promise;
      }
    }
    await route.continue();
  });
  batchPage.on("response", (response) => {
    if (new URL(response.url()).pathname === "/api/operator-state" && response.request().method() === "PATCH") {
      patchStatuses.push(response.status());
    }
  });
  await batchPage.goto(appUrl + roomA.id);
  await withTimeout(started.promise, 8000, "Initial readActivity PATCH did not start");
  for (const room of [roomB, roomC]) {
    await roomButton(batchPage, room.title).first().click();
    await batchPage.getByText("Fixture complete", { exact: true }).first().waitFor();
    await delay(350);
  }
  await api(daemonUrl, `/rooms/${roomB.id}`, "DELETE");
  release.resolve();
  releaseHeld = undefined;
  const finalState = await waitFor("split readActivity batch persisted", async () => {
    const state = await api<OperatorState>(daemonUrl, "/operator-state");
    return state.readActivity[roomA.id] === readIds[roomA.id] && state.readActivity[roomC.id] === readIds[roomC.id] ? state : undefined;
  }, 15_000);
  assert.equal(finalState.readActivity[roomB.id], undefined);
  assert(patchStatuses.includes(400), `Expected a 400 for the deleted room batch: ${patchStatuses.join(",")}`);
  assert(patchStatuses.filter((status) => status === 200).length >= 2, "Valid rooms must still persist after split");
  assert(patches.some((batch) => roomB.id in batch && roomC.id in batch), "Two and third room reads should batch before splitting");
  assert.deepEqual(batchErrors, []);
  console.log("PASS review-web-browser: manual task Diff refresh, reconnect 4.5s fallback, and readActivity 400 split recovery");
} finally {
  releaseHeld?.();
  try {
    await batchContext?.close();
  } finally {
    try {
      await context?.close();
    } finally {
      try {
        await browser?.close();
      } finally {
        try {
          await server?.close();
        } finally {
          try {
            await daemon?.close();
          } finally {
            await rm(root, { recursive: true, force: true, maxRetries: 5 });
          }
        }
      }
    }
  }
}
