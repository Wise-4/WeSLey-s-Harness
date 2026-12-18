export type MemoryScope = "global" | "workspace" | "room";
export type MemoryScopeFilter = MemoryScope | "all";

export type MemoryProfileTarget = "preference" | "facts";

export type SemanticState = "off" | "standby" | "indexing" | "ready" | "unavailable";

export interface MemoryCandidate {
  id: number;
  previous?: { section: string; content: string; updateEventId?: number };
  target: MemoryProfileTarget;
  key: string;
  content: string;
  reason: string;
  createdAt: number;
  roomId?: string;
  sourceEventId?: number;
}

export interface MemoryProfile {
  evidence?: import("./memory-evidence.js").MemoryProfileEvidence[];
  target: MemoryProfileTarget;
  workspaceId?: string;
  markdown: string;
  revision: string;
  docId?: string;
}

export interface MemoryEntryProvenance {
  kind: "explicit" | "observed" | "inferred";
  sourceEventId: number;
  quote?: string;
}

export interface MemoryEntryInput {
  target: MemoryProfileTarget;
  section: string;
  key: string;
  content?: string;
  action: "upsert" | "remove";
  reason: string;
  provenance?: MemoryEntryProvenance;
}

export interface MemoryUpdatedPayload extends Pick<MemoryEntryInput, "target" | "section" | "key" | "action" | "reason" | "provenance"> {
  workspaceId?: string;
  entryId: string;
}

export interface MemoryUndonePayload {
  eventId: number;
  target: MemoryProfileTarget;
  workspaceId?: string;
  entryId: string;
}

export interface MemoryContext {
  workspaceId?: string;
  roomId?: string;
}

export interface KnowledgeDocIndex {
  docId: string;
  scope: MemoryScope;
  title: string;
  sectionCount: number;
  summary: string;
  tags: string[];
  updatedAt: number;
  archivedAt?: number;
}

export interface KnowledgeDoc extends KnowledgeDocIndex {
  sourcePath?: string;
}

export interface ScopedMemoryHit {
  id: number;
  scope: MemoryScope;
  workspaceId?: string;
  workspaceName?: string;
  docId?: string;
  sectionId?: number;
  sectionPath?: string;
  roomId?: string;
  sourceEventId?: number;
  sourceKind: "plan" | "experiment" | "audit" | "conclusion" | "imported" | "message";
  title: string;
  snippet: string;
  createdAt: number;
}

export interface MemorySectionSelector {
  itemId?: number;
  docId?: string;
  sectionPath?: string;
}

export type MemorySectionResult =
  | { kind: "section"; item: ScopedMemoryHit; text: string; truncated: boolean }
  | { kind: "index"; doc: KnowledgeDocIndex; sections: Array<{
      sectionId: number; sectionPath: string; title: string; summary: string;
    }>; truncated: boolean };

export interface KnowledgeImportResult {
  imported: number;
  updated: number;
  unchanged: number;
  deleted: number;
}
