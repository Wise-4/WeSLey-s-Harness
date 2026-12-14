import { Fragment, useEffect, useMemo, useState, type FormEvent } from "react";
import { Check, MessageSquarePlus, Pencil, Send, Trash2 } from "lucide-react";
import { diffAnchor, diffAnchorKey, diffReviewBatchLimit, diffReviewBodyLimit, diffSideLabel, findDiffAnchor, formatDiffReview,
  type DiffAnchor, type DiffComment, type DiffReviewNote, type DiffReviewVersion, type PatchFile, type PatchLine } from "@myharness/shared";
import { api, errorText, roomPath } from "./api.js";
import "./diff-review.css";

export type DiffView = "unified" | "split";

function savedComments(key: string): DiffComment[] {
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) ?? "[]") as unknown;
    if (!Array.isArray(saved)) return [];
    return saved.filter(item => typeof item?.body === "string" && typeof item.anchor?.path === "string" &&
      (item.anchor.side === "before" || item.anchor.side === "after") &&
      Number.isSafeInteger(item.anchor.line) && typeof item.anchor.code === "string");
  }
  catch { return []; }
}

export function useDiffComments(roomId: string) {
  const key = `myharness.diff-comments.${roomId}`;
  const [comments, setComments] = useState(() => savedComments(key));
  const [editing, setEditing] = useState<DiffComment>();
  const byAnchor = useMemo(() => new Map(comments.map(comment => [diffAnchorKey(comment.anchor), comment])), [comments]);

  function update(next: DiffComment[]) {
    setComments(next);
    try {
      if (next.length) sessionStorage.setItem(key, JSON.stringify(next));
      else sessionStorage.removeItem(key);
    } catch { /* Keep the local draft usable when browser storage is unavailable. */ }
  }

  function save(comment: DiffComment) {
    const id = diffAnchorKey(comment.anchor);
    update(byAnchor.has(id)
      ? comments.map(item => diffAnchorKey(item.anchor) === id ? comment : item)
      : [...comments, comment]);
    setEditing(undefined);
  }

  function remove(id: string) {
    update(comments.filter(({ anchor }) => diffAnchorKey(anchor) !== id));
    if (editing && diffAnchorKey(editing.anchor) === id) setEditing(undefined);
  }

  function clear() {
    update([]);
    setEditing(undefined);
  }

  return { comments, byAnchor, editing, setEditing, save, remove, clear };
}

interface ReviewDraft {
  byAnchor: ReadonlyMap<string, DiffComment>;
  editing?: DiffComment;
  setEditing(comment?: DiffComment): void;
  save(comment: DiffComment): void;
  remove(id: string): void;
  canEdit?(id: string): boolean;
  pending?: boolean;
  bodyLimit?: number;
}

function CommentRow({ review, id, moved }: { review: ReviewDraft; id: string; moved?: boolean }) {
  const comment = review.byAnchor.get(id);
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

type PatchRow = PatchLine | { kind: "change"; left?: PatchLine; right?: PatchLine };

function splitRows(file: PatchFile): PatchRow[] {
  const rows: PatchRow[] = [];
  const removals: PatchLine[] = [];
  const additions: PatchLine[] = [];
  const flush = () => {
    const length = Math.max(removals.length, additions.length);
    for (let index = 0; index < length; index++) rows.push({ kind: "change", left: removals[index], right: additions[index] });
    removals.length = additions.length = 0;
  };
  for (const line of file.lines) {
    if (line.kind === "remove") { removals.push(line); continue; }
    if (line.kind === "add") { additions.push(line); continue; }
    flush();
    rows.push(line);
  }
  flush();
  return rows;
}

export function PatchView({ file, view, headers, review }: { file: PatchFile; view: DiffView; headers: boolean; review?: ReviewDraft }) {
  const split = view === "split";
  const reviewable = !!review;
  const active = review?.editing && diffAnchorKey(review.editing.anchor);
  const rows = useMemo(() => (split ? splitRows(file) : file.lines).map(row => {
    const left = row.kind === "change" ? row.left : row;
    const right = row.kind === "change" ? row.right : row;
    return { row, left, right,
      before: reviewable ? anchorOf(file, left, "before") : undefined,
      after: reviewable ? anchorOf(file, right, "after") : undefined };
  }), [file, split, reviewable]);

  function gutter(number?: number, target?: AnchorTarget) {
    if (!review || !target) return <span className="mh-inspector-line-number" aria-hidden="true">{number}</span>;
    const { anchor, id } = target;
    const comment = review.byAnchor.get(id);
    const editable = review.canEdit?.(id) ?? true;
    const label = `${comment ? editable ? "编辑" : "查看" : "添加"}批注 ${anchor.path} ${diffSideLabel(anchor.side)}第 ${anchor.line} 行`;
    return <button type="button" className="mh-inspector-line-number mh-diff-gutter"
      aria-label={label} title={label} data-commented={!!comment || active === id || undefined}
      disabled={!editable || review.pending}
      onClick={() => review.setEditing(comment ?? { anchor, body: "" })}>{number}</button>;
  }

  function comment(target?: AnchorTarget) {
    if (review && target && (review.byAnchor.has(target.id) || active === target.id)) {
      return <CommentRow key={target.id} id={target.id} review={review} />;
    }
  }

  return <div key={view} className="mh-inspector-patch" data-view={view} aria-label={`Git patch ${file.path}`} tabIndex={0} role="region">
    {rows.map(({ row, left, right, before, after }, index) => {
      // 仅收起有正文的补丁中重复的路径和索引。保留权限、重命名、二进制和换行提示。
      if (!headers && row.kind === "metadata" && file.additions + file.deletions > 0 &&
        /^(?:diff --git |index |--- |\+\+\+ )/u.test(row.text)) return null;
      if (split && (row.kind === "metadata" || row.kind === "hunk")) return <div key={index}
        className="mh-patch-split-row mh-patch-split-meta" data-kind={row.kind}><span>{row.text || " "}</span></div>;
      const first = comment(before);
      const second = comment(after);
      return <Fragment key={index}>
        {split ? <div className="mh-patch-split-row" data-kind={row.kind}>
          {gutter(left?.before, before)}
          <span className="mh-patch-split-code" data-kind={left?.kind}>{left?.text || " "}</span>
          {gutter(right?.after, after)}
          <span className="mh-patch-split-code" data-kind={right?.kind}>{right?.text || " "}</span>
        </div> : <div className="mh-inspector-patch-line" data-kind={row.kind}>
          {gutter(left?.before, before)}
          {gutter(right?.after, after)}
          <span>{left?.text || " "}</span>
        </div>}
        {(first || second) && (split ? <div className="mh-patch-split-comment">{first}{second}</div> : <>{first}{second}</>)}
      </Fragment>;
    })}
  </div>;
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
  const drafts = (showAll ? review.comments : moved).map(({ anchor }) => {
    const id = diffAnchorKey(anchor);
    return <CommentRow key={id} id={id} review={review} moved />;
  });
  return <section className="mh-diff-review" aria-label="Diff 批注草稿">
    <div className="mh-diff-review-heading">
      <strong>批注草稿</strong>
      <small aria-live="polite">{review.comments.length} 条</small>
      <button type="button" className="button secondary mh-diff-clear" onClick={review.clear}>清空全部</button>
    </div>
    {showAll ? drafts : moved.length > 0 && <details className="mh-diff-moved">
      <summary>{moved.length} 条原始位置已变化</summary>
      {drafts}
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
    byAnchor,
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
