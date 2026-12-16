import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, open, readdir, readFile, readlink, realpath, rename, rm, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { parsePatch, type GitSnapshot } from "@myharness/shared";
import { copyLocalWorkspaceFiles, isProtectedPath, mappedPathKey, readProtectedManifest, verifyWorkspaceCopies, WorktreeProtectionError,
  writeProtectedManifest } from "./worktree-environment.js";

export type { GitSnapshot } from "@myharness/shared";

const run = promisify(execFile);
const taskRefPrefix = "refs/heads/feat/";
const diffOutputLimit = 16 * 1024 * 1024;

export class GitConflictError extends Error {}

interface GitOptions {
  indexFile?: string;
  hooksPath?: string;
  isolated?: boolean;
}

export function gitProcess(cwd: string, args: string[], options: GitOptions = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_TERMINAL_PROMPT = "0";
  if (options.isolated) {
    env.GIT_CONFIG_GLOBAL = devNull;
    env.GIT_CONFIG_NOSYSTEM = "1";
    env.GIT_ALLOW_PROTOCOL = "";
    env.GIT_NO_LAZY_FETCH = "1";
    env.GIT_NO_REPLACE_OBJECTS = "1";
  }
  if (options.indexFile) env.GIT_INDEX_FILE = options.indexFile;
  const config = ["-c", "core.fsmonitor=false"];
  if (options.hooksPath) config.push("-c", `core.hooksPath=${options.hooksPath}`);
  return { args: [...config, ...args], options: { cwd, env, windowsHide: true } };
}

export async function git(cwd: string, args: string[], options: GitOptions = {}): Promise<string> {
  const command = gitProcess(cwd, args, options);
  const { stdout } = await run("git", command.args, { ...command.options, maxBuffer: diffOutputLimit });
  return stdout;
}

export async function temporaryDirectory<T>(operation: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "myharness-git-"));
  try {
    return await operation(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function currentHead(cwd: string): Promise<string> {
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
  base?: string,
): Promise<{ worktreePath: string; branch: string; baseCommitSha: string }> {
  if (!branch.startsWith("feat/")) throw new Error("Task branches must use feat/");
  return addBranchWorktree(repoRoot, worktreePath, branch, base ?? await currentHead(repoRoot));
}

export async function addBranchWorktree(repoRoot: string, worktreePath: string, branch: string, baseCommitSha: string) {
  const target = resolve(worktreePath);
  await mkdir(dirname(target), { recursive: true });
  await temporaryDirectory((hooksPath) =>
    git(repoRoot, ["worktree", "add", "-b", branch, "--", target, baseCommitSha], { hooksPath }),
  );
  return { worktreePath: await realpath(target), branch, baseCommitSha };
}

interface WorktreeRegistration {
  path: string;
  head?: string;
  ref?: string;
  blocked: boolean;
}

export async function registeredWorktrees(repoRoot: string): Promise<WorktreeRegistration[]> {
  const list = await git(repoRoot, ["worktree", "list", "--porcelain", "-z"]);
  return list.split("\0\0").filter(Boolean).map((entry) => {
    const [root, ...attributes] = entry.split("\0");
    if (!root?.startsWith("worktree ")) throw new GitConflictError("Git returned an invalid worktree list");
    return {
      path: resolve(root.slice("worktree ".length)),
      head: attributes.find(value => value.startsWith("HEAD "))?.slice(5),
      ref: attributes.find((value) => value.startsWith("branch "))?.slice("branch ".length),
      blocked: attributes.some((value) => /^(?:locked|prunable)(?: |$)/u.test(value)),
    };
  });
}

export function managedTaskOwner(name: string, ref: string | undefined) {
  const match = /^refs\/heads\/feat\/myharness-(([a-z0-9_-]+)-\d+)$/iu.exec(ref ?? "");
  if (match && (name === match[1] || name === match[2])) return { id: match[1]!, roomId: match[2]! };
}

export async function gitDirectory(cwd: string, field: "--show-toplevel" | "--git-common-dir"): Promise<string> {
  return realpath((await git(cwd, ["rev-parse", "--path-format=absolute", field])).trimEnd());
}

async function worktreeGitDir(cwd: string): Promise<string> {
  return realpath((await git(cwd, ["rev-parse", "--absolute-git-dir"])).trimEnd());
}

export async function checkNoGitOperation(cwd: string): Promise<void> {
  const directory = await worktreeGitDir(cwd);
  for (const name of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD", "sequencer", "rebase-apply", "rebase-merge", "BISECT_START"]) {
    const present = await lstat(join(directory, name)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (present) throw new GitConflictError("Another Git operation is in progress in the worktree");
  }
}

export async function protectedWorkspacePaths(cwd: string): Promise<string[]> {
  return readProtectedManifest(await worktreeGitDir(cwd));
}

function requireUntrackedPaths(names: string, paths: readonly string[]): void {
  if (names.split("\0").some((name) => !!name && isProtectedPath(name, paths))) {
    throw new WorktreeProtectionError("A protected workspace file is staged or tracked");
  }
}

export async function checkProtectedCommitRange(cwd: string, base: string, head: string): Promise<void> {
  const paths = await protectedWorkspacePaths(cwd);
  if (!paths.length) return;
  const names = await git(cwd, ["log", "--format=", "--root", "-m", "--no-renames", "--name-only", "-z", base + ".." + head, "--"], { isolated: true });
  requireUntrackedPaths(names, paths);
}

async function validateProtectedIndex(cwd: string, paths: readonly string[], indexFile?: string): Promise<void> {
  if (paths.length) requireUntrackedPaths(await git(cwd, ["ls-files", "--cached", "-z"], { indexFile }), paths);
}

async function validateProtectedTree(cwd: string, tree: string, paths: readonly string[]): Promise<void> {
  if (paths.length) requireUntrackedPaths(await git(cwd, ["ls-tree", "-r", "--name-only", "-z", tree]), paths);
}

export async function protectWorkspacePaths(cwd: string, paths: string[]): Promise<void> {
  if (!paths.length) return;
  const gitDir = await worktreeGitDir(cwd);
  if (gitDir === await gitDirectory(cwd, "--git-common-dir")) throw new WorktreeProtectionError("Workspace copies require a linked worktree");
  await writeProtectedManifest(gitDir, paths);
  await validateProtectedIndex(cwd, paths);
}

export async function copyProtectedWorkspaceFiles(sourceRoot: string, cwd: string, paths: readonly string[], signal?: AbortSignal, refresh = false): Promise<void> {
  if (paths.length) await copyLocalWorkspaceFiles(sourceRoot, cwd, await worktreeGitDir(cwd), paths, signal, refresh);
}

export async function checkProtectedCleanupIndex(cwd: string): Promise<void> {
  try {
    await validateProtectedIndex(cwd, await protectedWorkspacePaths(cwd));
  } catch (cause) {
    if (cause instanceof WorktreeProtectionError) throw new GitConflictError(cause.message, { cause });
    throw cause;
  }
}

export async function checkRetainedWorkspaceFiles(cwd: string, expected: readonly string[], target: string): Promise<void> {
  const directory = await worktreeGitDir(cwd);
  try {
    const paths = await readProtectedManifest(directory);
    if (paths.length !== expected.length || paths.some((path) => !expected.includes(path))) {
      throw new GitConflictError("Protected workspace settings changed. Clean the retained task worktree before starting a new task.");
    }
    await validateProtectedTree(cwd, target, paths);
    const copies = await verifyWorkspaceCopies(cwd, directory, paths);
    for (const path of paths) {
      if (!copies.has(path) && await lstat(join(cwd, path)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      })) throw new GitConflictError("A protected workspace copy was changed in the retained task worktree");
    }
  } catch (cause) {
    if (cause instanceof WorktreeProtectionError) throw new GitConflictError(cause.message, { cause });
    throw cause;
  }
}

export async function removeProtectedWorkspaceFiles(cwd: string): Promise<void> {
  const canonical = await realpath(cwd).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!canonical) return;
  try {
    const directory = await worktreeGitDir(canonical);
    const protectedPaths = await readProtectedManifest(directory);
    await validateProtectedIndex(canonical, protectedPaths);
    await verifyWorkspaceCopies(canonical, directory, protectedPaths, true);
  } catch (cause) {
    if (cause instanceof WorktreeProtectionError) throw new GitConflictError(cause.message, { cause });
    throw cause;
  }
}

export async function worktreeHasUnprotectedChanges(
  cwd: string, { includeIgnored = true, ...options }: GitOptions & { includeIgnored?: boolean } = {},
): Promise<boolean> {
  const [status, ignored, indexFlags] = await Promise.all([
    git(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"], options),
    includeIgnored ? git(cwd, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"], options) : "",
    git(cwd, ["ls-files", "-v", "-z"], options),
  ]);
  if (indexFlags.split("\0").some((line) => /^[a-zS] /u.test(line))) return true;
  const untracked = status.split("\0").filter(Boolean);
  if (untracked.some((line) => !line.startsWith("?? "))) return true;
  const others = [...untracked.map((line) => line.slice(3)), ...ignored.split("\0").filter(Boolean)];
  const directory = await worktreeGitDir(cwd);
  try {
    const protectedPaths = await readProtectedManifest(directory);
    requireUntrackedPaths(indexFlags.split("\0").map((line) => line.slice(2)).join("\0"), protectedPaths);
    if (!others.length) return false;
    const copies = await verifyWorkspaceCopies(cwd, directory, protectedPaths);
    return others.some((path) => !copies.has(path));
  } catch (cause) {
    if (cause instanceof WorktreeProtectionError) throw new GitConflictError(cause.message, { cause });
    throw cause;
  }
}

async function verifyRemovableWorktree(entry: WorktreeRegistration, expectedPath: string, commonDir: string): Promise<void> {
  const name = basename(expectedPath);
  if (entry.blocked || !(await lstat(entry.path)).isDirectory() || await realpath(entry.path) !== expectedPath ||
    !(await lstat(join(entry.path, ".git"))).isFile()) {
    throw new GitConflictError(`Cannot verify ownership of task worktree ${name}`);
  }
  const [top, common, branch, dirty] = await Promise.all([
    gitDirectory(entry.path, "--show-toplevel"),
    gitDirectory(entry.path, "--git-common-dir"),
    git(entry.path, ["symbolic-ref", "HEAD"]),
    worktreeHasUnprotectedChanges(entry.path),
  ]);
  if (top !== expectedPath || common !== commonDir || branch.trim() !== entry.ref) {
    throw new GitConflictError(`Cannot verify ownership of task worktree ${name}`);
  }
  await checkNoGitOperation(entry.path);
  if (dirty) {
    throw new GitConflictError(`Task worktree ${name} contains uncommitted files or hidden index entries`);
  }
}

export async function removeRoomWorktrees(repoRoot: string, dataDir: string, roomId: string): Promise<void> {
  if (!/^[a-z0-9_-]+$/iu.test(roomId)) throw new GitConflictError("Invalid room worktree ID");
  const roomPrefix = roomId + "-";
  const managedRef = taskRefPrefix + "myharness-";
  const matchesRoom = (name: string) => name.startsWith(roomPrefix) && /^\d+$/u.test(name.slice(roomPrefix.length));
  try {
    const configuredRoot = resolve(dataDir, "worktrees");
    const canonicalData = await realpath(dataDir);
    const root = join(canonicalData, "worktrees");
    const directory = await lstat(root).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (directory && !directory.isDirectory()) throw new GitConflictError("Task worktree directory is not a real directory");

    const owned = new Map<string, WorktreeRegistration>();
    for (const entry of await registeredWorktrees(repoRoot)) {
      const name = basename(entry.path);
      const inside = [root, configuredRoot].includes(dirname(entry.path));
      const refName = entry.ref?.startsWith(managedRef) ? entry.ref.slice(managedRef.length) : "";
      if (!(inside && (name === roomId || matchesRoom(name))) && !matchesRoom(refName)) continue;
      const archive = dirname(entry.path);
      if (dirname(archive) === join(canonicalData, "worktree-archive") && refName === name &&
          basename(archive).startsWith(name + "-") && await realpath(entry.path).catch(() => undefined) === entry.path) continue;
      if (!inside || managedTaskOwner(name, entry.ref)?.roomId !== roomId || owned.has(name)) {
        throw new GitConflictError(`Unsafe task worktree registration for room ${roomId}`);
      }
      owned.set(name, entry);
    }
    if (directory && (await readdir(root)).some((name) => (name === roomId || matchesRoom(name)) && !owned.has(name))) {
      throw new GitConflictError(`Unregistered task worktree path for room ${roomId}`);
    }
    if (!owned.size) return;

    const commonDir = await gitDirectory(repoRoot, "--git-common-dir");
    for (const [name, entry] of owned) await verifyRemovableWorktree(entry, join(root, name), commonDir);
    for (const [name, entry] of owned) {
      if (owned.size > 1) await verifyRemovableWorktree(entry, join(root, name), commonDir);
      await removeProtectedWorkspaceFiles(entry.path);
      if (await worktreeHasUnprotectedChanges(entry.path)) throw new GitConflictError(`Task worktree ${name} changed during cleanup`);
      await git(repoRoot, ["worktree", "remove", "--", entry.path]);
    }
  } catch (error) {
    if (error instanceof GitConflictError) throw error;
    throw new GitConflictError(`Could not safely remove task worktrees for room ${roomId}`, { cause: error });
  }
}

export async function roomTaskFileRoot(
  repoRoot: string, dataDir: string, roomId: string, worktreePath: string, taskBranch: string,
): Promise<string> {
  const parent = join(await realpath(dataDir), "worktrees");
  const root = resolve(worktreePath);
  const name = basename(root);
  if (dirname(root) !== parent || managedTaskOwner(name, "refs/heads/" + taskBranch)?.roomId !== roomId ||
    !(await lstat(root)).isDirectory() || await realpath(root) !== root) {
    throw new GitConflictError("Cannot verify the room task directory");
  }
  if (!(await lstat(join(root, ".git"))).isFile()) throw new GitConflictError("Cannot verify the room task worktree registration");
  const [entries, verification, expectedCommonDir] = await Promise.all([
    registeredWorktrees(repoRoot),
    git(root, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir", "--symbolic-full-name", "HEAD"]),
    gitDirectory(repoRoot, "--git-common-dir"),
  ]);
  const entry = entries.find(({ path }) => path === root);
  const [topLevel, commonDir, actualRef] = verification.trimEnd().split(/\r?\n/u);
  const expectedRef = "refs/heads/" + taskBranch;
  if (!entry || entry.blocked || entry.ref !== expectedRef || actualRef !== expectedRef || !topLevel || !commonDir ||
    await realpath(topLevel) !== root || await realpath(commonDir) !== expectedCommonDir) {
    throw new GitConflictError("Cannot verify the room task worktree registration");
  }
  return root;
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
  const path = join(directory, basename(directory));
  let registered = false;
  async function cleanup(): Promise<void> {
    if (registered) {
      const hasGit = await lstat(join(path, ".git")).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (hasGit) await removeProtectedWorkspaceFiles(path);
      try {
        await git(repoRoot, ["worktree", "remove", "--force", "--", path], { ...options, hooksPath: directory });
      } catch (error) {
        await rm(directory, { recursive: true, force: true });
        await git(repoRoot, ["worktree", "prune"], { ...options, hooksPath: directory }).catch(() => {});
        const exists = await lstat(path).then(() => true, () => false);
        if (exists) throw error;
      }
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

async function captureSnapshot(cwd: string, indexFile: string, indexPath: string, excluded: readonly string[] = []): Promise<GitSnapshot> {
  const [head, sparse, manifest] = await Promise.all([
    currentHead(cwd),
    git(cwd, ["config", "--bool", "--default", "false", "--get", "core.sparseCheckout"]),
    protectedWorkspacePaths(cwd),
  ]);
  if (sparse.trim() === "true") throw new Error("Git snapshots require a full checkout");
  const protectedPaths = excluded.length ? [...manifest, ...excluded] : manifest;
  const stagedIndex = `${indexFile}-staged`;
  await copyFile(indexPath, stagedIndex).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  await validateProtectedIndex(cwd, protectedPaths, stagedIndex);
  const indexTree = (await git(cwd, ["write-tree"], { indexFile: stagedIndex })).trim();
  // A fresh index observes tracked files even when users have set assume-unchanged flags.
  await git(cwd, ["read-tree", indexTree], { indexFile });
  if (protectedPaths.length) {
    await git(cwd, ["add", "--update", "--"], { indexFile });
    const names = await git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"], { indexFile });
    const protectedKeys = protectedPaths.map(mappedPathKey);
    // Git treats an explicitly ignored literal as an add error even inside an exclusion pathspec.
    const unprotected = names.split("\0").filter((path) => path && !isProtectedPath(path, protectedPaths) &&
      !protectedKeys.some((key) => key.startsWith(mappedPathKey(path) + "/")));
    if (unprotected.length) {
      const pathspec = indexFile + "-paths";
      await writeFile(pathspec, unprotected.map((path) => ":(top,literal)" + path).join("\0") + "\0");
      await git(cwd, ["add", "--pathspec-from-file=" + pathspec, "--pathspec-file-nul"], { indexFile });
    }
  } else {
    await git(cwd, ["add", "--all", "--"], { indexFile });
  }
  await validateProtectedIndex(cwd, protectedPaths, indexFile);
  const worktreeTree = (await git(cwd, ["write-tree"], { indexFile })).trim();
  return { head, worktreeTree, indexTree };
}

export function snapshot(cwd: string, excluded?: readonly string[]): Promise<GitSnapshot> {
  return temporaryDirectory(async (directory) => captureSnapshot(cwd, join(directory, "work"), await realIndexPath(cwd), excluded));
}

const diffArgs = ["-c", "core.quotePath=true", "diff", "--no-ext-diff", "--no-textconv", "--no-color",
  "--src-prefix=a/", "--dst-prefix=b/", "--submodule=short", "--patch"];

function patchSummary(patch: string): { stat: string; files: string[]; patch: string } {
  const files = parsePatch(patch, [], false);
  if (!files.length) return { stat: "", files: [], patch };
  let additions = 0;
  let deletions = 0;
  const stats = files.map((file) => {
    additions += file.additions;
    deletions += file.deletions;
    const path = patchPath(file.path);
    const name = file.previousPath ? patchPath(file.previousPath) + " => " + path : path;
    return " " + name + " | " + (file.binary ? "Bin" : `${file.additions + file.deletions} +${file.additions} -${file.deletions}`);
  });
  stats.push(` ${files.length} ${files.length === 1 ? "file" : "files"} changed, ${additions} insertion(s)(+), ${deletions} deletion(s)(-)`);
  return { stat: stats.join("\n"), files: files.map(({ path }) => path), patch };
}

export async function compareDiff(cwd: string, revisions: string[], options: GitOptions = {}): Promise<ReturnType<typeof patchSummary>> {
  return patchSummary(await git(cwd, [...diffArgs, "--end-of-options", ...revisions, "--"], options));
}

function patchPath(path: string): string {
  if (!/[^ -~]|["\\]/u.test(path)) return path;
  const bytes = Buffer.from(path);
  return '"' + Array.from(bytes, (byte) =>
    byte >= 32 && byte < 127 && byte !== 34 && byte !== 92 ? String.fromCharCode(byte) : "\\" + byte.toString(8).padStart(3, "0")).join("") + '"';
}

async function untrackedPatch(cwd: string, path: string): Promise<string> {
  const target = join(cwd, path);
  const info = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!info?.isFile() && !info?.isSymbolicLink()) return "";
  const mode = info.isSymbolicLink() ? "120000" : info.mode & 0o111 ? "100755" : "100644";
  const before = patchPath("a/" + path);
  const after = patchPath("b/" + path);
  const header = `diff --git ${before} ${after}\nnew file mode ${mode}\n`;
  if (!info.size) return header;

  let content: Buffer;
  if (info.isSymbolicLink()) {
    content = await readlink(target, { encoding: "buffer" });
  } else {
    const within = relative(cwd, await realpath(target));
    if (!within || isAbsolute(within) || within === ".." || within.startsWith(".." + sep)) {
      throw new GitConflictError("Untracked diff path leaves its workspace");
    }
    const file = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const sample = Buffer.allocUnsafe(Math.min(8000, info.size));
      const { bytesRead } = await file.read(sample, 0, sample.length, 0);
      if (sample.subarray(0, bytesRead).includes(0)) return header + `Binary files /dev/null and ${after} differ\n`;
      if (info.size > diffOutputLimit) throw new GitConflictError("Working tree diff exceeds the 16 MiB preview limit");
      content = await file.readFile();
    } finally {
      await file.close();
    }
  }
  if (!content.length) return header;
  const text = content.toString("utf8");
  const endsWithNewline = text.endsWith("\n");
  const body = endsWithNewline ? text.slice(0, -1) : text;
  let lines = 1;
  const added = body.replaceAll("\n", () => { lines++; return "\n+"; });
  return header + `--- /dev/null\n+++ ${after}\n@@ -0,0 +1,${lines} @@\n+${added}\n` +
    (endsWithNewline ? "" : "\\ No newline at end of file\n");
}

export async function workingTreeDiff(cwd: string, head: string): Promise<ReturnType<typeof patchSummary>> {
  const options = { isolated: true };
  const [tracked, status, gitDirs] = await Promise.all([
    git(cwd, [...diffArgs, "--end-of-options", head, "--"], options),
    git(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"], options),
    git(cwd, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"], options),
  ]);
  const directories = await Promise.all(gitDirs.trimEnd().split(/\r?\n/u).map((path) => realpath(path)));
  const metadata = directories.map((path) => relative(cwd, path)).filter((path) =>
    path && !isAbsolute(path) && !path.startsWith(".." + sep) && path !== "..").map((path) => mappedPathKey(path.split(sep).join("/")));
  const protectedPaths = await readProtectedManifest(directories[0]!);
  if (protectedPaths.length) {
    await Promise.all([validateProtectedIndex(cwd, protectedPaths), validateProtectedTree(cwd, head, protectedPaths)]);
  }
  const files = status.split("\0").filter((entry) => entry.startsWith("?? ")).map((entry) => entry.slice(3));
  const patches = [tracked];
  let outputBytes = Buffer.byteLength(tracked);
  for (const path of files) {
    const key = mappedPathKey(path);
    if (path.endsWith("/") || isProtectedPath(path, protectedPaths) || metadata.some((dir) => key === dir || key.startsWith(dir + "/"))) continue;
    const patch = await untrackedPatch(cwd, path);
    outputBytes += Buffer.byteLength(patch);
    if (outputBytes > diffOutputLimit) throw new GitConflictError("Working tree diff exceeds the 16 MiB preview limit");
    patches.push(patch);
  }
  return patchSummary(patches.join(""));
}

export async function diff(cwd: string, baseSha: string, expected?: GitSnapshot): Promise<ReturnType<typeof patchSummary>> {
  const { worktreeTree } = expected ?? await snapshot(cwd);
  const [base, tree, protectedPaths] = await Promise.all([
    git(cwd, ["rev-parse", "--verify", "--end-of-options", `${baseSha}^{tree}`]).then((value) => value.trim()),
    git(cwd, ["rev-parse", "--verify", "--end-of-options", `${worktreeTree}^{tree}`]).then((value) => value.trim()),
    protectedWorkspacePaths(cwd),
  ]);
  await Promise.all([validateProtectedTree(cwd, base, protectedPaths), validateProtectedTree(cwd, tree, protectedPaths)]);
  return compareDiff(cwd, [base, tree]);
}

async function refTransaction(cwd: string, commands: string[], hooksPath: string): Promise<void> {
  const command = gitProcess(cwd, ["update-ref", "--no-deref", "--stdin"], { hooksPath, isolated: true });
  const pending = run("git", command.args, command.options);
  pending.child.stdin?.on("error", () => undefined);
  pending.child.stdin?.end(commands.join("\n") + "\n");
  await pending;
}

export function updateRefs(cwd: string, commands: string[], beforeUpdate?: () => void): Promise<void> {
  return temporaryDirectory((hooksPath) => {
    beforeUpdate?.();
    return refTransaction(cwd, commands, hooksPath);
  });
}

export function updateCheckpointRefs(cwd: string, id: string, snapshot: GitSnapshot, remove = false): Promise<void> {
  const base = "refs/myharness/checkpoints/" + id;
  const operation = remove ? "delete" : "create";
  return updateRefs(cwd, [
    operation + " " + base + "/worktree " + snapshot.worktreeTree,
    operation + " " + base + "/index " + snapshot.indexTree,
  ]);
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

export async function withLockedIndex<T>(
  cwd: string,
  operation: (indexPath: string, prepare: (source: string) => Promise<void>, install: () => Promise<void>) => Promise<T>,
): Promise<T> {
  const indexPath = await realIndexPath(cwd);
  const lockPath = `${indexPath}.lock`;
  const lock = await open(lockPath, "wx").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EEXIST") throw new GitConflictError("Another Git operation has locked the index", { cause: error });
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

export function equalSnapshot(a: GitSnapshot, b: GitSnapshot): boolean {
  return a.head === b.head && a.worktreeTree === b.worktreeTree && a.indexTree === b.indexTree;
}

export async function restore(cwd: string, before: GitSnapshot, expected: GitSnapshot, expectedBranch?: string, beforeApply?: () => void): Promise<void> {
  if (before.head !== expected.head) throw new GitConflictError("Task HEAD changed during the turn");
  const ref = await taskRef(cwd);
  if (expectedBranch && ref !== `refs/heads/${expectedBranch}`) throw new GitConflictError("Task branch changed before restore");
  await temporaryDirectory((directory) => withLockedIndex(cwd, async (indexPath, prepare, install) => {
    const indexFile = join(directory, "work");
    const actual = await captureSnapshot(cwd, indexFile, indexPath);
    if (equalSnapshot(actual, before)) return;
    if (!equalSnapshot(actual, expected)) throw new GitConflictError("Task contents changed after the stopped snapshot");

    const protectedPaths = await protectedWorkspacePaths(cwd);
    await Promise.all([validateProtectedTree(cwd, before.indexTree, protectedPaths), validateProtectedTree(cwd, before.worktreeTree, protectedPaths)]);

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
      beforeApply?.();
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
  outputRef?: string,
): Promise<string> {
  const ref = await taskRef(cwd);
  if (expectedBranch && ref !== `refs/heads/${expectedBranch}`) throw new GitConflictError("Task branch changed after audit");
  return temporaryDirectory((directory) => withLockedIndex(cwd, async (indexPath, prepare, install) => {
    const hooksPath = directory;
    const tree = (await git(cwd, ["rev-parse", "--verify", "--end-of-options", `${expected.worktreeTree}^{tree}`])).trim();
    const head = (await git(cwd, ["rev-parse", "--verify", "--end-of-options", `${expected.head}^{commit}`])).trim();
    await validateProtectedTree(cwd, tree, await protectedWorkspacePaths(cwd));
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
      if (outputRef) await refTransaction(cwd, [`update ${ref} ${sha} ${head}`, `create ${outputRef} ${sha}`], hooksPath);
      else await git(cwd, ["update-ref", "-m", "myHarness audited commit", ref, sha, head], { hooksPath });
    } catch (error) {
      throw new GitConflictError("Task branch could not be updated after audit", { cause: error });
    }
    try {
      if (stagedChanged) await install();
    } catch (error) {
      if (outputRef) await refTransaction(cwd, [`update ${ref} ${head} ${sha}`, `delete ${outputRef} ${sha}`], hooksPath);
      else await git(cwd, ["update-ref", "-m", "myHarness index update failed", ref, head, sha], { hooksPath });
      throw error;
    }
    return sha;
  }));
}
