import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startDaemon } from "../../packages/server/src/index.js";
import { Store, type RoomRecord } from "../../packages/server/src/storage/store.js";
import { launchTestBrowser } from "./fixtures/test-browser.js";

const web = new URL("../../packages/web/", import.meta.url);
const { preview } = await import(createRequire(new URL("package.json", web)).resolve("vite"));
const root = await realpath(await mkdtemp(join(tmpdir(), "astra-reading-")));
let browser: Awaited<ReturnType<typeof launchTestBrowser>> | undefined;
let server: Awaited<ReturnType<typeof startDaemon>> | undefined;
let vite: Awaited<ReturnType<typeof preview>> | undefined;
const out = process.env.MYHARNESS_WORKBENCH_PREVIEW;
const goal = "为什么同一份报表，第二次导出时会少两条记录？";
const body = [
  "## 问题出在翻页时的排序",
  "同一秒内写入的两条记录，创建时间相同。第二次查询时，它们的相对顺序可能改变，就会出现重复和遗漏。",
  "**先固定顺序，再检查每一页。** 保留原来的时间倒序，用唯一的 `record_id` 决定先后。这样既能保留阅读顺序，也方便核对每一条记录。",
  "```sql\nSELECT record_id, created_at\nFROM reports\nORDER BY created_at DESC, record_id DESC;\n```",
  "### 验证范围",
  "固定 60 条数据，逐一比对 3 页的 ID。导出期间新增记录的情况仍需单独验证。",
].join("\n\n");
try {
  await promisify(execFile)("git", ["init", "--initial-branch=main", "--template="], { cwd: root });
  const store = new Store(join(root, "data.sqlite"));
  let reportsLastActivityId = 0;
  let historyLastActivityId = 0;
  const now = Date.now();
  const room: RoomRecord = {
    id: "reports", workspaceId: "sample", title: "导出报表漏数", status: "idle", createdAt: now, updatedAt: now,
    taskState: { roomId: "reports", mandateEpoch: 1, inboxGroup: "idle", team: { astraRoleId: "astra", maxConcurrency: 2, subagentRoleIds: [] } }
  };
  try {
    store.workspaces.putWorkspace({ id: "sample", name: "数据工作区", defaultBranch: "main", repoRoot: root, createdAt: now });
    store.roles.putRole({
id: "astra", handle: "astra", displayName: "Astra", rolePrompt: "", profileVersion: 1, defaultAccess: "discuss",
      acpCommand: process.execPath, acpArgs: []
});
    for (const [id, title] of [["trend", "每周趋势核对"], ["history", "复核查询性能"], ["revision", "整理版本计划"]]) {
      const item = { ...room, id: id!, title: title!, taskState: { ...room.taskState, roomId: id! } };
      store.rooms.createRoom(item);
      if (id === "history") for (let n = 0; n < 26; n++) {
        store.roomEvents.appendEvent(item, { kind: "human_message", actorId: "operator", actorType: "human", contentText: "第 " + n + " 轮复核" });
        store.roomEvents.appendEvent(item, {
kind: "agent_message", actorId: "astra", actorType: "agent",
          contentText: "第 " + n + " 轮检查记录。" + ("读取原文，保留阅读位置。".repeat(11)), payload: { sideDiscussion: true, stopReason: "end_turn" }
});
      }
    }
    store.rooms.createRoom(room);
    const input = store.roomEvents.appendEvent(room, {
kind: "human_message", actorId: "operator", actorType: "human", contentText: goal,
      payload: { recipientRoleId: "astra", directAccess: "edit" }
});
    store.roomEvents.appendEvent(room, {
kind: "test_result", actorType: "system", actorId: "daemon", contentText: "仅在工作面板出现的验证记录",
      payload: { code: 0, command: { command: "node", args: ["--test"] }, output: "固定样本校验通过。" }
});
    store.roomEvents.appendEvent(room, {
kind: "agent_message", actorId: "astra", actorType: "agent", contentText: body, payload: {
        requestEventId: input.id, sideDiscussion: true, stopReason: "end_turn", durationMs: 1100, leadReply: true,
        activity: { thought: "仅在工作面板出现的处理说明", tool: [], toolCount: 1, toolActivity: [] },
        timing: { firstTextMs: 930, acquiredMs: 0, initializedMs: 170, configuredMs: 350, submittedMs: 380, firstActivityMs: 420 },
      }
});
    const listedRooms = store.rooms.listRooms("sample");
    reportsLastActivityId = listedRooms.find(({ id }) => id === "reports")?.lastActivityId ?? 0;
    historyLastActivityId = listedRooms.find(({ id }) => id === "history")?.lastActivityId ?? 0;
  } finally { store.close(); }
  assert(reportsLastActivityId > 0 && historyLastActivityId > 0);
  server = await startDaemon(root, 0);
  const proxy = { target: server.url, changeOrigin: true, headers: { origin: server.url } };
  vite = await preview({
root: fileURLToPath(web), configFile: false,
    preview: { host: "127.0.0.1", port: 0, proxy: { "/api": proxy, "/ws": { ...proxy, ws: true } } }
});
  browser = await launchTestBrowser();
  const page = await browser.newPage({ viewport: { width: 1480, height: 1070 } });
  page.setDefaultTimeout(8000);
  const errors: string[] = [], sent: Array<{ method: string; path: string; body: unknown }> = [];
  page.on("pageerror", err => errors.push(err.message));
  page.on("request", request => {
    if (request.method() === "GET") return;
    const url = new URL(request.url());
    const raw = request.postData();
    let body: unknown = raw;
    if (raw) {
      try { body = JSON.parse(raw); } catch { body = raw; }
    }
    sent.push({ method: request.method(), path: url.pathname + url.search, body });
  });
  await page.addInitScript(() => { if (!localStorage.getItem("myharness.theme")) localStorage.setItem("myharness.theme", "light"); });
  await page.goto(vite.resolvedUrls.local[0] + "?workspace=sample&room=reports");
  const talk = page.locator(".room-panel"), stage = page.getByRole("complementary", { name: "活体工作舞台" });
  const transcript = page.getByRole("region", { name: "房间消息" });
  const answer = transcript.locator(".mh-answer > .mh-message-markdown");
  const editor = page.getByRole("textbox", { name: "发消息" });
  const keyboard = page.keyboard;
  const capture = async (name: string) => {
    if (!out) return;
    await mkdir(out, { recursive: true });
    await page.screenshot({ path: join(out, name + ".png"), animations: "disabled" });
  };
  const settle = () => page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  const face = () => answer.locator("p").first().evaluate(p => getComputedStyle(p).fontFamily);
  const openSettings = async () => {
    await talk.getByRole("button", { name: "字体与阅读" }).click();
    const dialog = page.getByRole("dialog", { name: "字体与阅读" });
    await dialog.waitFor();
    return dialog;
  };
  const setType = async (label: string, option: string) => page.getByRole("group", { name: label, exact: true }).getByRole("button", { name: option, exact: true }).click();
  const done = () => page.getByRole("button", { name: "完成", exact: true }).click();
  const sides = async (right: boolean) => {
    await settle();
    const a = (await talk.boundingBox())!, b = (await stage.boundingBox())!;
    assert(right ? b.x + b.width <= a.x + 1 : a.x + a.width <= b.x + 1, JSON.stringify({ a, b, right }));
    assert(a.width >= 338 && b.width >= 338);
    assert(Math.max(a.x + a.width, b.x + b.width) <= page.viewportSize()!.width + 1);
  };
  await editor.waitFor(); await answer.getByText("问题出在翻页时的排序").waitFor();
  assert(!((await transcript.innerText()).includes("仅在工作面板")));
  assert.equal(await transcript.locator(".mh-rail,.mh-handoff,.mh-evidence,.mh-response-timing,.mh-decision").count(), 0);
  await sides(false);
  await page.mouse.move(2, 2);
  assert.equal(await page.locator("html").getAttribute("data-reading"), "mono");
  assert.match(await face(), /ui-monospace/u);
  const timing = stage.getByRole("region", { name: "最近一轮" });
  for (const label of ["准备 380 ms", "等待首段 550 ms", "首段后 550 ms", "930 ms", "1.5 秒"]) {
    await timing.getByText(label, { exact: true }).waitFor();
  }
  assert.equal(await talk.locator(".mh-reply-time").count(), 0);
  const paneHeaders = await page.locator(".mh-talk-heading, .mh-inspector-bar").evaluateAll(bars =>
    bars.map(bar => [bar.getBoundingClientRect().top, bar.getBoundingClientRect().height]));
  assert.equal(paneHeaders.length, 2);
  assert.deepEqual(paneHeaders[0], paneHeaders[1]);
  const input = await talk.locator(".mh-composer").boundingBox();
  assert(input && input.height <= 110, "Desktop single-line composer should keep room for the transcript");
  await capture("reading-mono");
  const fonts = [await face()];
  for (const [label, key] of [["宋体", "serif"], ["黑体", "sans"]] as const) {
    await openSettings();
    await setType("正文字体", label);
    if (key === "serif") await capture("appearance");
    await done(); await settle();
    fonts.push(await face());
    await capture("reading-" + key);
  }
  assert.equal(new Set(fonts).size, 3);
  await openSettings(); await setType("正文字体", "宋体"); await setType("正文字号", "18");
  await setType("代码字号", "16"); await setType("阅读宽度", "聚焦"); await done();
  await page.reload(); await editor.waitFor();
  assert.equal(await face(), fonts[1]);
  assert.equal(await answer.evaluate(e => getComputedStyle(e).fontSize), "18px");
  assert.equal(await answer.locator("pre").evaluate(e => getComputedStyle(e).fontSize), "16px");
  assert((await answer.boundingBox())!.width <= 620);
  await openSettings(); await page.getByRole("button", { name: "恢复默认" }).click(); await done();
  assert.equal(await face(), fonts[0]);
  const draft = "这份未发送的草稿要保留。";
  await editor.fill(draft);
  const swap = page.locator(".mh-chat-dock");
  const drag = async (toRight: boolean) => {
    const from = (await swap.boundingBox())!, to = (await stage.boundingBox())!;
    await page.mouse.move(from.x + 12, from.y + 10); await page.mouse.down();
    await page.mouse.move(to.x + to.width * .5, to.y + to.height * .32, { steps: 10 });
    await page.locator('.mh-chat-dock[data-drag="over"]').waitFor();
    if (toRight) await capture("drag-target");
    await page.mouse.up(); await sides(toRight);
    assert((await editor.innerText()).includes(draft));
  };
  await drag(true);
  const grip = page.getByRole("separator", { name: "调整对话宽度" });
  const width = Number(await grip.getAttribute("aria-valuenow"));
  await grip.focus(); await keyboard.press("Shift+ArrowLeft");
  assert.equal(Number(await grip.getAttribute("aria-valuenow")), width + 48);
  await page.reload(); await editor.waitFor(); await sides(true);
  assert.equal(Number(await grip.getAttribute("aria-valuenow")), width + 48);
  await stage.getByRole("tab", { name: "记录" }).click();
  await stage.locator(".mh-response-timing").waitFor();
  assert.equal(await talk.locator(".mh-response-timing").count(), 0);
  await capture("chat-right");
  await drag(false);
  await swap.focus(); await keyboard.press("ArrowRight"); await sides(true);
  await swap.click(); await sides(false);
  assert((await editor.innerText()).includes(draft));
  await stage.getByRole("tab", { name: "进展" }).click();
  await page.getByRole("button", { name: "外观主题" }).click();
  await page.getByRole("menuitemradio", { name: "深色" }).click();
  await settle(); await capture("reading-dark");
  await swap.click();
  for (const width of [1051, 1050, 900, 820, 540, 390, 320]) {
    await page.setViewportSize({ width, height: 844 }); await settle();
    if (width > 1050) await sides(true);
    else {
      await swap.waitFor({ state: "hidden" });
      await stage.waitFor({ state: "hidden" });
      await talk.getByRole("button", { name: "字体与阅读" }).waitFor();
      const directory = await talk.getByRole("button", { name: "对话目录" }).boundingBox();
      const flow = await transcript.boundingBox();
      assert(directory && flow && directory.y + directory.height <= flow.y, "Directory covers the conversation at " + width);
    }
    for (const selector of [".room-header", ".mh-talk-heading", ".mh-timeline-scroll", ".mh-composer"]) {
      assert(await page.locator(selector).evaluate(e => e.scrollWidth <= e.clientWidth + 1), selector + " overflows at " + width);
    }
    const tools = await talk.locator(".mh-composer-controls > .icon-button").evaluateAll(buttons =>
      buttons.map(button => button.getBoundingClientRect().top));
    assert(tools.length >= 3 && new Set(tools).size === 1, "Composer tools have split across rows at " + width);
    if (width === 390) await capture("reading-mobile");
    if (width === 320) {
      await openSettings(); await done();
      await page.getByRole("button", { name: "切换工作区导航" }).click();
      await page.getByRole("navigation", { name: "工作台工具" }).getByRole("button", { name: "个人指令" }).waitFor();
      await page.getByRole("button", { name: "切换工作区导航" }).click();
      assert((await editor.innerText()).includes(draft));
    }
  }
  await page.setViewportSize({ width: 1480, height: 1024 }); await sides(true);
  await page.getByRole("button", { name: /^复核查询性能，/ }).click();
  const long = transcript.getByText(/^第 25 轮检查记录/u);
  await long.waitFor();
  const reading = transcript.locator(".mh-timeline-scroll");
  await reading.evaluate(el => { el.scrollTop = el.scrollHeight / 2; });
  const position = () => reading.evaluate(async el => {
    for (let n = 0; n < 8; n++)await new Promise(requestAnimationFrame);
    const top = el.getBoundingClientRect().top;
    const row = Array.from(el.querySelectorAll<HTMLElement>("[data-timeline-row]")).find(item => item.getBoundingClientRect().bottom > top)!;
    return { id: row.dataset.timelineRow, offset: row.getBoundingClientRect().top - top };
  });
  const anchor = await position();
  const checkAnchor = async () => {
    const after = await position();
    assert.equal(after.id, anchor.id);
    assert(Math.abs(after.offset - anchor.offset) <= 2, JSON.stringify({ anchor, after }));
  };
  await swap.click(); await sides(false); await checkAnchor();
  await openSettings(); await setType("正文字号", "18"); await done(); await checkAnchor();
  await swap.click(); await sides(true); await checkAnchor();
  console.log("Reading anchor held across font changes and docking", anchor);
  assert.deepEqual(errors, []);
  assert.deepEqual(sent, [
    { method: "PATCH", path: "/api/operator-state", body: { readActivity: { reports: reportsLastActivityId } } },
    { method: "PATCH", path: "/api/operator-state", body: { readActivity: { history: historyLastActivityId } } },
  ]);
  const savedOperatorState = await page.evaluate(async () => {
    const response = await fetch("/api/operator-state");
    return { status: response.status, body: await response.json() };
  });
  assert.equal(savedOperatorState.status, 200);
  assert.deepEqual(savedOperatorState.body.readActivity, {
    reports: reportsLastActivityId,
    history: historyLastActivityId,
  });
  console.log("PASS three fonts, code size, reading width, reset and persistence, drag both ways, keyboard, stored width, mobile, no message sent, only two read-activity PATCHes.");
} finally {
  await browser?.close(); await vite?.close(); await server?.close(); await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
