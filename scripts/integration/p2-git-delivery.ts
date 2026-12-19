import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import type { DeliveryPreview, DeliveryResult, ManagedWorktree } from "../../packages/shared/src/index.js";
import { createTaskWorktree } from "../../packages/server/src/git/git-guard.js";
import { startDaemon } from "../../packages/server/src/index.js";
import { Store, type RoomRecord, type WorkspaceRecord } from "../../packages/server/src/storage/store.js";

const run = promisify(execFile);
const scratch = await realpath(await mkdtemp(join(tmpdir(), "myharness-p2-git-")));
const data = join(scratch, "daemon");
let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
let store: Store | undefined;
async function git(cwd: string, ...args: string[]) {
  const { stdout } = await run("git", args, {
    cwd, windowsHide: true, env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_"))),
  });
  return stdout.trimEnd();
}

async function request<T>(path: string, status: number, method = "GET", body?: unknown): Promise<T> {
  const response = await fetch(daemon!.url + "/api" + path, {
    method, signal: AbortSignal.timeout(20_000),
    ...(body !== undefined && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const text = await response.text();
  assert.equal(response.status, status, `${method} ${path}: ${text}`);
  return JSON.parse(text) as T;
}

async function repository(name: string) {
  const root = join(scratch, name);
  await mkdir(root);
  await git(root, "init", "--initial-branch=main", "--template=");
  await git(root, "config", "user.name", "P2 Fixture");
  await git(root, "config", "user.email", "p2@example.invalid");
  await writeFile(join(root, "same.txt"), "baseline\n");
  await writeFile(join(root, ".gitignore"), "collision.log\nkeep.log\nbuild/\n");
  await git(root, "add", "--", ".");
  await git(root, "commit", "-m", "Baseline");
  const workspace = await request<WorkspaceRecord>("/workspaces", 201, "POST", { name, repoRoot: root });
  return { root, workspace };
}

async function committedTask(root: string, workspace: WorkspaceRecord, title: string, files: Record<string, string>) {
  const room = await request<RoomRecord>(`/workspaces/${workspace.id}/rooms`, 201, "POST", { title });
  const name = room.id + "-1";
  const task = await createTaskWorktree(root, join(data, "worktrees", name), "feat/myharness-" + name);
  for (const [file, content] of Object.entries(files)) {
    const path = join(task.worktreePath, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }
  await git(task.worktreePath, "add", "-f", "--", ...Object.keys(files));
  await git(task.worktreePath, "commit", "-m", "Audited change");
  const finalCommitSha = await git(task.worktreePath, "rev-parse", "HEAD");
  const lastAuditedTreeSha = await git(task.worktreePath, "rev-parse", "HEAD^{tree}");
  const saved: RoomRecord = { ...room, taskState: { ...room.taskState, taskBranch: task.branch, worktreePath: task.worktreePath,
    baseCommitSha: task.baseCommitSha, finalCommitSha, lastAuditedTreeSha } };
  store!.rooms.updateRoom(saved);
  return { ...task, room: saved, name, finalCommitSha };
}

function preflight(room: RoomRecord, status = 200) {
  return request<DeliveryPreview>(`/rooms/${room.id}/delivery/preflight`, status);
}

function merge(room: RoomRecord, preview: DeliveryPreview, status = 200) {
  return request<DeliveryResult>(`/rooms/${room.id}/delivery/merge`, status, "POST", {
    expectedDefaultHead: preview.defaultHead, expectedTaskHead: preview.taskHead,
  });
}

try {
  daemon = await startDaemon(data, 0);
  store = new Store(join(data, "data.sqlite"));
  const { root, workspace } = await repository("primary");
  const { root: foreign, workspace: foreignWorkspace } = await repository("external");
  const empty = await request<RoomRecord>(`/workspaces/${workspace.id}/rooms`, 201, "POST", { title: "No audited task" });
  await preflight(empty, 409);
  const opener = `/workspaces/${workspace.id}/open`;
  await request(opener, 400, "POST", { path: foreign });
  await request(opener, 400, "POST", { worktreeId: "../external" });
  await request(opener, 404, "POST", { worktreeId: "missing-1" });

  // 将交付改到同一起点的普通本地分支。旧确认即使两端 SHA 相同也不能使用。
  const example=await repository("correct-target");
  const candidate=await committedTask(example.root,example.workspace,"Change destination",{"same.txt":"approved\n"});
  await git(example.root,"branch","feat/alternate");
  await git(example.root,"branch","feat/stale");
  await git(example.root,"branch","feat/occupied");
  const linked=join(scratch,"occupied");
  await git(example.root,"worktree","add",linked,"feat/occupied");
  await writeFile(join(linked,"same.txt"),"needs preservation");
  await writeFile(join(example.root,"draft.txt"),"untouched");
  const old=await preflight(candidate.room);
  assert(old.alternatives?.some(b=>b.branch==="feat/alternate" && !b.checkedOut));
  const choose=(branch:string,status:number,from=old)=>request<DeliveryPreview>("/rooms/"+candidate.room.id+"/delivery/target",status,"POST",{
    branch,expectedBranch:from.defaultBranch,expectedTargetVersion:from.targetVersion,expectedTaskHead:from.taskHead,expectedDefaultHead:from.defaultHead,
  });
  await choose("feat/occupied",409);
  await choose("feat/missing",409);
  await git(example.root,"branch","-f","feat/stale",old.taskHead);
  await choose("feat/stale",409);
  const corrected=await choose("feat/alternate",200);
  assert(corrected.targetVersion && corrected.defaultHead===old.defaultHead && corrected.defaultBranch==="feat/alternate");
  assert.equal(await git(example.root,"rev-parse","feat/alternate"),old.defaultHead);
  await merge(candidate.room,old,409);
  await choose("main",409);
  // 同一分支被换回后，以前的预检仍不能复用。
  await git(example.root, "branch", "feat/second");
  const second = await choose("feat/second", 200, corrected);
  const returned = await choose("feat/alternate", 200, second);
  assert.equal(returned.originalBranch, "main");
  assert.notEqual(returned.targetVersion, corrected.targetVersion);
  const ok = { expectedDefaultHead: returned.defaultHead, expectedTaskHead: returned.taskHead, expectedTargetVersion: returned.targetVersion };
  const destination="/rooms/"+candidate.room.id+"/delivery/merge";
  await request(destination, 409, "POST", { ...ok, expectedTargetVersion: corrected.targetVersion });
  await request(destination,200,"POST",ok);
  await request(destination,409,"POST",ok);
  assert.equal(await git(example.root,"rev-parse","feat/alternate"),old.taskHead);
  assert.equal(await git(example.root,"rev-parse","main"),old.defaultHead);
  assert.equal(await readFile(join(example.root,"draft.txt"),"utf8"),"untouched");
  assert.equal(await readFile(join(linked,"same.txt"),"utf8"),"needs preservation");

  const task = await committedTask(root, workspace, "Audited fast-forward", {
    "same.txt": "task\n", "collision.log": "tracked by task\n", "build": "new file\n", "other.txt": "tracked by task\n",
    "siblings/new.txt": "tracked sibling\n",
  });
  const preview = await preflight(task.room);
  assert.equal(preview.mode, "fast_forward");
  assert.deepEqual(preview.conflicts, []);
  assert.equal(preview.taskHead, task.finalCommitSha);
  assert.equal(await git(root, "rev-parse", "HEAD"), preview.defaultHead);
  await merge(task.room, { ...preview, taskHead: preview.defaultHead }, 409);
  await merge(task.room, { ...preview, defaultHead: preview.taskHead }, 409);
  await request(`/rooms/${task.room.id}/delivery/merge`, 400, "POST", { expectedDefaultHead: "--help", expectedTaskHead: preview.taskHead });

  const outside = await createTaskWorktree(root, join(scratch, "outside-owner"), "feat/not-managed");
  const listingPath = `/workspaces/${workspace.id}/worktrees`;
  const cleanPath = listingPath + "/" + task.name;
  assert.deepEqual((await request<ManagedWorktree[]>(listingPath, 200)).map(({ id }) => id), [task.name]);
  await request(`/workspaces/${foreignWorkspace.id}/worktrees/${task.name}`, 404, "DELETE", { expectedHead: task.finalCommitSha });
  await request(listingPath + "/" + basename(outside.worktreePath), 400, "DELETE", { expectedHead: task.finalCommitSha });
  const alias = await request<WorkspaceRecord>("/workspaces", 201, "POST", { name: "Linked checkout", repoRoot: outside.worktreePath });
  assert.deepEqual(await request(`/workspaces/${alias.id}/worktrees`, 200), []);
  await request(`/workspaces/${alias.id}/worktrees/${task.name}`, 404, "DELETE", { expectedHead: task.finalCommitSha });
  await request(`/workspaces/${alias.id}/open`, 404, "POST", { worktreeId: task.name });

  const file = join(root, "same.txt");
  await writeFile(file, "staged edit\n");
  await git(root, "add", "--", "same.txt");
  const index = join(root, ".git", "index");
  const staged = await readFile(index);
  await writeFile(file, "unstaged edit\n");
  await merge(task.room, preview, 409);
  assert.deepEqual(await readFile(index), staged);
  assert.equal(await readFile(file, "utf8"), "unstaged edit\n");
  await git(root, "restore", "--source=HEAD", "--staged", "--worktree", "--", "same.txt");
  await writeFile(file, "unstaged only\n");
  await merge(task.room, preview, 409);
  assert.equal(await readFile(file, "utf8"), "unstaged only\n");
  await git(root, "restore", "--", "same.txt");

  await writeFile(index + ".lock", "");
  await merge(task.room, preview, 409);
  assert.equal(await git(root, "rev-parse", "HEAD"), preview.defaultHead);
  await rm(index + ".lock");

  const collision = join(root, "collision.log");
  await writeFile(collision, "operator ignored file\n");
  await merge(task.room, preview, 409);
  assert.equal(await readFile(collision, "utf8"), "operator ignored file\n");
  await rm(collision);
  const untracked = join(root, "other.txt");
  await writeFile(untracked, "operator untracked file\n");
  await merge(task.room, preview, 409);
  assert.equal(await readFile(untracked, "utf8"), "operator untracked file\n");
  await rm(untracked);
  const build = join(root, "build");
  await mkdir(build);
  await writeFile(join(build, "keep.txt"), "child belongs to operator\n");
  await merge(task.room, preview, 409);
  assert.equal(await readFile(join(build, "keep.txt"), "utf8"), "child belongs to operator\n");
  await rm(build, { recursive: true });
  await git(root, "switch", "-c", "unrelated");
  await merge(task.room, preview, 409);
  assert.equal(await git(root, "branch", "--show-current"), "unrelated");
  assert.equal(await git(root, "rev-parse", "HEAD"), preview.defaultHead);
  await git(root, "switch", "main");

  const retain = ["keep.log", "keep.txt"];
  for (const path of retain) await writeFile(join(root, path), "preserve bytes " + path);
  await mkdir(join(root, "siblings"));
  await writeFile(join(root, "siblings", "other.txt"), "untracked sibling\n");
  const merged = await merge(task.room, preview);
  await merge(task.room, preview, 409);
  assert.deepEqual(merged, { defaultBranch: "main", mode: "fast_forward", commitSha: task.finalCommitSha });
  assert.equal(await git(root, "rev-parse", "HEAD"), task.finalCommitSha);
  assert.equal(await git(root, "write-tree"), await git(root, "rev-parse", "HEAD^{tree}"));
  assert.equal(await readFile(file, "utf8"), "task\n");
  for (const path of retain) assert.equal(await readFile(join(root, path), "utf8"), "preserve bytes " + path);
  assert.equal(await readFile(join(root, "siblings", "other.txt"), "utf8"), "untracked sibling\n");
  assert.equal((await preflight(task.room)).mode, "already_merged");

  await request(cleanPath, 409, "DELETE", { expectedHead: preview.defaultHead });
  store.rooms.updateRoom({ ...task.room, status: "paused" });
  const paused = (await request<ManagedWorktree[]>(listingPath, 200))[0];
  assert.equal(paused?.canClean, false);
  await request(cleanPath, 409, "DELETE", { expectedHead: task.finalCommitSha });
  store.rooms.updateRoom(task.room);
  const directory = task.worktreePath;
  await writeFile(join(directory, "new.txt"), "staged bytes\n");
  await git(directory, "add", "--", "new.txt");
  await writeFile(join(directory, "new.txt"), "unstaged bytes\n");
  await writeFile(join(directory, "keep.log"), "task ignored bytes\n");
  await request(cleanPath, 409, "DELETE", { expectedHead: task.finalCommitSha });
  const archived = await request<{ removed: boolean; archivePath: string }>(cleanPath, 200, "DELETE", {
    expectedHead: task.finalCommitSha, confirmDirty: true,
  });
  assert.equal(archived.removed, true);
  assert.equal(await git(archived.archivePath, "rev-parse", "HEAD"), task.finalCommitSha);
  assert.equal(await git(archived.archivePath, "show", ":new.txt"), "staged bytes");
  assert.equal(await readFile(join(archived.archivePath, "new.txt"), "utf8"), "unstaged bytes\n");
  assert.equal(await readFile(join(archived.archivePath, "keep.log"), "utf8"), "task ignored bytes\n");
  assert.equal(await git(root, "rev-parse", task.branch), task.finalCommitSha);
  await assert.rejects(lstat(directory), { code: "ENOENT" });
  assert.deepEqual(await request(listingPath, 200), []);
  assert.equal((await preflight(task.room)).mode, "already_merged");
  await request(`/rooms/${task.room.id}`, 200, "DELETE");
  assert.equal(await git(archived.archivePath, "rev-parse", "HEAD"), task.finalCommitSha);

  const diverged = await committedTask(root, workspace, "Diverged task", { "task-only.txt": "audited\n" });
  const beforeDivergence = await preflight(diverged.room);
  await writeFile(join(root, "main-only.txt"), "external commit\n");
  await git(root, "add", "--", "main-only.txt");
  await git(root, "commit", "-m", "Independent default branch commit");
  await merge(diverged.room, beforeDivergence, 409);
  const divergentPreview = await preflight(diverged.room);
  assert.equal(divergentPreview.mode, "merge_commit");
  const divergence = await merge(diverged.room, divergentPreview);
  assert.equal(divergence.mode, "merge_commit");
  assert.equal(await git(root, "rev-parse", "HEAD^1"), divergentPreview.defaultHead);
  assert.equal(await git(root, "rev-parse", "HEAD^2"), divergentPreview.taskHead);
  assert.equal(await readFile(join(root, "main-only.txt"), "utf8"), "external commit\n");
  assert.equal(await readFile(join(root, "task-only.txt"), "utf8"), "audited\n");
  const clear = await request<{ id: string; removed: boolean }>(listingPath + "/" + diverged.name, 200, "DELETE", { expectedHead: diverged.finalCommitSha });
  assert.deepEqual(clear, { id: diverged.name, removed: true });
  assert.equal(await git(root, "rev-parse", diverged.branch), diverged.finalCommitSha);

  const conflicting = await committedTask(root, workspace, "Conflicting branch", { "same.txt": "different task line\n" });
  await writeFile(file, "different default line\n");
  await git(root, "add", "--", "same.txt");
  await git(root, "commit", "-m", "Conflicting default commit");
  const conflict = await preflight(conflicting.room);
  assert.equal(conflict.mode, "conflict");
  assert.deepEqual(conflict.conflicts, ["same.txt"]);
  await merge(conflicting.room, conflict, 409);
  assert.equal(await readFile(file, "utf8"), "different default line\n");
  assert.equal(await git(root, "rev-parse", "HEAD"), conflict.defaultHead);
  await writeFile(join(conflicting.worktreePath, "later.txt"), "not audited\n");
  await git(conflicting.worktreePath, "add", "--", "later.txt");
  await git(conflicting.worktreePath, "commit", "-m", "Unaudited follow-up");
  await preflight(conflicting.room, 409);
  console.log("P2 Git delivery: audited fast-forward and real merge, conflict/stale refs, dirty index and file collision protection, scoped worktrees, and dirty archive preservation passed.");
} finally {
  store?.close();
  await daemon?.close();
  await rm(scratch, { recursive: true, force: true });
}
