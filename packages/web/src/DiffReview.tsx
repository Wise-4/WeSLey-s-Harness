import { Fragment, useEffect, useMemo, useState, type FormEvent } from "react";
import { MessageSquarePlus, Pencil, Trash2 } from "lucide-react";
import type { RoleProfile } from "@myharness/shared";
import { diffAnchor, diffAnchorKey, diffSideLabel, formatDiffReview, type DiffAnchor, type DiffComment } from "./diff-review.js";
import type { PatchFile } from "./patch.js";
import "./diff-review.css";

const sides = ["before", "after"] as const;

function savedComments(key: string): DiffComment[] {
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) ?? "[]") as unknown;
    return Array.isArray(saved) ? saved as DiffComment[] : [];
  }
  catch { return []; }
}

export function useDiffComments(roomId: string) {
  const key = `myharness.diff-comments.${roomId}`;
  const [comments, setComments] = useState(() => savedComments(key));
  const [editing, setEditing] = useState<DiffComment>();

  useEffect(() => {
    try {
      if (comments.length) sessionStorage.setItem(key, JSON.stringify(comments));
      else sessionStorage.removeItem(key);
    } catch { /* Keep the local draft usable when browser storage is unavailable. */ }
  }, [key, comments]);

  function save(comment: DiffComment) {
    const id = diffAnchorKey(comment.anchor);
    setComments((previous) => previous.some(({ anchor }) => diffAnchorKey(anchor) === id)
      ? previous.map((item) => diffAnchorKey(item.anchor) === id ? comment : item)
      : [...previous, comment]);
    setEditing(undefined);
  }

  function remove(id: string) {
    setComments((previous) => previous.filter(({ anchor }) => diffAnchorKey(anchor) !== id));
    if (editing && diffAnchorKey(editing.anchor) === id) setEditing(undefined);
  }

  function clear() {
    try { sessionStorage.removeItem(key); } catch { /* Keep the local draft usable when browser storage is unavailable. */ }
    setComments([]);
    setEditing(undefined);
  }

  return { comments, editing, setEditing, save, remove, clear };
}

type ReviewDraft = ReturnType<typeof useDiffComments>;

function CommentRow({ review, id, comment, moved }: { review: ReviewDraft; id: string; comment?: DiffComment; moved?: boolean }) {
  const editing = review.editing && diffAnchorKey(review.editing.anchor) === id ? review.editing : undefined;
  const anchor = editing?.anchor ?? comment?.anchor;
  if (!anchor) return null;
  const position = `${anchor.path} · ${diffSideLabel(anchor.side)}第 ${anchor.line} 行`;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (editing?.body.trim()) review.save(editing);
  }

  return <div className="mh-diff-comment">
    <div className="mh-diff-comment-head">
      <code title={position}>{position}</code>
      {!editing && comment && <>
        <button type="button" className="icon-button" aria-label={`编辑批注 ${position}`} onClick={() => review.setEditing(comment)}><Pencil size={13} /></button>
        <button type="button" className="icon-button" aria-label={`删除批注 ${position}`} onClick={() => review.remove(id)}><Trash2 size={13} /></button>
      </>}
    </div>
    {moved && <pre>{anchor.code}</pre>}
    {editing ? <form onSubmit={submit}>
      <textarea className="field" aria-label={`行内批注 ${position}`} rows={2} autoFocus required
        value={editing.body} onChange={(event) => review.setEditing({ ...editing, body: event.currentTarget.value })} />
      <div className="mh-diff-comment-actions">
        <button type="button" className="button secondary" onClick={() => review.setEditing(undefined)}>取消</button>
        <button type="submit" className="button primary" disabled={!editing.body.trim()}>保存批注</button>
      </div>
    </form> : comment && <p>{comment.body}</p>}
  </div>;
}

export function PatchLines({ file, review }: { file: PatchFile; review: ReviewDraft }) {
  const saved = useMemo(() => new Map(review.comments.map((item) => [diffAnchorKey(item.anchor), item])), [review.comments]);
  const active = review.editing && diffAnchorKey(review.editing.anchor);
  const rows = useMemo(() => file.lines.map((line) => ({ line, anchors: sides.map((side) => {
    const anchor = diffAnchor(file, line, side);
    return anchor && { anchor, id: diffAnchorKey(anchor) };
  }) })), [file]);
  return <div className="mh-inspector-patch" aria-label={`Git patch ${file.path}`} tabIndex={0} role="region">
    {rows.map(({ line, anchors }, index) => <Fragment key={index}>
        <div className="mh-inspector-patch-line" data-kind={line.kind}>
          {anchors.map((target, column) => {
            if (!target) return <span key={column} className="mh-inspector-line-number" aria-hidden="true" />;
            const { anchor, id } = target;
            const comment = saved.get(id);
            const label = `${comment ? "编辑" : "添加"}批注 ${anchor.path} ${diffSideLabel(anchor.side)}第 ${anchor.line} 行`;
            return <button key={column} type="button" className="mh-inspector-line-number mh-diff-gutter"
              aria-label={label} title={label} data-commented={!!comment || active === id || undefined}
              onClick={() => review.setEditing(comment ?? { anchor, body: "" })}>{anchor.line}</button>;
          })}
          <span>{line.text || " "}</span>
        </div>
        {anchors.map((target) => target && (saved.has(target.id) || active === target.id) &&
          <CommentRow key={target.id} id={target.id} review={review} comment={saved.get(target.id)} />)}
      </Fragment>)}
  </div>;
}

function hasAnchor(file: PatchFile, { path, side, line, code }: DiffAnchor): boolean {
  const rowPath = side === "before" ? file.previousPath ?? file.path : file.path;
  return path === rowPath && file.lines.some((row) => row[side] === line && row.text.slice(1) === code);
}

export function DiffReviewActions({ files, review, roles, onCompose }: {
  files: PatchFile[];
  review: ReviewDraft;
  roles: RoleProfile[];
  onCompose(text: string): void;
}) {
  const [roleId, setRoleId] = useState("");
  const role = roles.find(({ id }) => id === roleId);
  const moved = useMemo(() => review.comments.filter(({ anchor }) => !files.some((file) => hasAnchor(file, anchor))), [review.comments, files]);
  if (!review.comments.length) return null;
  return <section className="mh-diff-review" aria-label="Diff 批注草稿">
    <div className="mh-diff-review-heading">
      <strong>批注草稿</strong>
      <small aria-live="polite">{review.comments.length} 条</small>
      <button type="button" className="button secondary mh-diff-clear" onClick={review.clear}>清空全部</button>
    </div>
    {moved.length > 0 && <details className="mh-diff-moved">
      <summary>{moved.length} 条原始位置已变化</summary>
      {moved.map((comment) => <CommentRow key={diffAnchorKey(comment.anchor)} id={diffAnchorKey(comment.anchor)} comment={comment} review={review} moved />)}
    </details>}
    <div className="mh-diff-review-controls">
      <select className="field" aria-label="选择批注接收角色" value={role?.id ?? ""} onChange={(event) => setRoleId(event.currentTarget.value)}>
        <option value="">选择角色</option>
        {roles.map(({ id, handle }) => <option key={id} value={id}>@{handle}</option>)}
      </select>
      <button type="button" className="button secondary" disabled={!role} onClick={() => {
        if (role) onCompose(formatDiffReview(role.handle, review.comments));
      }}><MessageSquarePlus size={14} aria-hidden="true" />填入消息</button>
    </div>
  </section>;
}
