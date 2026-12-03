import { Link2 } from "lucide-react";
import type { MemoryHit, RoomEvent } from "./types.js";

export function memorySources(event: RoomEvent): MemoryHit[] {
  if (event.kind !== "agent_message") return [];
  const sources = (event.payload as { memorySources?: MemoryHit[] } | undefined)?.memorySources;
  return Array.isArray(sources) ? sources : [];
}

export function MemorySourceBadges({ hits, onOpen }: { hits: MemoryHit[]; onOpen(hit: MemoryHit): void }) {
  const sources = [...new Map(hits.filter(({ sourceEventId }) => sourceEventId !== undefined).map((hit) => [hit.sourceEventId, hit])).values()];
  if (!sources.length) return null;
  return <ul className="mh-memory-badges" aria-label="记忆来源">
    {sources.map((hit) => <li key={hit.sourceEventId}>
      <button type="button" className="mh-memory-badge" aria-label={`查看原话 ${hit.title}`} title={`查看原话 · ${hit.title}`} onClick={() => onOpen(hit)}>
        <Link2 size={13} aria-hidden="true" /> <span>{hit.title}</span>
      </button>
    </li>)}
  </ul>;
}
