import type { SQLInputValue } from "node:sqlite";
import type { KnowledgeDoc, KnowledgeDocIndex, MemoryContext, MemoryScope, MemoryScopeFilter, MemorySectionResult, ScopedMemoryHit } from "@myharness/shared";

export const globalMemoryWorkspace = "__global__";
export const memoryProfileDocPrefix = "memory-profile:";
const sectionResponseBytes = 32 * 1024;

export interface KnowledgeDocInput extends MemoryContext {
  scope: MemoryScope;
  title: string;
  summary: string;
  tags: string[];
  sourcePath?: string;
  importRoot?: string;
  contentHash: string;
  sections: Array<{ sectionPath: string; title: string; text: string; summary: string }>;
}

export interface KnowledgeDocSource extends MemoryContext {
  docId: string;
  scope: MemoryScope;
  title: string;
  tags: string[];
  sourcePath?: string;
  importRoot?: string;
  contentHash: string;
}

export type KnowledgeDocRow = Omit<KnowledgeDocIndex, "tags"> & {
  tagsJson: string;
  workspaceId: string;
  roomId: string | null;
  sourcePath: string | null;
  importRoot: string | null;
  contentHash: string;
};

export type ScopedMemoryRow = Omit<ScopedMemoryHit, "roomId" | "sourceEventId" | "docId" | "sectionId" | "sectionPath"> & {
  roomId: string | null;
  sourceEventId: number | null;
  docId: string | null;
  sectionPath: string | null;
};

export function memoryOwner({ scope, workspaceId, roomId }: KnowledgeDocInput): [string, string | null] {
  if (scope === "global") return [globalMemoryWorkspace, null];
  if (!workspaceId || workspaceId === globalMemoryWorkspace || (scope === "room" && !roomId)) {
    throw new Error("Knowledge document requires a workspace and, for room scope, a room");
  }
  return [workspaceId, scope === "room" ? roomId! : null];
}

export function visibleMemory(context: MemoryContext, scope: MemoryScopeFilter, alias: "doc" | "item"): {
  sql: string; values: SQLInputValue[];
} {
  const workspace = context.workspaceId === globalMemoryWorkspace ? null : context.workspaceId ?? null;
  const global = `(${alias}.scope = 'global' AND ${alias}.workspace_id = ?)`;
  const local = `(${alias}.scope = 'workspace' AND ${alias}.workspace_id = ?)`;
  const room = `(${alias}.scope = 'room' AND ${alias}.workspace_id = ? AND ${alias}.room_id = ?)`;
  switch (scope) {
    case "global": return { sql: global, values: [globalMemoryWorkspace] };
    case "workspace": return { sql: local, values: [workspace] };
    case "room": return { sql: room, values: [workspace, context.roomId ?? null] };
    case "all": return { sql: `(${room} OR ${local} OR ${global})`, values: [workspace, context.roomId ?? null, workspace, globalMemoryWorkspace] };
  }
}

export function decodeKnowledgeIndex({ docId, scope, title, sectionCount, summary, tagsJson, updatedAt }: KnowledgeDocRow): KnowledgeDocIndex {
  return { docId, scope, title, sectionCount, summary, tags: JSON.parse(tagsJson) as string[], updatedAt };
}

export function decodeKnowledgeDoc(row: KnowledgeDocRow): KnowledgeDoc {
  return { ...decodeKnowledgeIndex(row), ...(row.sourcePath !== null && { sourcePath: row.sourcePath }) };
}

export function decodeKnowledgeSource(row: KnowledgeDocRow): KnowledgeDocSource {
  return { docId: row.docId, scope: row.scope, title: row.title, contentHash: row.contentHash,
    tags: JSON.parse(row.tagsJson) as string[], ...(row.scope !== "global" && { workspaceId: row.workspaceId }),
    ...(row.roomId !== null && { roomId: row.roomId }), ...(row.sourcePath !== null && { sourcePath: row.sourcePath }),
    ...(row.importRoot !== null && { importRoot: row.importRoot }) };
}

export function decodeScopedMemory(row: ScopedMemoryRow): ScopedMemoryHit {
  const { id, scope, sourceKind, title, snippet, createdAt, roomId, sourceEventId, docId, sectionPath } = row;
  return { id, scope, sourceKind, title, snippet, createdAt, ...(roomId !== null && { roomId }),
    ...(sourceEventId !== null && { sourceEventId }), ...(docId !== null && { docId, sectionId: id }),
    ...(sectionPath !== null && { sectionPath }) };
}

type Section = Extract<MemorySectionResult, { kind: "section" }>;
type SectionIndex = Extract<MemorySectionResult, { kind: "index" }>;
export type SectionIndexItem = SectionIndex["sections"][number];

const serializedBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const cutText = (text: string, size: number) => text.length <= size ? text : text.slice(0, size).replace(/[\uD800-\uDBFF]$/u, "");

export function sectionResult(item: ScopedMemoryHit, text: string): Section {
  const title = cutText(item.title, 512);
  const sectionPath = item.sectionPath === undefined ? undefined : cutText(item.sectionPath, 1024);
  const result: Section = {
    kind: "section", item: { ...item, title, ...(sectionPath !== undefined && { sectionPath }) }, text: "",
    truncated: title !== item.title || sectionPath !== item.sectionPath,
  };
  const available = sectionResponseBytes - serializedBytes(result);
  if (text.length <= available && serializedBytes(text) - 2 <= available) return { ...result, text };
  let lower = 0;
  let upper = Math.min(text.length, available);
  while (lower < upper) {
    const middle = Math.ceil((lower + upper) / 2);
    if (serializedBytes(cutText(text, middle)) - 2 <= available) lower = middle;
    else upper = middle - 1;
  }
  return { ...result, text: cutText(text, lower), truncated: true };
}

export function indexResult(doc: KnowledgeDocIndex, rows: Iterable<SectionIndexItem>): SectionIndex {
  const title = cutText(doc.title, 512);
  const summary = cutText(doc.summary, 512);
  const tags = doc.tags.slice(0, 20).map((tag) => cutText(tag, 80));
  const result: SectionIndex = {
    kind: "index", doc: { ...doc, title, summary, tags }, sections: [],
    truncated: title !== doc.title || summary !== doc.summary || tags.length < doc.tags.length || tags.some((tag, index) => tag !== doc.tags[index]),
  };
  let consumed = serializedBytes(result);
  for (const row of rows) {
    const item: SectionIndexItem = { sectionId: row.sectionId, sectionPath: cutText(row.sectionPath, 1024),
      title: cutText(row.title, 512), summary: cutText(row.summary, 512) };
    consumed += serializedBytes(item) + Number(result.sections.length > 0);
    if (consumed > sectionResponseBytes) {
      result.truncated = true;
      break;
    }
    if (item.sectionPath !== row.sectionPath || item.title !== row.title || item.summary !== row.summary) result.truncated = true;
    result.sections.push(item);
  }
  return result;
}
