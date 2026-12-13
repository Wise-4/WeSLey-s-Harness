import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { MessageDraft, RoomDetail, RoomEvent } from "../../packages/web/src/types.js";

// Uses an installed Playwright and its Chromium. Set MYHARNESS_PLAYWRIGHT_MODULE for an external installation.
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.MYHARNESS_PLAYWRIGHT_MODULE ?? "playwright");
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
  const browser = await chromium.launch({ executablePath: process.env.MYHARNESS_CHROMIUM_EXECUTABLE });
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
    console.log("Room switch browser: cold and warm visits, eviction, HTTP/WS ordering and isolation, daemon reset, per-room sends, media, deletion, reload and blocked storage passed.");
  } finally {
    await browser.close();
  }
} finally {
  await new Promise<void>((resolve, reject) => server.httpServer.close((error?: Error) => error ? reject(error) : resolve()));
}
