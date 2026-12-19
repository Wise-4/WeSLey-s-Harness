import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { EngineeringAudit, ExecutionNode } from "../../packages/shared/src/index.js";
import { RoomRuntime } from "../../packages/server/src/runtime/room-runtime.js";
import { Store, type RoomEventInput, type RoomRecord } from "../../packages/server/src/storage/store.js";
import { startHttpServer } from "../../packages/server/src/transport/http-server.js";
import { McpBridge } from "../../packages/server/src/transport/mcp-bridge.js";
import { launchTestBrowser } from "./fixtures/test-browser.js";

const webPackage = new URL("../../packages/web/", import.meta.url);
const { preview } = await import(createRequire(new URL("package.json", webPackage)).resolve("vite"));
const root = await realpath(await mkdtemp(join(tmpdir(), "astra-workbench-")));
const snapshots = process.env.MYHARNESS_WORKBENCH_PREVIEW;
const store = new Store(join(root, "data.sqlite"));
const mcp = new McpBridge();
const runtime = new RoomRuntime(store, root, mcp);
let http: Awaited<ReturnType<typeof startHttpServer>> | undefined;
let vite: Awaited<ReturnType<typeof preview>> | undefined;
let browser: Awaited<ReturnType<typeof launchTestBrowser>> | undefined;
const workspaceId = "reports";
const now = Date.now();

function roomRecord(id: string, title: string): RoomRecord {
  const room: RoomRecord = { id, workspaceId, title, status: "idle", createdAt: now, updatedAt: now,
    taskState: { roomId: id, mandateEpoch: 1, inboxGroup: "idle",
      team: { astraRoleId: "astra", subagentRoleIds: [], maxConcurrency: 5 } } };
  store.rooms.createRoom(room);
  return room;
}

function record(room: RoomRecord, kind: RoomEventInput["kind"], contentText: string, payload?: unknown) {
  const actorType = kind === "human_message" ? "human" : kind === "agent_message" ? "agent" : "system";
  return store.roomEvents.appendEvent(room, { kind, actorType, actorId: actorType === "agent" ? "astra" : actorType, contentText, payload });
}

try {
  await promisify(execFile)("git", ["init", "--initial-branch=main", "--template="], { cwd: root });
  await promisify(execFile)("git", ["-c", "user.name=Local", "-c", "user.email=test@example.org", "-c", "commit.gpgsign=false",
    "commit", "--allow-empty", "-m", "browser fixture"], { cwd: root });
  await writeFile(join(root, "step"), JSON.stringify({ name: "引用已送达", outcome: "ok" }));
  store.workspaces.putWorkspace({ id: workspaceId, name: "报表工作区", repoRoot: root, defaultBranch: "main", createdAt: now });
  for (const [id, displayName] of [["astra", "Astra"], ["neon", "Neon"], ["ferry", "Ferry"]] as const) {
    store.roles.putRole({ id, handle: id, displayName, rolePrompt: "", acpCommand: process.execPath,
      acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(new URL("./v9-addressed-resume.ts", import.meta.url)),
        "--peer", id, root], profileVersion: 1, defaultAccess: "discuss" });
  }
  const other = roomRecord("analysis", "每周趋势核对");
  record(other, "human_message", "### 验证要求\n\n- 只读分析\n- 逐条对照\n\n" + "检查分页边界，保留原文。".repeat(64));
  const room = roomRecord("export", "导出报表漏数");
  record(room, "human_message", "为什么报表总数是 60 条，导出却只剩 58 条？");
  const short = record(room, "agent_message", "有几条记录的创建时间相同。翻页时顺序变了，两条重复，两条遗漏。",
    { sideDiscussion: true, stopReason: "end_turn" });
  const task = record(room, "human_message", "按刚才的方案修好。保留现有接口，确认每一页都没遗漏。");
  const taskSourceEventId = task.id;
  const nodes: ExecutionNode[] = ["固定同一时间的排序", "补跨页回归用例"].map((goal, i) => ({
    id: "worker-" + i, roleId: "ferry", tier: "subagent", status: "completed", workerStage: "merged", goal,
    planItemKey: "step-" + i, summary: goal, startedAt: now, endedAt: now + 500,
  }));
  for (const node of nodes) {
    const payload = { taskSourceEventId, nodeId: node.id, planItemKey: node.planItemKey };
    record(room, "agent_assigned", node.goal!, payload);
    record(room, "work_progress", node.goal!, { ...payload, stage: "merged", audience: "progress" });
  }
  const old = record(room, "technical_result", "第一次只复现了遗漏。", { taskSourceEventId, kind: "diagnosis", summary: "第一次只复现了遗漏。",
    limitations: ["旧版没有修复"], acceptedAt: now - 500, evidenceEventIds: [short.id] });
  const tree = "acdf0178b0".repeat(4), commit = "2597f346dc".repeat(4);
  const snapshot = { head: "c81d76ddab".repeat(4), indexTree: tree, worktreeTree: tree };
  const verification = "固定 60 条记录，连续导出 10 轮，逐个 ID 对照一致。";
  const test = record(room, "test_result", "跨页对照测试", { taskSourceEventId, tree, code: 0, output: verification, audience: "progress" });
  const audit: EngineeringAudit = { nodeId: "review", acceptanceRevision: 2, snapshot, verdict: "pass",
    summary: "接口未改变，固定数据集通过。", findings: [], coverage: {
      functional: { status: "passed", detail: "导出完整" }, quality: { status: "passed", detail: "只改变排序" },
      performance: { status: "unverified", detail: "并发写入未覆盖" },
    } };
  const review = record(room, "work_audit", audit.summary, { ...audit, taskSourceEventId });
  const summary = [
    "## 固定数据下，遗漏的两条已经补回", "创建时间相同时，改用唯一 ID 确定顺序。分页参数和响应字段都没变。",
    "| 固定数据 · 60 条 | 修复前 | 修复后 |\n|:--|--:|--:|\n| 不同 ID | 58 | **60** |\n| 重复 / 遗漏 | 2 / 2 | **0 / 0** |",
    "### 过程原文", "审查只核对本次候选树。".repeat(60), "### 依据", "逐条核对三页的 ID。",
  ].join("\n\n");
  const result = { kind: "change" as const, commit, summary, acceptedAt: now, snapshot,
    evidenceEventIds: [test.id, review.id], limitations: ["导出期间有新数据写入的情况。"] };
  const technical = record(room, "technical_result", summary, { ...result, taskSourceEventId, acceptanceRevision: 2 });
  const files = ["src/export.ts", "test/export.test.ts"];
  const brief = record(room, "briefing", "已经修好，固定数据回归通过。", {
    taskSourceEventId, authorRoleId: "neon", technicalResultEventId: technical.id, summary: "已经修好，固定数据回归通过。",
    verification, files, commit, tree, evidenceEventIds: result.evidenceEventIds, limitations: result.limitations,
  });
  room.taskState = { ...room.taskState, taskSourceEventId, inboxGroup: "merge", finalCommitSha: commit,
    deliveryTarget: { defaultBranch: "main", repoRoot: root }, organization: { phase: "done", flowVersion: 9,
      request: task.contentText!, revisionCount: 1, nodes, target: { defaultBranch: "main", repoRoot: root, head: snapshot.head },
      engineering: { stage: "communicate", acceptance: ["导出不得遗漏。"], acceptanceRevision: 2, audit, result },
      evidence: { head: snapshot.head, tree, indexTree: tree, files, stat: "", exitCode: 0, verification, test: { command: "node", args: ["--test"] } },
    } };
  store.rooms.updateRoom(room);
  const late = roomRecord("late-briefing", "说明晚于验收");
  const lateTask = record(late, "human_message", "解释刚才的结论。");
  const lateResult = record(late, "technical_result", "原技术结论只覆盖固定数据。", {
    ...result, summary: "原技术结论只覆盖固定数据。", taskSourceEventId: lateTask.id, evidenceEventIds: [lateTask.id],
  });
  for (let i = 0; i < 62; i++) record(late, "agent_message", "后台检查 " + i, { audience: "progress" });
  const lateBrief = record(late, "briefing", "已经完成。", { taskSourceEventId: lateTask.id,
    technicalResultEventId: lateResult.id, authorRoleId: "neon", summary: "已经完成。",
    verification: "", files, tree, commit, evidenceEventIds: [lateTask.id], limitations: result.limitations });
  const active = roomRecord("parallel", "历史记录排序");
  record(active, "human_message", "按创建时间倒序展示历史记录。同一秒内有多条记录时，会影响下一页吗？");
  const reply = record(active, "agent_message", "会。如果同一秒有多条记录，翻页时它们的相对顺序可能变化。用唯一 ID 作为第二排序条件就能固定顺序。",
    { sideDiscussion: true, stopReason: "end_turn" });

  http = await startHttpServer(runtime, (token, request, response) => mcp.handle(token, request, response));
  mcp.setBaseUrl(http.url);
  const proxy = { target: http.url, changeOrigin: true, headers: { origin: http.url } };
  vite = await preview({ root: fileURLToPath(webPackage), configFile: false,
    preview: { host: "127.0.0.1", port: 0, proxy: { "/api": proxy, "/ws": { ...proxy, ws: true } } } });
  browser = await launchTestBrowser();
  const page = await browser.newPage({ viewport: { width: 1440, height: 940 } });
  const errors: string[] = [];
  const requests: string[] = [];
  page.setDefaultTimeout(8000);
  page.on("pageerror", e => errors.push(e.message));
  page.on("request", r => { if (r.url().includes("/api/")) requests.push(r.url()); });
  await page.addInitScript(() => {
    if (!localStorage.getItem("myharness.theme")) localStorage.setItem("myharness.theme", "light");
  });
  const url = vite.resolvedUrls.local[0] + "?workspace=" + workspaceId + "&room=" + room.id;
  const capture = async (name: string) => {
    if (!snapshots) return;
    await mkdir(snapshots, { recursive: true });
    await page.screenshot({ path: join(snapshots, name + ".png"), animations: "disabled" });
  };
  const article = (id: number) => page.locator("#event-" + id);
  const answer = article(brief.id);
  const editor = page.getByRole("textbox", { name: "发消息" });
  const panel = page.getByRole("complementary", { name: "活体工作舞台" });
  const start = performance.now();
  await page.goto(url);
  await answer.getByText("不同 ID").waitFor();
  await editor.waitFor();
  await panel.getByRole("button", { name: "任务清单" }).waitFor();
  const initial = Math.round(performance.now() - start);
  assert.equal(await article(technical.id).count(), 0);
  assert.equal(await article(short.id).getByText("完整答复").count(), 0);
  assert.equal(await article(old.id).getByText(/旧版没有修复/).count(), 0);
  const receipt = (id: number) => panel.locator("#receipt-" + id);
  assert.equal(await answer.getByText("过程原文").count(), 0);
  assert.equal(await answer.getByText("逐条核对三页的 ID。").count(), 1);
  assert.equal(await answer.getByText(/导出期间有新数据写入/).count(), 0);
  await panel.getByText(/导出期间有新数据写入/).first().waitFor();
  const reviewedFiles = panel.getByRole("region", { name: "候选版本的改动文件" });
  assert.deepEqual(await reviewedFiles.locator("li code").allTextContents(), files);
  assert.equal(await page.locator(".room-panel .mh-reviewed-files").count(), 0);
  assert.equal(await page.locator(".room-panel .mh-timeline :is(.mh-evidence,.mh-rail,.mh-decision,.mh-handoff,.mh-process)").count(),0);
  assert(!requests.some(path => path.includes("taskId=") || path.includes("/diffs")));
  await capture("workbench-light");
  await page.setViewportSize({width:1520,height:1050});
  const dock = page.locator(".mh-chat-dock");
  await dock.click();
  await page.locator('.workspace-shell[data-chat-right="true"]').waitFor();
  assert((await panel.boundingBox())!.x < (await answer.boundingBox())!.x);
  await panel.locator(".mh-checks").getByText("回归验证").waitFor();
  assert.deepEqual(await reviewedFiles.locator("li code").allTextContents(), files);
  assert.equal(await answer.locator(".mh-checks").count(),0);
  await page.getByRole("button",{name:"外观主题"}).click();
  await page.getByRole("menuitemradio",{name:"深色"}).click();
  await page.mouse.move(2,2);
  await capture("review-dark");
  await page.getByRole("button",{name:"外观主题"}).click();
  await page.getByRole("menuitemradio",{name:"浅色"}).click();
  await page.mouse.move(2,2);
  await capture("review-light");
  await dock.click();
  await page.setViewportSize({width:1440,height:940});
  await answer.getByText("完整答复").click();
  await answer.getByText("过程原文").waitFor();
  await answer.getByText("收起原文").click();
  await answer.getByText("查看记录").click();
  await panel.locator("#event-" + old.id).getByText(/旧版没有修复/).waitFor();
  const report = receipt(brief.id);
  await report.getByText("看改动").click();
  await report.getByText("src/export.ts").waitFor();
  assert.equal(await report.getByText("查看当前任务 Diff").count(), 0);
  await report.getByText("查看依据").click();
  await report.getByText(/导出期间有新数据写入/).waitFor();
  await report.getByText("回归结果 #" + test.id).click();
  await page.locator('#event-' + test.id + '[data-memory-target="true"]').waitFor();
  assert((await article(test.id).innerText()).includes(verification));

  await panel.getByRole("tab", { name: "进展" }).click();
  await panel.getByRole("button", { name: "时间线" }).click();
  const list = panel.getByRole("list", { name: "本次委托的时间线" });
  await list.getByText("审查通过").waitFor();
  assert(requests.some(path => path.includes("taskId=" + taskSourceEventId)));
  const top = panel.locator(".mh-work-overview");
  const initialY = (await top.boundingBox())!.y;
  await list.locator("li").last().scrollIntoViewIfNeeded();
  assert(Math.abs((await top.boundingBox())!.y - initialY) < 6);
  await list.getByText("审查通过").click();
  await page.locator('#event-' + review.id + '[data-memory-target="true"]').waitFor();
  await answer.getByText("引用追问").click();
  await page.locator(".mh-draft-quote").filter({ hasText: "#" + technical.id }).waitFor();
  await editor.fill("请解释这些限制。");
  await page.reload();
  await page.locator(".mh-draft-quote").waitFor();
  assert((await editor.innerText()).includes("请解释这些限制。"));
  await page.evaluate(() => localStorage.setItem("myharness.theme", "dark"));
  await page.reload();
  await panel.getByRole("button", { name: "时间线" }).click();
  await list.getByText("审查通过").waitFor();
  await capture("workbench-dark");
  await page.setViewportSize({ width: 390, height: 844 });
  await panel.waitFor({ state: "hidden" });
  await answer.getByText("不同 ID").waitFor();
  await capture("workbench-mobile");
  for (const selector of [".mh-timeline-scroll", ".mh-composer", ".room-header", ".mh-table-scroll"]) {
    assert(await page.locator(selector).evaluate(e => e.scrollWidth <= e.clientWidth + 1), selector + " overflows");
  }
  await page.setViewportSize({ width: 1440, height: 940 });
  const outgoing = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/messages"));
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const accepted = await outgoing;
  assert.equal(accepted.status(), 202);
  const body = accepted.request().postDataJSON();
  assert.deepEqual(body.sourceEventIds, [technical.id]);
  assert.equal(body.text, "请解释这些限制。");
  await page.locator(".mh-draft-quote").waitFor({ state: "hidden" });
  await page.locator('article[data-kind="agent_message"]').getByText("引用已送达 reply", { exact: true }).waitFor({ timeout: 15_000 });
  const attempts = async () => (await readFile(join(root, "attempts"), "utf8")).trim().split("\n").map(line =>
    JSON.parse(line) as { prompt: string; handle: string; sessionId: string });
  const [first] = await attempts();
  assert.equal(first!.handle, "astra");
  assert(first!.prompt.includes("固定数据下，遗漏的两条已经补回"));
  await page.locator(".mh-source-quote").filter({ hasText: "#" + technical.id }).first().waitFor();
  await writeFile(join(root, "step"), JSON.stringify({ name: "旧引用已送达", outcome: "ok" }));
  // 紧凑布局在高窗口里能同时看到前后两轮。用矮窗口明确制造离开底部的阅读位置。
  await page.setViewportSize({ width: 1440, height: 680 });
  const scroller = page.locator(".mh-timeline-scroll");
  await scroller.evaluate(view => { view.scrollTop = 0; });
  await article(short.id).getByText("引用追问").click();
  await editor.fill("这段具体指什么？");
  await page.getByRole("button", { name: "滚动到底部" }).click();
  await page.getByRole("button", { name: "滚动到底部" }).waitFor({ state: "hidden" });
  assert(await scroller.evaluate(view => view.scrollHeight - view.clientHeight - view.scrollTop < 2));
  await page.setViewportSize({ width: 1440, height: 940 });
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await page.locator('article[data-kind="agent_message"]').getByText("旧引用已送达 reply", { exact: true }).waitFor({ timeout: 15_000 });
  const second = (await attempts())[1]!;
  assert.equal(second.sessionId, first!.sessionId);
  assert(second.prompt.includes(short.contentText!), "A quoted reply before the dialogue cursor must reach the resumed ACP session");
  await page.locator(".mh-source-quote").filter({ hasText: "#" + short.id }).click();
  await page.locator('#event-' + short.id + '[data-memory-target="true"]').waitFor();
  await article(short.id).getByText("让 Neon 解释").click();
  await page.getByRole("status", { name: "消息接收方" }).filter({ hasText: "直聊 @neon" }).waitFor();
  await page.getByRole("button", { name: "移除引用" }).click();
  await editor.fill("");
  await page.getByRole("button", { name: /(?:发给|切回) @astra/ }).click();
  await page.getByRole("button", { name: /^历史记录排序/ }).click();
  await article(reply.id).getByText("引用追问").waitFor();
  await panel.getByText("当前对话", { exact: true }).waitFor();
  await capture("workbench-daily");
  // 发送两条相同角色的临时状态，验证单停的出站请求精确绑定回合。
  const action = runtime["core"].append(active, { kind: "human_message", actorId: "operator", actorType: "human", contentText: "按这个方案执行，接口保持不变。" });
  const running = { ...active.taskState, taskSourceEventId: action.id, inboxGroup: "running" as const, organization: {
    request: action.contentText!, revisionCount: 0, phase: "astra" as const, target: room.taskState.organization!.target,
    nodes: nodes.map(node => ({ ...node, status: "running" as const, workerStage: "running" as const })),
    engineering: { stage: "implement" as const, acceptance: ["保持接口不变，逐页核对导出结果。"], acceptanceRevision: 3 },
  } };
  runtime["core"].emit(active.id, "room.state_changed", { status: "coding", taskState: running, hasActiveJob: true,
    activeRoleIds: ["ferry"], activeTurnIds: ["one", "two"] });
  for (const [i, turnId] of ["one", "two"].entries()) {
    runtime["core"].emit(active.id, "agent.chunk", { turnId, nodeId: nodes[i]!.id, roleId: "ferry",
      channel: "text", delta: "后台内容", startedAt: now });
  }
  const parallel = page.getByRole("region", { name: "后台执行" });
  await parallel.getByText("2 项并行处理").waitFor();
  assert.equal(await parallel.locator("li").count(), 0);
  assert.equal(await page.getByRole("button", { name: "全部停止" }).count(), 1);
  await panel.getByText("补跨页回归用例", { exact: true }).waitFor();
  await editor.fill("再加一组所有记录创建时间相同的样本。");
  await capture("workbench-parallel");
  await parallel.getByText("2 项并行处理").click();
  await parallel.locator("li").nth(1).getByText(nodes[1]!.goal!).waitFor();
  await page.route("**/turns/*/stop", route => route.fulfill({ status: 200, json: {} }));
  const stopped = page.waitForRequest(request => request.url().endsWith("/turns/two/stop"));
  await parallel.locator("li").nth(1).getByRole("button", { name: "停止 @ferry" }).click();
  await stopped;
  assert(!requests.some(path => path.endsWith("/turns/one/stop")));
  await page.getByRole("button", { name: /^每周趋势核对/ }).click();
  await page.locator(".mh-human-text h3").filter({ hasText: "验证要求" }).waitFor();
  assert.equal(await page.locator(".mh-human-text li").count(), 2);
  await page.getByRole("button", { name: /^说明晚于验收/ }).click();
  const lateAnswer = article(lateBrief.id);
  await lateAnswer.getByText("已经完成。").waitFor();
  assert.equal(await article(lateResult.id).count(), 0);
  await lateAnswer.getByText("查看记录").click();
  const lateReport = receipt(lateBrief.id);
  await lateReport.getByText("提交 " + commit.slice(0, 9)).waitFor();
  await lateReport.getByText("树 " + tree.slice(0, 9)).waitFor();
  await lateReport.getByText(/未验证 · 导出期间/).waitFor();
  await lateReport.getByText("技术原文 #" + lateResult.id).click();
  await page.locator('#event-' + lateResult.id + '[data-memory-target="true"]').getByText(lateResult.contentText!).waitFor();
  assert.deepEqual(errors, []);
  console.log("PASS workbench Chrome, initial answer + editor + tasks " + initial + " ms. Linked evidence, room drafts, task history, same-role stop, Markdown and mobile.");
} finally {
  await browser?.close();
  await vite?.close();
  await http?.close();
  await runtime.close();
  store.close();
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
