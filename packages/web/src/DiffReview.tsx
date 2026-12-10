import { Fragment, useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { Check, MessageSquarePlus, Pencil, Send, Trash2 } from "lucide-react";
import { diffReviewBatchLimit, diffReviewBodyLimit, findDiffAnchor, type DiffReviewNote, type DiffReviewVersion } from "@myharness/shared";
import { api, errorText, roomPath } from "./api.js";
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

interface ReviewDraft {
  comments: readonly DiffComment[];
  editing?: DiffComment;
  setEditing(comment?: DiffComment): void;
  save(comment: DiffComment): void;
  remove(id: string): void;
  canEdit?(id: string): boolean;
  pending?: boolean;
  bodyLimit?: number;
}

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
      {!editing && comment && (review.canEdit?.(id) ?? true) && <>
        <button type="button" className="icon-button" aria-label={`编辑批注 ${position}`} disabled={review.pending} onClick={() => review.setEditing(comment)}><Pencil size={13} /></button>
        <button type="button" className="icon-button" aria-label={`删除批注 ${position}`} disabled={review.pending} onClick={() => review.remove(id)}><Trash2 size={13} /></button>
      </>}
    </div>
    {moved && <pre>{anchor.code}</pre>}
    {editing ? <form onSubmit={submit}>
      <textarea className="field" aria-label={`行内批注 ${position}`} rows={2} autoFocus required maxLength={review.bodyLimit}
        value={editing.body} onChange={(event) => review.setEditing({ ...editing, body: event.currentTarget.value })} />
      <div className="mh-diff-comment-actions">
        <button type="button" className="button secondary" onClick={() => review.setEditing(undefined)}>取消</button>
        <button type="submit" className="button primary" disabled={!editing.body.trim() || review.pending}>保存批注</button>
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
  const editable = review.canEdit?.(id) ?? true;
  const label = `${comment ? editable ? "编辑" : "查看" : "添加"}批注 ${anchor.path} ${diffSideLabel(anchor.side)}第 ${anchor.line} 行`;
  return <button type="button" className="mh-inspector-line-number mh-diff-gutter"
    aria-label={label} title={label} data-commented={!!comment || active === id || undefined}
    disabled={!editable || review.pending}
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

export function DiffReviewActions({ files, review, onCompose, showAll, stale }: {
  files: PatchFile[];
  review: ReturnType<typeof useDiffComments>;
  onCompose(text: string): void;
  showAll?: boolean;
  stale?: boolean;
}) {
  const moved = useMemo(() => review.comments.filter(({ anchor }) => !files.some((file) => hasAnchor(file, anchor))), [review.comments, files]);
  if (!review.comments.length) return null;
  return <section className="mh-diff-review" aria-label="Diff 批注草稿">
    <div className="mh-diff-review-heading">
      <strong>批注草稿</strong>
      <small aria-live="polite">{review.comments.length} 条</small>
      <button type="button" className="button secondary mh-diff-clear" onClick={review.clear}>清空全部</button>
    </div>
    {showAll ? review.comments.map((comment) => <CommentRow key={diffAnchorKey(comment.anchor)} id={diffAnchorKey(comment.anchor)}
      comment={comment} review={review} moved />) : moved.length > 0 && <details className="mh-diff-moved">
      <summary>{moved.length} 条原始位置已变化</summary>
      {moved.map((comment) => <CommentRow key={diffAnchorKey(comment.anchor)} id={diffAnchorKey(comment.anchor)} comment={comment} review={review} moved />)}
    </details>}
    <div className="mh-diff-review-controls">
      <button type="button" className="button secondary" disabled={stale || moved.length > 0} onClick={() => {
        onCompose(formatDiffReview(review.comments));
      }}><MessageSquarePlus size={14} aria-hidden="true" />填入消息</button>
      {(stale || moved.length > 0) && <small>请在当前已验收 Diff 重新核对草稿锚点。</small>}
    </div>
  </section>;
}

export function usePersistentDiffReview(roomId: string, version: DiffReviewVersion | undefined, enabled: boolean, changeId: string) {
  const path = roomPath(roomId) + "/diff-review";
  const versionId = version?.id;
  const [attempt, setAttempt] = useState(0);
  const [notes, setNotes] = useState<DiffReviewNote[]>([]);
  const [editing, setEditing] = useState<{ version: string; comment: DiffComment; note?: DiffReviewNote }>();
  const [pending, setPending] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [mutationError, setMutationError] = useState("");

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    void api<{ notes: DiffReviewNote[] }>(path, { signal: controller.signal }).then(({ notes }) => {
      if (!controller.signal.aborted) {
        setNotes(notes);
        setLoadError("");
      }
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setLoadError(errorText(error));
    });
    return () => controller.abort();
  }, [path, enabled, attempt, changeId]);

  const byAnchor = useMemo(() => new Map(notes.filter((note) => note.version === versionId)
    .map((note) => [diffAnchorKey(note.anchor), note])), [notes, versionId]);

  function mutate(path: string, options: Parameters<typeof api>[1], onSaved?: () => void) {
    setPending(true);
    setMutationError("");
    void api(path, options).then(() => onSaved?.()).catch((error: unknown) => setMutationError(errorText(error))).finally(() => {
      setPending(false);
      setAttempt((previous) => previous + 1);
    });
  }

  function remove({ id, revision }: DiffReviewNote) {
    mutate(path + "/" + id, { method: "DELETE", body: { revision } });
  }

  const draft: ReviewDraft | undefined = versionId && enabled ? {
    comments: [...byAnchor.values()],
    editing: editing?.version === versionId ? editing.comment : undefined,
    setEditing: (comment) => setEditing(comment && { version: versionId, comment,
      note: editing?.version === versionId && diffAnchorKey(editing.comment.anchor) === diffAnchorKey(comment.anchor)
        ? editing.note : byAnchor.get(diffAnchorKey(comment.anchor)) }),
    save: ({ anchor, body }) => {
      const note = editing?.note;
      if (note) mutate(path + "/" + note.id, { method: "PATCH", body: { body, revision: note.revision } }, () => setEditing(undefined));
      else mutate(path, { body: { version: versionId, anchor, body } }, () => setEditing(undefined));
    },
    remove: (id) => remove(byAnchor.get(id)!),
    canEdit: (id) => !byAnchor.get(id)?.dispatchEventId,
    bodyLimit: diffReviewBodyLimit,
    pending,
  } : undefined;

  return {
    notes, draft, pending, remove, error: mutationError || loadError,
    dispatch: (selected: DiffReviewNote[]) => mutate(path + "/dispatch", { body: {
      version: versionId, notes: selected.map(({ id, revision }) => ({ id, revision })),
    } }),
    resolve: ({ id, revision }: DiffReviewNote) => mutate(path + "/" + id + "/resolve", { body: { version: versionId, revision } }),
  };
}

export function PersistentDiffReview({ review, version, files, taskBranch, busy, archived, onLocateEvent }: {
  archived: boolean;
  review: ReturnType<typeof usePersistentDiffReview>;
  version?: DiffReviewVersion;
  files: PatchFile[];
  taskBranch?: string;
  busy: boolean;
  onLocateEvent(id: number): void;
}) {
  if (!review.notes.length && !review.error) return null;
  const ready = review.notes.filter((note) => note.version === version?.id && !note.dispatchEventId);
  const batch = ready.slice(0, diffReviewBatchLimit);
  const available = !archived && !!version?.dispatchable && !busy && !review.pending;
  const open = review.notes.filter((note) => !note.resolvedHead);
  const resolved = review.notes.filter((note) => note.resolvedHead);

  function item(note: DiffReviewNote) {
    const position = `${note.anchor.path} · ${diffSideLabel(note.anchor.side)}第 ${note.anchor.line} 行`;
    const previousVersion = note.version !== version?.id;
    const currentAnchor = previousVersion && version && note.taskBranch === taskBranch ? findDiffAnchor(files, note.anchor) : undefined;
    const status = note.resolvedHead ? "已核销" : note.remediationHead ? "待核销" : note.unchanged ? "验收无改动"
      : note.dispatchEventId ? "已交办" : previousVersion ? "旧版未交办" : "待交办";
    return <article className="mh-diff-comment mh-diff-review-note" key={note.id}>
      <div className="mh-diff-comment-head"><code title={position}>{position}</code><small>{status}</small></div>
      <p>{note.body}</p>
      <details>
        <summary>原始行 <code title={note.head}>{note.head.slice(0, 12)}</code></summary>
        <pre>{note.anchor.code || " "}</pre>
        {currentAnchor && <><small>当前{diffSideLabel(currentAnchor.side)}同路径同行号</small><pre>{currentAnchor.code || " "}</pre></>}
        {previousVersion && version && !currentAnchor && <small>当前 Diff 中无此行锚点</small>}
        {note.remediationHead && !note.resolvedHead && note.taskBranch === taskBranch && version && <button type="button" className="button secondary"
          disabled={!available} onClick={() => review.resolve(note)}><Check size={14} aria-hidden="true" />核销批注</button>}
      </details>
      <div className="mh-diff-review-controls">
        {previousVersion && !archived && !note.dispatchEventId && <button type="button" className="button secondary" disabled={review.pending}
          onClick={() => review.remove(note)}><Trash2 size={14} aria-hidden="true" />删除批注</button>}
        {note.dispatchEventId !== undefined && <button type="button" className="button secondary" onClick={() => onLocateEvent(note.dispatchEventId!)}>查看交办消息</button>}
        {note.remediationHead && <code title={note.remediationHead}>整改 {note.remediationHead.slice(0, 12)}</code>}
        {note.resolvedHead && <code title={note.resolvedHead}>核销 {note.resolvedHead.slice(0, 12)}</code>}
      </div>
    </article>;
  }

  return <section className="mh-diff-review" aria-label="Diff 审查">
    <div className="mh-diff-review-heading">
      <strong>Diff 审查</strong>
      <small>{open.length} 条未处理</small>
      {batch.length > 0 && <button type="button" className="button primary" disabled={!available}
        onClick={() => review.dispatch(batch)}><Send size={14} aria-hidden="true" />交办整改（{batch.length}）</button>}
    </div>
    {archived ? <small>请先点击「恢复房间」后交办整改。</small> : batch.length > 0 && !version?.dispatchable && <small>任务通过验收后可交办当前版本的批注。</small>}
    {review.error && <p className="mh-inspector-error" role="alert">{review.error}</p>}
    {open.map(item)}
    {resolved.length > 0 && <details><summary>{resolved.length} 条已核销</summary>{resolved.map(item)}</details>}
  </section>;
}
