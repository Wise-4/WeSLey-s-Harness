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

type Pending = "idle" | "load" | "bind" | "refresh" | "unbind";
type RequestOptions = NonNullable<Parameters<typeof api>[1]>;

export function ExternalSession({ roomId, archived }: { roomId: string; archived: boolean }) {
  const path = roomPath(roomId) + "/external-session";
  const inputId = useId();
  const latest = useRef(0);
  const [view, setView] = useState<ExternalSessionView>();
  const [reference, setReference] = useState("");
  const [pending, setPending] = useState<Pending>("idle");
  const [error, setError] = useState("");
  const [copied, setCopied] = useState<string>();
  const session = view?.session;
  const excerpts = view?.excerpts ?? [];
  const latestReply = [...excerpts].reverse().find((item) => item.role === "assistant");
  const serverRefreshing = view?.refreshing === true;
  const summary = session ? "Codex · " + session.sessionId.slice(0, 8)
    : pending === "load" ? "读取中…" : serverRefreshing ? "后台读取中" : view ? "未关联" : "按需查看";

  async function runView(
    kind: Exclude<Pending, "idle">,
    task: (version: number) => Promise<ExternalSessionView | undefined>,
  ): Promise<ExternalSessionView | undefined> {
    const version = ++latest.current;
    setPending(kind);
    setError("");
    try {
      const next = await task(version);
      if (version !== latest.current) return undefined;
      if (next) setView(next);
      return next;
    } catch (cause) {
      if (version === latest.current) setError(errorText(cause));
      return undefined;
    } finally {
      if (version === latest.current) setPending("idle");
    }
  }

  function requestView(
    kind: Exclude<Pending, "idle">, requestPath: string, options: RequestOptions = {},
  ): Promise<ExternalSessionView | undefined> {
    return runView(kind, () => api<ExternalSessionView>(requestPath, options));
  }

  async function load() {
    if (pending !== "idle") return;
    await runView("load", async (version) => {
      const first = await api<ExternalSessionView>(path);
      if (version !== latest.current) return undefined;
      setView(first);
      if (!first.refreshing) return undefined;
      return api<ExternalSessionView>(path + "?wait=1", { timeoutMs: 50_000 });
    });
  }

  function onToggle(event: SyntheticEvent<HTMLDetailsElement>) {
    if (event.currentTarget.open) void load();
  }

  async function refreshPublic() {
    if (archived || pending !== "idle") return;
    if (serverRefreshing) {
      await requestView("load", path + "?wait=1", { timeoutMs: 50_000 });
      return;
    }
    await requestView("refresh", path + "/refresh", { body: {}, timeoutMs: 50_000 });
  }

  async function bind() {
    if (archived || pending !== "idle" || !reference.trim()) return;
    const bound = await requestView("bind", path, { body: { reference } });
    if (!bound) return;
    setReference("");
    if (bound.session && !archived) await requestView("refresh", path + "/refresh", { body: {}, timeoutMs: 50_000 });
  }

  async function unbind() {
    if (archived || pending === "bind" || pending === "unbind") return;
    await requestView("unbind", path, { method: "DELETE" });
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
    <div className="mh-external-session-body" aria-busy={pending !== "idle" || serverRefreshing}>
      {!session ? <>
        <label className="mh-external-session-label" htmlFor={inputId}>Codex 线程链接或 UUID</label>
        <form className="mh-external-session-form" onSubmit={(event) => { event.preventDefault(); void bind(); }}>
          <input id={inputId} className="mh-external-session-input" value={reference}
            onChange={(event) => { setReference(event.target.value); setError(""); }}
            placeholder="codex://threads/<UUID>" spellCheck={false} autoComplete="off" disabled={pending !== "idle" || archived} />
          <button type="submit" className="mh-external-session-button" disabled={pending !== "idle" || archived || !reference.trim()}>
            <Link2 size={13} />{pending === "bind" ? "正在关联…" : "关联"}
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
            {latestReply && <button type="button" className="mh-external-session-button" disabled={pending !== "idle"}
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
              <small>摘录 #{item.id} · 位置 {item.position + 1} · {when(item.observedAt)}</small>
              {item.truncated && <span>已截断</span>}
            </header>
            <p>{item.text}</p>
          </li>)}</ol>
        </details>}
        <div className="mh-external-session-actions">
          <button type="button" className="mh-external-session-button" disabled={archived || pending !== "idle"}
            onClick={() => void refreshPublic()}>
            {pending === "refresh" || serverRefreshing ? <LoaderCircle size={13} className="mh-external-session-spin"/> : <RefreshCw size={13}/>}
            {pending === "refresh" ? "正在读取…" : serverRefreshing ? "等待读取结果" : "刷新公开答复"}
          </button>
          <button type="button" className="mh-external-session-button" disabled={archived || pending === "bind" || pending === "unbind"}
            onClick={() => void unbind()}>
            <Unlink size={13}/>{pending === "unbind" ? "正在解除…" : "解除关联"}
          </button>
        </div>
        {archived && <p className="mh-external-session-meta">房间已归档，不能刷新或解除。</p>}
      </>}
      {error && <p className="mh-external-session-error" role="alert"><CircleAlert size={14}/>{error}</p>}
    </div>
  </details>;
}
