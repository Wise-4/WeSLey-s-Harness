import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { startDaemon } from "../../packages/server/src/index.js";
import { RoomRuntime } from "../../packages/server/src/runtime/room-runtime.js";
import { Store, type RoomRecord, type WorkspaceRecord } from "../../packages/server/src/storage/store.js";
import { createTaskWorktree } from "../../packages/server/src/git/git-guard.js";
import { McpBridge } from "../../packages/server/src/transport/mcp-bridge.js";

const run = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await run("git", args, { cwd, windowsHide: true })).stdout.trimEnd();
const hashFile = async (path: string) => createHash("sha256").update(await readFile(path)).digest("hex");

async function repository(root: string, name: string, content: string): Promise<string> {
  const path = join(root, name);
  await mkdir(join(path, "src"), { recursive: true });
  await git(path, "init", "--initial-branch=main", "--template=");
  await git(path, "config", "user.name", "myHarness fixture");
  await git(path, "config", "user.email", "fixture@example.invalid");
  await git(path, "config", "core.autocrlf", "false");
  await writeFile(join(path, "src", "report.ts"), content);
  await git(path, "add", "--all");
  await git(path, "-c", "commit.gpgsign=false", "-c", `core.hooksPath=${root}`, "commit", "-m", "Baseline");
  return path;
}

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "myharness-multi-project-"));
  const data = join(root, "data");
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    const first = await realpath(await repository(root, "parent-a/console", "export const report = 'a';\n"));
    const second = await realpath(await repository(root, "parent-b/console", "export const report = 'b';\n"));
    const third = await realpath(await repository(root, "other/report", "export const report = 'c';\n"));
    daemon = await startDaemon(data, 0);
    const base = daemon.url + "/api";
    async function request<T>(path: string, method = "GET", status = 200, body?: unknown): Promise<T> {
      const response = await fetch(base + path, {
        method, signal: AbortSignal.timeout(15_000),
        ...(body !== undefined && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
      });
      const text = await response.text();
      assert.equal(response.status, status, `${method} ${path}: ${text}`);
      return JSON.parse(text) as T;
    }

    const created = await request<WorkspaceRecord>("/workspaces", "POST", 201, {
      name: "Console 组合", projectRoots: [first, second, first], primaryProjectRoot: first,
    });
    assert.equal(created.projects?.length, 2, "canonical project roots are deduplicated");
    assert.equal(created.repoRoot, first);
    assert.equal(created.projects?.[0]?.repoRoot, first, "explicit primary is first");
    assert.equal(created.projects?.every(project => project.name === "console"), true);

    const room = await request<RoomRecord>(`/workspaces/${created.id}/rooms`, "POST", 201, {
      title: "跨项目检查", projectRoot: second,
    });
    assert.equal(room.projectRoot, second);
    const detail = await request<{ projectRoot?: string; projects?: Array<{ repoRoot: string }> }>(`/rooms/${room.id}?diff=0`);
    assert.equal(detail.projectRoot, second);
    assert.equal(detail.projects?.length, 2);

    await writeFile(join(first, "src", "report.ts"), "export const report = 'a dirty';\n");
    const workerPath = join(data, "worktrees", room.id + "-1");
    const worker = await createTaskWorktree(second, workerPath, "feat/myharness-" + room.id + "-1");
    const trees = await request<Array<{ id: string; path: string; head: string }>>(`/workspaces/${created.id}/worktrees`);
    const memberTree = trees.find(({ id }) => id === room.id + "-1");
    assert.equal(memberTree?.path, worker.worktreePath, "managed worktrees include the room's member project");
    assert.equal(await readFile(join(first, "src", "report.ts"), "utf8"), "export const report = 'a dirty';\n", "listing member worktrees preserves primary dirty changes");
    await request(`/workspaces/${created.id}/worktrees/${memberTree!.id}`, "DELETE", 200, { expectedHead: memberTree!.head, confirmDirty: true });
    assert.equal((await request<Array<{ id: string }>>(`/workspaces/${created.id}/worktrees`)).some(({ id }) => id === memberTree!.id), false);

    const search = await request<{ hits?: Array<{ project: string; projectName: string; path: string }>; paths: string[] }>(
      `/rooms/${room.id}/files?source=repo&query=report.ts`);
    assert.equal(search.hits?.length, 2);
    assert.equal(new Set(search.hits!.map(({ project }) => project)).size, 2, "same basename keeps distinct project identities");
    assert.equal(search.hits!.every(({ path }) => path === "src/report.ts"), true);
    assert.equal(search.hits!.every(({ projectName }) => projectName === "console"), true);
    const scoped = await request<{ paths: string[]; hits?: unknown[] }>(
      `/rooms/${room.id}/files?source=repo&query=report.ts&project=${encodeURIComponent(second)}`);
    assert.deepEqual(scoped.paths, ["src/report.ts"], "explicit project filter returns only that project");

    const hit = search.hits!.find(({ project }) => project === second)!;
    const content = await request<{ text: string; project?: string; projectName?: string }>(
      `/rooms/${room.id}/files/content?source=repo&project=${encodeURIComponent(hit.project)}&path=src/report.ts`);
    assert.match(content.text, /'b'/u);
    assert.equal(content.project, second);
    assert.equal(content.projectName, "console");

    await writeFile(join(second, "src", "report.ts"), "export const report = 'b changed';\n");
    const diff = await request<{ patch: string }>(`/rooms/${room.id}/diffs?source=working_tree&project=${encodeURIComponent(second)}`);
    assert.match(diff.patch, /b changed/u);
    assert.doesNotMatch(diff.patch, /'a'/u);

    const invalidCount = (await request<WorkspaceRecord[]>("/workspaces")).length;
    await request("/workspaces", "POST", 400, { name: "不应留下", projectRoots: [first, join(root, "missing")], primaryProjectRoot: first });
    assert.equal((await request<WorkspaceRecord[]>("/workspaces")).length, invalidCount, "failed group save is atomic");

    const reused = await request<WorkspaceRecord>("/workspaces", "POST", 201, {
      name: "复用成员", projectRoots: [first, third], primaryProjectRoot: third,
    });
    assert.equal(reused.projects?.length, 2);
    assert.equal(reused.repoRoot, third);

    const edgeA = await realpath(await repository(root, "edge/a", "export const edge = 'a';\n"));
    const edgeB = await realpath(await repository(root, "edge/b", "export const edge = 'b';\n"));
    const edge = await request<WorkspaceRecord>("/workspaces", "POST", 201, { name: "边缘", repoRoot: edgeA });
    const edgeSetup = { command: process.execPath, args: ["-e", "process.exit(0)"], timeoutMs: 5000 };
    await request(`/workspaces/${edge.id}`, "PATCH", 200, {
      projectRoots: [edgeA, edgeB], primaryProjectRoot: edgeB,
      symlinkFiles: [".env"], setupCommand: edgeSetup,
    });
    const edgeAfterSwitch = (await request<WorkspaceRecord[]>("/workspaces")).find(({ id }) => id === edge.id)!;
    const edgeProjectA = edgeAfterSwitch.projects?.find(({ repoRoot }) => repoRoot === edgeA);
    const edgeProjectB = edgeAfterSwitch.projects?.find(({ repoRoot }) => repoRoot === edgeB);
    assert.deepEqual(edgeProjectA?.settings?.symlinkFiles, [".env"], "settings stay on their original project");
    assert.equal(edgeProjectB?.settings, undefined, "new primary does not inherit the old project's setup");
    const runtimeRoot = join(root, "runtime-settings");
    const runtimeStore = new Store(join(runtimeRoot, "data.sqlite"));
    const runtime = new RoomRuntime(runtimeStore, runtimeRoot, new McpBridge());
    try {
      runtimeStore.putWorkspace({ id: "settings", name: "settings", repoRoot: edgeA, defaultBranch: "main", createdAt: 1,
        projects: [
          { repoRoot: edgeA, name: "a", defaultBranch: "main", createdAt: 1, position: 0, settings: { symlinkFiles: [".env"] } },
          { repoRoot: edgeB, name: "b", defaultBranch: "main", createdAt: 1, position: 1 },
        ] });
      const settingsRoom: RoomRecord = { id: "settings-room", workspaceId: "settings", projectRoot: edgeB, title: "B 房间",
        status: "idle", createdAt: 1, updatedAt: 1, archivedAt: null,
        taskState: { roomId: "settings-room", mandateEpoch: 0, inboxGroup: "idle" } };
      runtimeStore.createRoom(settingsRoom);
      assert.equal(runtime.projectWorkspace(settingsRoom).settings, undefined, "runtime never borrows another project's setup");
    } finally {
      await runtime.close();
      runtimeStore.close();
    }
    await request(`/workspaces/${edge.id}`, "PATCH", 200, { projectRoots: [edgeB], primaryProjectRoot: edgeB });
    const reAdded = await request<WorkspaceRecord>("/workspaces", "POST", 201, { name: "重新添加", repoRoot: edgeA });
    assert.equal(reAdded.projects?.[0]?.repoRoot, edgeA, "removed single-root storage key is released");

    const branchRepo = await repository(root, "edge/branch", "export const branch = 'registered';\n");
    await git(branchRepo, "switch", "-c", "feat/registered");
    const branchWorkspace = await request<WorkspaceRecord>("/workspaces", "POST", 201, { name: "分支身份", repoRoot: branchRepo });
    assert.equal(branchWorkspace.projects?.[0]?.defaultBranch, "feat/registered", "new project keeps the current checkout identity");
    await request(`/workspaces/${branchWorkspace.id}`, "PATCH", 200, { name: "分支身份 2" });
    assert.equal((await request<WorkspaceRecord[]>("/workspaces")).find(({ id }) => id === branchWorkspace.id)?.projects?.[0]?.defaultBranch, "feat/registered",
      "existing project keeps its registered branch");

    const renamed = await request<RoomRecord>(`/rooms/${room.id}`, "PATCH", 200, { title: "归档前标题" });
    assert.equal(renamed.title, "归档前标题");
    await request(`/workspaces/${created.id}`, "DELETE", 200);
    assert.equal((await request<WorkspaceRecord[]>("/workspaces")).some(({ id }) => id === created.id), false);
    assert.equal((await request<WorkspaceRecord[]>("/workspaces?includeDeleted=1")).some(({ id, deletedAt }) => id === created.id && deletedAt != null), true);
    await request(`/rooms/${room.id}?diff=0`, "GET", 404);
    await request(`/rooms/${room.id}`, "PATCH", 404, { title: "迟到写入" });
    await request(`/workspaces/${created.id}/restore`, "POST", 200);
    const restoredRoom = await request<RoomRecord>(`/rooms/${room.id}?diff=0`);
    assert.equal(restoredRoom.title, "归档前标题", "late tab cannot rename a removed workspace room");

    const busyRoom = await request<RoomRecord>(`/workspaces/${reused.id}/rooms`, "POST", 201, { title: "终端占用", projectRoot: third });
    await request(`/rooms/${busyRoom.id}/terminal/run`, "POST", 202, { command: "sleep 20" });
    await request(`/workspaces/${reused.id}`, "DELETE", 409);
    await request(`/rooms/${busyRoom.id}/terminal/stop`, "POST", 200, {});
    await request(`/workspaces/${reused.id}`, "DELETE", 200);

    const store = new Store(join(data, "data.sqlite"));
    try {
      const legacy: WorkspaceRecord = { id: randomUUID(), name: "Legacy", repoRoot: first, defaultBranch: "main", createdAt: Date.now() };
      store.putWorkspace(legacy);
      const hydrated = store.getWorkspace(legacy.id)!;
      assert.equal(hydrated.projects?.length, 1, "legacy single-root putWorkspace input still works");
      const old = Date.now() - 120 * 24 * 60 * 60_000;
      const oldRoom: RoomRecord = { id: randomUUID(), workspaceId: legacy.id, title: "旧会话", status: "idle", createdAt: old, updatedAt: old, archivedAt: null,
        taskState: { roomId: "", mandateEpoch: 0, inboxGroup: "idle" } };
      oldRoom.taskState.roomId = oldRoom.id;
      store.createRoom(oldRoom);
      assert.equal(store.getRoom(oldRoom.id)?.projectRoot, first);
    } finally { store.close(); }

    const oldUnfinished = randomUUID();
    const oldUnfinishedState = { roomId: oldUnfinished, mandateEpoch: 0, inboxGroup: "decision" as const,
      organization: { phase: "neon" as const, request: "暂停待决定", nodes: [], revisionCount: 0, sourceEventIds: [] } };
    const seed = new Store(join(data, "data.sqlite"));
    try {
      seed.createRoom({ id: oldUnfinished, workspaceId: created.id, projectRoot: first, title: "暂停待决定",
        status: "paused", createdAt: Date.now() - 130 * 24 * 60 * 60_000, updatedAt: Date.now() - 130 * 24 * 60 * 60_000,
        archivedAt: null, taskState: oldUnfinishedState });
      const seededRoom = seed.getRoom(oldUnfinished)!;
      const taskEvent = seed.appendEvent(seededRoom, { kind: "human_message", actorType: "human", actorId: "operator",
        contentText: "旧任务委托" });
      seed.tasks.save({ workspaceId: created.id, roomId: oldUnfinished, taskEventId: taskEvent.id, sourceEventId: taskEvent.id,
        updatedAt: taskEvent.createdAt, status: "verified", goal: "旧任务", summary: "旧摘要", attempts: [], limitations: [],
        corrections: [], evidence: [], next: "", completed: [], remaining: [] }, "暂停待决定", []);
    } finally { seed.close(); }
    const preview = await request<{ rooms: { eligible: number; sample: Array<{ id: string }> } }>(
      "/maintenance/archive-preview?" + new URLSearchParams({ before: new Date().toISOString(), workspaceId: created.id }));
    assert.equal(preview.rooms.eligible >= 1, true);
    assert.equal(preview.rooms.sample.some(({ id }) => id === oldUnfinished), false, "time filter skips unfinished or decision rooms");
    await request("/maintenance/archive", "POST", 200, {
      before: new Date().toISOString(), workspaceId: created.id, roomIds: [oldUnfinished], docIds: [], confirm: true,
    });
    const paused = await request<RoomRecord>(`/rooms/${oldUnfinished}?diff=0`);
    assert.equal(paused.archivedAt != null, true);
    assert.equal(paused.taskState.organization?.phase, "neon", "explicit paused archive preserves task state");
    const activeExperience = await request<{ cases: Array<{ roomId: string }> }>("/memory/cases?workspaceId=" + created.id);
    assert.equal(activeExperience.cases.some(({ roomId }) => roomId === oldUnfinished), false, "archived work experience is hidden by default");
    const archivedExperience = await request<{ cases: Array<{ roomId: string; archived: boolean }> }>(
      "/memory/cases?workspaceId=" + created.id + "&archive=archived");
    assert.equal(archivedExperience.cases.some(({ roomId, archived }) => roomId === oldUnfinished && archived), true,
      "archived work experience remains available on demand");
    const empty = await request<{ archivedRooms: number; archivedDocs: number }>("/maintenance/archive", "POST", 200, {
      before: new Date().toISOString(), workspaceId: created.id, roomIds: [], docIds: [], confirm: true,
    });
    assert.deepEqual({ rooms: empty.archivedRooms, docs: empty.archivedDocs }, { rooms: 0, docs: 0 }, "empty whitelist never falls back to all");
    await request("/maintenance/archive", "POST", 400, { before: new Date().toISOString(), roomIds: "not-an-array", confirm: true });

    const note = await request<{ docId: string }>("/memory/notes", "POST", 201, {
      scope: "workspace", workspaceId: created.id, title: "普通笔记", text: "分界词：这是一份可归档的普通笔记。",
    });
    const beforeDocs = await request<{ docs: Array<{ docId: string }> }>("/memory?scope=workspace&workspaceId=" + created.id);
    assert.equal(beforeDocs.docs.some(({ docId }) => docId === note.docId), true);
    await request("/maintenance/archive", "POST", 200, {
      before: new Date().toISOString(), workspaceId: created.id, roomIds: [], docIds: [note.docId], confirm: true,
    });
    const activeDocs = await request<{ docs: Array<{ docId: string }> }>("/memory?scope=workspace&workspaceId=" + created.id);
    assert.equal(activeDocs.docs.some(({ docId }) => docId === note.docId), false, "archived notes are hidden by default");
    const archivedDocs = await request<{ docs: Array<{ docId: string; archivedAt?: number }> }>("/memory?scope=workspace&archive=archived&workspaceId=" + created.id);
    assert.equal(archivedDocs.docs.some(({ docId, archivedAt }) => docId === note.docId && archivedAt != null), true);
    const searchFor = (archive: string) => request<{ hits: Array<{ docId?: string }> }>("/memory?" + new URLSearchParams({
      scope: "workspace", workspaceId: created.id, query: "分界词", archive,
    }));
    assert.equal((await searchFor("active")).hits.length, 0, "active search excludes archived notes");
    assert.equal((await searchFor("archived")).hits.length >= 1, true, "archived search finds archived notes");
    assert.equal((await searchFor("all")).hits.length >= 1, true, "all search includes archived notes on demand");
    await request(`/memory/docs/${note.docId}/restore?workspaceId=${created.id}`, "POST", 200);

    // V8 offline index: synthetic read-only source, public dialogue only.
    const v8Path = join(root, "v8.sqlite");
    const v8 = new DatabaseSync(v8Path);
    v8.exec(`CREATE TABLE rooms (id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE events (id INTEGER PRIMARY KEY, room_id TEXT NOT NULL, kind TEXT NOT NULL, actor_type TEXT NOT NULL,
        actor_id TEXT NOT NULL, content_text TEXT, created_at INTEGER NOT NULL, payload_json TEXT);`);
    v8.prepare("INSERT INTO rooms VALUES (?,?,?)").run("room-1", "旧会话", 1);
    const insert = v8.prepare("INSERT INTO events (id,room_id,kind,actor_type,actor_id,content_text,created_at,payload_json) VALUES (?,?,?,?,?,?,?,?)");
    insert.run(1, "room-1", "human_message", "human", "operator", "公开问题", 1, null);
    insert.run(2, "room-1", "agent_message", "agent", "astra", "公开回复", 2, JSON.stringify({ audience: "public" }));
    insert.run(3, "room-1", "agent_message", "agent", "astra", "内部进度", 3, JSON.stringify({ audience: "progress" }));
    insert.run(4, "room-1", "agent_message", "agent", "astra", "旁聊内容", 4, JSON.stringify({ sideDiscussion: 1 }));
    insert.run(5, "room-1", "briefing", "agent", "astra", "公开简报", 5, JSON.stringify({ audience: "public" }));
    insert.run(6, "room-1", "agent_message", "agent", "astra", "token=abcdef1234567890", 6, JSON.stringify({ audience: "public" }));
    insert.run(7, "room-1", "human_message", "human", "operator", "旧审批", 7, JSON.stringify({ approval: true }));
    insert.run(8, "room-1", "agent_message", "agent", "astra", "节点内部", 8, JSON.stringify({ audience: "public", nodeId: "n1" }));
    insert.run(9, "room-1", "agent_message", "agent", "astra", "实例内部", 9, JSON.stringify({ audience: "public", instanceId: "i1" }));
    insert.run(10, "room-1", "answer", "agent", "astra", "公开答复", 10, null);
    insert.run(11, "room-1", "agent_message", "agent", "astra", "已撤销来源", 11, JSON.stringify({ audience: "public", withdrawn: true }));
    v8.close();
    const sourceHash = await hashFile(v8Path);
    const archivePath = join(root, "v8-archive.sqlite");
    const script = join(process.cwd(), "scripts/ops/import-v8-archive.ts");
    await run(process.execPath, ["--import", "tsx", script, "--source", v8Path, "--output", archivePath], { cwd: process.cwd(), windowsHide: true });
    await run(process.execPath, ["--import", "tsx", script, "--source", v8Path, "--output", archivePath], { cwd: process.cwd(), windowsHide: true });
    assert.equal(await hashFile(v8Path), sourceHash, "source database is never modified");
    const archive = new DatabaseSync(archivePath, { readOnly: true });
    try {
      const contents = archive.prepare("SELECT content FROM archive_messages ORDER BY event_id").all().map((row) => String((row as { content: unknown }).content));
      assert.deepEqual(contents, ["公开问题", "公开回复", "公开简报", "公开答复"], "only public dialogue is indexed and reruns dedupe");
    } finally { archive.close(); }
    await mkdir(join(data, "archives"), { recursive: true });
    await copyFile(archivePath, join(data, "archives", "v8.sqlite"));
    const defaultQuery = await request<{ hits: Array<{ content: string }> }>("/maintenance/archive-query", "POST", 200, { query: "公开简报" });
    assert.equal(defaultQuery.hits.some(({ content }) => content === "公开简报"), true, "workbench uses the controlled default archive path");

    console.log("Multi-project workspace: atomic membership, room binding, file identity, deletion lifecycle, archive whitelist and V8 index passed.");
  } finally {
    if (daemon) await daemon.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
}

await main();
