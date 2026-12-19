import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { RoomFileContent, RoomFileDirectory, RoomFileSearch } from "../../packages/shared/src/index.js";
import { createTaskWorktree, roomTaskFileRoot } from "../../packages/server/src/git/git-guard.js";
import type { startDaemon } from "../../packages/server/src/index.js";
import { HttpError } from "../../packages/server/src/runtime/inputs.js";
import {
  readRoomDirectory, readRoomFile, roomFileError, roomFileLimits, roomFilePathParts, roomFileSource,
  searchRoomFiles, validateRoomFileReference,
} from "../../packages/server/src/transport/room-files.js";
import { Store, type RoomRecord, type WorkspaceRecord } from "../../packages/server/src/storage/store.js";

const run = promisify(execFile);
const temporary = await mkdtemp(join(tmpdir(), "myharness-v3-files-"));
const root = await realpath(temporary);
const repo = join(root, "repo");
const other = join(root, "other");
const data = join(root, "state");
const git = async (cwd: string, ...args: string[]) => (await run("git", args, { cwd, windowsHide: true })).stdout.trimEnd();
const denied = async (status: number, action: () => Promise<unknown>) => assert.rejects(
  async () => { try { return await action(); } catch (error) { roomFileError(error); } },
  (error: unknown) => error instanceof HttpError && error.status === status,
);
let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
try {
  for (const path of [repo, other]) {
    await mkdir(path);
    await git(path, "init", "--initial-branch=main", "--template=");
    await writeFile(join(path, "same.txt"), path === repo ? "repository\n" : "other repository\n");
    await writeFile(join(path, ".gitignore"), ".env\nignored/\nignored.txt\n");
    await writeFile(join(path, ".editorconfig"), "root = true\n");
    await mkdir(join(path, ".config"));
    await writeFile(join(path, ".config", "tracked.json"), "{}\n");
    await git(path, "add", "--all");
    await git(path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "Fixture");
  }
  const beforeHead = await git(repo, "rev-parse", "HEAD");
  await writeFile(join(repo, "same.txt"), "uncommitted repository\n");
  await writeFile(join(repo, "new.md"), "# New Markdown\n![blocked](https://example.invalid/private.png)\n");
  await writeFile(join(repo, "a[1].txt"), "literal pathspec\n");
  await writeFile(join(repo, "a1.txt"), "different literal name\n");
  await writeFile(join(repo, ".env"), "secret\n");
  await writeFile(join(repo, ".hidden.txt"), "hidden\n");
  await writeFile(join(repo, "ignored.txt"), "secret\n");
  await mkdir(join(repo, "ignored"));
  await writeFile(join(repo, "ignored", "secret.txt"), "secret\n");
  await writeFile(join(repo, ".config", "untracked.json"), "{\"secret\":true}\n");
  const visible = await readRoomDirectory(repo, "repo", "");
  assert(visible.entries.some(({ path }) => path === "new.md"));
  assert(visible.entries.some(({ path }) => path === ".editorconfig"));
  assert(visible.entries.some(({ path }) => path === ".config"));
  for (const path of [".git", ".env", ".hidden.txt", "ignored.txt", "ignored"]) assert(!visible.entries.some((entry) => entry.path === path));
  assert.deepEqual((await readRoomDirectory(repo, "repo", ".config")).entries.map(({ path }) => path), [".config/tracked.json"]);
  assert.equal((await readRoomFile(repo, "repo", "same.txt")).text, "uncommitted repository\n");
  assert.equal((await readRoomFile(other, "repo", "same.txt")).text, "other repository\n");
  assert.equal((await readRoomFile(repo, "repo", "new.md")).format, "markdown");
  assert.equal((await readRoomFile(repo, "repo", "a[1].txt")).text, "literal pathspec\n");
  await validateRoomFileReference(repo, "new.md");
  assert.deepEqual((await searchRoomFiles(repo, "repo", " NEW ")).paths, ["new.md"]);
  assert.deepEqual((await searchRoomFiles(repo, "repo", ".config")).paths, [".config/tracked.json"]);
  assert.deepEqual((await searchRoomFiles(repo, "repo", "ignored")).paths, []);
  assert.deepEqual((await searchRoomFiles(repo, "repo", "[1]")).paths, ["a[1].txt"]);
  if (process.platform !== "win32") {
    await writeFile(join(repo, "asterisk*file.txt"), "literal star\n");
    await writeFile(join(repo, "asteriskXfile.txt"), "different literal name\n");
    assert.deepEqual((await searchRoomFiles(repo, "repo", "asterisk*file")).paths, ["asterisk*file.txt"]);
  }
  await denied(400, () => searchRoomFiles(repo, "repo", " "));
  await denied(400, () => searchRoomFiles(repo, "repo", "中".repeat(Math.ceil(roomFileLimits.queryBytes / 3))));
  await denied(400, () => searchRoomFiles(repo, "repo", "a\0b"));
  for (const path of [".env", ".hidden.txt", "ignored.txt", "ignored/secret.txt", ".config/untracked.json"]) {
    await denied(403, () => readRoomFile(repo, "repo", path));
    await denied(403, () => validateRoomFileReference(repo, path));
  }
  for (const path of ["../same.txt", "/same.txt", "a\\same.txt", "a//same.txt", "./same.txt", "C:hello", "a\0.txt", "a\n.txt", "a/".repeat(65) + "b.txt"]) {
    await denied(400, () => readRoomFile(repo, "repo", path));
  }
  await denied(400, () => readRoomFile(repo, "repo", "x".repeat(roomFileLimits.pathBytes + 1)));
  await denied(400, () => readRoomFile(repo, "repo", "中".repeat(Math.ceil(roomFileLimits.pathBytes / 3))));
  await denied(403, () => readRoomFile(repo, "repo", ".git/config"));
  await denied(403, () => readRoomDirectory(repo, "repo", ".GIT"));
  await denied(404, () => readRoomFile(repo, "repo", "missing.txt"));
  await denied(403, () => readRoomFile(repo, "repo", "ignored"));
  assert.equal(roomFileSource(null), "repo");
  assert.throws(() => roomFileSource("outside"), HttpError);
  assert.equal(roomFilePathParts("x".repeat(roomFileLimits.pathBytes), true).length, 1);
  assert.throws(() => roomFilePathParts("x".repeat(roomFileLimits.pathBytes + 1), true), HttpError);
  assert.equal(roomFilePathParts("中".repeat(1365) + "x", true).length, 1);
  assert.throws(() => roomFilePathParts("中".repeat(1365) + "xx", true), HttpError);
  assert.equal(roomFilePathParts(Array.from({ length: roomFileLimits.depth }, () => "x").join("/")).length, roomFileLimits.depth);
  assert.throws(() => roomFilePathParts(Array.from({ length: roomFileLimits.depth + 1 }, () => "x").join("/")), HttpError);
  const metadataRepo = join(root, "separate-metadata");
  await mkdir(metadataRepo);
  await git(metadataRepo, "init", "--initial-branch=main", "--template=", "--separate-git-dir", join(metadataRepo, "metadata"));
  await writeFile(join(metadataRepo, "metadata", "private.txt"), "Git metadata must not be exposed\n");
  await denied(403, () => readRoomFile(metadataRepo, "repo", "metadata/private.txt"));
  assert.deepEqual((await searchRoomFiles(metadataRepo, "repo", "private")).paths, []);
  assert(!(await readRoomDirectory(metadataRepo, "repo", "")).entries.some(({ path }) => path === "metadata"));

  await writeFile(join(repo, "limit.txt"), "x".repeat(roomFileLimits.bytes));
  assert.equal((await readRoomFile(repo, "repo", "limit.txt")).size, roomFileLimits.bytes);
  await writeFile(join(repo, "limit.txt"), "x".repeat(roomFileLimits.bytes + 1));
  await denied(413, () => readRoomFile(repo, "repo", "limit.txt"));
  await writeFile(join(repo, "binary.txt"), Buffer.from([0, 1, 2]));
  await denied(415, () => readRoomFile(repo, "repo", "binary.txt"));
  await writeFile(join(repo, "utf8.txt"), Buffer.from([0xc3, 0x28]));
  await denied(415, () => readRoomFile(repo, "repo", "utf8.txt"));
  await writeFile(join(repo, "image.png"), "not a preview type");
  await denied(415, () => readRoomFile(repo, "repo", "image.png"));
  await writeFile(join(root, "outside.txt"), "outside secret\n");
  await link(join(root, "outside.txt"), join(repo, "hard.txt"));
  await denied(403, () => readRoomFile(repo, "repo", "hard.txt"));
  await denied(403, () => validateRoomFileReference(repo, "hard.txt"));
  assert.deepEqual((await searchRoomFiles(repo, "repo", "hard.txt")).paths, []);
  let symlinks = true;
  try {
    await symlink(join(root, "outside.txt"), join(repo, "linked.txt"), "file");
    await symlink(join(repo, "same.txt"), join(repo, "inside-linked.txt"), "file");
    await symlink(other, join(repo, "linked-directory"), process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    if (process.platform !== "win32" || !["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    symlinks = false;
    console.log("V3 files: Windows symlink cases unavailable without creation permission");
  }
  if (symlinks) {
    await denied(403, () => readRoomFile(repo, "repo", "linked.txt"));
    await denied(403, () => readRoomFile(repo, "repo", "inside-linked.txt"));
    await denied(403, () => readRoomFile(repo, "repo", "linked-directory/same.txt"));
    await denied(403, () => validateRoomFileReference(repo, "linked.txt"));
    assert.deepEqual((await searchRoomFiles(repo, "repo", "linked")).paths, []);
  }
  await mkdir(join(repo, "nested"));
  await git(join(repo, "nested"), "init", "--initial-branch=main", "--template=");
  await writeFile(join(repo, "nested", "same.txt"), "nested repository\n");
  await denied(403, () => readRoomFile(repo, "repo", "nested/same.txt"));
  assert.deepEqual((await searchRoomFiles(repo, "repo", "nested")).paths, []);
  await mkdir(join(repo, "large"));
  await Promise.all(Array.from({ length: roomFileLimits.entries + 1 }, (_, index) => writeFile(join(repo, "large", `${index}.txt`), "")));
  const large = await readRoomDirectory(repo, "repo", "large");
  assert.equal(large.entries.length, roomFileLimits.entries);
  assert.equal(large.truncated, true);
  const search = await searchRoomFiles(repo, "repo", "large/");
  assert.equal(search.paths.length, roomFileLimits.matches);
  assert.equal(search.truncated, true);
  await rm(join(repo, "large", `${roomFileLimits.entries}.txt`));
  assert.equal((await readRoomDirectory(repo, "repo", "large")).truncated, false);
  const scanOrder = join(repo, "scan-order");
  await mkdir(join(scanOrder, "Δelta"), { recursive: true });
  for (let start = 0; start < roomFileLimits.scanned + 1; start += 128) {
    const count = Math.min(128, roomFileLimits.scanned + 1 - start);
    await Promise.all(Array.from({ length: count }, (_, index) =>
      writeFile(join(scanOrder, `aa-${String(start + index).padStart(5, "0")}.txt`), "")));
  }
  const latePath = "scan-order/zz-late-needle.txt";
  const mixedCase = "scan-order/Δelta/FILE-A.md";
  await writeFile(join(repo, latePath), "A path after the global scan limit\n");
  await writeFile(join(repo, mixedCase), "Cross-directory casefold fixture\n");
  const gitOrder = (await git(repo, "ls-files", "--cached", "--others", "--exclude-standard", "-z")).split("\0");
  assert(gitOrder.indexOf(latePath) >= roomFileLimits.scanned, "Fixture must come after the old global scan cutoff");
  const lateMatch = await searchRoomFiles(repo, "repo", "LATE-NEEDLE");
  assert.deepEqual(lateMatch.paths, [latePath]);
  assert.equal(lateMatch.truncated, false);
  assert.deepEqual((await searchRoomFiles(repo, "repo", "δELTA/file-a")).paths, [mixedCase]);
  assert.deepEqual((await searchRoomFiles(repo, "repo", "δ")).paths, [mixedCase]);
  const aborted = new AbortController();
  aborted.abort(new HttpError(409, "cancelled"));
  await denied(409, () => readRoomDirectory(repo, "repo", "", aborted.signal));
  await denied(409, () => searchRoomFiles(repo, "repo", "same", aborted.signal));
  await mkdir(data);
  const taskId = "file-root-fixture";
  const taskFixture = await createTaskWorktree(repo, join(data, "worktrees", taskId + "-1"), "feat/myharness-" + taskId + "-1");
  await writeFile(join(taskFixture.worktreePath, "same.txt"), "new task content\n");
  await writeFile(join(taskFixture.worktreePath, "only-task.md"), "# New task file\n");
  assert.equal((await readRoomFile(taskFixture.worktreePath, "task", "same.txt")).text, "new task content\n");
  assert.equal((await readRoomFile(taskFixture.worktreePath, "task", "only-task.md")).format, "markdown");
  assert.deepEqual((await searchRoomFiles(taskFixture.worktreePath, "task", "only-task")).paths, ["only-task.md"]);
  assert.deepEqual((await searchRoomFiles(repo, "repo", "only-task")).paths, []);
  assert.equal(await roomTaskFileRoot(repo, data, taskId, taskFixture.worktreePath, taskFixture.branch), taskFixture.worktreePath);
  await assert.rejects(() => roomTaskFileRoot(other, data, taskId, taskFixture.worktreePath, taskFixture.branch));
  await assert.rejects(() => roomTaskFileRoot(repo, data, "another-room", taskFixture.worktreePath, taskFixture.branch));
  assert.equal(await git(repo, "rev-parse", "HEAD"), beforeHead);
  console.log("Files (direct): Git isolation, visibility, links, bounded search, reference validation, UTF-8/size limits and cancellation passed.");

  if (!process.argv.includes("--direct-only")) {
    const { startDaemon } = await import("../../packages/server/src/index.js");
    daemon = await startDaemon(data, 0);
    async function request<T>(path: string, status = 200, body?: unknown): Promise<T> {
      const response = await fetch(daemon!.url + "/api" + path, {
        signal: AbortSignal.timeout(10_000), ...(body !== undefined && {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
        }),
      });
      const text = await response.text();
      assert.equal(response.status, status, path + ": " + text);
      assert.equal(response.headers.get("cache-control"), "no-store");
      return JSON.parse(text) as T;
    }
    const workspaces: WorkspaceRecord[] = [];
    for (const path of [repo, other]) workspaces.push(await request("/workspaces", 201, { name: path, repoRoot: path }));
    await request("/workspaces", 409, { name: "duplicate", repoRoot: repo });
    const rooms: RoomRecord[] = [];
    for (const workspace of workspaces) rooms.push(await request(`/workspaces/${workspace.id}/rooms`, 201, { title: workspace.name }));
    const first = rooms[0]!;
    const second = rooms[1]!;
    const task = await createTaskWorktree(repo, join(data, "worktrees", first.id + "-1"), "feat/myharness-" + first.id + "-1");
    const store = new Store(join(data, "data.sqlite"));
    store.rooms.updateRoom({ ...first, taskState: { ...first.taskState, worktreePath: task.worktreePath, taskBranch: task.branch } });
    store.close();
    await writeFile(join(task.worktreePath, "same.txt"), "uncommitted task\n");
    await writeFile(join(task.worktreePath, "only-task.md"), "# Task only\n");
    const contentPath = (id: string, source: string, path: string, expected?: string) =>
      `/rooms/${id}/files/content?` + new URLSearchParams({ source, path, ...(expected && { root: expected }) });
    assert.equal((await request<RoomFileContent>(contentPath(first.id, "repo", "same.txt"))).text, "uncommitted repository\n");
    assert.equal((await request<RoomFileContent>(contentPath(first.id, "task", "same.txt"))).text, "uncommitted task\n");
    assert.equal((await request<RoomFileContent>(contentPath(second.id, "repo", "same.txt"))).text, "other repository\n");
    assert.equal((await request<RoomFileContent>(contentPath(first.id, "task", "only-task.md"))).format, "markdown");
    await request(contentPath(second.id, "task", "same.txt"), 404);
    await request(contentPath(first.id, "task", "same.txt", other), 409);
    await request(contentPath(first.id, "repo", ".env"), 403);
    await request(contentPath(first.id, "repo", "../outside.txt"), 400);
    await request(contentPath(first.id, "repo", "limit.txt"), 413);
    await request(contentPath(first.id, "repo", "binary.txt"), 415);
    assert((await request<RoomFileDirectory>(`/rooms/${first.id}/files?source=task`)).entries.some(({ path }) => path === "only-task.md"));
    const searchPath = (id: string, source: string, query: string, expected?: string) =>
      `/rooms/${id}/files?` + new URLSearchParams({ source, query, ...(expected && { root: expected }) });
    assert.deepEqual((await request<RoomFileSearch>(searchPath(first.id, "task", "only-task", task.worktreePath))).paths, ["only-task.md"]);
    assert.deepEqual((await request<RoomFileSearch>(searchPath(first.id, "repo", "only-task"))).paths, []);
    await request(searchPath(second.id, "task", "same.txt"), 404);
    await request(searchPath(first.id, "task", "same.txt", other), 409);
    await request(searchPath(first.id, "repo", ""), 400);
    await request(searchPath(first.id, "repo", "same.txt") + "&path=foo", 400);
    assert.equal(await roomTaskFileRoot(repo, data, first.id, task.worktreePath, task.branch), task.worktreePath);
    await assert.rejects(() => roomTaskFileRoot(other, data, first.id, task.worktreePath, task.branch));
    await assert.rejects(() => roomTaskFileRoot(repo, data, second.id, task.worktreePath, task.branch));
    const crossOrigin = await fetch(daemon.url + `/api/rooms/${first.id}/files`, { headers: { Origin: "https://example.invalid" } });
    assert.equal(crossOrigin.status, 403);
    assert.equal(await readFile(join(repo, "same.txt"), "utf8"), "uncommitted repository\n");
    assert.equal(await git(repo, "rev-parse", "HEAD"), beforeHead);
    console.log("Files (HTTP): registered repo/task roots, scoped search, new task files, stale-root 409 and workspace/Origin isolation passed.");
  }
} finally {
  try { await daemon?.close(); } finally { await rm(temporary, { recursive: true, force: true }); }
}
