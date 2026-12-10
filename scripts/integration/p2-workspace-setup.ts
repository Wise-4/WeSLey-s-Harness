import { configureTestRoom, installShortTaskTeam } from "./short-task-peer.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, chmod, link, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk/unstable";
import { commitAudited, diff, restore, snapshot } from "../../packages/server/src/git/git-guard.js";
import { startDaemon } from "../../packages/server/src/index.js";
import { processTreeIsAlive } from "../../packages/server/src/process/process-supervisor.js";
import type { RoomRuntime } from "../../packages/server/src/runtime/room-runtime.js";
import { Store, type RoomRecord, type WorkspaceRecord } from "../../packages/server/src/storage/store.js";
import type { ManagedWorktree } from "../../packages/shared/src/index.js";

const run = promisify(execFile);
const flag = "--p2-setup-acp";
const scope = "LOCAL_ONLY_P2_FIXTURE_PLACEHOLDER";
const safe = "Workspace setup supplied configuration";

async function fixture() {
  const sessionId = randomUUID();
  let cwd: string;
  const peer = agent().onRequest(methods.agent.initialize, ({ params }) => ({ protocolVersion: params.protocolVersion }))
    .onRequest(methods.agent.session.new, ({ params }) => {
      cwd = params.cwd;
      return { sessionId, modes: { currentModeId: "edit", availableModes: [{ id: "edit", name: "Edit" }] } };
    }).onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    assert.equal(params.sessionId, sessionId);
    assert.equal(await readFile(join(cwd, ".env"), "utf8"), scope);
    assert.equal(await readFile(join(cwd, "local-config.json"), "utf8"), scope);
    await writeFile(join(cwd, "sample.txt"), "Updated by fixture writer\n");
    const reply = safe;
    await client.notify(methods.client.session.update, { sessionId, update: { sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: reply },
    } });
    return { stopReason: "end_turn" };
  }).connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));
  await peer.closed;
}

function migratedWorkspace(path: string) {
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL,
    repo_root TEXT NOT NULL UNIQUE, default_branch TEXT NOT NULL, created_at INTEGER NOT NULL);
    INSERT INTO workspaces VALUES ('legacy', 'Legacy', '/legacy', 'main', 1);`);
  old.close();
  const store = new Store(path);
  try {
    assert.equal(store.getWorkspace("legacy")?.settings, undefined);
    store.putWorkspace({ ...store.getWorkspace("legacy")!, settings: { symlinkFiles: [".env"] } });
    assert.deepEqual(store.listWorkspaces()[0]?.settings, { symlinkFiles: [".env"] });
  } finally { store.close(); }
}

type View = Awaited<ReturnType<RoomRuntime["readRoom"]>>;

async function verify(root: string) {
  migratedWorkspace(join(root, "legacy.sqlite"));
  const repo = join(root, "repo");
  await mkdir(repo);
  const git = (cwd: string, ...args: string[]) => run("git", args, { cwd, windowsHide: true });
  await git(repo, "init", "--initial-branch=main", "--template=");
  await writeFile(join(repo, "sample.txt"), "Original\n");
  await writeFile(join(repo, ".gitignore"), ".setup-marker\n.env\n");
  await git(repo, "add", "--all");
  await git(repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "Fixture");
  await writeFile(join(repo, ".env"), scope);
  await writeFile(join(repo, "local-config.json"), scope);
  const daemon = await startDaemon(join(root, "state"), 0);
  const request = async <T,>(path: string, body?: object, status = 200, method = body ? "POST" : "GET"): Promise<T> => {
    const response = await fetch(daemon.url + path, { method, signal: AbortSignal.timeout(8_000),
      ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
    const text = await response.text();
    assert.equal(response.status, status, `${path}: ${text}`);
    return JSON.parse(text) as T;
  };
  try {
    const workspace = await request<WorkspaceRecord>("/api/workspaces", { name: "Fixture", repoRoot: repo }, 201);
    const ws = `/api/workspaces/${workspace.id}`;
    const writer = await request<{id:string}>("/api/roles", { handle: "writer", displayName: "Writer", rolePrompt: "Fixture",
      acpCommand: process.execPath, acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), flag],
    }, 201);
    const team = await installShortTaskTeam(daemon.url, writer.id);
    const update = (body: object, status = 200) => request<WorkspaceRecord>(ws, body, status, "PATCH");
    await update({ symlinkFiles: ["../outside"] }, 400);
    await update({ symlinkFiles: [".git/config"] }, 400);
    await update({ symlinkFiles: [".env", ".ENV"] }, 400);
    await update({ setupCommand: { command: "cmd.exe", args: ["/C", "echo unsafe"] } }, 400);
    const paths = [".env", "local-config.json", "absent.env"];
    const spec = (script: string, timeoutMs?: number) => ({ command: process.execPath, args: ["-e", script], ...(timeoutMs && { timeoutMs }) });
    const setup = spec("const fs=require('node:fs'); if(!fs.existsSync('.env'))process.exit(8); fs.writeFileSync('.setup-marker','1'); console.log('SETUP_LOG_SECRET');");
    await update({ symlinkFiles: paths, setupCommand: setup });
    assert.deepEqual((await update({ opener: "code" })).settings, { symlinkFiles: paths, setupCommand: setup, opener: "code" });
    const room = async (title: string) => {
      const { id } = await request<RoomRecord>(ws + "/rooms", { title }, 201);
      await configureTestRoom(daemon.url, id, team);
      return "/api/rooms/" + id;
    };
    const start = (path: string) => request(path + "/messages", { text: "Fixture change" }, 202);
    const wait = async (path: string, ready: (state: View) => boolean): Promise<View> => {
      const until = Date.now() + 45_000;
      for (;;) {
        const state = await request<View>(path + "?diff=0");
        if (ready(state)) return state;
        assert(Date.now() < until, JSON.stringify(state));
        await delay(20);
      }
    };

    const success = await room("Success");
    await start(success);
    const delivered = await wait(success, (view) => !view.hasActiveJob && !!view.taskState.finalCommitSha);
    assert.deepEqual(delivered.taskState.setup, { status: "passed", exitCode: 0 });
    assert(!JSON.stringify(delivered).includes("SETUP_LOG_SECRET"));
    const cwd = delivered.taskState.worktreePath!;
    const head = delivered.taskState.finalCommitSha!;
    const list = ws + "/worktrees";
    const worktree = async (path: string) => {
      const tree = (await request<ManagedWorktree[]>(list)).find((entry) => entry.path === path);
      assert(tree, "Task must be listed in its workspace");
      return tree;
    };
    const clean = list + "/" + (await worktree(cwd)).id;
    const remove = (status: number, confirmDirty = false) => request<{ removed: boolean; archivePath?: string }>(clean,
      { expectedHead: head, confirmDirty }, status, "DELETE");
    assert.equal(await readFile(join(cwd, ".setup-marker"), "utf8"), "1");
    assert.equal((await worktree(cwd)).dirty, true, "Unrelated ignored files still count as dirty");
    await remove(409);
    await rm(join(cwd, ".setup-marker"));
    assert.equal(await readFile(join(cwd, ".env"), "utf8"), scope);
    assert.equal(await readFile(join(repo, ".env"), "utf8"), scope);
    if (process.platform !== "win32") assert.equal((await stat(join(cwd, ".env"))).mode & 0o777, 0o400);
    await assert.rejects(access(join(cwd, "absent.env")), { code: "ENOENT" });
    assert.equal((await git(cwd, "ls-tree", "-r", "--name-only", "HEAD")).stdout, ".gitignore\nsample.txt\n");
    const secretSha = (await git(cwd, "hash-object", ".env")).stdout.trim();
    await assert.rejects(git(cwd, "cat-file", "-e", secretSha));
    assert(!JSON.stringify(await request(success + "/files?source=task")).includes("local-config.json"));
    await request(success + "/files/content?source=task&path=local-config.json", undefined, 403);
    assert.deepEqual((await request<{ paths: string[] }>(success + "/files?source=task&query=local-config")).paths, []);
    await git(cwd, "add", "-f", "local-config.json");
    const unsafeTree = (await git(cwd, "write-tree")).stdout.trim();
    await assert.rejects(snapshot(cwd), /protected workspace file is staged/u);
    await assert.rejects(diff(cwd, head, { head, worktreeTree: unsafeTree, indexTree: unsafeTree }), /protected workspace file is staged/u);
    await assert.rejects(commitAudited(cwd, { head, worktreeTree: unsafeTree, indexTree: unsafeTree }, "Unsafe"), /protected workspace file is staged/u);
    assert.equal((await worktree(cwd)).dirty, true);
    await remove(409, true);
    assert.equal((await git(cwd, "show", ":local-config.json")).stdout, scope);
    assert.equal((await git(cwd, "rev-parse", "HEAD")).stdout.trim(), head);
    await git(cwd, "rm", "--cached", "-f", "local-config.json");
    const before = await snapshot(cwd);
    await writeFile(join(cwd, "sample.txt"), "Temporary edit\n");
    await restore(cwd, before, await snapshot(cwd), delivered.taskState.taskBranch);
    assert.equal(await readFile(join(cwd, "sample.txt"), "utf8"), "Updated by fixture writer\n");
    assert.equal(await readFile(join(cwd, ".env"), "utf8"), scope);
    const newFile = "[user-file].txt";
    await writeFile(join(cwd, newFile), "Temporary user file\n");
    assert.deepEqual((await diff(cwd, head)).files, [newFile]);
    await rm(join(cwd, newFile));

    const env = join(cwd, ".env");
    const savedEnv = join(root, "untouched-copy");
    await rename(env, savedEnv);
    await writeFile(env, scope, { mode: 0o400 });
    assert.equal((await worktree(cwd)).dirty, true, "A byte-identical replacement is still a user file");
    await remove(409);
    await chmod(env, 0o600);
    await rm(env);
    await link(join(repo, ".env"), env);
    assert.equal((await worktree(cwd)).dirty, true);
    await remove(409);
    assert.equal((await stat(join(repo, ".env"))).nlink, 2);
    await rm(env);
    if (process.platform !== "win32") {
      await symlink(join(repo, ".env"), env);
      assert.equal((await worktree(cwd)).dirty, true);
      await remove(409);
      await rm(env);
    }
    await rename(savedEnv, env);
    await chmod(env, 0o600);
    await writeFile(env, "operator content");
    await chmod(env, 0o400);
    assert.equal((await worktree(cwd)).dirty, true);
    await remove(409);
    assert.equal(await readFile(env, "utf8"), "operator content");
    await chmod(env, 0o600);
    await writeFile(env, scope);
    await chmod(env, 0o400);

    await writeFile(join(cwd, "absent.env"), "File created after setup skipped the copy");
    assert.equal((await worktree(cwd)).dirty, true);
    await remove(409);
    assert.equal(await readFile(join(cwd, "absent.env"), "utf8"), "File created after setup skipped the copy");
    await rm(join(cwd, "absent.env"));
    assert.equal((await worktree(cwd)).dirty, false, "Only the unchanged environment copies remain");
    assert.equal((await remove(200)).archivePath, undefined);
    await assert.rejects(access(cwd), { code: "ENOENT" });
    assert.equal((await request<View>(success)).taskState.finalCommitSha, head);
    assert.equal((await git(repo, "rev-parse", delivered.taskState.taskBranch!)).stdout.trim(), head);
    assert.equal(await readFile(join(repo, ".env"), "utf8"), scope);

    const failure = await room("Failure and resume");
    await update({ setupCommand: spec("console.log('SETUP_LOG_SECRET'); process.exit(7);") });
    await start(failure);
    const failed = await wait(failure, (state) => !state.hasActiveJob && state.status === "paused");
    assert.equal(failed.taskState.setup?.exitCode, 7);
    assert(!failed.events.some(({ kind, actorId }) => kind === "agent_message" && actorId === writer.id));
    assert(!JSON.stringify(failed).includes("SETUP_LOG_SECRET"));
    await request(failure + "/resume", {}, 202);
    const resumed = await wait(failure, (state) => !state.hasActiveJob && !!state.taskState.finalCommitSha);
    assert.deepEqual(resumed.taskState.setup, failed.taskState.setup, "Continuing must not rerun setup");
    const resumedPath = resumed.taskState.worktreePath!;
    assert.equal((await worktree(resumedPath)).dirty, false);
    await request(failure, undefined, 200, "DELETE");
    await assert.rejects(access(resumedPath), { code: "ENOENT" });
    assert.equal((await git(repo, "rev-parse", resumed.taskState.taskBranch!)).stdout.trim(), resumed.taskState.finalCommitSha);

    await update({ setupCommand: null });
    const archiving = await room("Archive protected copies with user changes");
    await start(archiving);
    const readyArchive = await wait(archiving, (state) => !state.hasActiveJob && !!state.taskState.finalCommitSha);
    const archiveSource = readyArchive.taskState.worktreePath!;
    const metadata = (await git(archiveSource, "rev-parse", "--absolute-git-dir")).stdout.trimEnd();
    const identityPath = join(metadata, "myharness-local-copies.jsonl");
    const savedIdentities = join(root, "saved-copy-identities");
    await rename(identityPath, savedIdentities);
    assert.equal((await worktree(archiveSource)).dirty, true, "Legacy path reservations cannot prove a copy is app-owned");
    await rename(savedIdentities, identityPath);
    await writeFile(join(archiveSource, "absent.env"), "Unrecorded user file");
    await request(archiving, undefined, 409, "DELETE");
    const { archivePath } = await request<{ archivePath: string }>(list + "/" + (await worktree(archiveSource)).id,
      { expectedHead: readyArchive.taskState.finalCommitSha, confirmDirty: true }, 200, "DELETE");
    await assert.rejects(access(archiveSource), { code: "ENOENT" });
    assert.equal(await readFile(join(archivePath, ".env"), "utf8"), scope);
    assert.equal(await readFile(join(archivePath, "absent.env"), "utf8"), "Unrecorded user file");
    if (process.platform !== "win32") assert.equal((await stat(join(archivePath, ".env"))).mode & 0o777, 0o400);

    const stopped = await room("Stop setup process");
    await update({ setupCommand: spec("require('node:fs').writeFileSync('.setup-marker',String(process.pid));setInterval(()=>{},1000);") });
    await start(stopped);
    const busy = await wait(stopped, (state) => state.taskState.setup?.status === "running" && !!state.taskState.ownedProcessIds?.length);
    const wrapper = busy.taskState.ownedProcessIds![0]!;
    const marker = join(busy.taskState.worktreePath!, ".setup-marker");
    for (let attempt = 0; await access(marker).then(() => false, () => true); attempt++) {
      assert(attempt < 100);
      await delay(20);
    }
    const pid = Number(await readFile(marker, "utf8"));
    const paused = await request<RoomRecord>(stopped + "/stop", {});
    assert.equal(paused.taskState.setup?.status, "interrupted");
    assert(!processTreeIsAlive(wrapper));
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });

    const timeout = await room("Timeout");
    await update({ setupCommand: spec("setInterval(()=>{},1000);", 100) });
    await start(timeout);
    assert.match((await wait(timeout, (state) => !state.hasActiveJob && state.status === "paused")).taskState.setup?.detail ?? "", /timed out/u);

    const unsafe = await room("Tracked file refused");
    await update({ symlinkFiles: ["sample.txt"], setupCommand: null });
    await start(unsafe);
    const refused = await wait(unsafe, (state) => !state.hasActiveJob && state.status === "needs_check");
    assert.equal(refused.taskState.setup?.status, "failed");
    assert.equal(await readFile(join(refused.taskState.worktreePath!, "sample.txt"), "utf8"), "Original\n");
    assert(!refused.events.some(({ kind, actorId }) => kind === "agent_message" && actorId === writer.id));

    const outside = join(root, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "config.txt"), scope);
    await symlink(outside, join(repo, "linked-directory"), process.platform === "win32" ? "junction" : "dir");
    const linked = await room("Symlink refused");
    await update({ symlinkFiles: ["linked-directory/config.txt"] });
    await start(linked);
    const hidden = await wait(linked, (state) => !state.hasActiveJob && state.status === "needs_check");
    assert.equal(hidden.taskState.setup?.status, "failed");
    await assert.rejects(access(join(hidden.taskState.worktreePath!, "linked-directory")), { code: "ENOENT" });
    assert(!hidden.events.some(({ kind, actorId }) => kind === "agent_message" && actorId === writer.id));
  } finally { await daemon.close(); }
}

if (process.argv.includes(flag)) await fixture();
else {
  const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-p2-env-")));
  try {
    await verify(root);
    console.log("P2 workspace setup: protected copies, audited delivery, safe worktree cleanup and archive, setup failure/timeout/Stop passed.");
  } finally { await rm(root, { recursive: true, force: true }); }
}
