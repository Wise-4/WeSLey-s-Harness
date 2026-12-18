import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { ProcessSupervisor } from "../../packages/server/src/process/process-supervisor.js";

const run = promisify(execFile);

async function probeGit(root: string): Promise<void> {
  const repository = join(root, "main");
  const worktree = join(root, "task");
  const shadowIndex = join(root, "shadow-index");
  const gitEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")),
  );
  gitEnv.GIT_CONFIG_NOSYSTEM = "1";
  gitEnv.GIT_CONFIG_GLOBAL = join(root, "gitconfig");
  gitEnv.GIT_OPTIONAL_LOCKS = "0";

  async function git(cwd: string, args: string[], index?: string): Promise<string> {
    const env = index ? { ...gitEnv, GIT_INDEX_FILE: index } : gitEnv;
    const { stdout } = await run("git", args, { cwd, env, windowsHide: true });
    return stdout;
  }

  const status = (cwd: string) => git(cwd, ["status", "--porcelain=v1", "--untracked-files=all"]);
  const indexPath = async (cwd: string) =>
    (await git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "index"])).trim();

  await mkdir(repository);
  await git(repository, ["init", "--initial-branch=main", "--template="]);
  await git(repository, ["config", "core.autocrlf", "false"]);
  await writeFile(join(repository, "first.txt"), "first base\n");
  await writeFile(join(repository, "second.txt"), "second base\n");
  await git(repository, ["add", "--all"]);
  await git(repository, ["-c", "user.name=M0 Probe", "-c", "user.email=m0@example.invalid", "commit", "-m", "Base"]);
  const head = await git(repository, ["rev-parse", "HEAD"]);

  await writeFile(join(repository, "first.txt"), "first unstaged\n");
  await writeFile(join(repository, "second.txt"), "second staged\n");
  await git(repository, ["add", "--", "second.txt"]);
  await writeFile(join(repository, "untracked.txt"), "main untracked\n");
  const dirtyStatus = await status(repository);
  assert.deepEqual(dirtyStatus.trimEnd().split(/\r?\n/), [" M first.txt", "M  second.txt", "?? untracked.txt"]);
  const mainIndexPath = await indexPath(repository);
  const mainIndex = await readFile(mainIndexPath);

  async function assertMainUnchanged(): Promise<void> {
    assert.equal((await git(repository, ["symbolic-ref", "--short", "HEAD"])).trim(), "main");
    assert.equal(await git(repository, ["rev-parse", "HEAD"]), head);
    assert.equal(await status(repository), dirtyStatus);
    assert.deepEqual(await readFile(mainIndexPath), mainIndex);
    assert.equal(await readFile(join(repository, "first.txt"), "utf8"), "first unstaged\n");
    assert.equal(await readFile(join(repository, "second.txt"), "utf8"), "second staged\n");
    assert.equal(await readFile(join(repository, "untracked.txt"), "utf8"), "main untracked\n");
  }

  await git(repository, ["worktree", "add", "-b", "feat/test", worktree, "HEAD"]);
  assert.equal(await git(worktree, ["rev-parse", "HEAD"]), head);
  assert.equal(await status(worktree), "");
  assert.equal(await readFile(join(worktree, "first.txt"), "utf8"), "first base\n");
  assert.equal(await readFile(join(worktree, "second.txt"), "utf8"), "second base\n");
  await assert.rejects(readFile(join(worktree, "untracked.txt")), { code: "ENOENT" });
  await assertMainUnchanged();
  console.log("Git worktree OK: clean HEAD; main staged, unstaged and untracked data preserved");

  await writeFile(join(worktree, "first.txt"), "worktree staged\n");
  await git(worktree, ["add", "--", "first.txt"]);
  await writeFile(join(worktree, "first.txt"), "worktree unstaged\n");
  await rm(join(worktree, "second.txt"));
  await writeFile(join(worktree, "before.txt"), "pre-existing untracked\n");
  const beforeStatus = await status(worktree);
  assert.deepEqual(beforeStatus.trimEnd().split(/\r?\n/), ["MM first.txt", " D second.txt", "?? before.txt"]);
  const taskIndexPath = await indexPath(worktree);
  const taskIndex = await readFile(taskIndexPath);

  async function assertWorktreeBeforeTurn(): Promise<void> {
    assert.equal(await readFile(join(worktree, "first.txt"), "utf8"), "worktree unstaged\n");
    assert.equal(await readFile(join(worktree, "before.txt"), "utf8"), "pre-existing untracked\n");
    await assert.rejects(readFile(join(worktree, "second.txt")), { code: "ENOENT" });
    await assert.rejects(readFile(join(worktree, "after.txt")), { code: "ENOENT" });
    assert.equal(await status(worktree), beforeStatus);
    assert.deepEqual(await readFile(taskIndexPath), taskIndex);
  }

  await git(worktree, ["read-tree", "HEAD"], shadowIndex);
  await git(worktree, ["add", "--all"], shadowIndex);
  const tree = (await git(worktree, ["write-tree"], shadowIndex)).trim();
  await assertWorktreeBeforeTurn();

  await writeFile(join(worktree, "first.txt"), "turn changes\n");
  await writeFile(join(worktree, "second.txt"), "turn recreated deleted file\n");
  await rm(join(worktree, "before.txt"));
  await writeFile(join(worktree, "after.txt"), "turn created file\n");

  // Index the current files in the shadow index so read-tree can also remove files created during the turn.
  await git(worktree, ["add", "--all"], shadowIndex);
  await git(worktree, ["read-tree", "--reset", "-u", tree], shadowIndex);
  await assertWorktreeBeforeTurn();
  await assertMainUnchanged();
  console.log(`Git snapshot OK: ${tree}; restored edits, deletion and untracked file; real indexes byte-identical`);
}

// The deepest child reports readiness first. All three wait indefinitely and ignore SIGTERM.
const processFixture = `
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const depth = Number(process.argv[1]);
const source = process.argv[2];
process.on("SIGTERM", () => {});
setInterval(() => {}, 1000);
if (depth === 0) {
  console.log(JSON.stringify([process.pid]));
} else {
  const child = spawn(process.execPath, ["-e", source, String(depth - 1), source], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const output = createInterface({ input: child.stdout });
  output.once("line", (line) => {
    console.log(JSON.stringify([process.pid, ...JSON.parse(line)]));
    output.close();
  });
}
`;

async function probeProcessTree(): Promise<void> {
  const supervisor = new ProcessSupervisor(process.execPath, ["-e", processFixture, "2", processFixture]);
  supervisor.child.stderr.pipe(process.stderr);
  const output = createInterface({ input: supervisor.child.stdout });
  let pids: number[] = [];

  try {
    const [line] = await Promise.race([
      once(output, "line", { signal: AbortSignal.timeout(5000) }),
      supervisor.closed.then((exit) => {
        throw new Error(`Process fixture exited before reporting PIDs: ${JSON.stringify(exit)}`);
      }),
    ]);
    pids = JSON.parse(line as string) as number[];
    assert.equal(pids.length, 3);
    assert.equal(new Set(pids).size, 3);
    assert.equal(pids[0], supervisor.child.pid);
    for (const pid of pids) assert.equal(process.kill(pid, 0), true);
  } finally {
    output.close();
    await supervisor.terminate(pids);
  }

  const exit = await supervisor.closed;
  if (process.platform !== "win32") assert.equal(exit.signal, "SIGKILL");
  console.log(`Process tree OK: ${pids.join(" -> ")} exited via ${exit.signal ?? "taskkill /T /F"}`);
}

const root = await mkdtemp(join(tmpdir(), "myharness-m0-"));
try {
  await probeGit(root);
  await probeProcessTree();
} finally {
  await rm(root, { recursive: true, force: true });
}
