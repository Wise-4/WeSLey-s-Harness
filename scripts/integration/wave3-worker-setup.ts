import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk/unstable";
import { startDaemon } from "../../packages/server/src/index.js";
import { processTreeIsAlive } from "../../packages/server/src/process/process-supervisor.js";
import type { RoomRuntime } from "../../packages/server/src/runtime/room-runtime.js";
import { workspaceSetupCommand } from "../../packages/server/src/runtime/workspace-setup.js";
import type { OrganizationState } from "../../packages/shared/src/index.js";

const run = promisify(execFile);
const script = fileURLToPath(import.meta.url);
const secret = "WAVE3_PRIVATE_ENV_VALUE";
const setupLog = "WAVE3_PRIVATE_SETUP_OUTPUT";
const envFiles = [".env", "local/config.txt"];
const files = ["one.txt", "two.txt"];
const dependency = "fixture-dependency";
const tarball = `${dependency}-1.0.0.tgz`;
const fixtureFiles = [".gitignore", "check.cjs", "package.json", tarball];
type Scene = "parallel" | "failure" | "interruption";
type Control = { scene: Scene; worker: string; holdSetup?: boolean; failSetup?: boolean; holdEdit?: boolean };
type View = Awaited<ReturnType<RoomRuntime["readRoom"]>>;
const workers = (org: OrganizationState | undefined) => org?.nodes.filter(node => node.workerStage) ?? [];
const read = (path: string) => readFile(path, "utf8");
const controlAt = async (root: string) => JSON.parse(await read(join(root, "control.json"))) as Control;
const lineLog = async (root: string, name: string) =>
  (await read(join(root, name)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  })).trim().split("\n").filter(Boolean);
const git = async (cwd: string, ...args: string[]) => (await run("git", args, { cwd, windowsHide: true })).stdout.trim();

async function pnpm(cwd: string, args: string[]) {
  const executable = await workspaceSetupCommand({ command: "pnpm", args });
  await run(executable.command, executable.args, { cwd, windowsHide: true });
}

async function until<T>(label: string, poll: () => T | false | Promise<T | false>): Promise<T> {
  const deadline = Date.now() + 40_000;
  for (;;) {
    const value = await poll();
    if (value) return value;
    assert(Date.now() < deadline, "Timed out waiting for " + label);
    await delay(25);
  }
}

async function setup(root: string) {
  const cwd = process.cwd();
  const control = await controlAt(root);
  const child = (await lineLog(cwd, "worker-base.txt")).length > 0;
  for (const path of envFiles) assert.equal(await read(join(cwd, path)), secret);
  assert.equal(process.env.pnpm_config_package_import_method, "copy");
  assert.equal(process.env.pnpm_config_enable_global_virtual_store, "false");
  await pnpm(cwd, ["install", "--offline", "--ignore-scripts", "--no-lockfile", "--store-dir", join(root, "pnpm-store")]);
  console.log(setupLog, secret);
  await appendFile(join(root, `${control.scene}-setup`), JSON.stringify({ cwd, child, pid: process.pid }) + "\n");
  if (!child) return;
  if (control.failSetup) process.exitCode = 7;
  if (control.holdSetup) await until("operator release of setup", async () => !(await controlAt(root)).holdSetup);
}

async function peer(root: string) {
  const sessionId = randomUUID();
  let cwd = "";
  let endpoint = "";
  await agent()
    .onRequest(methods.agent.initialize, ({ params }) => ({
      protocolVersion: params.protocolVersion, agentCapabilities: { mcpCapabilities: { http: true } },
    }))
    .onRequest(methods.agent.session.new, ({ params }) => {
      cwd = params.cwd;
      const server = params.mcpServers[0]!;
      assert("url" in server);
      endpoint = server.url;
      return { sessionId, modes: { currentModeId: "edit", availableModes: [{ id: "edit", name: "Edit" }, { id: "readonly", name: "Read only" }] } };
    })
    .onRequest(methods.agent.session.setMode, () => ({}))
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      const { scene, worker } = await controlAt(root);
      const rpc = async (method: string, params: unknown) => {
        const response = await fetch(endpoint, { method: "POST", signal: AbortSignal.timeout(8_000),
          headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
        const { result } = await response.json() as { result?: { isError?: boolean; tools?: { name: string }[] } };
        assert.equal(response.status, 200);
        assert(result && !result.isError);
        return result;
      };
      const call = (name: string, args: object) => rpc("tools/call", { name, arguments: args });
      const tools = (await rpc("tools/list", {})).tools!.map(tool => tool.name);
      const test = (arg: string) => ({ command: process.execPath, args: ["check.cjs", arg] });
      if (tools.includes("assign_astra")) {
        await call("assign_astra", { background: "Workspace setup", goal: scene, constraints: [], preferences: "" });
      } else if (tools.includes("review")) {
        for (const path of envFiles) await assert.rejects(read(join(cwd, path)), { code: "ENOENT" });
        await call("review", { verdict: "approve", summary: "Workspace setup verified" });
      } else if (tools.includes("assign_workers")) {
        if (!(await lineLog(cwd, "worker-base.txt")).length) {
          await writeFile(join(cwd, "worker-base.txt"), "Frozen worker baseline\n");
          if (scene === "parallel") await until("operator updating the source", async () => (await lineLog(root, "source-updated")).length > 0);
          const targets = scene === "parallel" ? files : files.slice(0, 1);
          await call("assign_workers", { tasks: targets.map(file => ({ roleId: worker, task: `Write ${file}`, test: test(file) })) });
        } else {
          await call("report", { summary: "All workers ready", test: test(scene === "parallel" ? "pair" : "single") });
        }
      } else {
        const prompt = params.prompt.flatMap(part => part.type === "text" ? [part.text] : []).join("");
        const file = /Write ((?:one|two)\.txt)\s*$/u.exec(prompt)?.[1];
        assert(file);
        const config = await controlAt(root);
        assert(!config.holdSetup && !config.failSetup);
        for (const path of envFiles) assert.equal(await read(join(cwd, path)), secret);
        await appendFile(join(root, `${scene}-edits`), cwd + "\n");
        if (config.holdEdit) {
          await writeFile(join(cwd, file), "partial worker output");
          await git(cwd, "add", "--", file);
          await until("operator release of edit", async () => !(await controlAt(root)).holdEdit);
        }
        if (scene === "interruption") {
          assert.equal(await read(join(cwd, file)), "partial worker output");
          assert.equal(await git(cwd, "show", `:${file}`), "partial worker output");
        }
        await writeFile(join(cwd, file), `${file} verified`);
        await appendFile(join(cwd, "node_modules", dependency, "index.js"), `// edited by ${file}\n`);
      }
      await client.notify(methods.client.session.update, { sessionId, update: { sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Fixture completed" },
      } });
      return { stopReason: "end_turn" };
    }).connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)).closed;
}

async function verify(root: string) {
  const repo = join(root, "repo");
  const data = join(root, "state");
  await mkdir(repo);
  await git(repo, "init", "--initial-branch=main", "--template=");
  await git(repo, "config", "user.name", "Fixture");
  await git(repo, "config", "user.email", "fixture@example.invalid");
  const packageSource = join(root, dependency);
  await mkdir(packageSource);
  await writeFile(join(packageSource, "package.json"), JSON.stringify({ name: dependency, version: "1.0.0", main: "index.js" }));
  await writeFile(join(packageSource, "index.js"), "module.exports = 'installed by workspace setup';\n");
  await pnpm(packageSource, ["pack", "--pack-destination", repo]);
  await writeFile(join(repo, "package.json"), JSON.stringify({ name: "worker-fixture", private: true, dependencies: { [dependency]: `file:./${tarball}` } }));
  await writeFile(join(repo, ".gitignore"), "node_modules/\n");
  await writeFile(join(repo, "check.cjs"), `
    const assert = require("node:assert/strict");
    const { readFileSync } = require("node:fs");
    const { relative, sep } = require("node:path");
    const arg = process.argv[2];
    assert.equal(require("${dependency}"), "installed by workspace setup");
    assert.equal(relative(process.cwd(), require.resolve("${dependency}")).split(sep)[0], "node_modules");
    for (const file of arg === "pair" ? ["one.txt", "two.txt"] : [arg === "single" ? "one.txt" : arg]) {
      assert.equal(readFileSync(file, "utf8"), file + " verified");
    }
  `);
  await git(repo, "add", "--all");
  await git(repo, "-c", "commit.gpgsign=false", "commit", "-m", "Fixture");
  await mkdir(join(repo, "local"));
  for (const path of envFiles) await writeFile(join(repo, path), secret);
  let daemon = await startDaemon(data, 0);
  try {
    async function api<T>(path: string, status = 200, method = "GET", body?: object): Promise<T> {
      const response = await fetch(daemon.url + "/api" + path, {
        method, signal: AbortSignal.timeout(8_000),
        ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
      });
      const text = await response.text();
      assert(!text.includes(secret) && !text.includes(setupLog), "Protected setup material reached the API");
      assert.equal(response.status, status, `${method} ${path}: ${text}`);
      return JSON.parse(text) as T;
    }
    const workspace = await api<{ id: string }>("/workspaces", 201, "POST", { name: "Fixture", repoRoot: repo });
    const ws = `/workspaces/${workspace.id}`;
    const createRole = async (handle: string) => (await api<{ id: string }>("/roles", 201, "POST", {
      handle, displayName: handle, rolePrompt: "Setup integration fixture", acpCommand: process.execPath,
      acpArgs: ["--import", import.meta.resolve("tsx"), script, "--peer", root],
    })).id;
    const neonRoleId = await createRole("neon-setup");
    const astraRoleId = await createRole("astra-setup");
    const worker = await createRole("worker-setup");
    await api(ws, 200, "PATCH", { symlinkFiles: envFiles,
      setupCommand: { command: process.execPath, args: ["--import", import.meta.resolve("tsx"), script, "--setup", root], timeoutMs: 45_000 } });
    const controls = async (input: Omit<Control, "worker">) => {
      const pending = join(root, "control-next.json");
      await writeFile(pending, JSON.stringify({ ...input, worker }));
      await rename(pending, join(root, "control.json"));
    };
    const start = async (input: Omit<Control, "worker">) => {
      await controls(input);
      const room = (await api<{ id: string }>(ws + "/rooms", 201, "POST", { title: input.scene })).id;
      const path = "/rooms/" + room;
      await api(path, 200, "PATCH", { team: { neonRoleId, astraRoleId, subagentRoleIds: [worker], maxConcurrency: 2 } });
      await api(path + "/messages", 202, "POST", { text: input.scene });
      return path;
    };
    async function wait(path: string, label: string, ready: (view: View) => boolean) {
      let current: View | undefined;
      try {
        return await until(label, async () => {
          current = await api<View>(path);
          const matched = ready(current);
          assert(current.hasActiveJob || matched, "Room settled before reaching the expected state");
          return matched && current;
        });
      } catch (error) {
        throw new Error(`${label}: ${JSON.stringify({ taskState: current?.taskState, events: current?.events.slice(-5) })}`, { cause: error });
      }
    }
    const settled = (path: string) => wait(path, "settled room", view => !view.hasActiveJob);
    const resume = (path: string) => api(path + "/resume", 202, "POST");
    const stop = (path: string) => api<View>(path + "/stop", 200, "POST");
    const nodes = (view: View) => workers(view.taskState.organization);
    const setupRuns = async (scene: Scene) => (await lineLog(root, `${scene}-setup`))
      .map(line => JSON.parse(line) as { cwd: string; child: boolean; pid: number }).filter(item => item.child);
    async function delivered(path: string, count: number) {
      const view = await settled(path);
      assert.equal(view.taskState.organization?.phase, "done", JSON.stringify(view.events.slice(-4)));
      assert.equal(view.taskState.lastTestExitCode, 0);
      assert(view.taskState.finalCommitSha);
      assert.equal(nodes(view).length, count);
      for (const child of nodes(view)) {
        assert.equal(child.workerStage, "merged");
        assert.deepEqual(child.workerSetup, { status: "passed", exitCode: 0 });
        const history = await api<{ entries: { kind: string; exitCode?: number }[] }>(
          `${path}/agent-history?scope=task&roleId=${worker}&nodeId=${child.id}`);
        assert.deepEqual(history.entries.filter(e => e.kind === "test_result").map(e => e.exitCode), [0]);
        const childDiff = await api<{ files: string[] }>(`${path}/nodes/${child.id}/diff`);
        assert.equal(childDiff.files.length, 1);
        assert(files.includes(childDiff.files[0]!));
        assert.deepEqual((await git(repo, "ls-tree", "-r", "--name-only", child.commit!)).split("\n"),
          [...fixtureFiles, childDiff.files[0], "worker-base.txt"].sort());
      }
      return view;
    }

    const parallel = await start({ scene: "parallel", holdSetup: true });
    await until("parent environment ready", async () => (await lineLog(root, "parallel-setup")).length > 0);
    await writeFile(join(repo, envFiles[0]!), "next wave");
    await writeFile(join(root, "source-updated"), "ready");
    const both = await wait(parallel, "two concurrent supervised setups", view =>
      nodes(view).filter(node => node.workerSetup?.status === "running" && node.worktree).length === 2 &&
      (view.taskState.ownedProcessIds?.filter(processTreeIsAlive).length ?? 0) >= 2);
    const runs = await until("two setup programs started", async () => {
      const entries = await setupRuns("parallel");
      return entries.length === 2 && entries;
    });
    assert.deepEqual(await lineLog(root, "parallel-edits"), []);
    for (const { pid } of runs) process.kill(pid, 0);
    for (const node of nodes(both)) {
      const diff = await api<{ files: string[] }>(`${parallel}/nodes/${node.id}/diff`);
      assert.deepEqual(diff.files, []);
    }
    await controls({ scene: "parallel" });
    const completed = await delivered(parallel, 2);
    assert.equal((await setupRuns("parallel")).length, 2);
    for (const { pid } of runs) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    const allPaths = [completed.taskState.worktreePath!, ...runs.map(item => item.cwd)];
    assert.equal(new Set(allPaths).size, 3);
    const dependencies = allPaths.map(cwd => join(cwd, "node_modules", dependency, "index.js"));
    assert.equal(new Set(await Promise.all(dependencies.map(path => realpath(path)))).size, 3);
    assert((await Promise.all(dependencies.map(path => stat(path)))).every(info => info.nlink === 1));
    const contents = await Promise.all(dependencies.map(read));
    assert(!contents[0]!.includes("// edited by"));
    for (const child of nodes(completed)) {
      const file = files.find(file => child.goal === `Write ${file}`);
      const installed = await read(join(child.worktree!, "node_modules", dependency, "index.js"));
      assert.equal(installed.trimEnd().split("\n").at(-1), `// edited by ${file}`);
      assert.equal(installed.match(/\/\/ edited by/gu)?.length, 1);
    }
    for (const path of envFiles) {
      const copies = await Promise.all([repo, ...allPaths].map(cwd => stat(join(cwd, path))));
      assert.equal(new Set(copies.map(info => `${info.dev}:${info.ino}`)).size, 4);
      assert(copies.slice(1).every(info => (info.mode & 0o222) === 0));
      assert.equal(await read(join(repo, path)), path === envFiles[0] ? "next wave" : secret);
      assert.equal(await read(join(allPaths[0]!, path)), secret);
    }

    await writeFile(join(repo, envFiles[0]!), secret);
    const failure = await start({ scene: "failure", failSetup: true });
    const failed = await settled(failure);
    assert.equal(failed.status, "paused");
    const failedNode = nodes(failed)[0]!;
    assert.equal(failedNode.workerStage, "failed");
    assert.deepEqual(failedNode.workerSetup, { status: "failed", exitCode: 7, detail: "Workspace initialization command failed" });
    assert.deepEqual(await lineLog(root, "failure-edits"), []);
    await controls({ scene: "failure" });
    await resume(failure);
    assert.equal(nodes(await delivered(failure, 1))[0]!.worktree, failedNode.worktree);
    assert.deepEqual((await setupRuns("failure")).map(item => item.cwd), [failedNode.worktree, failedNode.worktree]);

    const interrupted = await start({ scene: "interruption", holdSetup: true, holdEdit: true });
    const [first] = await until("interruptible setup started", async () => {
      const entries = await setupRuns("interruption");
      return entries.length === 1 && entries;
    });
    const busy = await wait(interrupted, "owned setup PID", view => !!view.taskState.ownedProcessIds?.length);
    const stopped = await stop(interrupted);
    assert.equal(nodes(stopped)[0]!.workerSetup?.status, "interrupted");
    assert.equal(nodes(stopped)[0]!.worktree, first!.cwd);
    assert(busy.taskState.ownedProcessIds!.every(pid => !processTreeIsAlive(pid)));
    assert.throws(() => process.kill(first!.pid, 0), { code: "ESRCH" });
    const protectedCopy = (await stat(join(first!.cwd, envFiles[0]!))).ino;
    await daemon.close();
    daemon = await startDaemon(data, 0);
    await writeFile(join(first!.cwd, "operator.txt"), "manual staging");
    await git(first!.cwd, "add", "--", "operator.txt");
    await controls({ scene: "interruption", holdEdit: true });
    await resume(interrupted);
    const blocked = await settled(interrupted);
    assert.equal(blocked.status, "paused");
    assert.match(nodes(blocked)[0]!.workerSetup!.detail!, /changed before setup finished/u);
    assert.equal(await git(first!.cwd, "show", ":operator.txt"), "manual staging");
    assert.equal((await setupRuns("interruption")).length, 1);
    await git(first!.cwd, "restore", "--staged", "--", "operator.txt");
    await rm(join(first!.cwd, "operator.txt"));
    await resume(interrupted);
    await until("worker staged its partial edit", async () => (await git(first!.cwd, "diff", "--cached", "--name-only")) === "one.txt");
    const editStopped = await stop(interrupted);
    assert.equal(nodes(editStopped)[0]!.workerSetup?.status, "passed");
    assert.equal(await git(first!.cwd, "show", ":one.txt"), "partial worker output");
    await controls({ scene: "interruption" });
    await resume(interrupted);
    assert.equal(nodes(await delivered(interrupted, 1))[0]!.worktree, first!.cwd);
    assert.equal((await setupRuns("interruption")).length, 2, "Setup must run again after its interruption only");
    assert.equal((await stat(join(first!.cwd, envFiles[0]!))).ino, protectedCopy);
    const secretObject = await git(repo, "hash-object", "--", envFiles[0]!);
    await assert.rejects(git(repo, "cat-file", "-e", secretObject));
  } finally {
    await daemon.close();
  }
}

if (process.argv[2] === "--peer") await peer(process.argv[3]!);
else if (process.argv[2] === "--setup") await setup(process.argv[3]!);
else {
  const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-wave3-worker-setup-")));
  try {
    await verify(root);
    console.log("Wave 3 worker setup: parallel isolation, real verification, protected copies, failure and Stop recovery passed.");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
