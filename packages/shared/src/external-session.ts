export const externalSessionSources = ["codex", "dsh"] as const;

export type ExternalSessionSource = (typeof externalSessionSources)[number];
export type ExternalSessionRole = "user" | "assistant";

export interface ExternalSessionReference {
  source: ExternalSessionSource;
  sessionId: string;
  reference: string;
}

export interface ExternalSessionExcerpt {
  id: number;
  role: ExternalSessionRole;
  text: string;
  position: number;
  observedAt: number;
  truncated: boolean;
}

export interface ExternalSessionBinding {
  source: ExternalSessionSource;
  sessionId: string;
  reference: string;
  publicCount: number;
  lastSuccessAt?: number;
  lastAttemptAt?: number;
  lastError?: string;
  lastErrorAt?: number;
  lastIncrement: number;
  historyChanged: boolean;
  partial: boolean;
  partialReason?: string;
}

export interface ExternalSessionView {
  session?: ExternalSessionBinding;
  excerpts: ExternalSessionExcerpt[];
  refreshing: boolean;
}

const threadId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const codexThread = /^codex:\/\/threads\/([^/?#]+)$/iu;

export function parseExternalSessionReference(value: unknown): ExternalSessionReference {
  if (typeof value !== "string") throw new Error("请输入 Codex 线程链接或 UUID");
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 128 || /[\p{Cc}]/u.test(trimmed)) {
    throw new Error("请输入有效的 Codex 线程链接或 UUID");
  }
  const direct = threadId.test(trimmed) ? trimmed : codexThread.exec(trimmed)?.[1];
  if (!direct || !threadId.test(direct)) throw new Error("仅支持 codex://threads/<UUID> 或 UUID");
  const sessionId = direct.toLowerCase();
  return { source: "codex", sessionId, reference: `codex://threads/${sessionId}` };
}
