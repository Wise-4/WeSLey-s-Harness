import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { WebSocketRoute } from "playwright";
import { resolveMessageRoutePreview } from "../../packages/shared/src/index.js";
import type { RoomDetail } from "../../packages/web/src/types.js";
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
  resumeTarget: { kind: "conversation", roleId: "engineer", requestEventId: 18 }, organizationResumeRoleId: "interpreter",
};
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
    let socket: WebSocketRoute | undefined;
    await page.routeWebSocket("**/ws?*", ws => { if (new URL(ws.url()).searchParams.get("roomId") === roomId) socket = ws; });
    await page.route("**/api/**", async route => {
      const request = route.request();
      const { pathname } = new URL(request.url());
      let json: unknown = [], status = 200;
      if (pathname === "/api/workspaces") json = [{id: workspaceId, name: "Fixture", defaultBranch: "main", repoRoot: server.config.root, createdAt: 1}];
      else if (pathname === `/api/workspaces/${workspaceId}/rooms`) json = [room];
      else if (pathname === "/api/roles") json = roles.map(r => ({...r, displayName: r.handle, defaultAccess: "discuss"}));
      else if (pathname === `/api/rooms/${roomId}`) json = room;
      else if (pathname.endsWith("/milestones")) json = { milestones: [], throughId: 0 };
      else if (pathname.endsWith("/diffs")) json = {files:[],stat:"",patch:""};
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
    await editor.waitFor();
    assert.equal((await address.innerText()).trim(),"直聊 @astra","Empty composer must name the persisted partner");
    await action("/resume",()=>page.getByRole("button",{name:"继续与 @astra 对话"}).click(),{target:"conversation",requestEventId:18});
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
    Object.assign(room,{conversationRoleId:undefined,resumeTarget:undefined,organizationResumeRoleId:undefined,status:"idle",streamSeq:2});
    room.taskState = {...taskState,organization:undefined,pauseReason:undefined,inboxGroup:"idle"};
    socket.send(JSON.stringify({roomId,seq:2,type:"room.state_changed",ts:2,payload:{
      status:room.status,taskState:room.taskState,hasActiveJob:false,messageFlowVersion:9,
    }}));
    await address.filter({hasText:"团队 · @neon"}).waitFor();
    assert.equal(await page.getByRole("button",{name:"继续与 @astra 对话"}).count(),0);
    // Clipboard-like multiline input with the address at the end of the context line.
    await editor.fill(background);
    assert.equal((await address.innerText()).trim(),"直聊 @astra");
    await action("/messages",()=>send.click(),{text:background});
    await editor.locator(".cm-placeholder").waitFor();
    await editor.fill("@astra @neon 继续");
    await page.getByText("直聊一次只能点名一个角色",{exact:true}).waitFor();
    assert(await send.isDisabled());
    await editor.fill("");
    Object.assign(room,{streamSeq:3, conversationRoleId:"engineer", resumeTarget:{kind:"conversation",roleId:"engineer",requestEventId:24}});
    socket.send(JSON.stringify({roomId,seq:3,type:"room.state_changed",ts:3,payload:{status:"idle",taskState:room.taskState,
      messageFlowVersion:9,conversationRoleId:"engineer",resumeTarget:room.resumeTarget}}));
    await action("/resume",()=>page.getByRole("button",{name:"继续与 @astra 对话"}).click(),{target:"conversation",requestEventId:24});
    assert.equal(await page.getByRole("button",{name:"恢复主任务"}).count(),0);
    Object.assign(room,{streamSeq:4,conversationRoleId:undefined,resumeTarget:undefined});
    socket.send(JSON.stringify({roomId,seq:4,type:"room.state_changed",ts:4,payload:{status:"idle",taskState:room.taskState,
      messageFlowVersion:9,conversationRoleId:null,resumeTarget:null}}));
    await address.filter({hasText:"团队 · @neon"}).waitFor();
    assert.equal(await page.getByRole("button",{name:"继续与 @astra 对话"}).count(),0);
    // A successful @astra exchange leaves an independent, stopped Neon task. Asking again only focuses input.
    Object.assign(room,{streamSeq:5,status:"paused",taskState,conversationRoleId:"engineer",
      resumeTarget:{kind:"organization",roleId:"interpreter"},organizationResumeRoleId:"interpreter"});
    socket.send(JSON.stringify({roomId,seq:5,type:"room.state_changed",ts:5,payload:{status:room.status,taskState,
      messageFlowVersion:9,conversationRoleId:room.conversationRoleId,resumeTarget:room.resumeTarget,organizationResumeRoleId:room.organizationResumeRoleId}}));
    await page.getByText("@neon 的主任务已暂停",{exact:true}).waitFor();
    await page.getByText("当前与 @astra 对话，直接输入即可。",{exact:true}).waitFor();
    const count = requests.length;
    await page.getByRole("button",{name:"接着问 @astra"}).click();
    assert(await editor.evaluate(e=>e===document.activeElement || e.contains(document.activeElement)));
    assert.equal(requests.length,count);
    assert.equal(await page.getByRole("button",{name:"继续与 @astra 对话"}).count(),0);
    assert(await page.getByRole("button",{name:"恢复 @neon 的主任务"}).isVisible());
    assert.deepEqual(errors,[]);
    console.log("PASS V9 addressed headers, literal references, persistent composer recipient, separate bound conversation/organization resume, team return and WS cursor clearing");
  } finally { await browser.close(); }
} finally { await server.close(); }
