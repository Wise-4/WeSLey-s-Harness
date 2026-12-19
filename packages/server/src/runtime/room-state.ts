import type { RoomStatus, TaskState, WorkspaceProject, WsEnvelope } from "@myharness/shared";
import type { RoomEvent, RoomEventInput, RoomRecord, WorkspaceRecord } from "../storage/store.js";
import { HttpError } from "../errors.js";
import type { Job } from "./turn-types.js";

export interface RoomStateOperations {
  getRoom(id: string): RoomRecord;
  workspace(id: string): WorkspaceRecord;
  project(room: RoomRecord): WorkspaceProject;
  projectWorkspace(room: RoomRecord): WorkspaceRecord;
  job(id: string): Job | undefined;
  active(job: Job): boolean;
  current(job: Job): RoomRecord;
  runCommand<T>(roomId: string, command: () => T | Promise<T>): Promise<T>;
  available(room: RoomRecord): void;
  releaseMaintenance(roomId: string): void;
  change(room: RoomRecord, status: RoomStatus, patch: Partial<TaskState>, event?: RoomEventInput, persist?: () => void): RoomRecord;
  appendWithState(room: RoomRecord, status: RoomStatus, event: RoomEventInput,
    patch: (event: RoomEvent) => Partial<TaskState>): { event: RoomEvent; room: RoomRecord };
  append(room: RoomRecord, input: RoomEventInput, conclusion?: boolean): RoomEvent;
  emit(roomId: string, type: WsEnvelope["type"], payload: unknown): void;
}

export const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
export const system = (kind: RoomEventInput["kind"], contentText?: string, payload?: unknown): RoomEventInput =>
  ({ kind, actorType: "system", actorId: "daemon", contentText, payload });
export function conflict(message: string): never {
  throw new HttpError(409, message);
}
