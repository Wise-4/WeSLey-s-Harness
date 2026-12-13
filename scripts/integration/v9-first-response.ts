import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream, type SessionConfigOption } from "@agentclientprotocol/sdk/unstable";
import { startDaemon } from "../../packages/server/src/index.js";
import { Store } from "../../packages/server/src/storage/store.js";
import type { RoomEvent, TurnTiming } from "../../packages/shared/src/index.js";
import { launchTestBrowser } from "./fixtures/test-browser.js";

async function peer(root: string) {
  const modes = { currentModeId: "edit", availableModes: [{ id: "edit", name: "Edit" }, { id: "readonly", name: "Read only" }] };
  const values = {model:"one",effort:"high"};
  const options = (): SessionConfigOption[] => (["model","effort"] as const).map(id => ({
    id, name:id, type:"select" as const, currentValue:values[id],
    options:(id==="model" ? ["one","two"] : ["high","low"]).map(value=>({value,name:value})),
  }));
  const wait = async (marker: string) => {
    const deadline = Date.now()+15000;
    while (!await access(join(root, marker)).then(()=>true,()=>false)) {
      assert(Date.now()<deadline, marker); await delay(20);
    }
  };
  await agent().onRequest(methods.agent.initialize, ({params})=>({
    protocolVersion:params.protocolVersion, agentInfo:{name:"@agentclientprotocol/codex-acp",version:"test"},
    agentCapabilities:{loadSession:true,sessionCapabilities:{close:{}},mcpCapabilities:{http:true}},
  })).onRequest(methods.agent.session.new, async ()=>{
    await wait("connect");
    return {sessionId:randomUUID(),modes,configOptions:options()};
  }).onRequest(methods.agent.session.close, ()=>({}))
    .onRequest(methods.agent.session.load, async ()=>{
      await wait("resume"); return {modes,configOptions:options()};
    }).onRequest(methods.agent.session.setMode, ({params})=>{ modes.currentModeId=params.modeId; return {}; })
    .onRequest(methods.agent.session.setConfigOption, async ({params})=>{
      values[params.configId as keyof typeof values]=String(params.value);
      if (params.configId==="effort" && await access(join(root,"coupled")).then(()=>true,()=>false)) values.model="one";
      return {configOptions:options()};
    }).onRequest(methods.agent.session.prompt, async ({params,client})=>{
      const sessionId=params.sessionId;
      const text=params.prompt.flatMap(part=>part.type==="text" ? [part.text] : []).join("\n");
      const context=JSON.parse(text.split("<work_context>\n")[1]!.split("\n</work_context>")[0]!.split("\n").at(-1)!);
      await appendFile(join(root,"calls"),JSON.stringify({sessionId,pid:process.pid,...values,mode:modes.currentModeId,sources:context.sources})+"\n");
      await wait("begin");
      await client.notify(methods.client.session.update,{ sessionId,
        update:{sessionUpdate:"tool_call",toolCallId:randomUUID(),kind:"read",title:"Read fixture",status:"completed"} });
      await wait("write");
      await client.notify(methods.client.session.update,{sessionId,update:{
        sessionUpdate:"agent_message_chunk",content:{type:"text",text:"Confirmed " + values.model},
      }});
      return {stopReason:"end_turn"};
    }).connect(ndJsonStream(Writable.toWeb(process.stdout),Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)).closed;
}

async function verify() {
  const root=await realpath(await mkdtemp(join(tmpdir(),"mh-start-")));
  const cwd=join(root,"project");
  const web=new URL("../../packages/web/",import.meta.url);
  const { preview }=await import(createRequire(new URL("package.json",web)).resolve("vite"));
  const release=(name:string)=>writeFile(join(root,name),"ok");
  const previous=process.env.MYHARNESS_FLOW_VERSION;
  let daemon:Awaited<ReturnType<typeof startDaemon>>|undefined;
  let server:Awaited<ReturnType<typeof preview>>|undefined;
  let browser:Awaited<ReturnType<typeof launchTestBrowser>>|undefined;
  try {
    process.env.MYHARNESS_FLOW_VERSION="9";
    await mkdir(cwd);
    const git=(...args:string[])=>promisify(execFile)("git",args,{cwd,windowsHide:true});
    await git("init","--initial-branch=main","--template=");
    await git("-c","user.name=Fixture","-c","user.email=fixture@example.invalid","-c","commit.gpgsign=false","commit","--allow-empty","-m","empty");
    daemon=await startDaemon(join(root,"data"),0);
    const url=daemon.url;
    const api=async<T={id:string}>(path:string,body?:object)=>{
      const res=await fetch(url+"/api/"+path,body?{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)}:{});
      assert(res.ok,path+" HTTP "+res.status);return res.json() as Promise<T>;
    };
    const ws=await api("workspaces",{name:"Time to first reply",repoRoot:cwd});
    const role=await api("roles",{handle:"astra",displayName:"Astra",model:"one",effort:"high",rolePrompt:"",
      acpCommand:process.execPath,acpArgs:["--import",import.meta.resolve("tsx"),fileURLToPath(import.meta.url),"--peer",root]});
    const room=await api("workspaces/"+ws.id+"/rooms",{title:"First response"});
    const path="rooms/"+room.id;
    const read=()=>api<{hasActiveJob:boolean;events:RoomEvent[]}>(path+"?includeDiff=false");
    const target={target:url,changeOrigin:true,headers:{origin:url}};
    server=await preview({root:fileURLToPath(web),configFile:false,preview:{host:"127.0.0.1",port:0,
      proxy:{"/api":target,"/ws":{...target,ws:true}}}});
    browser=await launchTestBrowser();
    const page=await browser.newPage({viewport:{width:1320,height:820}});
    page.setDefaultTimeout(8500);
    const errors:string[]=[];
    page.on("pageerror",error=>errors.push(error.message));
    let snapshots=0;
    page.on("request",req=>{ if(new URL(req.url()).pathname==="/api/"+path) snapshots++; });
    await page.goto(server.resolvedUrls.local[0]+"?workspace="+ws.id+"&room="+room.id,{waitUntil:"networkidle"});
    const input=page.getByRole("textbox",{name:"发消息"});
    const live=page.locator("[data-turn-id] .mh-live-tag");
    await input.fill("第一条消息");
    const before=snapshots;
    const started=performance.now();
    await input.press("Enter");
    await live.filter({hasText:"正在建立会话"}).waitFor();
    const elapsed=Math.round(performance.now()-started);
    assert.equal(snapshots,before,"An online send must not refetch the room");
    assert.equal((await read()).events.filter(e=>e.kind==="agent_message").length,0);
    await release("connect");
    await live.filter({hasText:"等待模型输出"}).waitFor();
    await page.reload();
    await live.filter({hasText:"等待模型输出"}).waitFor();
    await release("begin");
    await live.filter({hasText:"已调用 1 次工具"}).waitFor();
    await release("write");
    await page.getByText("Confirmed one",{exact:true}).waitFor();
    await live.waitFor({state:"detached"});
    const waitIdle=async()=>{
      const deadline=Date.now()+9000;
      while((await read()).hasActiveJob){assert(Date.now()<deadline);await delay(25);}
    };
    await waitIdle();
    const first=(await read()).events.find(e=>e.kind==="agent_message")!.payload as { timing:TurnTiming };
    const t=first.timing;
    assert(!t.resumed && t.firstTextMs!>=t.firstActivityMs! && t.firstActivityMs!>=t.submittedMs &&
      t.submittedMs>=t.configuredMs && t.configuredMs>=t.initializedMs && t.initializedMs>=t.acquiredMs);
    await page.getByRole("button",{name:"时间线",exact:true}).click();
    await page.locator(".mh-response-timing summary").click();
    await page.getByText(/提交后首次活动/).waitFor();
    await api(path+"/roles/"+role.id+"/override",{model:"two",effort:"low"});
    await input.fill("切换后请继续");
    await input.press("Enter");
    await live.filter({hasText:"正在恢复会话"}).waitFor();
    await release("resume");
    await page.getByText("Confirmed two",{exact:true}).waitFor();
    await waitIdle();
    const records=async()=>(await readFile(join(root,"calls"),"utf8")).trim().split("\n").map(line=>JSON.parse(line));
    const [one,two]=await records();
    assert.equal(one.sessionId,two.sessionId);
    assert.equal(one.pid,two.pid);
    assert.deepEqual([two.model,two.effort],["two","low"]);
    const after=(await read()).events.findLast(e=>e.kind==="agent_message")!.payload as {timing:TurnTiming};
    assert(after.timing.resumed && after.timing.hot);
    await release("coupled");
    await api(path+"/roles/"+role.id+"/override",{model:"two",effort:"high"});
    await api(path+"/messages",{text:"不得使用意外切换的模型"});
    await waitIdle();
    assert((await read()).events.some(e=>e.kind==="paused" && e.contentText?.includes("did not apply model")));
    assert.equal((await records()).length,2,"A coupled model reset must fail before prompt");
    await rm(join(root,"coupled"));
    await api(path+"/roles/"+role.id+"/reset-session",{});
    await rm(join(root,"connect"));
    await input.fill("建立阶段停止");
    await input.press("Enter");
    await live.filter({hasText:"正在建立会话"}).waitFor();
    await page.getByRole("button",{name:"停止 @astra",exact:true}).click();
    await waitIdle();
    await live.waitFor({state:"detached"});
    assert.equal((await records()).length,2,"A stop before prompt must not send text to the host");
    const stopped=(await read()).events;
    const request=stopped.findLast(e=>e.kind==="human_message")!;
    const receipts=stopped.filter(e=>e.kind==="stopped" && (e.payload as {beforePrompt?:boolean})?.beforePrompt);
    assert.equal(receipts.length,1,"A setup error must not be reported as an operator stop");
    assert.equal((receipts[0]!.payload as {requestEventId:number}).requestEventId,request.id);
    await page.reload();
    await page.getByText(/本轮已停止，尚未向 @astra/).waitFor();
    await release("connect");
    await api(path+"/messages",{text:"只回答新问题"});
    await waitIdle();
    const followup=await records();
    assert.equal(followup.length,3);
    const sources=followup[2].sources as {eventId:number;text:string;stoppedBeforePrompt?:boolean}[];
    assert.equal(sources.find(s=>s.eventId===request.id)?.stoppedBeforePrompt,true);
    assert.deepEqual(sources.filter(s=>s.stoppedBeforePrompt).map(s=>s.text),["建立阶段停止"]);
    assert(sources.some(s=>s.text==="只回答新问题"));
    // An old checkpoint did not record the access mode in its routing key.
    const legacy=(model:string,effort:string)=>{
      const db=new Store(join(root,"data","data.sqlite"));
      try {
        const checkpoint=db.getDialogueSession(room.id,role.id)!;
        db.putDialogueSession({...checkpoint,routingContext:JSON.stringify([model,effort,null])});
      } finally { db.close(); }
    };
    legacy("two","high");
    await api(path+"/roles/"+role.id+"/override",{model:"one",effort:"low"});
    await api(path+"/messages",{text:"升级后第一次切换"});
    await waitIdle();
    const upgraded=(await records())[3];
    assert.equal(upgraded.sessionId,followup[2].sessionId,"Retain the original thread on first upgrade and model change");
    assert.deepEqual(upgraded.sources.map((s:{text:string})=>s.text),["升级后第一次切换"]);
    legacy("one","low");
    await api(path+"/messages",{text:"只读：核对新设置"});
    await waitIdle();
    const consult=(await records())[4];
    assert.equal(consult.mode,"readonly");
    assert.notEqual(consult.sessionId,upgraded.sessionId,"Matching legacy model values cannot override a mode change");
    assert.deepEqual(errors,[]);
    console.log("PASS first feedback",elapsed,"ms before releasing delayed provider; reconnect, timing, native thread reconfiguration and early Stop");
  } finally {
    await browser?.close();await server?.close();await daemon?.close();
    if(previous===undefined)delete process.env.MYHARNESS_FLOW_VERSION;else process.env.MYHARNESS_FLOW_VERSION=previous;
    await rm(root,{recursive:true,force:true,maxRetries:3});
  }
}

if(process.argv[2]==="--peer") await peer(process.argv[3]!); else await verify();
