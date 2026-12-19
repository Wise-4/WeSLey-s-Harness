import { useEffect, useId, useState } from "react";
import type { MemoryProfile, MemoryUpdatedPayload } from "@myharness/shared";
import { api, ApiError, errorText, memoryProfilePath } from "../shared/api.js";
import type { RoomEvent } from "../shared/types.js";
import "../styles/memory.css";

function previewEntry(markdown: string, key: string): string | undefined {
  const prefix = `- **[${key}]**`;
  let fence = "";
  for (const line of markdown.split(/\r?\n/u)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (fence) {
      if (marker?.[1]?.startsWith(fence) && !marker[2]?.trim()) fence = "";
    } else if (marker) {
      fence = marker[1]!;
    } else if (line.startsWith(prefix) && /[ \t]/u.test(line.charAt(prefix.length))) {
      return line.slice(prefix.length).trim();
    }
  }
}

export function MemoryWriteNotice({ event, actor, payload, undone, focused }: {
  event: RoomEvent;
  actor?: string;
  payload: MemoryUpdatedPayload;
  undone: boolean;
  focused: boolean;
}) {
  const detailId = useId();
  const { target, section, key, action, reason } = payload;
  const path = memoryProfilePath(target, payload.workspaceId ?? event.workspaceId);
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<{ content?: string; error?: string }>();
  const [undoPending, setUndoPending] = useState(false);
  const [undoError, setUndoError] = useState("");
  const [undoConfirmed, setUndoConfirmed] = useState(false);
  const isUndone = undone || undoConfirmed;

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setPreview(undefined);
    void api<MemoryProfile>(path, { signal: controller.signal }).then(({ markdown }) => {
      if (!controller.signal.aborted) setPreview({ content: previewEntry(markdown, key) });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setPreview({ error: errorText(error) });
    });
    return () => controller.abort();
  }, [open, path, key, isUndone]);

  async function undo() {
    if (isUndone || undoPending) return;
    setUndoPending(true);
    setUndoError("");
    try {
      await api("/memory/undo", { body: { roomId: event.roomId, eventId: event.id } });
      setUndoConfirmed(true);
    } catch (error) {
      setUndoError(error instanceof ApiError && error.status === 409
        ? "条目已有其他更改，无法撤销这次操作。"
        : errorText(error));
    } finally {
      setUndoPending(false);
    }
  }

  return <article id={`event-${event.id}`} tabIndex={-1} data-memory-target={focused || undefined} className="mh-memory-write-notice">
    <div className="mh-memory-write-row">
      <span>{actor ? `@${actor}` : "角色"} {action === "remove" ? "删除了" : "更新了"}{target === "preference" ? "个人偏好" : "项目事实"} <code>{target}.md</code></span>
      <span aria-hidden="true">·</span>
      <button type="button" aria-expanded={open} aria-controls={open ? detailId : undefined} onClick={() => setOpen(!open)}>
        {open ? "收起" : "查看"}
      </button>
      {isUndone ? <span role="status">已撤销</span> : <button type="button" onClick={() => { void undo(); }} disabled={undoPending}>
        {undoPending ? "撤销中…" : "撤销"}
      </button>}
    </div>
    {open && <div className="mh-memory-write-details" id={detailId}>
      <strong>{section} · <code>{key}</code></strong>
      {reason && <p>写入依据 {reason}</p>}
      {!preview ? <p role="status">正在读取当前条目…</p> : preview.error ? <p role="alert">{preview.error}</p>
        : preview.content ? <p>当前条目 {preview.content}</p> : <p>档案中暂无此条目。</p>}
    </div>}
    {undoError && !isUndone && <p role="alert">{undoError}</p>}
  </article>;
}
