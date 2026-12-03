import { Fragment, useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { MessageSquarePlus, Pencil, Trash2 } from "lucide-react";
import type { RoleProfile } from "@myharness/shared";
import { diffAnchor, diffAnchorKey, diffSideLabel, formatDiffReview, type DiffAnchor, type DiffComment } from "./diff-review.js";
import type { PatchFile, PatchLine } from "./patch.js";
import "./diff-review.css";

const sides = ["before", "after"] as const;
export type DiffView = "unified" | "split";

const viewKey = "myharness.diff.view";

export function readDiffView(): DiffView {
  try {
    return localStorage.getItem(viewKey) === "split" ? "split" : "unified";
  } catch {
    return "unified";
  }
}

export function saveDiffView(view: DiffView): void {
  try { localStorage.setItem(viewKey, view); } catch { /* View stays for this page. */ }
}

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

interface AnchorTarget { anchor: DiffAnchor; id: string }

function anchorOf(file: PatchFile, line: PatchLine | undefined, side: DiffAnchor["side"]): AnchorTarget | undefined {
  if (!line) return undefined;
  const anchor = diffAnchor(file, line, side);
  return anchor && { anchor, id: diffAnchorKey(anchor) };
}

function Gutter({ target, number, review, saved, active }: {
  target?: AnchorTarget;
  number?: number;
  review?: ReviewDraft;
  saved: ReadonlyMap<string, DiffComment>;
  active?: string;
}) {
  if (!target || number === undefined) return <span className="mh-inspector-line-number" aria-hidden="true">{number ?? ""}</span>;
  if (!review) return <span className="mh-inspector-line-number" aria-hidden="true">{number}</span>;
  const { anchor, id } = target;
  const comment = saved.get(id);
  const label = `${comment ? "编辑" : "添加"}批注 ${anchor.path} ${diffSideLabel(anchor.side)}第 ${anchor.line} 行`;
  return <button type="button" className="mh-inspector-line-number mh-diff-gutter"
    aria-label={label} title={label} data-commented={!!comment || active === id || undefined}
    onClick={() => review.setEditing(comment ?? { anchor, body: "" })}>{number}</button>;
}

function Comments({ targets, review, saved, active }: {
  targets: Array<AnchorTarget | undefined>;
  review?: ReviewDraft;
  saved: ReadonlyMap<string, DiffComment>;
  active?: string;
}): ReactNode {
  if (!review) return null;
  return <>{targets.map((target) => target && (saved.has(target.id) || active === target.id)
    ? <CommentRow key={target.id} id={target.id} review={review} comment={saved.get(target.id)} />
    : null)}</>;
}

type SplitRow =
  | { kind: "context"; line: PatchLine }
  | { kind: "change"; left?: PatchLine; right?: PatchLine }
  | { kind: "meta"; line: PatchLine };

function splitRows(file: PatchFile): SplitRow[] {
  const rows: SplitRow[] = [];
  let removals: PatchLine[] = [];
  let additions: PatchLine[] = [];
  const flush = () => {
    const length = Math.max(removals.length, additions.length);
    for (let index = 0; index < length; index++) rows.push({ kind: "change", left: removals[index], right: additions[index] });
    removals = [];
    additions = [];
  };
  for (const line of file.lines) {
    if (line.kind === "remove") { removals.push(line); continue; }
    if (line.kind === "add") { additions.push(line); continue; }
    flush();
    if (line.kind === "context") rows.push({ kind: "context", line });
    else rows.push({ kind: "meta", line });
  }
  flush();
  return rows;
}

function UnifiedPatch({ file, review, saved, active }: {
  file: PatchFile;
  review?: ReviewDraft;
  saved: ReadonlyMap<string, DiffComment>;
  active?: string;
}) {
  const rows = useMemo(() => file.lines.map((line) => {
    const targets = sides.map((side) => anchorOf(file, line, side));
    return { line, targets };
  }), [file]);
  return <div className="mh-inspector-patch" data-view="unified" aria-label={`Git patch ${file.path}`} tabIndex={0} role="region">
    {rows.map(({ line, targets }, index) => <Fragment key={index}>
      <div className="mh-inspector-patch-line" data-kind={line.kind}>
        {sides.map((side, column) => <Gutter key={side} target={targets[column]} number={line[side]}
          review={review} saved={saved} active={active} />)}
        <span>{line.text || " "}</span>
      </div>
      <Comments targets={targets} review={review} saved={saved} active={active} />
    </Fragment>)}
  </div>;
}

function SplitPatch({ file, review, saved, active }: {
  file: PatchFile;
  review?: ReviewDraft;
  saved: ReadonlyMap<string, DiffComment>;
  active?: string;
}) {
  const rows = useMemo(() => splitRows(file), [file]);
  return <div className="mh-inspector-patch" data-view="split" aria-label={`Git patch ${file.path}`} tabIndex={0} role="region">
    {rows.map((row, index) => {
      if (row.kind === "meta") return <div key={index} className="mh-patch-split-row mh-patch-split-meta" data-kind={row.line.kind}>
        <span>{row.line.text || " "}</span>
      </div>;
      const left = row.kind === "context" ? anchorOf(file, row.line, "before") : anchorOf(file, row.left, "before");
      const right = row.kind === "context" ? anchorOf(file, row.line, "after") : anchorOf(file, row.right, "after");
      const leftLine = row.kind === "context" ? row.line : row.left;
      const rightLine = row.kind === "context" ? row.line : row.right;
      const hasComments = !!review && [left, right].some((target) => target && (saved.has(target.id) || active === target.id));
      return <Fragment key={index}>
        <div className="mh-patch-split-row" data-kind={row.kind}>
          <Gutter target={left} number={leftLine?.before} review={review} saved={saved} active={active} />
          <span className="mh-patch-split-code" data-kind={leftLine ? row.kind === "context" ? "context" : "remove" : undefined}>{leftLine?.text || " "}</span>
          <Gutter target={right} number={rightLine?.after} review={review} saved={saved} active={active} />
          <span className="mh-patch-split-code" data-kind={rightLine ? row.kind === "context" ? "context" : "add" : undefined}>{rightLine?.text || " "}</span>
        </div>
        {hasComments && <div className="mh-patch-split-comment">
          <Comments targets={[left, right]} review={review} saved={saved} active={active} />
        </div>}
      </Fragment>;
    })}
  </div>;
}

export function PatchView({ file, view, review }: { file: PatchFile; view: DiffView; review?: ReviewDraft }) {
  const saved = useMemo(() => new Map((review?.comments ?? []).map((item) => [diffAnchorKey(item.anchor), item])), [review?.comments]);
  const active = review?.editing && diffAnchorKey(review.editing.anchor);
  return view === "split"
    ? <SplitPatch file={file} review={review} saved={saved} active={active || undefined} />
    : <UnifiedPatch file={file} review={review} saved={saved} active={active || undefined} />;
}

export function PatchLines({ file, review, view = "unified" }: { file: PatchFile; review: ReviewDraft; view?: DiffView }) {
  return <PatchView file={file} view={view} review={review} />;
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
