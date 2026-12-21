import type { RoomEvent, RoomEventKind, RoomRecord, RoomRoleOverride, ScopedMemoryHit, WorkspaceRecord } from "@myharness/shared";

export type { RoomEvent, RoomRecord, WorkspaceRecord };

export type RoomEventInput = Pick<RoomEvent, "actorType" | "actorId" | "contentText" | "payload"> & {
  kind: RoomEventKind;
  mandateEpoch?: number;
};

export interface RoomRoleSessionRecord {
  roomId: string;
  roleId: string;
  acpSessionId?: string;
  cwd?: string;
  profileVersion: number;
  override?: Pick<RoomRoleOverride, "model" | "effort" | "speedTier">;
  lastSeenEventId?: number;
  routingContext?: string;
  memoryDigest?: string;
  handoffSourceEventIds?: number[];
  sessionStatus: string;
  updatedAt: number;
}

export interface MemoryItemInput {
  workspaceId: string;
  roomId?: string;
  sourceEventId?: number;
  sourceKind: Exclude<ScopedMemoryHit["sourceKind"], "message">;
  title: string;
  rawText: string;
  fileRefs?: string[];
}

export type MemoryHit = Omit<ScopedMemoryHit, "scope" | "docId" | "sectionId" | "sectionPath">;

export interface StoreHooks {
  onKnowledgeChange?: (changedItemId?: number) => void;
  onCandidatesChanged?: () => void;
}
