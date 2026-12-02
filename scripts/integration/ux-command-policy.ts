import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { RoleProfile } from "../../packages/shared/src/index.js";
import type { AcpPermissionRequest } from "../../packages/server/src/acp/acp-client.js";
import { startDaemon } from "../../packages/server/src/index.js";
import { automaticPermission, roomCommandPrefix } from "../../packages/server/src/runtime/permission-policy.js";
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

async function approval(value: string | string[], access: "edit" | "readonly" = mode, base = cwd) {
  return automaticPermission(command(value, base), cwd, access, mcpServer);
}

async function verifyRoomGrant(prefix: string) {
  const state = join(root, "state");
  let daemon = await startDaemon(state, 0, { manualToolApproval: true });
  type Room = RoomRecord & {
    events: RoomEvent[];
    pendingApprovals: Array<{ id: string; request: AcpPermissionRequest; roomScopeAvailable?: true }>;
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
    const workspace = await request<WorkspaceRecord>("/api/workspaces", { name: "Room scope fixture", repoRoot: cwd }, 201);
    const entry = fileURLToPath(new URL("./ux-command-acp-fixture.ts", import.meta.url));
    const register = (handle: string) => request<RoleProfile>("/api/roles", {
      handle, displayName: handle, rolePrompt: "Deterministic room command fixture", acpCommand: process.execPath,
      acpArgs: ["--import", import.meta.resolve("tsx"), entry, handle],
    }, 201);
    const [writer, auditor] = await Promise.all([register("writer"), register("auditor")]);
    const newRoom = (title: string) => request<RoomRecord>(`/api/workspaces/${workspace.id}/rooms`, { title }, 201);
    const room = await newRoom("Room scoped approval");

    async function turn(roomId: string, edit: boolean, planned: Array<{ title: string; scoped?: boolean; rejectScope?: boolean }>) {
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
          assert.equal(approval.roomScopeAvailable, edit && ["verify-base", "verify-operand"].includes(expected?.title ?? "") ? true : undefined);
          const endpoint = path + "/approvals/" + approval.id;
          if (expected?.rejectScope) {
            await request(endpoint, { decision: "allow", scope: "room" }, 400);
          }
          const body = expected?.scoped ? { decision: "allow", scope: "room" } : { decision: "deny" };
          assert.deepEqual(await request(endpoint, body), { id: approval.id, ...body });
        }
        const answer = view.events.find(({ id, kind, actorId }) => id > input.id && kind === "agent_message" && actorId === writer.id);
        if (view.status === "idle" && answer?.contentText) {
          assert.equal(next, planned.length);
          return { view, reply: JSON.parse(answer.contentText) as { mode: string; decisions: Record<string, string>; outputs: string[] } };
        }
        await delay(30);
      }
      throw new Error("Room scope fixture did not finish");
    }

    const expectedAllowed = {
      mode: "edit", decisions: { "verify-base": "allow", "verify-operand": "allow", "verify-option": "deny" },
      outputs: ["verified", "verified"],
    };
    const grant = await turn(room.id, true, [{ title: "verify-base", scoped: true }, { title: "verify-option", rejectScope: true }]);
    assert.deepEqual(grant.reply, expectedAllowed);
    const resolved = grant.view.events.filter(({ kind }) => kind === "approval_resolved").map(({ payload }) =>
      payload as { decision?: string; scope?: string; commandPrefix?: string });
    assert.deepEqual(resolved.filter(({ scope }) => scope === "room").map(({ decision, commandPrefix }) =>
      [decision, commandPrefix]), [["allow", prefix]]);

    await daemon.close();
    daemon = await startDaemon(state, 0, { manualToolApproval: true });
    const preserved = await turn(room.id, true, [{ title: "verify-option" }]);
    assert.deepEqual(preserved.reply, expectedAllowed, "Another writer turn in this room should inherit the persisted allowance");
    const readonly = await turn(room.id, false, [{ title: "verify-base", rejectScope: true }]);
    assert.deepEqual(readonly.reply, { mode: "readonly", decisions: { "verify-base": "deny" }, outputs: [] });
    const other = await newRoom("Separate room before approval");
    const denied = await turn(other.id, true, [
      { title: "verify-base" }, { title: "verify-operand" }, { title: "verify-option" },
    ]);
    assert.deepEqual(denied.reply, {
      mode: "edit", decisions: { "verify-base": "deny", "verify-operand": "deny", "verify-option": "deny" }, outputs: [],
    });
    console.log("Room scope: real ACP approval reused a validated positional-file variant, survived daemon restart, and did not reach readonly or another room.");
  } finally {
    await daemon.close();
  }
}

try {
  await mkdir(join(cwd, "scripts"), { recursive: true });
  await writeFile(join(cwd, "scripts", "verify.mjs"), "console.log('verified');\n");
  await writeFile(join(cwd, "scripts", "other.mjs"), "console.log('different script');\n");
  await writeFile(outside, "console.log('outside scope');\n");
  const scripts = {
    build: "node ./scripts/verify.mjs",
    test: "node --test",
    lint: "eslint .",
    typecheck: "tsc -p tsconfig.json && tsc -p scripts",
    "validate:exports": "node ./scripts/verify.mjs",
    publish: "node ./scripts/other.mjs",
  };
  const manifest = join(cwd, "package.json");
  const writeManifest = (value: Record<string, string>) => writeFile(manifest, JSON.stringify({ name: "fixture", scripts: value }));
  await writeManifest(scripts);
  const git = (...args: string[]) => run("git", args, { cwd, windowsHide: true });
  await git("init", "--initial-branch=main", "--template=");
  await git("add", "--all");
  await git("-c", "user.name=myHarness fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", "commit", "-m", "Fixture scripts");

  const editable = [
    "pnpm typecheck", "pnpm build", "pnpm run validate:exports", "npm run lint", "npm test", "yarn build",
    ["node", "--test", "scripts/verify.mjs"],
  ];
  const inspect = [
    "git status -sb", ["git", "diff", "--stat", "--", "scripts/verify.mjs"], "git log --oneline -n 2",
    "rg --no-config --files scripts", ["rg", "--no-config", "-n", "verified", "scripts"],
  ];
  for (const args of editable) {
    assert.equal(await approval(args), "allow", JSON.stringify(args));
    assert.equal(await approval(args, "readonly"), undefined, JSON.stringify(args));
  }
  for (const args of inspect) {
    assert.equal(await approval(args), "allow", JSON.stringify(args));
    assert.equal(await approval(args, "readonly"), "allow", JSON.stringify(args));
  }
  await git("config", "core.fsmonitor", "external-helper");
  assert.equal(await approval("git status", "readonly"), undefined);
  await git("config", "--unset", "core.fsmonitor");
  await git("config", "diff.external", "external-helper");
  assert.equal(await approval("git diff --stat", "readonly"), undefined);
  await git("config", "--unset", "diff.external");
  const previousRgConfig = process.env.RIPGREP_CONFIG_PATH;
  try {
    process.env.RIPGREP_CONFIG_PATH = join(cwd, "rg-config");
    assert.equal(await approval("rg verified scripts", "readonly"), undefined);
    assert.equal(await approval("rg --no-config verified scripts", "readonly"), "allow");
    assert.equal(await approval("rg -- verified --no-config", "readonly"), undefined);
  } finally {
    if (previousRgConfig === undefined) delete process.env.RIPGREP_CONFIG_PATH;
    else process.env.RIPGREP_CONFIG_PATH = previousRgConfig;
  }
  const agy = {
    toolCallId: "agy", kind: "execute", name: "run_command",
    rawInput: { CommandLine: "pnpm typecheck", Cwd: cwd, WaitMsBeforeAsync: 5000, toolSummary: "Run project typecheck" },
  };
  assert.equal(await automaticPermission(agy, cwd, mode, mcpServer), "allow");

  const pending = [
    "git push", "git fetch", ["git", "-c", "core.fsmonitor=outside", "status"], ["git", "diff", "--ext-diff"],
    ["git", "log", "--output=" + outside], ["git", "status", "--", ".git/config"],
    ["git", "diff", "--", "../outside.mjs"], ["git", "log", "--", ":(top)file"],
    "pnpm publish", "pnpm run publish", "pnpm install", "pnpm exec node", "pnpm run missing", "pnpm typecheck && git push",
    ["pnpm", "typecheck", "&&", "git", "push"],
    ["rg", "--pre", outside, "foo"], ["rg", "--follow", "foo"], ["rg", "foo", outside],
    ["rg", "foo", ".git"], "rg foo > output.txt", "node ./scripts/verify.mjs",
  ];
  for (const args of pending) assert.equal(await approval(args), undefined, JSON.stringify(args));
  assert.equal(await approval("git status", mode, join(cwd, "..")), undefined);
  assert.equal(await approval("pnpm typecheck", mode, join(cwd, "scripts")), undefined);

  await writeManifest({ ...scripts, typecheck: "node ./scripts/other.mjs" });
  assert.equal(await approval("pnpm typecheck"), undefined, "Changing a declared script requires approval");
  await writeManifest({ ...scripts, pretypecheck: "node ./scripts/other.mjs" });
  assert.equal(await approval("pnpm typecheck"), undefined, "An added lifecycle hook requires approval");
  await writeManifest(scripts);
  assert.equal(await approval("pnpm typecheck"), "allow");

  const normal = command("node ./scripts/verify.mjs");
  const prefix = await roomCommandPrefix(normal, cwd, mode);
  assert.equal(prefix, 'node "./scripts/verify.mjs"');
  assert.equal(await roomCommandPrefix(command(["node", "scripts/verify.mjs"]), cwd, mode), prefix);
  assert.equal(await roomCommandPrefix(normal, cwd, "readonly"), undefined);
  assert.notEqual(await roomCommandPrefix(command("node ./scripts/other.mjs"), cwd, mode), prefix);
  assert.notEqual(await roomCommandPrefix(command(["node", "verify.mjs"], join(cwd, "scripts")), cwd, mode), prefix);
  assert.equal(await roomCommandPrefix(command(["node", "./scripts/verify.mjs", "scripts/other.mjs"]), cwd, mode), prefix);
  assert.equal(await roomCommandPrefix(command(["node", "./scripts/verify.mjs", "./package.json"]), cwd, mode), prefix);
  for (const args of [
    "git push", "git status", "node -e x", "node ./scripts/verify.mjs --fix", "node ./scripts/verify.mjs && git push",
    ["node", "./scripts/verify.mjs", outside], ["node", "./scripts/verify.mjs", ".git/config"],
    ["node", "./scripts/verify.mjs", "./missing.txt"], ["node", "./scripts/verify.mjs", "./scripts"],
    ["node", "./scripts/verify.mjs", "package.json"], ["node", "./scripts/verify.mjs", "publish"], ["node", "../outside.mjs"],
  ]) {
    assert.equal(await roomCommandPrefix(command(args), cwd, mode), undefined, JSON.stringify(args));
  }

  const escape = join(cwd, "scripts", "escape.mjs");
  let linked = false;
  try {
    await symlink(outside, escape, "file");
    linked = true;
  } catch (error) {
    if (process.platform !== "win32" || !["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    console.log("Command policy: symlink case skipped because this Windows session cannot create file symlinks");
  }
  if (linked) {
    assert.equal(await approval(["rg", "console", "scripts/escape.mjs"]), undefined);
    assert.equal(await approval(["git", "diff", "--", "scripts/escape.mjs"]), undefined);
    assert.equal(await roomCommandPrefix(command(["node", escape]), cwd, mode), undefined);
    assert.equal(await roomCommandPrefix(command(["node", "scripts/verify.mjs", escape]), cwd, mode), undefined);
  }

  await verifyRoomGrant(prefix);
  await rm(join(cwd, "scripts", "verify.mjs"));
  assert.equal(await roomCommandPrefix(normal, cwd, mode), undefined, "A previously scoped script must still exist");
  console.log("Command policy: declared tasks, local Git and rg use bounded argv. Unsafe requests stay pending. Room keys revalidate script, cwd, operands and mode.");
} finally {
  await rm(root, { recursive: true, force: true });
}
