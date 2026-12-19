import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFile,mkdir,mkdtemp,readFile,writeFile,rm,realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent,methods,ndJsonStream } from "@agentclientprotocol/sdk/unstable";
import { startDaemon } from "../../packages/server/src/index.js";
import { Store,type RoomRecord,type RoomEvent } from "../../packages/server/src/storage/store.js";

async function until<T>(read:()=>Promise<T>, done:(r:T)=>boolean) {
  const end = Date.now()+50000;
  for (;;) {
    const r=await read(); if (done(r)) return r;
    assert(Date.now()<end,"Fixture did not reach the expected boundary"); await delay(35);
  }
}
async function peer(handle:string,root:string) {
  let url="";
  const modes={currentModeId:"readonly",availableModes:[{id:"readonly",name:"Read Only"},{id:"edit",name:"Edit"}]};
  async function call(name:string,args:unknown) {
    const r=await fetch(url,{method:"POST",headers:{"content-type":"application/json",accept:"application/json, text/event-stream"},
      body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:args}})});
    const body=await r.json() as {error?:unknown;result?:{isError?:boolean}};
    assert.equal(r.status,200);assert(body.result&&!body.result.isError,JSON.stringify(body));
  }
  await agent().onRequest(methods.agent.initialize,({params})=>({protocolVersion:params.protocolVersion,
    agentCapabilities:{mcpCapabilities:{http:true},loadSession:true}}))
    .onRequest(methods.agent.session.new,({params})=>{const server=params.mcpServers[0];assert(server&&"url" in server);url=server.url;return {sessionId:randomUUID(),modes};})
    .onRequest(methods.agent.session.load,({params})=>{const server=params.mcpServers[0];assert(server&&"url" in server);url=server.url;return {modes};})
    .onRequest(methods.agent.session.setMode,()=>({})).onRequest(methods.agent.session.prompt,async({params,client})=>{
      const text=params.prompt.map(b=>b.type==="text"?b.text:"").join("");
      let out:string;
      if (handle !== "astra") assert.fail("Neon must not receive default intake or post-delivery narration");
      if (text.includes("Start second epoch task")) {
        await until(()=>readFile(join(root,"second-release"),"utf8").catch(()=>""),Boolean);
        const context=text.split("\n").find(line=>line.startsWith('{"version":1,"roomId":'));
        assert(context,"Second task work context is missing");
        const requestEventId=(JSON.parse(context) as {requestEventId:number}).requestEventId;
        await call("report",{kind:"diagnosis",summary:"第二个任务已完成",evidenceEventIds:[requestEventId],limitations:[]});
        out="第二个任务已经存档。";
      } else if (text.includes("You are Astra, the engineering owner.")) {
        assert(text.includes("original baseline 91"));assert(text.includes("Trace cause without editing"));
        const firstTurn=!(await readFile(join(root,"main"),"utf8").catch(()=>""));
        if (firstTurn) {
          assert(!text.includes("Material delta 47"));
          await writeFile(join(root,"main"),params.sessionId);
          await until(()=>readFile(join(root,"release"),"utf8").catch(()=>""),Boolean);
        } else {
          assert.notEqual(await readFile(join(root,"main"),"utf8"),params.sessionId);
          assert.notEqual(await readFile(join(root,"consult"),"utf8"),params.sessionId);
          assert(text.includes("Material delta 47"),"The retry engineering turn must include the operator supplement");
        }
        await appendFile(join(root,"reports"),firstTurn?"initial\n":"retry\n");
        const id=Number(await readFile(join(root,"source"),"utf8"));
        await call("report",{kind:"diagnosis",summary:"原因已由原始材料核实",evidenceEventIds:[id],limitations:["耗时未测"]});out="工程判断已经存档。";
      } else if (text.includes("查一下原约束")) {
        assert(text.includes("original baseline 91"));
        await writeFile(join(root,"consult"),params.sessionId);out="原约束仍在，此轮只查资料。";
      } else {
        assert(text.includes("original baseline 91") && text.includes("propose a scoped diagnosis"));
        await call("propose_work",{summary:"Trace cause without editing; keep both histories."});out="已经有可授权的提案。";
      }
      await client.notify(methods.client.session.update,{sessionId:params.sessionId,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:out}}});
      return {stopReason:"end_turn"};
    }).connect(ndJsonStream(Writable.toWeb(process.stdout),Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)).closed;
}
async function verify() {
  const root=await realpath(await mkdtemp(join(tmpdir(),"mh-v9-entry-")));
  const repo=join(root,"repo"),data=join(root,"state");
  let daemon:Awaited<ReturnType<typeof startDaemon>>|undefined;
  type View=RoomRecord & {hasActiveJob:boolean;events:RoomEvent[]};
  async function api<T>(path:string,method="GET",body?:unknown,status=200) {
    const r=await fetch(daemon!.url+"/api"+path,{method,headers:{"content-type":"application/json"},body:body===undefined?undefined:JSON.stringify(body)});
    const b=await r.text();assert.equal(r.status,status,path+": "+b);return JSON.parse(b) as T;
  }
  try {
    await mkdir(repo);const git=(...args:string[])=>promisify(execFile)("git",args,{cwd:repo});
    await git("init","--initial-branch=main","--template=");await git("-c","user.name=T","-c","user.email=t@example.invalid","-c","commit.gpgsign=false","commit","--allow-empty","-m","fixture");
    daemon=await startDaemon(data,0);
    const ws=await api<{id:string}>("/workspaces","POST",{name:"Operator",repoRoot:repo},201);
    const roles:Record<string,string>={};
    for (const h of ["neon","astra"]) roles[h]=(await api<{id:string}>("/roles","POST",{handle:h,displayName:h,rolePrompt:"",
      acpCommand:process.execPath,acpArgs:["--import",import.meta.resolve("tsx"),fileURLToPath(import.meta.url),"--peer",h,root]},201)).id;
    const r=await api<View>("/workspaces/"+ws.id+"/rooms","POST",{title:"go and ask"},201),p="/rooms/"+r.id;
    await api(p,"PATCH",{team:{neonRoleId:roles.neon,astraRoleId:roles.astra,subagentRoleIds:[],maxConcurrency:2}});
    const send=(body:unknown,status=202)=>api<RoomEvent>(p+"/messages","POST",body,status);
    const done=()=>until(()=>api<View>(p),s=>!s.hasActiveJob);
    const source=await send({text:"original baseline 91; propose a scoped diagnosis"});await writeFile(join(root,"source"),String(source.id));
    const proposed=await done();assert(proposed.events.some(e=>e.kind==="work_proposed"));
    const request={text:"go",mode:"work",requestId:"go-1"};const [a,b]=await Promise.all([send(request),send(request)]);
    assert.equal(a.id,b.id); await send({...request,text:"edit instead"},409);
    const main=await until(()=>readFile(join(root,"main"),"utf8").catch(()=>""),Boolean);
    await send({text:"@astra go"},409);
    await send({text:"go",mode:"queue"},409);
    const active=await api<View>(p);const epoch=active.taskState.mandateEpoch;assert.equal(epoch,1);
    assert(active.taskState.organization?.sourceEventIds?.includes(source.id));
    const supplement={mode:"supplement",text:"Material delta 47",expectedEpoch:epoch,requestId:"material-47"};
    const note=await send(supplement);assert.equal((await send(supplement)).id,note.id);
    await send({...supplement,requestId:"old",expectedEpoch:epoch+1},409);
    await send({...supplement,requestId:"zero",expectedEpoch:0},400);
    const question=await send({text:"@astra 查一下原约束",mode:"consult",sourceEventIds:[source.id]});
    assert(question.id);const side=await until(()=>readFile(join(root,"consult"),"utf8").catch(()=>""),Boolean);
    assert.notEqual(main,side);
    const during=await api<View>(p);assert.equal(during.taskState.mandateEpoch,epoch);assert.equal(during.taskState.taskSourceEventId,a.id);
    assert.deepEqual(during.taskState.organization?.materialEventIds,[note.id]);
    const store=new Store(join(data,"data.sqlite"));
    try {
      assert.equal(store.sessions.getDialogueSession(r.id,roles.astra!)?.acpSessionId,side);
      assert.equal(store.sessions.getRoomRoleSession(r.id,roles.astra!)?.acpSessionId,undefined,
        "An isolated plan inspection cannot become the persistent task writer");
      const inspection = store.roomEvents.listRoomEventsByKind(r.id,"context_prepared").find(event =>
        (event.payload as {requestEventId:number}).requestEventId === a.id);
      assert.equal((inspection?.payload as {checkout:string}).checkout,"private");
    } finally {store.close();}
    await writeFile(join(root,"release"),"go");
    const settled=await done();assert.equal(settled.status,"idle",settled.taskState.pauseReason);
    assert.deepEqual((await readFile(join(root,"reports"),"utf8")).trim().split("\n"),["initial","retry"]);
    assert.equal(settled.taskState.organization?.engineering?.result?.kind,"diagnosis");assert.equal(settled.taskState.worktreePath,undefined);
    assert.equal(settled.events.filter(e=>e.kind==="technical_result").length,1);
    assert.equal(settled.events.filter(e=>e.kind==="briefing"&&e.mandateEpoch===epoch).length,1);
    assert(settled.events.some(e=>(e.payload as {sideDiscussion?:boolean})?.sideDiscussion));
    await daemon.close();daemon=await startDaemon(data,0);
    assert.equal((await send(request)).id,a.id);
    const later=await api<View>(p);assert.equal(later.taskState.organization?.flowVersion,9);
    assert.equal(later.events.filter(e => e.kind === "technical_result").length, 1);
    // 推进到下一授权纪元后，再验证真实较早的正整数 epoch 会被拒绝。
    await send({text:"Start second epoch task",mode:"work",requestId:"second-epoch"});
    const secondActive=await until(()=>api<View>(p),s=>s.taskState.mandateEpoch>epoch&&s.hasActiveJob);
    assert.equal(secondActive.taskState.mandateEpoch,epoch+1);
    await send({...supplement,requestId:"earlier-epoch",expectedEpoch:epoch},409);
    await writeFile(join(root,"second-release"),"go");
    await done();
    console.log("PASS Astra default proposal → explicit work, exact request receipts across restart, live same-role consult, supplement, epoch and primary session isolation");
  } finally {
    await daemon?.close();await rm(root,{recursive:true,force:true});
  }
}
if(process.argv[2]==="--peer") await peer(process.argv[3]!,process.argv[4]!);else await verify();
