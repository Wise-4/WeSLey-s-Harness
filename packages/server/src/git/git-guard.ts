import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, open, readFile, realpath, rename, rm } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { GitSnapshot } from "@myharness/shared";

export type { GitSnapshot } from "@myharness/shared";

const run = promisify(execFile);
const taskRefPrefix = "refs/heads/feat/";

export class GitConflictError extends Error {}

interface GitOptions {
  indexFile?: string;
  hooksPath?: string;
  isolated?: boolean;
}

async function git(cwd: string, args: string[], options: GitOptions = {}): Promise<string> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_TERMINAL_PROMPT = "0";
  if (options.isolated) {
    env.GIT_CONFIG_GLOBAL = devNull;
    env.GIT_CONFIG_NOSYSTEM = "1";
    env.GIT_ALLOW_PROTOCOL = "";
    env.GIT_NO_LAZY_FETCH = "1";
  }
  if (options.indexFile) env.GIT_INDEX_FILE = options.indexFile;
  const config = ["-c", "core.fsmonitor=false"];
  if (options.hooksPath) config.push("-c", `core.hooksPath=${options.hooksPath}`);
  const { stdout } = await run("git", [...config, ...args], { cwd, env, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  return stdout;
}

async function temporaryDirectory<T>(operation: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "myharness-git-"));
  try {
    return await operation(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function currentHead(cwd: string): Promise<string> {
  return (await git(cwd, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
}

async function realIndexPath(cwd: string): Promise<string> {
  return (await git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "index"])).trimEnd();
}

export async function inspectRepository(repoRoot: string): Promise<{ repoRoot: string; defaultBranch: string }> {
  const canonical = await realpath((await git(repoRoot, ["rev-parse", "--show-toplevel"])).trimEnd());
  await currentHead(canonical);
  const defaultBranch = await git(canonical, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch((error: unknown) => {
    if ((error as { code?: unknown }).code === 1) return "HEAD";
    throw error;
  });
  return { repoRoot: canonical, defaultBranch: defaultBranch.trim() };
}

export async function createTaskWorktree(
  repoRoot: string,
  worktreePath: string,
  branch: string,
): Promise<{ worktreePath: string; branch: string; baseCommitSha: string }> {
  if (!branch.startsWith("feat/")) throw new Error("Task branches must use feat/");
  const baseCommitSha = await currentHead(repoRoot);
  const target = resolve(worktreePath);
  await mkdir(dirname(target), { recursive: true });
  await temporaryDirectory((hooksPath) =>
    git(repoRoot, ["worktree", "add", "-b", branch, "--", target, baseCommitSha], { hooksPath }),
  );
  return { worktreePath: await realpath(target), branch, baseCommitSha };
}

export async function createExperimentWorktree(
  repoRoot: string,
  rev = "HEAD",
  worktreeTree?: string,
  { indexOnly = false }: { indexOnly?: boolean } = {},
): Promise<{ path: string; cleanup(): Promise<void> }> {
  const options = { isolated: indexOnly };
  const base = (await git(repoRoot, ["rev-parse", "--verify", "--end-of-options", rev + "^{commit}"], options)).trim();
  const directory = await mkdtemp(join(tmpdir(), "myharness-experiment-"));
  const path = join(directory, "worktree");
  let registered = false;
  async function cleanup(): Promise<void> {
    if (registered) {
      await git(repoRoot, ["worktree", "remove", "--force", "--", path], { ...options, hooksPath: directory });
      registered = false;
    }
    await rm(directory, { recursive: true, force: true });
  }

  try {
    await git(repoRoot, ["worktree", "add", "--detach", ...(indexOnly ? ["--no-checkout"] : []), "--", path, base], { ...options, hooksPath: directory });
    registered = true;
    if (worktreeTree || indexOnly) {
      const tree = worktreeTree
        ? (await git(repoRoot, ["rev-parse", "--verify", "--end-of-options", worktreeTree + "^{tree}"], options)).trim()
        : base;
      await git(path, ["read-tree", "--reset", ...(indexOnly ? [] : ["-u"]), tree], options);
    }
    return { path: await realpath(path), cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

async function captureSnapshot(cwd: string, indexFile: string, indexPath: string): Promise<GitSnapshot> {
  const [head, sparse] = await Promise.all([
    currentHead(cwd),
    git(cwd, ["config", "--bool", "--default", "false", "--get", "core.sparseCheckout"]),
  ]);
  if (sparse.trim() === "true") throw new Error("Git snapshots require a full checkout");
  const stagedIndex = `${indexFile}-staged`;
  await copyFile(indexPath, stagedIndex).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  const indexTree = (await git(cwd, ["write-tree"], { indexFile: stagedIndex })).trim();
  // A fresh index observes tracked files even when users have set assume-unchanged flags.
  await git(cwd, ["read-tree", indexTree], { indexFile });
  await git(cwd, ["add", "--all", "--"], { indexFile });
  const worktreeTree = (await git(cwd, ["write-tree"], { indexFile })).trim();
  return { head, worktreeTree, indexTree };
}

export function snapshot(cwd: string): Promise<GitSnapshot> {
  return temporaryDirectory(async (directory) => captureSnapshot(cwd, join(directory, "work"), await realIndexPath(cwd)));
}

export async function diff(
  cwd: string,
  baseSha: string,
  expected?: GitSnapshot,
): Promise<{ stat: string; files: string[]; patch: string }> {
  const { worktreeTree } = expected ?? await snapshot(cwd);
  const base = (await git(cwd, ["rev-parse", "--verify", "--end-of-options", `${baseSha}^{tree}`])).trim();
  const tree = (await git(cwd, ["rev-parse", "--verify", "--end-of-options", `${worktreeTree}^{tree}`])).trim();
  const diffArgs = ["diff", "--no-ext-diff", "--no-textconv", "--no-color"];
  const revisions = [base, tree, "--"];
  const [stat, files, patch] = await Promise.all([
    git(cwd, [...diffArgs, "--stat", ...revisions]),
    git(cwd, [...diffArgs, "--name-only", "-z", ...revisions]),
    git(cwd, [...diffArgs, "--patch", ...revisions]),
  ]);
  return { stat: stat.trimEnd(), files: files.split("\0").filter(Boolean), patch };
}

async function taskRef(cwd: string): Promise<string> {
  const [ref, paths] = await Promise.all([
    git(cwd, ["symbolic-ref", "HEAD"]),
    git(cwd, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"]),
  ]);
  const [gitDir, commonDir] = paths.trimEnd().split(/\r?\n/);
  if (gitDir === commonDir || !ref.startsWith(taskRefPrefix)) {
    throw new GitConflictError("Git mutation requires a linked task worktree on a feat/ branch");
  }
  return ref.trim();
}

async function withLockedIndex<T>(
  cwd: string,
  operation: (indexPath: string, prepare: (source: string) => Promise<void>, install: () => Promise<void>) => Promise<T>,
): Promise<T> {
  const indexPath = await realIndexPath(cwd);
  const lockPath = `${indexPath}.lock`;
  const lock = await open(lockPath, "wx").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EEXIST") throw new GitConflictError("Another Git operation has locked the task index", { cause: error });
    throw error;
  });
  let installed = false;

  try {
    return await operation(
      indexPath,
      async (source) => {
        await lock.writeFile(await readFile(source));
      },
      async () => {
        await lock.close();
        await rename(lockPath, indexPath);
        installed = true;
      },
    );
  } finally {
    await lock.close();
    if (!installed) await rm(lockPath, { force: true });
  }
}

function equalSnapshot(a: GitSnapshot, b: GitSnapshot): boolean {
  return a.head === b.head && a.worktreeTree === b.worktreeTree && a.indexTree === b.indexTree;
}

export async function restore(cwd: string, before: GitSnapshot, expected: GitSnapshot, expectedBranch?: string): Promise<void> {
  if (before.head !== expected.head) throw new GitConflictError("Task HEAD changed during the turn");
  const ref = await taskRef(cwd);
  if (expectedBranch && ref !== `refs/heads/${expectedBranch}`) throw new GitConflictError("Task branch changed before restore");
  await temporaryDirectory((directory) => withLockedIndex(cwd, async (indexPath, prepare, install) => {
    const indexFile = join(directory, "work");
    const actual = await captureSnapshot(cwd, indexFile, indexPath);
    if (equalSnapshot(actual, before)) return;
    if (!equalSnapshot(actual, expected)) throw new GitConflictError("Task contents changed after the stopped snapshot");

    const stagedChanged = before.indexTree !== expected.indexTree;
    if (stagedChanged) {
      const staged = join(directory, "staged");
      const tree = (await git(cwd, ["rev-parse", "--verify", "--end-of-options", `${before.indexTree}^{tree}`])).trim();
      await git(cwd, ["read-tree", tree], { indexFile: staged });
      await prepare(staged);
    }
    if (await taskRef(cwd) !== ref || await currentHead(cwd) !== expected.head) {
      throw new GitConflictError("Task branch changed before restore");
    }
    if (before.worktreeTree !== expected.worktreeTree) {
      const tree = (await git(cwd, ["rev-parse", "--verify", "--end-of-options", `${before.worktreeTree}^{tree}`])).trim();
      // The temporary index describes the expected files. Two-tree merge refuses to overwrite re-dirtied paths.
      try {
        await git(cwd, ["read-tree", "-m", "-u", actual.worktreeTree, tree], { indexFile });
      } catch (error) {
        throw new GitConflictError("Git could not safely restore the task worktree", { cause: error });
      }
    }
    if (stagedChanged) await install();
  }));
}

export async function commitAudited(
  cwd: string,
  expected: GitSnapshot,
  message: string,
  expectedBranch?: string,
  beforeRefUpdate?: () => void,
): Promise<string> {
  const ref = await taskRef(cwd);
  if (expectedBranch && ref !== `refs/heads/${expectedBranch}`) throw new GitConflictError("Task branch changed after audit");
  return temporaryDirectory((directory) => withLockedIndex(cwd, async (indexPath, prepare, install) => {
    const hooksPath = directory;
    const tree = (await git(cwd, ["rev-parse", "--verify", "--end-of-options", `${expected.worktreeTree}^{tree}`])).trim();
    const head = (await git(cwd, ["rev-parse", "--verify", "--end-of-options", `${expected.head}^{commit}`])).trim();
    const sha = (await git(cwd, ["commit-tree", "--no-gpg-sign", tree, "-p", head, "-m", message], { hooksPath })).trim();
    const stagedChanged = expected.indexTree !== tree;
    if (stagedChanged) {
      const staged = join(directory, "staged");
      await git(cwd, ["read-tree", tree], { indexFile: staged });
      await prepare(staged);
    }

    const actual = await captureSnapshot(cwd, join(directory, "work"), indexPath);
    if (!equalSnapshot(actual, expected) || await taskRef(cwd) !== ref) {
      throw new GitConflictError("Task contents changed after audit");
    }
    beforeRefUpdate?.();
    try {
      // Compare-and-swap publishes the immutable tree on the task ref only.
      await git(cwd, ["update-ref", "-m", "myHarness audited commit", ref, sha, head], { hooksPath });
    } catch (error) {
      throw new GitConflictError("Task branch could not be updated after audit", { cause: error });
    }
    try {
      if (stagedChanged) await install();
    } catch (error) {
      await git(cwd, ["update-ref", "-m", "myHarness index update failed", ref, head, sha], { hooksPath });
      throw error;
    }
    return sha;
  }));
}
