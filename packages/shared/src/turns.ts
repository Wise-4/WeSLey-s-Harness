export interface DeniedTool {
  label: string;
}

export interface EmptyFailure {
  reason: "tool_denied" | "tools_failed";
  deniedTools: DeniedTool[];
}

export interface StopTurnResult {
  turnId: string;
  stopReason: "cancelled";
}

export interface AcpConfigOptionView {
  id: string;
  key?: "model" | "effort" | "speed" | "mode";
  name: string;
  category?: string;
  currentValue: string | boolean;
  options: Array<{ value: string | boolean; name: string }>;
}

export type ToolCategory = "read" | "edit" | "command" | "other";
export type TurnBlock = { type: "thought"; text: string } | { type: "text"; text: string } | { type: "tool"; toolId: string };

const editTool = /(?:^|[^a-z0-9])(?:multi[_ -]?edit|apply[_ -]?(?:edits|patch)|edit(?:ing)?|writ(?:e|ing)|replace|patch)(?:[^a-z0-9]|$)/iu;
const commandTool = /(?:^|[^a-z0-9])(?:bash|execute|run[_ -]?(?:shell[_ -]?)?command)(?:[^a-z0-9]|$)/iu;
const readTool = /(?:^|[^a-z0-9])(?:read(?:ing)?|view|search(?:ing)?|grep|glob)(?:[^a-z0-9]|$)/iu;

export function toolCategory(tool: { kind?: string | null; title?: string | null; name?: string | null; fileChanges?: readonly unknown[] }): ToolCategory {
  const name = tool.name?.split("__").at(-1) ?? "";
  if (tool.fileChanges?.length || /^(?:edit|delete|move)$/iu.test(tool.kind ?? "") || editTool.test(name)) return "edit";
  if (tool.kind === "execute" || commandTool.test(name)) return "command";
  if (/^(?:read|search|fetch)$/iu.test(tool.kind ?? "") || readTool.test(name)) return "read";
  const title = tool.title?.trimStart() ?? "";
  const prefix = title.match(/^[a-z][a-z_-]*(?: (?:edits|patch|command|shell command)\b)?/iu)?.[0] ?? "";
  return editTool.test(prefix) ? "edit" : commandTool.test(prefix) ? "command" : readTool.test(prefix) ? "read" : "other";
}

export interface AgentToolActivity {
  id: string;
  title?: string;
  kind?: string;
  status?: "pending" | "in_progress" | "completed" | "failed";
  locations?: string[];
  updatedAt: number;
  category?: ToolCategory;
}

export interface TurnActivity {
  thought?: string;
  tool: string[];
  toolActivity?: AgentToolActivity[];
  toolCount?: number;
  toolCounts?: Record<ToolCategory, number>;
  blocks?: TurnBlock[];
}

/** Monotonic offsets in milliseconds from entering one role attempt, not from the whole task. */
export interface TurnTiming {
  acquiredMs: number;
  initializedMs: number;
  configuredMs: number;
  submittedMs: number;
  firstActivityMs?: number;
  firstTextMs?: number;
  firstToolMs?: number;
  queueMs?: number;
  hot: boolean;
  resumed: boolean;
}

export interface LiveTurn extends TurnActivity {
  handoff?: import("./task-memory.js").HandoffReceipt & { preparedEventId: number };
  roleId: string;
  profileVersion?: number;
  phase?: "connecting" | "opening" | "restoring" | "waiting";
  hostNotice?: string;
  queuePosition?: number;
  turnId: string;
  nodeId?: string;
  requestEventId?: number;
  startedAt: number;
  lastSeq: number;
  text: string;
  thought: string;
  configOptions: AcpConfigOptionView[];
}

export type TurnProgress = LiveTurn | { turnId: string; phase: "ended" };

export interface AgentChunk {
  roleId: string;
  profileVersion?: number;
  turnId: string;
  nodeId?: string;
  requestEventId?: number;
  channel: "text" | "thought" | "tool";
  delta: string;
  startedAt?: number;
  configOptions?: AcpConfigOptionView[];
  toolUpdate?: AgentToolActivity;
  previousToolCategory?: ToolCategory;
}

const toolHistoryLimit = 500;
const blockHistoryLimit = 1024;

export function appendTurnChunk(turn: LiveTurn, chunk: AgentChunk, seq: number): LiveTurn {
  if (turn.phase || turn.hostNotice || turn.queuePosition) {
    turn = { ...turn, phase: undefined, ...(chunk.channel!=="text" && {queuePosition:undefined,hostNotice:undefined}) };
  }
  const blocks = turn.blocks ?? [];
  if (chunk.channel === "tool") {
    const line = chunk.delta.trim().slice(0, 1000);
    const tool = line && line !== turn.tool.at(-1) ? [...turn.tool.slice(1 - toolHistoryLimit), line] : turn.tool;
    if (!chunk.toolUpdate) return { ...turn, tool, lastSeq: seq };
    const update = chunk.toolUpdate;
    const prior = turn.toolActivity ?? [];
    const index = prior.findIndex(({ id }) => id === update.id);
    const known = prior[index];
    const merged = { ...known, ...update };
    const category = update.category ?? toolCategory(merged);
    const previous = chunk.previousToolCategory ?? (known && (known.category ?? toolCategory(known)));
    const toolCounts = { ...(turn.toolCounts ?? { read: 0, edit: 0, command: 0, other: 0 }) };
    if (!turn.toolCounts) for (const entry of prior) toolCounts[entry.category ?? toolCategory(entry)]++;
    if (previous) toolCounts[previous]--;
    toolCounts[category]++;
    const toolCount = (turn.toolCount ?? prior.length) + (previous ? 0 : 1);
    if (previous && !known) return { ...turn, tool, toolCount, toolCounts, lastSeq: seq };
    const toolActivity = prior.slice();
    if (known) toolActivity[index] = { ...merged, category };
    else toolActivity.push({ ...merged, category });
    const removed = toolActivity.length > toolHistoryLimit ? toolActivity.shift() : undefined;
    const kept = removed ? blocks.filter((block) => block.type !== "tool" || block.toolId !== removed.id) : blocks;
    return { ...turn, tool, toolActivity, toolCount, toolCounts, lastSeq: seq,
      blocks: previous ? kept : [...kept.slice(1 - blockHistoryLimit), { type: "tool", toolId: update.id }] };
  }
  const channel = chunk.channel;
  if (!chunk.delta) return { ...turn, lastSeq: seq };
  const limit = channel === "text" ? 128_000 : 24_000;
  const last = blocks.at(-1);
  const continued = last?.type === channel;
  const delta = chunk.delta.slice(-limit);
  const prefix = channel === "text" && turn.text && !continued ? "\n\n" : "";
  const next = [...blocks.slice(continued ? 0 : 1 - blockHistoryLimit, continued ? -1 : undefined),
    { type: channel, text: ((continued ? last.text : "") + delta).slice(-limit) }];
  let remaining = limit;
  for (let i = next.length - 1; i >= 0; i--) {
    const block = next[i]!;
    if (block.type !== channel) continue;
    if (!remaining) next.splice(i, 1);
    else if (block.text.length > remaining) {
      next[i] = { type: channel, text: block.text.slice(-remaining) };
      remaining = 0;
    } else remaining -= block.text.length;
  }
  return { ...turn, [channel]: (turn[channel] + prefix + delta).slice(-limit), blocks: next, lastSeq: seq };
}
