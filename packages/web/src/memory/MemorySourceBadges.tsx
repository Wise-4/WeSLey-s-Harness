import { Link2 } from "lucide-react";
import type { MemoryHit, RoomEvent } from "../shared/types.js";

export function memorySources(event: RoomEvent): MemoryHit[] {
  if (event.kind !== "agent_message") return [];
  const sources = (event.payload as { memorySources?: MemoryHit[] } | undefined)?.memorySources;
  return Array.isArray(sources) ? sources : [];
}

export function MemorySourceBadges({ hits, onOpen }: { hits: MemoryHit[]; onOpen(hit: MemoryHit): void }) {
  const sources = new Map(hits.filter(hit => hit.sourceEventId !== undefined)
    .map(hit => [JSON.stringify([hit.workspaceId, hit.roomId, hit.sourceEventId]), hit]));
  if (!sources.size) return null;
  return <ul className="mh-memory-badges" aria-label="记忆来源">
    {[...sources].map(([key, hit]) => <li key={key}>
      <button type="button" className="mh-memory-badge" aria-label={`查看原话 ${hit.title}`}
        title={`查看原话 · ${hit.workspaceName ? hit.workspaceName + " / " : ""}${hit.title} #${hit.sourceEventId}`} onClick={() => onOpen(hit)}>
        <Link2 size={13} aria-hidden="true" /> <span>{hit.workspaceName && hit.workspaceName + " / "}{hit.title}</span>
      </button>
    </li>)}
  </ul>;
}
