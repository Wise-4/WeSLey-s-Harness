import { messageMediaLimits, type ImageMimeType, type RoomFileReference } from "@myharness/shared";

export interface DraftImage { id: string; name: string; mimeType: ImageMimeType; file: File; url: string }
export interface DraftQuote { id: number; label: string }

interface DraftState {
  content: { text: string; reviewTaskHead?: string; recipient?: "team"; recipientRoleId?: string; quote?: DraftQuote };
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
      return { text: saved.text, reviewTaskHead: typeof saved.reviewTaskHead === "string" ? saved.reviewTaskHead : undefined,
        ...(Number.isSafeInteger(saved.quote?.id) && saved.quote.id > 0 && typeof saved.quote.label === "string" && { quote: saved.quote }),
        ...(saved.recipient === "team" ? { recipient: "team" } :
          typeof saved.recipientRoleId === "string" && { recipientRoleId: saved.recipientRoleId }) };
    }
  } catch { /* Editing is still available in this tab. */ }
  return emptyDraft.content;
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
