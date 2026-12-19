/** 只使用临时库与脱敏样例。MYHARNESS_EMBEDDING_DIR 指向本地 BGE 目录。 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { Recall } from "../../packages/server/src/runtime/recall.js";
import { Store } from "../../packages/server/src/storage/store.js";

// 在对照运行前确定每题的目标。换个说法时只改变问题，不更改已有材料。
const entries = [
  ["deliveryTarget", "交付目标", "批准方案时绑定工作树的目标分支、基线提交和计划版本。", "按方案开始后改动最后会合到哪里"],
  ["releaseWorker", "复用产出", "失败节点单独重跑。已通过独立验证的上游提交沿用原记录。", "一个同事做错了，其他人的活还得再做一遍吗"],
  ["roomArchived", "归档房间", "归档后保留历史查阅，禁止写入；恢复后才能重新发消息。", "收起来的聊天怎样才能重新说话"],
  ["lastSeenEventId", "会话续接", "同一角色在服务重启后可以加载原生会话，只发送新增事件。", "关掉服务后怎样继续昨天的话题"],
  ["deadline", "静默计时", "有效输出与工具活动会顺延空闲截止时间，总时限保持固定。", "为什么模型一直在跑工具却没有超时"],
  ["operatorInstructions", "个人指令", "操作者可以为主脑或所有角色设置跨项目长期规则。", "怎么让每个助手都遵循我的长期习惯"],
  ["recoveryId", "进程核查", "服务启动后复核旧进程是否已经退出，不能把未知进程自动终止。", "重开之后发现旧的程序还活着怎么办"],
  ["quoteSource", "消息引用", "显式引用正文不受已读水位限制，保留原文位置与版本。", "如何让追问带上早先回答里的证据"],
  ["pageTieBreak", "翻页边界", "时间相同的记录用唯一标识二次排序，防止导出时重复或遗漏。", "导出少了两笔，同一秒有好几条数据该怎样排序"],
  ["phaseClock", "首段回复", "分开记录宿主启动、恢复会话、准备材料与等待模型输出的时间。", "消息发出去很久都没有字，时间花在哪"],
  ["acceptanceRevision", "验收修订", "要求改变时旧版本的测试通过记录不能证明新要求已完成。", "拍板改了需求后，之前跑绿的检查还算数吗"],
  ["workerReview", "独立审查", "实现与复审使用不同的会话和检出目录，核对同一份候选代码。", "能让另一个实例单独检查我刚改的代码吗"],
  ["modelCatalog", "模型清单", "已知型号优先展示，真实配置由宿主在发送前核对。", "选择器能否先列出上次用过的模型"],
  ["draftKey", "房间草稿", "浏览器按站点和房间保留未发送内容，切换端口会改变存储范围。", "新端口打开页面为什么看不到之前没发的字"],
  ["reviewAnchor", "批注整改", "批注归属于指定的代码版本，修改后可以逐条人工核销。", "怎么检查上次在代码行上留的意见都修好了"],
  ["poolLimit", "并发限制", "设置进程池容量可以约束同时工作的宿主数量。", "怎样控制后台有多少个助手一起启动"],
] as const;
const absent = ["酒店早餐几点供应", "线上数据库的读写峰值是多少", "下次代码评审安排在哪一天", "短信通知每月有哪些收费标准"];
const fingerprint = createHash("sha256").update(JSON.stringify([entries,absent])).digest("hex");
const translated = [
  "Which branch gets the final changes?", "Do we redo successful work when another task fails?",
  "How do I speak in a conversation I archived?", "Can I continue yesterday's chat after a restart?",
  "Does using a tool reset the idle timer?", "Where can I save my long-term instructions for every assistant?",
  "Can the program safely kill a process left from a previous run?", "Can I quote an earlier reply in a follow-up?",
];
const home = mkdtempSync(join(tmpdir(),"mh-knowledge-"));
const file = join(home, "sample.sqlite");
const store = new Store(file);
const visible = { workspaceId:"sample" };
let recall: Recall | undefined;
const queries: Array<{kind:string;text:string;expected:number|null}> = [];
async function waitReady(engine: Recall) {
  for (let i=0; i<1000 && engine.state==="indexing"; i++) await delay(25);
  assert.equal(engine.state,"ready","Set MYHARNESS_EMBEDDING_DIR to an offline BGE model directory");
}

try {
  for (const id of ["sample","foreign"]) store.workspaces.putWorkspace({id,name:id,repoRoot:join(home,id),defaultBranch:"main",createdAt:0});
  for (const [key,title,rawText,ask] of entries) {
    const id=store.memory.indexMemory({workspaceId:"sample",sourceKind:"imported",title:key+" "+title,rawText});
    queries.push({kind:"identifier",text:key,expected:id},{kind:"keyword",text:title,expected:id},{kind:"paraphrase",text:ask,expected:id});
  }
  for (const text of absent) queries.push({kind:"absent",text,expected:null});
  const hidden=store.memory.indexMemory({workspaceId:"foreign",sourceKind:"imported",title:"其他项目",rawText:absent[0]!});
  const start=performance.now(), initialRSS=process.memoryUsage.rss();
  recall=new Recall(store,home);
  const cold=await recall.search(visible,"releaseWorker","workspace",3);
  assert.equal(cold[0]?.id,queries[3]!.expected);
  const coldSearchMs=performance.now()-start;
  assert.equal(recall.state,"standby","An exact lookup should leave the local model unloaded");
  const standbyRSS=process.memoryUsage.rss();
  await recall.search(visible,"如何开始查找离线材料","workspace",3);
  await waitReady(recall);
  const readyMs=performance.now()-start, readyRSS=process.memoryUsage.rss();
  translated.forEach((text,index) => queries.push({kind:"english",text,expected:queries[index*3]!.expected}));
  const result=[];
  for (const {kind,text,expected} of queries) {
    const entriesByStrategy: Record<string,{ids:number[];elapsedMs:number;semantic:boolean;bytes:number}>={};
    for (const method of ["fts","onDemand","both"]) {
      const count=recall.semanticQueries, before=performance.now();
      const hits = method==="fts" ? store.memory.searchScopedMemory(visible,text,"workspace",3)
        : await recall.search(visible,text,"workspace",3,0,Number.MAX_SAFE_INTEGER,method==="both");
      const ids=hits.map(h=>h.id);
      assert(!ids.includes(hidden));
      entriesByStrategy[method]={ids,elapsedMs:performance.now()-before,semantic:recall.semanticQueries>count,
        bytes:Buffer.byteLength(JSON.stringify(hits))};
    }
    result.push({kind,text,expected,...entriesByStrategy});
  }
  const db=new DatabaseSync(file,{readOnly:true});
  try {
    const metadata=db.prepare("SELECT model,dimensions,length(embedding) bytes,count(*) n FROM memory_vectors WHERE kind='item' GROUP BY model,dimensions,bytes").all();
    assert.equal(metadata[0]!.n,entries.length+1);
    const id=queries[0]!.expected!;
    const updating = recall.search(visible,"deliveryTarget","workspace",3,0,Number.MAX_SAFE_INTEGER,true);
    assert(store.memory.deleteMemoryItem(visible,id));
    assert(!(await updating).some(item => item.id===id));
    assert.equal(db.prepare("SELECT count(*) n FROM memory_vectors WHERE kind='item' AND source_id=?").get(id)!.n,0);
    assert(!(await recall.search(visible,"哪一个分支可以交付","workspace",3)).some(h=>h.id===id));
    // 覆写旧 ID，并在更新后追加入库，验证两种更新都能独立生效。
    const room={id:"r",workspaceId:"sample",title:"sample",status:"idle" as const,createdAt:1,updatedAt:1,
      taskState:{roomId:"r",mandateEpoch:0,inboxGroup:"idle" as const}};
    store.rooms.createRoom(room);
    const request=store.roomEvents.appendEvent(room,{kind:"human_message",actorId:"operator",actorType:"human",contentText:"什么时间开始核对回执？"});
    const item={...visible,sourceEventId:request.id,title:"新资料",sourceKind:"plan" as const};
    const changed=store.memory.indexMemory({...item,rawText:"旧说明"});
    async function digest(id:number,expected:string) {
      const hash=createHash("sha256").update(item.title+"\n"+expected).digest("hex");
      const read=db.prepare("SELECT digest FROM memory_vectors WHERE kind='item' AND source_id=?");
      for(let i=0;i<200;i++) {
        if(read.get(id)?.digest===hash)return;
        await delay(25);
      }
      assert.fail("Unexpected vector digest for "+id);
    }
    await digest(changed,"旧说明");
    const appended=store.memory.indexMemory({...item,sourceEventId:undefined,rawText:"新增说明"});
    await digest(appended,"新增说明");
    assert.equal(store.memory.indexMemory({...item,rawText:"修订后"}),changed);
    await digest(changed,"修订后");
    assert(!(await recall.search(visible,"修订后","workspace",10,0,request.id-1,true)).some(h=>h.id===changed));
    console.log(JSON.stringify({fingerprint,coldSearchMs,readyMs,initialRSS,standbyRSS,readyRSS,metadata,result,
      corpus:entries.map(([key,title,text],i)=>({id:queries[3*i]!.expected,key,title,text})),
      verified:{foreignExclusion:true,deletedExclusion:true,inFlightDeletion:true,incremental:true,cutoff:true}}));
  } finally {db.close();}
} finally {
  await recall?.close();store.close();rmSync(home,{force:true,recursive:true});
}
