import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk/unstable";
import { startDaemon } from "../../packages/server/src/index.js";
import type { RoomRecord, WorkspaceRecord } from "../../packages/server/src/storage/store.js";

const flag = "--cross-project-acp";
const run = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await run("git", args, { cwd, windowsHide: true })).stdout.trimEnd();

async function fixture(): Promise<void> {
  const control = process.argv[process.argv.indexOf(flag) + 1]!;
  const target = (await readFile(join(control, "target.txt"), "utf8")).trim();
  const sessionId = randomUUID();
  const connection = agent()
    .onRequest(methods.agent.initialize, ({ params }) => ({ protocolVersion: params.protocolVersion, agentCapabilities: { mcpCapabilities: { http: true } } }))
    .onRequest(methods.agent.session.new, async ({ params }) => {
      await writeFile(join(control, "cwd.txt"), params.cwd);
      assert(params.mcpServers[0] && "url" in params.mcpServers[0]);
      return { sessionId, modes: { currentModeId: "edit", availableModes: [{ id: "edit", name: "Edit" }, { id: "readonly", name: "Read only" }] } };
    })
    .onRequest(methods.agent.session.setMode, () => ({}))
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      const prompt = params.prompt.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n");
      let allowed = false;
      try {
        const permission = await client.request(methods.client.session.requestPermission, {
          sessionId, toolCall: { toolCallId: randomUUID(), name: "write_file", kind: "edit", title: "Write member file", rawInput: { path: target } },
          options: [{ optionId: "yes", kind: "allow_once", name: "Allow" }, { optionId: "no", kind: "reject_once", name: "Deny" }],
        });
        allowed = permission.outcome.outcome === "selected" && permission.outcome.optionId === "yes";
      } catch {
        allowed = false;
      }
      if (prompt.includes("EDIT_TARGET_NOW")) {
        assert.equal(allowed, true, "authorized edit turn can write the member project");
        await writeFile(target, "member edited by deterministic ACP\n");
        await client.notify(methods.client.session.update, { sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "EDIT_DONE" } } });
      } else {
        assert.equal(allowed, false, "read-only turn cannot write the member project");
      }
      return { stopReason: "end_turn" };
    })
    .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));
  await connection.closed;
}

async function repository(root: string, name: string, content: string): Promise<string> {
  const path = join(root, name);
  await mkdir(join(path, "src"), { recursive: true });
  await git(path, "init", "--initial-branch=main", "--template=");
  await git(path, "config", "user.name", "myHarness fixture");
  await git(path, "config", "user.email", "fixture@example.invalid");
  await writeFile(join(path, "src", "member.txt"), content);
  await git(path, "add", "--all");
  await git(path, "-c", "commit.gpgsign=false", "-c", `core.hooksPath=${root}`, "commit", "-m", "Baseline");
  return realpath(path);
}

async function main(): Promise<void> {
  if (process.argv.includes(flag)) return fixture();
  const root = await mkdtemp(join(tmpdir(), "myharness-cross-acp-"));
  const data = join(root, "data");
  const control = join(root, "control");
  await mkdir(control);
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    const primary = await repository(root, "primary", "primary original\n");
    const member = await repository(root, "member", "member original\n");
    await writeFile(join(control, "target.txt"), join(member, "src", "member.txt"));
    daemon = await startDaemon(data, 0);
    const base = daemon.url + "/api";
    async function request<T>(path: string, method = "GET", status = 200, body?: unknown): Promise<T> {
      const response = await fetch(base + path, { method, signal: AbortSignal.timeout(30_000),
        ...(body !== undefined && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
      const text = await response.text();
      assert.equal(response.status, status, `${method} ${path}: ${text}`);
      return JSON.parse(text) as T;
    }
    const workspace = await request<WorkspaceRecord>("/workspaces", "POST", 201, {
      name: "ACP 跨项目", projectRoots: [primary, member], primaryProjectRoot: primary,
    });
    const room = await request<RoomRecord>(`/workspaces/${workspace.id}/rooms`, "POST", 201, { title: "跨项目直聊", projectRoot: primary });
    const role = await request<{ id: string }>("/roles", "POST", 201, {
      handle: "astra", displayName: "Astra", rolePrompt: "Deterministic cross-project adapter", defaultAccess: "code",
      acpCommand: process.execPath, acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), flag, control],
    });
    await request(`/rooms/${room.id}`, "PATCH", 200, { team: { astraRoleId: role.id, subagentRoleIds: [], maxConcurrency: 1 } });
    const waitFor = async (label: string, predicate: (event: { kind: string; contentText?: string }) => boolean, roomId = room.id) => {
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        const view = await request<{ status: string; events: Array<{ kind: string; contentText?: string }>; taskState: { finalCommitSha?: string; worktreePath?: string } }>(`/rooms/${roomId}?diff=0`);
        if (view.events.some(predicate)) return view;
        await new Promise((resolve) => setTimeout(resolve, 80));
      }
      const view = await request<{ status: string; events: Array<{ kind: string; contentText?: string; payload?: unknown }> }>(`/rooms/${roomId}?diff=0`);
      throw new Error("Timed out waiting for " + label + "\n" + JSON.stringify({ status: view.status, events: view.events.slice(-8) }, null, 2));
    };

    await request(`/rooms/${room.id}/messages`, "POST", 202, { text: "@astra 修改成员项目文件 EDIT_TARGET_NOW" });
    const written = await waitFor("EDIT_DONE", (event) => event.kind === "agent_message" && event.contentText === "EDIT_DONE");
    assert.equal(await readFile(join(member, "src", "member.txt"), "utf8"), "member edited by deterministic ACP\n");
    assert.equal(await readFile(join(primary, "src", "member.txt"), "utf8"), "primary original\n");
    assert.equal(await readFile(join(control, "cwd.txt"), "utf8"), primary, "direct chat still starts in the room primary project");
    assert.equal(written.taskState.finalCommitSha, undefined, "member edit is not reported as a committed task");
    assert.equal(written.taskState.worktreePath, undefined);
    const memberDiff = await request<{ patch: string }>(`/rooms/${room.id}/diffs?source=working_tree&project=${encodeURIComponent(member)}`);
    assert.match(memberDiff.patch, /member edited by deterministic ACP/u);
    const primaryDiff = await request<{ patch: string }>(`/rooms/${room.id}/diffs?source=working_tree&project=${encodeURIComponent(primary)}`);
    assert.doesNotMatch(primaryDiff.patch, /member edited by deterministic ACP/u);
    await request(`/rooms/${room.id}/diffs?source=task`, "GET", 404);

    await request(`/rooms/${room.id}/messages`, "POST", 202, { text: "@astra 只读检查 READONLY_TARGET_NOW" });
    const denied = await waitFor("read-only tool denial", (event) => event.kind === "tool_denied");
    assert.equal(await readFile(join(member, "src", "member.txt"), "utf8"), "member edited by deterministic ACP\n", "read-only turn leaves member file untouched");
    assert.equal(denied.events.some(({ kind }) => kind === "tool_denied"), true, "denied member write is recorded");
    await mkdir(join(root, "ordinary"));
    const folder = await realpath(join(root, "ordinary"));
    const target = join(folder, "direct.txt");
    await writeFile(target, "before\n");
    await writeFile(join(control, "target.txt"), target);
    const local = await request<WorkspaceRecord>("/workspaces", "POST", 201, { name: "本地目录", projectRoots: [folder] });
    const plain = await request<RoomRecord>("/workspaces/" + local.id + "/rooms", "POST", 201, { title: "普通文件夹直聊" });
    const route = "/rooms/" + plain.id;
    await request(route, "PATCH", 200, { team: { astraRoleId: role.id, subagentRoleIds: [], maxConcurrency: 1 } });
    await request(route + "/messages", "POST", 202, { text: "@astra 修改这个文件 EDIT_TARGET_NOW" });
    const reply = await waitFor("folder edit", e => e.kind === "agent_message" && e.contentText === "EDIT_DONE", plain.id);
    assert.equal(reply.taskState.worktreePath, undefined);
    assert.equal(await readFile(join(control, "cwd.txt"), "utf8"), folder);
    assert.equal(await readFile(target, "utf8"), "member edited by deterministic ACP\n");
    await request(route + "/messages", "POST", 202, { text: "@astra 只读检查 READONLY_TARGET_NOW" });
    await waitFor("folder read-only denial", e => e.kind === "tool_denied", plain.id);
    await assert.rejects(readFile(join(folder, ".git")), { code: "ENOENT" });
    console.log("Cross-project and plain-folder ACP: cwd, authorized edit, read-only denial and Git isolation passed.");
  } finally {
    if (daemon) await daemon.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
}

await main();
