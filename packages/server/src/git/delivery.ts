import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { constants } from "node:fs";
import { access, copyFile, lstat, mkdir, mkdtemp, realpath, rmdir, stat, writeFile } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join, relative, sep } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import type { DeliveryPreview, DeliveryResult, ManagedWorktree, WorkspaceSettings } from "@myharness/shared";
import { checkNoGitOperation, checkProtectedCleanupIndex, checkRetainedWorkspaceFiles, createTaskWorktree, currentHead, git, gitDirectory, GitConflictError, gitProcess,
  managedTaskOwner, registeredWorktrees, removeProtectedWorkspaceFiles, roomTaskFileRoot, temporaryDirectory, updateRefs, withLockedIndex,
  worktreeHasUnprotectedChanges } from "./git-guard.js";

interface DeliveryRepository {
  repoRoot: string;
  defaultBranch: string;
}

interface VerifiedDelivery {
  taskBranch: string;
  finalCommitSha: string;
  lastAuditedTreeSha: string;
}

interface DeliveryPlan {
  preview: DeliveryPreview;
  tree: string;
  defaultRef: string;
  taskRef: string;
}

export interface DeliveryHeads {
  expectedTargetVersion?: string;
  expectedDefaultHead: string;
  expectedTaskHead: string;
}

export type OwnedWorktree = Pick<ManagedWorktree, "id" | "path" | "branch" | "head" | "dirty"> & { roomId: string; repoRoot: string };

function code(error: unknown): unknown {
  return (error as { code?: unknown }).code;
}

function fields(output: string): string[] {
  return output.split("\0").filter(Boolean);
}

async function readCommit(root: string, ref: string): Promise<string> {
  return (await git(root, ["rev-parse", "--verify", "--end-of-options", ref + "^{commit}"], { isolated: true })).trim();
}

async function checkedRoot(root: string): Promise<void> {
  const [actual, canonical] = await Promise.all([git(root, ["rev-parse", "--show-toplevel"]), realpath(root)]);
  if (canonical !== root || await realpath(actual.trimEnd()) !== root) {
    throw new GitConflictError("Registered repository root changed");
  }
}

async function checkGitDrivers(root: string): Promise<void> {
  // These repository settings may execute commands during status, merge, or checkout.
  const drivers = await git(root, ["config", "--name-only", "--get-regexp", "^(filter\\..*\\.(clean|smudge|process)|merge\\..*\\.driver)$"],
    { isolated: true }).catch((error: unknown) => {
    if (code(error) === 1) return "";
    throw error;
  });
  if (drivers.trim()) throw new GitConflictError("Delivery or cleanup requires Git without custom filter or merge commands");
}

export async function isGitAncestor(root: string, base: string, tip: string): Promise<boolean> {
  return git(root, ["merge-base", "--is-ancestor", base, tip], { isolated: true }).then(() => true, (error: unknown) => {
    if (code(error) === 1) return false;
    throw error;
  });
}

export async function registeredDefaultHead(workspace: DeliveryRepository): Promise<string | undefined> {
  if (workspace.defaultBranch === "HEAD") return;
  return readCommit(workspace.repoRoot, "refs/heads/" + workspace.defaultBranch).catch((error: unknown) => {
    if (code(error) === 128) return undefined;
    throw error;
  });
}

export async function prepareRoomTaskWorktree(workspace: DeliveryRepository, dataDir: string, roomId: string, epoch: number,
  protectedPaths: readonly string[], checkTurn: () => void, expectedHead?: string, separatePath = false) {
  const { repoRoot } = workspace;
  await checkedRoot(repoRoot);
  const parent = join(await realpath(dataDir), "worktrees");
  await mkdir(parent, { recursive: true });
  if (!(await lstat(parent)).isDirectory() || await realpath(parent) !== parent) {
    throw new GitConflictError("Task worktree directory is not a real directory");
  }
  const path = join(parent, separatePath ? roomId + "-" + epoch : roomId);
  const branch = `feat/myharness-${roomId}-${epoch}`;
  const [baseCommitSha, entries, present] = await Promise.all([
    readCommit(repoRoot, "HEAD"),
    registeredWorktrees(repoRoot),
    lstat(path).catch((error: unknown) => {
      if (code(error) !== "ENOENT") throw error;
    }),
  ]);
  if (expectedHead && baseCommitSha !== expectedHead) throw new GitConflictError("目标分支的基线已变化，请重新核对。");
  const entry = entries.find((candidate) => candidate.path === path);
  if (entry && managedTaskOwner(roomId, entry.ref)?.roomId !== roomId) {
    throw new GitConflictError("Cannot verify ownership of the retained task worktree");
  }
  if (!present) {
    checkTurn();
    // Remove only this missing registration. Git preserves the old branch and refuses locked worktrees.
    if (entry) await git(repoRoot, ["worktree", "remove", "--", path], { isolated: true });
    checkTurn();
    return { ...await createTaskWorktree(repoRoot, path, branch, baseCommitSha), reused: false };
  }
  if (!entry?.ref) throw new GitConflictError("Unregistered task worktree path");

  const previousBranch = entry.ref.slice("refs/heads/".length);
  await roomTaskFileRoot(repoRoot, dataDir, roomId, path, previousBranch);
  await checkGitDrivers(path);
  if ((await git(path, ["config", "--bool", "--default", "false", "--get", "core.sparseCheckout"], { isolated: true })).trim() === "true") {
    throw new GitConflictError("The retained task worktree uses sparse checkout");
  }
  const head = await readCommit(path, "HEAD");
  if (!await isGitAncestor(repoRoot, head, baseCommitSha)) {
    const defaultHead = await registeredDefaultHead(workspace);
    if (!defaultHead || !await isGitAncestor(repoRoot, head, defaultHead)) {
      throw new GitConflictError("The retained task worktree contains undelivered commits");
    }
  }
  async function checkClean() {
    await checkNoGitOperation(path);
    if (await worktreeHasUnprotectedChanges(path, { includeIgnored: false, isolated: true })) {
      throw new GitConflictError("The retained task worktree contains undelivered changes");
    }
    await checkRetainedWorkspaceFiles(path, protectedPaths, baseCommitSha);
  }
  await checkClean();
  if (previousBranch !== branch) {
    await temporaryDirectory(async (hooksPath) => {
      await roomTaskFileRoot(repoRoot, dataDir, roomId, path, previousBranch);
      if (await readCommit(path, "HEAD") !== head) throw new GitConflictError("The retained task worktree HEAD changed");
      checkTurn();
      await git(path, ["switch", "--no-overwrite-ignore", "--no-recurse-submodules", "-c", branch, baseCommitSha],
        { hooksPath, isolated: true }).catch((cause: unknown) => {
          throw new GitConflictError("Git refused to switch the retained task worktree safely", { cause });
        });
    });
    await checkClean();
  }
  await roomTaskFileRoot(repoRoot, dataDir, roomId, path, branch);
  if (await readCommit(path, "HEAD") !== baseCommitSha) throw new GitConflictError("The retained task worktree HEAD changed");
  return { worktreePath: path, branch, baseCommitSha, reused: true };
}

export async function removeRoomRefs(workspace: DeliveryRepository, roomId: string): Promise<void> {
  const { repoRoot, defaultBranch } = workspace;
  const branchPrefix = "refs/heads/feat/myharness-" + roomId + "-";
  const checkpointPrefix = "refs/myharness/checkpoints/" + roomId + "/";
  const defaultRef = "refs/heads/" + defaultBranch;
  const head = await registeredDefaultHead(workspace);
  // Report only the presence of a worktree; its path may contain newlines.
  const format = "--format=%(refname) %(objectname) %(if)%(worktreepath)%(then)held%(end)%(symref)";
  const [branches, checkpoints] = await Promise.all([
    head ? git(repoRoot, ["for-each-ref", "--merged=" + head, format, branchPrefix + "*"], { isolated: true }) : "",
    git(repoRoot, ["for-each-ref", format, checkpointPrefix], { isolated: true }),
  ]);
  const commands: string[] = [];
  for (const line of branches.split("\n")) {
    const [ref, sha, held] = line.split(" ");
    if (ref?.startsWith(branchPrefix) && /^\d+$/u.test(ref.slice(branchPrefix.length)) && ref !== defaultRef && !held) {
      commands.push(`delete ${ref} ${sha}`);
    }
  }
  if (commands.length) commands.unshift(`verify ${defaultRef} ${head}`);
  for (const line of checkpoints.split("\n")) {
    const [ref, sha, symbolic] = line.split(" ");
    if (ref?.startsWith(checkpointPrefix) && /^[\da-f-]+\/(?:index|worktree)$/u.test(ref.slice(checkpointPrefix.length)) && !symbolic) {
      commands.push(`delete ${ref} ${sha}`);
    }
  }
  if (commands.length) {
    try {
      await updateRefs(repoRoot, commands);
    } catch (cause) {
      throw new GitConflictError("Room Git refs changed or could not be removed; retry room deletion", { cause });
    }
  }
}

async function deliveryPlan(workspace: DeliveryRepository, task: VerifiedDelivery): Promise<DeliveryPlan> {
  const { repoRoot: root, defaultBranch } = workspace;
  const { taskBranch, finalCommitSha } = task;
  const defaultRef = "refs/heads/" + defaultBranch;
  const taskRef = "refs/heads/" + taskBranch;
  if (defaultBranch === "HEAD" || defaultRef === taskRef || !/^feat\/myharness-[a-z0-9_-]+-\d+$/iu.test(taskBranch)) {
    throw new GitConflictError("Delivery requires a local default branch and a managed task branch");
  }
  await checkedRoot(root);
  await checkGitDrivers(root);
  const [defaultHead, taskHead] = await Promise.all([readCommit(root, defaultRef), readCommit(root, taskRef)]).catch((cause: unknown) => {
    throw new GitConflictError("The default or audited task branch is missing", { cause });
  });
  if (taskHead !== finalCommitSha) throw new GitConflictError("The task branch moved past its audited commit");
  const taskTree = (await git(root, ["rev-parse", "--verify", taskHead + "^{tree}"], { isolated: true })).trim();
  if (taskTree !== task.lastAuditedTreeSha) throw new GitConflictError("The task tip is not the audited tree");
  const merged = await git(root, ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", defaultHead, taskHead],
    { isolated: true }).then((output) => ({ output, conflicted: false }), (error: unknown) => {
    if (code(error) === 1) return { output: (error as { stdout: string }).stdout, conflicted: true };
    throw new GitConflictError("Git could not produce a merge preflight", { cause: error });
  });
  const [tree, ...paths] = fields(merged.output);
  if (!tree || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(tree)) throw new GitConflictError("Git returned an invalid merge tree");
  const mode = merged.conflicted ? "conflict" : await isGitAncestor(root, taskHead, defaultHead) ? "already_merged" :
    await isGitAncestor(root, defaultHead, taskHead) ? "fast_forward" : "merge_commit";
  return { preview: { defaultBranch, defaultHead, taskBranch, taskHead, mode, conflicts: [...new Set(paths)] }, tree, defaultRef, taskRef };
}

export async function deliveryPreflight(workspace: DeliveryRepository, task: VerifiedDelivery): Promise<DeliveryPreview> {
  return (await deliveryPlan(workspace, task)).preview;
}

async function checkoutIsDefault(root: string, ref: string): Promise<void> {
  const [headRef, sparse, entries] = await Promise.all([
    git(root, ["symbolic-ref", "--quiet", "HEAD"], { isolated: true }).catch(() => ""),
    git(root, ["config", "--bool", "--default", "false", "--get", "core.sparseCheckout"], { isolated: true }),
    registeredWorktrees(root),
  ]);
  if (headRef.trim() !== ref || sparse.trim() === "true" ||
      !entries.some(entry => entry.path === root && entry.ref === ref && !entry.blocked)) {
    throw new GitConflictError("目标工作树须完整检出指定分支并处于可用状态");
  }
  await checkNoGitOperation(root);
}

async function checkMainChanges(root: string, indexFile: string, before: string, after: string): Promise<void> {
  const options = { indexFile, isolated: true };
  // Refresh file metadata in the scratch index after a user undoes a local edit.
  await git(root, ["update-index", "-q", "--refresh"], options);
  const [staged, unstaged, flags, others, changed] = await Promise.all([
    git(root, ["diff-index", "--cached", "--name-only", "--ignore-submodules=none", "-z", before, "--"], options),
    git(root, ["diff-files", "--name-only", "--ignore-submodules=none", "-z", "--"], options),
    git(root, ["ls-files", "-v", "-z"], options),
    git(root, ["ls-files", "--others", "-z"], options),
    git(root, ["diff-tree", "--no-commit-id", "--name-only", "--no-renames", "-r", "-z", before, after, "--"], options),
  ]);
  if (staged || unstaged || fields(flags).some((entry) => /^[a-zS] /u.test(entry))) {
    throw new GitConflictError("Registered checkout has staged, unstaged, or hidden index changes");
  }
  // Canonicalize spelling for case-insensitive filesystems and macOS normalization.
  const normalize = (path: string) => path.replace(/\/$/u, "").normalize("NFC").toLowerCase();
  const files = new Set(fields(changed).map(normalize));
  const parents = new Set<string>();
  function ancestorPaths(path: string, visit: (path: string) => boolean): boolean {
    for (let end = path.lastIndexOf("/"); end !== -1; end = path.lastIndexOf("/", end - 1)) {
      if (visit(path.slice(0, end))) return true;
    }
    return false;
  }
  for (const path of files) ancestorPaths(path, (parent) => { parents.add(parent); return false; });
  for (const name of fields(others)) {
    const path = normalize(name);
    if (files.has(path) || parents.has(path) || ancestorPaths(path, (parent) => files.has(parent))) {
      throw new GitConflictError(`Delivery would overwrite an untracked or ignored path: ${name}`);
    }
  }
}

async function withDeliveryRefs<T>(root: string, hooksPath: string, plan: DeliveryPlan, target: string,
  apply: (publish: () => Promise<void>) => Promise<T>): Promise<T> {
  const { defaultRef, taskRef, preview } = plan;
  const launch = gitProcess(root, ["-c", "core.filesRefLockTimeout=1000", "-c", "core.packedRefsTimeout=1000",
    "update-ref", "-m", "myHarness local delivery", "--stdin"], { hooksPath, isolated: true });
  const child = spawn("git", launch.args, { ...launch.options, stdio: ["pipe", "pipe", "ignore"] });
  const closed = once(child, "close") as Promise<[number | null, NodeJS.Signals | null]>;
  void closed.catch(() => undefined);
  child.stdin.on("error", () => undefined);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let prepared = false;
  let committed = false;
  async function expect(line: string): Promise<void> {
    if ((await lines.next()).value !== line) throw new GitConflictError("Delivery refs moved or are locked by another Git operation");
  }
  try {
    child.stdin.write(`start\nupdate ${defaultRef} ${target} ${preview.defaultHead}\nverify ${taskRef} ${preview.taskHead}\nprepare\n`);
    await expect("start: ok");
    await expect("prepare: ok");
    prepared = true;
    // The prepared default-branch update holds both its ref and the checked-out HEAD lock.
    await checkoutIsDefault(root, defaultRef);
    return await apply(async () => {
      child.stdin.end("commit\n");
      await expect("commit: ok");
      committed = true;
      if ((await closed)[0] !== 0) throw new GitConflictError("Git could not publish the local delivery ref");
    });
  } finally {
    if (!committed && !child.stdin.writableEnded) child.stdin.end(prepared ? "abort\n" : undefined);
    await closed.catch(() => undefined);
  }
}

export async function mergeDelivery(workspace: DeliveryRepository, task: VerifiedDelivery, expected: DeliveryHeads): Promise<DeliveryResult> {
  const root = workspace.repoRoot;
  const plan = await deliveryPlan(workspace, task);
  const { mode, defaultBranch, defaultHead, taskHead } = plan.preview;
  if (defaultHead !== expected.expectedDefaultHead || taskHead !== expected.expectedTaskHead) {
    throw new GitConflictError("The default or audited task branch changed after preflight");
  }
  if (mode === "conflict") throw new GitConflictError("Git reported merge conflicts during preflight");
  await checkoutIsDefault(root, plan.defaultRef);
  if (mode === "already_merged") return { defaultBranch, commitSha: defaultHead, mode };

  return temporaryDirectory((directory) => withLockedIndex(root, async (realIndex, prepareIndex, installIndex) => {
    const indexFile = join(directory, "index");
    await copyFile(realIndex, indexFile);
    const checkout = join(directory, "checkout");
    await mkdir(checkout);
    await writeFile(join(checkout, "HEAD"), defaultHead + "\n");
    // Linked checkouts have a private index and a .git file pointing into the repository.
    await writeFile(join(checkout, "commondir"), await gitDirectory(root, "--git-common-dir") + "\n");
    const options = { hooksPath: directory, isolated: true, indexFile };
    const author = async (key: string) => (await git(root, ["config", "--get", key]).catch((error: unknown) => {
      if (code(error) === 1) return "";
      throw error;
    })).trim();
    const identity = mode === "merge_commit" ? await Promise.all([author("user.name"), author("user.email")]) : [];
    const target = mode === "fast_forward" ? taskHead : (await git(root, ["-c", "user.name=" + (identity[0] || "myHarness"),
      "-c", "user.email=" + (identity[1] || "myharness@localhost"), "commit-tree", "--no-gpg-sign", plan.tree,
      "-p", defaultHead, "-p", taskHead, "-m", "Merge " + task.taskBranch], options)).trim();
    await withDeliveryRefs(root, directory, plan, target, async (publish) => {
      await checkMainChanges(root, indexFile, defaultHead, target);
      // Only the scratch HEAD and index can be updated by checkout. Git's worktree safety checks still see the real project.
      const installTree = (to: string) => git(root, ["--git-dir", checkout, "--work-tree", root,
        "checkout", "--detach", "--no-overwrite-ignore", "--no-recurse-submodules", to], options);
      try {
        await installTree(target);
      } catch (cause) {
        throw new GitConflictError("Git refused to update the registered checkout safely", { cause });
      }
      let published = false;
      try {
        await prepareIndex(indexFile);
        await publish();
        published = true;
        await installIndex();
      } catch (cause) {
        if (published) await git(root, ["update-ref", "-m", "myHarness delivery index update failed", plan.defaultRef, defaultHead, target], options);
        await installTree(defaultHead);
        throw new GitConflictError("Git could not finish the local delivery", { cause });
      }
    });
    return { defaultBranch, commitSha: target, mode };
  }));
}

async function hasWorktreeChanges(path: string): Promise<boolean> {
  await checkGitDrivers(path);
  return worktreeHasUnprotectedChanges(path, { isolated: true });
}

export async function ownedWorktrees(repoRoot: string, dataDir: string, onlyId?: string): Promise<OwnedWorktree[]> {
  await checkedRoot(repoRoot);
  const parent = join(await realpath(dataDir), "worktrees");
  const result: OwnedWorktree[] = [];
  for (const entry of await registeredWorktrees(repoRoot)) {
    const owner = managedTaskOwner(basename(entry.path), entry.ref);
    if (!owner || onlyId && owner.id !== onlyId || dirname(entry.path) !== parent || entry.blocked) continue;
    const { id, roomId } = owner;
    const branch = "feat/myharness-" + id;
    const path = await roomTaskFileRoot(repoRoot, dataDir, roomId, entry.path, branch).catch(() => undefined);
    if (path) result.push({ id, path, branch, head: await currentHead(path), dirty: await hasWorktreeChanges(path), roomId, repoRoot });
  }
  return result;
}

export async function cleanOwnedWorktree(repoRoot: string, dataDir: string, target: OwnedWorktree,
  expectedHead: string, confirmDirty: boolean): Promise<{ id: string; removed: true; archivePath?: string }> {
  const { id, branch, roomId } = target;
  const path = await roomTaskFileRoot(repoRoot, dataDir, roomId, target.path, branch);
  if (await currentHead(path) !== expectedHead) throw new GitConflictError("Task worktree HEAD changed");
  await checkNoGitOperation(path);
  await checkProtectedCleanupIndex(path);
  const dirty = await hasWorktreeChanges(path);
  if (dirty && !confirmDirty) throw new GitConflictError("Task worktree contains uncommitted or ignored files. Confirm to archive it.");
  if (!dirty) {
    await removeProtectedWorkspaceFiles(path);
    if (await hasWorktreeChanges(path) || await currentHead(path) !== expectedHead) throw new GitConflictError("Task worktree changed during cleanup");
    await git(repoRoot, ["worktree", "remove", "--", path], { isolated: true });
    return { id, removed: true };
  }

  const parent = join(await realpath(dataDir), "worktree-archive");
  await mkdir(parent, { recursive: true });
  const archive = await lstat(parent);
  if (!archive.isDirectory() || await realpath(parent) !== parent || archive.dev !== (await lstat(path)).dev) {
    throw new GitConflictError("Worktree archive must be a real directory on the same volume as the task");
  }
  const directory = await mkdtemp(join(parent, id + "-"));
  const archivePath = join(directory, id);
  try {
    if (await currentHead(path) !== expectedHead) throw new GitConflictError("Task worktree HEAD changed");
    await checkProtectedCleanupIndex(path);
    await git(repoRoot, ["worktree", "move", "--force", "--", path, archivePath], { isolated: true });
  } catch (error) {
    await rmdir(directory).catch(() => undefined);
    throw error;
  }
  return { id, removed: true, archivePath };
}

export async function openWorkspacePath(root: string, opener: WorkspaceSettings["opener"] = "system"): Promise<void> {
  const windows = process.platform === "win32";
  const macLauncher = process.platform === "darwin" && opener !== "code";
  const binary = macLauncher ? "open" : windows ? { system: "explorer.exe", code: "Code.exe", agy: "Antigravity.exe" }[opener] :
    { system: "xdg-open", code: "code", agy: "antigravity" }[opener];
  const directories = windows && opener === "system" ? [process.env.SystemRoot ?? process.env.WINDIR ?? ""] :
    (process.env.Path ?? process.env.PATH ?? "").split(delimiter);
  if (windows && opener !== "system") {
    const application = opener === "code" ? "Microsoft VS Code" : "Antigravity";
    if (process.env.LOCALAPPDATA) directories.push(join(process.env.LOCALAPPDATA, "Programs", application));
    if (process.env.ProgramFiles) directories.push(join(process.env.ProgramFiles, application));
  }
  let command: string | undefined;
  for (const directory of directories) {
    if (!isAbsolute(directory)) continue;
    const candidate = await realpath(join(directory, binary)).catch(() => undefined);
    if (!candidate || !(await stat(candidate)).isFile()) continue;
    const fromRoot = relative(root, candidate);
    if (fromRoot !== ".." && !fromRoot.startsWith(".." + sep) && !isAbsolute(fromRoot)) continue;
    if (windows && !candidate.toLowerCase().endsWith(".exe")) continue;
    if (!windows && !await access(candidate, constants.X_OK).then(() => true, () => false)) continue;
    command = candidate;
    break;
  }
  if (!command) throw new GitConflictError("Selected workspace opener has no installed executable");
  if (await realpath(root) !== root || !(await lstat(root)).isDirectory()) throw new GitConflictError("Workspace directory changed before opening");
  if (macLauncher) {
    const args = opener === "agy" ? ["-a", "Antigravity", "--", root] : ["--", root];
    await promisify(execFile)(command, args, { cwd: root, timeout: 10_000, maxBuffer: 64 * 1024 }).catch((cause: unknown) => {
      throw new GitConflictError(opener === "agy" ? "macOS could not open Antigravity.app" : "macOS could not open the selected folder", { cause });
    });
    return;
  }
  const child = spawn(command, [root], { cwd: root, stdio: "ignore", detached: true, windowsHide: true });
  await once(child, "spawn");
  child.unref();
}
