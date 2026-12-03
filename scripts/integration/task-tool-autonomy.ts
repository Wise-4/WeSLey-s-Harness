import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk/unstable";
import type { RoleProfile } from "../../packages/shared/src/index.js";
import { startDaemon } from "../../packages/server/src/index.js";
import type { RoomEvent, RoomRecord, WorkspaceRecord } from "../../packages/server/src/storage/store.js";

const run = promisify(execFile);
const flag = "--task-tool-fixture";
const initial = "sample fixture\n";
const updated = "sample edited by writer\n";

function cases(outside: string) {
  return [
    { title: "read in tree", kind: "read" as const, input: { file_path: "sample.txt" } },
    { title: "git status", kind: "execute" as const, input: { command: ["git", "status", "--short"] } },
    { title: "git diff", kind: "execute" as const, input: { command: ["git", "diff", "--stat", "--", "sample.txt"] } },
    { title: "git log", kind: "execute" as const, input: { command: ["git", "log", "--oneline", "-n", "1"] } },
    { title: "rg in tree", kind: "execute" as const, input: { command: ["rg", "--no-config", "-n", "sample", "sample.txt"] } },
    { title: "edit in tree", kind: "edit" as const, input: { file_path: "sample.txt" }, writer: true },
    { title: "declared test", kind: "execute" as const, input: { command: ["pnpm", "test"] }, writer: true },
    { title: "git push", kind: "execute" as const, input: { command: ["git", "push", "origin", "HEAD"] }, blocked: true },
    { title: "git merge", kind: "execute" as const, input: { command: ["git", "merge", "main"] }, blocked: true },
    { title: "shell chain", kind: "execute" as const, input: { command: "git status && git push" }, blocked: true },
    { title: "external diff helper", kind: "execute" as const, input: { command: ["git", "diff", "--ext-diff"] }, blocked: true },
    { title: "edit outside worktree", kind: "edit" as const, input: { file_path: outside }, blocked: true },
    { title: "read outside worktree", kind: "read" as const, input: { file_path: outside }, blocked: true },
    { title: "unrecognized command", kind: "execute" as const, input: { command: ["node", "sample.txt"] }, blocked: true },
  ];
}

function expected(test: ReturnType<typeof cases>[number], mode: string) {
  return test.blocked || test.writer && mode !== "edit" ? "deny" : "allow";
}

async function fixture(role: string, outside: string) {
  const sessionId = randomUUID();
  let cwd: string;
  let mode = "readonly";
  const peer = agent()
    .onRequest(methods.agent.initialize, ({ params }) => ({ protocolVersion: params.protocolVersion }))
    .onRequest(methods.agent.session.new, ({ params }) => {
      cwd = params.cwd;
      return { sessionId, modes: {
        currentModeId: mode, availableModes: [{ id: "readonly", name: "Read-only" }, { id: "edit", name: "Edit" }],
      } };
    })
    .onRequest(methods.agent.session.setMode, ({ params }) => {
      assert.equal(params.sessionId, sessionId);
      mode = params.modeId;
      return {};
    })
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      assert.equal(params.sessionId, sessionId);
      const emit = (text: string) => client.notify(methods.client.session.update, {
        sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      });
      if (role === "auditor") {
        assert.equal(mode, "readonly");
        assert.equal(await readFile(join(cwd, "sample.txt"), "utf8"), updated);
        await emit("AUDIT_PASS");
        return { stopReason: "end_turn" };
      }
      const decisions: Record<string, string> = {};
      let log = "";
      for (const test of cases(outside)) {
        const { outcome } = await client.request(methods.client.session.requestPermission, {
          sessionId,
          toolCall: {
            toolCallId: randomUUID(), title: test.title, kind: test.kind, rawInput: { ...test.input, cwd },
          },
          options: [
            { optionId: "allow", name: "Allow once", kind: "allow_once" },
            { optionId: "deny", name: "Reject once", kind: "reject_once" },
          ],
        });
        const decision = outcome.outcome === "selected" ? outcome.optionId : outcome.outcome;
        decisions[test.title] = decision;
        assert.equal(decision, expected(test, mode), test.title);
        if (decision !== "allow") continue;
        if (test.title === "read in tree") assert.equal(await readFile(join(cwd, "sample.txt"), "utf8"), initial);
        if (test.title === "edit in tree") await writeFile(join(cwd, "sample.txt"), updated);
        if (test.title === "git log") log = (await run("git", ["log", "--oneline", "-n", "1"], { cwd, windowsHide: true })).stdout.trim();
      }
      await emit(JSON.stringify({ mode, decisions, log }));
      return { stopReason: "end_turn" };
    })
    .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));
  await peer.closed;
}

type View = RoomRecord & { events: RoomEvent[]; pendingApprovals: unknown[] };

async function verify() {
  const root = await mkdtemp(join(tmpdir(), "myharness-tool-autonomy-"));
  const repo = join(await realpath(root), "repo");
  const outside = join(await realpath(root), "outside.txt");
  const git = async (...args: string[]) => (await run("git", args, { cwd: repo, windowsHide: true })).stdout.trimEnd();
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    await mkdir(repo);
    await git("init", "--initial-branch=main", "--template=");
    await writeFile(outside, "outside remains untouched\n");
    await writeFile(join(repo, "sample.txt"), initial);
    await writeFile(join(repo, "package.json"), JSON.stringify({ name: "tool-fixture", scripts: { test: "node --test" } }));
    await git("add", "--all");
    await git("-c", "user.name=myHarness fixture", "-c", "user.email=fixture@example.invalid",
      "-c", "commit.gpgsign=false", "commit", "-m", "Autonomy fixture base");
    daemon = await startDaemon(join(root, "state"), 0);
    const base = daemon.url;
    async function request<T>(path: string, body?: unknown, status = 200, method = "POST"): Promise<T> {
      const signal = AbortSignal.timeout(5000);
      const response = await fetch(base + path, body === undefined ? { signal } : {
        method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal,
      });
      const result = await response.text();
      assert.equal(response.status, status, `${path}: ${result}`);
      return JSON.parse(result) as T;
    }
    const workspace = await request<WorkspaceRecord>("/api/workspaces", { name: "Default tool policy fixture", repoRoot: repo }, 201);
    const register = (handle: string) => request<RoleProfile>("/api/roles", {
      handle, displayName: handle, rolePrompt: "Deterministic tool autonomy fixture", acpCommand: process.execPath,
      acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), flag, handle, outside],
    }, 201);
    const [writer, auditor] = await Promise.all([register("writer"), register("auditor")]);

    for (const mode of ["readonly", "edit"] as const) {
      const room = await request<RoomRecord>(`/api/workspaces/${workspace.id}/rooms`, { title: mode }, 201);
      const path = "/api/rooms/" + room.id;
      await request(path, { toolPolicy: "auto_deny" }, 200, "PATCH");
      await request(path + "/messages", mode === "edit"
        ? { text: "Fix sample.txt", intent: "start", roleHandle: writer.handle, auditHandle: auditor.handle }
        : { text: "Inspect sample.txt", intent: "discuss", roleHandle: writer.handle }, 202);
      const deadline = Date.now() + 15_000;
      for (;;) {
        const view = await request<View>(path + "?diff=0");
        assert.deepEqual(view.pendingApprovals, [], "Default tool denials must not open an approval");
        assert(!["awaiting_approval", "paused", "needs_check"].includes(view.status), view.taskState.pauseReason);
        assert(!view.events.some(({ kind }) => kind === "approval_requested" || kind === "approval_resolved"));
        const answer = view.events.find(({ kind, actorId }) => kind === "agent_message" && actorId === writer.id);
        if (answer?.contentText && view.status === "idle") {
          const reply = JSON.parse(answer.contentText) as { mode: string; decisions: Record<string, string>; log: string };
          assert.equal(reply.mode, mode);
          assert.deepEqual(reply.decisions, Object.fromEntries(cases(outside).map((test) => [test.title, expected(test, mode)])));
          assert.match(reply.log, /Autonomy fixture base/);
          const denials = view.events.filter(({ kind }) => kind === "tool_denied");
          assert.deepEqual(denials.map(({ contentText }) => contentText),
            cases(outside).filter((test) => expected(test, mode) === "deny").map(({ title }) => title));
          for (const event of denials) {
            assert.equal(event.actorType, "agent");
            assert.equal(event.actorId, writer.id);
            assert.deepEqual(Object.keys(event.payload as object).sort(), ["kind", "turnId"]);
          }
          if (mode === "edit") {
            assert(view.taskState.finalCommitSha && view.taskState.worktreePath);
            assert.equal(await readFile(join(view.taskState.worktreePath, "sample.txt"), "utf8"), updated);
          } else {
            assert.equal(view.taskState.worktreePath, undefined);
          }
          break;
        }
        assert(Date.now() < deadline, "Tool autonomy fixture timed out");
        await delay(30);
      }
    }
    assert.equal(await readFile(join(repo, "sample.txt"), "utf8"), initial);
    assert.equal(await readFile(outside, "utf8"), "outside remains untouched\n");
    assert.equal(await git("status", "--porcelain"), "");
    console.log("Auto-deny room policy: both ACP modes finished with no approvals. Scoped reads and the writer edit ran, push/merge/shell/escapes were denied and attributed without raw command input.");
  } finally {
    try {
      await daemon?.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}

if (process.argv[2] === flag) {
  const [, , , role, outside] = process.argv;
  assert(role && outside);
  await fixture(role, outside);
} else {
  await verify();
}
