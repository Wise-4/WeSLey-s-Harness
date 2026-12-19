import { ArrowUpRight } from "lucide-react";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import type { MemoryProfile, MemoryProfileTarget } from "@myharness/shared";
import { api, ApiError, errorText, memoryProfilePath } from "../shared/api.js";
import type { MemorySource, Workspace } from "../shared/types.js";
import { MessageMarkdown } from "../chat/MessageMarkdown.js";

interface ProfileControls {
  onOpen(hit: MemorySource): void;
  workspaces?: Workspace[];
  onUndo(roomId: string, eventId: number): void;
  disabled: boolean;
}

type ProfileDraft = { text: string; revision: string };

function MemoryProfileEvidence({ controls, evidence }: {
  controls: ProfileControls;
  evidence: NonNullable<MemoryProfile["evidence"]>;
}) {
  return <details className="mh-memory-evidence">
    <summary>条目来源 · {evidence.length}</summary>
    {evidence.map(item => {
      const sourceId = item.provenance.sourceEventId;
      const name = controls.workspaces?.find(space => space.id === item.sourceWorkspaceId)?.name;
      return <div key={item.updateEventId}>
        <p>{item.content}</p>
        <small>{{ explicit: "明确记录", observed: "观察", inferred: "推断" }[item.provenance.kind]} · {item.section}</small>
        <div className="mh-memory-actions">
          <button type="button" className="mh-memory-link" onClick={() => controls.onOpen({
            workspaceId: item.sourceWorkspaceId, roomId: item.sourceRoomId, sourceEventId: sourceId,
          })}>{name ?? "来源"} · 原文 #{sourceId}<ArrowUpRight size={13}/></button>
          <button type="button" className="mh-memory-link" disabled={controls.disabled}
            onClick={() => controls.onUndo(item.sourceRoomId, item.updateEventId)}>撤销更新</button>
        </div>
      </div>;
    })}
  </details>;
}

function MemoryProfileEditor({ title, draft, setDraft, latest, profile, saving, onSave, onResolveConflict, onCancel }: {
  title: string;
  draft: ProfileDraft;
  setDraft(value: ProfileDraft): void;
  latest?: MemoryProfile;
  profile?: MemoryProfile;
  saving: boolean;
  onSave(event: FormEvent<HTMLFormElement>): void;
  onResolveConflict(keepDraft: boolean): void;
  onCancel(): void;
}) {
  return <form onSubmit={onSave}>
    <label>{title} Markdown
      <textarea className="field" value={draft.text} rows={7} disabled={saving}
        onChange={(event) => setDraft({ ...draft, text: event.currentTarget.value })} />
    </label>
    {latest && <div className="mh-memory-profile-conflict">
      <p role="alert">档案已有更新，草稿已保留。核对最新版本后再保存。</p>
      <pre className="mh-memory-profile-text" tabIndex={0} aria-label="最新版本">{latest.markdown}</pre>
      <div className="mh-memory-actions">
        <button type="button" className="button secondary" onClick={() => onResolveConflict(false)}>使用最新版本</button>
        <button type="button" className="button secondary" onClick={() => onResolveConflict(true)}>保留草稿继续编辑</button>
      </div>
    </div>}
    <div className="mh-memory-actions">
      <button type="button" className="button secondary" disabled={saving} onClick={onCancel}>取消</button>
      <button type="submit" className="button primary" disabled={saving || !!latest || draft.text === profile?.markdown}>
        {saving ? "保存中…" : "保存"}
      </button>
    </div>
  </form>;
}

function MemoryProfileCard({ target, workspaceId, onSaved, activityId, controls }: {
  target: MemoryProfileTarget; workspaceId: string; onSaved?(): void; activityId?: number | string; controls?: ProfileControls;
}) {
  const heading = useId();
  const title = target === "preference" ? "个人偏好" : "项目事实";
  const path = memoryProfilePath(target, workspaceId);
  const writeRequest = useRef<AbortController | undefined>(undefined);
  const [profile, setProfile] = useState<MemoryProfile>();
  // 自动刷新可以更新档案，草稿只在用户明确处理冲突后才切换基线。
  const [draft, setDraft] = useState<ProfileDraft>();
  const [latest, setLatest] = useState<MemoryProfile>();
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();
  const [reload, setReload] = useState(0);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void api<MemoryProfile>(path, { signal: controller.signal })
      .then((value) => { if (!controller.signal.aborted) setProfile(value); })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setNotice({ error: true, text: errorText(error) });
      });
    return () => controller.abort();
  }, [path, reload, activityId]);
  useEffect(() => () => writeRequest.current?.abort(), []);

  function resolveConflict(keepDraft: boolean) {
    if (!latest || !draft) return;
    setProfile(latest);
    setDraft({ text: keepDraft ? draft.text : latest.markdown, revision: latest.revision });
    setLatest(undefined);
    setNotice(undefined);
  }

  function cancelEdit() {
    if (latest) setProfile(latest);
    setDraft(undefined);
    setLatest(undefined);
    setNotice(undefined);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!profile || !draft || latest || writeRequest.current || draft.text === profile.markdown) return;
    const request = new AbortController();
    writeRequest.current = request;
    const { signal } = request;
    setSaving(true);
    setNotice(undefined);
    try {
      const updated = await api<MemoryProfile>(path, {
        method: "PUT", body: { markdown: draft.text, expectedRevision: draft.revision }, signal,
      });
      if (signal.aborted) return;
      setProfile(updated);
      setDraft(undefined);
      setNotice({ text: "已保存。" });
      onSaved?.();
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof ApiError && error.status === 409) {
        try {
          const current = await api<MemoryProfile>(path, { signal });
          if (!signal.aborted) setLatest(current);
        } catch (refreshError) {
          if (!signal.aborted) setNotice({ error: true, text: `档案已更新，草稿已保留。无法读取新版本（${errorText(refreshError)}）。` });
        }
      } else {
        setNotice({ error: true, text: errorText(error) });
      }
    } finally {
      writeRequest.current = undefined;
      if (!signal.aborted) setSaving(false);
    }
  }

  return <section className="mh-memory-profile" data-editing={draft !== undefined || undefined} aria-labelledby={heading}>
    <header className="mh-memory-result-heading">
      <h3 id={heading}>{title} <code>{target}.md</code></h3>
      {target === "facts" && profile && draft === undefined && <button type="button" className="button secondary"
        onClick={() => { setDraft({ text: profile.markdown, revision: profile.revision }); setNotice(undefined); }} aria-label={`编辑${title}`}>编辑</button>}
    </header>
    {target === "preference" && <p className="mh-memory-status">在对话中告诉房间负责人要记住的偏好。每次写入都可从消息记录撤销。</p>}
    {!profile && (notice
      ? <button type="button" className="button secondary"
        onClick={() => { setNotice(undefined); setReload((value) => value + 1); }}>重试</button>
      : <p className="mh-memory-status" role="status">正在读取…</p>)}
    {profile && draft === undefined && (profile.markdown.trim()
      ? controls ? <div className="mh-memory-profile-text" tabIndex={0}><MessageMarkdown text={profile.markdown} /></div>
        : <pre className="mh-memory-profile-text" tabIndex={0}>{profile.markdown}</pre>
      : <p className="mh-memory-status">暂无内容。</p>)}
    {controls && !!profile?.evidence?.length && draft === undefined &&
      <MemoryProfileEvidence controls={controls} evidence={profile.evidence} />}
    {draft !== undefined && <MemoryProfileEditor title={title} draft={draft} setDraft={setDraft} latest={latest}
      profile={profile} saving={saving} onSave={save} onResolveConflict={resolveConflict} onCancel={cancelEdit} />}
    {notice && <p className={notice.error ? "mh-dialog-error" : "mh-memory-status"}
      role={notice.error ? "alert" : "status"}>{notice.text}</p>}
  </section>;
}

export function MemoryProfiles({ workspaceId, activityId, onSaved, controls }: {
  workspaceId: string; activityId?: number | string; onSaved?(): void; controls?: ProfileControls;
}) {
  return <div className="mh-memory-profiles">
    <MemoryProfileCard target="preference" workspaceId={workspaceId} onSaved={onSaved} activityId={activityId} controls={controls} />
    <MemoryProfileCard key={workspaceId} target="facts" workspaceId={workspaceId} onSaved={onSaved} activityId={activityId} controls={controls} />
  </div>;
}
