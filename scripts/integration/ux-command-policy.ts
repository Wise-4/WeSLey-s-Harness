import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { RoleProfile } from "../../packages/shared/src/index.js";
import type { AcpPermissionRequest } from "../../packages/server/src/acp/acp-client.js";
import { startDaemon } from "../../packages/server/src/index.js";
import { inspectToolPermission } from "../../packages/server/src/runtime/permission-policy.js";
import type { RoomEvent, RoomRecord, WorkspaceRecord } from "../../packages/server/src/storage/store.js";

const run = promisify(execFile);
const root = await mkdtemp(join(tmpdir(), "myharness-command-policy-"));
const cwd = join(await realpath(root), "worktree fixture");
const outside = join(await realpath(root), "outside.mjs");
const mcpServer = "myharness-mcp";
const mode = "edit";

function command(value: string | string[], base = cwd): AcpPermissionRequest["toolCall"] {
  return { toolCallId: "fixture", kind: "execute", name: "run_shell_command", rawInput: { command: value, cwd: base } };
}

async function verifyApprovalScopes(grantKey: string) {
  const state = join(root, "state");
  let daemon = await startDaemon(state, 0);
  type Room = RoomRecord & {
    events: RoomEvent[];
    pendingApprovals: Array<{ id: string; request: AcpPermissionRequest; workspaceScopeAvailable?: true }>;
  };
  async function request<T>(path: string, body?: unknown, expectedStatus = 200): Promise<T> {
    const signal = AbortSignal.timeout(5000);
    const response = await fetch(daemon.url + path, body === undefined ? { signal } : {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal,
    });
    const result = await response.text();
    assert.equal(response.status, expectedStatus, `${path}: ${result}`);
    return JSON.parse(result) as T;
  }
  try {
    const workspace = await request<WorkspaceRecord>("/api/workspaces", { name: "Command approval fixture", repoRoot: cwd }, 201);
    const entry = fileURLToPath(new URL("./ux-command-acp-fixture.ts", import.meta.url));
    const register = (handle: string) => request<RoleProfile>("/api/roles", {
      handle, displayName: handle, rolePrompt: "Deterministic room command fixture", acpCommand: process.execPath,
      acpArgs: ["--import", import.meta.resolve("tsx"), entry, handle],
    }, 201);
    const [writer, auditor] = await Promise.all([register("writer"), register("auditor")]);
    const newRoom = async (title: string, workspaceId = workspace.id) => {
      const created = await request<RoomRecord>(`/api/workspaces/${workspaceId}/rooms`, { title }, 201);
      assert.equal((await fetch(daemon.url + "/api/rooms/" + created.id, {
        method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ toolPolicy: "ask_unknown" }),
      })).status, 200);
      return created;
    };
    const room = await newRoom("Per-call approval");

    async function turn(roomId: string, edit: boolean, planned: Array<{ title: string; scope?: "once" | "workspace"; rejectLegacyScope?: boolean }>) {
      const path = "/api/rooms/" + roomId;
      const input = await request<RoomEvent>(path + "/messages", {
        intent: edit ? "start" : "discuss", text: edit ? "Verify the fixture in the assigned worktree" : "Review without writing",
        roleHandle: writer.handle, ...(edit ? { auditHandle: auditor.handle } : {}),
      }, 202);
      let next = 0;
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const view = await request<Room>(path + "?diff=0");
        assert(!["paused", "needs_check"].includes(view.status), view.taskState.pauseReason);
        for (const approval of view.pendingApprovals) {
          const expected = planned[next++];
          assert.equal(approval.request.toolCall.title, expected?.title);
          assert.equal(approval.workspaceScopeAvailable, edit && ["verify-base", "verify-operand"].includes(expected?.title ?? "") ? true : undefined);
          const endpoint = path + "/approvals/" + approval.id;
          if (expected?.rejectLegacyScope) {
            await request(endpoint, { decision: "allow", scope: "room" }, 400);
          }
          const body = expected?.scope ? { decision: "allow", scope: expected.scope } : { decision: "deny" };
          assert.deepEqual(await request(endpoint, body), { id: approval.id, decision: body.decision,
            ...(expected?.scope === "workspace" && { scope: "workspace" }) });
        }
        const answer = view.events.find(({ id, kind, actorId }) => id > input.id && kind === "agent_message" && actorId === writer.id);
        if (view.status === "idle" && answer?.contentText) {
          assert.equal(next, planned.length);
          return { view, reply: JSON.parse(answer.contentText) as { mode: string; decisions: Record<string, string>; outputs: string[] } };
        }
        await delay(30);
      }
      throw new Error("Command approval fixture did not finish");
    }

    const expectedAllowed = {
      mode: "edit", decisions: { "verify-base": "allow", "verify-operand": "allow", "verify-option": "deny" },
      outputs: ["verified", "verified"],
    };
    const grantedOnce = await turn(room.id, true, [
      { title: "verify-base", scope: "once", rejectLegacyScope: true },
      { title: "verify-operand" }, { title: "verify-option" },
    ]);
    assert.deepEqual(grantedOnce.reply, {
      mode: "edit", decisions: { "verify-base": "allow", "verify-operand": "deny", "verify-option": "deny" }, outputs: ["verified"],
    });
    const readonly = await turn(room.id, false, []);
    assert.deepEqual(readonly.reply, { mode: "readonly", decisions: { "verify-base": "deny" }, outputs: [] });
    const other = await newRoom("Separate room before approval");
    const denied = await turn(other.id, true, [
      { title: "verify-base" }, { title: "verify-operand" }, { title: "verify-option" },
    ]);
    assert.deepEqual(denied.reply, {
      mode: "edit", decisions: { "verify-base": "deny", "verify-operand": "deny", "verify-option": "deny" }, outputs: [],
    });
    const shared = await newRoom("Grant in workspace");
    const workspaceGrant = await turn(shared.id, true, [{ title: "verify-base", scope: "workspace" }, { title: "verify-option" }]);
    assert.deepEqual(workspaceGrant.reply, expectedAllowed);
    assert(workspaceGrant.view.events.some(({ kind, payload }) => kind === "approval_resolved" &&
      (payload as { grantKey?: string }).grantKey === grantKey));
    await daemon.close();
    daemon = await startDaemon(state, 0);
    const sameWorkspace = await newRoom("Reuse workspace grant");
    assert.deepEqual((await turn(sameWorkspace.id, true, [{ title: "verify-option" }])).reply, expectedAllowed);
    const otherRepo = join(root, "separate workspace");
    await run("git", ["clone", "--quiet", "--", cwd, otherRepo], { cwd: root, windowsHide: true });
    const separate = await request<WorkspaceRecord>("/api/workspaces", { name: "Separate scope", repoRoot: otherRepo }, 201);
    const separateRoom = await newRoom("No grant from another workspace", separate.id);
    assert.deepEqual((await turn(separateRoom.id, true, [
      { title: "verify-base" }, { title: "verify-operand" }, { title: "verify-option" },
    ])).reply, denied.reply);
    console.log("Real ACP command grants: legacy room scope rejected, one-shot approval consumed, and workspace grant reused across rooms after restart.");
  } finally {
    await daemon.close();
  }
}

try {
  await mkdir(join(cwd, "scripts"), { recursive: true });
  await writeFile(join(cwd, "scripts", "verify.mjs"), "console.log('verified');\n");
  await writeFile(join(cwd, "scripts", "other.mjs"), "console.log('different script');\n");
  await writeFile(outside, "console.log('outside scope');\n");
  const git = (...args: string[]) => run("git", args, { cwd, windowsHide: true });
  await git("init", "--initial-branch=main", "--template=");
  await git("add", "--all");
  await git("-c", "user.name=myHarness fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", "commit", "-m", "Fixture scripts");

  const personal = (call: AcpPermissionRequest["toolCall"], access: "edit" | "readonly" = mode) =>
    inspectToolPermission(call, cwd, access, mcpServer, "full_auto");
  for (const value of ["pnpm --filter @fixture/web typecheck", "git merge local", "gh pr view", "glab mr list", "node --test other.mjs"]) {
    assert.deepEqual(await personal(command(value, root), "readonly"), { decision: "allow" }, value);
  }
  for (const value of ["git push", "git -C ./repo push origin HEAD", '"git" "push"', "git status && git push", "npm publish",
    "pnpm publish", "yarn publish", "bun publish", "gh release create v1", "glab mr merge 1", "echo value > .git/HEAD",
    "git -c safe.directory=/tmp push", "git -p push", "npm --workspace example publish",
    'echo value > "C:\\Program Files\\repo\\.git\\HEAD"', "gh api repos/demo/releases --method POST"]) {
    assert.deepEqual(await personal(command(value)), { decision: "deny" }, value);
  }
  const file = (name: string, path: string): AcpPermissionRequest["toolCall"] => ({
    toolCallId: name, name, rawInput: { path },
  });
  assert.deepEqual(await personal(file("Read", outside), "readonly"), { decision: "allow" });
  assert.deepEqual(await personal(file("Write", outside), "readonly"), { decision: "allow" });
  assert.deepEqual(await personal(file("Read", join(cwd, ".git", "HEAD"))), { decision: "allow" });
  assert.deepEqual(await personal(file("MultiEdit", join(cwd, ".git", "config"))), { decision: "deny" });
  const hostTool = { toolCallId: "host", mcp: { server: "local", tool: "render" } };
  assert.deepEqual(await personal(hostTool), { decision: "allow" });
  assert.deepEqual(await inspectToolPermission(file("Write", join(cwd, "scratch")), cwd, "readonly", mcpServer,
    "full_auto", false, false, true), { decision: "deny" });

  const strict = (call: AcpPermissionRequest["toolCall"]) => inspectToolPermission(call, cwd, mode, mcpServer);
  assert.deepEqual(await strict(file("Read", outside)), { decision: "deny" });
  assert.deepEqual(await strict(command("git status", root)), { decision: "deny" });
  assert.deepEqual(await strict(command("git diff --stat")), { decision: "allow" });
  assert.deepEqual(await strict(command("git push")), { decision: "deny" });
  assert.deepEqual(await strict(hostTool), {});
  for (const name of ["mcp_myharness-mcp_list_knowledge_index", "mcp__myharness-mcp__list_knowledge_index"]) {
    assert.deepEqual(await strict({ toolCallId: name, name }), { decision: "allow" });
  }
  assert.deepEqual(await personal({ toolCallId: "stale", name: "mcp__myharness-mcp-stale__list_knowledge_index" }), { decision: "deny" });
  const grantKey = "command:node " + JSON.stringify("./scripts/verify.mjs");
  assert.deepEqual(await strict(command(["node", "scripts/verify.mjs"])), { grantKey });
  assert.deepEqual(await strict(command(["node", "scripts/verify.mjs", "scripts/other.mjs"])), { grantKey });
  assert.deepEqual(await strict(command(["node", "scripts/verify.mjs", "--extra"])), {});
  await verifyApprovalScopes(grantKey);
  console.log("Command policy OK: personal local tools, remote and Git metadata redlines, strict workspace scope, real ACP grants.");
} finally {
  await rm(root, { recursive: true, force: true });
}
