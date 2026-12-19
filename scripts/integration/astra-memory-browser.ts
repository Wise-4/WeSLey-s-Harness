import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { RoomRuntime } from "../../packages/server/src/runtime/room-runtime.js";
import { Store, type RoomRecord } from "../../packages/server/src/storage/store.js";
import { startHttpServer } from "../../packages/server/src/transport/http-server.js";
import { McpBridge } from "../../packages/server/src/transport/mcp-bridge.js";
import { launchTestBrowser } from "./fixtures/test-browser.js";

const webPackage = new URL("../../packages/web/", import.meta.url);
const { preview } = await import(createRequire(new URL("package.json", webPackage)).resolve("vite"));
const root = await realpath(await mkdtemp(join(tmpdir(), "astra-memory-")));
const snapshots = process.env.MYHARNESS_WORKBENCH_PREVIEW;
const store = new Store(join(root, "data.sqlite"));
const runtime = new RoomRuntime(store, root, new McpBridge());
let http: Awaited<ReturnType<typeof startHttpServer>> | undefined;
let vite: Awaited<ReturnType<typeof preview>> | undefined;
let browser: Awaited<ReturnType<typeof launchTestBrowser>> | undefined;
const now = Date.now();
const content = "大任务先给结论，再展开依据。";
const correction = "先写结论，再列对照数据和未验证范围。";
const draft = "保留这段没发出去的草稿。";

async function createRoom(workspaceId: string, name: string, title: string) {
  const repoRoot = join(root, workspaceId);
  await mkdir(repoRoot);
  await promisify(execFile)("git", ["init", "--initial-branch=main", "--template="], { cwd: repoRoot });
  store.workspaces.putWorkspace({ id: workspaceId, name, repoRoot, defaultBranch: "main", createdAt: now });
  const id = "room-" + workspaceId;
  const room: RoomRecord = { id, workspaceId, title, status: "idle", createdAt: now, updatedAt: now,
    taskState: { roomId: id, mandateEpoch: 1, inboxGroup: "idle", team: { astraRoleId: "astra", subagentRoleIds: [], maxConcurrency: 5 } } };
  store.rooms.createRoom(room);
  return room;
}
function question(room: RoomRecord, text: string) {
  return store.roomEvents.appendEvent(room, { kind: "human_message", actorType: "human", actorId: "operator", contentText: text });
}
try {
  store.roles.putRole({ id: "astra", handle: "astra", displayName: "Astra", rolePrompt: "", acpCommand: process.execPath,
    acpArgs: [], profileVersion: 1, defaultAccess: "discuss" });
  const origin = await createRoom("exports", "报表工作区", "导出报表漏数");
  const foreign = await createRoom("orders", "订单工作区", "分页约束讨论");
  const original = question(foreign, "订单列表必须按创建时间和唯一 ID 稳定排序。");
  for (const [questionText, reply] of [
    ["同一秒出现多笔订单时，先后顺序怎么定？", "先按创建时间倒序，再按唯一 ID 倒序，同一时间的订单也能固定顺序。"],
    ["翻页时如何检查漏单？", "先固定订单集合，逐页比对 ID，再分别统计重复和遗漏。"],
  ]) {
    question(foreign, questionText!);
    store.roomEvents.appendEvent(foreign, { kind: "agent_message", actorId: "astra", actorType: "agent", contentText: reply,
      payload: { sideDiscussion: true, stopReason: "end_turn" } });
  }
  for (let i = 0; i < 80; i++) question(foreign, "后续样本 " + i);
  store.rooms.setRoomArchived(foreign.id, now, now);
  const local = question(origin, "对照报告先给结论，再给验证细节。");
  store.memory.proposeMemory("brief-first", content, "几次交付都先查看了结论，随后才核对验证记录。这也可能只适用于本项目。", local);
  store.memory.proposeMemory("short-first", "默认省略命令输出。", "最近几次对话都只查看了验证摘要。", local);
  runtime.memoryProfiles.upsert(origin, "astra", { target: "facts", action: "upsert", key: "report-format", section: "报表",
    content: local.contentText, reason: "项目报表约束", provenance: { kind: "explicit", sourceEventId: local.id, quote: local.contentText } });
  for (const [questionText, reply] of [
    ["导出结果为什么会少两条？", "有几条记录的创建时间相同。翻页时顺序变了，两条重复，另两条没有出现。"],
    ["接口需要调整吗？", "可以保留原来的接口和分页参数。只要在时间相同时用唯一 ID 确定顺序。"],
    ["验证时除了总数，还要对比什么？", "逐个对照 ID。总数相同也可能有重复项，掩盖了遗漏。"],
    ["复测用什么数据？", "固定 60 条记录，每页 20 条，连续导出 10 轮。"],
    ["这个结果覆盖并发写入吗？", "还没有。翻页时插入新记录，需要另做一次验证。"],
    ["历史项目里有没有类似问题？", "可以先找同样按创建时间分页的项目，核对当时的排序约束。"],
  ]) {
    question(origin, questionText!);
    store.roomEvents.appendEvent(origin, { kind: "agent_message", actorId: "astra", actorType: "agent", contentText: reply,
      payload: { sideDiscussion: true, stopReason: "end_turn" } });
  }
  const hit = { workspaceId: foreign.workspaceId, workspaceName: "订单工作区", roomId: foreign.id,
    sourceEventId: original.id, title: "分页排序要求", id: 1, snippet: "", createdAt: now };
  const message = store.roomEvents.appendEvent(origin, { kind: "agent_message", actorId: "astra", actorType: "agent",
    contentText: "订单列表也遇到过同一秒有多条记录的情况。可以参考当时的排序要求。",
    payload: { sideDiscussion: true, memorySources: [hit, hit] } });
  for (let i = 0; i < 14; i++) question(origin, "补充材料 " + i);
  http = await startHttpServer(runtime, async () => assert.fail("Opening memory must not start a model turn"));
  const proxy = { target: http.url, changeOrigin: true, headers: { origin: http.url } };
  vite = await preview({ root: fileURLToPath(webPackage), configFile: false,
    preview: { host: "127.0.0.1", port: 0, proxy: { "/api": proxy, "/ws": { ...proxy, ws: true } } } });
  browser = await launchTestBrowser();
  const page = await browser.newPage({ viewport: { width: 1400, height: 890 } });
  const errors: string[] = [];
  const requests: { path: string; method: string; body?: unknown }[] = [];
  page.setDefaultTimeout(8000);
  page.on("pageerror", e => errors.push(e.message));
  page.on("request", request => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith("/api/")) requests.push({ path: pathname, method: request.method(), body: request.postDataJSON() });
  });
  await page.addInitScript(() => localStorage.setItem("myharness.theme", "light"));
  const capture = async (name: string) => {
    if (!snapshots) return;
    await mkdir(snapshots, { recursive: true });
    await page.screenshot({ path: join(snapshots, "workbench-" + name + ".png"), animations: "disabled" });
  };
  const url = vite.resolvedUrls.local[0] + "?workspace=" + origin.workspaceId + "&room=" + origin.id;
  await page.goto(url);
  const editor = page.getByRole("textbox", { name: "发消息" });
  await editor.fill(draft);
  const source = page.locator("#event-" + message.id);
  await page.locator(".mh-timeline-scroll").evaluate(element => {
    element.scrollTop = (element.scrollHeight - element.clientHeight) / 2;
  });
  await source.evaluate(e => e.scrollIntoView({ block: "center" }));
  const offset = () => source.evaluate(async e => {
    for (let i = 0; i < 5; i++) await new Promise(requestAnimationFrame);
    return e.getBoundingClientRect().top - document.querySelector(".mh-timeline-scroll")!.getBoundingClientRect().top;
  });
  const top = await offset();
  assert.equal(await source.locator(".mh-memory-badge").count(), 0);
  await source.getByRole("button", {name:"查看记录"}).click();
  const badge = page.locator(".mh-inspector #receipt-" + message.id).getByRole("button", { name: "查看原话 分页排序要求" });
  await badge.waitFor();
  assert.equal(await badge.count(), 1);
  await page.locator(".mh-candidate-count").filter({ hasText: "2" }).waitFor();
  const sibling = { ...origin, id: "sibling", taskState: { ...origin.taskState,roomId:"sibling" } };
  store.rooms.createRoom(sibling);
  store.memory.proposeMemory("sibling","按工作区汇总","另一房间的候选",question(sibling,"按工作区汇总"));
  await page.locator(".mh-candidate-count").filter({hasText:"3"}).waitFor();
  runtime.retention.resolve(sibling,store.memory.candidates(sibling.workspaceId).find(c=>c.key==="sibling")!.id,"dismiss");
  await page.locator(".mh-candidate-count").filter({hasText:"2"}).waitFor();
  assert((await badge.innerText()).includes("订单工作区"));
  assert(!requests.some(item => item.path.includes("/memory/candidates") || item.path.includes("/workspaces/orders/events/")));
  await badge.click();
  await page.locator('#event-' + original.id + '[data-memory-target="true"]').getByText(original.contentText!).waitFor();
  await page.getByRole("button", { name: "恢复房间" }).waitFor();
  assert(await editor.isDisabled());
  await page.getByRole("button", { name: /^分页约束讨论，已归档/ }).waitFor();
  assert(requests.some(item => item.path === "/api/workspaces/orders/events/" + original.id));
  await capture("memory-source");
  await page.getByRole("button", { name: "返回 报表工作区 / 导出报表漏数" }).click();
  await badge.waitFor();
  assert(Math.abs(await offset() - top) <= 2, "Returning from a cross-workspace source must restore the reading anchor");
  assert((await editor.innerText()).includes(draft));
  assert(!requests.some(item => item.path.endsWith("/messages") || item.path.includes("/memory/candidates")));
  // 模拟过期或串房的来源响应，不能把用户带到不一致的目标。
  await page.route("**/workspaces/orders/events/" + original.id,
    route => route.fulfill({ json: { ...original, roomId: origin.id } }), { times: 1 });
  await badge.click();
  await page.getByText("原话与该记忆的房间信息不一致。").waitFor();
  assert((await editor.innerText()).includes(draft));
  await page.getByRole("button", { name: "关闭提示" }).click();
  const memory = page.getByRole("tab", { name: /^记忆/ });
  const firstLoad = page.waitForResponse(response => response.url().includes("/memory/candidates?"));
  await memory.click();
  await page.locator(".mh-candidate-count").filter({ hasText: "2" }).waitFor();
  const pending = page.locator(".mh-pending-memory").filter({ hasText: content });
  const dismiss = page.locator(".mh-pending-memory").filter({ hasText: "默认省略命令输出" });
  await pending.getByText("为什么建议记住？").click();
  await pending.getByText("查看原话 #" + local.id).click();
  await page.locator('#event-' + local.id + '[data-memory-target="true"]').waitFor();
  assert.equal(await page.locator("[data-semantic]").getAttribute("data-semantic"), (await (await firstLoad).json()).semantic);
  await capture("memory");
  await dismiss.getByText("忽略", { exact: true }).click();
  await page.locator(".mh-candidate-count").filter({ hasText: "1" }).waitFor();
  assert(!runtime.memoryProfiles.read("preference", undefined).markdown.includes("省略命令"));
  await pending.getByText("改写", { exact: true }).click();
  await pending.getByRole("textbox").fill(correction);
  await page.getByRole("button", { name: "确认记住" }).click();
  const undo = page.getByRole("button", { name: "撤销确认" });
  await undo.waitFor();
  await page.locator(".mh-memory-profile-text").filter({ hasText: correction }).waitFor();
  // 档案由 HTTP 返回，工作区数量是独立 WS 帧，不能假设两个响应的先后顺序。
  await page.locator(".mh-candidate-count").waitFor({state:"detached"});
  assert.equal(await page.locator(".mh-candidate-count").count(), 0);
  const post = requests.filter(item => item.method === "POST" && item.path.includes("/memory/candidates/"));
  assert.deepEqual(post.map(item => item.body), [
    { roomId: origin.id, action: "dismiss" }, { roomId: origin.id, action: "accept", content: correction },
  ]);
  const preference = page.locator(".mh-memory-profile").filter({ hasText: correction });
  await preference.getByText("条目来源 · 1").click();
  await preference.getByRole("button", { name: /报表工作区 · 原文/ }).click();
  await page.locator('[data-memory-target="true"]').getByText("你确认的个人偏好").waitFor();
  await page.getByRole("button", { name: "查看原话 建议所依据的原话" }).waitFor();
  await capture("memory-confirmed");
  await memory.click();
  await undo.click();
  await page.getByText("已撤销这次更新。").waitFor();
  assert.equal(store.memory.candidates(origin.workspaceId).length, 0);
  assert(!runtime.memoryProfiles.read("preference", undefined).markdown.includes(correction));
  const references = page.locator(".mh-inspector-sources");
  await references.getByRole("button", { name: "查看原话 分页排序要求" }).click();
  await page.getByRole("button", { name: "返回 报表工作区 / 导出报表漏数" }).click();
  await page.locator(".mh-memory-workspace").waitFor();
  assert.equal(await memory.getAttribute("aria-selected"), "true");
  const fact = "项目对照时先固定同一批订单。";
  store.memory.proposeMemory("batch", fact, "核对项目约束", local, "facts");
  await page.locator(".mh-pending-memory").filter({hasText:fact}).getByText("确认记住").click();
  await page.getByText("已确认并更新项目事实。").waitFor();
  await page.locator(".mh-pending-memory").waitFor({state:"detached"});
  assert(runtime.memoryProfiles.read("facts",origin.workspaceId).markdown.includes(fact));
  assert(!runtime.memoryProfiles.read("preference").markdown.includes(fact));
  await undo.click();
  await page.getByText("已撤销这次更新。").waitFor();
  assert(!runtime.memoryProfiles.read("facts",origin.workspaceId).markdown.includes(fact));
  // 在旧版基础上编辑时，刷新记忆不能让草稿冒用另一位编辑者刚提交的版本。
  const before = runtime.memoryProfiles.read("facts", origin.workspaceId);
  const localDraft = before.markdown + "\n本地草稿。\n";
  await page.getByRole("button", { name: "编辑项目事实" }).click();
  const facts = page.getByRole("textbox", { name: "项目事实 Markdown" });
  await facts.fill(localDraft);
  const newer = runtime.memoryProfiles.save("facts", origin.workspaceId, before.markdown + "\n并发更新。\n", before.revision);
  const refreshed = page.waitForResponse(r => r.url().includes("/memory/profile?target=facts"));
  await page.getByRole("button", { name: "刷新记忆" }).click();
  assert.equal((await (await refreshed).json()).revision, newer.revision);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const save = page.getByRole("button", { name: "保存", exact: true });
  const conflict = page.waitForResponse(r => r.request().method() === "PUT" && r.url().includes("/memory/profile?target=facts"));
  await save.click();
  assert.equal((await conflict).status(), 409);
  await page.getByText("档案已有更新，草稿已保留。核对最新版本后再保存。").waitFor();
  assert.equal(await facts.inputValue(), localDraft);
  assert.equal(runtime.memoryProfiles.read("facts", origin.workspaceId).revision, newer.revision);
  await page.getByRole("button", { name: "保留草稿继续编辑" }).click();
  await facts.fill(newer.markdown + "\n本地草稿。\n");
  await save.click();
  await page.getByText("已保存。", { exact: true }).waitFor();
  assert.equal(runtime.memoryProfiles.read("facts", origin.workspaceId).markdown, newer.markdown + "\n本地草稿。\n");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator(".mh-chat-dock").waitFor({ state: "hidden" });
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  if (!await memory.isVisible()) await page.getByRole("button", { name: "打开工作舞台" }).click();
  await memory.click();
  const panel = page.locator(".mh-inspector");
  await panel.locator("[data-semantic]").waitFor();
  assert(await panel.evaluate(element => element.scrollWidth <= element.clientWidth + 1));
  await capture("memory-mobile");
  // 生产服务另行验证索引质量。这里仅覆盖暂不可用、构建中与恢复就绪时的文案。
  for (const [semantic, label] of [["standby", "按需启动"], ["indexing", "语义索引构建中"], ["ready", "语义检索已就绪"], ["unavailable", "语义检索不可用"]] as const) {
    await page.route("**/memory/candidates?*", route => route.fulfill({ json: { semantic, candidates: [] } }), { times: 1 });
    await page.getByRole("button", { name: "刷新记忆" }).click();
    await panel.locator('[data-semantic="' + semantic + '"]').filter({ hasText: label }).waitFor();
  }
  assert(!requests.some(item => item.method === "DELETE" || item.path.endsWith("/messages")));
  assert.deepEqual(errors, []);
  console.log("PASS Chrome memory: cross-workspace archived source, exact return anchor + draft, lazy candidates, attribution, dismiss/edit/accept and undo.");
} finally {
  await browser?.close();
  await vite?.close();
  await http?.close();
  await runtime.close();
  store.close();
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
