import { configureTestRoom } from "./short-task-peer.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream, RequestError } from "@agentclientprotocol/sdk/unstable";
import { startDaemon } from "../../packages/server/src/index.js";
import type { RoomRuntime } from "../../packages/server/src/runtime/room-runtime.js";

type View = Awaited<ReturnType<RoomRuntime["readRoom"]>>;
const fixtureFlag = "--continuation-fixture";
const answer = "本地证据 A 已核对；远端情况未核实。";
const editing = ["neonWrite","directWrite","unpromptedCommand","partialCommand"];
const request = (scenario: string) => (editing.includes(scenario)
  ? "Write the requested local marker once in this project." : scenario === "memory" ? "Remember: Verify evidence A." : "Verify evidence A.") + " CASE:" + scenario;
const run = promisify(execFile);

async function peer(root: string, handle: string) {
  const sessionId = randomUUID();
  let mode = "readonly";
  let url = "", cwd = "", scenario = "", release: (() => void) | undefined;
  async function call(name: string, input: object) {
    const r = await fetch(url, {method:"POST",headers:{"content-type":"application/json",accept:"application/json, text/event-stream"},
      body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:input}})});
    assert.equal(r.status, 200);
    const reply = await r.json() as {result?:{isError?:boolean;content:unknown[]};error?:unknown};
    assert(reply.result, JSON.stringify(reply.error));
    return reply.result;
  }
  await agent().onRequest(methods.agent.initialize, ({params}) => ({protocolVersion:params.protocolVersion,agentCapabilities:{mcpCapabilities:{http:true}}}))
    .onRequest(methods.agent.session.new, ({params}) => {
      const mcp = params.mcpServers[0]; assert(mcp && "url" in mcp); url=mcp.url; cwd=params.cwd;
      return {sessionId,modes:{currentModeId:mode,availableModes:[{id:"readonly",name:"Read only"},{id:"edit",name:"Edit"}]}};
    }).onRequest(methods.agent.session.setMode, ({params}) => { mode = params.modeId; return {}; })
    .onNotification(methods.agent.session.cancel, () => release?.())
    .onRequest(methods.agent.session.prompt, async ({params,client}) => {
      const text=params.prompt.map(b=>b.type==="text"?b.text:"").join("");
      const following = text.includes("A tool failed or was denied during your previous response.");
      if (!following) scenario = [...text.matchAll(/CASE:(\w+)/gu)].at(-1)?.[1] ?? "";
      assert(scenario);
      const mark=async (step:string)=>appendFile(join(root,scenario+".jsonl"),JSON.stringify({step,sessionId,handle})+"\n");
      const emit=(msg:string)=>client.notify(methods.client.session.update,{sessionId,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:msg}}});
      const deny=async (external=false)=>{
        const response=await client.request(methods.client.session.requestPermission,{sessionId,toolCall:external
          ? {toolCallId:"host-repeat",kind:"execute",title:"pwd",rawInput:{command:"pwd"}}
          : {toolCallId:"blocked",kind:"switch_mode",title:"Approve Plan"},
          options:[{optionId:"yes",name:"Allow once",kind:"allow_once"},{optionId:"no",name:"Deny once",kind:"reject_once"}]});
        assert.deepEqual(response.outcome,{outcome:"selected",optionId:"no"});
      };
      if (following) {
        assert.equal(mode,"readonly", "Host permission must also constrain the automatic extra prompt");
        assert(!text.includes(request(scenario)), "Replayed the original prompt");
        assert(text.includes("State what remains unverified"));
        await mark("continue");
        if(scenario==="double") return {stopReason:"end_turn"};
        if(scenario==="stopDuringFallback") {await new Promise<void>(r=>{release=r;});return {stopReason:"cancelled"};}
        assert(["cancel","deny","readFailed"].includes(scenario));
        await deny(true); // A continuation cannot approve even a normally permitted external command.
        assert((await call("upsert_memory_entry",{target:"facts",key:"test",section:"Pinned",action:"upsert",content:"not evidence",reason:"fixture"})).isError);
        if(scenario==="deny") {
          const reviewerRoleId = await readFile(join(root,"reviewer"),"utf8");
          assert((await call("explore",{tasks:[{roleId:reviewerRoleId,task:"Retry denied recovery"}]})).isError);
        }
        await emit(answer);return {stopReason:"end_turn"};
      }
      await mark("original");
      assert.equal(mode, "edit", "A user-facing request should have ordinary workspace access");
      if (editing.includes(scenario)) {
        const path = join(cwd,scenario + ".txt");
        if (scenario === "directWrite" || scenario === "neonWrite") {
          const grant = await client.request(methods.client.session.requestPermission,{sessionId,
            toolCall:{toolCallId:"local-write",kind:"edit",title:"Write requested local marker",locations:[{path}],rawInput:{path}},
            options:[{optionId:"yes",name:"Allow once",kind:"allow_once"},{optionId:"no",name:"Reject once",kind:"reject_once"}]});
          assert.deepEqual(grant.outcome,{outcome:"selected",optionId:"yes"});
        }
        await appendFile(path,"one local effect\n");
        await client.notify(methods.client.session.update,{sessionId,update:{sessionUpdate:"tool_call",toolCallId:"local-write",
          kind:scenario==="directWrite"?"edit":"execute",title:"Generate marker",status:scenario==="partialCommand"?"failed":"completed"}});
        if (scenario === "neonWrite") {
          await emit("已写入请求的标记。");
          return {stopReason:"end_turn"};
        }
        await deny();
        return {stopReason:"cancelled"};
      }
      if (scenario==="anchor") {await emit("已读原材料。");return {stopReason:"end_turn"};}
      if (scenario==="cancel") {
        assert(text.includes("REFERENCE_FROM_ORIGINAL"), "Fresh direct session lost the original human source");
        const media=text.match(/<message_context>([\s\S]*?)<\/message_context>/u)?.[1];
        assert(media?.includes('"path":"proof.txt"'), "Fresh direct session lost the original file reference");
      }
      if (scenario==="write" && text.includes("You are Astra, the engineering owner. Understand")) {
        assert(!(await call("begin_engineering",{acceptance:["Keep evidence A"],reviewerRoleId:await readFile(join(root,"reviewer"),"utf8")})).isError);
        return {stopReason:"end_turn"};
      }
      if (scenario==="write") {
        await appendFile(join(cwd,"output"),"one effect\n");await writeFile(join(root,"writer"),cwd);
      }
      if (scenario==="memory") {
        const source=Number(/"requestEventId":(\d+)/u.exec(text)?.[1]);assert(source);
        assert(!(await call("upsert_memory_entry",{target:"preference",key:"evidence",section:"Pinned",action:"upsert",content:"Verify evidence A.",
          provenance:{kind:"explicit",sourceEventId:source,quote:"Verify evidence A."},reason:"Fixture operator preference"})).isError);
      }
      if (scenario==="dispatch") {
        const reviewerRoleId = await readFile(join(root,"reviewer"),"utf8");
        assert(!(await call("begin_engineering",{acceptance:["Verify evidence A."],reviewerRoleId})).isError);
      }
      if (scenario==="unrelated") {await emit("already started");return {stopReason:"cancelled"};}
      if (scenario==="emptyNoTools") return {stopReason:"end_turn"};
      if (scenario==="readFailed") {
        await assert.rejects(readFile(join(cwd,"absent-file")), {code:"ENOENT"});
        await client.notify(methods.client.session.update,{sessionId,update:{sessionUpdate:"tool_call",toolCallId:"missing",kind:"read",title:"Read missing file",status:"failed"}});
        return {stopReason:"end_turn"};
      }
      if (scenario==="pending") await client.notify(methods.client.session.update,{sessionId,update:{
        sessionUpdate:"tool_call",toolCallId:"unsettled",kind:"execute",title:"Pending operation",status:"in_progress"}});
      if (scenario==="cancel") await emit("已核对本地材料。");
      await deny();
      if (scenario==="oldDenial") {
        await client.notify(methods.client.session.update,{sessionId,update:{
          sessionUpdate:"tool_call",toolCallId:"later",kind:"read",title:"Read project",status:"completed"}});
        return {stopReason:"cancelled"};
      }
      if (scenario==="auth") throw new RequestError(401,"Authentication required");
      if (scenario==="disconnect") process.exit(0);
      if (scenario==="normal") await emit(answer);
      if (scenario==="stop") {await mark("waiting");await new Promise<void>(r=>{release=r;});return {stopReason:"cancelled"};}
      return {stopReason:["cancel","dispatch"].includes(scenario)?"cancelled":"end_turn"};
    }).connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)).closed;
}

async function verify() {
  const root=await realpath(await mkdtemp(join(tmpdir(),"mh-tool-continuation-")));
  const repo=join(root,"repo");
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  async function api<T>(path:string,body?:object) {
    const response=await fetch(daemon!.url+"/api"+path,{method:body?"POST":"GET",headers:{"content-type":"application/json"},body:body?JSON.stringify(body):undefined});
    const b=await response.text();assert(response.ok,path+": "+b);return JSON.parse(b) as T;
  }
  async function until<T>(poll:()=>Promise<T|undefined>,desc:string) {
    const end=Date.now()+30000;
    for(;;){const result=await poll();if(result!==undefined)return result;assert(Date.now()<end,desc);await delay(25);}
  }
  async function trail(scenario:string):Promise<{step:string;sessionId:string;handle:string}[]> {
    const log=await readFile(join(root,scenario+".jsonl"),"utf8").catch(()=>"");
    return log.trim().split("\n").filter(Boolean).map(line=>JSON.parse(line));
  }
  try {
    await mkdir(repo);
    const git=(...args:string[])=>run("git",args,{cwd:repo,windowsHide:true});
    await git("init","--template=","--initial-branch=main");
    await writeFile(join(repo,"proof.txt"),"Reference checked by original request");
    await git("add","--","proof.txt");
    await git("-c","user.name=Fixture","-c","user.email=fixture@example.invalid","-c","commit.gpgsign=false","commit","--allow-empty","-m","fixture");
    daemon=await startDaemon(join(root,"state"),0);
    const workspace=await api<{id:string}>("/workspaces",{name:"Tool continuation",repoRoot:repo});
    const ids: Record<string,string>={};
    for(const h of ["neon","astra","reviewer"]) {
      ids[h]=(await api<{id:string}>("/roles",{handle:h,displayName:h,rolePrompt:"",acpCommand:process.execPath,
        acpArgs:["--import",import.meta.resolve("tsx"),fileURLToPath(import.meta.url),fixtureFlag,root,h]})).id;
    }
    await writeFile(join(root,"reviewer"),ids.reviewer!);
    for(const scenario of ["deny","cancel","readFailed","double","normal","unrelated","emptyNoTools","oldDenial","pending","auth","disconnect","dispatch","memory","write","neonWrite","directWrite","unpromptedCommand","partialCommand","stop","stopDuringFallback"]) {
      const room=await api<View>("/workspaces/"+workspace.id+"/rooms",{title:scenario});
      await configureTestRoom(daemon.url,room.id,{neonRoleId:ids.neon!,astraRoleId:ids.astra!,subagentRoleIds:[],maxConcurrency:4});
      const path="/rooms/"+room.id;
      const consult=["cancel","unrelated","emptyNoTools","directWrite","unpromptedCommand","partialCommand"].includes(scenario);
      const warmup=scenario==="cancel" ? await api<{id:number}>(path+"/messages",{text:"@astra REFERENCE_FROM_ORIGINAL CASE:anchor",mode:"consult",
        fileReferences:[{source:"repo",path:"proof.txt"}]}) : undefined;
      if (warmup) await until(async()=>!(await api<View>(path)).hasActiveJob?true:undefined,"Original consultation did not finish");
      await api(path+"/messages",{text:(consult||scenario==="write"?"@astra ":scenario==="neonWrite"?"@neon ":"")+request(scenario),
        mode:scenario==="write"||scenario==="dispatch"?"work":consult?"consult":undefined});
      if(scenario.startsWith("stop")){
        await until(async()=>(await trail(scenario)).some(e=>e.step===(scenario==="stop"?"waiting":"continue"))?true:undefined,"Fixture never reached Stop");
        await api(path+"/stop",{});
      }
      const settled=await until(async()=>{const state=await api<View>(path);return state.hasActiveJob?undefined:state;},"Job hung waiting for a retry: "+scenario);
      assert(!("retryableTurnIds" in settled), scenario);
      const events=settled.events.filter(e=>e.kind==="agent_message");
      const response=events.at(-1);assert(response,scenario);
      const p=response.payload as {stopReason:string;mayHaveWritten?:boolean;toolRecovery?:{reason:string;firstStopReason:string}};
      if (editing.includes(scenario)) {
        assert.equal(response.actorId,scenario === "neonWrite" ? ids.neon : ids.astra);
        if (scenario !== "neonWrite") assert.equal(p.mayHaveWritten,true,scenario);
        assert.equal(await readFile(join(repo,scenario + ".txt"), "utf8"),"one local effect\n");
        assert.equal(settled.taskState.worktreePath,undefined);
      }
      if (scenario === "unrelated" || scenario === "emptyNoTools") assert.equal(p.mayHaveWritten,undefined,scenario);
      if (warmup) {
        const first = events.find(e => (e.payload as {requestEventId:number}).requestEventId === warmup.id)!;
        assert.equal((first.payload as {mayHaveWritten?:boolean}).mayHaveWritten,false,"A completed text reply has no write receipt");
        assert.equal(settled.taskState.organization,undefined);
        const delivery=(response.payload as {contextDelivery:{eventIds:number[]}}).contextDelivery;
        assert(delivery.eventIds.includes(warmup.id), "No reference to the original direct conversation anchor");
      }
      const prompts=await trail(scenario), recovered=prompts.filter(e=>e.step==="continue");
      if(["deny","cancel","readFailed","double","stopDuringFallback"].includes(scenario)){
        assert.equal(recovered.length,1,scenario);
        assert.equal(new Set(prompts.map(e=>e.sessionId)).size,1,scenario);
        assert.equal(new Set(prompts.map(e=>e.handle)).size,1,scenario);
        assert.equal(response.actorId,ids.astra);
        assert.equal(p.toolRecovery?.reason,scenario==="readFailed"?"tools_failed":"tool_denied");
        assert.equal(p.toolRecovery?.firstStopReason,scenario==="cancel"?"cancelled":"end_turn");
      }else {assert.equal(recovered.length,0,scenario);assert.equal(p.toolRecovery,undefined,scenario);}
      if(["deny","cancel","normal","readFailed"].includes(scenario)) {assert.equal(response.contentText,scenario==="cancel"?"已核对本地材料。\n\n"+answer:answer);assert.equal(p.stopReason,"end_turn");}
      else if (scenario === "neonWrite") assert.equal(p.stopReason,"end_turn");
      else assert.notEqual(p.stopReason,"end_turn",scenario);
      if(scenario==="double") {
        const paused = settled.events.findLast(e => e.kind === "paused" && typeof e.contentText === "string" &&
          (e.payload as {sideDiscussion?:boolean} | undefined)?.sideDiscussion === true && /仍未取得完整答复/.test(e.contentText));
        assert(paused, "double must report the incomplete reply in a side-discussion paused event");
        assert.equal(settled.taskState.organization, undefined);
      }
      if(scenario==="dispatch") {
        assert.equal(settled.status,"paused");
        assert.equal(settled.taskState.organization?.phase,"astra");
        assert.equal(settled.taskState.organization?.engineering?.stage,"understand");
        assert.equal(settled.taskState.worktreePath,undefined);
        assert.equal(prompts.length,1,"dispatch must not replay the original prompt");
        assert.equal(prompts[0]!.step,"original");
        assert.equal(recovered.length,0,"dispatch must not enter tool recovery");
      }
      if(scenario==="memory") assert.equal(settled.events.filter(e=>e.kind==="memory.updated").length,1);
      if(scenario==="write"){
        assert.equal(prompts.filter(e=>e.step==="original").length,2); // Authorized begin, then exactly one implementation write
        assert.equal(await readFile(join(await readFile(join(root,"writer"),"utf8"),"output"),"utf8"),"one effect\n");
      }
      if(scenario.startsWith("stop")) assert.equal(p.stopReason,"cancelled");
      assert(!settled.events.some(e=>e.kind==="technical_result"),scenario);
    }
    console.log("PASS writable user and explicit Neon conversations, persisted direct writes, bounded text-only recovery, Stop, and no replay after dispatch, memory or host-side writes");
  } finally {
    try {await daemon?.close();} finally {
      await rm(root,{recursive:true,force:true});
    }
  }
}
if(process.argv[2]===fixtureFlag) await peer(process.argv[3]!,process.argv[4]!);else await verify();
