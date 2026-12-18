import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream, RequestError, type SessionConfigOption } from "@agentclientprotocol/sdk/unstable";
import { delegationIntent, type RoomProposal, type RoomRecord, type RoleProfile } from "../../packages/shared/src/index.js";
import { startDaemon } from "../../packages/server/src/index.js";
import { acpEnvironment } from "../../packages/server/src/acp/launch-args.js";
import { auditResult, turnTools } from "./fixtures/engineering.js";

const example = "你派@小鲸鱼  Metrics 2.x 更新 tailored 吧，我觉得这个东西肯定需要这么个branch，新建一个branch去搞，完成后交你负责 review";
const base = "feat/uv-ppe";
const topic = "feat/metrics2";
const idle = 2200;
const test = {command:process.execPath,args:["verify.mjs"]};
type Room = RoomRecord & {hasActiveJob:boolean};
type Ids = Record<"astra"|"neon"|"小鲸鱼"|"sol",string>;

async function peer(handle:string, root:string) {
  let cwd = "", endpoint = "";
  let auditPrompt: string | undefined;
  const ids:Ids = JSON.parse(await readFile(join(root,"roles"),"utf8"));
  const configOptions: SessionConfigOption[] = [{ type:"select",id:"model",name:"Model",currentValue:"ready",
    options:["ready","busy"].map(value=>({name:value,value}))}];
  await agent().onRequest(methods.agent.initialize,({params})=>({
    protocolVersion:params.protocolVersion,agentCapabilities:{mcpCapabilities:{http:true}},
  })).onRequest(methods.agent.session.new,({params})=>{
    cwd=params.cwd;
    const server=params.mcpServers[0];
    assert(server && "url" in server);
    endpoint=server.url;
    return {sessionId:randomUUID(),configOptions,modes:{currentModeId:"edit",availableModes:[{id:"edit",name:"Edit"}]}};
  }).onRequest(methods.agent.session.setConfigOption,()=>{
    throw RequestError.internalError({details:"Could not confirm busy model"});
  }).onRequest(methods.agent.session.prompt,async ({params,client})=>{
    const {tools,call}=await turnTools(endpoint);
    const prompt=params.prompt.map(b=>b.type==="text"?b.text:"").join("");
    if (tools.includes("begin_engineering")) {
      assert.equal(handle,"astra");
      assert(prompt.includes(ids["小鲸鱼"]));
      assert.notEqual(cwd,join(root,"repo"));
      const begin=(reviewerRoleId:string)=>call("begin_engineering",{acceptance:["changed"],reviewerRoleId});
      await assert.rejects(begin(ids.sol),/指定的审查角色/u);
      await begin(ids.neon);
    } else if (tools.includes("assign_workers")) {
      const report=()=>call("report",{kind:"change",summary:"verified",test});
      if ((await readFile(join(cwd,"data"),"utf8"))==="done") await report();
      else {
        const assign=(roleId:string)=>call("assign_workers",{tasks:[{roleId,task:"Update data",writeScope:["data"],
          rationale:"One file",planItemKey:"implement",test}]});
        await assert.rejects(assign(ids.sol),/指定的实现角色/u);
        assert(!tools.includes("report"), "must delegate before reporting a change");
        await assign(ids["小鲸鱼"]);
      }
    } else if (tools.includes("submit_audit")) {
      assert.equal(handle,"neon");
      assert.equal(await readFile(join(cwd,"data"),"utf8"),"done");
      if (!(await readFile(join(root,"audit-enabled"),"utf8").catch(()=>""))) {
        await client.notify(methods.client.session.update,{sessionId:params.sessionId,
          update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"Host unavailable"}}});
        return {stopReason:"end_turn"};
      }
      if (!auditPrompt) {
        auditPrompt=prompt;
        await client.notify(methods.client.session.update,{sessionId:params.sessionId,update:{
          sessionUpdate:"tool_call",toolCallId:"read",kind:"read",status:"completed",title:"Inspect file",
        }});
      } else {
        assert(prompt.includes("No audit receipt was registered"));
        await call("submit_audit",auditResult(auditPrompt,"Checked file"));
      }
    } else if (tools.includes("accept_result")) {
      await call("accept_result",{summary:"Accepted"});
    } else if (handle==="小鲸鱼") {
      assert(!tools.includes("propose_work"));
      await client.notify(methods.client.session.update,{sessionId:params.sessionId,update:{
        sessionUpdate:"notice",severity:"info",title:"In queue",_meta:{queuePosition:4},
      }});
      await delay(idle+300);
      await client.notify(methods.client.session.update,{sessionId:params.sessionId,update:{
        sessionUpdate:"tool_call",toolCallId:"update",kind:"edit",status:"completed",title:"Edit data",
      }});
      await writeFile(join(cwd,"data"),"done");
    } else {
      assert.equal(handle,"neon");
      assert(!tools.includes("search_history"));
      assert(tools.includes("propose_work"));
      if (prompt.endsWith("SIDE_HOLD")) {
        await writeFile(join(root,"side-started"),"yes");
        while (!(await readFile(join(root,"side-release"),"utf8").catch(()=>""))) await delay(25);
        await writeFile(join(root,"side-finished"),"yes");
      }
      if (prompt.endsWith("给个方案")) await call("propose_work",{summary:"Update data",newBranch:topic,
        baseBranch:"main",workerRoleIds:[ids["小鲸鱼"]],reviewerRoleId:ids.neon});
    }
    await client.notify(methods.client.session.update,{sessionId:params.sessionId,
      update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"fixture response"}}});
    return {stopReason:"end_turn"};
  }).connect(ndJsonStream(Writable.toWeb(process.stdout),Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)).closed;
}

async function run() {
  const root=await realpath(await mkdtemp(join(tmpdir(),"astra-roles-")));
  const repo=join(root,"repo");
  const git=async (...args:string[])=>(await promisify(execFile)("git",args,{cwd:repo,windowsHide:true})).stdout.trim();
  let daemon:Awaited<ReturnType<typeof startDaemon>>|undefined;
  async function api<T>(path:string,body?:unknown,expected?:number) {
    const response=await fetch(daemon!.url+"/api/"+path,{method:body?"POST":"GET",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
    const result=await response.text();
    assert(expected?response.status===expected:response.ok,result.slice(0,400));
    return JSON.parse(result) as T;
  }
  async function settled(path:string,status="idle") {
    const end=Date.now()+40000;
    for (;;) {
      const room=await api<Room>(path);
      if (!room.hasActiveJob) {
        assert.equal(room.status,status,room.taskState.pauseReason);
        return room.taskState;
      }
      assert(Date.now()<end,"timeout");
      await delay(50);
    }
  }
  try {
    const adapter=join(root,"@agentclientprotocol","claude-agent-acp","dist","index.js");
    assert.equal(acpEnvironment("node",[adapter],{},"busy").ANTHROPIC_MODEL,"busy");
    assert.equal(acpEnvironment("node",["test.js"],{},"busy").ANTHROPIC_MODEL,process.env.ANTHROPIC_MODEL);
    await mkdir(repo);
    await git("init","--initial-branch=main","--template=");
    await git("config","user.name","Tester");await git("config","user.email","tester@example.invalid");
    await writeFile(join(repo,"data"),"initial");
    await writeFile(join(repo,"verify.mjs"),'import{readFileSync}from"node:fs";if(readFileSync("data","utf8")!=="done")process.exit(1)');
    await git("add",".");await git("-c","commit.gpgsign=false","commit","-m","base");
    const head=await git("rev-parse","HEAD");
    await git("switch","-c",base);
    await writeFile(join(repo,"data"),"local edit");
    process.env.MYHARNESS_ACP_TURN_IDLE_TIMEOUT_MS=String(idle);
    daemon=await startDaemon(join(root,"state"),0);
    const w=await api<{id:string}>("workspaces",{name:"UV",repoRoot:repo});
    const ids={} as Ids;
    const roles:RoleProfile[]=[];
    for(const handle of ["neon","astra","小鲸鱼","sol"] as const) {
      const role=await api<RoleProfile>("roles",{handle,displayName:handle,rolePrompt:"",
        model:handle==="小鲸鱼"?"busy":undefined,acpCommand:process.execPath,
        acpArgs:["--import",import.meta.resolve("tsx"),fileURLToPath(import.meta.url),"--peer",handle,root]});
      ids[handle]=role.id;roles.push(role);
    }
    await writeFile(join(root,"roles"),JSON.stringify(ids));
    for(const phrase of [example,example.replace("@小鲸鱼 ","小鲸鱼去把"),"你让小鲸鱼实现修复，完成后由你审查",
      "你负责独立审查，指挥@小鲸鱼 去落地实现，不要推送", "请让 @小鲸鱼 实现，做完你审查"]) {
      assert.deepEqual(delegationIntent(phrase,roles,roles[0]!)?.delegation,
        {fromRoleId:ids.neon,workerRoleIds:[ids.小鲸鱼],reviewerRoleId:ids.neon});
    }
    for(const phrase of ["如果"+example,example+"？","只读，"+example,"不"+example,"别派小鲸鱼实现",
      "你派@小鲸鱼 先分析，等我确认再实施","「"+example+"」","> "+example,"你派@小鲸鱼 评估实现方案","让小鲸鱼完成改造需要多久","你派小鲸鱼实现，交给 @missing 独立审查"]) {
      assert.equal(delegationIntent(phrase,roles,roles[0]!),undefined,phrase);
    }
    const create=async()=> "rooms/"+(await api<Room>("workspaces/"+w.id+"/rooms",{title:"Test"})).id;
    const path=await create();
    await api(path+"/messages",{text:"帮我了解进展",recipientRoleId:ids.neon});
    await settled(path);
    const input={text:example,requestId:"original"};
    const accepted=await api<{id:number}>(path+"/messages",input,202);
    assert.equal((await api<{id:number}>(path+"/messages",input,202)).id,accepted.id);
    const failed=await settled(path,"paused");
    assert.match(failed.pauseReason!,/Could not confirm busy model/u);
    const node=failed.organization!.nodes.find(n=>n.workerStage==="failed")!;
    assert.equal(node.roleId,ids.小鲸鱼);
    assert.equal(failed.organization!.target!.createdFrom,base);
    await api(path+"/roles/"+ids.小鲸鱼+"/override",{model:"ready"});
    await api(path+"/resume",{target:"organization",expectedEpoch:failed.mandateEpoch+1},409);
    await api(path+"/resume",{target:"organization",expectedEpoch:failed.mandateEpoch},202);
    // 宿主以普通文字报告不可用，既没有工具活动，也没有审查回执。恢复时复用已提交的实施和测试。
    const auditPause=await settled(path,"paused");
    assert.match(auditPause.pauseReason!,/未提交独立审查回执/u);
    assert.equal(auditPause.organization!.engineering!.stage,"audit");
    assert.equal(auditPause.organization!.engineering!.audit,undefined);
    assert.equal(auditPause.finalCommitSha,undefined);
    const implemented=auditPause.organization!.nodes.find(n=>n.id===node.id)!;
    assert(implemented.commit && implemented.workerStage==="merged");
    await writeFile(join(root,"audit-enabled"),"yes");
    await api(path+"/resume",{target:"organization",expectedEpoch:auditPause.mandateEpoch},202);
    const done=await settled(path);
    const observed=await api<Room & {events:{kind:string;actorId:string;payload?:{auditReminder?:boolean;action?:string;timing?:{queueMs?:number;firstToolMs?:number}}}[]}>(path);
    assert.equal(observed.events.filter(e=>e.actorId===ids.小鲸鱼 && e.kind==="agent_message").length,1);
    assert.equal(observed.events.filter(e=>e.kind==="agent_artifact").length,1);
    assert.equal(done.organization!.nodes.find(n=>n.id===node.id)?.commit,implemented.commit);
    const audit=observed.events.filter(e=>e.payload?.auditReminder);
    assert.equal(audit.length,1);
    assert.equal(audit[0]!.payload!.action,"submit_audit");
    const timing=observed.events.find(e=>e.actorId===ids.小鲸鱼 && e.kind==="agent_message")?.payload?.timing;
    assert(timing && timing.queueMs!>=idle && timing.firstToolMs!>=idle);
    const nodes=done.organization!.nodes.filter(n=>n.planItemKey);
    assert.deepEqual(nodes.map(n=>[n.id,n.workerStage]),[[node.id,"merged"]]);
    assert.equal(done.organization!.engineering!.audit?.verdict,"pass");
    assert.equal(await readFile(join(repo,"data"),"utf8"),"local edit");
    assert.equal(done.deliveryTarget?.defaultBranch,failed.organization!.target!.defaultBranch);
    const p=await create();
    await api(p+"/messages",{text:"给个方案",recipientRoleId:ids.neon});
    await settled(p);
    const {proposal}=await api<{proposal:RoomProposal}>(p+"/proposal");
    assert.equal(proposal.newBranch,topic);assert.equal(proposal.baseBranch,"main");
    assert.equal(proposal.delegation?.reviewerRoleId,ids.neon);
    assert(!proposal.branches.some(b=>b.branch==="main"));
    const start={text:"go",mode:"work",proposal:{eventId:proposal.eventId,branch:"main",head,newBranch:topic},requestId:"proposal"};
    for(const patch of [{head:"0".repeat(40)},{newBranch:"main"},{newBranch:undefined}]) {
      await api(p+"/messages",{...start,proposal:{...start.proposal,...patch}},409);
    }
    await api(p+"/messages",{...start,proposal:{...start.proposal,newBranch:"../bad"}},400);
    await api(p+"/roles/"+ids.小鲸鱼+"/override",{model:"ready"});
    await api(p+"/messages",start,202);
    const verified=await settled(p);
    const plan=await api<{defaultBranch:string;defaultHead:string;taskHead:string}>(p+"/delivery/preflight");
    assert.equal(plan.defaultBranch,topic);
    await api(p+"/delivery/merge",{expectedDefaultHead:plan.defaultHead,expectedTaskHead:plan.taskHead});
    assert.equal(await git("rev-parse",topic),verified.finalCommitSha);
    assert.equal(await git("rev-parse","main"),head);
    assert.equal(await git("rev-parse",base),head);
    assert.equal(await readFile(join(repo,"data"),"utf8"),"local edit");
    async function until(condition:()=>Promise<boolean>) {
      const deadline=Date.now()+20000;
      while(!await condition()) {assert(Date.now()<deadline,"timed out waiting for task");await delay(30);}
    }
    const e=await create();
    await api(e+"/messages",{text:"给个方案",recipientRoleId:ids.neon});
    const pending=await settled(e);
    const proposalEventId=(await api<{proposal:RoomProposal}>(e+"/proposal")).proposal.eventId;
    await api(e+"/task/end",{expectedEpoch:pending.mandateEpoch,proposalEventId:proposalEventId+1},409);
    await api(e+"/task/end",{expectedEpoch:pending.mandateEpoch,proposalEventId},200);
    assert.deepEqual(await api(e+"/proposal"),{});
    const first=await api<{id:number}>(e+"/messages",{text:example,recipientRoleId:ids.neon},202);
    const interrupted=await settled(e,"paused");
    const retained=interrupted.worktreePath!;
    await writeFile(join(retained,"unsaved"),"keep this work");
    const end={taskSourceEventId:first.id,expectedEpoch:interrupted.mandateEpoch};
    await api(e+"/task/end",{...end,expectedEpoch:end.expectedEpoch+1},409);
    await api(e+"/task/end",{},400);
    await api(e+"/messages",{text:"SIDE_HOLD",recipientRoleId:ids.neon},202);
    await until(async()=>!!await readFile(join(root,"side-started"),"utf8").catch(()=>""));
    await api(e+"/task/end",end,200);
    const foreground=await api<Room>(e);
    assert(foreground.hasActiveJob);
    assert.equal(foreground.taskState.conversation?.roleId,ids.neon);
    assert(!foreground.taskState.organization && !foreground.taskState.worktreePath && !foreground.taskState.pauseReason);
    await writeFile(join(root,"side-release"),"yes");
    await settled(e);
    assert.equal(await readFile(join(root,"side-finished"),"utf8"),"yes");
    await api(e+"/resume",{target:"organization"},409);
    await api(e+"/task/end",end,409);
    assert.deepEqual(await api(e+"/proposal"),{});
    await api(e+"/roles/"+ids.小鲸鱼+"/override",{model:"ready"});
    await api(e+"/messages",{text:example},202);
    await until(async()=>(await api<Room>(e)).taskState.organization?.nodes.some(n=>n.workerStage==="running")??false);
    const active=(await api<Room>(e)).taskState;
    assert(active.worktreePath && active.worktreePath!==retained);
    await api(e+"/task/end",end,409);
    await api(e+"/task/end",{expectedEpoch:active.mandateEpoch,taskSourceEventId:active.taskSourceEventId},200);
    assert(!(await settled(e)).organization);
    assert.equal(await readFile(join(retained,"unsaved"),"utf8"),"keep this work");
    await daemon.close();
    daemon=await startDaemon(join(root,"state"),0);
    assert(!(await settled(e)).organization);
    assert.deepEqual(await api(e+"/proposal"),{});
    assert.equal(await readFile(join(retained,"unsaved"),"utf8"),"keep this work");
    console.log("PASS role binding, queue wait, failed setup recovery, proposal, isolated named branch delivery, end task with live side chat, WIP and restart");
  }finally{await daemon?.close();await rm(root,{recursive:true,force:true});}
}
if(process.argv[2]==="--peer")await peer(process.argv[3]!,process.argv[4]!);
else await run();
