import type { AgentToolActivity, LiveTurn, RoomEvent } from "@myharness/shared";

// 区分已经提交给宿主、宿主有输出和真正动用工具。正文可以是开场白，也可能是宿主的排队提示。
export function latestTool(turn: LiveTurn) {
  // 并行任务的结束顺序可能与调用顺序不同。
  return turn.toolActivity?.reduce<AgentToolActivity | undefined>((last, tool) =>
    !last || tool.updatedAt >= last.updatedAt ? tool : last, undefined);
}

export function liveStatus(turn: LiveTurn, last: AgentToolActivity | undefined) {
  if (turn.queuePosition) return "排队中 · 第 " + turn.queuePosition + " 位";
  if (turn.phase === "connecting") return "连接宿主";
  if (turn.phase === "opening" || turn.phase === "restoring") return "准备模型会话";
  if (!last) return turn.text ? "已收到文字" : turn.thought ? "模型处理中" : "等待响应";
  const kind = last.category === "edit" ? "文件编辑" : last.category === "read" ? "查阅" :
    last.category === "command" ? "命令" : "工具";
  const state = last.status === "completed" ? "已完成" : last.status === "failed" ? "失败" :
    last.status === "pending" ? "等待中" : "进行中";
  return kind + state + " · 共 " + turn.toolCount + " 次工具活动";
}

export function latestReceipt(events: RoomEvent[], taskId: number) {
  for (let i = events.length - 1; i >= 0; --i) {
    const event = events[i]!;
    if (event.id <= taskId) break;
    const data = event.payload as { taskSourceEventId?:number; nodeId?:string; stage?:string; verdict?:string;
      commit?:string; exitCode?:number; code?:number; timedOut?:boolean; planItemKey?:string } | undefined;
    if (data?.taskSourceEventId !== taskId) continue;
    let label: string | undefined;
    switch(event.kind) {
      case "work_progress":
        if (data.stage === "merged") label = "子任务已整合";
        if (data.stage === "conflict") label = "整合遇到冲突";
        break;
      case "test_result": {
        const code=data.exitCode ?? data.code;
        const summary=data.timedOut ? "超时" : code===0 ? "通过" : code!==undefined ? "失败" : undefined;
        if (summary) label=(data.nodeId ? "独立测试" : "整体回归") + summary;
        break;
      }
      case "agent_artifact": if(data.commit) label="子任务提交 " + data.commit.slice(0,8); break;
      case "work_audit":
        if (data.verdict === "pass") label = "独立审查通过";
        if (data.verdict === "revise") label = "审查要求修改";
        break;
      case "work_inputs_bound": label="已绑定执行基线"; break;
      case "agent_assigned": if(data.planItemKey) label="已登记分工"; break;
    }
    if (label) return {id:event.id,seq:event.seq,label};
  }
}
