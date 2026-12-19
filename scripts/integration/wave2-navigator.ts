import { launchTestBrowser } from "./fixtures/test-browser.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { ExecutionNode, RoomHistoryPage, RoomMilestone } from "../../packages/shared/src/index.js";
import { RoomRuntime } from "../../packages/server/src/runtime/room-runtime.js";
import { Store, type RoomEvent, type RoomEventInput, type RoomRecord } from "../../packages/server/src/storage/store.js";
import { startHttpServer } from "../../packages/server/src/transport/http-server.js";
import { McpBridge } from "../../packages/server/src/transport/mcp-bridge.js";

const webPackage = new URL("../../packages/web/", import.meta.url);
const { preview } = await import(createRequire(new URL("package.json", webPackage)).resolve("vite"));
const git = promisify(execFile);
const workspaceId = "navigator-workspace";
const rounds = 170;
const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-wave2-navigator-")));
const store = new Store(join(root, "data.sqlite"));
const runtime = new RoomRuntime(store, root, new McpBridge());
let http: Awaited<ReturnType<typeof startHttpServer>> | undefined;
let vite: Awaited<ReturnType<typeof preview>> | undefined;
let browser: Awaited<ReturnType<typeof launchTestBrowser>> | undefined;

type Index = { milestones: RoomMilestone[]; throughId: number };
const path = (room: RoomRecord) => `/api/rooms/${room.id}`;
const label = (round: number) => `第 ${round} 轮提问`;
const nodes: ExecutionNode[] = ["A", "B"].map((name) => ({
  id: `worker-${name}`, tier: "subagent", roleId: "worker", status: "completed",
  summary: `并行任务 ${name} 唯一摘要`, startedAt: 1, endedAt: 5,
}));

function createRoom(id: string, title: string) {
  const room: RoomRecord = { id, title, workspaceId, status: "idle", createdAt: Date.now(), updatedAt: Date.now(),
    taskState: { roomId: id, mandateEpoch: rounds, inboxGroup: "idle",
      team: { neonRoleId: "neon", astraRoleId: "astra", subagentRoleIds: ["worker"], maxConcurrency: 10 },
      organization: { nodes, request: "导航验收", revisionCount: 0, phase: "done" } } };
  store.rooms.createRoom(room);
  return room;
}

function record(room: RoomRecord, kind: RoomEventInput["kind"], contentText: string, mandateEpoch: number,
  payload?: unknown, actorId = "system") {
  const actorType = actorId === "system" ? "system" : actorId === "operator" ? "human" : "agent";
  return store.roomEvents.appendEvent(room, { kind, actorType, actorId, contentText, mandateEpoch, payload });
}

async function api<T>(url: string, expected = 200): Promise<T> {
  const response = await fetch(http!.url + url, { signal: AbortSignal.timeout(5000) });
  const body = await response.text();
  assert.equal(response.status, expected, `${url}: ${body}`);
  return JSON.parse(body) as T;
}

try {
  await git("git", ["init", "--initial-branch=main", "--template="], { cwd: root });
  store.workspaces.putWorkspace({ id: workspaceId, name: "导航工作区", repoRoot: root, defaultBranch: "main", createdAt: 1 });
  for (const role of ["neon", "astra", "worker"]) {
    store.roles.putRole({ id: role, handle: role, displayName: role, rolePrompt: "", acpCommand: process.execPath,
      acpArgs: [], profileVersion: 1, defaultAccess: "discuss" });
  }
  const room = createRoom("navigation", "长对话");
  const other = createRoom("other", "另一个房间");
  const requests: RoomEvent[] = [];
  const card = { id: "first-decision", kind: "functional", question: "早期拍板问题", options: [{ id: "yes", label: "已选方案" }] };
  const duplicate = "交付摘要唯一正文";
  let approval!: RoomEvent;
  let update!: RoomEvent;
  let otherEvent!: RoomEvent;
  let incident!: RoomEvent;
  let brief!: RoomEvent;
  let oldWorker!: RoomEvent;
  const historyPayload = "TOOL_PAYLOAD_NOT_IN_INDEX".repeat(100);
  store.transaction(() => {
    for (let round = 1; round <= rounds; round++) {
      const request = record(room, "human_message", `${label(round)}\n正文不进入目录`, round, undefined, "operator");
      requests.push(request);
      if (round === 1) {
        approval = record(room, "decision_requested", "", round, card);
        otherEvent = record(other, "human_message", "另一个房间的消息", rounds, undefined, "operator");
        update = record(room, "memory.updated", "写入项目事实", round,
          { target: "facts", entryId: "history", section: "验证", key: "history", reason: "核对旧记录" }, "astra");
        oldWorker = record(room, "agent_message", "早期子任务历史正文", round,
          { instanceId: "old-worker", requestEventId: request.id, stopReason: "end_turn" }, "worker");
      }
      // 结果落在旧窗口和实时尾页之间，不能依赖这两页恰好包含结果。
      if (round === 29) record(room, "human_message", "已选方案", round, { cardId: card.id, optionId: "yes" }, "operator");
      if (round === 42) record(room, "memory.undone", "撤销记录", round, { eventId: update.id, target: "facts", entryId: "history" });
      if (round === 53) incident = record(room, "paused", "中段真实异常", round);
      if (round === 101) brief = record(room, "briefing", "", round, { summary: "中段交付简报", files: [], verification: historyPayload });
      for (let step = 1; step <= 2; step++) {
        record(room, "test_result", "测试通过", round, { code: 0, output: historyPayload });
      }
    }
  });
  const latest = requests.at(-1)!;
  room.taskState.taskSourceEventId = latest.id;
  store.rooms.updateRoom(room);
  for (const node of nodes) {
    record(room, "agent_message", `内部过程 ${node.id}`, rounds,
      { instanceId: node.id, requestEventId: latest.id, stopReason: "end_turn" }, "worker");
    if (node === nodes[0]) record(room, "agent_message", "中途旁聊", rounds, { sideDiscussion: true, stopReason: "end_turn" }, "worker");
  }
  record(room, "agent_message", "同角色直聊应显示", rounds, { sideDiscussion: true, stopReason: "end_turn" }, "worker");
  record(room, "agent_message", duplicate, rounds, { requestEventId: latest.id, stopReason: "end_turn" }, "neon");
  record(room, "briefing", duplicate, rounds, { summary: duplicate, files: ["test.ts"], verification: "ok" });

  http = await startHttpServer(runtime, async () => assert.fail("Unexpected MCP request in navigation fixture"));
  const snapshot = await api<{ events: RoomEvent[]; hasMoreEvents: boolean }>(path(room));
  assert.equal(snapshot.events.length, 60);
  assert(snapshot.hasMoreEvents && snapshot.events[0]!.id > brief.id);
  const index = await api<Index>(path(room) + "/milestones");
  assert.equal(index.milestones.length, rounds + 4);
  assert.deepEqual(index.milestones.filter(({ kind }) => kind === "human_message").map(({ id }) => id), requests.map(({ id }) => id));
  assert.deepEqual(index.milestones.filter(({ kind }) => ["paused", "briefing", "decision_requested"].includes(kind))
    .slice(0, 3).map(({ id, summary }) => [id, summary]),
  [[approval.id, card.question], [incident.id, "中段真实异常"], [brief.id, "中段交付简报"]]);
  assert(index.milestones.every((item, offset) => item.summary.length <= 160 &&
    Object.keys(item).length === 4 && (!offset || item.id > index.milestones[offset - 1]!.id)));
  assert(!JSON.stringify(index).includes("TOOL_PAYLOAD_NOT_IN_INDEX") && !JSON.stringify(index).includes("正文不进入目录"));
  assert.deepEqual(await api<Index>(path(room) + `/milestones?afterId=${index.throughId}`),
    { milestones: [], throughId: index.throughId });
  assert.deepEqual((await api<Index>(path(other) + "/milestones")).milestones.map(({ id }) => id), [otherEvent.id]);
  await api("/api/rooms/missing/milestones", 404);
  await api(path(room) + "/milestones?afterId=-1", 400);
  await api(path(room) + "/events?limit=101", 400);
  const history = (query: string, expected = 200) => api<RoomHistoryPage>(path(room) + "/events?" + query, expected);
  for (const bad of ["aroundId=-1", "afterId=0", "beforeId=1&aroundId=1", "aroundId=1&afterId=2", "afterId=1&afterId=2"]) {
    await history(bad, 400);
  }
  await history(`aroundId=${otherEvent.id}`, 404);
  await history(`aroundId=${index.throughId + 1}`, 404);
  const early = await history(`aroundId=${approval.id}&limit=3`);
  assert.deepEqual(early.events.map(e => e.id), [requests[0]!.id, approval.id, update.id]);
  assert(!early.hasMoreEvents && early.hasNewerEvents);
  assert.deepEqual(early.historyContext, { answers: [{ cardId: card.id, optionId: "yes" }], undone: [update.id] });
  const contextPath = path(room) + "/history-context";
  assert.deepEqual(await api(contextPath + `?eventId=${approval.id}&eventId=${update.id}`), early.historyContext);
  assert.deepEqual(await api(contextPath + `?eventId=${update.id}`), { undone: [update.id] });
  await api(contextPath, 400);
  await api(contextPath + "?eventId=0", 400);
  await api(contextPath + `?eventId=${approval.id}&eventId=${approval.id}`, 400);
  await api(contextPath + "?" + Array.from({ length: 101 }, (_, i) => "eventId=" + (i + 1)).join("&"), 400);
  await api(contextPath + `?eventId=${oldWorker.id}`, 404);
  await api(path(other) + `/history-context?eventId=${approval.id}`, 404);
  await api(contextPath + `?eventId=${update.id}&eventId=${otherEvent.id}`, 404);
  const forward = await history(`afterId=${update.id}&limit=2`);
  assert.deepEqual(forward.events.map(e => e.seq), [4, 5]);
  assert(forward.hasNewerEvents);
  const last = await history(`afterId=${index.throughId}`);
  assert(!last.hasNewerEvents && !last.events.length);
  const middle = await history(`aroundId=${incident.id}&limit=5`);
  assert(middle.hasMoreEvents && middle.hasNewerEvents);
  assert.deepEqual(middle.events.map(e => e.seq), [-2, -1, 0, 1, 2].map(offset => incident.seq + offset));
  let before = snapshot.events[0]!.id;
  let pages = 0;
  for (;;) {
    const page = await api<{ events: RoomEvent[]; hasMoreEvents: boolean }>(path(room) + `/events?beforeId=${before}&limit=100`);
    assert(page.events.at(-1)!.id < before);
    before = page.events[0]!.id;
    pages++;
    if (!page.hasMoreEvents) break;
  }
  assert.equal(before, requests[0]!.id);
  assert(pages >= 4);
  console.log(`HTTP/SQLite: ${index.milestones.length} landmarks across ${rounds} turns; ${pages} history pages; cursors, projection and room isolation passed.`);

  const target = { target: http.url, changeOrigin: true, headers: { origin: http.url } };
  vite = await preview({
    root: fileURLToPath(webPackage), configFile: false,
    preview: { host: "127.0.0.1", port: 0, proxy: { "/api": target, "/ws": { ...target, ws: true } } },
  });
  browser = await launchTestBrowser();
  const page = await browser.newPage({ reducedMotion: "no-preference", viewport: { width: 1366, height: 850 } });
  page.setDefaultTimeout(8000);
  const url = vite.resolvedUrls!.local[0];
  const historyCalls: string[] = [];
  page.on("request", (request: { url(): string }) => {
    if (new URL(request.url()).pathname === path(room) + "/events") historyCalls.push(request.url());
  });
  await page.addInitScript(({ workspaceId, roomId }: { workspaceId: string; roomId: string }) => {
    if (!localStorage.getItem("myharness.selection")) localStorage.setItem("myharness.selection", JSON.stringify({ workspaceId, roomId }));
  }, { workspaceId, roomId: room.id });
  await page.goto(url);
  const timeline = page.locator(".mh-timeline");
  const directory = page.getByRole("button", { name: "对话目录", exact: true });
  const list = page.getByRole("listbox", { name: "对话定位点" });
  const article = (id: number) => page.locator(`#event-${id}`);
  const activePoint = () => page.locator('.mh-navigator-mark[aria-current="location"]');
  const operatorMessage = (text: string) => timeline.getByText(text, { exact: true });
  async function focused(id: number) {
    await article(id).and(page.locator('[data-memory-target="true"]')).waitFor();
    await page.waitForFunction((eventId: number) => {
      const element = document.getElementById(`event-${eventId}`);
      const event = element?.getBoundingClientRect();
      const view = element?.closest(".mh-timeline-scroll, .mh-inspector-scroll")?.getBoundingClientRect();
      return !!event && !!view && event.top < view.bottom && event.bottom > view.top;
    }, id);
  }
  async function offset(id: number): Promise<number> {
    return article(id).evaluate(async (element: HTMLElement) => {
      let previous = NaN;
      let stable = 0;
      for (let frame = 0; frame < 60 && stable < 4; frame++) {
        await new Promise(requestAnimationFrame);
        const current = element.getBoundingClientRect().top;
        stable = current === previous ? stable + 1 : 0;
        previous = current;
      }
      if (stable < 4) throw new Error("Target did not settle");
      return element.getBoundingClientRect().top - document.querySelector(".mh-timeline-scroll")!.getBoundingClientRect().top;
    });
  }
  async function choose(id: number, summary: string) {
    const indexPosition = index.milestones.findIndex((item) => item.id === id);
    assert(indexPosition >= 0);
    await list.evaluate((element: HTMLElement, row: number) => { element.scrollTop = row * 40; }, indexPosition);
    await list.getByRole("option").filter({ hasText: summary }).click();
    await focused(id);
  }
  await directory.waitFor();
  assert.equal(await timeline.getAttribute("data-display"), "briefing");
  assert.equal(await operatorMessage(duplicate).count(), 1);
  await operatorMessage("同角色直聊应显示").waitFor();
  assert.equal(await operatorMessage("内部过程 worker-A").count(), 0);
  const stage = page.getByRole("complementary", {name:"活体工作舞台"});
  const recordsTab = stage.getByRole("tab", {name:"记录"});
  await recordsTab.click();
  const processLinks = stage.getByRole("button", { name: /@worker · 1 条执行记录/ });
  await processLinks.first().waitFor();
  assert.equal(await processLinks.count(), 2);
  assert.equal(await timeline.locator(".mh-process").count(),0);
  const details = page.getByRole("region", { name: "执行节点详情" });
  for (const [offset, name] of ["B", "A"].entries()) {
    if (offset) await recordsTab.click();
    await processLinks.nth(offset).click();
    await details.getByText(`并行任务 ${name} 唯一摘要`, { exact: true }).waitFor();
  }
  await page.getByRole("button", { name: "隐藏工作舞台" }).click();
  await page.getByRole("button", { name: "完整", exact: true }).click();
  await stage.getByText("内部过程 worker-A", { exact:true }).waitFor();
  await stage.getByText("内部过程 worker-B", { exact:true }).waitFor();
  assert.equal(await operatorMessage("内部过程 worker-A").count(),0);
  await page.getByRole("button", { name: "简报", exact: true }).click();

  assert.equal(historyCalls.length, 0, "Opening the index should not load older event bodies");
  await directory.press("Enter");
  await list.getByRole("option").first().waitFor();
  await choose(incident.id, "中段真实异常");
  assert.deepEqual(historyCalls.map(url => new URL(url).searchParams.get("aroundId")), [String(incident.id)]);
  assert.match(await activePoint().getAttribute("aria-label") ?? "", /中段真实异常/);
  await list.press("Home");
  await list.press("Enter");
  await focused(requests[0]!.id);
  assert.deepEqual(historyCalls.map(url => new URL(url).searchParams.get("aroundId")), [incident.id, requests[0]!.id].map(String));
  assert.match(await activePoint().getAttribute("aria-label") ?? "", /第 1 轮提问/);
  assert.equal(await list.evaluate((element: Element) => element === document.activeElement), true);
  assert(await list.getByRole("option").count() <= 13);
  await choose(approval.id, card.question);
  assert.equal(await article(approval.id).getByRole("button", { name: "已选方案" }).getAttribute("aria-pressed"), "true");
  await article(update.id).getByText("已撤销", { exact: true }).waitFor();
  assert.equal(await article(update.id).getByRole("button", { name: "撤销", exact: true }).count(), 0);
  await list.press("Escape");
  const oldProcess = stage.getByRole("button", { name: /@worker · 1 条执行记录.*查看记录/ });
  await oldProcess.click();
  await article(oldWorker.id).getByText("早期子任务历史正文").waitFor();
  await page.getByRole("button", { name: "加载较新消息" }).click();
  await page.waitForFunction(() => document.querySelector(".mh-history-start button:not(:disabled)"));
  assert(new URL(historyCalls.at(-1)!).searchParams.has("afterId"));

  await directory.click();
  const scrollSteps = page.evaluate(async (to: number) => {
    const scroller = document.querySelector(".mh-timeline-scroll")!;
    const samples = new Set<number>();
    const end = performance.now() + 3500;
    while (samples.size < 3 && performance.now() < end) {
      await new Promise(requestAnimationFrame);
      if (document.querySelector('#event-' + to + '[data-memory-target="true"]')) samples.add(scroller.scrollTop);
    }
    return samples.size;
  }, brief.id);
  await choose(brief.id, "中段交付简报");
  assert(await scrollSteps >= 3, "Navigation should glide to the mounted row");
  const stableTarget = await offset(brief.id);
  for (let step = 1; step <= 8; step++) {
    runtime["core"].emit(room.id, "agent.chunk", { turnId: "navigator-stream", roleId: "neon",
      channel: "text", delta: `实时输出 ${step}\n\n`, startedAt: Date.now() });
  }
  await page.waitForFunction(() => document.querySelector('[data-turn-id="navigator-stream"]')?.textContent?.includes("实时输出 8"));
  const afterStream = await offset(brief.id);
  assert(Math.abs(afterStream - stableTarget) <= 2, `Streaming moved the reading target from ${stableTarget} to ${afterStream}`);
  await page.getByRole("button", { name: "上一轮", exact: true }).click();
  await focused(requests[100]!.id);
  await page.getByRole("button", { name: "下一轮", exact: true }).click();
  await focused(requests[101]!.id);
  await list.press("End");
  await list.press("Enter");
  const latestBrief = index.milestones.at(-1)!;
  await focused(latestBrief.id);
  const added = runtime["core"].append(room, { kind: "human_message", actorId: "operator", actorType: "human", contentText: "实时新增定位点" });
  await list.getByRole("option").filter({ hasText: "实时新增定位点" }).waitFor();
  assert.deepEqual((await api<Index>(path(room) + `/milestones?afterId=${index.throughId}`)).milestones.map(({ id }) => id), [added.id]);
  await list.press("Home");
  await list.press("Enter");
  await focused(requests[0]!.id);
  await page.waitForFunction(() => document.querySelector('.mh-navigator-mark[aria-current="location"]')?.getAttribute("aria-label")?.includes("第 1 轮提问"));
  await list.press("Escape");
  await page.getByRole("button", { name: "滚动到底部" }).click();
  await article(added.id).waitFor();
  assert.equal(await article(requests[0]!.id).count(), 0);
  assert.equal(await page.getByRole("button", { name: "加载较新消息" }).count(), 0);

  const holdNextHistory = async () => {
    let requested!: () => void;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { requested = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route(pathnamePattern, async (route: { continue(): Promise<void> }) => {
      requested();
      await held;
      await route.continue().catch(() => {});
    }, { times: 1 });
    return { pending, release };
  };
  const pathnamePattern = `**${path(room)}/events?*`;
  async function startOldJump() {
    await page.reload();
    await directory.click();
    await list.getByRole("option").first().waitFor();
    const held = await holdNextHistory();
    await list.press("Home");
    await list.press("Enter");
    await Promise.race([held.pending, delay(8000, undefined, { ref: false }).then(() => assert.fail("Browser did not request old history"))]);
    return held;
  }
  let old = await startOldJump();
  await list.press("End");
  await list.press("Enter");
  await focused(added.id);
  old.release();
  assert.equal(await article(requests[0]!.id).count(), 0);
  await page.getByRole("button", { name: "加载更早消息" }).waitFor();
  old = await startOldJump();
  await page.getByRole("button", { name: /^另一个房间，/ }).click();
  old.release();
  await article(otherEvent.id).waitFor();
  assert.equal(await article(requests[0]!.id).count(), 0);
  await directory.hover();
  await activePoint().waitFor();
  assert.match(await activePoint().getAttribute("aria-label") ?? "", /另一个房间的消息/);

  await page.getByRole("button", { name: /^长对话，/ }).click();
  await page.setViewportSize({ width: 390, height: 700 });
  await directory.click();
  const menu = await page.locator(".mh-navigator-popover").boundingBox();
  assert(menu && menu.x >= 0 && menu.x + menu.width <= 390 && menu.y >= 0);
  await list.press("Home");
  await list.press("Enter");
  await focused(requests[0]!.id);
  await list.press("Escape");
  const input = page.getByRole("textbox", { name: "发消息" });
  await input.fill("编辑器按键保留");
  await input.press("Home");
  assert.equal(await input.innerText(), "编辑器按键保留");
  assert(await page.locator("[data-timeline-row]").count() <= 96);
  console.log("Chromium: first/middle/recent jumps, decision/incident/briefing, round keys, reading mark, incremental index, streaming, stale jumps, modes, exact worker links and 390px layout passed.");
} finally {
  try { await browser?.close(); }
  finally {
    try { await vite?.close(); }
    finally {
      try { await http?.close(); }
      finally {
        try { await runtime.close(); }
        finally {
          store.close();
          await rm(root, { recursive: true, force: true, maxRetries: 3 });
        }
      }
    }
  }
}
