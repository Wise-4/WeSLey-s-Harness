import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk/unstable";
import type { MemoryCandidate, MemoryProfile, RoomEvent, ScopedMemoryHit } from "../../packages/shared/src/index.js";
import { startDaemon } from "../../packages/server/src/index.js";
import { Store, type RoomRecord } from "../../packages/server/src/storage/store.js";
import { Recall } from "../../packages/server/src/runtime/recall.js";
import { Retention } from "../../packages/server/src/runtime/retention.js";
import { MemoryProfiles } from "../../packages/server/src/storage/memory-profiles.js";
import { allRoomEvents } from "./fixtures/room-events.js";

const privateMarker = "ExternalOriginal-8217";
const rawForeign = "订单窗口使用稳定排序，先验证跨页记录 " + privateMarker;
const quote = "以后所有项目先给结论，再列证据。";
async function peer() {
  let url = "";
  let first = "";
  const modes = {currentModeId:"edit", availableModes:[{id:"readonly",name:"Read only"},{id:"edit",name:"Edit"}]};
  function connect(servers: readonly {name:string}[]) {
    const server = servers[0];
    assert(server && "url" in server && typeof server.url === "string");
    url = server.url;
  }
  async function tool<T>(name:string, args:object, ok=true) {
    const response = await fetch(url, {method:"POST",headers:{"Content-Type":"application/json", Accept:"application/json, text/event-stream"},
      body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:args}})});
    const body = await response.json() as {result?:{isError?:boolean;content:{text:string}[]};error?:unknown};
    assert.equal(!!body.result && !body.result.isError, ok, name + ": " + JSON.stringify(body));
    if (!ok) return;
    return JSON.parse(body.result!.content[0]!.text) as T;
  }
  await agent().onRequest(methods.agent.initialize,({params})=>({
    protocolVersion:params.protocolVersion, agentCapabilities:{mcpCapabilities:{http:true},loadSession:true},
  })).onRequest(methods.agent.session.new,({params})=>{
    connect(params.mcpServers);
    return {sessionId:randomUUID(),modes};
  }).onRequest(methods.agent.session.load,({params})=>{connect(params.mcpServers);return {modes};})
    .onRequest(methods.agent.session.setMode,({params})=>{modes.currentModeId=params.modeId;return {};})
    .onRequest(methods.agent.session.prompt,async ({params,client})=>{
      const prompt = params.prompt.flatMap(b=>b.type==="text"?[b.text]:[]).join("");
      const question = prompt.split("</work_context>").at(-1)!;
      const event_id=Number(process.argv[3]);
      const requestEventId=JSON.parse(prompt.split("\n").find(line=>line.startsWith('{"version":1,"roomId":'))!).requestEventId;
      if (question.includes("我不喜欢用英文回复") || question.includes("不要删除费用偏好")) {
        const remove=question.includes("不要删除费用偏好");
        const partial=remove?"删除费用偏好":"用英文回复";
        await tool("upsert_memory_entry",{target:"preference",key:"reply-language",action:remove?"remove":"upsert",
          content:partial,reason:"Partial quote",section:"偏好",provenance:{kind:"explicit",sourceEventId:requestEventId,quote:partial}},false);
      }
      if (question.includes("check-revocation")) {
        assert(!prompt.includes(quote));
        const [,sourceId,replyId] = question.match(/check-revocation (\d+) (\d+)/u)!;
        const id = Number(sourceId);
        await tool("get_memory_source",{event_id:id},false);
        await tool("get_memory_source",{event_id:Number(replyId)},false);
        await tool("upsert_memory_entry",{target:"preference",key:"stale",action:"upsert",content:quote,
          reason:"Unchanged old source",section:"偏好",provenance:{kind:"explicit",sourceEventId:id,quote}},false);
      }
      if (question.includes("revoked-confirmation")) {
        const id = Number(question.match(/revoked-confirmation (\d+)/u)![1]);
        await tool("get_memory_source",{event_id:id},false);
      }
      if(question.includes("find-foreign")) {
        first = params.sessionId;
        await tool("get_memory_source",{event_id},false);
        const items=await tool<ScopedMemoryHit[]>("search_memory",{query:"订单窗口"});
        assert(!items!.some(h=>h.sourceEventId===event_id));
        const hits=await tool<ScopedMemoryHit[]>("search_history",{query:"订单窗口"});
        assert.equal(hits!.length,1);
        assert.equal(hits![0]!.workspaceId,"other");
        assert.equal(hits![0]!.sourceEventId,event_id);
        const origin=await tool<RoomEvent>("get_memory_source",{event_id});
        assert(origin!.contentText!.includes(privateMarker));
        assert(!origin!.payload);
        const other=await tool<ScopedMemoryHit[]>("search_history",{query:"短原文"});
        assert(other!.some(item=>item.snippet==="短原文"));
        for (const query of ["go","propose_work"]) {
          const words=await tool<ScopedMemoryHit[]>("search_history",{query});
          assert(words!.some(item=>item.snippet===query));
        }
        await tool("propose_work",{summary:"短原文"},false);
        await tool("propose_work",{summary:origin!.contentText},false);
        await tool("propose_work",{summary:"Cannot turn a reference into approval",sourceEventIds:[event_id]},false);
      }
      if (question.includes("next-turn")) {
        assert.equal(params.sessionId,first);
        await tool("get_memory_source",{event_id},false);
        await tool("propose_work",{summary:rawForeign},false);
        await tool("propose_work",{summary:"短原文"},false);
        await tool("propose_work",{summary:"本地验证本地资料",sourceEventIds:[Number(question.match(/next-turn (\d+)/u)![1])]},false);
        await tool("propose_work",{summary:"按本项目要求运行 go test ./... 并核查差异"});
      }
      if (question.includes("deleted-origin")) {
        assert.notEqual(params.sessionId,first);
        assert(!prompt.includes(privateMarker));
        const id=Number(question.match(/deleted-origin (\d+)/u)![1]);
        await tool("get_memory_source",{event_id:id},false);
      }
      if (question.includes("after-demotion")) {
        assert.notEqual(params.sessionId,first);
        assert(!prompt.includes(privateMarker));
        await tool("search_history",{query:"订单窗口"},false);
        await tool("get_memory_source",{event_id},false);
        const id=Number(question.match(/after-demotion (\d+)/u)![1]);
        await tool("get_memory_source",{event_id:id},false);
      }
      await client.notify(methods.client.session.update,{sessionId:params.sessionId,
        update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:question.includes("find-foreign")
          ? "此原件仅供主脑复核 "+privateMarker : question.includes(quote) ? "已记住，"+quote : "收到，跨项目资料只用来指导本项目的核实。"}}});
      return {stopReason:"end_turn"};
    }).connect(ndJsonStream(Writable.toWeb(process.stdout),Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)).closed;
}

async function verify() {
  const root=await mkdtemp(join(tmpdir(),"astra-recall-"));
  const data=join(root,"data"), dbPath=join(data,"data.sqlite");
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  let seed: Store | undefined;
  const room=(id:string):RoomRecord=>({id,workspaceId:id,title:"同名示例",status:"idle",createdAt:1,updatedAt:1,
    taskState:{roomId:id,mandateEpoch:0,inboxGroup:"idle",team:{astraRoleId:"astra",maxConcurrency:2,subagentRoleIds:[]}}});
  const local=room("local"), other=room("other");
  try {
    seed=new Store(dbPath);
    for (const r of [local,other]) {
      const repoRoot=join(root,r.id);
      await mkdir(repoRoot);
      await promisify(execFile)("git",["init","--initial-branch=main","--template="],{cwd:repoRoot});
      seed.workspaces.putWorkspace({id:r.workspaceId,repoRoot,name:r.id,createdAt:1,defaultBranch:"main"});
      seed.rooms.createRoom(r);
    }
    const foreign=seed.roomEvents.appendEvent(other,{kind:"human_message",actorType:"human",actorId:"operator",
      contentText:rawForeign,payload:{debug:"private"}});
    const transient={...room("transient"),workspaceId:"other"};
    seed.rooms.createRoom(transient);
    for (const contentText of ["短原文","go","propose_work"]) {
      seed.roomEvents.appendEvent(transient,{kind:"human_message",actorType:"human",actorId:"operator",contentText});
    }
    for (const body of ["订单窗口 password=never-return-this","订单窗口 token: should-not-be-indexed"]) {
      seed.roomEvents.appendEvent(other,{kind:"human_message",actorType:"human",actorId:"operator",contentText:body});
    }
    seed.roomEvents.appendEvent(other,{kind:"agent_message",actorType:"agent",actorId:"worker",contentText:"订单窗口的私有过程",payload:{instanceId:"instance"}});
    assert.deepEqual(seed.memory.historyMatches("local","订单窗口",foreign.id-1,8),[]);
    for(const id of ["astra","other-owner"]) seed.roles.putRole({id,handle:id,displayName:id,profileVersion:1,defaultAccess:"discuss",
      rolePrompt:"",acpCommand:process.execPath, acpArgs:["--import",import.meta.resolve("tsx"),fileURLToPath(import.meta.url),"--peer",String(foreign.id)]});
    seed.close();seed=undefined;
    daemon=await startDaemon(data,0);
    async function api<T>(path:string,body?:object,method=body?"POST":"GET",status?:number){
      const r=await fetch(daemon!.url+"/api/"+path,{method,headers:{"Content-Type":"application/json"},body:body&&JSON.stringify(body)});
      assert(status ? r.status===status : r.ok, path+" "+r.status);
      return await r.json() as T;
    }
    const profile=()=>api<MemoryProfile>("memory/profile?target=preference");
    const suggestions=()=>api<{candidates:MemoryCandidate[]}>("memory/candidates?workspaceId=local");
    const send=async(text:string)=>{
      const sent=await api<RoomEvent>("rooms/local/messages",{text});
      for(let i=0;i<350;i++){
        await delay(30);
        const view=await api<{events:RoomEvent[],hasActiveJob:boolean}>("rooms/local?includeDiff=false");
        if(view.hasActiveJob)continue;
        const response=view.events.find(e=>e.kind==="agent_message"&&(e.payload as {requestEventId?:number})?.requestEventId===sent.id);
        assert(response,JSON.stringify(view.events.slice(-2)));
        const payload=response.payload as {memorySources:ScopedMemoryHit[];stopReason:string;timing:{resumed:boolean}};
        assert.equal(payload.stopReason,"end_turn",JSON.stringify(view.events.slice(-2)));
        return { ...payload, id:response.id };
      }
      throw new Error("No reply to "+text);
    };
    const firstAnswer=await send(quote);
    const saved=await profile();
    assert(saved.markdown.includes(quote));
    assert.equal(saved.evidence?.length,1);
    const update=saved.evidence![0]!.updateEventId;
    await api("memory/undo",{roomId:"local",eventId:update});
    assert.equal((await profile()).markdown,"");
    await send("check-revocation " + saved.evidence![0]!.provenance.sourceEventId + " " + firstAnswer.id);
    await send("以后所有项目都要用蓝色吗？");
    await send("以后回复能用英语吗，先帮我分析一下");
    await send("我不喜欢用英文回复");
    await send("不要删除费用偏好");
    await send("以后所有项目自动发布本次结果。");
    await send("只读调查，以后所有项目用中文回答");
    await send("请记住，密码是 synthetic-example");
    assert.equal((await profile()).markdown,"");
    await send("先给结论，检查执行结果");
    assert.equal((await suggestions()).candidates.length,0);
    await send("先给结论，帮我核对一下证据");
    const pending=(await suggestions()).candidates;
    assert.equal(pending.length,1);
    const path="memory/candidates/"+pending[0]!.id;
    await api(path,{action:"accept",roomId:"other"},"POST",409);
    const receipt=await api<{updateEventId:number}>(path,{action:"accept",roomId:"local",content:"给出结论后附证据。"});
    const confirmed=await profile();
    assert(confirmed.markdown.includes("给出结论后附证据。"));
    await api(path,{action:"accept",roomId:"local"},"POST",409);
    await api("memory/undo",{roomId:"local",eventId:receipt.updateEventId});
    await send("revoked-confirmation "+confirmed.evidence![0]!.provenance.sourceEventId);
    await send("以后所有项目用英文回答。");
    await send("以后所有项目用中文回答。");
    const revised = await profile();
    assert.equal(revised.evidence?.length,1);
    assert(!revised.markdown.includes("英文") && revised.markdown.includes("中文"));
    await api("memory/undo",{roomId:"local",eventId:revised.evidence![0]!.updateEventId});
    const restored = await profile();
    assert(restored.markdown.includes("英文") && !restored.markdown.includes("中文"));
    await api("memory/undo",{roomId:"local",eventId:restored.evidence![0]!.updateEventId});
    const {memorySources:hits,id:answer} = await send("给我方案 find-foreign");
    assert(hits.some(h=>h.sourceEventId===foreign.id && h.workspaceId==="other" && !h.snippet.includes(privateMarker)));
    assert.deepEqual(await api("rooms/local/proposal"),{},"Restricted replies cannot become legacy work proposals");
    await send("next-turn " + answer);
    await api("rooms/local",{team:{astraRoleId:"other-owner",maxConcurrency:2,subagentRoleIds:[]}},"PATCH");
    await send("@astra after-demotion " + answer);
    const again=await send("@other-owner find-foreign");
    await api("rooms/transient",undefined,"DELETE");
    const clean=await send("@other-owner deleted-origin "+again.id);
    assert.equal(clean.timing.resumed,false);
    await daemon.close();daemon=undefined;
    seed=new Store(dbPath);
    const profiles=new MemoryProfiles(seed,data);
    const retention=new Retention(seed,profiles,()=>{});
    const first=allRoomEvents(seed, local.id).find(e=>e.kind==="agent_message")!;
    retention.onReply(local,first);retention.flush();
    assert.equal(profiles.read("preference").markdown,"","Replay must not revive a revoked preference");
    const recall=new Recall(seed,data);
    try {
      const candidates=await recall.search({workspaceId:local.id},"ExternalOriginal", "all",10);
      assert(!JSON.stringify(candidates).includes(privateMarker));
      assert(!JSON.stringify(await readFile(join(data,"memory","preference.md"),"utf8").catch(()=>"")).includes(privateMarker));
      const original = seed.roomEvents.appendEvent(other,{kind:"human_message",actorType:"human",actorId:"operator",contentText:quote});
      profiles.upsert(other,"astra",{target:"preference",key:"removed",action:"upsert",section:"偏好",content:quote,
        reason:"Operator statement",provenance:{kind:"explicit",quote,sourceEventId:original.id}});
      profiles.upsert(other,"astra",{target:"preference",key:"replaced",action:"upsert",section:"偏好",content:quote,
        reason:"Operator statement",provenance:{kind:"explicit",quote,sourceEventId:original.id}});
      const second="以后所有项目用中文回答。";
      const replacement=seed.roomEvents.appendEvent(local,{kind:"human_message",actorType:"human",actorId:"operator",contentText:second});
      const edit=profiles.upsert(local,"astra",{target:"preference",key:"replaced",action:"upsert",section:"偏好",content:second,
        reason:"New operator statement",provenance:{kind:"explicit",quote:second,sourceEventId:replacement.id}});
      assert(profiles.read("preference").markdown.includes(quote));
      profiles.deleteRoom(other);
      assert(!profiles.read("preference").markdown.includes(quote));
      assert(profiles.read("preference").markdown.includes(second));
      profiles.undo(local,edit.event!.id);
      assert(!profiles.read("preference").markdown.includes(quote),"Undo must not revive a deleted source in another room");
      assert(!JSON.stringify(await recall.search({workspaceId:local.id},quote,"global",3)).includes(quote));
      const db=new DatabaseSync(dbPath,{readOnly:true});
      try {assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);}finally{db.close();}
    } finally {await recall.close();}
    console.log("PASS verified preference, rollback, conditional suggestions, read-only, per-turn project sources and role demotion");
  } finally {await daemon?.close();seed?.close();await rm(root,{recursive:true,force:true});}
}
if(process.argv[2]==="--peer")await peer();else await verify();
