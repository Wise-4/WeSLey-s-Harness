export interface MemoryEntryProvenance {
  kind: "explicit" | "observed" | "inferred";
  sourceEventId: number;
  quote?: string;
}

export interface MemoryProfileEvidence {
  key: string;
  section: string;
  content: string;
  provenance: MemoryEntryProvenance;
  updateEventId: number;
  sourceWorkspaceId: string;
  sourceRoomId: string;
}
