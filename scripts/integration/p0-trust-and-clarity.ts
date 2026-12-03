import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk/unstable";
import type { EmptyFailure, RoleProfile, WorkspaceToolGrant } from "../../packages/shared/src/index.js";
import { roleLaunchArgs } from "../../packages/server/src/acp/launch-args.js";
import { startDaemon } from "../../packages/server/src/index.js";
import type { RoomEvent, RoomRecord, WorkspaceRecord } from "../../packages/server/src/storage/store.js";

const run = promisify(execFile);
const fixtureFlag = "--p0-acp-fixture";
const toolName = "mcp_agy-fast_fast_batch_search";

async function fixture() {
  const sessionId = randomUUID();
  let cwd: string;
  const peer = agent()
    .onRequest(methods.agent.initialize, ({ params }) => ({ protocolVersion: params.protocolVersion }))
    .onRequest(methods.agent.session.new, ({ params }) => {
      cwd = params.cwd;
      return { sessionId, modes: { currentModeId: "readonly", availableModes: [{ id: "readonly", name: "Read-only" }] } };
    })
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      assert.equal(params.sessionId, sessionId);
      const text = params.prompt.map((part) => part.type === "text" ? part.text : "").join("\n");
      const toolCallId = randomUUID();
      if (text.endsWith("ALL_FAILED")) {
        await client.notify(methods.client.session.update, {
          sessionId, update: { sessionUpdate: "tool_call", toolCallId, title: "Parser", kind: "other", status: "failed" },
        });
        await client.notify(methods.client.session.update, {
          sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "  " } },
        });
        return { stopReason: "end_turn" };
      }
      const { outcome } = await client.request(methods.client.session.requestPermission, {
        sessionId, toolCall: { toolCallId, name: toolName, title: "Batch search", kind: "other",
          rawInput: { cwd, queries: [{ type: "text", pattern: "local fixture" }] } },
        options: [
          { optionId: "allow", name: "Allow once", kind: "allow_once" },
          { optionId: "deny", name: "Reject once", kind: "reject_once" },
        ],
      });
      if (outcome.outcome === "selected" && outcome.optionId === "allow") {
        await client.notify(methods.client.session.update, {
          sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Search completed" } },
        });
      }
      return { stopReason: "end_turn" };
    })
    .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));
  await peer.closed;
}

type View = RoomRecord & {
  pendingApprovals: Array<{ id: string; workspaceScopeAvailable?: boolean }>;
  retryableTurnIds: string[];
  events: Array<RoomEvent & { payload?: { turnId?: string; emptyFailure?: EmptyFailure } }>;
};

async function verify() {
  const args = ["acp", "--stdio", "--include-default-customizations=true", "--gemini_dir", "host-gemini"];
  const isolatedGeminiDir = join(tmpdir(), "myharness-isolation fixture");
  assert.deepEqual(roleLaunchArgs({ acpCommand: "agy", acpArgs: args }, isolatedGeminiDir), args);
  for (const acpCommand of ["agy", "/opt/bin/agy", "C:\\Program Files\\Antigravity\\agy.exe"]) {
    assert.deepEqual(roleLaunchArgs({ acpCommand, acpArgs: args, isolateHostPlugins: true }, isolatedGeminiDir),
      ["acp", "--stdio", "--include-default-customizations=false", "--gemini-dir=" + isolatedGeminiDir]);
  }
  assert.deepEqual(roleLaunchArgs({ acpCommand: "other", acpArgs: args, isolateHostPlugins: true }, isolatedGeminiDir), args);

  const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-p0-")));
  const state = join(root, "state");
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  async function request<T>(path: string, options: { method?: string; body?: object; status?: number } = {}): Promise<T> {
    const { body, method = body ? "POST" : "GET", status = 200 } = options;
    const response = await fetch(daemon!.url + path, {
      method, signal: AbortSignal.timeout(5000),
      ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
    const result = await response.text();
    assert.equal(response.status, status, `${method} ${path}: ${result}`);
    return JSON.parse(result) as T;
  }
  async function workspace(name: string): Promise<WorkspaceRecord> {
    const cwd = join(root, name);
    await mkdir(cwd);
    const git = (...args: string[]) => run("git", args, { cwd, windowsHide: true });
    await git("init", "--initial-branch=main", "--template=");
    await writeFile(join(cwd, "sample.txt"), "kept in main\n");
    await git("add", "--all");
    await git("-c", "user.name=myHarness fixture", "-c", "user.email=fixture@example.invalid",
      "-c", "commit.gpgsign=false", "commit", "-m", "Test repository");
    return request("/api/workspaces", { body: { name, repoRoot: cwd }, status: 201 });
  }
  async function newRoom(workspaceId: string, title: string, toolPolicy: "full_auto" | "ask_unknown" | "auto_deny" = "ask_unknown"): Promise<string> {
    const room = await request<RoomRecord>(`/api/workspaces/${workspaceId}/rooms`, { body: { title }, status: 201 });
    const path = "/api/rooms/" + room.id;
    if (toolPolicy !== "full_auto") await request(path, { method: "PATCH", body: { toolPolicy } });
    return path;
  }
  async function send(path: string, text = "@lookup 查一下") {
    return request(path + "/messages", { body: { text }, status: 202 });
  }
  async function waitFor(path: string, ready: (room: View) => boolean): Promise<View> {
    const deadline = Date.now() + 12_000;
    for (;;) {
      const view = await request<View>(path);
      if (ready(view)) return view;
      assert(Date.now() < deadline, JSON.stringify(view));
      await delay(35);
    }
  }
  const failed = (room: View) => room.events.findLast(({ payload }) => payload?.emptyFailure)?.payload;
  const answered = (room: View) => room.status === "idle" && room.events.some(({ contentText }) => contentText === "Search completed");
  try {
    daemon = await startDaemon(state, 0);
    const repo = await workspace("repo");
    const otherRepo = await workspace("another-repo");
    const registration = { handle: "lookup", displayName: "Lookup", acpCommand: process.execPath,
      acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), fixtureFlag], rolePrompt: "P0 ACP fixture" };
    const role = await request<RoleProfile>("/api/roles", { body: registration, status: 201 });
    const enabled = await request<RoleProfile>("/api/roles/" + role.id, {
      method: "PUT", body: { ...registration, isolateHostPlugins: true },
    });
    assert.equal(enabled.profileVersion, role.profileVersion + 1);
    assert.equal(enabled.isolateHostPlugins, true);

    const first = await newRoom(repo.id, "First permission");
    await send(first);
    const firstPrompt = await waitFor(first, ({ pendingApprovals }) => pendingApprovals.length === 1);
    const approval = firstPrompt.pendingApprovals[0]!;
    assert.equal(firstPrompt.status, "awaiting_approval");
    assert.equal(approval.workspaceScopeAvailable, true);
    await request(first + "/approvals/" + approval.id, { body: { decision: "allow", scope: "workspace" } });
    assert(!(await waitFor(first, answered)).events.some(({ kind }) => kind === "tool_denied"));
    const grantsUrl = `/api/workspaces/${repo.id}/tool-grants`;
    const [grant] = await request<WorkspaceToolGrant[]>(grantsUrl);
    assert.equal(grant?.grantKey, "mcp:agy-fast_fast");
    assert.equal(grant?.workspaceId, repo.id);

    await daemon.close();
    daemon = await startDaemon(state, 0);
    assert.equal((await request<RoleProfile[]>("/api/roles"))[0]?.isolateHostPlugins, true);
    const sameRepo = await newRoom(repo.id, "Trusted across rooms and restart");
    await send(sameRepo);
    assert(!(await waitFor(sameRepo, answered)).events.some(({ kind }) => kind === "approval_requested" || kind === "tool_denied"));

    const isolated = await newRoom(otherRepo.id, "Workspace isolation");
    await send(isolated);
    const otherPrompt = await waitFor(isolated, ({ pendingApprovals }) => pendingApprovals.length === 1);
    await request(isolated + "/approvals/" + otherPrompt.pendingApprovals[0]!.id, { body: { decision: "deny" } });
    const rejected = await waitFor(isolated, ({ retryableTurnIds }) => retryableTurnIds.length === 1);
    const blocked = failed(rejected)!;
    assert.equal(blocked.turnId, rejected.retryableTurnIds[0]);
    assert.equal(blocked.emptyFailure?.reason, "tool_denied");
    assert.equal(blocked.emptyFailure?.deniedTools[0]?.grantKey, grant.grantKey);
    assert.deepEqual(rejected.taskState.ownedProcessIds ?? [], []);
    assert.notEqual(rejected.status, "idle");
    const retry = `${isolated}/turns/${blocked.turnId}/retry`;
    await request(retry, { body: { trustGrantKey: "mcp:unrelated" }, status: 400 });
    await request(retry, { body: { trustGrantKey: grant.grantKey }, status: 202 });
    assert.equal((await waitFor(isolated, answered)).retryableTurnIds.length, 0);
    await request(retry, { body: {}, status: 404 });

    await request(`${grantsUrl}?grantKey=${encodeURIComponent(grant.grantKey)}`, { method: "DELETE" });
    assert.deepEqual(await request(grantsUrl), []);
    const quiet = await newRoom(repo.id, "Automatic deny after revoke");
    await request(quiet, { method: "PATCH", body: { toolPolicy: "auto_deny" } });
    await send(quiet);
    const quietFailure = await waitFor(quiet, ({ retryableTurnIds }) => retryableTurnIds.length === 1);
    assert(!quietFailure.events.some(({ kind }) => kind === "approval_requested"));
    await request(quiet + "/stop", { body: {} });
    await request(`${quiet}/turns/${quietFailure.retryableTurnIds[0]}/retry`, { body: {}, status: 404 });

    const allFailed = await newRoom(repo.id, "All tool calls failed");
    await send(allFailed, "@lookup ALL_FAILED");
    const failedView = await waitFor(allFailed, ({ retryableTurnIds }) => retryableTurnIds.length === 1);
    assert.deepEqual(failed(failedView)?.emptyFailure, { reason: "tools_failed", deniedTools: [] });
    assert(!failedView.events.some(({ kind }) => kind === "handoff_queued" || kind === "commit_created"));
    console.log("P0: first MCP approval, workspace persistence/isolation/revoke, exact trust-and-retry, Stop invalidation, empty all-failed reply, and agy isolation argv passed.");
  } finally {
    await daemon?.close();
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[2] === fixtureFlag) await fixture();
else await verify();
