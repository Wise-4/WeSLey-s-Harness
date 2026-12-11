import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { join, sep } from "node:path";
import { promisify } from "node:util";
import type { AcpPermissionRequest } from "../../packages/server/src/acp/acp-client.js";
import { inspectToolPermission } from "../../packages/server/src/runtime/permission-policy.js";
const root = await mkdtemp(join(tmpdir(), "myharness-command-policy-"));
const cwd = join(await realpath(root), "worktree fixture");
const outside = join(await realpath(root), "outside.mjs");
const mcpServer = "myharness-mcp";
const mode = "edit";

function command(value: string | string[], base = cwd): AcpPermissionRequest["toolCall"] {
  return { toolCallId: "fixture", kind: "execute", name: "run_shell_command", rawInput: { command: value, cwd: base } };
}

try {
  await mkdir(cwd);
  await writeFile(outside, "example");
  const personal = (call: AcpPermissionRequest["toolCall"], access: "edit" | "readonly" = mode) =>
    inspectToolPermission(call, cwd, access, mcpServer);
  for (const value of [
    "pnpm --filter @fixture/web typecheck", "git merge local", "git push origin HEAD", "git -C ./repo push origin HEAD",
    "npm publish", "gh pr view", "gh release create v1", "glab mr list", "curl -X POST http://localhost/repo", "node --test other.mjs",
  ]) {
    assert.deepEqual(await personal(command(value, root)), { decision: "allow" }, value);
  }
  for (const value of [
    "echo value > .git/HEAD",
    'echo value > "C:\\Program Files\\repo\\.git\\HEAD"',
    "rm -rf .git/config",
    "git push; echo value > .git/HEAD",
  ]) {
    assert.deepEqual(await personal(command(value)), { decision: "deny" }, value);
  }
  assert.deepEqual(await inspectToolPermission(command("git push"), cwd, "readonly", mcpServer), { decision: "deny" });
  const file = (name: string, path: string): AcpPermissionRequest["toolCall"] => ({
    toolCallId: name, name, rawInput: { path },
  });
  assert.deepEqual(await personal(file("Read", outside), "readonly"), { decision: "allow" });
  assert.deepEqual(await personal(file("Write", outside), "readonly"), { decision: "deny" });
  assert.deepEqual(await personal(file("Read", join(cwd, ".git", "HEAD"))), { decision: "allow" });
  assert.deepEqual(await personal(file("MultiEdit", join(cwd, ".git", "config"))), { decision: "deny" });
  const hostTool = { toolCallId: "host", mcp: { server: "local", tool: "render" } };
  assert.deepEqual(await personal(hostTool), { decision: "allow" });
  assert.deepEqual(await personal(command("git diff --stat"), "readonly"), { decision: "allow" });
  assert.deepEqual(await personal(command("node local-file.js"), "readonly"), { decision: "deny" });
  const apply = { toolCallId: "patch", name: "apply_patch", rawInput: "*** Update File: .git/config\n" };
  assert.deepEqual(await personal(apply), { decision: "deny" });
  for (const write of [file("Write", join(cwd, "memory", "preference.md")), command('echo text > "' + join(cwd, "memory", "preference.md") + '"')]) {
    assert.deepEqual(await inspectToolPermission(write, cwd, "edit", mcpServer, [], join(cwd, "memory")), { decision: "deny" });
  }
  assert.deepEqual(await personal(hostTool, "readonly"), { decision: "deny" });
  for (const name of ["mcp_myharness-mcp_list_knowledge_index", "mcp__myharness-mcp__list_knowledge_index"]) {
    assert.deepEqual(await personal({ toolCallId: name, name }), { decision: "allow" });
  }
  assert.deepEqual(await personal({ toolCallId: "stale", name: "mcp__myharness-mcp-stale__list_knowledge_index" }), { decision: "deny" });
  const dispatch = { toolCallId: "action", name: "mcp__myharness-mcp__assign_astra" };
  assert.deepEqual(await personal(dispatch), { decision: "deny" });
  assert.deepEqual(await inspectToolPermission(dispatch, cwd, "readonly", mcpServer, ["assign_astra"]), { decision: "allow" });
  // Reproduce the adapter's absolute Git spelling against a local bare origin, with no external network.
  const repo = join(await realpath(root), "remote ref fixture");
  const origin = join(await realpath(root), "bare origin");
  const run = promisify(execFile);
  const runGit = async (program: string, args: string[], directory = repo) => (await run(program, args, { cwd: directory, windowsHide: true,
    env: { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "file", GIT_OPTIONAL_LOCKS: "0" } })).stdout.trim();
  await mkdir(repo);
  await runGit("git", ["init", "--initial-branch=preonline", "--template="]);
  await runGit("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "original"]);
  await runGit("git", ["clone", "--bare", "--template=", "--no-hardlinks", repo, origin]);
  await runGit("git", ["remote", "add", "origin", origin]);
  const safeQuery = (value: string | string[], directory = repo) => inspectToolPermission(command(value, directory), repo, "readonly", mcpServer);
  const applesGit = join(sep, "Library", "Developer", "CommandLineTools", "usr", "bin", "git");
  const program = process.platform === "darwin" && existsSync(applesGit) ? applesGit : "git";
  const query = ["ls-remote", "origin", "refs/heads/preonline"];
  const snapshot = () => Promise.all([
    runGit("git", ["show-ref"]), runGit("git", ["ls-files", "--stage"]), runGit("git", ["status", "--porcelain=v1"]),
    runGit("git", ["show-ref"], origin),
  ]);
  const before = await snapshot();
  for (const call of [command([program, ...query], repo), command([program, ...query].join(" "), repo),
    { ...command("", repo), rawInput: { command: program, args: query, cwd: repo } }]) {
    assert.deepEqual(await inspectToolPermission(call, repo, "readonly", mcpServer), { decision: "allow" });
  }
  assert.equal(await runGit(program, query), (await runGit("git", ["rev-parse", "HEAD"])) + "\trefs/heads/preonline");
  assert.deepEqual(await snapshot(), before);
  for (const ambiguous of [
    join(cwd, "git") + " ls-remote origin refs/heads/preonline",
    "git ls-remote not-configured refs/heads/preonline", "git ls-remote example.invalid:repo refs/heads/preonline",
    "git ls-remote --upload-pack=custom origin refs/heads/preonline", "git ls-remote origin refs/heads/*",
    "git ls-remote origin refs/heads/a..b", "GIT_SSH_COMMAND=ssh git ls-remote origin refs/heads/preonline",
    "git ls-remote origin refs/heads/preonline; pwd",
  ]) assert.deepEqual(await safeQuery(ambiguous), { decision: "deny" }, ambiguous);
  assert.deepEqual(await safeQuery(["git", ...query], origin), { decision: "deny" });
  const alteredEnv = { ...command("", repo), rawInput: { command: ["git", ...query], env: { GIT_SSH_COMMAND: "ssh" } } };
  assert.deepEqual(await inspectToolPermission(alteredEnv, repo, "readonly", mcpServer), { decision: "deny" });
  // Permission preflight reads configuration only, even for a network origin.
  await runGit("git", ["remote", "add", "upstream", "https://example.invalid/project.git"]);
  assert.deepEqual(await safeQuery(["git", "ls-remote", "upstream", "refs/tags/release"]), { decision: "allow" });
  await runGit("git", ["remote", "add", "alternate", "fixture-helper::unused"]);
  assert.deepEqual(await safeQuery(["git", "ls-remote", "alternate", "refs/heads/preonline"]), { decision: "deny" });
  await runGit("git", ["config", "remote.origin.uploadpack", "custom-upload-pack"]);
  assert.deepEqual(await safeQuery(["git", ...query]), { decision: "deny" });

  await mkdir(join(cwd, ".git"));
  await symlink(join(cwd, ".git"), join(cwd, "alias"), process.platform === "win32" ? "junction" : "dir");
  assert.deepEqual(await personal(file("Write", join(cwd, "alias", "HEAD"))), { decision: "deny" });
  console.log("Tool policy: personal edit pass-through, Git metadata, managed memory, read-only turns, exact Git remote refs and turn-scoped MCP actions passed.");
} finally {
  await rm(root, { recursive: true, force: true });
}
