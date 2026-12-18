import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { DeliveryPreview, RoomRecord, RoomEvent } from "../../packages/shared/src/index.js";
import { startDaemon } from "../../packages/server/src/index.js";
import { isolatedCodexConfiguration, registered } from "./probe-astra-live.js";

const run = promisify(execFile);
type View = RoomRecord & {hasActiveJob: boolean; events: RoomEvent[]};

async function main() {
  const root = await realpath(await mkdtemp(join(tmpdir(),"strata-delivery-")));
  const repo = join(root,"example"), home = join(root,"codex"), agy = join(root,"gemini");
  const git = async (...args:string[]) => (await run("git",args,{cwd:repo,windowsHide:true})).stdout.trim();
  const start = Date.now();
  const branch = "feat/repeated-values";
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  async function api<T>(path:string, body?:unknown) {
    const res = await fetch(daemon!.url+"/api/"+path,{method:body?"POST":"GET",
      headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
    assert(res.ok,path+" "+res.status);
    return await res.json() as T;
  }
  try {
    await mkdir(repo);
    await mkdir(agy);
    await git("init","--initial-branch=main","--template=");
    await git("config","user.name","Strata fixture");
    await git("config","user.email","example@example.invalid");
    await writeFile(join(repo,"total.mjs"),"export const total = xs => [...new Set(xs)].reduce((a,b) => a+b, 0);\n");
    const check = 'import {total} from "./total.mjs"; import assert from "node:assert/strict";\n' +
      'assert.equal(total([2,2,3]),7); assert.equal(total([]),0); assert.equal(total([-1,-1]),-2);\n';
    await writeFile(join(repo,"verify.mjs"),check);
    await git("add",".");
    await git("-c","commit.gpgsign=false","commit","-m","Example");
    const initial = await git("rev-parse","HEAD");
    await assert.rejects(run(process.execPath,["verify.mjs"],{cwd:repo}),{code:1});
    await writeFile(join(repo,"keep.txt"),"uncommitted");
    await isolatedCodexConfiguration(home,repo);
    process.env.CODEX_HOME=home;
    const worker = process.env.MYHARNESS_LIVE_WORKER ?? "sol";
    const reviewer = process.env.MYHARNESS_LIVE_REVIEWER ?? "neon";
    assert.notEqual(worker,reviewer);
    daemon = await startDaemon(join(root,"state"),0);
    const ws = await api<{id:string}>("workspaces",{name:"test",repoRoot:repo});
    const names = new Map<string,string>();
    for(const handle of new Set(["astra",worker,reviewer])) {
      const role = registered(handle);
      const r = await api<{id:string}>("roles",{handle,displayName:handle,acpCommand:role.command,
        acpArgs:handle==="neon"?[...role.args,"--gemini-dir="+agy,"--include-default-customizations=false","--disable-telemetry"]:role.args,
        model:role.model,effort:role.effort,speedTier:role.speedTier,
        rolePrompt:"This is an isolated two-file test. Work only in your assigned directory. No external research, no Git changes. Use the advertised myHarness action for your stage. Keep it concise."});
      names.set(r.id,handle);
    }
    const room = await api<View>("workspaces/"+ws.id+"/rooms",{title:"Duplicate values"});
    const path = "rooms/"+room.id;
    const text = "@"+reviewer+" 你派 @"+worker+" 修复 total.mjs 重复数字漏算，新建分支 "+branch+
      "，完成后交你负责 review。只改 total.mjs，空数组仍为 0。运行 node verify.mjs 验证。工作台管理 Git。";
    await api(path+"/messages",{text,requestId:"one-request",test:{command:process.execPath,args:["verify.mjs"]}});
    let view:View, prev="";
    for (;;) {
      view=await api<View>(path);
      const org=view.taskState.organization;
      const stage=[view.status,org?.engineering?.stage,org?.nodes.map(n=>[names.get(n.roleId),n.workerStage??n.status].join("/")).join(" ")].join(" ");
      if(stage!==prev) console.log(Math.round((Date.now()-start)/1000),stage);
      prev=stage;
      if(!view.hasActiveJob) break;
      assert(Date.now()-start<900000,"15 minute live probe limit");
      await delay(1500);
    }
    const turns=view.events.filter(e=>e.kind==="agent_message").map(e=>{
      const data=e.payload as {stopReason:string;configOptions?:{key:string;currentValue:string}[]};
      const info=e.payload as {action?:string;auditReminder?:boolean;activity?:{toolCount?:number}};
      return [names.get(e.actorId),data.configOptions?.find(o=>o.key==="model")?.currentValue,data.stopReason,info.action,!!info.auditReminder,info.activity?.toolCount];
    });
    console.log(JSON.stringify({turns,events:view.events.map(e=>e.kind),reason:view.taskState.pauseReason?.split("\n")[0]?.slice(0,160)}));
    if(view.status!=="idle") console.log("Last public reply",view.events.findLast(e=>e.kind==="agent_message")?.contentText?.slice(-250));
    const org=view.taskState.organization!;
    assert.equal(view.status,"idle");
    const jobs=org.nodes.filter(n=>n.planItemKey);
    const primary = jobs.filter(n=>!n.reworkOf);
    assert.equal(primary.length,1,"the original assignment must run exactly once");
    for(const job of jobs) {
      assert.equal(names.get(job.roleId),worker);
      assert.equal(job.workerStage,"merged");
      assert(job.commit);
      if(job.reworkOf) assert(jobs.some(n=>n.id===job.reworkOf && n.id!==job.id));
    }
    const revisions=view.events.filter(e=>e.kind==="work_audit" && (e.payload as {verdict?:string})?.verdict==="revise");
    assert(jobs.length-1<=revisions.length,"additional worker needs a review finding");
    console.log(JSON.stringify({initial:primary.length,rework:jobs.length-primary.length,reviewRevisions:revisions.length}));
    assert.equal(names.get(org.engineering!.reviewerRoleId!),reviewer);
    const auditNode=org.nodes.find(node=>node.id===org.engineering?.audit?.nodeId);
    assert(auditNode && auditNode.tier==="subagent" && names.get(auditNode.roleId)===reviewer);
    assert.equal(org.engineering!.audit?.verdict,"pass");
    assert.equal(view.events.filter(e=>e.kind==="human_message").length,1);
    const plan=await api<DeliveryPreview>(path+"/delivery/preflight");
    assert.equal(plan.defaultBranch,branch);
    assert.equal(plan.defaultHead,initial);
    assert.equal(plan.taskHead,view.taskState.finalCommitSha);
    assert.equal(plan.mode,"fast_forward");
    await api(path+"/delivery/merge",{expectedDefaultHead:plan.defaultHead,expectedTaskHead:plan.taskHead});
    const target=org.target!.repoRoot;
    assert.equal(await git("rev-parse","main"),initial);
    assert.equal(await git("rev-parse",branch),plan.taskHead);
    assert.equal(await git("diff","--name-only",initial,plan.taskHead),"total.mjs");
    assert.equal(await readFile(join(repo,"keep.txt"),"utf8"),"uncommitted");
    assert.equal(await readFile(join(target,"verify.mjs"),"utf8"),check);
    await run(process.execPath,["verify.mjs"],{cwd:target});
    console.log(JSON.stringify({result:"PASS",elapsedMs:Date.now()-start,base:initial,head:plan.taskHead,branch,worker,reviewer}));
  } finally {
    try {await daemon?.close();} finally {await rm(root,{recursive:true,force:true});}
  }
}
if(process.argv.includes("--live"))await main();
else console.log("Use --live to run the isolated billable model test.");
