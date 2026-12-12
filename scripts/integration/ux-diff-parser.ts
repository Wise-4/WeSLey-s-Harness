import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { parsePatch } from "../../packages/shared/src/index.js";

const run = promisify(execFile);
const root = await mkdtemp(join(tmpdir(), "myharness-diff-parser-"));
const git = async (...args: string[]) => (await run("git", args, { cwd: root, windowsHide: true })).stdout;
const oldName = "src/旧名 with space.txt";
const newName = "src/新名 with space.txt";
const content = Array.from({ length: 20 }, (_, index) => `Line ${index + 1} is part of the rename fixture\n`).join("");

try {
  await git("init", "--initial-branch=main", "--template=");
  await git("config", "core.quotePath", "true");
  await git("config", "core.autocrlf", "false");
  await mkdir(join(root, "src"));
  await writeFile(join(root, oldName), content);
  await writeFile(join(root, "binary b file.bin"), Buffer.from([0, 2, 200]));
  await writeFile(join(root, "mode only.txt"), "unchanged contents\n");
  await writeFile(join(root, "markers.txt"), "--flag\nkeep this line\n");
  await writeFile(join(root, "removed.txt"), "removed\nlast line");
  await git("add", "--all");
  await git("-c", "user.name=myHarness fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", "commit", "-m", "Diff baseline");

  await rename(join(root, oldName), join(root, newName));
  await writeFile(join(root, newName), content.replace("Line 2 is part", "Line 2 changed during"));
  await writeFile(join(root, "binary b file.bin"), Buffer.from([0, 7, 200]));
  await writeFile(join(root, "markers.txt"), "++replacement\nkeep this line\n");
  await rm(join(root, "removed.txt"));
  await writeFile(join(root, "added b file.txt"), "first addition\nsecond addition");
  await git("add", "--all");
  await git("update-index", "--chmod=+x", "--", "mode only.txt");
  const options = ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-color", "-M"];
  const [patch, names] = await Promise.all([
    git(...options, "--patch", "HEAD", "--"),
    git(...options, "--name-only", "-z", "HEAD", "--"),
  ]);
  assert(/rename to "src\/\\[0-7]{3}/.test(patch), "Fixture must exercise Git's C-quoted file names");
  const paths = names.split("\0").filter(Boolean);
  const files = parsePatch(patch, paths);
  const summary = parsePatch(patch, [], false);
  assert.deepEqual(summary, files.map((file) => ({ ...file, lines: [] })));
  assert.deepEqual(files.map(({ path }) => path), paths);
  const byName = new Map(files.map((file) => [file.path, file]));
  const renamed = byName.get(newName)!;
  assert.equal(renamed.previousPath, oldName);
  assert.deepEqual([renamed.additions, renamed.deletions], [1, 1]);
  assert.deepEqual([byName.get("added b file.txt")?.additions, byName.get("removed.txt")?.deletions], [2, 2]);
  assert.equal(byName.get("binary b file.bin")?.binary, true);
  assert.deepEqual([byName.get("binary b file.bin")?.additions, byName.get("binary b file.bin")?.deletions], [0, 0]);
  assert(byName.get("mode only.txt")?.lines.some(({ text, kind }) => kind === "metadata" && text.startsWith("new mode ")));
  assert(byName.get("removed.txt")?.lines.some(({ text, kind }) => kind === "metadata" && text.startsWith("\\ No newline")));
  assert.deepEqual(byName.get("markers.txt")?.lines.slice(-3), [
    { text: "---flag", kind: "remove", before: 1 },
    { text: "+++replacement", kind: "add", after: 1 },
    { text: " keep this line", kind: "context", before: 2, after: 2 },
  ]);
  console.log(`Diff parser passed on ${files.length} real Git patches with renamed Unicode paths, binary and mode-only metadata, and exact counts.`);
} finally {
  await rm(root, { recursive: true, force: true });
}
