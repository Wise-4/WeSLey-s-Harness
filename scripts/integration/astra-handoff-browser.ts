import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Locator } from "playwright";
import type { HandoffReceipt, MessageInput, RoomEvent } from "../../packages/shared/src/index.js";
import { RoomRuntime } from "../../packages/server/src/runtime/room-runtime.js";
import { Store, type RoomRecord } from "../../packages/server/src/storage/store.js";
import { startHttpServer } from "../../packages/server/src/transport/http-server.js";
import { McpBridge } from "../../packages/server/src/transport/mcp-bridge.js";
import { allRoomEvents } from "./fixtures/room-events.js";
import { launchTestBrowser } from "./fixtures/test-browser.js";

const web = new URL("../../packages/web/", import.meta.url);
const { preview } = await import(createRequire(new URL("package.json", web)).resolve("vite"));
const root = await realpath(await mkdtemp(join(tmpdir(), "astra-handoff-browser-")));
const store = new Store(join(root, "data.sqlite"));
const attempts = join(root, "attempts.jsonl");
process.env.MYHARNESS_HANDOFF_TEST_DELAY_MS = "1800";
const mcp = new McpBridge();
const runtime = new RoomRuntime(store, root, mcp);
let http: Awaited<ReturnType<typeof startHttpServer>> | undefined;
let vite: Awaited<ReturnType<typeof preview>> | undefined;
let browser: Awaited<ReturnType<typeof launchTestBrowser>> | undefined;
const now = Date.now();

function room(id: string, title: string, workspaceId = "exports") {
  const record: RoomRecord = { id, title, workspaceId, status: "idle", createdAt: now, updatedAt: now,
    taskState: { roomId: id, mandateEpoch: 1, inboxGroup: "idle",
      team: { astraRoleId: "lead", subagentRoleIds: [], maxConcurrency: 2 } } };
  store.rooms.createRoom(record);
  return record;
}
function ask(owner: RoomRecord, contentText: string) {
  return store.roomEvents.appendEvent(owner, { kind: "human_message", actorType: "human", actorId: "operator", contentText });
}
function answer(owner: RoomRecord, contentText: string, handoff?: HandoffReceipt, actorId = "lead") {
  return store.roomEvents.appendEvent(owner, { kind: "agent_message", actorType: "agent", actorId, contentText,
    payload: { sideDiscussion: true, stopReason: "end_turn", handoff } });
}
function diagnosis(owner: RoomRecord, goal: string, summary: string) {
  const taskSourceEventId = ask(owner, goal).id;
  return store.roomEvents.appendEvent(owner, { kind: "technical_result", actorType: "system", actorId: "daemon", contentText: summary,
    payload: { kind: "diagnosis", summary, taskSourceEventId, evidenceEventIds: [taskSourceEventId], limitations: [], acceptedAt: now } });
}

try {
  const git = async (cwd: string, ...args: string[]) => (await promisify(execFile)("git", args, { cwd })).stdout.trim();
  const commitFile = async (cwd: string, file: string, text: string) => {
    await writeFile(join(cwd, file), text);
    await git(cwd, "add", file);
    await git(cwd, "-c", "user.name=Local", "-c", "user.email=test@example.org", "-c", "commit.gpgsign=false",
      "commit", "-m", "Add " + file);
  };
  for (const [id, name] of [["exports", "报表项目"], ["orders", "订单项目"]] as const) {
    const repoRoot = join(root, id);
    await mkdir(repoRoot);
    await git(repoRoot, "init", "--initial-branch=main", "--template=");
    await commitFile(repoRoot, "check.mjs", "export const pageSize = 20;\n");
    store.workspaces.putWorkspace({ id, name, repoRoot, defaultBranch: "main", createdAt: now });
  }
  const repo = join(root, "exports");
  const commit = await git(repo, "rev-parse", "HEAD"), tree = await git(repo, "rev-parse", "HEAD^{tree}");
  const command = { command: process.execPath, args: ["--check", "check.mjs"] };
  await promisify(execFile)(command.command, command.args, { cwd: repo });
  await commitFile(repo, "current.txt", "changed since acceptance\n");
  const currentHead = await git(repo, "rev-parse", "HEAD");
  for (const [id, handle] of [["lead", "astra"], ["old", "retired"]] as const) {
    store.roles.putRole({ id, handle, displayName: id === "lead" ? "Astra" : "前任", rolePrompt: "",
      acpCommand: process.execPath, acpArgs: ["--import", import.meta.resolve("tsx"),
        fileURLToPath(new URL("./astra-handoff.ts", import.meta.url)), "--peer", attempts],
      profileVersion: 1, defaultAccess: "discuss" });
  }
  const empty = room("empty", "今天的新问题");
  const origin = room("origin", "继续排查报表");
  const history = room("history", "报表分页");
  const foreign = room("foreign", "订单分页", "orders");
  const archive = room("archive", "早期排查");
  const busy = room("busy", "正在执行的任务");
  const older = ["月报", "年报", "日报"].map(title => diagnosis(archive, title + "的时区边界", title + "导出已复测。"));
  const question = ask(history, "定位报表导出漏掉两条记录的原因");
  const scope = { taskSourceEventId: question.id, acceptanceRevision: 2 };
  const actor = { actorId: "daemon", actorType: "system" as const };
  const snapshot = { head: commit, worktreeTree: tree, indexTree: tree };
  store.roomEvents.appendEvent(history, { kind: "human_message", actorType: "human", actorId: "operator",
    contentText: "按 ID 逐条核对。", payload: { ...scope, mode: "steer" } });
  const progress = store.roomEvents.appendEvent(history, { ...actor, kind: "work_progress", contentText: "已确认排序字段存在重复值。",
    payload: { ...scope, stage: "implement", audience: "progress" } });
  store.roomEvents.appendEvent(history, { ...actor, kind: "work_progress", contentText: "固定样本已通过。",
    payload: { ...scope, nodeId: "static", planItemKey: "static", stage: "merged" } });
  store.roomEvents.appendEvent(history, { ...actor, kind: "agent_assigned", contentText: "补测写入中的数据。",
    payload: { ...scope, nodeId: "dynamic", planItemKey: "dynamic" } });
  const evidence = store.roomEvents.appendEvent(history, { ...actor, kind: "test_result", payload: { ...scope, tree, command, code: 0 } });
  const audit = store.roomEvents.appendEvent(history, { ...actor, kind: "work_audit", payload: { ...scope, snapshot,
    nodeId: "review", verdict: "pass", summary: "固定样本通过", findings: [], coverage: {} } });
  const summary = "固定时间和唯一 ID 后，三页记录无遗漏。";
  const source = store.roomEvents.appendEvent(history, { ...actor, kind: "technical_result", contentText: summary, payload: {
    ...scope, summary, commit, snapshot, kind: "change", acceptedAt: now, evidenceEventIds: [evidence.id, audit.id],
    limitations: ["尚未验证并发写入。"], lesson: { cause: "同毫秒的记录顺序不固定。", attempts: ["只调大分页数量仍会遗漏。"],
      reuse: "增加唯一 ID 作为第二排序键。", next: "在当前版本复测三页 ID。" },
  } });
  const other = diagnosis(foreign, "复核订单跨页排序的边界", "订单只测过固定数据。");
  for (let n = 0; n < 65; n++) ask(foreign, "订单补充材料 " + n);
  store.rooms.setRoomArchived(foreign.id, now, now);
  await runtime.handoffs.memory.ready();
  const previous = ask(history, "报表按时间倒序。");
  const proposal = ask(history, "报表按时间和唯一 ID 倒序。");
  const key = "report-order";
  runtime.memoryProfiles.upsert(history, "lead", { target: "facts", section: "业务规则", key, action: "upsert",
    content: previous.contentText!, reason: "确认排序", provenance: { kind: "explicit", sourceEventId: previous.id, quote: previous.contentText! } });
  const entry = runtime.memoryProfiles.read("facts", history.workspaceId).evidence![0]!;
  store.memory.proposeMemory(key, proposal.contentText!, "修正项目排序规则", proposal, "facts",
    { section: entry.section, content: entry.content, updateEventId: entry.updateEventId });
  const local = store.tasks.bySource(source.id)!;
  const remote = store.tasks.bySource(other.id)!;
  assert.equal(local.status, "verified");
  assert.equal(remote.status, "diagnosis");
  const choices: HandoffReceipt = { kind: "ambiguous", sourceEventIds: [source.id, other.id] };
  const missing = answer(origin, "请补充线索。", { kind: "missing", sourceEventIds: [] }).id;
  const stale = answer(origin, "这条记录已撤回。", { kind: "matched", sourceEventIds: [evidence.id] }).id;
  const retired = answer(origin, "之前有两个排查。", choices, "old").id;
  const matched = answer(origin, "上次只覆盖了固定数据，建议复核新版本。", { kind: "matched", sourceEventIds: [source.id] }).id;
  const ambiguous = answer(origin, "找到了两项分页排查。", choices).id;
  const archived = answer(archive, "旧讨论也关联了两个来源。", choices).id;
  const inProgress = answer(busy, "当前有任务。", choices).id;
  store.rooms.updateRoom({ ...busy, status: "coding" });
  store.rooms.setRoomArchived(archive.id, now, now);

  http = await startHttpServer(runtime, (token, request, response) => mcp.handle(token, request, response));
  mcp.setBaseUrl(http.url);
  const proxy = { target: http.url, changeOrigin: true, headers: { origin: http.url } };
  vite = await preview({ root: fileURLToPath(web), configFile: false,
    preview: { host: "127.0.0.1", port: 0, proxy: { "/api": proxy, "/ws": { ...proxy, ws: true } } } });
  browser = await launchTestBrowser();
  const page = await browser.newPage({ viewport: { width: 1380, height: 900 } });
  page.setDefaultTimeout(9000);
  const errors: string[] = [];
  const requests: string[] = [];
  const sends: MessageInput[] = [];
  const updates: unknown[] = [];
  const firstText = new Set<string>();
  page.on("websocket", socket => socket.on("framereceived", ({ payload }) => {
    const frame = JSON.parse(String(payload));
    if (frame.type === "agent.chunk" && frame.payload.channel === "text" && frame.payload.delta) firstText.add(frame.payload.turnId);
  }));
  page.on("pageerror", error => errors.push(error.message));
  page.on("request", req => {
    if (req.url().includes("/api/")) requests.push(req.url());
    if (req.url().endsWith("/messages")) sends.push(req.postDataJSON());
    if (req.url().endsWith("/memory/cases/" + source.id)) updates.push(req.postDataJSON());
  });
  await page.addInitScript(() => localStorage.setItem("myharness.theme", "light"));
  const capture = async (name: string) => {
    const target = process.env.MYHARNESS_WORKBENCH_PREVIEW;
    if (!target) return;
    await mkdir(target, { recursive: true });
    await page.screenshot({ path: join(target, "handoff-" + name + ".png"), animations: "disabled" });
  };

  // 只拦截首次发送以复现网络失败。重试走真实 HTTP、SQLite、WS 和只读 ACP 测试子进程。
  await page.route("**/rooms/origin/messages", route =>
    route.fulfill({ status: 503, json: { error: "暂时无法投递" } }), { times: 1 });

  const editor = page.getByRole("textbox", { name: "发消息" });
  const draft = "@retired 未发送的草稿，保留引用。";
  const stage = page.getByRole("complementary",{ name:"活体工作舞台" });
  const recordsTab = stage.getByRole("tab",{ name:"记录" });
  const progressTab = stage.getByRole("tab",{name:"进展"});
  const strip = (id: number) => stage.locator('[data-handoff-reply="' + id + '"]');
  const choose = strip(ambiguous).getByRole("button", { name: "只读接手 " + remote.goal });
  const memory = page.getByRole("tab", { name: /^记忆/ });
  const notes = page.getByRole("region", { name: "工作经验" });
  const localNote = notes.getByRole("article").filter({ hasText: local.goal });
  const previewCard = page.getByRole("region", { name: "接手预览" });
  // 页面内测量从真实点击到首个可见帧，避免把 Playwright 轮询等待计入。
  async function observePreview(button: Locator) {
    await button.evaluate(element => element.addEventListener("click", async () => {
      const start = performance.now();
      while (performance.now() - start < 15_000) {
        await new Promise(requestAnimationFrame);
        const note = document.querySelector('[aria-label="接手预览"] .mh-task-note');
        if (note) {
          const box = note.getBoundingClientRect();
          const scroll = note.closest(".mh-inspector-scroll")!.getBoundingClientRect();
          if (box.height && box.top >= scroll.top - 1 && box.bottom <= scroll.bottom + 1) {
            performance.measure("preview-visible", { start });
            return;
          }
        }
      }
    }, { once: true, capture: true }));
  }
  async function checkPreview(item: typeof local, version: string, name: string) {
    await previewCard.getByText(item.goal).waitFor();
    await previewCard.getByText(item.summary).waitFor();
    await previewCard.getByText(version).waitFor();
    assert.equal(await previewCard.getByRole("button").count(), 0);
    const before = await previewCard.evaluate(async element => {
      for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
      return { id: (element as HTMLElement).dataset.previewTurn!, ms: performance.getEntriesByName("preview-visible").at(-1)?.duration };
    });
    assert(before.ms && !firstText.has(before.id), "The preview must be in the viewport before the first text frame");
    console.log(name + " click → visible handoff preview " + Math.round(before.ms) + " ms, before first text (peer delay 1800 ms)");
    await capture(name);
    return before.id;
  }
  const url = vite.resolvedUrls.local[0] + "?workspace=exports&room=";
  await page.goto(url + empty.id);
  await editor.waitFor();
  await page.getByText(/继续昨天的报表排查/).waitFor();
  assert(!requests.some(path => /\/handoff\?|\/memory\/|\/rooms\/(history|foreign|origin)\b/.test(path)));
  assert(!await page.evaluate(() => performance.getEntriesByType("resource").some(r => /\/(Handoff|TaskNote)-/.test(r.name))));
  await page.getByRole("button", { name: /^继续排查报表，/ }).click();
  await choose.waitFor();
  assert.equal(await page.locator(".mh-timeline .mh-handoff").count(),0);
  await recordsTab.click();
  const scroll = page.locator(".mh-timeline-scroll");
  await scroll.evaluate(el => { el.scrollTop = 0; });
  await strip(missing).getByText(/没有找到/).waitFor();
  await strip(stale).getByText(/已过期/).waitFor();
  await strip(retired).getByText(/已更换/).waitFor();
  assert.equal(await strip(retired).getByRole("button", { name: /^只读接手/ }).count(), 0);
  assert(!requests.some(path => path.endsWith("/handoff?replyId=" + retired)));
  await scroll.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await strip(matched).getByText("版本已变化").waitFor();
  await strip(matched).getByText(local.goal).waitFor();
  await strip(matched).getByText(local.next, { exact: false }).waitFor();
  await strip(ambiguous).getByText("跨工作区 · 需复核").waitFor();
  assert.equal(await strip(matched).getByRole("button", { name: /^只读接手/ }).count(), 0);
  await page.locator("#event-" + matched).getByRole("button", { name: "引用追问" }).click();
  await editor.fill(draft);
  const draftValue = () => page.evaluate(() => localStorage.getItem("myharness.room-draft.origin"));
  const saved = await draftValue();
  assert(saved?.includes(draft) && saved.includes('"quote"'));
  const detail = strip(matched).locator("[aria-expanded]");
  await detail.focus();
  const detailTop = () => detail.evaluate(async el => {
    for (let n = 0; n < 4; n++) await new Promise(requestAnimationFrame);
    return el.getBoundingClientRect().top;
  });
  const initialTop = await detailTop();
  await detail.press("Enter");
  for (const text of [local.cause, local.attempts[0], local.reuse, local.corrections[0], local.limitations[0],
    commit, currentHead, tree, local.completed[0], local.remaining[0], "已确认排序字段存在重复值。"]) {
    await strip(matched).getByText(text!, { exact: true }).waitFor();
  }
  assert(Math.abs(await detailTop() - initialTop) <= 2, "Expanding history at the tail must preserve the current reading anchor");
  assert(!requests.some(path => /\/memory\/cases|\/workspaces\/orders\/events\/|\/rooms\/(history|foreign)\b/.test(path)));
  assert.equal(requests.filter(path => path.endsWith("/handoff?replyId=" + matched)).length, 1);
  await capture("desktop");
  await strip(ambiguous).getByRole("button", { name: "查看原件 #" + other.id }).click();
  await page.locator("#event-" + other.id + '[data-memory-target="true"]').getByText(other.contentText!).waitFor();
  await page.getByRole("button", { name: "恢复房间" }).waitFor();
  assert(await editor.isDisabled());
  await page.getByRole("button", { name: "返回 报表项目 / 继续排查报表" }).click();
  await choose.waitFor();
  assert.equal(await draftValue(), saved);
  assert((await editor.innerText()).includes(draft));
  assert.equal(sends.length, 0);
  await choose.press("Enter");
  await strip(ambiguous).getByRole("alert").getByText("暂时无法投递").waitFor();
  await scroll.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await observePreview(choose);
  const outgoing = page.waitForResponse(r => r.url().endsWith("/messages"));
  await choose.click();
  const response = await outgoing;
  assert.equal(response.status(), 202, await response.text());
  await strip(ambiguous).getByText(/已请 Astra 只读接手/).waitFor();
  assert(await choose.isDisabled());
  assert.equal(sends.length, 2);
  assert.deepEqual(sends[1], sends[0]);
  const requestId = sends[0]!.requestId;
  assert(requestId);
  assert.deepEqual(sends[0], { text: "只读接手我选中的任务", recipientRoleId: "lead", requestId,
    handoff: { replyEventId: ambiguous, sourceEventId: other.id } });
  assert.equal(await draftValue(), saved);
  assert((await editor.innerText()).includes(draft));
  const accepted = await response.json() as RoomEvent;
  assert.equal((accepted.payload as { directAccess: string }).directAccess, "readonly");
  assert.deepEqual((accepted.payload as MessageInput).handoff, sends[0]!.handoff);
  const liveId = await checkPreview(remote, "跨工作区 · 需复核", "preview-cross-project");
  const live = page.locator('[data-turn-id="' + liveId + '"]');
  await live.getByRole("button", { name: "收起消息" }).click();
  await live.getByRole("button", { name: "展开消息" }).click();
  await previewCard.getByText(remote.goal).waitFor();
  assert.equal(await draftValue(), saved);
  await page.locator('article[data-kind="agent_message"]').getByText("已核对所选任务，请查看原始依据。", { exact: true })
    .waitFor({ timeout: 15_000 });
  const events = allRoomEvents(store, origin.id, accepted.id);
  const prepared = events.filter(row => row.kind === "context_prepared");
  assert.equal(prepared.length, 1);
  const context = prepared[0]!.payload as { access: string; requestEventId: number; handoff: HandoffReceipt };
  assert.equal(context.requestEventId, accepted.id);
  assert.equal(context.access, "readonly");
  assert.deepEqual(context.handoff, { kind: "matched", sourceEventIds: [other.id] });
  const selected = events.find(row => row.kind === "agent_message")!;
  assert.equal(selected.actorId, "lead");
  assert.equal((selected.payload as { turnId: string }).turnId, liveId);
  assert(firstText.has(liveId));
  assert.equal(await previewCard.count(), 0);
  assert.equal(requests.filter(path => path.endsWith("/rooms/origin/handoff?preparedId=" + accepted.id)).length, 1);
  assert.deepEqual(await runtime.handoffPreview(origin.id, accepted.id), { kind: "stale", cases: [] });
  assert.deepEqual((selected.payload as { handoff: HandoffReceipt }).handoff, context.handoff);
  await strip(selected.id).getByText(remote.goal).waitFor();
  const attempt = JSON.parse((await readFile(attempts, "utf8")).trim());
  assert.equal(attempt.mode, "readonly");
  assert.equal(attempt.servers, 0);
  assert.equal(attempt.resumed, false);
  assert(attempt.prompt.includes(remote.goal) && !attempt.prompt.includes(draft));
  assert.equal(store.rooms.getRoom(origin.id)!.taskState.organization, undefined);
  assert.equal(store.rooms.getRoom(origin.id)!.taskState.mandateEpoch, 1);

  await memory.click();
  const candidate = page.locator(".mh-pending-memory");
  await candidate.getByText(previous.contentText!, { exact: true }).waitFor();
  await candidate.getByText(proposal.contentText!, { exact: true }).waitFor();
  await candidate.getByText(/确认后替换原条目/).waitFor();
  await notes.getByText(local.summary).waitFor();
  assert.equal(await notes.getByRole("article").count(), 1);
  assert.equal(await notes.getByRole("button", { name: "排除接手" }).count(), 1);
  await notes.getByRole("button", { name: "查看已归档经验" }).click();
  await notes.getByText("日报导出已复测。").waitFor();
  assert.equal(await notes.getByRole("article").count(), 2);
  await notes.getByRole("button", { name: "查看更多工作经验" }).click();
  await notes.getByText("月报导出已复测。").waitFor();
  assert.equal(await notes.getByRole("article").count(), 3);
  assert(requests.some(value => new URL(value).searchParams.get("beforeId") === String(older[1]!.id)));
  await notes.getByRole("button", { name: "返回在用经验" }).click();
  await localNote.waitFor();
  assert.equal(await notes.getByRole("article").count(), 1);
  await localNote.getByRole("button", { name: "查看详情" }).press("Space");
  await notes.getByText("回归 #" + evidence.id).waitFor();
  await notes.getByText(/需结合当前任务复核/).waitFor();
  await capture("memory");
  const casesBeforePreference = requests.filter(path => path.includes("/memory/cases?")).length;
  await candidate.getByRole("button", { name: "确认替换" }).click();
  await page.getByText("已确认并更新项目事实。").waitFor();
  assert.equal(runtime.memoryProfiles.read("facts", history.workspaceId).evidence![0]?.content, proposal.contentText);
  await page.getByRole("button", { name: "撤销确认" }).click();
  await page.getByText("已撤销这次更新。").waitFor();
  assert.equal(runtime.memoryProfiles.read("facts", history.workspaceId).evidence![0]?.content, previous.contentText);
  assert.equal(await notes.getByRole("article").count(), 1, "Preference changes must not reset the task list");
  assert.equal(requests.filter(path => path.includes("/memory/cases?")).length, casesBeforePreference,
    "Preference changes must not refetch work experience");
  await notes.getByRole("button", { name: "排除接手" }).click();
  await recordsTab.click();
  await strip(matched).getByText(/已过期/).waitFor();
  assert(store.tasks.bySource(source.id)?.excluded);
  await memory.click();
  await notes.getByRole("button", { name: "恢复接手" }).click();
  await recordsTab.click();
  await strip(matched).getByText("版本已变化").waitFor();
  assert(!store.tasks.bySource(source.id)?.excluded);
  await memory.click();
  await notes.getByRole("button", { name: "排除接手" }).waitFor();
  assert.deepEqual(updates, [{ roomId: history.id, excluded: true }, { roomId: history.id, excluded: false }]);
  await notes.getByRole("button", { name: "回归 #" + evidence.id }).click();
  await page.locator("#event-" + evidence.id + '[data-memory-target="true"]').waitFor();
  await page.getByRole("button", { name: "返回 报表项目 / 继续排查报表" }).click();
  await localNote.getByRole("button", { name: "查看详情" }).click();
  await localNote.getByRole("button", { name: "进展 #" + progress.id, exact: true }).click();
  const original = page.locator("#event-" + progress.id + '[data-memory-target="true"]');
  assert.equal(await original.locator(".mh-evidence-header strong").innerText(), "任务进展");
  await original.getByText(progress.contentText!).waitFor();
  await page.getByRole("button", { name: "返回 报表项目 / 继续排查报表" }).click();
  await notes.getByText(local.summary).waitFor();
  assert.equal(await draftValue(), saved);
  await recordsTab.click();
  await strip(ambiguous).getByText(/已请 Astra 只读接手/).waitFor();
  assert(await choose.isDisabled(), "A prior selection must remain consumed after returning to the conversation");

  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await page.locator(".mh-chat-dock").waitFor({ state: "hidden" });
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    if (!await memory.isVisible()) await page.getByRole("button", { name: "打开工作舞台" }).click();
    await memory.click();
    if (!await localNote.getByText(local.tree!).isVisible()) await localNote.getByRole("button", { name: "查看详情" }).click();
    await notes.getByText(local.tree!).waitFor();
    assert(await notes.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await capture("memory-" + width);
    await recordsTab.click();
    await strip(matched).getByRole("button", { name: "查看详情" }).click();
    await strip(matched).getByText(local.tree!).waitFor();
    assert(await strip(matched).evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    assert(await page.locator(".mh-timeline-scroll").evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await strip(matched).getByRole("button", { name: "收起详情" }).click();
    await strip(ambiguous).evaluate(el => el.scrollIntoView({ block: "center" }));
    await capture("choices-" + width);
    await page.getByRole("button", { name: "收起工作舞台" }).click();
  }
  await page.goto(url + archive.id + "&archive=1");
  await page.getByRole("button", { name:"打开工作舞台" }).click();
  await strip(archived).getByText(/房间已归档/).waitFor();
  assert(await strip(archived).getByRole("button", { name: /^只读接手/ }).first().isDisabled());
  await page.goto(url + busy.id);
  await page.getByRole("button", { name:"打开工作舞台" }).click();
  await strip(inProgress).getByText(/房间空闲后/).waitFor();
  assert(await strip(inProgress).getByRole("button", { name: /^只读接手/ }).first().isDisabled());
  assert.equal(sends.length, 2);
  assert.equal(await draftValue(), saved);
  await page.setViewportSize({ width: 1380, height: 900 });
  await page.goto(url + empty.id);
  const questionText = "继续昨天的报表导出漏数排查，下一步做什么？";
  await editor.fill(questionText);
  const naturalSend = page.getByRole("button", { name: "发送", exact: true });
  await observePreview(naturalSend);
  await naturalSend.click();
  const naturalTurn = await checkPreview(local, "版本已变化", "preview");
  const transition = await previewCard.evaluate(async card => {
    const initial = card.querySelector("h4")!.getBoundingClientRect().top;
    const until = performance.now() + 15_000;
    let blank = 0, duplicate = 0, drift = 0, settled = 0;
    while (settled < 5 && performance.now() < until) {
      await new Promise(requestAnimationFrame);
      const headings = document.querySelectorAll(".mh-work-top .mh-task-note h4");
      if (!headings.length) blank++;
      if (headings.length > 1) duplicate++;
      if (headings[0]) drift = Math.max(drift, Math.abs(headings[0].getBoundingClientRect().top - initial));
      if (document.querySelector('[aria-label="任务接手"] .mh-task-note')) settled++;
    }
    return { blank, duplicate, drift, settled };
  });
  console.log("Preview → reply frames", transition);
  assert(transition.settled && !transition.blank && !transition.duplicate && transition.drift <= 2);
  await page.getByRole("region", { name: "任务接手" }).getByText(local.goal).waitFor({ timeout: 15_000 });
  assert(firstText.has(naturalTurn));
  assert.equal(await previewCard.count(), 0);
  const natural = store.roomEvents.listRoomEventsByKind(empty.id, "human_message");
  assert.equal(natural.length, 1);
  assert.equal(natural[0]!.contentText, questionText);
  assert.equal((natural[0]!.payload as { directAccess: string }).directAccess, "readonly");
  assert.deepEqual(sends[2], { text: questionText });

  // 用户在生成期间撤回经验，当前预览必须消失，回执也不能再展示旧内容。
  const withdrawal = room("withdrawal", "撤回经验");
  await page.goto(url + withdrawal.id);
  await memory.click();
  await localNote.waitFor();
  await editor.fill(questionText);
  await naturalSend.click();
  await previewCard.getByText(local.goal).waitFor();
  await localNote.getByRole("button", { name: "排除接手" }).click();
  await previewCard.waitFor({ state: "hidden" });
  assert(await page.locator("article[data-turn-id]").isVisible());
  await progressTab.click();
  await page.getByRole("region", { name: "任务接手" }).getByText(/已过期|没有找到/).waitFor({ timeout: 15_000 });
  assert.equal(await page.locator(".mh-timeline .mh-task-note").count(), 0);
  await memory.click();
  await localNote.getByRole("button", { name: "恢复接手" }).click();
  await localNote.getByRole("button", { name: "排除接手" }).waitFor();

  // 本房间旧方案仍能手动核对，但接手其他任务后的授权短句不能套用旧版本。
  const billing = room("billing", "本月缴费");
  const request = ask(billing, "拟一份缴费提醒方案");
  const proposalEvent = store.roomEvents.appendEvent(billing, { kind: "work_proposed", actorId: "lead", actorType: "agent",
    contentText: "缴费日前一天提醒。", payload: { scope: "dialogue", requestEventId: request.id, sourceEventIds: [request.id] } });
  // 只截住 mode=work 以核对按钮请求体；接手与短句继续走真实只读链路。
  await page.route("**/rooms/billing/messages", route => route.request().postDataJSON().mode === "work"
    ? route.fulfill({ status: 202, json: {} }) : route.continue());
  await page.goto(url + billing.id);
  const plan = page.getByRole("region", { name: "待执行方案" });
  const send = page.locator(".mh-send");
  await plan.getByText(proposalEvent.contentText!).waitFor();
  await editor.fill("go");
  await send.getByText("执行", { exact: true }).waitFor();
  await editor.fill("接手上次的订单分页，复核订单跨页排序的边界。");
  await send.click();
  const handoffs = page.getByRole("region", { name: "任务接手" });
  await handoffs.first().getByText(remote.goal).waitFor({ timeout: 15_000 });
  for (const text of ["go", "执行"]) {
    if (text === "执行") {
      // 把刚才的接手记录推到快照窗口外。重新打开时仍按服务端判定，不能从最近几条消息猜授权。
      for (let n = 0; n < 65; n++) store.roomEvents.appendEvent(billing, { kind: "agent_message", actorType: "agent",
        actorId: "old", contentText: "其他进度 " + n, payload: { audience: "progress" } });
      await page.reload();
      await editor.waitFor();
      assert.equal(await handoffs.count(), 0);
    }
    await plan.getByText(proposalEvent.contentText!).waitFor();
    await plan.getByText(/这是本房间接手前的方案/).waitFor();
    const previousReply = await handoffs.count() ? await handoffs.first().getAttribute("data-handoff-reply") : null;
    await editor.fill(text);
    await page.getByText(/本房间的原方案需在/).waitFor();
    assert.equal(await send.innerText(), "发送");
    const raw = page.waitForResponse(r => r.url().endsWith("/rooms/billing/messages"));
    await send.click();
    const posted = await raw;
    assert.deepEqual(posted.request().postDataJSON(), { text }, "A handoff must not authorize the previous local proposal");
    assert.equal(posted.status(), 202, await posted.text());
    const event = await posted.json() as RoomEvent;
    assert.equal((event.payload as { directAccess: string }).directAccess, "readonly");
    await previewCard.getByText(remote.goal).waitFor();
    await handoffs.first().getByText(remote.goal).waitFor({ timeout: 15_000 });
    assert.notEqual(await handoffs.first().getAttribute("data-handoff-reply"), previousReply);
    assert.equal(store.rooms.getRoom(billing.id)!.taskState.organization, undefined);
  }
  await plan.getByText(proposalEvent.contentText!).waitFor();
  await plan.getByRole("button", { name: "查看原文" }).click();
  await page.locator("#event-" + proposalEvent.id + '[data-memory-target="true"]').getByText(proposalEvent.contentText!).waitFor();
  await progressTab.click();
  const manual = page.waitForRequest(r => r.url().endsWith("/rooms/billing/messages"));
  await plan.getByRole("button", { name: "按方案执行" }).click();
  const approved = (await manual).postDataJSON() as MessageInput;
  assert.equal(approved.mode, "work");
  assert.deepEqual(approved.proposal, { eventId: proposalEvent.id, version: 1, branch: "main", head: currentHead });

  // 预览随当前房间卸载，不得污染另外一个房间的正式答复。
  const switching = room("switching", "切换期间的查询");
  await page.goto(url + switching.id);
  await editor.fill("接手上次的订单分页，复核订单跨页排序的边界。");
  await naturalSend.click();
  await previewCard.getByText(remote.goal).waitFor();
  await page.getByRole("button", { name: /^今天的新问题，/ }).click();
  await page.getByRole("region", { name: "任务接手" }).getByText(local.goal).waitFor();
  assert.equal(await previewCard.count(), 0);
  assert.equal(await page.locator(".mh-timeline").getByText(remote.goal).count(), 0);
  assert.equal(store.roomEvents.listRoomEventsByKind(empty.id, "human_message").length, 1);
  assert.equal(store.roomEvents.listRoomEventsByKind(empty.id, "agent_message").length, 1);
  const previews = requests.filter(path => path.includes("/handoff?preparedId="));
  assert.equal(previews.length, 7);
  assert.equal(new Set(previews).size, previews.length);
  assert.deepEqual(errors, []);
  console.log("PASS Chrome handoff: lazy reads, keyboard, draft, sources, memory controls, 390/320px, read-only ACP, go and 执行 keep the local plan separate. One controlled 503 and intercepted manual work request.");
} finally {
  await browser?.close();
  await vite?.close();
  await http?.close();
  await runtime.close();
  store.close();
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
