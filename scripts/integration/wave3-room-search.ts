import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk/unstable";
import type { LiveTurn, RoomSearchPage, TaskState } from "../../packages/shared/src/index.js";
import { RoomRuntime } from "../../packages/server/src/runtime/room-runtime.js";
import { McpBridge } from "../../packages/server/src/transport/mcp-bridge.js";
import { schema } from "../../packages/server/src/storage/schema.js";
import type { RoomEvent, RoomRecord } from "../../packages/server/src/storage/store.js";

const fixtureFlag = "--room-search-acp";
const liveText = "Archive fixture is active";

async function runAgent() {
  const sessionId = "room-search-test-agent";
  let stop!: () => void;
  const stopped = new Promise<void>((resolve) => { stop = resolve; });
  const connection = agent()
    .onRequest(methods.agent.initialize, ({ params }) => ({ protocolVersion: params.protocolVersion, agentCapabilities: { mcpCapabilities: { http: true } } }))
    .onRequest(methods.agent.session.new, () => ({ sessionId, modes: { currentModeId: "edit", availableModes: [{ id: "edit", name: "Edit" }] } }))
    .onRequest(methods.agent.session.prompt, async ({ client }) => {
      await client.notify(methods.client.session.update, {
        sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: liveText } },
      });
      await stopped;
      return { stopReason: "cancelled" };
    })
    .onNotification(methods.agent.session.cancel, () => stop())
    .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));
  await connection.closed;
}

const workspace = "fixture-primary";
const otherWorkspace = "fixture-other";
const front = "front-room";
const old = "legacy-room";
const pending = "pending-room";
const oldTitle = "旧档案房间 OriginalCatalog";
const oldMessage = "数据库检索校验 OldLookup";
const privateMarker = "PrivateThoughtMarker";
const oldConversationSize = 261;
const roomsPath = `/api/workspaces/${workspace}/rooms`;
const eventsPath = `/api/rooms/${old}/events`;
const roomPath = (id: string) => `/api/rooms/${id}`;
const git = promisify(execFile);
type RoomView = RoomRecord & { events: RoomEvent[]; hasMoreEvents: boolean; liveTurns: LiveTurn[]; queue: unknown[] };

function makeOldDatabase(dbPath: string, repo: string, otherRepo: string) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(schema);
    db.exec("ALTER TABLE rooms DROP COLUMN archived_at");
    const addWorkspace = db.prepare("INSERT INTO workspaces (id, name, repo_root, default_branch, created_at) VALUES (?, ?, ?, 'main', 1)");
    addWorkspace.run(workspace, "Primary fixture", repo);
    addWorkspace.run(otherWorkspace, "Other fixture", otherRepo);
    const addRoom = db.prepare(`INSERT INTO rooms (id, workspace_id, title, status, mandate_epoch, task_state_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, 4, ?, 1, 1)`);
    const state = (roomId: string, inboxGroup: TaskState["inboxGroup"] = "idle"): TaskState => ({ roomId, mandateEpoch: 4, inboxGroup });
    addRoom.run(front, workspace, "当前工作房间 FrontDesk", "idle", JSON.stringify(state(front)));
    addRoom.run(old, workspace, oldTitle, "idle", JSON.stringify(state(old)));
    addRoom.run(pending, workspace, "待处理房间", "paused", JSON.stringify(state(pending, "decision")));
    addRoom.run("other-room", otherWorkspace, oldTitle, "idle", JSON.stringify(state("other-room")));
    const addEvent = db.prepare(`INSERT INTO events (room_id, workspace_id, seq, kind, actor_type, actor_id, mandate_epoch, content_text, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 4, ?, ?, 1)`);
    const { lastInsertRowid } = addEvent.run(old, workspace, 1, "agent_message", "agent", "legacy-worker",
      `${oldMessage} ${"前文".repeat(120)} HiddenFromSnippet`, JSON.stringify({ activity: { thought: privateMarker, tool: [{ title: privateMarker }] } }));
    addEvent.run(old, workspace, 2, "test_result", "system", "daemon", "InternalTestOutput", null);
    for (let seq = 3; seq <= oldConversationSize; seq++) {
      const text = `日常记录 ${seq} PageMarker` + (seq === 109 ? " MidLookup " + "中段消息".repeat(50) + " MidProof" : "");
      addEvent.run(old, workspace, seq, "human_message", "human", "operator", text, null);
    }
    addEvent.run("other-room", otherWorkspace, 1, "human_message", "human", "operator", `${oldMessage} OtherWorkspaceOnly`, null);
    return Number(lastInsertRowid);
  } finally {
    db.close();
  }
}

async function verify() {
  const webPackage = new URL("../../packages/web/", import.meta.url);
  const [{ preview }, { startDaemon }, { Store }, { launchTestBrowser }] = await Promise.all([
    import(createRequire(new URL("package.json", webPackage)).resolve("vite")),
    import("../../packages/server/src/index.js"),
    import("../../packages/server/src/storage/store.js"),
    import("./fixtures/test-browser.js"),
  ]);
  const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-wave3-room-search-")));
  const repo = join(root, "primary repo");
  const otherRepo = join(root, "other repo");
  const dbPath = join(root, "data.sqlite");
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  let vite: Awaited<ReturnType<typeof preview>> | undefined;
  let browser: Awaited<ReturnType<typeof launchTestBrowser>> | undefined;

  async function request<T>(path: string, { method = "GET", status = 200, body }: { method?: string; status?: number; body?: unknown } = {}) {
    const response = await fetch(daemon!.url + path, {
      method, signal: AbortSignal.timeout(8000),
      ...(body !== undefined && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
    const text = await response.text();
    assert.equal(response.status, status, `${method} ${path}: ${text}`);
    return JSON.parse(text) as T;
  }
  const search = (query: string, options: { workspaceId?: string; status?: number; limit?: number; beforeId?: number } = {}) => {
    const { workspaceId = workspace, status, limit, beforeId } = options;
    const params = new URLSearchParams({ query });
    if (limit !== undefined) params.set("limit", String(limit));
    if (beforeId !== undefined) params.set("beforeId", String(beforeId));
    return request<RoomSearchPage>(`/api/workspaces/${workspaceId}/room-search?${params}`, { status });
  };
  const archive = (id: string, status = 200) => request<RoomRecord>(roomPath(id) + "/archive", { method: "POST", status });
  const list = (mode?: "all" | "archived") => request<RoomRecord[]>(roomsPath + (mode ? `?archive=${mode}` : ""));
  const ids = async (mode?: "all" | "archived") => new Set((await list(mode)).map(({ id }) => id));

  try {
    for (const cwd of [repo, otherRepo]) {
      await mkdir(cwd);
      await git("git", ["init", "--initial-branch=main", "--template="], { cwd, windowsHide: true });
      await git("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
        "-c", `core.hooksPath=${root}`, "commit", "--allow-empty", "-m", "Baseline"], { cwd, windowsHide: true });
    }
    const oldEventId = makeOldDatabase(dbPath, repo, otherRepo);
    daemon = await startDaemon(root, 0);
    assert.deepEqual(await ids(), new Set([front, old, pending]));
    assert.equal((await request<RoomView>(roomPath(old))).archivedAt, null);
    const legacyMatch = await search("数据库检索 oldlookup");
    assert.deepEqual(legacyMatch.hits.map(({ roomId, eventId }) => [roomId, eventId]), [[old, oldEventId]]);
    assert.equal(legacyMatch.hits[0]!.snippet!.length, 160);
    assert.deepEqual(Object.keys(legacyMatch.hits[0]!).sort(), ["archivedAt", "eventId", "roomId", "snippet", "title"]);
    assert(!JSON.stringify(legacyMatch).includes(privateMarker) && !JSON.stringify(legacyMatch).includes("HiddenFromSnippet"));
    assert.deepEqual((await search("旧档案")).hits.map(({ roomId, eventId }) => [roomId, eventId]), [[old, null]]);
    assert.deepEqual((await search("originalcatalog")).hits.map(({ roomId }) => roomId), [old]);
    assert.deepEqual((await search("库")).hits.map(({ eventId }) => eventId), [oldEventId]);
    assert.deepEqual((await search("HiddenFromSnippet")).hits.map(({ eventId }) => eventId), [oldEventId]);
    assert.deepEqual((await search("数据库检索 oldlookup", { workspaceId: otherWorkspace })).hits.map(({ roomId }) => roomId), ["other-room"]);
    for (const word of [privateMarker, "InternalTestOutput", "OtherWorkspaceOnly", '"* OR (', "库数"]) {
      assert.deepEqual(await search(word), { hits: [] }, word);
    }
    await search("", { status: 400 });
    await search("查".repeat(180), { status: 400 });
    await search("PageMarker", { limit: 51, status: 400 });
    await search("PageMarker", { beforeId: -1, status: 400 });
    await search("OldLookup", { workspaceId: "absent", status: 404 });
    const first = await search("PageMarker", { limit: 2 });
    assert.equal(first.hits.length, 2);
    assert(first.beforeId);
    const second = await search("PageMarker", { limit: 2, beforeId: first.beforeId });
    assert.equal(second.hits.length, 2);
    assert(second.hits[0]!.eventId! < first.hits[1]!.eventId!);
    assert.equal((await search("PageMarker")).hits.length, 20);

    const fresh = await request<RoomRecord>(roomsPath, { method: "POST", status: 201, body: { title: "NewCatalog" } });
    assert.deepEqual((await search("NewCatalog")).hits.map(({ roomId }) => roomId), [fresh.id]);
    await request(roomPath(fresh.id), { method: "PATCH", body: { title: "RenamedCatalog" } });
    assert.deepEqual(await search("NewCatalog"), { hits: [] });
    assert.deepEqual((await search("RenamedCatalog")).hits.map(({ roomId }) => roomId), [fresh.id]);
    const store = new Store(dbPath);
    try {
      const message = store.roomEvents.appendEvent(fresh, { kind: "human_message", actorType: "human", actorId: "operator", contentText: "增量消息 IncrementalMessage" });
      assert.deepEqual((await search("增量消息 incrementalmessage")).hits.map(({ eventId }) => eventId), [message.id]);
      assert.throws(() => store.transaction(() => {
        store.roomEvents.appendEvent(fresh, { kind: "human_message", actorType: "human", actorId: "operator", contentText: "RolledBackMessage" });
        throw new Error("fixture rollback");
      }), /fixture rollback/);
    } finally {
      store.close();
    }
    assert.deepEqual(await search("RolledBackMessage"), { hits: [] });
    await request(roomPath(fresh.id), { method: "DELETE" });
    assert.deepEqual(await search("RenamedCatalog"), { hits: [] });
    assert.deepEqual(await search("IncrementalMessage"), { hits: [] });
    await archive(pending, 409);

    const active = await request<RoomRecord>(roomsPath, { method: "POST", status: 201, body: { title: "Live fixture room" } });
    await request("/api/roles", { method: "POST", status: 201, body: { handle: "archivefixture", displayName: "Archive fixture",
      rolePrompt: "Fixture", acpCommand: process.execPath,
      acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), fixtureFlag] } });
    await request(roomPath(active.id) + "/messages", { method: "POST", status: 202, body: { text: "@archivefixture Wait." } });
    const deadline = Date.now() + 10_000;
    let live: RoomView;
    do {
      live = await request<RoomView>(roomPath(active.id));
      if (live.liveTurns.some(({ text }) => text === liveText)) break;
      await delay(30);
    } while (Date.now() < deadline);
    assert(live.liveTurns.some(({ text }) => text === liveText));
    await archive(active.id, 409);
    await request(roomPath(active.id) + "/stop", { method: "POST", body: {} });
    await request(roomPath(active.id), { method: "DELETE" });

    const archived = await archive(old);
    assert(archived.archivedAt);
    assert.equal((await archive(old)).archivedAt, archived.archivedAt);
    assert.equal(archived.taskState.mandateEpoch, 4);
    assert.deepEqual(await ids(), new Set([front, pending]));
    assert.deepEqual(await ids("archived"), new Set([old]));
    assert.deepEqual(await ids("all"), new Set([front, pending, old]));
    assert.equal((await search("oldlookup")).hits[0]?.archivedAt, archived.archivedAt);
    const beforeSend = await request<RoomView>(roomPath(old));
    for (const input of [{ text: "普通消息" }, { text: "@archivefixture 直聊" }, { text: "排队", mode: "queue" },
      { text: "纠偏", mode: "steer", expectedEpoch: beforeSend.taskState.mandateEpoch }]) {
      const { error } = await request<{ error: string }>(roomPath(old) + "/messages", { method: "POST", status: 409, body: input });
      assert.match(error, /恢复房间/u);
    }
    const afterSend = await request<RoomView>(roomPath(old));
    assert.equal(afterSend.archivedAt, beforeSend.archivedAt);
    assert.deepEqual(afterSend.taskState, beforeSend.taskState);
    assert.deepEqual(afterSend.events, beforeSend.events);
    assert.equal(afterSend.queue.length, 0);
    const archiveIndex = () => {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        return db.prepare("SELECT COUNT(*) AS entries, MAX(id) AS lastId FROM room_search_entries").get();
      } finally {
        db.close();
      }
    };
    const indexed = archiveIndex();
    await daemon.close();
    daemon = undefined;
    // Archive between the initial routing check and completion of real attachment I/O.
    const offlineStore = new Store(dbPath);
    const runtime = new RoomRuntime(offlineStore, root, new McpBridge());
    try {
      const cursor = offlineStore.roomEvents.roomEventCursor(front);
      const sending = runtime.sendMessage(front, { text: "@archivefixture 检查附件", attachments: [
        { name: "fixture.png", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jrs0AAAAASUVORK5CYII=" },
      ] });
      await runtime.setRoomArchived(front, true);
      await assert.rejects(sending, { status: 409, message: /恢复房间/u });
      assert.deepEqual(await readdir(join(root, "attachments", front)), []);
      assert.equal(offlineStore.roomEvents.roomEventCursor(front), cursor);
      await runtime.setRoomArchived(front, false);
    } finally {
      await runtime.close();
      offlineStore.close();
    }
    daemon = await startDaemon(root, 0);
    assert.deepEqual(archiveIndex(), indexed, "Restart must preserve the populated index and cursors");
    assert.deepEqual(await ids(), new Set([front, pending]));
    assert.equal((await request<RoomView>(roomPath(old))).archivedAt, archived.archivedAt);
    const snapshot = await request<RoomView>(roomPath(old));
    assert(snapshot.hasMoreEvents && snapshot.events[0]!.id > oldEventId);
    assert.deepEqual((await search("OldLookup")).hits.map(({ eventId }) => eventId), [oldEventId]);
    console.log("SQLite/HTTP: legacy backfill, scoped CJK/English, bounded projection, keyset pages, incremental writes, rename/delete, archive guards and restart passed.");

    const target = { target: daemon.url, changeOrigin: true, headers: { origin: daemon.url } };
    vite = await preview({ root: fileURLToPath(webPackage), configFile: false,
      preview: { host: "127.0.0.1", port: 0, proxy: { "/api": target, "/ws": { ...target, ws: true } } } });
    browser = await launchTestBrowser();
    const page = await browser.newPage({ reducedMotion: "reduce", viewport: { width: 1366, height: 850 } });
    page.setDefaultTimeout(8000);
    const historyCalls: string[] = [];
    page.on("request", (networkRequest) => {
      if (new URL(networkRequest.url()).pathname === eventsPath) historyCalls.push(networkRequest.url());
    });
    const initialUrl = new URL(vite.resolvedUrls!.local[0]);
    initialUrl.search = new URLSearchParams({ workspace, room: front }).toString();
    await page.goto(initialUrl.href);
    const heading = (name: string) => page.getByRole("heading", { name, level: 1 });
    const archiveView = page.getByRole("button", { name: "查看归档房间" });
    const oldRoomLink = page.getByRole("button", { name: /^旧档案房间 OriginalCatalog，/u });
    const oldRoomMenu = page.getByRole("button", { name: `房间操作 ${oldTitle}` });
    await heading("当前工作房间 FrontDesk").waitFor();
    assert.equal(await oldRoomLink.count(), 0);
    await archiveView.click();
    await oldRoomLink.waitFor();
    await oldRoomMenu.click();
    await page.getByRole("menuitem", { name: "恢复房间" }).click();
    await page.locator('[data-group="idle"]').getByRole("button", { name: /^旧档案房间 OriginalCatalog，/u }).waitFor();
    assert((await ids()).has(old));
    await archiveView.click();
    await oldRoomMenu.click();
    await page.getByRole("menuitem", { name: "归档房间" }).click();
    await oldRoomLink.waitFor({ state: "detached" });
    assert(!(await ids()).has(old));

    const searchToggle = page.getByRole("button", { name: "搜索房间与消息" });
    const searchBox = page.getByRole("searchbox", { name: "输入房名或消息关键词" });
    const hits = page.locator(".mh-search-hit");
    await searchToggle.click();
    const requests: string[] = [];
    page.on("request", r => { if (r.url().includes("/room-search?")) requests.push(r.url()); });
    await searchBox.dispatchEvent("compositionstart");
    await searchBox.fill("shu");
    await searchBox.fill("数据库检索");
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(requests.length,0);
    await searchBox.dispatchEvent("compositionend");
    await hits.first().waitFor();
    assert.equal(requests.length,1);
    await searchBox.press("ArrowDown");
    assert(await hits.first().evaluate(element => document.activeElement === element));
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("Escape");
    await searchBox.waitFor({state:"hidden"});
    assert(await searchToggle.evaluate(element => document.activeElement === element));
    await searchToggle.click();
    await searchBox.fill("PageMarker");
    await page.getByRole("button", { name: "更多结果" }).click();
    await hits.nth(39).waitFor();
    let intercept!: () => void;
    let release!: () => void;
    const intercepted = new Promise<void>((resolve) => { intercept = resolve; });
    const delayed = new Promise<void>((resolve) => { release = resolve; });
    await page.route("**/room-search?query=FrontDesk", async (route) => {
      intercept();
      await delayed;
      await route.continue().catch(() => {});
    }, { times: 1 });
    await searchBox.fill("FrontDesk");
    await Promise.race([intercepted, delay(8000, undefined, { ref: false }).then(() => assert.fail("No search request to supersede"))]);
    const cancelled = page.waitForEvent("requestfailed", (request) => new URL(request.url()).search === "?query=FrontDesk");
    await searchBox.fill("数据库检索");
    await hits.getByText(oldTitle).waitFor();
    release();
    await cancelled;
    assert.equal(await hits.count(), 1);
    assert.match(await hits.first().innerText(), /数据库检索校验 OldLookup/u);
    assert.equal(historyCalls.length, 0);
    await hits.first().click();
    await heading(oldTitle).waitFor();
    const anchor = page.locator(`#event-${oldEventId}[data-memory-target="true"]`);
    await anchor.waitFor();
    const editor = page.getByRole("textbox", { name: "发消息" });
    await page.getByRole("button", { name: "恢复房间", exact: true }).waitFor();
    assert(await editor.isDisabled());
    await page.waitForFunction((eventId) => {
      const target = document.getElementById(`event-${eventId}`)?.getBoundingClientRect();
      const viewport = document.querySelector(".mh-timeline-scroll")?.getBoundingClientRect();
      return !!target && !!viewport && target.bottom > viewport.top && target.top < viewport.bottom;
    }, oldEventId);
    assert.match(await anchor.innerText(), /数据库检索校验 OldLookup/u);
    assert.match(await anchor.innerText(), /HiddenFromSnippet/u);
    assert.deepEqual(historyCalls.map(url => new URL(url).searchParams.get("aroundId")), [String(oldEventId)]);
    assert.equal(new URL(page.url()).searchParams.get("archive"), "1");
    const middle = (await search("MidLookup")).hits[0]!.eventId!;
    const jump = async (query: string) => {
      await searchToggle.click();
      await searchBox.fill(query);
      await hits.first().click();
    };
    await jump("MidLookup");
    const middleTarget = page.locator(`#event-${middle}[data-memory-target="true"]`);
    await middleTarget.getByText(/MidProof/u).waitFor();
    for (const seq of [108, 110]) await page.getByText(`日常记录 ${seq} PageMarker`, { exact: true }).waitFor();
    assert.deepEqual(historyCalls.map(url => new URL(url).searchParams.get("aroundId")), [oldEventId, middle].map(String));
    assert(await editor.isDisabled());
    await page.getByRole("button", { name: "滚动到底部" }).click();
    await page.getByText(`日常记录 ${oldConversationSize} PageMarker`, { exact: true }).waitFor();
    assert.equal(await middleTarget.count(), 0);
    await jump("OldLookup");
    await anchor.waitFor();
    assert.equal(new URL(historyCalls.at(-1)!).searchParams.get("aroundId"), String(oldEventId));
    assert(await editor.isDisabled());
    await page.reload();
    await heading(oldTitle).waitFor();
    await oldRoomLink.waitFor();
    await searchToggle.click();
    await searchBox.fill("FrontDesk");
    await hits.getByText("当前工作房间 FrontDesk").waitFor();
    await searchBox.press("Enter");
    await heading("当前工作房间 FrontDesk").waitFor();
    await searchToggle.click();
    await searchBox.fill("OriginalCatalog");
    await hits.getByText(oldTitle).click();
    await heading(oldTitle).waitFor();
    await oldRoomMenu.click();
    await page.getByRole("menuitem", { name: "恢复房间" }).click();
    await page.locator('[data-group="idle"]').getByRole("button", { name: /^旧档案房间 OriginalCatalog，/u }).waitFor();
    assert((await ids()).has(old));
    assert(!(await ids("archived")).has(old));
    await editor.fill("恢复后可继续输入");
    assert(await editor.isEditable());
    assert.equal((await search("OldLookup")).hits[0]?.archivedAt, null);
    // 搜索面板直接按需读取原文；取消旧定位、重试失败的新定位都不能多取一次原文。
    await page.goto(initialUrl.href);
    await heading("当前工作房间 FrontDesk").waitFor();
    assert.equal(page.workers().length, 0);
    const priorCalls = historyCalls.length;
    await searchToggle.click();
    await searchBox.fill("OldLookup");
    await hits.first().waitFor();
    assert.equal(page.workers().length, 0, "Search must not start a worker");
    assert.equal(historyCalls.length, priorCalls, "Opening search fetched an event body");
    const events = `**${eventsPath}?*`;
    let releaseWindow!: () => void;
    const delayedWindow = new Promise<void>(resolve => { releaseWindow = resolve; });
    await page.route(events, async route => {
      await delayedWindow;
      await route.continue().catch(() => {});
    }, { times: 1 });
    const oldWindow = page.waitForRequest(events);
    await hits.first().click();
    const oldRequest = await oldWindow;
    const aborted = page.waitForEvent("requestfailed", request => request === oldRequest);
    await searchBox.fill("MidLookup");
    await hits.first().waitFor();
    releaseWindow();
    await aborted;
    await heading("当前工作房间 FrontDesk").waitFor();
    await page.route(events, route => route.fulfill({ status: 503, json: { error: "窗口暂不可用" } }), { times: 1 });
    await hits.first().click();
    const failure = page.getByRole("alert").filter({ hasText: "窗口暂不可用" });
    await failure.waitFor();
    assert.equal(historyCalls.length, priorCalls + 2);
    assert.equal(page.workers().length, 0);
    await failure.getByRole("button", { name: "重试" }).click();
    await middleTarget.waitFor();
    assert.equal(page.workers().length, 0);
    assert.equal(await anchor.count(), 0);
    assert.deepEqual(historyCalls.slice(priorCalls).map(url => new URL(url).searchParams.get("aroundId")),
      [oldEventId, middle, middle].map(String));
    const doomedTitle = "RemoteDeletedSearchTarget";
    const doomed = await request<RoomRecord>(roomsPath, { method: "POST", status: 201, body: { title: doomedTitle } });
    await searchToggle.click();
    await searchBox.fill(doomedTitle);
    await hits.getByText(doomedTitle).waitFor();
    const doomedSocket = page.waitForEvent("websocket", socket => new URL(socket.url()).searchParams.get("roomId") === doomed.id);
    await hits.getByText(doomedTitle).click();
    const socket = await doomedSocket;
    const socketClosed = new Promise<void>(resolve => socket.on("close", () => resolve()));
    await heading(doomedTitle).waitFor();
    assert.equal(new URL(page.url()).searchParams.get("room"), doomed.id);
    await request(roomPath(doomed.id), { method: "DELETE" });
    await Promise.race([
      socketClosed,
      delay(8000, undefined, { ref: false }).then(() => assert.fail("旧房间 WebSocket 未在删除后关闭")),
    ]);
    await page.waitForFunction((deletedId) => {
      const room = new URL(location.href).searchParams.get("room");
      return !!room && room !== deletedId;
    }, doomed.id);
    const nextRoomId = new URL(page.url()).searchParams.get("room")!;
    assert((await ids()).has(nextRoomId));
    assert.equal(await heading(doomedTitle).count(), 0);
    console.log("Chromium: direct cancellation, explicit retry, no Worker, archive visibility, restore, pagination, stale request, title search, single-window jumps to archived full text, adjacent records and latest passed.");
  } finally {
    try { await browser?.close(); }
    finally {
      try { await vite?.close(); }
      finally {
        try { await daemon?.close(); }
        finally { await rm(root, { recursive: true, force: true, maxRetries: 3 }); }
      }
    }
  }
}

if (process.argv[2] === fixtureFlag) await runAgent();
else await verify();
