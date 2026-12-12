import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const { chromium } = createRequire(import.meta.url)(process.env.MYHARNESS_PLAYWRIGHT_MODULE ?? "playwright");
const root = fileURLToPath(new URL("../../packages/web/", import.meta.url));
const requireWeb = createRequire(new URL("../../packages/web/package.json", import.meta.url));
const { preview } = await import(requireWeb.resolve("vite"));
const web = await preview({ root, configFile: false, preview: { host: "127.0.0.1", port: 0 } });
let browser;

try {
  browser = await chromium.launch({ executablePath: process.env.MYHARNESS_CHROMIUM_EXECUTABLE });
  const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.addInitScript(() => {
    const test = window.notificationTest = { permission: "granted", visible: true, toasts: [], sounds: 0 };
    Object.defineProperty(document, "visibilityState", { get: () => test.visible ? "visible" : "hidden" });
    window.Notification = class {
      static get permission() { return test.permission; }
      static async requestPermission() { return test.permission = "denied"; }
      constructor(title, options) { Object.assign(this, { title, options }); test.toasts.push(this); }
      close() { this.onclose?.(); }
    };
    const createOscillator = AudioContext.prototype.createOscillator;
    AudioContext.prototype.createOscillator = function () {
      test.sounds++;
      return createOscillator.call(this);
    };
  });

  const summary = (id, workspaceId, title, lastActivityId = 0) => ({
    id, workspaceId, title, status: "idle", createdAt: 1, updatedAt: 1, lastActivityId,
    taskState: { roomId: id, mandateEpoch: 0, inboxGroup: "idle" },
  });
  const front = summary("a", "primary", "Front A");
  const back = summary("b", "primary", "Background B", 25);
  const other = summary("c", "other", "Cross-workspace C");
  const responses = new Map([
    ["/api/runtime", { newFlow: 8 }],
    ["/api/workspaces", [
      { id: "primary", name: "Primary", defaultBranch: "main", repoRoot: "/primary" },
      { id: "other", name: "Other", defaultBranch: "main", repoRoot: "/other" },
    ]],
    ["/api/workspaces/primary/rooms", [front, back]],
    ["/api/workspaces/other/rooms", [other]],
    ["/api/roles", []],
    ["/api/roles/presets", []],
    ...[front, back, other].map((room) => ["/api/rooms/" + room.id,
      { ...room, events: [], liveTurns: [], streamSeq: 0, queue: [], sessions: [], activeRoleIds: [] }]),
  ]);
  await page.route("**/api/**", (route) => {
    const pathname = new URL(route.request().url()).pathname;
    return route.fulfill({ json: responses.get(pathname) });
  });
  const aggregate = [];
  const roomConnections = [];
  await page.routeWebSocket(/\/ws\?/, (route) => {
    const query = new URL(route.url()).searchParams;
    if (query.get("workspaceActivity") === "all") aggregate.push(route);
    else roomConnections.push(query.get("roomId"));
  });

  const waitForHeading = (title) => page.getByRole("heading", { level: 1, name: title }).waitFor();
  const waitForTitle = (title) => page.waitForFunction((expected) => document.title === expected, title);
  const waitForSocket = async (count) => {
    const deadline = Date.now() + 8000;
    while (aggregate.length < count) {
      assert(Date.now() < deadline, "Timed out waiting for aggregate connection " + count);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  function frame(room, seq, lastActivityId, notice, status = "idle", inboxGroup = "idle") {
    aggregate.at(-1).send(JSON.stringify({
      type: "workspace.room_activity", roomId: room.id, seq, ts: seq + 1,
      payload: { workspaceId: room.workspaceId, title: room.title, status, inboxGroup,
        updatedAt: seq + 1, lastActivityId, notice },
    }));
  }
  async function counts(desktop, sound) {
    assert.deepEqual(await page.evaluate(() => [window.notificationTest.toasts.length, window.notificationTest.sounds]), [desktop, sound]);
  }
  const changeVisibility = (value) => page.evaluate((visible) => {
    window.notificationTest.visible = visible;
    document.dispatchEvent(new Event("visibilitychange"));
  }, value);

  await page.goto(web.resolvedUrls.local[0] + "?workspace=primary&room=a");
  await waitForHeading(front.title);
  await waitForTitle("Front A · Strata");
  await waitForSocket(1);
  assert.deepEqual(roomConnections, ["a"]);
  await counts(0, 0);
  frame(back, 1, undefined, undefined, "awaiting_approval", "decision");
  frame(back, 2, 26, "approval", "awaiting_approval", "decision");
  await page.getByText("等待你拍板").waitFor();
  await waitForTitle("(1) Front A · Strata");
  await counts(1, 0);

  frame(back, 2, 26, "approval");
  aggregate[0].close();
  await waitForSocket(2);
  frame(back, 1, undefined, undefined, "awaiting_approval", "decision");
  frame(back, 2, 26, "approval", "awaiting_approval", "decision");
  await page.getByRole("heading", { level: 1, name: front.title }).click();
  frame(back, 3, 27, undefined, "auditing", "running");
  frame(back, 4, 28, "delivery", "idle", "merge");
  await page.getByText("任务已通过终审，等待合入").waitFor();
  await counts(2, 1);
  await page.evaluate(() => window.notificationTest.toasts.at(-1).onclick());
  await waitForHeading(back.title);
  await waitForTitle("Background B · Strata");
  assert.deepEqual(roomConnections, ["a", "b"]);

  frame(back, 5, 29, "failure", "paused", "decision");
  await page.getByRole("button", { name: /Background B，已暂停/u }).waitFor();
  await counts(2, 1);
  await changeVisibility(false);
  frame(back, 6, 30, "failure", "paused", "decision");
  await waitForTitle("(1) Background B · Strata");
  await counts(3, 2);
  await changeVisibility(true);
  await waitForTitle("Background B · Strata");

  const more = page.getByRole("button", { name: "更多房间操作" });
  await more.click();
  await page.getByRole("menuitem", { name: "静音通知声音" }).click();
  await page.keyboard.press("Escape");
  frame(other, 1, 31, "delivery", "idle", "merge");
  await page.getByText("任务已通过终审，等待合入").waitFor();
  await counts(4, 2);
  await page.getByRole("button", { name: "关闭房间通知" }).click();
  await waitForTitle("Background B · Strata");
  await page.evaluate(() => {
    window.notificationTest.permission = "default";
    window.dispatchEvent(new Event("focus"));
  });
  await more.click();
  await page.getByRole("menuitem", { name: "启用桌面通知" }).click();
  await page.getByRole("menuitem", { name: "浏览器已禁止桌面通知" }).waitFor();
  await page.keyboard.press("Escape");
  frame(other, 2, 32, "failure", "paused", "decision");
  await page.getByText("任务遇到异常，等待处理").waitFor();
  await waitForTitle("(1) Background B · Strata");
  await counts(4, 2);
  await page.getByRole("button", { name: "打开房间" }).click();
  await waitForHeading(other.title);
  await waitForTitle("Cross-workspace C · Strata");
  assert.equal(new URL(page.url()).searchParams.get("workspace"), "other");
  assert.deepEqual(roomConnections, ["a", "b", "c"]);
  assert.equal(aggregate.length, 2);
  assert.deepEqual(pageErrors, []);
  console.log("Chromium room notifications: first load, foreground, hidden, duplicate/reconnect, jump, mute and denied permission passed");
} finally {
  await browser?.close();
  await new Promise((resolve, reject) => web.httpServer.close((error) => error ? reject(error) : resolve()));
}
