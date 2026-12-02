import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  GitConflictError,
  commitAudited,
  createExperimentWorktree,
  createTaskWorktree,
  diff,
  inspectRepository,
  restore,
  snapshot,
} from "../../packages/server/src/git/git-guard.js";
import { runCommand } from "../../packages/server/src/process/process-supervisor.js";

const run = promisify(execFile);
const root = await mkdtemp(join(tmpdir(), "myharness-git-test-"));
async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", args, { cwd });
  return stdout.trimEnd();
}

try {
  const main = join(root, "main repo");
  await mkdir(main);
  await git(main, "init", "--initial-branch=main", "--template=");
  await git(main, "config", "user.name", "M1 Git verification");
  await git(main, "config", "user.email", "m1@example.invalid");
  await git(main, "config", "core.autocrlf", "false");
  await writeFile(join(main, ".gitignore"), "ignored.txt\n");
  await writeFile(join(main, "tracked.txt"), "base\n");
  await writeFile(join(main, "removed.txt"), "base\n");
  await git(main, "add", "--all");
  await git(main, "-c", "commit.gpgsign=false", "-c", `core.hooksPath=${root}`, "commit", "-m", "Baseline");
  assert.equal((await inspectRepository(main)).defaultBranch, "main");
  await writeFile(join(main, "tracked.txt"), "main staged\n");
  await git(main, "add", "tracked.txt");
  await writeFile(join(main, "removed.txt"), "main unstaged\n");
  await writeFile(join(main, "main only.txt"), "main untracked\n");
  const mainStatus = await git(main, "status", "--porcelain");

  const { worktreePath: task, baseCommitSha } = await createTaskWorktree(main, join(root, "task repo"), "feat/test");
  assert.equal(await git(task, "status", "--porcelain"), "");
  assert.equal(await readFile(join(task, "tracked.txt"), "utf8"), "base\n");
  await writeFile(join(task, "tracked.txt"), "before staged\n");
  await git(task, "add", "tracked.txt");
  await writeFile(join(task, "tracked.txt"), "before unstaged\n");
  await rm(join(task, "removed.txt"));
  await writeFile(join(task, "before turn.txt"), "preexisting untracked\n");
  await writeFile(join(task, "ignored.txt"), "ignored preexisting\n");
  const before = await snapshot(task);
  assert.notEqual(before.indexTree, before.worktreeTree);

  await writeFile(join(task, "tracked.txt"), "stopped staged\n");
  await git(task, "add", "tracked.txt");
  await writeFile(join(task, "tracked.txt"), "stopped unstaged\n");
  await rm(join(task, "before turn.txt"));
  await writeFile(join(task, "removed.txt"), "recreated\n");
  await writeFile(join(task, "after turn.txt"), "new\n");
  const stopped = await snapshot(task);
  await writeFile(join(task, "tracked.txt"), "manual change\n");
  await assert.rejects(restore(task, before, stopped), GitConflictError);
  assert.equal(await readFile(join(task, "tracked.txt"), "utf8"), "manual change\n");
  await writeFile(join(task, "tracked.txt"), "stopped unstaged\n");
  await writeFile(join(task, "ignored.txt"), "ignored manual change\n");
  await restore(task, before, stopped);
  await restore(task, before, stopped);
  assert.deepEqual(await snapshot(task), before);
  assert.equal(await readFile(join(task, "tracked.txt"), "utf8"), "before unstaged\n");
  assert.equal(await git(task, "show", ":tracked.txt"), "before staged");
  assert.equal(await readFile(join(task, "ignored.txt"), "utf8"), "ignored manual change\n");
  await assert.rejects(readFile(join(task, "after turn.txt")), { code: "ENOENT" });

  const audited = await snapshot(task);
  const changes = await diff(task, baseCommitSha, audited);
  assert.deepEqual(changes.files, ["before turn.txt", "removed.txt", "tracked.txt"]);
  assert.match(changes.patch, /^\+before unstaged$/m);
  const experiment = await createExperimentWorktree(main, baseCommitSha, audited.worktreeTree);
  try {
    assert.equal(await readFile(join(experiment.path, "tracked.txt"), "utf8"), "before unstaged\n");
    await writeFile(join(experiment.path, "tracked.txt"), "experiment only\n");
    assert.equal(await readFile(join(task, "tracked.txt"), "utf8"), "before unstaged\n");
  } finally {
    await experiment.cleanup();
  }
  await assert.rejects(readFile(join(experiment.path, "tracked.txt")), { code: "ENOENT" });

  await git(task, "add", "tracked.txt");
  await assert.rejects(commitAudited(task, audited, "Stale audit"), GitConflictError);
  assert.equal(await git(task, "rev-parse", "HEAD"), baseCommitSha);
  const latest = await snapshot(task);
  await git(task, "switch", "-c", "feat/other");
  await assert.rejects(commitAudited(task, latest, "Wrong branch", "feat/test"), GitConflictError);
  await git(task, "switch", "feat/test");
  const commits = await Promise.allSettled([
    commitAudited(task, latest, "Audit passed", "feat/test"),
    commitAudited(task, latest, "Parallel audit passed", "feat/test"),
  ]);
  assert.equal(commits.filter((attempt) => attempt.status === "fulfilled").length, 1);
  assert.equal(await git(task, "rev-parse", "HEAD^"), baseCommitSha);
  assert.equal(await git(task, "rev-parse", "HEAD^{tree}"), latest.worktreeTree);
  assert.equal(await git(task, "status", "--porcelain"), "");
  assert.equal(await git(main, "status", "--porcelain"), mainStatus);
  assert.equal(await git(main, "rev-parse", "HEAD"), baseCommitSha);
  console.log("M1 Git OK: isolated worktrees, staged/unstaged restore, conflict checks, audit CAS and clean task commit");

  const output = await runCommand(process.execPath, ["-e", "console.error('stderr'); process.exitCode=3"], { cwd: root });
  assert.equal(output.code, 3);
  assert.equal(output.output, "stderr\n");
  const large = await runCommand(process.execPath, ["-e", "process.stdout.write('x'.repeat(100000))"], { cwd: root });
  assert.equal(large.code, 0);
  assert.equal(large.truncated, true);
  assert.ok(large.output.length < 100000);
  const timeout = await runCommand(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: root, timeoutMs: 250 });
  assert.equal(timeout.timedOut, true);
  const signal = AbortSignal.timeout(250);
  await assert.rejects(runCommand(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: root, signal }), { name: "TimeoutError" });
  console.log("M1 process OK: accurate exit code, capped output, timeout and cancellation");
} finally {
  await rm(root, { recursive: true, force: true });
}
