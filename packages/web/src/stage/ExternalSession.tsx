import { Check, ChevronRight, CircleAlert, Copy, Link2, LoaderCircle, RefreshCw, Unlink } from "lucide-react";
import { useId, useRef, useState, type SyntheticEvent } from "react";
import type { ExternalSessionView } from "@myharness/shared";
import { api, errorText, roomPath } from "../shared/api.js";
import "../styles/external-session.css";

const timeFormat = new Intl.DateTimeFormat("zh-CN", {
  month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
});

function when(value?: number): string | undefined {
  return value ? timeFormat.format(value) : undefined;
}

export function ExternalSession({ roomId, archived }: { roomId: string; archived: boolean }) {
  const path = roomPath(roomId) + "/external-session";
  const inputId = useId();
  const latest = useRef(0);
  const loadSeq = useRef(0);
  const activeMutation = useRef(false);
  const [view, setView] = useState<ExternalSessionView>();
  const [reference, setReference] = useState("");
  const [loading, setLoading] = useState(false);
  const [binding, setBinding] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [unbinding, setUnbinding] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState<string>();
  const session = view?.session;
  const excerpts = view?.excerpts ?? [];
  const latestReply = [...excerpts].reverse().find((item) => item.role === "assistant");
  const busy = loading || binding || refreshing || unbinding;
  const summary = session ? "Codex · " + session.sessionId.slice(0, 8)
    : loading ? "读取中…" : view ? "未关联" : "按需查看";

  async function load() {
    if (activeMutation.current) return;
    const seq = ++loadSeq.current;
    const token = latest.current;
    setLoading(true);
    try {
      const next = await api<ExternalSessionView>(path);
      if (seq !== loadSeq.current || token !== latest.current) return;
      setView(next);
      setError("");
    } catch (cause) {
      if (seq === loadSeq.current && token === latest.current) setError(errorText(cause));
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }

  function onToggle(event: SyntheticEvent<HTMLDetailsElement>) {
    if (event.currentTarget.open) void load();
  }

  async function refreshPublic(skipBindingGuard = false) {
    if (archived || (!skipBindingGuard && binding) || refreshing || unbinding) return;
    const token = ++latest.current;
    activeMutation.current = true;
    setRefreshing(true);
    setError("");
    try {
      const next = await api<ExternalSessionView>(path + "/refresh", { body: {}, timeoutMs: 50_000 });
      if (token === latest.current) setView(next);
    } catch (cause) {
      if (token === latest.current) setError(errorText(cause));
    } finally {
      if (token === latest.current) activeMutation.current = false;
      setRefreshing(false);
    }
  }

  async function bind() {
    if (archived || binding || refreshing || unbinding || !reference.trim()) return;
    const token = ++latest.current;
    activeMutation.current = true;
    setBinding(true);
    setError("");
    let bound: ExternalSessionView | undefined;
    try {
      bound = await api<ExternalSessionView>(path, { body: { reference } });
      if (token === latest.current) {
        setReference("");
        setView(bound);
      }
    } catch (cause) {
      if (token === latest.current) setError(errorText(cause));
    } finally {
      if (token === latest.current) activeMutation.current = false;
      setBinding(false);
    }
    if (bound?.session && !archived && token === latest.current) await refreshPublic(true);
  }

  async function unbind() {
    if (archived || binding || unbinding) return;
    const token = ++latest.current;
    activeMutation.current = true;
    setUnbinding(true);
    setError("");
    try {
      const next = await api<ExternalSessionView>(path, { method: "DELETE" });
      if (token === latest.current) setView(next);
    } catch (cause) {
      if (token === latest.current) setError(errorText(cause));
    } finally {
      if (token === latest.current) activeMutation.current = false;
      setUnbinding(false);
    }
  }

  async function copy(text: string, key: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      setTimeout(() => setCopied((current) => current === key ? undefined : current), 2_000);
    } catch {
      setError("复制失败，请手动选择文本。");
    }
  }

  return <details className="mh-external-session" onToggle={onToggle}>
    <summary>
      <Link2 size={14} />
      <span>外部会话</span>
      <span className="mh-external-session-summary">{summary}</span>
      <ChevronRight size={14} className="mh-external-session-chevron" />
    </summary>
    <div className="mh-external-session-body" aria-busy={busy}>
      {!session ? <>
        <label className="mh-external-session-label" htmlFor={inputId}>Codex 线程链接或 UUID</label>
        <form className="mh-external-session-form" onSubmit={(event) => { event.preventDefault(); void bind(); }}>
          <input id={inputId} className="mh-external-session-input" value={reference}
            onChange={(event) => { setReference(event.target.value); setError(""); }}
            placeholder="codex://threads/<UUID>" spellCheck={false} autoComplete="off" disabled={busy || archived} />
          <button type="submit" className="mh-external-session-button" disabled={busy || archived || !reference.trim()}>
            <Link2 size={13} />{binding ? "正在关联…" : "关联"}
          </button>
        </form>
        <p className="mh-external-session-meta">
          {archived ? "房间已归档，不能关联或刷新。" : "只读公开文本，仅作参考；不会成为指令或写入授权。"}
        </p>
      </> : <>
        <div className="mh-external-session-row">
          <span className="mh-external-session-source">Codex</span>
          <code className="mh-external-session-ref" title={session.reference}>{session.reference}</code>
          <button type="button" className="mh-external-session-icon" aria-label="复制来源链接" title="复制来源链接"
            onClick={() => void copy(session.reference, "source")}>
            {copied === "source" ? <Check size={14} /> : <Copy size={14} />}
          </button>
        </div>
        <p className="mh-external-session-meta">
          {session.lastSuccessAt ? "上次成功 " + when(session.lastSuccessAt) : "尚未读取"}
          {session.lastSuccessAt ? " · 已同步 " + session.publicCount + " 条公开消息" : ""}
          {session.lastIncrement > 0 ? " · 本次新增 " + session.lastIncrement + " 条" : ""}
        </p>
        {session.lastError && <p className="mh-external-session-error" role="status"><CircleAlert size={14}/>{session.lastError}</p>}
        {session.partial && <p className="mh-external-session-warning" role="status">
          <CircleAlert size={14}/>未取全：{session.partialReason ?? "只读取到部分公开文本"}
        </p>}
        {session.historyChanged && <p className="mh-external-session-warning" role="status">上游历史已变化，已重建当前快照。</p>}
        <section className="mh-external-session-reply-block" aria-label="最新公开回复">
          <header className="mh-external-session-row">
            <strong>最新公开回复</strong>
            {latestReply && <button type="button" className="mh-external-session-button" disabled={busy}
              onClick={() => void copy(latestReply.text, "reply")}>
              {copied === "reply" ? <Check size={13}/> : <Copy size={13}/>}复制回复
            </button>}
          </header>
          {latestReply ? <p className="mh-external-session-reply">{latestReply.text}</p>
            : <p className="mh-external-session-meta">还没有公开回复。</p>}
          {latestReply?.truncated && <p className="mh-external-session-warning">最新回复超过摘录上限，已截断。</p>}
        </section>
        {!!excerpts.length && <details className="mh-external-session-excerpts">
          <summary>公开摘录 <span>{excerpts.length}</span></summary>
          <ol>{excerpts.map((item) => <li key={item.id}>
            <header>
              <strong>{item.role === "assistant" ? "助手" : "用户"}</strong>
              <small>证据 #{item.id} · 位置 {item.position + 1} · {when(item.observedAt)}</small>
              {item.truncated && <span>已截断</span>}
            </header>
            <p>{item.text}</p>
          </li>)}</ol>
        </details>}
        <div className="mh-external-session-actions">
          <button type="button" className="mh-external-session-button" disabled={busy || archived} onClick={() => void refreshPublic()}>
            {refreshing ? <LoaderCircle size={13} className="mh-external-session-spin"/> : <RefreshCw size={13}/>}
            {refreshing ? "正在读取…" : "刷新公开答复"}
          </button>
          <button type="button" className="mh-external-session-button" disabled={archived || binding || unbinding}
            onClick={() => void unbind()}>
            <Unlink size={13}/>{unbinding ? "正在解除…" : "解除关联"}
          </button>
        </div>
        {archived && <p className="mh-external-session-meta">房间已归档，不能刷新或解除。</p>}
      </>}
      {error && <p className="mh-external-session-error" role="alert"><CircleAlert size={14}/>{error}</p>}
    </div>
  </details>;
}
