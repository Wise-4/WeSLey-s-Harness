import type { MemoryEntryProvenance } from "./index.js";

export interface MemoryProfileEvidence {
  key: string;
  section: string;
  content: string;
  provenance: MemoryEntryProvenance;
  updateEventId: number;
  sourceWorkspaceId: string;
  sourceRoomId: string;
}
