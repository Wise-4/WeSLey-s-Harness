import type { KnowledgeDoc, MemoryScopeFilter, ScopedMemoryHit } from "@myharness/shared";

export const dateFormat = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });

export const scopeLabels: Record<MemoryScopeFilter, string> = {
  room: "当前房间", workspace: "工作区知识库", global: "全局记忆", all: "全部检索",
};

export const scopes = ["room", "workspace", "global", "all"] as const;

export const pageSize = 20;

export type MemoryPage = { docs: KnowledgeDoc[] } | { hits: ScopedMemoryHit[] };

export type MemoryListing = { key: string; page?: MemoryPage; error?: string };

export type Removal = { kind: "doc" | "item"; id: string | number; title: string };
