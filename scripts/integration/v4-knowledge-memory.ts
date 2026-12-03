import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { Readable, Writable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk/unstable";
import type { KnowledgeDoc, KnowledgeDocIndex, KnowledgeImportResult, MemoryContext, MemoryScopeFilter, MemorySectionResult,
  ScopedMemoryHit } from "../../packages/shared/src/index.js";
import { startDaemon } from "../../packages/server/src/index.js";
import { tokenizeForMemory } from "../../packages/server/src/storage/memory-tokenizer.js";
import { Store, type MemoryHit, type RoomEvent, type RoomRecord, type WorkspaceRecord } from "../../packages/server/src/storage/store.js";

const run = promisify(execFile);
const fixtureFlag = "--v4-memory-acp";
const legacyId = 73;
const oldText = "旧版空表复盘保留原话。";
const sectionPath = "架构总览 > 调度链路 > 熔断策略";
const pageLimit = 32 * 1024;
const require = createRequire(new URL("../../packages/server/package.json", import.meta.url));
const mcpModule = (name: string) => import(pathToFileURL(require.resolve("@modelcontextprotocol/sdk/client/" + name + ".js")).href);

type FixtureChecks = { transport: "http" | "stdio"; projectDoc: string; foreignDoc: string; ownRoomDoc: string;
  otherRoomDoc: string; globalDoc: string; sourceEvent: number };

async function fixture(expected: FixtureChecks) {
  const sessionId = randomUUID();
  const peer = agent()
    .onRequest(methods.agent.initialize, ({ params }) => ({
      protocolVersion: params.protocolVersion, agentCapabilities: { mcpCapabilities: { http: expected.transport === "http" } },
    }))
    .onRequest(methods.agent.session.new, async ({ params }) => {
      const server = params.mcpServers.find(({ name }) => name === "myharness-mcp")!;
      assert(server && ("url" in server || "command" in server));
      assert.equal("url" in server ? "http" : "stdio", expected.transport);
      const { Client } = await mcpModule("index");
      const client = new Client({ name: "v4-acceptance", version: "1.0.0" });
      const transport = "url" in server
        ? new (await mcpModule("streamableHttp")).StreamableHTTPClientTransport(new URL(server.url))
        : new (await mcpModule("stdio")).StdioClientTransport({
          command: server.command, args: server.args, env: Object.fromEntries((server.env ?? []).map(({ name, value }) => [name, value])),
        });
      await client.connect(transport);
      mcpClient = client;
      return { sessionId, modes: { currentModeId: "readonly", availableModes: [{ id: "readonly", name: "Read only" }] } };
    })
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      assert.equal(params.sessionId, sessionId);
      const tools = ["list_knowledge_index", "search_memory", "read_memory_section"];
      try {
        const available = (await mcpClient!.listTools()).tools.map(({ name }) => name);
        for (const name of [...tools, "search_project_memory", "get_memory_source"]) assert(available.includes(name), name);
        for (const name of tools) {
          const { outcome } = await client.request(methods.client.session.requestPermission, {
            sessionId, toolCall: { toolCallId: randomUUID(), name: "mcp_myharness-mcp_" + name, kind: "other" },
            options: [
              { optionId: "allow", name: "Allow once", kind: "allow_once" },
              { optionId: "deny", name: "Reject once", kind: "reject_once" },
            ],
          });
          assert.deepEqual(outcome, { outcome: "selected", optionId: "allow" });
        }
        async function call<T>(name: string, args: object = {}): Promise<T> {
          const result = await mcpClient!.callTool({ name, arguments: args });
          assert(!result.isError, JSON.stringify(result));
          return JSON.parse(result.content[0]!.text) as T;
        }
        const directory = await call<KnowledgeDocIndex[]>("list_knowledge_index");
        const ids = directory.map(({ docId }) => docId);
        for (const id of [expected.projectDoc, expected.ownRoomDoc, expected.globalDoc]) assert(ids.includes(id), id);
        assert(!ids.includes(expected.foreignDoc) && !ids.includes(expected.otherRoomDoc));
        for (const doc of directory) {
          assert.deepEqual(Object.keys(doc).sort(), ["docId", "scope", "sectionCount", "summary", "tags", "title", "updatedAt"].sort());
        }
        const roomDirectory = await call<KnowledgeDocIndex[]>("list_knowledge_index", { scope: "room", limit: 1 });
        assert.deepEqual(roomDirectory.map(({ docId }) => docId), [expected.ownRoomDoc]);
        const hits = await call<ScopedMemoryHit[]>("search_memory", { query: "熔断阈值" });
        const hit = hits.find(({ docId }) => docId === expected.projectDoc)!;
        assert.equal(hit.sectionPath, sectionPath);
        assert.equal(hit.sectionId, hit.id);
        const selected = await call<MemorySectionResult>("read_memory_section", { item_id: hit.sectionId });
        assert(selected.kind === "section" && selected.text.includes("新阈值记录"));
        assert(Buffer.byteLength(JSON.stringify(selected)) <= pageLimit);
        const index = await call<MemorySectionResult>("read_memory_section", { doc_id: expected.projectDoc });
        assert(index.kind === "index" && index.sections.some((heading) => heading.sectionPath === sectionPath));
        assert(!JSON.stringify(index).includes("sourcePath"));
        const byHeading = await call<MemorySectionResult>("read_memory_section", { doc_id: expected.projectDoc, section_path: sectionPath });
        assert.deepEqual(byHeading, selected);

        const legacy = await call<MemoryHit[]>("search_project_memory", { query: "空表" });
        assert.equal(legacy[0]?.id, legacyId);
        const workspaceHits = await call<ScopedMemoryHit[]>("search_memory", { query: "空表", scope: "workspace", limit: 10 });
        assert.deepEqual(legacy, workspaceHits.map(({ scope, docId, sectionId, sectionPath, ...hit }) => hit));
        assert.equal((await call<RoomEvent>("get_memory_source", { event_id: expected.sourceEvent })).contentText, oldText);
        const unavailable = await mcpClient!.callTool({ name: "read_memory_section", arguments: { doc_id: randomUUID() } });
        assert.equal(unavailable.isError, true);
        for (const docId of [expected.foreignDoc, expected.otherRoomDoc]) {
          const rejected = await mcpClient!.callTool({ name: "read_memory_section", arguments: { doc_id: docId } });
          assert.deepEqual(rejected, unavailable);
        }
        assert.equal((await mcpClient!.callTool({ name: "list_knowledge_index", arguments: { workspaceId: "work-b" } })).isError, true);
      } finally {
        await mcpClient!.close();
      }
      await client.notify(methods.client.session.update, { sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "V4 MCP " + expected.transport + " complete" } } });
      return { stopReason: "end_turn" };
    })
    .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));
  let mcpClient: {
    listTools(): Promise<{ tools: Array<{ name: string }> }>;
    callTool(input: { name: string; arguments: object }): Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
    close(): Promise<void>;
  } | undefined;
  await peer.closed;
}

function legacyDatabase(dbPath: string, repoRoot: string) {
  const seed = new Store(dbPath);
  const workspaceId = "work-a";
  const roomId = "room-a";
  const now = Date.now();
  const room: RoomRecord = { id: roomId, workspaceId, title: "旧房间", status: "idle", createdAt: now, updatedAt: now,
    taskState: { roomId, mandateEpoch: 0, activePlanVersion: 0, activePlanSummary: "", consecutiveStallCount: 0 } };
  let eventId: number;
  try {
    seed.putWorkspace({ id: workspaceId, name: "旧工作区", repoRoot, defaultBranch: "main", createdAt: now });
    seed.createRoom(room);
    eventId = seed.appendEvent(room, { kind: "human_message", actorType: "human", actorId: "operator", contentText: oldText }).id;
  } finally { seed.close(); }
  // Freeze the P2 memory schema with a real external-content FTS index and a live source FK.
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`PRAGMA foreign_keys = ON;
      DROP TABLE memory_items;
      DROP TABLE memory_fts;
      DROP TABLE IF EXISTS knowledge_docs;
      DELETE FROM workspaces WHERE id = '__global__';
      CREATE TABLE memory_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL REFERENCES workspaces(id), room_id TEXT,
        source_event_id INTEGER CHECK (source_event_id IS NULL OR room_id IS NOT NULL),
        source_kind TEXT NOT NULL CHECK(source_kind IN ('plan','experiment','audit','conclusion','imported')),
        title TEXT NOT NULL, raw_text TEXT NOT NULL, indexed_text TEXT NOT NULL, file_refs_json TEXT NOT NULL,
        created_at INTEGER NOT NULL, UNIQUE(workspace_id,source_event_id,source_kind),
        FOREIGN KEY(room_id,workspace_id) REFERENCES rooms(id,workspace_id),
        FOREIGN KEY(room_id,source_event_id) REFERENCES events(room_id,id)
      );
      CREATE VIRTUAL TABLE memory_fts USING fts5(indexed_text, content='memory_items', content_rowid='id', tokenize='unicode61');
      CREATE TRIGGER memory_fts_insert AFTER INSERT ON memory_items BEGIN
        INSERT INTO memory_fts(rowid,indexed_text) VALUES(new.id,new.indexed_text);
      END;
      CREATE TRIGGER memory_fts_update AFTER UPDATE OF indexed_text ON memory_items BEGIN
        INSERT INTO memory_fts(memory_fts,rowid,indexed_text) VALUES('delete',old.id,old.indexed_text);
        INSERT INTO memory_fts(rowid,indexed_text) VALUES(new.id,new.indexed_text);
      END;
      CREATE TRIGGER memory_fts_delete AFTER DELETE ON memory_items BEGIN
        INSERT INTO memory_fts(memory_fts,rowid,indexed_text) VALUES('delete',old.id,old.indexed_text);
      END;`);
    db.prepare("INSERT INTO memory_items VALUES (?, ?, ?, ?, 'conclusion', '旧版空表', ?, ?, '[]', ?)").run(
      legacyId, workspaceId, roomId, eventId, oldText, tokenizeForMemory(oldText).map(({ indexed }) => indexed).join(" "), now);
    db.prepare("INSERT INTO memory_items VALUES (?, ?, NULL, NULL, 'imported', '长旧记忆', ?, 'legacy_long', '[]', ?)").run(
      legacyId + 1, workspaceId, '"\\🙂'.repeat(10000), now);
    assert.equal(db.prepare("SELECT rowid FROM memory_fts WHERE memory_fts MATCH '空表'").get()?.rowid, legacyId);
  } finally { db.close(); }
  return { workspaceId, roomId, eventId };
}

async function verify() {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "myharness-v4-memory-")));
  const data = join(scratch, "state");
  const dbPath = join(data, "data.sqlite");
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  const request = async <T>(path: string, status = 200, options: { method?: string; body?: unknown; origin?: string } = {}): Promise<T> => {
    const { body, origin, method = body === undefined ? "GET" : "POST" } = options;
    const response = await fetch(daemon!.url + "/api" + path, { method, signal: AbortSignal.timeout(12000),
      headers: { ...(body !== undefined && { "Content-Type": "application/json" }), ...(origin && { Origin: origin }) },
      ...(body !== undefined && { body: JSON.stringify(body) }) });
    const text = await response.text();
    assert.equal(response.status, status, `${method} ${path}: ${text.slice(0, 500)}`);
    return JSON.parse(text) as T;
  };
  const endpoint = (path: string, context: MemoryContext, extra: Record<string, string> = {}) =>
    path + "?" + new URLSearchParams({ ...context, ...extra });
  const search = async (context: MemoryContext, query: string, scope: MemoryScopeFilter = "all") =>
    (await request<{ hits: ScopedMemoryHit[] }>(endpoint("/memory", context, { query, scope }))).hits;
  const catalog = async (context: MemoryContext, scope: MemoryScopeFilter = "all") =>
    (await request<{ docs: KnowledgeDoc[] }>(endpoint("/memory", context, { scope }))).docs;
  const note = (context: MemoryContext, scope: string, title: string, text: string) =>
    request<KnowledgeDoc>("/memory/notes", 201, { body: { ...context, scope, title, text, tags: ["案例"] } });
  async function repo(name: string) {
    const cwd = join(scratch, name);
    await mkdir(cwd);
    const git = (...args: string[]) => run("git", args, { cwd, windowsHide: true });
    await git("init", "--initial-branch=main", "--template=");
    await writeFile(join(cwd, "sample.txt"), "Initial fixture\n");
    await git("add", "--all");
    await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "Fixture");
    return cwd;
  }
  try {
    const aRoot = await repo("repo-a");
    const bRoot = await repo("repo-b");
    const { workspaceId, roomId, eventId } = legacyDatabase(dbPath, aRoot);
    daemon = await startDaemon(data, 0);
    const { id: bId } = await request<WorkspaceRecord>("/workspaces", 201, { body: { name: "B project", repoRoot: bRoot } });
    const createRoom = (workspaceId: string) => request<RoomRecord>(`/workspaces/${workspaceId}/rooms`, 201, { body: { title: "第二房间" } });
    const otherRoom = await createRoom(workspaceId);
    const bRoom = await createRoom(bId);
    const a = { workspaceId, roomId };
    const b = { workspaceId: bId, roomId: bRoom.id };
    const old = await request<MemoryHit[]>(`/workspaces/${workspaceId}/memory?query=空表`);
    assert.deepEqual(Object.keys(old[0]!).sort(), ["id", "roomId", "sourceEventId", "sourceKind", "title", "snippet", "createdAt"].sort());
    assert.equal(old[0]?.id, legacyId);
    assert.equal(old[0]?.sourceEventId, eventId);
    assert.equal((await request<RoomEvent>(`/workspaces/${workspaceId}/events/${eventId}`)).contentText, oldText);
    assert.equal((await search(a, "空表", "workspace"))[0]?.scope, "workspace");
    const truncated = await request<MemorySectionResult>(endpoint("/memory/section", a, { itemId: String(legacyId + 1) }));
    assert(truncated.kind === "section" && truncated.truncated);
    assert(Buffer.byteLength(JSON.stringify(truncated)) <= pageLimit);

    const global = await note({}, "global", "全局索引", "范围试验全局共享 GLOBAL_INDEX。");
    const aDoc = await note({ workspaceId }, "workspace", "A 项目索引", "范围试验甲项目 ALPHA_INDEX。");
    const bDoc = await note({ workspaceId: bId }, "workspace", "B 项目索引", "范围试验乙项目 BETA_INDEX。");
    const roomDoc = await note(a, "room", "当前房间便签", "范围试验本房间 ROOM_INDEX。");
    const otherRoomDoc = await note({ workspaceId, roomId: otherRoom.id }, "room", "另一个房间", "范围试验另房间 OTHER_ROOM_INDEX。");
    assert.deepEqual(new Set((await search(a, "范围试验")).map(({ docId }) => docId)), new Set([global.docId, aDoc.docId, roomDoc.docId]));
    assert.deepEqual(new Set((await search(b, "范围试验")).map(({ docId }) => docId)), new Set([global.docId, bDoc.docId]));
    assert.deepEqual((await search(a, "范围试验", "room")).map(({ docId }) => docId), [roomDoc.docId]);
    assert.deepEqual((await catalog({}, "global")).map(({ docId }) => docId), [global.docId]);
    assert.deepEqual((await request<WorkspaceRecord[]>("/workspaces")).map(({ id }) => id).sort(), [workspaceId, bId].sort());
    await request(`/workspaces/${workspaceId}/memory?query=GLOBAL_INDEX`).then((hits) => assert.deepEqual(hits, []));
    await request(endpoint("/memory/section", b, { docId: aDoc.docId }), 404);
    await request(endpoint("/memory/section", { workspaceId, roomId: otherRoom.id }, { docId: roomDoc.docId }), 404);
    await request(endpoint(`/memory/docs/${aDoc.docId}`, b), 404, { method: "DELETE" });
    await request(endpoint("/memory", a), 403, { origin: "http://example.invalid" });

    const docs = join(scratch, "文档");
    const architecture = join(docs, "架构", "系统.md");
    const obsolete = join(docs, "复盘.txt");
    const longDoc = join(docs, "long.markdown");
    const markdown = (line: string) => [
      "# 架构总览", "项目文档总览。", "## 调度链路", "消息分配进入串行状态机。", "### 熔断策略",
      line, "", "```text", "### 这是代码里的标题", "```",
    ].join("\n");
    await mkdir(join(docs, "架构"), { recursive: true });
    await mkdir(join(docs, ".git"));
    await writeFile(join(docs, ".git", "secret.md"), "GIT_METADATA_SENTINEL");
    await writeFile(architecture, markdown("熔断阈值旧记录。第二句解释。"));
    await writeFile(obsolete, "历史排障 OLD_TRACING。");
    await writeFile(longDoc, "# 长节\n连续证据 " + "持续观察并验证代码。\n\n".repeat(850));
    const importPath = (path: string, status = 200) =>
      request<KnowledgeImportResult>("/memory/import-path", status, { body: { workspaceId, scope: "workspace", path, tags: ["架构"] } });
    assert.deepEqual(await importPath(docs), { imported: 3, updated: 0, unchanged: 0, deleted: 0 });
    const document = (await catalog(a, "workspace")).find(({ sourcePath }) => sourcePath === architecture)!;
    assert(document);
    assert.deepEqual(document.tags, ["架构"]);
    const result = await request<MemorySectionResult>(endpoint("/memory/section", a, { docId: document.docId }));
    assert(result.kind === "index");
    assert.deepEqual(result.sections.map(({ sectionPath }) => sectionPath), ["架构总览", "架构总览 > 调度链路", sectionPath]);
    const oldHit = (await search(a, "熔断阈值"))[0]!;
    assert.equal(oldHit.sectionPath, sectionPath);
    assert.equal(oldHit.docId, document.docId);
    assert.deepEqual(await search(a, "GIT_METADATA_SENTINEL"), []);
    const long = (await catalog(a, "workspace")).find(({ sourcePath }) => sourcePath === longDoc)!;
    assert(long.sectionCount >= 3);
    const longIndex = await request<MemorySectionResult>(endpoint("/memory/section", a, { docId: long.docId }));
    assert(longIndex.kind === "index" && longIndex.sections.length === long.sectionCount);
    for (const { sectionId } of longIndex.sections) {
      const item = await request<MemorySectionResult>(endpoint("/memory/section", a, { itemId: String(sectionId) }));
      assert(item.kind === "section" && [...item.text].length <= 4000);
      assert(Buffer.byteLength(JSON.stringify(item)) <= pageLimit);
    }
    assert.deepEqual(await importPath(docs), { imported: 0, updated: 0, unchanged: 3, deleted: 0 });
    assert.equal((await search(a, "熔断阈值"))[0]?.id, oldHit.id);
    await writeFile(architecture, markdown("熔断阈值新阈值记录。累计三次进入降级。"));
    assert.deepEqual(await request<KnowledgeImportResult>(endpoint(`/memory/docs/${document.docId}/resync`, a), 200,
      { method: "POST" }), { imported: 0, updated: 1, unchanged: 0, deleted: 0 });
    assert.deepEqual(await search(a, "旧记录"), []);
    assert.equal((await search(a, "新阈值记录"))[0]?.docId, document.docId);
    await rm(obsolete);
    const invalid = join(docs, "binary.md");
    await writeFile(invalid, Buffer.from([255, 0, 216, 0]));
    await importPath(docs, 400);
    assert.equal((await search(a, "OLD_TRACING")).length, 1, "failed scan must not reconcile deleted files");
    await rm(invalid);
    assert.deepEqual(await importPath(docs), { imported: 0, updated: 0, unchanged: 2, deleted: 1 });
    assert.deepEqual(await search(a, "OLD_TRACING"), []);
    await importPath(join(docs, ".git", "secret.md"), 403);
    await importPath(docs + sep + ".." + sep + "文档", 400);
    const outside = join(scratch, "outside.md");
    await writeFile(outside, "# Outside");
    const hard = join(docs, "hardlink.md");
    await link(outside, hard);
    await importPath(hard, 403);
    await rm(hard);
    const soft = join(docs, "symlink.md");
    try {
      await symlink(outside, soft, "file");
      await importPath(docs, 403);
      await rm(soft);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" || code !== "EPERM" && code !== "EACCES") throw error;
      console.log("Windows symlink privilege unavailable; hard link test still ran.");
    }
    await writeFile(outside, "共享外部资料 FILE_GLOBAL。");
    assert.equal((await request<KnowledgeImportResult>("/memory/import-path", 200,
      { body: { scope: "global", path: outside } })).imported, 1);
    const common = (await search(a, "FILE_GLOBAL"))[0]!;
    assert.equal(common.scope, "global");
    assert.equal((await search(b, "FILE_GLOBAL"))[0]?.id, common.id);

    for (const transport of ["http", "stdio"] as const) {
      const expected: FixtureChecks = { transport, projectDoc: document.docId, foreignDoc: bDoc.docId, ownRoomDoc: roomDoc.docId,
        otherRoomDoc: otherRoomDoc.docId, globalDoc: global.docId, sourceEvent: eventId };
      await request("/roles", 201, { body: { handle: transport, displayName: transport, rolePrompt: "Use the requested fixture tools.",
        acpCommand: process.execPath, acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), fixtureFlag, JSON.stringify(expected)] } });
      await request(`/rooms/${roomId}/messages`, 202, { body: { text: `@${transport} 查知识目录和原话` } });
      const deadline = Date.now() + 18000;
      for (;;) {
        const room = await request<RoomRecord & { events: RoomEvent[]; hasActiveJob: boolean }>(`/rooms/${roomId}`);
        if (!room.hasActiveJob && room.status === "idle" && room.events.some(({ contentText }) => contentText === `V4 MCP ${transport} complete`)) break;
        assert(Date.now() < deadline && !["paused", "awaiting_approval", "needs_check"].includes(room.status),
          JSON.stringify({ status: room.status, reason: room.taskState.pauseReason, last: room.events.at(-1) }));
        await delay(30);
      }
    }
    const updatedHit = (await search(a, "新阈值记录"))[0]!;
    await request(endpoint(`/memory/items/${updatedHit.id}`, a), 200, { method: "DELETE" });
    assert.deepEqual(await search(a, "新阈值记录"), []);
    assert.equal((await catalog(a)).find(({ docId }) => docId === document.docId)?.sectionCount, 2);
    await request(endpoint(`/memory/docs/${document.docId}`, a), 200, { method: "DELETE" });
    assert.deepEqual(await search(a, "消息分配"), []);
    await request(endpoint("/memory/section", a, { docId: document.docId }), 404);
    await rm(outside);
    assert.equal((await request<KnowledgeImportResult>(endpoint(`/memory/docs/${common.docId}/resync`, b), 200,
      { method: "POST" })).deleted, 1);
    assert.deepEqual(await search(a, "FILE_GLOBAL"), []);
    console.log("V4 memory: legacy FTS/ID/source migration, three scope isolation, bounded Markdown sections, safe path reconciliation/deletion, ACP MCP HTTP + stdio and denied foreign IDs passed.");
  } finally {
    await daemon?.close();
    await rm(scratch, { recursive: true, force: true });
  }
}

if (process.argv[2] === fixtureFlag) await fixture(JSON.parse(process.argv[3]!) as FixtureChecks);
else await verify();
