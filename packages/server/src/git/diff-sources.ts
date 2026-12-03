import type { DiffSourceKind, DiffSourceResult } from "@myharness/shared";
import { diff, git, GitConflictError } from "./git-guard.js";

export type DiffSourceFailure = "invalid_ref" | "missing_ref" | "invalid_source";

export class DiffSourceError extends Error {
  constructor(readonly kind: DiffSourceFailure, message: string) {
    super(message);
  }
}

export interface DiffSourceOptions {
  source: DiffSourceKind;
  task?: { worktreePath: string; baseCommitSha: string };
  ref?: string;
  baseRef?: string;
}

async function headCommit(repoRoot: string): Promise<string> {
  return (await git(repoRoot, ["rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"], { isolated: true })).trim();
}

async function resolveLocalBranch(repoRoot: string, ref: string, field: string): Promise<string> {
  if (!ref || ref.length > 1024 || ref.startsWith("-") || /\p{Cc}/u.test(ref)) {
    throw new DiffSourceError("invalid_ref", `Invalid ${field}`);
  }
  await git(repoRoot, ["check-ref-format", "--branch", ref], { isolated: true }).catch(() => {
    throw new DiffSourceError("invalid_ref", `Invalid ${field}`);
  });
  const commit = await git(repoRoot, ["rev-parse", "--verify", "--end-of-options", "refs/heads/" + ref + "^{commit}"], { isolated: true })
    .catch(() => {
      throw new DiffSourceError("missing_ref", `Local branch not found: ${ref}`);
    });
  return commit.trim();
}

async function resolveBase(repoRoot: string, baseRef: string | undefined): Promise<{ name: string; sha: string }> {
  if (!baseRef || baseRef === "HEAD") return { name: "HEAD", sha: await headCommit(repoRoot) };
  try {
    return { name: baseRef, sha: await resolveLocalBranch(repoRoot, baseRef, "base branch") };
  } catch (error) {
    if (error instanceof DiffSourceError) return { name: "HEAD", sha: await headCommit(repoRoot) };
    throw error;
  }
}

async function compare(repoRoot: string, revision: string): Promise<Pick<DiffSourceResult, "stat" | "files" | "patch">> {
  const args = ["diff", "--no-ext-diff", "--no-textconv", "--no-color"];
  const [stat, files, patch] = await Promise.all([
    git(repoRoot, [...args, "--stat", revision, "--"], { isolated: true }),
    git(repoRoot, [...args, "--name-only", "-z", revision, "--"], { isolated: true }),
    git(repoRoot, [...args, "--patch", revision, "--"], { isolated: true }),
  ]);
  return { stat: stat.trimEnd(), files: files.split("\0").filter(Boolean), patch };
}

export async function listLocalBranches(repoRoot: string): Promise<{ current?: string; branches: string[] }> {
  const output = await git(repoRoot, ["for-each-ref", "--format=%(refname:short)%00%(HEAD)", "refs/heads"], { isolated: true });
  const branches: string[] = [];
  let current: string | undefined;
  for (const line of output.split(/\r?\n/u)) {
    if (!line) continue;
    const [name, marker = ""] = line.split("\0");
    if (!name) continue;
    branches.push(name);
    if (marker.trim() === "*") current = name;
  }
  if (!branches.length) throw new GitConflictError("Repository has no local branches");
  return { current, branches };
}

export async function inspectDiffSource(repoRoot: string, options: DiffSourceOptions): Promise<DiffSourceResult> {
  switch (options.source) {
    case "task": {
      if (!options.task) throw new DiffSourceError("invalid_source", "Task diff requires a task worktree");
      const change = await diff(options.task.worktreePath, options.task.baseCommitSha);
      return { source: "task", base: options.task.baseCommitSha, target: "worktree", ...change, reviewable: true };
    }
    case "working_tree": {
      const head = await headCommit(repoRoot);
      const change = await diff(repoRoot, head);
      return { source: "working_tree", base: head, target: "worktree", ...change, reviewable: false };
    }
    case "branch": {
      if (!options.ref) throw new DiffSourceError("invalid_ref", "Choose a local branch to compare");
      const base = await resolveBase(repoRoot, options.baseRef);
      const target = await resolveLocalBranch(repoRoot, options.ref, "branch ref");
      const change = await compare(repoRoot, `${base.sha}...${target}`);
      return { source: "branch", base: base.name, target: options.ref, ...change, reviewable: false };
    }
    default:
      throw new DiffSourceError("invalid_source", "Invalid diff source");
  }
}
