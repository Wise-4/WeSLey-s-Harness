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
import { automaticPermission, inspectToolPermission } from "../../packages/server/src/runtime/permission-policy.js";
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

async function verifyFilteredPnpm() {
  const worktree = join(await realpath(root), "pnpm fixture");
  const packages = join(worktree, "packages");
  const web = join(packages, "web");
  const shared = join(packages, "shared");
  const external = join(root, "external package");
  await Promise.all([mkdir(web, { recursive: true }), mkdir(shared, { recursive: true }), mkdir(external)]);
  const script = "node --test";
  const writePackage = (directory: string, name: string, extra?: object) =>
    writeFile(join(directory, "package.json"), JSON.stringify({ name, scripts: { typecheck: script, "custom:task": script }, ...extra }));
  const manifest = { dependencies: { "@fixture/shared": "workspace:*" } };
  const yaml = join(worktree, "pnpm-workspace.yaml");
  const mapping = 'packages:\n  - "packages/*"\n';
  await Promise.all([writeFile(yaml, mapping), writePackage(web, "@fixture/web", manifest),
    writePackage(shared, "@fixture/shared"), writePackage(external, "@fixture/shared")]);
  const git = (...args: string[]) => run("git", args, { cwd: worktree, windowsHide: true });
  await git("init", "--initial-branch=main", "--template=");
  const save = async () => {
    await git("add", "--", "pnpm-workspace.yaml", "packages");
    await git("-c", "user.name=myHarness fixture", "-c", "user.email=fixture@example.invalid",
      "-c", "commit.gpgsign=false", "commit", "-m", "Workspace fixtures");
  };
  await save();
  const exact = "pnpm --filter @fixture/web typecheck";
  const inspect = (value: string | string[] = exact, access: "edit" | "readonly" = "edit", base = worktree) =>
    inspectToolPermission(command(value, base), worktree, access, mcpServer);
  assert.deepEqual(await inspect(), { decision: "allow" });
  assert.deepEqual(await inspect("pnpm --filter @fixture/web run typecheck"), { decision: "allow" });
  assert.deepEqual(await inspect(exact, "readonly"), { decision: "deny" });
  assert.deepEqual(await inspect(exact, "edit", web), { decision: "deny" });
  for (const selector of ["@fixture/web...", "...@fixture/web", "web", "{packages/web}", "./packages/web", "@fixture/*"]) {
    assert.deepEqual(await inspect(["pnpm", "--filter", selector, "typecheck"]), { decision: "deny" }, selector);
  }
  for (const args of ["pnpm -r --filter @fixture/web typecheck", "pnpm --filter=@fixture/web typecheck",
    "pnpm -F @fixture/web typecheck", "pnpm --filter @fixture/web exec node", "pnpm --filter @fixture/web run custom:task",
    "pnpm --filter @fixture/web typecheck --filter @fixture/shared"]) {
    assert.deepEqual(await inspect(args), { decision: "deny" }, args);
  }
  await writePackage(web, "@fixture/web", { ...manifest, scripts: { typecheck: script, pretypecheck: "npm test" } });
  assert.deepEqual(await inspect(), { decision: "deny" });
  await writePackage(web, "@fixture/web", { ...manifest, scripts: { typecheck: "npm test" } });
  assert.deepEqual(await inspect(), { decision: "deny" });
  await writePackage(web, "@fixture/renamed", manifest);
  assert.deepEqual(await inspect(), { decision: "deny" });
  await writePackage(web, "@fixture/web", manifest);
  await writeFile(yaml, mapping + "# unreviewed mapping change\n");
  assert.deepEqual(await inspect(), { decision: "allow" }, "A workspace comment does not change package scope");
  await writeFile(yaml, mapping + '  - "../external package"\n');
  assert.deepEqual(await inspect(), { decision: "deny" });
  await writeFile(yaml, mapping);
  const duplicate = join(packages, "duplicate");
  await mkdir(duplicate);
  await writePackage(duplicate, "@fixture/web");
  assert.deepEqual(await inspect(), { decision: "deny" }, "A new untracked project can change pnpm's selector result");
  await save();
  assert.deepEqual(await inspect(), { decision: "deny" }, "Duplicate names in HEAD are ambiguous as well");
  await rm(duplicate, { recursive: true });
  await writePackage(web, "@fixture/web", { dependencies: { "@fixture/shared": "file:../../../external package" } });
  await save();
  assert.deepEqual(await inspect(), { decision: "deny" }, "An unchanged HEAD dependency may still point outside this worktree");
  await writePackage(web, "@fixture/web", manifest);
  await save();
  const linkedDirectory = join(packages, "linked");
  const linkType = process.platform === "win32" ? "junction" : "dir";
  await symlink(external, linkedDirectory, linkType);
  assert.deepEqual(await inspect(), { decision: "deny" }, "Workspace registration cannot follow a directory link");
  await rm(linkedDirectory);
  const scope = join(web, "node_modules", "@fixture");
  await mkdir(scope, { recursive: true });
  await symlink(external, join(scope, "shared"), linkType);
  assert.deepEqual(await inspect(), { decision: "deny" }, "A resolved installed dependency cannot leave the worktree");
  await rm(join(scope, "shared"));
  await symlink(web, join(scope, "shared"), linkType);
  assert.deepEqual(await inspect(), { decision: "deny" }, "A workspace install must resolve to the declared package");
  await rm(join(scope, "shared"));
  await symlink(shared, join(scope, "shared"), linkType);
  assert.deepEqual(await inspect(), { decision: "allow" }, "An internal pnpm workspace link keeps its existing scope");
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
  const scripts = {
    build: "node ./scripts/verify.mjs",
    test: "node --test",
    lint: "eslint .",
    typecheck: "tsc -p tsconfig.json && tsc -p scripts",
    "validate:exports": "node ./scripts/verify.mjs",
    "m1:accept": "node ./scripts/verify.mjs",
    "m3:accept": "node ./scripts/verify.mjs",
    "p0:accept": "node ./scripts/verify.mjs",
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
    "pnpm m1:accept", "pnpm m3:accept", "pnpm p0:accept",
    ["node", "--test", "scripts/verify.mjs"],
    "go test ./...", "go test -v ./scripts/...", "pytest -q scripts/verify.mjs", "python3 -m pytest -q",
    "mvn -B test", "cargo test --lib", "vitest run scripts/verify.mjs", "pnpm exec vitest run", "jest --runInBand",
  ];
  const inspect = [
    "git status -sb", ["git", "diff", "--stat", "--", "scripts/verify.mjs"], "git log --oneline -n 2",
    "rg --no-config --files scripts", ["rg", "--no-config", "-n", "verified", "scripts"],
  ];
  for (const args of editable) {
    assert.equal(await approval(args), "allow", JSON.stringify(args));
    assert.equal(await approval(args, "readonly"), "deny", JSON.stringify(args));
  }
  for (const args of inspect) {
    assert.equal(await approval(args), "allow", JSON.stringify(args));
    assert.equal(await approval(args, "readonly"), "allow", JSON.stringify(args));
  }
  await git("config", "core.fsmonitor", "external-helper");
  assert.equal(await approval("git status", "readonly"), "deny");
  await git("config", "--unset", "core.fsmonitor");
  await git("config", "diff.external", "external-helper");
  assert.equal(await approval("git diff --stat", "readonly"), "deny");
  await git("config", "--unset", "diff.external");
  const previousRgConfig = process.env.RIPGREP_CONFIG_PATH;
  try {
    process.env.RIPGREP_CONFIG_PATH = join(cwd, "rg-config");
    assert.equal(await approval("rg verified scripts", "readonly"), "deny");
    assert.equal(await approval("rg --no-config verified scripts", "readonly"), "allow");
    assert.equal(await approval("rg -- verified --no-config", "readonly"), "deny");
  } finally {
    if (previousRgConfig === undefined) delete process.env.RIPGREP_CONFIG_PATH;
    else process.env.RIPGREP_CONFIG_PATH = previousRgConfig;
  }
  const agy = {
    toolCallId: "agy", kind: "execute", name: "run_command",
    rawInput: { CommandLine: "pnpm typecheck", Cwd: cwd, WaitMsBeforeAsync: 5000, toolSummary: "Run project typecheck" },
  };
  assert.equal(await automaticPermission(agy, cwd, mode, mcpServer), "allow");

  const redlines = [
    "git push", "git fetch", ["git", "-c", "core.fsmonitor=outside", "status"], ["git", "diff", "--ext-diff"],
    ["git", "log", "--output=" + outside], ["git", "status", "--", ".git/config"],
    ["git", "diff", "--", "../outside.mjs"], ["git", "log", "--", ":(top)file"],
    "pnpm publish", "pnpm run publish", "pnpm install", "pnpm typecheck && git push",
    ["pnpm", "typecheck", "&&", "git", "push"],
    ["rg", "--pre", outside, "foo"], ["rg", "--follow", "foo"], ["rg", "foo", outside],
    ["rg", "foo", ".git"], "rg foo > output.txt", "git merge main",
    ["python3", "-c", "x"], ["python3", "-Ic", "x"], ["py", "-c", "x"], ["busybox", "sh", "-c", "x"],
    ["node", "--eval=x"], ["node", "--import", "./scripts/verify.mjs"],
    ["go", "test", "-exec", "tool", "./..."], ["cargo", "test", "--config=runner"],
    ["jest", "--globalSetup", "tool"], ["pnpm", "exec", "vitest", "run", "--require", "tool"],
    ["pnpm", "exec", "node", "-e", "x"], ["node", "C:outside.mjs"], [outside],
  ];
  for (const args of redlines) assert.equal(await approval(args), "deny", JSON.stringify(args));
  for (const args of ["pnpm run missing", "pnpm exec node", "node ./scripts/verify.mjs"]) {
    assert.equal(await approval(args), undefined, JSON.stringify(args));
  }
  assert.equal(await approval("git status", mode, join(cwd, "..")), "deny");
  assert.equal(await approval("pnpm typecheck", mode, join(cwd, "scripts")), undefined);

  await writeManifest({ ...scripts, typecheck: "node ./scripts/other.mjs" });
  assert.equal(await approval("pnpm typecheck"), undefined, "Changing a declared script requires approval");
  await writeManifest({ ...scripts, pretypecheck: "node ./scripts/other.mjs" });
  assert.equal(await approval("pnpm typecheck"), undefined, "An added lifecycle hook requires approval");
  await writeManifest(scripts);
  assert.equal(await approval("pnpm typecheck"), "allow");

  const normal = command("node ./scripts/verify.mjs");
  const workspaceGrant = async (call: AcpPermissionRequest["toolCall"], access: "edit" | "readonly" = mode) =>
    (await inspectToolPermission(call, cwd, access, mcpServer)).grantKey;
  const grantKey = 'command:node "./scripts/verify.mjs"';
  assert.equal(await workspaceGrant(normal), grantKey);
  assert.equal(await workspaceGrant(command(["node", "scripts/verify.mjs"])), grantKey);
  assert.equal(await workspaceGrant(normal, "readonly"), undefined);
  assert.notEqual(await workspaceGrant(command("node ./scripts/other.mjs")), grantKey);
  assert.notEqual(await workspaceGrant(command(["node", "verify.mjs"], join(cwd, "scripts"))), grantKey);
  assert.equal(await workspaceGrant(command(["node", "./scripts/verify.mjs", "scripts/other.mjs"])), grantKey);
  assert.equal(await workspaceGrant(command(["node", "./scripts/verify.mjs", "./package.json"])), grantKey);
  for (const args of [
    "git push", "git status", "node -e x", "node ./scripts/verify.mjs --fix", "node ./scripts/verify.mjs && git push",
    ["node", "./scripts/verify.mjs", outside], ["node", "./scripts/verify.mjs", ".git/config"],
    ["node", "./scripts/verify.mjs", "./missing.txt"], ["node", "./scripts/verify.mjs", "./scripts"],
    ["node", "./scripts/verify.mjs", "package.json"], ["node", "./scripts/verify.mjs", "publish"], ["node", "../outside.mjs"],
  ]) {
    assert.equal(await workspaceGrant(command(args)), undefined, JSON.stringify(args));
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
    assert.equal(await approval(["rg", "console", "scripts/escape.mjs"]), "deny");
    assert.equal(await approval(["git", "diff", "--", "scripts/escape.mjs"]), "deny");
    assert.equal(await workspaceGrant(command(["node", escape])), undefined);
    assert.equal(await workspaceGrant(command(["node", "scripts/verify.mjs", escape])), undefined);
    const dangling = join(cwd, "scripts", "dangling");
    await symlink(join(root, "missing-parent"), dangling, "file");
    assert.equal(await automaticPermission({ toolCallId: "dangling", kind: "edit",
      rawInput: { path: join(dangling, "created.txt") } }, cwd, mode, mcpServer), "deny");
    await symlink(outside, join(cwd, "escape-spec.mjs"), "file");
    assert.equal(await approval("vitest run escape-spec.mjs"), "deny");
  }

  const agySearch = {
    toolCallId: "agy-search", kind: "other", name: "mcp_agy-fast_fast_batch_search",
    rawInput: { cwd, queries: [{ type: "text", pattern: "local topic", path: "scripts" }], toolSummary: "Search" },
  };
  assert.equal((await inspectToolPermission(agySearch, cwd, "readonly", mcpServer)).grantKey, "mcp:agy-fast_fast");
  assert.equal((await inspectToolPermission({ ...agySearch, rawInput: { cwd, queries: [{ type: "glob", pattern: "scripts/**/*.{mjs,ts}" }] } },
    cwd, "readonly", mcpServer)).grantKey, "mcp:agy-fast_fast");
  assert.equal((await inspectToolPermission({ ...agySearch, name: "mcp_agy-fast_fast_other" }, cwd, "readonly", mcpServer)).grantKey, undefined);
  assert.equal((await inspectToolPermission({ ...agySearch, name: "mcp_agy-fast_fast_delete_file" },
    cwd, mode, mcpServer)).decision, "deny");
  assert.equal((await inspectToolPermission({ ...agySearch, rawInput: { ...agySearch.rawInput, action: "delete" } },
    cwd, mode, mcpServer)).decision, "deny");
  assert.equal((await inspectToolPermission({ ...agySearch, mcp: { server: "foreign", tool: "write_file" } },
    cwd, "readonly", mcpServer)).decision, "deny");
  assert.equal((await inspectToolPermission({ ...agySearch, rawInput: { ...agySearch.rawInput, cwd: join(cwd, "..") } },
    cwd, "readonly", mcpServer)).decision, "deny");
  const outline = { ...agySearch, name: "mcp_agy-fast_fast_quick_outline",
    rawInput: { cwd, paths: ["scripts/verify.mjs"] } };
  const slices = { ...agySearch, name: "mcp_agy-fast_fast_read_slices",
    rawInput: { cwd, outlines: ["scripts/verify.mjs"], slices: [{ path: "scripts/other.mjs", ranges: [[1, 2]] }],
      lineRanges: [join(cwd, "scripts", "verify.mjs") + ":1-2,4"] } };
  for (const tool of [outline, slices]) {
    assert.equal((await inspectToolPermission(tool, cwd, "readonly", mcpServer)).grantKey, "mcp:agy-fast_fast");
    assert.deepEqual(await inspectToolPermission({ ...tool, kind: "execute" }, cwd, "readonly", mcpServer), { decision: "deny" });
  }
  const invalidAgy = [
    { ...outline, rawInput: { cwd, paths: [outside] } },
    { ...outline, rawInput: { cwd, files: ["scripts/verify.mjs"] } },
    { ...slices, rawInput: { cwd, slices: [outside + ":1-3"] } },
    { ...slices, rawInput: { cwd, lineRanges: [outside + ":1-3"] } },
    { ...slices, rawInput: { cwd, slices: [{ path: "../outside.mjs", ranges: [[1, 3]] }] } },
    { ...slices, rawInput: { cwd, slices: [{ path: "scripts/verify.mjs", ranges: [[1, 3]], options: { path: outside } }] } },
    { ...slices, rawInput: { cwd, lineRanges: ["scripts/other.mjs:bad"] } },
    { ...agySearch, rawInput: { cwd, queries: [{ type: "text", pattern: "fixture", path: outside }] } },
    { ...agySearch, rawInput: { cwd, queries: [{ type: "git", pattern: "status" }] } },
    ...["../*","/etc/*","C:/Windows/*",".git/**","{scripts,..}/**"].flatMap((glob) => [
      { ...agySearch, rawInput: { cwd, queries: [{ type: "glob", pattern: glob }] } },
      { ...agySearch, rawInput: { cwd, queries: [{ type: "text", pattern: "fixture", glob }] } },
    ]),
    { ...agySearch, rawInput: { cwd, queries: ["legacy unvalidated query"] } },
    ...["apply_edits", "run_checks", "read_spill_file"].map((name) => ({
      ...agySearch, name: "mcp_agy-fast_fast_" + name, kind: "read",
    })),
  ];
  if (linked) invalidAgy.push({ ...slices, rawInput: { cwd, lineRanges: ["scripts/escape.mjs:1-3"] } });
  for (const request of invalidAgy) {
    assert.deepEqual(await inspectToolPermission(request, cwd, "readonly", mcpServer), { decision: "deny" }, JSON.stringify(request));
  }
  for (const name of ["mcp_agy-fast_fast_apply_edits", "mcp_agy-fast_fast_run_checks"]) {
    assert.deepEqual(await inspectToolPermission({ ...agySearch, name }, cwd, mode, mcpServer), { decision: "deny" });
  }
  const ambiguousRead = { toolCallId: "ambiguous", kind: "read", name: "mcp_unknown_read_file",
    rawInput: { cwd, path: "scripts/verify.mjs" } };
  assert.deepEqual(await inspectToolPermission(ambiguousRead, cwd, "readonly", mcpServer), {
    decision: undefined,
  });
  assert.equal(await automaticPermission({ ...ambiguousRead, kind: "other", name: "write_special" },
    cwd, "readonly", mcpServer), "deny");

  await verifyFilteredPnpm();
  await verifyApprovalScopes(grantKey);
  await rm(join(cwd, "scripts", "verify.mjs"));
  assert.equal(await workspaceGrant(normal), undefined, "A previously scoped script must still exist");
  assert.deepEqual(await inspectToolPermission(
    { toolCallId: "claude-mcp", name: "mcp__myharness-mcp__list_knowledge_index", title: "myharness-mcp: list_knowledge_index", kind: "other", rawInput: { scope: "all" } },
    cwd, "readonly", "myharness-mcp", "ask_unknown",
  ), { decision: "allow" });
  assert.deepEqual(await inspectToolPermission(
    { toolCallId: "claude-mcp-stale", name: "mcp__myharness-mcp-old__search_memory", title: "stale", kind: "other", rawInput: {} },
    cwd, "readonly", "myharness-mcp", "full_auto",
  ), { decision: "deny" });
  assert.deepEqual(await inspectToolPermission(
    { toolCallId: "web-fetch", name: "WebFetch", title: "Fetch docs", kind: "fetch", rawInput: { url: "https://example.com" } },
    cwd, "readonly", "myharness-mcp", "full_auto",
  ), { decision: "allow" });
  assert.deepEqual(await inspectToolPermission(
    { toolCallId: "full-auto-push", name: "Bash", title: "Push", kind: "execute", rawInput: { command: "git push origin main" } },
    cwd, "edit", "myharness-mcp", "full_auto",
  ), { decision: "deny" });
  assert.deepEqual(await inspectToolPermission(
    { toolCallId: "full-auto-mcp-publish", mcp: { server: "fixture", tool: "run" },
      rawInput: { arguments: { command: "pnpm publish" } } },
    cwd, "edit", "myharness-mcp", "full_auto",
  ), { decision: "deny" });
  assert.deepEqual(await inspectToolPermission(
    { toolCallId: "full-auto-ro-edit", name: "Edit", title: "Edit", kind: "edit", rawInput: { file_path: join(cwd, "a.ts") } },
    cwd, "readonly", "myharness-mcp", "full_auto",
  ), { decision: "deny" });
  const fullAutoRead = (call: AcpPermissionRequest["toolCall"]) =>
    inspectToolPermission(call, cwd, "readonly", mcpServer, "full_auto");
  for (const args of [["git", "status", "--short"], ["rg", "--no-config", "verified", "scripts"]]) {
    assert.deepEqual(await fullAutoRead(command(args)), { decision: "allow" });
  }
  for (const args of [["touch", "new.txt"], ["node", "scripts/other.mjs"], "echo changed > package.json"]) {
    assert.deepEqual(await fullAutoRead(command(args)), { decision: "deny" });
  }
  assert.deepEqual(await fullAutoRead({ toolCallId: "full-auto-mcp-execute", kind: "other",
    mcp: { server: "fixture", tool: "run" }, rawInput: { arguments: { command: ["mkdir", "new"] } } }), { decision: "deny" });
  assert.deepEqual(await fullAutoRead({ toolCallId: "full-auto-experiment", kind: "execute",
    name: "mcp__myharness-mcp__run_experiment_in_sandbox", rawInput: { command: { command: "git", args: ["ls-files"] } } }), { decision: "allow" });
  assert.deepEqual(await inspectToolPermission(command(["touch", "new.txt"]), cwd, "edit", mcpServer, "full_auto"), { decision: "allow" });
  for (const path of [outside, ".git/config"]) {
    const call = { toolCallId: "full-auto-scope", rawInput: { path } };
    assert.deepEqual(await inspectToolPermission({ ...call, name: "read_file" }, cwd, "readonly", mcpServer, "full_auto"), { decision: "deny" });
    assert.deepEqual(await inspectToolPermission({ ...call, name: "write_file" }, cwd, "edit", mcpServer, "full_auto"), { decision: "deny" });
  }
  for (const policy of ["full_auto", "ask_unknown", "auto_deny"] as const) {
    const execution = { toolCallId: "leader-execution", name: "mcp__myharness-mcp__delegate_execution", kind: "other" };
    const readonlyBatch = { toolCallId: "leader-readonly", name: "mcp__myharness-mcp__delegate_readonly_batch", kind: "other" };
    assert.deepEqual(await inspectToolPermission(execution, cwd, "readonly", mcpServer, policy), { decision: "deny" });
    assert.deepEqual(await inspectToolPermission(readonlyBatch, cwd, "readonly", mcpServer, policy, true), { decision: "allow" });
    assert.deepEqual(await inspectToolPermission({ ...execution, name: "delegate_execution", mcp: { server: "other", tool: "delegate_execution" } },
      cwd, "readonly", mcpServer, policy, true), { decision: "deny" });
  }
  console.log("Command policy: automatic local work, hard redlines, scoped file and cwd checks, validated MCP identities, Claude double-underscore MCP and full_auto guardrails passed.");
} finally {
  await rm(root, { recursive: true, force: true });
}
