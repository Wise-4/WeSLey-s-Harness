import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { launchTestBrowser } from "./fixtures/test-browser.js";
import type { MessageDraft, RoomDetail, RoomEvent } from "../../packages/web/src/types.js";

// Uses an installed Playwright and its Chromium. Set MYHARNESS_PLAYWRIGHT_MODULE for an external installation.
const require = createRequire(import.meta.url);
const webRequire = createRequire(new URL("../../packages/web/package.json", import.meta.url));
const { preview } = await import(webRequire.resolve("vite"));

interface Route {
  fulfill(options: { json: unknown; status?: number }): Promise<void>;
  request(): { url(): string; method(): string; postDataJSON(): MessageDraft };
}

interface Socket {
  url(): string;
  send(data: string): void;
  close(): Promise<void>;
  onClose(handler: () => void): void;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => { resolve = finish; });
  return { promise, resolve };
}

function waitForRequest<T>(promise: Promise<T>, request: string): Promise<T> {
  const timeout = setTimeout(5000, undefined, { ref: false }).then(() => {
    throw new Error(`Browser did not request ${request}`);
  });
  return Promise.race([promise, timeout]);
}

const workspaceId = "room-switch-fixture";
function message(roomId: string, id: number, contentText: string): RoomEvent {
  return { id, roomId, workspaceId, seq: id, kind: "human_message",
    actorId: "operator", actorType: "human", mandateEpoch: 1, contentText, createdAt: id };
}

function snapshot(id: string, title: string, base: number, streamSeq = 100): RoomDetail {
  return { id, title, workspaceId, createdAt: base, updatedAt: base, status: "idle", streamSeq,
    taskState: { roomId: id, mandateEpoch: 1, inboxGroup: "idle", team: {
      neonRoleId: "neon", astraRoleId: "astra", subagentRoleIds: [], maxConcurrency: 10,
    } }, events: [message(id, base, `${title} first message`)], sessions: [], liveTurns: [], queue: [] };
}

const alpha = snapshot("a", "Alpha", 10);
const beta = snapshot("b", "Beta", 20);
const otherRooms = Array.from({ length: 9 }, (_, index) => snapshot(`extra-${index}`, `Extra ${index}`, 30 + index));
const rooms = new Map([alpha, beta, ...otherRooms].map((room) => [room.id, room]));
const heldSnapshots = new Map<string, (route: Route) => Promise<void>>();
const posts = new Map<string, (route: Route) => Promise<void>>();
const roomSockets = new Map<string, Socket>();
const openRoomSockets = new Set<Socket>();
const server = await preview({
  root: fileURLToPath(new URL("../../packages/web", import.meta.url)),
  configFile: false,
  preview: { host: "127.0.0.1", port: 0 },
});

function holdSnapshot(id: string) {
  const requested = deferred<void>();
  const response = deferred<RoomDetail>();
  heldSnapshots.set(id, async (route) => {
    requested.resolve();
    const json = await response.promise;
    // A switched-away fetch may already have been aborted.
    await route.fulfill({ json }).catch(() => {});
  });
  return { requested: waitForRequest(requested.promise, `snapshot ${id}`), release: response.resolve };
}

function holdPost(id: string) {
  const submitted = deferred<MessageDraft>();
  const response = deferred<number>();
  posts.set(id, async (route) => {
    submitted.resolve(route.request().postDataJSON());
    const status = await response.promise;
    await route.fulfill({ status, json: status === 202 ? { queued: true } : { error: "Fixture rejected message" } });
  });
  return { submitted: waitForRequest(submitted.promise, `send ${id}`), release: response.resolve };
}

function append(socket: Socket, roomId: string, seq: number, event: RoomEvent) {
  socket.send(JSON.stringify({ type: "event.appended", roomId, seq, ts: event.createdAt, payload: event }));
}

async function configure(page: any) {
  await page.route("**/api/**", async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    const { pathname } = url;
    if (pathname === "/api/workspaces") {
      await route.fulfill({ json: [{ id: workspaceId, name: "Fixture", defaultBranch: "main", repoRoot: server.config.root, createdAt: 1 }] });
    } else if (pathname === "/api/roles") {
      await route.fulfill({ json: ["neon", "astra"].map((id) => ({ id, handle: id, displayName: id, defaultAccess: "discuss" })) });
    } else if (pathname === "/api/workspaces/" + workspaceId + "/rooms") {
      await route.fulfill({ json: [...rooms.values()].map(({ id, title, status, createdAt, updatedAt, taskState }) =>
        ({ id, title, status, createdAt, updatedAt, taskState, workspaceId })) });
    } else {
      const [, , resource, id, endpoint] = pathname.split("/");
      if (resource === "rooms" && id) {
        if (request.method() === "DELETE") {
          rooms.delete(id);
          await route.fulfill({ json: { id, removed: true } });
          return;
        }
        if (endpoint === "messages") {
          const send = posts.get(id);
          assert(send, `Unexpected send to ${id}`);
          posts.delete(id);
          return send(route);
        }
        if (endpoint === "files") {
          await route.fulfill({ json: { source: "repo", paths: ["README.md"], truncated: false } });
          return;
        }
        if (endpoint === "proposal") return route.fulfill({ json: {} });
        if (endpoint === "milestones") return route.fulfill({ json: { milestones: [], throughId: 0 } });
        const held = heldSnapshots.get(id);
        heldSnapshots.delete(id);
        if (held) return held(route);
        const room = rooms.get(id);
        await route.fulfill(room ? { json: room } : { status: 404, json: { error: "Room missing" } });
      } else {
        await route.fulfill({ json: [] });
      }
    }
  });
  await page.routeWebSocket("**/ws?*", (socket: Socket) => {
    const id = new URL(socket.url()).searchParams.get("roomId");
    if (!id) return;
    roomSockets.set(id, socket);
    openRoomSockets.add(socket);
    socket.onClose(() => openRoomSockets.delete(socket));
  });
}

function controls(page: any) {
  const editor = page.getByRole("textbox", { name: "发消息" });
  return {
    editor,
    draft: () => editor.evaluate((input: HTMLElement) =>
      input.querySelector(".cm-placeholder") ? "" : input.querySelector(".cm-line")?.textContent),
    room: (name: string) => page.getByRole("button", { name: new RegExp(`^${name}，`) }),
    message: (value: string) => page.getByText(value, { exact: true }),
    send: () => page.locator(".mh-send").click(),
    image: (name: string) => page.getByRole("button", { name: `预览图片 ${name}`, exact: true }),
    addImage: (name: string) => page.locator('input[type="file"]').setInputFiles({
      name, mimeType: "image/png",
      buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jE/0AAAAASUVORK5CYII=", "base64"),
    }),
  };
}

try {
  const url = server.resolvedUrls.local[0] + "?workspace=" + workspaceId;
  const browser = process.env.MYHARNESS_PLAYWRIGHT_MODULE
    ? await require(process.env.MYHARNESS_PLAYWRIGHT_MODULE).chromium.launch({ executablePath: process.env.MYHARNESS_CHROMIUM_EXECUTABLE })
    : await launchTestBrowser();
  try {
    const options = { viewport: { width: 1000, height: 760 } };
    const page = await browser.newPage(options);
    page.setDefaultTimeout(5000);
    await configure(page);
    const ui = controls(page);
    await page.goto(url);
    await ui.message("Alpha first message").waitFor();
    await ui.editor.fill("Alpha draft");
    await ui.addImage("old.png");
    await ui.editor.press("End");
    await ui.editor.press("Space");
    await ui.editor.pressSequentially("@README");
    await page.getByRole("option", { name: /README\.md/ }).click();
    assert.equal(await ui.draft(), "Alpha draft ");

    const cold = holdSnapshot("b");
    await ui.room("Beta").click();
    await cold.requested;
    assert.equal(await ui.editor.count(), 0);
    assert.equal(await ui.message("Alpha first message").count(), 0);
    cold.release(beta);
    await ui.message("Beta first message").waitFor();
    await ui.editor.fill("Beta draft");

    const warm = holdSnapshot("a");
    const firstFrame = await ui.room("Alpha").evaluate((button: HTMLButtonElement) => {
      button.click();
      return new Promise((resolve) => requestAnimationFrame(() => resolve({
        message: document.querySelector(".room-panel")?.textContent?.includes("Alpha first message"),
        draft: document.querySelector(".mh-composer-input .cm-line")?.textContent,
      })));
    });
    assert.deepEqual(firstFrame, { message: true, draft: "Alpha draft " });
    await warm.requested;
    assert.equal(await ui.draft(), "Alpha draft ");
    await ui.message("Alpha first message").waitFor({ timeout: 300 });
    await ui.image("old.png").waitFor({ timeout: 300 });
    await ui.image("old.png").click();
    await page.getByRole("dialog", { name: "old.png" }).getByRole("img").waitFor();
    await page.getByRole("button", { name: "关闭图片预览" }).click();
    await page.getByRole("button", { name: /移除文件引用 README\.md/ }).waitFor();
    const aSocket = roomSockets.get("a")!;
    append(aSocket, "a", 102, message("a", 102, "Alpha buffered WS"));
    const refreshed = { ...alpha, streamSeq: 101, events: [...alpha.events, message("a", 101, "Alpha refreshed HTTP")] };
    rooms.set("a", refreshed);
    warm.release(refreshed);
    await ui.message("Alpha refreshed HTTP").waitFor();
    await ui.message("Alpha buffered WS").waitFor();

    const stale = holdSnapshot("b");
    await ui.room("Beta").click();
    await stale.requested;
    assert.equal(await ui.draft(), "Beta draft");
    await ui.room("Alpha").click();
    stale.release({ ...beta, events: [message("b", 201, "Stale Beta response")] });
    append(roomSockets.get("a")!, "b", 200, message("b", 200, "Foreign socket frame"));
    assert.equal(await ui.draft(), "Alpha draft ");
    assert.equal(await ui.message("Stale Beta response").count(), 0);
    assert.equal(await ui.message("Foreign socket frame").count(), 0);
    assert.equal(openRoomSockets.size, 1);

    const priorAlpha = holdSnapshot("a");
    await ui.room("Beta").click();
    await ui.room("Alpha").click();
    await priorAlpha.requested;
    append(roomSockets.get("a")!, "a", 300, message("a", 300, "Previous Alpha socket frame"));
    await ui.room("Beta").click();
    const freshAlpha = { ...refreshed, streamSeq: 102, events: [...refreshed.events, message("a", 102, "Latest Alpha visit")] };
    rooms.set("a", freshAlpha);
    await ui.room("Alpha").click();
    await ui.message("Latest Alpha visit").waitFor();
    priorAlpha.release({ ...alpha, streamSeq: 320, events: [message("a", 320, "Previous Alpha response")] });
    assert.equal(await ui.message("Previous Alpha response").count(), 0);
    assert.equal(await ui.message("Previous Alpha socket frame").count(), 0);

    const active = roomSockets.get("a")!;
    const restarted = { ...freshAlpha, streamSeq: 0, liveTurns: [] };
    const restartSnapshot = holdSnapshot("a");
    rooms.set("a", restarted);
    await active.close();
    await restartSnapshot.requested;
    restartSnapshot.release(restarted);
    await page.waitForFunction(() => document.body.textContent?.includes("本地已连接"));
    const afterRestart = roomSockets.get("a")!;
    assert.notEqual(afterRestart, active);
    append(afterRestart, "a", 1, message("a", 103, "Alpha low sequence after restart"));
    append(afterRestart, "a", 1, message("a", 104, "Duplicate low sequence"));
    await ui.message("Alpha low sequence after restart").waitFor();
    assert.equal(await ui.message("Duplicate low sequence").count(), 0);

    const alphaSend = holdPost("a");
    await ui.send();
    const payload = await alphaSend.submitted;
    assert.equal(payload.text, "Alpha draft ");
    assert.deepEqual(payload.fileReferences, [{ source: "repo", path: "README.md" }]);
    assert.equal(payload.attachments?.[0]?.name, "old.png");
    assert(payload.attachments?.[0]?.data);
    await ui.editor.fill("Alpha next draft");
    await ui.addImage("next.png");
    await ui.room("Beta").click();
    assert.equal(await ui.draft(), "Beta draft");
    const betaSend = holdPost("b");
    await ui.send();
    assert.equal((await betaSend.submitted).text, "Beta draft");
    await ui.editor.fill("");
    await ui.editor.fill("Beta draft");
    betaSend.release(202);
    await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>(".mh-send")?.disabled);
    assert.equal(await ui.draft(), "Beta draft");
    await ui.editor.fill("Beta after send");
    alphaSend.release(202);
    await ui.room("Alpha").click();
    assert.equal(await ui.draft(), "Alpha next draft");
    await ui.image("old.png").waitFor({ state: "detached" });
    assert.equal(await page.getByRole("button", { name: /移除文件引用 README\.md/ }).count(), 0);
    await ui.image("next.png").waitFor();
    const failed = holdPost("a");
    await ui.send();
    assert.equal((await failed.submitted).attachments?.[0]?.name, "next.png");
    failed.release(409);
    await ui.message("Fixture rejected message").waitFor();
    assert.equal(await ui.draft(), "Alpha next draft");

    const persisted = await page.evaluate(() => Object.entries(localStorage).filter(([key]) => key.includes("room-draft.")));
    assert.equal(persisted.length, 2);
    assert(persisted.some(([key, value]: [string, string]) => key.endsWith(".a") && JSON.parse(value).text === "Alpha next draft"));
    assert(persisted.every(([, value]: [string, string]) => !value.includes("data:") && !value.includes(".png")));
    const blobUrl = await ui.image("next.png").locator("img").getAttribute("src");
    await ui.room("Beta").click();
    await page.getByRole("button", { name: "房间操作 Alpha" }).click();
    await page.getByRole("menuitem", { name: "删除房间" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "删除房间" }).click();
    await ui.room("Alpha").waitFor({ state: "detached" });
    assert.equal(await page.evaluate(() => localStorage.getItem("myharness.room-draft.a")), null);
    assert.equal(await page.evaluate((url: string) => fetch(url).then(() => true, () => false), blobUrl), false);
    await page.reload();
    await ui.message("Beta first message").waitFor();
    assert.equal(await ui.draft(), "Beta after send");
    for (const { title } of otherRooms) {
      await ui.room(title).click();
      await ui.message(`${title} first message`).waitFor();
    }
    const evicted = holdSnapshot("b");
    await ui.room("Beta").click();
    await evicted.requested;
    assert.equal(await ui.editor.count(), 0);
    evicted.release(beta);
    await ui.message("Beta first message").waitFor();
    assert.equal(await ui.draft(), "Beta after send");

    rooms.set("a", alpha);
    const blocked = await browser.newPage(options);
    await blocked.addInitScript(() => {
      Object.defineProperty(window, "BroadcastChannel", { value: undefined });
      for (const method of ["getItem", "setItem", "removeItem"]) {
        Object.defineProperty(Storage.prototype, method, { value() { throw new Error("Fixture storage disabled"); } });
      }
    });
    await configure(blocked);
    const fallback = controls(blocked);
    await blocked.goto(url + "&room=a");
    await fallback.message("Alpha first message").waitFor();
    await fallback.editor.fill("Alpha storage fallback");
    await fallback.room("Beta").click();
    await fallback.message("Beta first message").waitFor();
    assert.equal(await fallback.draft(), "");
    await fallback.room("Alpha").click();
    assert.equal(await fallback.draft(), "Alpha storage fallback");

    // 冷跳的详情请求可能晚于首屏，还可能携带重连前的旧序号。
    const oldPage = Array.from({ length: 5 }, (_, i) => message("b", i + 1, "Beta history " + (i + 1)));
    const windows: string[] = [];
    await blocked.route("**/room-search?*", (route: Route) => route.fulfill({ json: { hits: [
      { roomId: "b", title: "Beta", snippet: "Beta history 3", eventId: 3, archivedAt: null },
    ] } }));
    await blocked.route("**/rooms/b/events?*", (route: Route) => {
      windows.push(route.request().url());
      return route.fulfill({ json: { room: beta, events: oldPage, hasMoreEvents: false, hasNewerEvents: true } });
    });
    await blocked.getByRole("button", { name: "搜索房间与消息" }).click();
    await blocked.getByRole("searchbox").fill("Beta history");
    const lagged = holdSnapshot("b");
    await blocked.locator(".harness-search-hit").click();
    const oldRow = blocked.locator('#event-3[data-memory-target="true"]');
    await oldRow.waitFor();
    await lagged.requested;
    const top = () => oldRow.evaluate((row: Element) =>
      row.getBoundingClientRect().top - row.closest(".mh-timeline-scroll")!.getBoundingClientRect().top);
    const position = await top();
    const oldSocket = roomSockets.get("b")!;
    const tail = Array.from({ length: 60 }, (_, i) => message("b", i + 20, "Beta tail " + (i + 20)));
    const restartedBeta = { ...beta, events: tail, streamSeq: 0, hasMoreEvents: true };
    rooms.set("b", restartedBeta);
    await oldSocket.close();
    await blocked.waitForFunction(() => document.body.textContent?.includes("重连中"));
    lagged.release({ ...beta, events: [message("b", 200, "Obsolete tail")] });
    await blocked.waitForFunction(() => document.body.textContent?.includes("本地已连接"));
    const newSocket = roomSockets.get("b")!;
    assert.notEqual(newSocket, oldSocket);
    const liveAfterRestart = message("b", 80, "Beta live after restart");
    append(newSocket, "b", 1, liveAfterRestart);
    await blocked.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert(Math.abs(await top() - position) <= 2, "Reconnect displaced the active historical window");
    assert.equal(await fallback.message("Beta live after restart").count(), 0);
    await blocked.getByRole("button", { name: "滚动到底部" }).click();
    await fallback.message("Beta live after restart").waitFor();
    assert.equal(await fallback.message("Obsolete tail").count(), 0);
    await blocked.getByRole("button", { name: "搜索房间与消息" }).click();
    await blocked.getByRole("searchbox").fill("Beta history");
    await blocked.locator(".harness-search-hit").click();
    await oldRow.waitFor();
    await fallback.room("Alpha").click();
    await fallback.message("Alpha first message").waitFor();
    rooms.set("b", { ...restartedBeta, events: [...tail.slice(1), liveAfterRestart], streamSeq: 1 });
    await fallback.room("Beta").click();
    await oldRow.waitFor();
    assert(Math.abs(await top() - position) <= 2, "Returning to the room lost the old anchor");
    assert.deepEqual(windows.map(url => new URL(url).searchParams.get("aroundId")), ["3", "3", "3"]);
    await blocked.getByRole("button", { name: "滚动到底部" }).click();
    await fallback.message("Beta live after restart").waitFor();
    assert.equal(await fallback.message("Obsolete tail").count(), 0);

    const contexts: string[][] = [];
    await blocked.route("**/rooms/b/history-context?*", (route: Route) => {
      contexts.push(new URL(route.request().url()).searchParams.getAll("eventId"));
      return route.fulfill({ json: { answers: [{ cardId: "choose", optionId: "ok" }], undone: [2] } });
    });
    // 旧窗口在断线前还没有结果，答复和撤销在重连时都已翻出新的尾页。
    oldPage[0] = { ...oldPage[0]!, kind: "decision_requested", payload: { id: "choose", kind: "functional",
      question: "确认方案？", options: [{ id: "ok", label: "按此执行" }] } };
    oldPage[1] = { ...oldPage[1]!, kind: "memory.updated", payload: { target: "facts", key: "report", action: "upsert" } };
    async function reopenHistory() {
      await fallback.room("Alpha").click();
      await fallback.message("Alpha first message").waitFor();
      const snapshot = blocked.waitForResponse((res: { url(): string }) => res.url().includes("/rooms/b?includeDiff=false"));
      await blocked.getByRole("button", { name: "搜索房间与消息" }).click();
      await blocked.getByRole("searchbox").fill("Beta history");
      await blocked.locator(".harness-search-hit").click();
      await snapshot;
      await oldRow.waitFor();
      if (!await blocked.getByRole("tab", { name: "记录" }).isVisible()) await blocked.getByRole("button", {name: "打开工作舞台"}).click();
      await blocked.getByRole("tab", {name:"记录"}).click();
      assert.equal(await blocked.locator(".mh-timeline #event-2").count(),0);
      await blocked.locator("#event-2").getByRole("button", { name: "撤销", exact: true }).waitFor();
      await blocked.waitForFunction(() => document.body.textContent?.includes("本地已连接"));
      await blocked.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    }
    await reopenHistory();
    assert.equal(contexts.length, 0, "Opening a fresh historical window should not fetch redundant context");
    const disconnected = roomSockets.get("b")!;
    const newTail = Array.from({ length: 60 }, (_, i) => message("b", i + 160, "Beta gap " + (i + 160)));
    rooms.set("b", { ...restartedBeta, events: newTail });
    const pageCount = windows.length;
    const anchor = await top();
    await disconnected.close();
    await blocked.locator("#event-1").getByText("已拍板", { exact: true }).waitFor();
    await blocked.locator("#event-2").getByText("已撤销", { exact: true }).waitFor();
    await blocked.waitForFunction(() => document.body.textContent?.includes("本地已连接"));
    assert.deepEqual(contexts, [["1", "2"]]);
    assert.equal(windows.length, pageCount, "Reconnecting should only refresh outcomes, never the history bodies");
    assert(Math.abs(await top() - anchor) <= 2, "Refreshing outcomes changed the reading position");
    await blocked.getByRole("button", {name:"收起工作舞台"}).click();
    const newerTail = Array.from({ length: 60 }, (_, i) => message("b", i + 300, "Beta new " + (i + 300)));
    rooms.set("b", { ...restartedBeta, events: newerTail });
    await roomSockets.get("b")!.close();
    await blocked.waitForFunction(() => document.body.textContent?.includes("重连中"));
    await blocked.waitForFunction(() => document.body.textContent?.includes("本地已连接"));
    assert.equal(contexts.length, 1, "Settled history should never be requested again");
    // 补查很慢时，最新快照和实时帧仍可用；返回底部后迟到的结果不能抢回旧窗口。
    await reopenHistory();
    await blocked.getByRole("button", {name:"收起工作舞台"}).click();
    const heldContext = deferred<void>(), releaseContext = deferred<void>();
    await blocked.route("**/rooms/b/history-context?*", async (route: Route) => {
      heldContext.resolve();
      await releaseContext.promise;
      await route.fulfill({ json: { undone: [2] } }).catch(() => {});
    });
    const failingContext = deferred<void>(), fail = deferred<void>();
    await blocked.route("**/rooms/b/history-context?*", async (route: Route) => {
      failingContext.resolve();
      await fail.promise;
      await route.fulfill({ status: 404, json: { error: "Status unavailable" } });
    }, { times: 1 });
    const latestTail = Array.from({ length: 60 }, (_, i) => message("b", i + 440, "Beta latest " + (i + 440)));
    rooms.set("b", { ...restartedBeta, events: latestTail });
    await roomSockets.get("b")!.close();
    await waitForRequest(failingContext.promise, "history context");
    await blocked.waitForFunction(() => document.body.textContent?.includes("本地已连接"));
    fail.resolve();
    await blocked.getByText(/历史状态未同步/).waitFor();
    assert(await oldRow.isVisible(), "A missing outcome must not discard the room");
    await blocked.getByRole("button", { name: "重试", exact: true }).click();
    await waitForRequest(heldContext.promise, "history context retry");
    await blocked.getByRole("button", { name: "滚动到底部" }).click();
    await fallback.message("Beta latest 499").waitFor({ timeout: 2000 });
    await blocked.waitForFunction(() => document.body.textContent?.includes("本地已连接"));
    append(roomSockets.get("b")!, "b", 1, message("b", 500, "Beta newest live frame"));
    await fallback.message("Beta newest live frame").waitFor({ timeout: 2000 });
    releaseContext.resolve();
    await blocked.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await oldRow.count(), 0);
    assert.equal(await fallback.message("Obsolete tail").count(), 0);
    console.log("Room switch browser: cold and warm visits, eviction, HTTP/WS ordering and isolation, daemon reset, missing outcomes, stale context, per-room sends, media, deletion, reload and blocked storage passed.");
  } finally {
    await browser.close();
  }
} finally {
  await new Promise<void>((resolve, reject) => server.httpServer.close((error?: Error) => error ? reject(error) : resolve()));
}
