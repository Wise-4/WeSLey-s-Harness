import type { TaskState } from "@myharness/shared";
import { ProcessExitUnconfirmedError } from "../process/process-supervisor.js";
import type { RoomRecord } from "../storage/store.js";
import { WorkspaceProvisioningError } from "./delivery-service.js";
import { hasUnfinishedTask } from "./room-context.js";
import { errorMessage } from "./room-state.js";

// 根据失败前的房间状态决定进程复检后恢复到的入口；已有复检记录保持不变。
export function processFailureState(room: RoomRecord, error: unknown): Pick<TaskState, "processCheck"> {
  const check = room.taskState.processCheck;
  if (error instanceof ProcessExitUnconfirmedError) {
    if (check) return { processCheck: check };
    if (room.status === "needs_check") return { processCheck: { status: "needs_check", pauseReason: room.taskState.pauseReason } };
    if (room.taskState.organization?.decision) return { processCheck: { status: "awaiting_approval" } };
    return { processCheck: room.status === "stopping" || hasUnfinishedTask(room.taskState)
      ? { status: "paused", pauseReason: room.taskState.pauseReason ?? errorMessage(error) } : { status: "idle" } };
  }
  return error instanceof WorkspaceProvisioningError && check
    ? { processCheck: { status: "needs_check", pauseReason: errorMessage(error) } } : {};
}
