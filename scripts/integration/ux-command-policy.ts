import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  for (const value of ["pnpm --filter @fixture/web typecheck", "git merge local", "gh pr view", "glab mr list", "node --test other.mjs"]) {
    assert.deepEqual(await personal(command(value, root)), { decision: "allow" }, value);
  }
  for (const value of ["git push", "git -C ./repo push origin HEAD", '"git" "push"', "git status && git push", "npm publish",
    "pnpm publish", "yarn publish", "bun publish", "cargo publish", "podman push example", "git update-ref refs/heads/local HEAD", "gh release create v1", "glab mr merge 1", "echo value > .git/HEAD",
    "git -c safe.directory=/tmp push", "git -p push", "npm --workspace example publish",
    'echo value > "C:\\Program Files\\repo\\.git\\HEAD"', "gh api repos/demo/releases --method POST", "curl -X PATCH http://localhost/repo"]) {
    assert.deepEqual(await personal(command(value)), { decision: "deny" }, value);
  }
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
  await mkdir(join(cwd, ".git"));
  await symlink(join(cwd, ".git"), join(cwd, "alias"), process.platform === "win32" ? "junction" : "dir");
  assert.deepEqual(await personal(file("Write", join(cwd, "alias", "HEAD"))), { decision: "deny" });
  console.log("Tool policy: personal local access, remote writes, Git metadata, read-only turns and turn-scoped MCP actions passed.");
} finally {
  await rm(root, { recursive: true, force: true });
}
