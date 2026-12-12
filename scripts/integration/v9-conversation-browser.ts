import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { WebSocketRoute } from "playwright";
import { resolveMessageRoutePreview } from "../../packages/shared/src/index.js";
import type { MessageDraft, RoomDetail } from "../../packages/web/src/types.js";
import { launchTestBrowser } from "./fixtures/test-browser.js";

const workspaceId = "addressed-workspace";
const roomId = "addressed-room";
const roles = [{ id: "engineer", handle: "astra" }, { id: "interpreter", handle: "neon" }];
const taskState: RoomDetail["taskState"] = {
  roomId, mandateEpoch: 3, inboxGroup: "decision", pauseReason: "Turn stopped by operator",
  team: { neonRoleId: "interpreter", astraRoleId: "engineer", subagentRoleIds: [], maxConcurrency: 2 },
  organization: { phase: "neon", flowVersion: 9, request: "original task", revisionCount: 0, nodes: [] },
};
const background = "这是 agy 对话 id：abc-123 @astra\n1、核对现状\n2、验证 neon 的审计";
const astra = { kind: "direct", roleId: "engineer" };
const neon = { kind: "neon", roleId: "interpreter" };
const preview = (text: string, roleId?: string, team?: "team") => resolveMessageRoutePreview(
  { text, recipient: team }, roles, { taskState }, { flowVersion: 9, conversationRoleId: roleId });
assert.deepEqual(preview(background), astra);
assert.deepEqual(preview("背景已经写清楚了。\n@astra\n请核对。"), astra);
assert.deepEqual(preview("没有点名的追问", "engineer"), astra);
assert.deepEqual(preview("回到方案", "engineer", "team"), neon);
assert.deepEqual(preview("  @neon 帮我解释", "engineer"), { kind: "direct", roleId: "interpreter" });
assert.deepEqual(preview("@astra 直接继续", undefined, "team"), astra);
for (const text of ["引用旧消息里的 @astra 来举例", "只是提到了 @astra", "已经核对。 @astra", "请看 `@astra`",
  "> @astra\n\n讲讲这段引文", "~~~text\n@astra\n~~~", "    @astra\n\n解释这段代码", "contact@astra.example"]) {
  assert.deepEqual(preview(text), neon, text);
}
for (const text of ["@astra @neon 请接手", "背景 @astra @neon\n后续问题", "@astra 请核对\n@neon", "资料如下\n@astra @neon @未知", "@missing 请核对"]) {
  assert.equal(preview(text).kind, "invalid", text);
}
assert.deepEqual(resolveMessageRoutePreview({ text: background }, roles, { taskState }), neon);
assert.deepEqual(resolveMessageRoutePreview({ text: "@astra 原路由" }, roles, { taskState }), astra);

const room: RoomDetail = {
  id: roomId, workspaceId, title: "实际问题复现", status: "paused", taskState, createdAt: 1, updatedAt: 1, archivedAt: null,
  events: [], sessions: [], liveTurns: [], streamSeq: 1, messageFlowVersion: 9, conversationRoleId: "engineer",
  displayState: {status:"paused",inboxGroup:"decision",conversationRoleId:"engineer"},
  resumeTarget: { kind: "conversation", roleId: "engineer", requestEventId: 18 }, organizationResumeRoleId: "interpreter",
};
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
    let refreshed = false;
    let diffLoads = 0;
    let showProposal = false;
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
      else if (pathname.endsWith("/proposal")) json = showProposal ? {
        proposal: {eventId: 51, seq: 28, summary: "优先修正执行风险，再验证真实链路。", roleId: "engineer",
          branches: [{branch:"main",head:"b".repeat(40)},{branch,head}], suggestedBranch: branch},
      } : {};
      else if (pathname.endsWith("/diffs")) { diffLoads++; json = {files:[],stat:"",patch:""}; }
      else if (pathname.endsWith("/diff-review")) json = {notes:[]};
      else if (pathname.endsWith("/files")) json = {source:"repo",paths:[],truncated:false};
      else if (request.method() === "POST") {
        requests.push({path: pathname, body:request.postDataJSON()}); status = 202; json = {};
      }
      await route.fulfill({ json, status });
    });
    await page.goto(url.href);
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
    const row = (group: string, text: string) => page.locator(`.harness-inbox-group[data-group="${group}"]`).getByRole("button",{name:text,exact:true});
    await editor.waitFor();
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
    await action("/resume",()=>page.getByRole("button",{name:"恢复 @neon 的主任务"}).click(),{target:"organization"});
    await editor.fill("沿用原对话，不重新点名");
    assert.equal((await address.innerText()).trim(),"直聊 @astra");
    await action("/messages",()=>send.click(),{text:"沿用原对话，不重新点名"});
    await editor.locator(".cm-placeholder").waitFor();
    await page.getByRole("button",{name:"切回团队"}).click();
    await page.getByRole("button",{name:"切回 @astra"}).click();
    assert.equal((await address.innerText()).trim(),"直聊 @astra");
    await page.getByRole("button",{name:"切回团队"}).click();
    await editor.fill("提交新的问题");
    assert.equal((await address.innerText()).trim(),"团队 · @neon");
    await action("/messages",()=>send.click(),{text:"提交新的问题",recipient:"team"});
    await editor.locator(".cm-placeholder").waitFor();
    assert(socket,"the real room socket should be subscribed");
    // The daemon cleared its conversation cursor. The old recipient and button must disappear
    // even when the current conversation is not present on the loaded history page.
    Object.assign(room,{displayState:undefined,conversationRoleId:undefined,resumeTarget:undefined,organizationResumeRoleId:undefined,status:"idle",streamSeq:2});
    room.taskState = {...taskState,organization:undefined,pauseReason:undefined,inboxGroup:"idle"};
    socket.send(JSON.stringify({roomId,seq:2,type:"room.state_changed",ts:2,payload:{
      status:room.status,taskState:room.taskState,hasActiveJob:false,messageFlowVersion:9,
    }}));
    await address.filter({hasText:"团队 · @neon"}).waitFor();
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
      messageFlowVersion:9,conversationRoleId:"engineer",resumeTarget:room.resumeTarget,displayState:room.displayState}}));
    await action("/resume",()=>page.getByRole("button",{name:"核对 @astra 的中断现场"}).click(),{target:"conversation",requestEventId:24});
    assert.equal(await page.getByRole("button",{name:"恢复主任务"}).count(),0);
    Object.assign(room,{streamSeq:4,displayState:undefined,conversationRoleId:undefined,resumeTarget:undefined});
    socket.send(JSON.stringify({roomId,seq:4,type:"room.state_changed",ts:4,payload:{status:"idle",taskState:room.taskState,
      messageFlowVersion:9,conversationRoleId:null,resumeTarget:null}}));
    await address.filter({hasText:"团队 · @neon"}).waitFor();
    assert.equal(await page.getByRole("button",{name:"继续与 @astra 对话",exact:true}).count(),0);
    // The durable Neon task stays paused in every frame; all primary surfaces follow Astra.
    assert(workspaceSocket);
    function frame(seq:number, displayState:RoomDetail["displayState"], patch:Partial<RoomDetail>={}) {
      Object.assign(room,{...patch,displayState,streamSeq:seq});
      socket!.send(JSON.stringify({roomId,seq,type:"room.state_changed",ts:seq,payload:{
        status:room.status, taskState:room.taskState, displayState, hasActiveJob:room.hasActiveJob,
        messageFlowVersion:9,conversationRoleId:room.conversationRoleId,resumeTarget:room.resumeTarget,organizationResumeRoleId:room.organizationResumeRoleId,
      }}));
    }
    function otherFrame(seq:number, displayState?:RoomDetail["displayState"], updatedAt = seq) {
      workspaceSocket!.send(JSON.stringify({roomId:other.id,seq,type:"workspace.room_activity",ts:seq,payload:{
        workspaceId,title:other.title,status:"paused",inboxGroup:"decision",displayState,updatedAt,
      }}));
    }
    const active = {status:"discussing",inboxGroup:"running",conversationRoleId:"engineer"} as const;
    const ready = {status:"idle",inboxGroup:"idle",conversationRoleId:"engineer"} as const;
    frame(5,active,{status:"paused",taskState,conversationRoleId:"engineer",hasActiveJob:true,resumeTarget:undefined,organizationResumeRoleId:undefined});
    await badge.filter({hasText:"@astra 正在回复"}).waitFor();
    await row("running","实际问题复现，@astra 正在回复").waitFor();
    assert.equal(await badge.getAttribute("data-status"),"discussing");
    assert.equal(await page.locator(".room-notices .notice").count(),0);
    assert(!(await backgroundTask.evaluate(e=>(e as HTMLDetailsElement).open)));

    otherFrame(1,active,100); // reply event watermark is newer than the durable room row
    await row("running","另一个房间，@astra 正在回复").waitFor();
    otherFrame(2,ready,1); // the side job settled without changing the paused task
    await row("idle","另一个房间，可继续与 @astra 对话").waitFor();
    otherFrame(3,undefined,1);
    await row("decision","另一个房间，待我拍板").waitFor();

    // A new listing wins over a stale cached socket event. A frame arriving during the GET wins over that GET.
    const listArrives = () => page.waitForResponse(response=>response.url().endsWith("/workspaces/"+workspaceId+"/rooms"));
    const refreshList = () => page.evaluate(()=>document.dispatchEvent(new Event("visibilitychange")));
    otherFrame(4,active,100);
    await row("running","另一个房间，@astra 正在回复").waitFor();
    await Promise.all([listArrives(),refreshList()]);
    await row("decision","另一个房间，待我拍板").waitFor();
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
    await row("decision","列表已刷新，待我拍板").waitFor();
    await row("idle","另一个房间，可继续与 @astra 对话").waitFor();

    frame(6,ready,{hasActiveJob:false,resumeTarget:{kind:"organization",roleId:"interpreter"},organizationResumeRoleId:"interpreter"});
    await badge.filter({hasText:"可继续与 @astra 对话"}).waitFor();
    await row("idle","实际问题复现，可继续与 @astra 对话").waitFor();
    const count = requests.length;
    await page.getByRole("button",{name:"接着问 @astra"}).click();
    assert(await editor.evaluate(e=>e===document.activeElement || e.contains(document.activeElement)));
    assert.equal(requests.length,count);
    assert.equal(await page.getByRole("button",{name:"继续与 @astra 对话",exact:true}).count(),0);
    await backgroundTask.locator("summary").click();
    assert(await page.getByRole("button",{name:"恢复 @neon 的主任务"}).isVisible());
    assert((await backgroundTask.innerText()).includes("主任务已暂停"));

    const decision = {kind:"functional" as const,id:"plan",question:"选择验收范围",options:[{id:"current",label:"当前版本"}]};
    frame(7,{...ready,inboxGroup:"decision"},{status:"awaiting_approval",taskState:{...taskState,organization:{...taskState.organization!,phase:"decision",decision}}});
    await row("decision","实际问题复现，可继续与 @astra 对话").waitFor();
    assert(await badge.filter({hasText:"可继续与 @astra 对话"}).isVisible());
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
    await editor.fill("@neon 帮我解释一下");
    await execute.waitFor({state:"hidden"});
    await editor.fill("按刚才分工实做");
    await address.filter({hasText:"直聊 @neon"}).waitFor();
    await action("/messages",()=>execute.click(),{text:"按刚才分工实做",mode:"work"});
    await editor.locator(".cm-placeholder").waitFor();
    assert.equal(diffLoads, 0, "Reading a V9 room must not fetch unrelated worktree changes");
    showProposal = true;
    frame(10,ready,{status:"paused",conversationRoleId:"engineer",taskState:{...taskState,mandateEpoch:5}});
    const panel = page.getByRole("complementary",{name:"活体工作舞台"});
    const plan = panel.getByRole("region",{name:"待执行方案"});
    await plan.waitFor();
    assert.equal(await plan.getByLabel("执行基线").inputValue(),branch);
    await editor.fill("这条草稿要保留");
    await action("/messages",()=>plan.getByRole("button",{name:"按方案执行"}).click(),{
      mode:"work", text:"按第 28 条方案执行，目标分支 " + branch, requestId:"proposal:51:" + head, proposal:{eventId:51,branch,head},
    });
    assert((await editor.innerText()).includes("这条草稿要保留"));
    await plan.getByLabel("执行基线").selectOption("main");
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
    await panel.getByText(/等待 mapping/u).waitFor();
    await editor.fill("还需验证空结果");
    await action("/messages",()=>page.getByRole("button",{name:"补充给任务"}).click(),{
      text:"还需验证空结果",mode:"supplement",expectedEpoch:6,
    });
    await panel.getByRole("tab",{name:"变更"}).click();
    await panel.getByText("主仓库没有未提交改动").waitFor();
    assert.equal(diffLoads,1);
    await panel.getByRole("tab",{name:"进展"}).click();
    await panel.getByText("核对映射",{exact:true}).waitFor();
    await page.setViewportSize({width:390,height:844});
    if (!await panel.isVisible()) await page.getByRole("button",{name:"打开工作舞台"}).click();
    await panel.getByText("核对映射",{exact:true}).waitFor();
    assert(await panel.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    assert.deepEqual(errors,[]);
    console.log("PASS V9 addressed routing, bound resume/reconciliation and foreground status across room/workspace sockets, real decisions and process checks");
  } finally { await browser.close(); }
} finally { await server.close(); }
