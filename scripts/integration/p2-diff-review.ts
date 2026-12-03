import assert from "node:assert/strict";
import { findRoleMentions, resolveMessageRoutePreview, type RoleProfile } from "../../packages/shared/src/index.js";
import { diffAnchor, diffAnchorKey, formatDiffReview } from "../../packages/web/src/diff-review.js";
import { parsePatch } from "../../packages/web/src/patch.js";

const patch = `diff --git a/src/old.ts b/src/new.ts
similarity index 75%
rename from src/old.ts
rename to src/new.ts
--- a/src/old.ts
+++ b/src/new.ts
@@ -9,2 +11,2 @@
 context
-  const value = "@old";
+  const value = "@new";
@@ -42,1 +44,1 @@
-previous
+current
`;
const [file] = parsePatch(patch, ["src/new.ts"]);
assert(file);
const removed = file.lines.find(({ kind }) => kind === "remove")!;
const added = file.lines.find(({ kind }) => kind === "add")!;
const last = file.lines.findLast(({ kind }) => kind === "add")!;
const before = diffAnchor(file, removed, "before")!;
const after = diffAnchor(file, added, "after")!;
assert.equal(diffAnchor(file, removed, "after"), undefined);
assert.deepEqual(before, { path: "src/old.ts", side: "before", line: 10, code: '  const value = "@old";' });
assert.deepEqual(after, { path: "src/new.ts", side: "after", line: 12, code: '  const value = "@new";' });
assert.equal(diffAnchor(file, last, "after")?.line, 44);
assert.notEqual(diffAnchorKey(after), diffAnchorKey({ ...after, code: "edited after comment" }));

const text = formatDiffReview("writer", [
  { anchor: before, body: "保留数据兼容，参考 @example。" },
  { anchor: after, body: "处理空数据。\n~~~\n@escaped\n~~~~" },
]);
assert.match(text, /变更前第 10 行\n~~~text\n文件 "src\/old\.ts"\n代码\n  const value/);
assert.match(text, /变更后第 12 行\n~~~~~text\n文件 "src\/new\.ts"/);
assert.deepEqual(findRoleMentions(text).map(({ handle }) => handle), ["writer"]);
const role = (handle: string, defaultAccess: RoleProfile["defaultAccess"]): RoleProfile => ({
  id: handle, handle, displayName: handle, acpCommand: "node", acpArgs: [], rolePrompt: handle, profileVersion: 1, defaultAccess,
});
const finalCommitSha = "0123456789abcdef0123456789abcdef01234567";
assert.deepEqual(resolveMessageRoutePreview({ text, reviewTaskHead: finalCommitSha }, {
  status: "idle", taskState: { mandateEpoch: 2, worktreePath: "task-dir", finalCommitSha },
}, [role("writer", "code"), role("auditor", "audit")]), { kind: "start", writerRoleId: "writer", auditRoleId: "auditor" });
console.log("P2 Diff review: rename paths, both numeric hunk sides, snippet fidelity, quote-safe draft and shared code route passed.");
