import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { WebSocketRoute } from "playwright";
import { resolveMessageRoutePreview } from "../../packages/shared/src/index.js";
import type { MessageDraft, RoomDetail } from "../../packages/web/src/shared/types.js";
import { launchTestBrowser } from "./fixtures/test-browser.js";

const workspaceId = "addressed-workspace";
const roomId = "addressed-room";
const roles = [{ id: "engineer", handle: "astra" }, { id: "interpreter", handle: "neon" }, { id: "other", handle: "ferry" }];
const taskState: RoomDetail["taskState"] = {
  roomId, mandateEpoch: 3, inboxGroup: "decision", pauseReason: "Turn stopped by operator",
  team: { neonRoleId: "interpreter", astraRoleId: "engineer", subagentRoleIds: [], maxConcurrency: 2 },
  organization: { phase: "astra", flowVersion: 9, request: "original task", revisionCount: 0, nodes: [] },
};
const background = "这是 agy 对话 id：abc-123 @astra\n1、核对现状\n2、验证 neon 的审计";
const astra = { kind: "direct", roleId: "engineer" };
const neon = { kind: "direct", roleId: "interpreter" };
const teamRoute = { kind: "team", roleId: "engineer" };
const preview = (text: string, roleId?: string, team?: "team") => resolveMessageRoutePreview(
  { text, recipient: team }, roles, { taskState }, { conversationRoleId: roleId });
assert.deepEqual(preview(background), astra);
assert.deepEqual(preview("背景已经写清楚了。\n@astra\n请核对。"), astra);
assert.deepEqual(preview("没有点名的追问", "engineer"), astra);
assert.deepEqual(preview("回到方案", "engineer", "team"), teamRoute);
assert.deepEqual(preview("  @neon 帮我解释", "engineer"), { kind: "direct", roleId: "interpreter" });
assert.deepEqual(preview("@astra 直接继续", undefined, "team"), astra);
for (const text of ["引用旧消息里的 @astra 来举例", "只是提到了 @astra", "已经核对。 @astra", "请看 `@astra`",
  "> @astra\n\n讲讲这段引文", "~~~text\n@astra\n~~~", "    @astra\n\n解释这段代码", "contact@astra.example"]) {
  assert.deepEqual(preview(text), teamRoute, text);
}
for (const text of ["@astra @neon 请接手", "背景 @astra @neon\n后续问题", "@astra 请核对\n@neon", "资料如下\n@astra @neon @未知", "@missing 请核对"]) {
  assert.equal(preview(text).kind, "invalid", text);
}
assert.deepEqual(resolveMessageRoutePreview({ text: background }, roles, { taskState }), astra);
assert.deepEqual(resolveMessageRoutePreview({ text: "没有点名的追问" }, roles, { taskState }), teamRoute);
assert.deepEqual(resolveMessageRoutePreview({ text: "@astra 原路由" }, roles, { taskState }), astra);

const room: RoomDetail = {
  id: roomId, workspaceId, title: "实际问题复现", status: "paused", taskState, createdAt: 1, updatedAt: 1, archivedAt: null,
  events: [], sessions: [], liveTurns: [], streamSeq: 1, conversationRoleId: "engineer",
  displayState: {status:"paused",inboxGroup:"decision",conversationRoleId:"engineer"},
  resumeTarget: { kind: "conversation", roleId: "engineer", requestEventId: 18 }, organizationResumeRoleId: "engineer",
};
room.events = Array.from({ length: 26 }, (_, n) => ({
  workspaceId, roomId, id: n + 23, seq: n + 1, actorId: n % 2 ? "engineer" : "operator", actorType: n % 2 ? "agent" : "human",
  mandateEpoch: 1, kind: n % 2 ? "agent_message" : "human_message", contentText: "用相同样本复核分页边界。".repeat(4),
  createdAt: n + 1, payload: n % 2 ? { sideDiscussion: true, stopReason: "end_turn" } : { recipientRoleId: "engineer" },
}));
room.events.push({ workspaceId, roomId, id: 51, seq: 28, actorType: "agent", actorId: "engineer", mandateEpoch: 3, kind: "work_proposed",
  contentText: "优先修正执行风险，再验证真实链路。", createdAt: 28, payload: { scope: "dialogue" } });
const other = {...room, id: "another-room", title: "另一个房间", displayState: undefined};
const webRequire = createRequire(new URL("../../packages/web/package.json", import.meta.url));
const { preview: serve } = await import(webRequire.resolve("vite"));
const server = await serve({ root: fileURLToPath(new URL("../../packages/web", import.meta.url)), configFile: false,
  preview: { host: "127.0.0.1", port: 0 } });
try {
  const browser = await launchTestBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1350, height: 860 } });
    const url = new URL(server.resolvedUrls.local[0]);
    url.search = `?workspace=${workspaceId}&room=${roomId}`;
    const errors: string[] = [];
    page.on("pageerror", e => errors.push(e.message));
    const requests: Array<{ path: string; body: unknown }> = [];
    const preset = { id: "codex-acp", label: "Codex", acpCommand: "node", acpArgs: ["fixture.js"] };
    let refreshed = false, loseReceipt = false;
    let diffLoads = 0;
    let showProposal = false, proposalLoads = 0;
    const branch = "feat/uv-inline";
    const head = "a".repeat(40);
    let socket: WebSocketRoute | undefined, workspaceSocket: WebSocketRoute | undefined;
    let nextList: {entered: () => void; release: Promise<void>} | undefined;
    await page.routeWebSocket("**/ws?*", ws => {
      const params = new URL(ws.url()).searchParams;
      if (params.get("roomId") === roomId) socket = ws;
      if (params.get("workspaceActivity") === "all") workspaceSocket = ws;
    });
    await page.route("**/api/**", async route => {
      const request = route.request();
      const { pathname } = new URL(request.url());
      let json: unknown = [], status = 200;
      if (pathname === "/api/workspaces") json = [{id: workspaceId, name: "Fixture", defaultBranch: "main", repoRoot: server.config.root, createdAt: 1}];
      else if (pathname === `/api/workspaces/${workspaceId}/rooms`) {
        json = [room,other];
        if (nextList) {
          json = [room,other,{...other,id:"list-marker",title:"列表已刷新"}];
          const hold = nextList; nextList = undefined; hold.entered(); await hold.release;
        }
      }
      else if (pathname === "/api/roles") json = roles.map(r => ({...r, displayName: r.handle, defaultAccess: "discuss",
        acpCommand:preset.acpCommand, acpArgs:preset.acpArgs, model:"previous", effort:"high"}));
      else if (pathname === "/api/roles/presets") json = [preset];
      else if (pathname.includes("/worker-feedback/")) json = { attempts: [], experience: { revision: 0, note: "" } };
      else if (pathname === "/api/roles/presets/codex-acp/options") {
        const params = new URL(request.url()).searchParams;
        if (params.get("refresh") === "1") refreshed = true;
        const choices = (key: string, values: string[]) => ({key, options: values.map(value => ({value, name:value}))});
        json = {configOptions: [choices("model", refreshed ? ["previous","latest"] : ["previous"]),
          choices("effort", params.get("model") === "latest" ? ["high","persistent"] : ["high"])]};
      }
      else if (pathname === `/api/rooms/${roomId}`) json = room;
      else if (pathname.endsWith("/milestones")) json = { milestones: [], throughId: 0 };
      else if (pathname.endsWith("/proposal")) {
        proposalLoads++;
        json = showProposal ? {
        proposal: {eventId: 51, seq: 28, summary: "优先修正执行风险，再验证真实链路。", roleId: "engineer",
          branches: [{branch:"main",head:"b".repeat(40)},{branch,head}], suggestedBranch: branch},
        } : {};
      }
      else if (pathname.endsWith("/delivery/preflight") || pathname.endsWith("/delivery/target")) {
        const changed=pathname.endsWith("/target");
        if(changed) requests.push({path:pathname,body:request.postDataJSON()});
        json={defaultBranch:changed?"feat/new":branch,defaultHead:head,taskHead:"c".repeat(40),taskBranch:"feat/myharness-test-1",
          mode:"fast_forward",conflicts:[],baseHead:head,baseBranch:branch,proposedBranch:"feat/new",originalBranch:branch,
          alternatives:changed?[]:[{branch:"feat/new",checkedOut:false}],targetVersion:changed?"current":undefined};
      }
      else if (pathname.endsWith("/diffs")) { diffLoads++; json = {files:[],stat:"",patch:""}; }
      else if (pathname.endsWith("/diff-review")) json = {notes:[]};
      else if (pathname.endsWith("/files")) json = {source:"repo",paths:[],truncated:false};
      else if (pathname.endsWith("/delivery/merge")) {
        requests.push({path:pathname,body:request.postDataJSON()});
        json = {defaultBranch:"feat/new",commitSha:"c".repeat(40),mode:"fast_forward"};
      }
      else if (request.method() === "POST") {
        requests.push({path: pathname, body:request.postDataJSON()}); status = 202; json = {};
        if (loseReceipt) { loseReceipt = false; status = 503; json = {error:"测试回执丢失"}; }
      }
      await route.fulfill({ json, status });
    });
    let releaseEditor!: () => void;
    const editorReady = new Promise<void>(resolve => { releaseEditor = resolve; });
    await page.route("**/MarkdownComposer-*.js", async route => { await editorReady; await route.continue(); });
    await page.goto(url.href, { waitUntil: "domcontentloaded" });
    const address = page.getByRole("status", {name:"消息接收方"});
    const editor = page.getByRole("textbox", {name:"发消息"});
    const send = page.getByRole("button", {name:"发送",exact:true});
    async function action(suffix: string, click: () => Promise<void>, body: unknown) {
      const response = page.waitForResponse(r=>r.url().endsWith(suffix) && r.request().method()==="POST");
      await click(); assert.equal((await response).status(),202);
      assert.deepEqual(requests.at(-1), {path:`/api/rooms/${roomId}`+suffix,body});
    }
    const badge = page.getByRole("status",{name:"房间状态"});
    const backgroundTask = page.locator(".room-task-context details");
    const row = (group: string, text: string) => page.locator(`.mh-inbox-group[data-group="${group}"]`).getByRole("button",{name:text,exact:true});
    const atBottom = async () => {
      const transcript = page.locator(".mh-timeline-scroll");
      await transcript.waitFor();
      const gap = await transcript.evaluate(async node => {
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        return node.scrollHeight - node.scrollTop - node.clientHeight;
      });
      assert(gap < 2, "Opening a conversation must stay at its newest reply, got " + gap + "px of hidden content");
    };
    try { await atBottom(); } finally { releaseEditor(); }
    await editor.waitFor();
    await atBottom();
    await page.getByRole("button", {name:"角色管理",exact:true}).click();
    const model = page.getByRole("combobox",{name:"模型",exact:true});
    const effort = page.getByRole("combobox",{name:"思考深度（effort）",exact:true});
    const refresh = page.getByRole("button",{name:"刷新模型"});
    await refresh.click();
    await model.selectOption("latest");
    await effort.selectOption("persistent");
    await model.selectOption("previous");
    await refresh.waitFor();
    assert.equal(await effort.inputValue(),"");
    await page.getByRole("button",{name:"取消",exact:true}).click();
    await badge.filter({hasText:"与 @astra 的对话已中断"}).waitFor();
    await row("decision","实际问题复现，与 @astra 的对话已中断").waitFor();
    assert.equal((await address.innerText()).trim(),"直聊 @astra","Empty composer must name the persisted partner");
    await action("/resume",()=>page.getByRole("button",{name:"继续与 @astra 对话",exact:true}).click(),{target:"conversation",requestEventId:18});
    assert(!(await page.getByRole("button",{name:"恢复 @neon 的主任务"}).isVisible()));
    await backgroundTask.locator("summary").click();
    await action("/resume",()=>page.getByRole("button",{name:"恢复 @astra 的主任务"}).click(),{target:"organization"});
    await editor.fill("沿用原对话，不重新点名");
    assert.equal((await address.innerText()).trim(),"直聊 @astra");
    await action("/messages",()=>send.click(),{text:"沿用原对话，不重新点名"});
    await editor.locator(".cm-placeholder").waitFor();
    await page.getByRole("button",{name:"切回团队"}).click();
    await page.getByRole("button",{name:"切回 @astra"}).click();
    assert.equal((await address.innerText()).trim(),"直聊 @astra");
    await page.getByRole("button",{name:"切回团队"}).click();
    await editor.fill("提交新的问题");
    assert.equal((await address.innerText()).trim(),"团队 · @astra");
    await action("/messages",()=>send.click(),{text:"提交新的问题",recipient:"team"});
    await editor.locator(".cm-placeholder").waitFor();
    assert(socket,"the real room socket should be subscribed");
    // The daemon cleared its conversation cursor. The old recipient and button must disappear
    // even when the current conversation is not present on the loaded history page.
    Object.assign(room,{displayState:undefined,conversationRoleId:undefined,resumeTarget:undefined,organizationResumeRoleId:undefined,status:"idle",streamSeq:2});
    room.taskState = {...taskState,organization:undefined,pauseReason:undefined,inboxGroup:"idle"};
    socket.send(JSON.stringify({roomId,seq:2,type:"room.state_changed",ts:2,payload:{
      status:room.status,taskState:room.taskState,hasActiveJob:false,
    }}));
    await address.filter({hasText:"团队 · @astra"}).waitFor();
    assert.equal(await page.getByRole("button",{name:"继续与 @astra 对话",exact:true}).count(),0);
    assert.equal((await badge.innerText()).trim(),"空闲");
    await row("idle","实际问题复现，空闲").waitFor();
    // Clipboard-like multiline input with the address at the end of the context line.
    await editor.fill(background);
    assert.equal((await address.innerText()).trim(),"直聊 @astra");
    await action("/messages",()=>send.click(),{text:background});
    await editor.locator(".cm-placeholder").waitFor();
    await editor.fill("@astra @neon 继续");
    await page.getByText("直聊一次只能点名一个角色",{exact:true}).waitFor();
    assert(await send.isDisabled());
    await editor.fill("");
    Object.assign(room,{streamSeq:3, conversationRoleId:"engineer", resumeTarget:{kind:"conversation",roleId:"engineer",requestEventId:24,reconcile:true},
      displayState:{status:"paused",inboxGroup:"decision",conversationRoleId:"engineer"}});
    socket.send(JSON.stringify({roomId,seq:3,type:"room.state_changed",ts:3,payload:{status:"idle",taskState:room.taskState,
      conversationRoleId:"engineer",resumeTarget:room.resumeTarget,displayState:room.displayState}}));
    await action("/resume",()=>page.getByRole("button",{name:"核对 @astra 的中断现场"}).click(),{target:"conversation",requestEventId:24});
    assert.equal(await page.getByRole("button",{name:"恢复主任务"}).count(),0);
    Object.assign(room,{streamSeq:4,displayState:undefined,conversationRoleId:undefined,resumeTarget:undefined});
    socket.send(JSON.stringify({roomId,seq:4,type:"room.state_changed",ts:4,payload:{status:"idle",taskState:room.taskState,
      conversationRoleId:null,resumeTarget:null}}));
    await address.filter({hasText:"团队 · @astra"}).waitFor();
    assert.equal(await page.getByRole("button",{name:"继续与 @astra 对话",exact:true}).count(),0);
    // The durable Astra main task stays paused in every frame; all primary surfaces follow Astra.
    assert(workspaceSocket);
    function frame(seq:number, displayState:RoomDetail["displayState"], patch:Partial<RoomDetail>={}) {
      Object.assign(room,{...patch,displayState,streamSeq:seq});
      socket!.send(JSON.stringify({roomId,seq,type:"room.state_changed",ts:seq,payload:{
        status:room.status, taskState:room.taskState, displayState, hasActiveJob:room.hasActiveJob,
        conversationRoleId:room.conversationRoleId,resumeTarget:room.resumeTarget,organizationResumeRoleId:room.organizationResumeRoleId,
      }}));
    }
    function otherFrame(seq:number, displayState?:RoomDetail["displayState"], updatedAt = seq) {
      workspaceSocket!.send(JSON.stringify({roomId:other.id,seq,type:"workspace.room_activity",ts:seq,payload:{
        workspaceId,title:other.title,status:"paused",inboxGroup:"decision",displayState,updatedAt,
      }}));
    }
    const active = {status:"discussing",inboxGroup:"running",conversationRoleId:"engineer"} as const;
    const ready = {status:"idle",inboxGroup:"idle",conversationRoleId:"engineer"} as const;
    frame(5,active,{status:"paused",taskState:{...taskState,taskSourceEventId:23},conversationRoleId:"engineer",hasActiveJob:true,resumeTarget:undefined,organizationResumeRoleId:undefined});
    await badge.filter({hasText:"@astra 正在回复"}).waitFor();
    await row("running","实际问题复现，@astra 正在回复").waitFor();
    assert.equal(await badge.getAttribute("data-status"),"discussing");
    assert.equal(await page.locator(".room-notices .notice").count(),0);
    assert(!(await backgroundTask.evaluate(e=>(e as HTMLDetailsElement).open)));

    await backgroundTask.locator("summary").click();
    const abandon = backgroundTask.getByRole("button",{name:"结束后台任务"});
    assert(await abandon.isEnabled(),"ongoing direct chat must not block ending the paused organization job");
    await abandon.click();
    const endDialog = page.getByRole("dialog",{name:"结束任务"});
    await endDialog.getByRole("button",{name:"确认结束"}).waitFor();
    assert((await endDialog.innerText()).includes("保留当前对话"));
    await endDialog.getByRole("button",{name:"取消"}).click();
    await backgroundTask.locator("summary").click();
    otherFrame(1,active,100); // reply event watermark is newer than the durable room row
    await row("running","另一个房间，@astra 正在回复").waitFor();
    otherFrame(2,ready,1); // the side job settled without changing the paused task
    await row("idle","另一个房间，可继续与 @astra 对话").waitFor();
    otherFrame(3,undefined,1);
    await row("decision","另一个房间，已暂停").waitFor();

    // A new listing wins over a stale cached socket event. A frame arriving during the GET wins over that GET.
    const listArrives = () => page.waitForResponse(response=>response.url().endsWith("/workspaces/"+workspaceId+"/rooms"));
    const refreshList = () => page.evaluate(()=>document.dispatchEvent(new Event("visibilitychange")));
    otherFrame(4,active,100);
    await row("running","另一个房间，@astra 正在回复").waitFor();
    await Promise.all([listArrives(),refreshList()]);
    await row("decision","另一个房间，已暂停").waitFor();
    let onEnter!: () => void, onRelease!: () => void;
    const entered = new Promise<void>(resolve=>{onEnter=resolve;});
    const release = new Promise<void>(resolve=>{onRelease=resolve;});
    nextList = {entered:onEnter,release};
    const delayed = listArrives();
    await refreshList();
    await entered;
    otherFrame(5,ready,1);
    await row("idle","另一个房间，可继续与 @astra 对话").waitFor();
    onRelease();
    await delayed;
    await row("decision","列表已刷新，已暂停").waitFor();
    await row("idle","另一个房间，可继续与 @astra 对话").waitFor();

    frame(6,ready,{hasActiveJob:false,resumeTarget:{kind:"organization",roleId:"engineer"},organizationResumeRoleId:"engineer"});
    await badge.filter({hasText:"可继续与 @astra 对话"}).waitFor();
    await row("idle","实际问题复现，可继续与 @astra 对话").waitFor();
    const count = requests.length;
    await page.getByRole("button",{name:"接着问 @astra"}).click();
    assert(await editor.evaluate(e=>e===document.activeElement || e.contains(document.activeElement)));
    assert.equal(requests.length,count);
    assert.equal(await page.getByRole("button",{name:"继续与 @astra 对话",exact:true}).count(),0);
    await backgroundTask.locator("summary").click();
    assert(await page.getByRole("button",{name:"恢复 @astra 的主任务"}).isVisible());
    assert((await backgroundTask.innerText()).includes("主任务已暂停"));

    const decision = {kind:"functional" as const,id:"plan",question:"选择验收范围",options:[{id:"current",label:"当前版本"}]};
    frame(7,{...ready,inboxGroup:"decision"},{status:"awaiting_approval",taskState:{...taskState,organization:{...taskState.organization!,phase:"decision",decision}}});
    await row("decision","实际问题复现，待你决定").waitFor();
    assert(await badge.filter({hasText:"待你决定"}).isVisible());
    assert.equal((await address.innerText()).trim(),"直聊 @astra");
    await page.getByText(decision.question,{exact:true}).waitFor();
    frame(8,undefined,{status:"needs_check",taskState:{...taskState,processCheck:{status:"paused"}},resumeTarget:undefined,organizationResumeRoleId:undefined});
    await badge.filter({hasText:"待核对"}).waitFor();
    await page.getByRole("button",{name:"重新核对进程"}).waitFor();
    assert.equal(await page.locator(".room-task-context").count(),0);
    assert.equal(await page.getByRole("button",{name:"交给 Astra 执行",exact:true}).count(),0);
    frame(9,{...ready,conversationRoleId:"interpreter"},{status:"idle",conversationRoleId:"interpreter",
      taskState:{...taskState,organization:undefined,inboxGroup:"idle"}});
    const execute = page.getByRole("button",{name:"交给 Astra 执行",exact:true});
    await execute.waitFor();
    await editor.fill("这份草稿直接给角色");
    await page.getByRole("combobox", { name:"其他直聊角色" }).selectOption("other");
    assert.equal((await address.innerText()).trim(),"直聊 @ferry");
    assert((await editor.innerText()).includes("这份草稿直接给角色"));
    await action("/messages",()=>send.click(),{text:"这份草稿直接给角色",recipientRoleId:"other"});
    await editor.locator(".cm-placeholder").waitFor();
    await page.getByRole("button", { name:"发给 @astra" }).click();
    await editor.fill("正文保留");
    await action("/messages",()=>send.click(),{text:"正文保留",recipientRoleId:"engineer"});
    await editor.locator(".cm-placeholder").waitFor();
    await editor.fill("你派@ferry 完成实现，新建分支，交你负责 review");
    await address.filter({hasText:"派给 @ferry · @neon 审查 · 新建分支"}).waitFor();
    assert(await page.getByRole("button",{name:"派工",exact:true}).isVisible());
    await editor.fill("如果让 @ferry 实现怎么样？");
    await send.waitFor();
    await editor.fill("@neon 帮我解释一下");
    await execute.waitFor({state:"hidden"});
    await editor.fill("按刚才分工实做");
    await address.filter({hasText:"直聊 @neon"}).waitFor();
    await action("/messages",()=>execute.click(),{text:"按刚才分工实做",mode:"work"});
    await editor.locator(".cm-placeholder").waitFor();
    assert.equal(diffLoads, 0, "Reading a V9 room must not fetch unrelated worktree changes");
    showProposal = true;
    frame(10,ready,{status:"paused",conversationRoleId:"engineer",taskState:{...taskState,organization:undefined,mandateEpoch:5}});
    const panel = page.getByRole("complementary",{name:"活体工作舞台"});
    const plan = panel.getByRole("region",{name:"待执行方案"});
    await plan.waitFor();
    await page.getByRole("button",{name:"隐藏工作舞台"}).click();
    await page.getByRole("button",{name:"核对方案 #28 和执行目标"}).click();
    await plan.waitFor();
    assert.equal(await page.locator(".room-task-context").count(),0,"A superseded intake must not cover the new answer");
    await page.getByRole("button",{name:"团队配置",exact:true}).click();
    await page.getByRole("dialog",{name:"团队配置"}).waitFor();
    assert.equal(await page.getByRole("button",{name:"保留方案，改由 Astra 负责"}).count(),0,"Neon-to-Astra handoff must not return");
    await page.getByRole("button",{name:"取消",exact:true}).click();
    assert.equal(await plan.getByLabel("执行基线").inputValue(),branch);
    await editor.fill("这条草稿要保留");
    await action("/messages",()=>plan.getByRole("button",{name:"按方案执行"}).click(),{
      mode:"work", text:"按第 28 条方案执行，目标分支 " + branch, requestId:"proposal:51:" + head, proposal:{eventId:51,branch,head},
    });
    assert((await editor.innerText()).includes("这条草稿要保留"));
    await plan.getByRole("button",{name:"新建分支",exact:true}).click();
    const newName=plan.getByRole("textbox",{name:"新分支名称"});
    const startNew=plan.getByRole("button",{name:"创建分支并执行"});
    await newName.fill("main");
    assert(await startNew.isDisabled());
    await newName.fill("feat/metrics2");
    await editor.fill("go");
    const createPost=page.waitForResponse(response=>response.url().endsWith("/messages")&&response.request().method()==="POST");
    await page.getByRole("button",{name:"执行",exact:true}).click();
    assert.equal((await createPost).status(),202);
    assert.deepEqual((requests.at(-1)!.body as MessageDraft).proposal,{eventId:51,branch,head,newBranch:"feat/metrics2"});
    await editor.locator(".cm-placeholder").waitFor();
    await plan.getByRole("button",{name:"已有分支"}).click();
    await plan.getByLabel("执行基线").selectOption("main");
    await editor.fill("要不要按照路线持续推进？");
    await send.waitFor();
    await editor.fill("按照路线持续推进吧");
    await address.filter({hasText:"执行方案 · @astra"}).waitFor();
    await editor.fill("ok 去改吧");
    await address.filter({hasText:"执行方案 · @astra"}).waitFor();
    const approved = page.waitForResponse(response => response.url().endsWith("/messages") && response.request().method() === "POST");
    await page.getByRole("button",{name:"执行",exact:true}).click();
    assert.equal((await approved).status(),202);
    assert.deepEqual((requests.at(-1)!.body as MessageDraft).proposal,{eventId:51,branch:"main",head:"b".repeat(40)});
    showProposal = false;
    const work: RoomDetail["taskState"] = { ...taskState, mandateEpoch: 6, taskSourceEventId: 60,
      organization:{...taskState.organization!,phase:"astra",target:{repoRoot:"fixture",defaultBranch:branch,head},
        engineering:{stage:"implement",acceptance:["Verify the query"],acceptanceRevision:1},
        nodes:[{id:"first",roleId:"engineer",tier:"subagent",status:"running",planItemKey:"mapping",workerStage:"running",goal:"核对映射",summary:"核对映射",startedAt:1},
          {id:"second",roleId:"engineer",tier:"subagent",status:"waiting",planItemKey:"integration",workerStage:"queued",dependsOn:["mapping"],goal:"回归验证",summary:"回归验证",startedAt:1}] } };
    frame(11,ready,{status:"coding",hasActiveJob:true,taskState:work});
    await panel.getByText("核对映射",{exact:true}).waitFor();
    await panel.getByText(/等待 核对映射/u).waitFor();
    const ending=panel.getByRole("button",{name:"结束任务",exact:true});
    assert(await ending.isEnabled());
    await ending.click();
    await action("/task/end",()=>endDialog.getByRole("button",{name:"确认结束"}).click(),{expectedEpoch:6,taskSourceEventId:60});
    await endDialog.waitFor({state:"hidden"});
    await editor.fill("还需验证空结果");
    const material = page.waitForResponse(r => r.url().endsWith("/messages") && r.request().method() === "POST");
    await page.getByRole("button",{name:"补充给任务"}).click();
    const sentMaterial = await material;
    assert.equal(sentMaterial.status(),202);
    const {requestId, ...supplement} = sentMaterial.request().postDataJSON();
    assert(requestId);
    assert.deepEqual(supplement, {text:"还需验证空结果",mode:"supplement",expectedEpoch:6});
    await panel.getByRole("tab",{name:"变更"}).click();
    await panel.getByText("主仓库没有未提交改动").waitFor();
    assert.equal(diffLoads,1);
    await panel.getByRole("tab",{name:"进展"}).click();
    await panel.getByText("核对映射",{exact:true}).waitFor();
    const conflict = structuredClone(work);
    conflict.organization!.nodes[0]!.workerStage = "conflict";
    frame(12, { ...ready, inboxGroup:"running" }, { taskState:conflict });
    await panel.getByText(/1 项存在冲突/u).waitFor();
    await badge.filter({hasText:"正在实现"}).waitFor();
    await row("running","实际问题复现，正在实现").waitFor();
    assert.equal(await page.locator(".mh-timeline").getByText(/冲突/u).count(),0);
    await page.setViewportSize({width:390,height:844});
    await page.locator(".mh-chat-dock").waitFor({ state: "hidden" });
    if (!await panel.isVisible()) await page.getByRole("button",{name:"打开工作舞台"}).click();
    await panel.getByText("核对映射",{exact:true}).waitFor();
    assert(await panel.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    const commit = "c".repeat(40);
    const result = { kind: "change" as const, commit, acceptedAt: 15, evidenceEventIds: [62,64],
      summary:"已修正分页边界，同一组数据回归通过。", limitations:["尚未测试峰值负载"] };
    const audit = { nodeId:"audit", acceptanceRevision:1, snapshot:{head,indexTree:head,worktreeTree:head},
      summary:"候选的功能验证通过", verdict:"pass" as const, findings:[],
      coverage:{functional:{status:"passed",detail:"边界样例 4/4"},quality:{status:"passed",detail:"接口未改"},
        performance:{status:"unverified",detail:"尚未测试峰值负载"}} as const };
    const finished: RoomDetail["taskState"] = { ...work, finalCommitSha: commit, inboxGroup: "merge",
      deliveryTarget:{repoRoot:"fixture", defaultBranch:branch}, team:taskState.team!,
      organization:{ ...work.organization!, phase:"done",
        nodes:[...work.organization!.nodes.map(node=>({...node,status:"completed" as const,workerStage:"merged" as const})),
          {id:"audit",roleId:"engineer",tier:"subagent",status:"completed",summary:audit.summary,startedAt:1}],
        engineering:{ ...work.organization!.engineering!, stage:"communicate", result, audit } } };
    function append(seq: number, id: number, kind: RoomDetail["events"][number]["kind"], payload: object, text: string) {
      const entry: RoomDetail["events"][number] = { id, workspaceId, roomId, kind, mandateEpoch:6, seq, payload, contentText:text, createdAt:seq,
        actorId:kind === "agent_message" ? "engineer" : "system", actorType:kind === "agent_message" ? "agent" : "system" };
      room.events.push(entry);
      socket!.send(JSON.stringify({roomId,seq,type:"event.appended",ts:seq,payload:entry}));
    }
    const observed = { audience:"progress",configOptions:[{key:"model",currentValue:"fixture-model"}] };
    append(13,60,"agent_message",{nodeId:"first",...observed},"fixture implementation");
    append(14,62,"test_result",{ code:0, output:"fixtures 4/4", audience:"progress" }, "fixture checks");
    append(15,63,"agent_message",{nodeId:"audit",...observed},"fixture review");
    append(16,64,"work_audit",audit,"审查记录");
    append(17,65,"technical_result",{...result, taskSourceEventId:60},result.summary);
    append(18,66,"briefing",{...result, taskSourceEventId:60, technical:true, authorRoleId:"engineer", files:[], verification:""}, result.summary);
    frame(19, { ...ready, inboxGroup:"merge" }, { hasActiveJob:false, status:"idle", taskState:finished });
    await panel.getByRole("button",{name:"预检合入目标分支"}).waitFor();
    await panel.getByText(/独立审查 · 通过 · 与实现者同模型/).waitFor();
    const delivery = await panel.getByRole("button",{name:"预检合入目标分支"}).boundingBox();
    assert(delivery && delivery.y + delivery.height <= 844, "A long completed work list must not push preflight off the screen");
    assert.equal(await panel.getByText("核对映射",{exact:true}).isVisible(),false);
    await panel.getByText("任务分工 · 已整合 2 / 2").click();
    await panel.getByText("核对映射",{exact:true}).waitFor();
    await panel.locator(".mh-pending-coverage").filter({hasText:"尚未测试峰值负载"}).waitFor();
    await badge.filter({hasText:"待合入"}).waitFor();
    await panel.getByRole("button",{name:"审查原文"}).click();
    await page.locator("#event-64[data-memory-target]").waitFor();
    const timeline = page.locator(".mh-timeline");
    assert.equal(await timeline.getByText(result.summary,{exact:true}).count(),1);
    assert.equal(await timeline.getByText(/neon 简报/).count(),0);
    assert.equal(await timeline.locator(".mh-result-limit").count(),0);
    await panel.locator(".mh-result-limit").filter({hasText:"尚未测试峰值负载"}).first().waitFor();
    await page.setViewportSize({width:1350,height:860});
    if (!await panel.isVisible()) await page.getByRole("button",{name:"打开工作舞台"}).click();
    const stage=panel.getByRole("tab",{name:"进展"});
    await stage.click();
    await panel.getByRole("button",{name:"预检合入目标分支"}).click();
    const modal=page.getByRole("dialog",{name:"本地合入预检"});
    await modal.getByText(/当前交付目标与方案中的分支不同/u).waitFor();
    await modal.getByLabel("调整交付目标").selectOption("feat/new");
    const confirm=modal.getByRole("button",{name:"确认合并"});
    assert(await confirm.isDisabled());
    await modal.getByRole("button",{name:"更改目标并重新预检"}).click();
    await modal.getByText(/目标已调整并完成预检/u).waitFor();
    assert.equal(requests.at(-1)?.path,"/api/rooms/"+roomId+"/delivery/target");
    assert(await confirm.isEnabled());
    const sent=page.waitForResponse(r=>r.url().endsWith("/delivery/merge"));
    await confirm.click();
    await sent;
    assert.deepEqual(requests.at(-1)?.body,{expectedDefaultHead:head,expectedTaskHead:commit,expectedTargetVersion:"current"});
    await modal.waitFor({state:"hidden"});
    // 用慢回合的活动次数和时长重建首屏，不复制真实用户内容。
    const before=requests.length;
    let seq=room.streamSeq!;
    for(const [count,duration] of [[60,792155],[50,652717],[24,692443]] as const) {
      const payload={turnId:"slow",roleId:"interpreter",lastSeq:seq,startedAt:Date.now()-duration,text:"",thought:"",
        configOptions:[],tool:[],toolCount:count,toolActivity:[
          {id:"t",title:"读取示例 "+count,status:"completed",category:"read",updatedAt:Date.now()},
          {id:"t2",title:"已过时的并行活动",status:"in_progress",category:"command",updatedAt:Date.now()-1000}]};
      socket!.send(JSON.stringify({roomId,seq:++seq,type:"turn.progress",ts:Date.now(),payload}));
      const evidence=panel.getByRole("button",{name:new RegExp("读取示例 "+count)});
      await evidence.waitFor({timeout:4000});
      await evidence.click();
      await panel.getByRole("tab",{name:"记录",selected:true}).waitFor({timeout:4000});
      await stage.click();
    }
    assert.equal(before,requests.length);
    // 主线直接随房间状态到达。分支列表没有加载，也能从 Neon 的方案切到 Astra 执行。
    const review = {stage:"proposal_review", proposalEventId:51, roleId:"interpreter", verdict:"disagree" as const,
      differences:["新版应补测"], evidenceEventIds:[], impact:"需要核对过滤条件"};
    append(++seq, 69, "work_audit", review, review.impact);
    const mainline = {revision:3, updatedAt:30, goal:{title:"恢复 UV 监控",sourceEventId:23,createdAt:1},
      constraints:[],reviews:[{...review,status:"open" as const,eventId:69,createdAt:30}],proposal:{eventId:51,version:2,title:"修复下载监控",createdAt:30,
        status:"open" as const,options:[{id:"A",label:"先补六个打点"},{id:"B",label:"全局升级"}]}};
    const loads = proposalLoads;
    frame(++seq,ready,{status:"idle",hasActiveJob:false,conversationRoleId:"interpreter",
      taskState:{roomId, team:taskState.team, mandateEpoch:7, inboxGroup:"idle",mainline}});
    const brief = panel.getByRole("region",{name:"需求主线"});
    await brief.getByText("先补六个打点",{exact:false}).waitFor();
    await brief.getByRole("button",{name:/复核意见/}).click();
    await page.locator("#event-69[data-memory-target]").filter({hasText:"新版应补测"}).waitFor({timeout:4000});
    await stage.click();
    assert(!await plan.isVisible());
    assert(await panel.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    await page.setViewportSize({width:1350,height:860});
    await editor.fill("@astra 先给我方案，别动代码");
    await address.filter({hasText:"只读"}).waitFor();
    await send.waitFor();
    assert(!await execute.isVisible());
    const instruction = "@astra 按 A 做，暂不推送";
    await editor.fill(instruction);
    await address.filter({hasText:"执行方案 · @astra"}).waitFor();
    const [start]=await Promise.all([
      page.waitForResponse(r=>r.url().endsWith("/messages")&&r.request().method()==="POST"),
      page.getByRole("button",{name:"执行",exact:true}).click({timeout:5000}),
    ]);
    const sentWork=start.request().postDataJSON() as MessageDraft;
    assert.equal(sentWork.text,instruction);
    assert(sentWork.requestId);
    assert.deepEqual(sentWork.proposalRef,{eventId:51,version:2,selectedOptionId:"A"});
    assert.equal(sentWork.proposal,undefined);
    assert.equal(proposalLoads,loads,"正常开工不依赖分支列表");
    await editor.locator(".cm-placeholder").waitFor();
    const accepted = {...mainline,proposal:{...mainline.proposal,status:"accepted" as const,selectedOptionId:"A"},
      authorization:{status:"active" as const,requestEventId:70,taskSourceEventId:70,createdAt:32,proposalEventId:51,selectedOptionId:"A"}};
    frame(++seq,active,{status:"coding",hasActiveJob:true,taskState:{...work,mainline:accepted,mandateEpoch:8,taskSourceEventId:70,
      organization:{...work.organization!,conversationPlanEventId:51,selectedOptionId:"A",operatorConstraints:["暂不推送"]}}});
    await brief.getByRole("heading",{name:"先补六个打点"}).waitFor();
    await brief.getByText("暂不推送",{exact:true}).waitFor();
    assert(!await panel.getByText("核对映射",{exact:true}).isVisible());
    await page.getByRole("button",{name:"全部停止"}).waitFor();
    for (const [text,mode] of [["@astra 补充这组日志","supplement"],["@astra 把打点修了","steer"]] as const) {
      await editor.fill(text);
      loseReceipt = mode === "steer";
      const [response] = await Promise.all([page.waitForResponse(r=>r.url().endsWith("/messages")), send.click()]);
      const body = response.request().postDataJSON();
      assert(body.requestId && body.mode === mode && body.expectedEpoch === 8, JSON.stringify(body));
      if (mode === "steer") {
        assert.equal(response.status(), 503);
        await page.getByText("测试回执丢失", { exact:true }).first().waitFor({timeout:4000});
        frame(++seq, active, {taskState:{ ...room.taskState, mandateEpoch:9,
          organization:{ ...room.taskState.organization!, operatorConstraints:["已切换到新版本"] } }});
        await brief.getByText("已切换到新版本").waitFor({timeout:4000});
        const [retry] = await Promise.all([page.waitForResponse(r=>r.url().endsWith("/messages")), send.click()]);
        assert.deepEqual(retry.request().postDataJSON(), body);
      }
      await editor.locator(".cm-placeholder").waitFor();
    }
    await panel.getByText("执行详情与任务分工").click();
    await panel.getByText("核对映射",{exact:true}).waitFor();
    assert.deepEqual(errors,[]);
    console.log("PASS V9 addressed routing, bound resume/reconciliation and foreground status across room/workspace sockets, real decisions and process checks");
  } finally { await browser.close(); }
} finally { await server.close(); }
