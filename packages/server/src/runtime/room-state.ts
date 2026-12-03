import type { PendingPlan, RoomStatus, TaskState, WsEnvelope } from "@myharness/shared";
import type { RoomEvent, RoomEventInput, RoomRecord, WorkspaceRecord } from "../storage/store.js";
import { HttpError } from "./inputs.js";
import type { Job } from "./turn-runner.js";

export interface RoomStateOperations {
  getRoom(id: string): RoomRecord;
  workspace(id: string): WorkspaceRecord;
  job(id: string): Job | undefined;
  active(job: Job): boolean;
  current(job: Job): RoomRecord;
  available(room: RoomRecord): void;
  change(room: RoomRecord, status: RoomStatus, patch: Partial<TaskState>, event?: RoomEventInput, persist?: () => void): RoomRecord;
  append(room: RoomRecord, input: RoomEventInput, conclusion?: boolean): RoomEvent;
  emit(roomId: string, type: WsEnvelope["type"], payload: unknown): void;
}

export const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
export const system = (kind: RoomEventInput["kind"], contentText?: string, payload?: unknown): RoomEventInput =>
  ({ kind, actorType: "system", actorId: "daemon", contentText, payload });
export function pendingPlan(room: RoomRecord): PendingPlan | undefined {
  const plan = room.taskState.pendingPlan;
  return room.status === "awaiting_approval" && plan?.epoch === room.taskState.mandateEpoch ? plan : undefined;
}

export function conflict(message: string): never {
  throw new HttpError(409, message);
}
