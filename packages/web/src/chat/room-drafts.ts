import { messageMediaLimits, type ImageMimeType, type RoomFileReference } from "@myharness/shared";

export interface DraftImage { id: string; name: string; mimeType: ImageMimeType; file: File; url: string }
export interface DraftQuotePrefill { roleId: string; text: string }
export interface DraftQuote { id: number; label: string; prefill?: DraftQuotePrefill }

export interface DraftContent {
  text: string; recipient?: "team"; recipientRoleId?: string; quote?: DraftQuote;
}

export interface DraftSnapshot { content: DraftContent; hasMedia: boolean }

export interface QuoteReplyResult { content?: DraftContent; error?: string }

export interface VerifyDraftInput {
  eventId: number; label: string; authorName?: string; self?: boolean; astraId: string; selection?: string;
}

interface DraftState {
  content: DraftContent;
  images: DraftImage[];
  references: RoomFileReference[];
  phase?: "encoding" | "sending";
  error?: string;
}

const emptyDraft: DraftState = { content: { text: "" }, images: [], references: [] };
const entries = new Map<string, RoomDraft>();
const draftKey = (id: string) => `myharness.room-draft.${id}`;
const maxImageBytes = messageMediaLimits.imageBytes * messageMediaLimits.images * 4;
let imageBytes = 0;

export function availableDraftImageBytes() {
  return maxImageBytes - imageBytes;
}

export interface RoomDraft {
  read(): DraftState;
  subscribe(listener: () => void): () => void;
  update(changes: Partial<DraftState>): boolean;
  discard(): void;
}

function removeImages(images: DraftImage[], remaining: DraftImage[]) {
  for (const image of images) {
    if (!remaining.includes(image)) {
      imageBytes -= image.file.size;
      URL.revokeObjectURL(image.url);
    }
  }
}

function readContent(id: string): DraftState["content"] {
  try {
    const saved = JSON.parse(localStorage.getItem(draftKey(id)) ?? "null");
    if (typeof saved?.text === "string") {
      return { text: saved.text,
        ...(Number.isSafeInteger(saved.quote?.id) && saved.quote.id > 0 && typeof saved.quote.label === "string" &&
          { quote: { id: saved.quote.id, label: saved.quote.label } }),
        ...(saved.recipient === "team" ? { recipient: "team" } :
          typeof saved.recipientRoleId === "string" && { recipientRoleId: saved.recipientRoleId }) };
    }
  } catch { /* Editing is still available in this tab. */ }
  return emptyDraft.content;
}

export function quoteExcerpt(text: string): string {
  return text.split(/\r?\n/u).map(line => line ? `> ${line}` : ">").join("\n");
}

export function verificationDraftText({ eventId, authorName, self, selection }: Omit<VerifyDraftInput, "label" | "astraId">): string {
  const name = authorName?.replace(/@/gu, "").trim();
  const target = self ? "你刚才的这条答复" : name ? `「${name}」的这条意见` : "这条意见";
  const excerpt = selection?.trim() ? selection : undefined;
  const request = excerpt
    ? `请只读核实${target}（原话 #${eventId}）中的选中片段，不要修改文件或启动任务。\n\n${quoteExcerpt(excerpt)}`
    : `请只读核实${target}（原话 #${eventId}），不要修改文件或启动任务。`;
  return `${request}\n\n请说明依据、结论和还没验证的地方。`;
}

export function verificationDraftQuote(input: VerifyDraftInput): DraftQuote {
  const { eventId, label, astraId, ...textInput } = input;
  return { id: eventId, label, prefill: { roleId: astraId, text: verificationDraftText({ eventId, ...textInput }) } };
}

// 普通意见只带入一份可编辑草稿：不覆盖已有输入或引用，不自动发送。
export function applyQuoteReply(
  current: DraftSnapshot, next: DraftQuote, options: { explainWith?: string; explicitRecipient?: boolean } = {},
): QuoteReplyResult {
  const quote = { id: next.id, label: next.label };
  const content = current.content;
  if (next.prefill) {
    if (!content.text.trim() && !content.quote && !current.hasMedia) {
      return { content: { text: next.prefill.text, quote, recipientRoleId: next.prefill.roleId } };
    }
    if (!content.quote) {
      return { content: { ...content, quote }, error: "已挂上引用，保留原草稿。请手动改为只读核实请求。" };
    }
    return { error: "草稿已有引用，未覆盖。请先发送或移除原引用，再带入核实草稿。" };
  }
  if (options.explainWith && options.explicitRecipient) {
    return { error: "草稿已指定收件人。请先处理草稿，再请 Neon 解释。" };
  }
  return {
    content: {
      ...content, quote,
      ...(options.explainWith && {
        recipient: undefined, recipientRoleId: options.explainWith,
        text: content.text || "请用通俗的话解释这条答复，说明依据和还没验证的地方。",
      }),
    },
  };
}

export function roomDraft(id: string): RoomDraft {
  const existing = entries.get(id);
  if (existing) return existing;

  let value = { ...emptyDraft, content: readContent(id) };
  let saved = true;
  let discarded = false;
  const listeners = new Set<() => void>();

  function release() {
    if (!listeners.size && !value.phase && !value.images.length && !value.references.length &&
      !value.error && saved && entries.get(id) === entry) entries.delete(id);
  }

  const entry: RoomDraft = {
    read: () => value,
    subscribe(listener) {
      listeners.add(listener);
      if (!discarded) entries.set(id, entry);
      return () => {
        listeners.delete(listener);
        release();
      };
    },
    update(changes) {
      if (discarded) return false;
      const next = { ...value, ...changes };
      if (next.content !== value.content) {
        try {
          if (next.content.text || next.content.quote || next.content.recipient || next.content.recipientRoleId) {
            localStorage.setItem(draftKey(id), JSON.stringify(next.content));
          } else localStorage.removeItem(draftKey(id));
          saved = true;
        } catch { saved = false; }
      }
      if (next.images !== value.images) {
        removeImages(value.images, next.images);
        for (const image of next.images) {
          if (!value.images.includes(image)) imageBytes += image.file.size;
        }
      }
      value = next;
      entries.set(id, entry);
      for (const listener of listeners) listener();
      release();
      return true;
    },
    discard() {
      discarded = true;
      removeImages(value.images, []);
      value = emptyDraft;
      entries.delete(id);
      for (const listener of listeners) listener();
    },
  };
  return entry;
}

export function forgetRoomDraft(id: string) {
  entries.get(id)?.discard();
  try { localStorage.removeItem(draftKey(id)); }
  catch { /* The tab's draft has been discarded. */ }
}
