import type { RoomRecord, TaskMemory } from "@myharness/shared";
import type { MemoryHit, Store } from "../storage/store.js";
import type { TurnTools } from "./mcp-actions.js";
import { HttpError } from "../errors.js";
import type { Recall } from "./recall.js";
import { publicWorkSource } from "./work-context.js";

type ReadTools = Pick<TurnTools, "source" | "listKnowledge" | "searchHistory" | "searchMemory" | "readMemorySection">;

// 原文的读取凭据只在本轮存在。持久回执保留出处，不在其他房间复制片段。
export function turnMemory(store: Store, recall: Recall, current: () => RoomRecord, owner: boolean) {
  const sources = new Map<number, MemoryHit>();
  const expanded = new Set<number>();
  const historyIds = new Set<number>();
  const turn = { through: 0, historyIds, sources, expanded, handoffSources: undefined as (() => TaskMemory[]) | undefined };
  function context() {
    const { workspaceId, id: roomId } = current();
    return { workspaceId, roomId };
  }
  function remember({ id, roomId, workspaceId, workspaceName, sourceEventId, sourceKind, title, snippet, createdAt }: MemoryHit) {
    if (!roomId || sourceEventId === undefined) return;
    if (sourceKind === "message") {
      historyIds.add(sourceEventId);
      snippet = "历史参考 · 在来源中查看原文";
    }
    sources.set(sourceEventId, { id, roomId, sourceEventId, sourceKind, title, createdAt, workspaceId, workspaceName, snippet });
  }
  function checkCutoff(id: number) {
    if (id > turn.through) throw new HttpError(409, "Source is newer than this turn's context. Read it on a subsequent turn");
  }
  const tools: ReadTools = {
    listKnowledge: (scope, limit) => store.memory.listKnowledgeIndex(context(), scope, limit),
    searchHistory: owner ? async (query, limit) => {
      const hits = await recall.history(current().id, query, limit, turn.through);
      current();
      hits.forEach(remember);
      return hits;
    } : undefined,
    searchMemory: async (query, scope, limit, expand) => {
      const hits = await recall.search(context(), query, scope, limit, 0, turn.through, expand);
      current();
      hits.forEach(remember);
      return hits;
    },
    readMemorySection: selector => {
      const result = store.memory.readMemorySection(context(), selector);
      if (result?.kind === "section" && result.item.sourceEventId !== undefined) {
        checkCutoff(result.item.sourceEventId);
        remember(result.item);
        expanded.add(result.item.sourceEventId);
      }
      return result;
    },
    source: id => {
      const room = current();
      checkCutoff(id);
      const hit = sources.get(id);
      if (owner && hit?.sourceKind === "message") {
        const visible = store.memory.historyByIds(room.id, [id], turn.through)[0];
        if (visible?.roomId !== hit.roomId || visible?.workspaceId !== hit.workspaceId) throw new HttpError(404, "History source unavailable");
        const original = store.roomEvents.getEvent(hit.workspaceId!, id)!;
        expanded.add(id);
        return { ...original, payload: undefined };
      }
      const event = store.roomEvents.getEvent(room.workspaceId, id);
      const data = event?.payload as { externalHistory?: boolean; historyIds?: number[] } | undefined;
      if (!event || store.memory.withdrawnMessage(event) ||
          (event.roomId !== room.id && (event.roomId !== hit?.roomId ||
           !store.memory.memoryByIds(context(), "all", [hit.id], turn.through).some(item => item.sourceEventId === id)))) {
        throw new HttpError(404, "Source is not visible on this turn");
      }
      if (data?.externalHistory) {
        if (!owner || !data.historyIds || !store.memory.visibleHistory(room.id,data.historyIds,turn.through)) {
          throw new HttpError(404, "History source unavailable");
        }
        for (const source of data.historyIds) historyIds.add(source);
      }
      expanded.add(id);
      return publicWorkSource(event);
    },
  };
  function checkHandoff(value: unknown) {
    const handoffs = turn.handoffSources?.() ?? [];
    if (!historyIds.size && !handoffs.length) return;
    const live = store.memory.historyByIds(current().id,[...historyIds],turn.through);
    if (live.length !== historyIds.size) throw new Error("History changed during this turn. Recheck the available evidence.");
    const fields: string[] = [];
    JSON.stringify(value, (key,field) => {
      if (typeof field === "string" && !["type","roleId","nodeId","command","action","target","key"].includes(key)) fields.push(field.trim());
      return field;
    });
    const fragments = handoffs.flatMap(item => [
      item.goal, item.summary, item.cause, item.reuse, item.next, ...item.attempts,
      ...item.corrections, ...item.limitations, ...(item.progress ?? []),
    ]);
    for (const snippet of [...live.map(hit => hit.snippet), ...fragments]) {
      const excerpt = snippet?.trim();
      if (excerpt && fields.some(field => field === excerpt || excerpt.length >= 8 && field.includes(excerpt))) {
        throw new Error("Summarize the relevant finding without forwarding the original history");
      }
    }
  }
  return { turn, tools, checkHandoff };
}
