import { X } from "lucide-react";
import { useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { operatorInstructionsLimit, type OperatorInstructions } from "@myharness/shared";
import { api, ApiError, errorText } from "./api.js";
import "./navigation.css";
import "./operator-instructions.css";

const scopes = { all: "所有角色", leads: "仅主脑" };

export function OperatorInstructionsEditor({ onClose }: { onClose(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [saved, setSaved] = useState<OperatorInstructions>();
  const [draft, setDraft] = useState<Pick<OperatorInstructions, "text" | "scope">>();
  const [pending, setPending] = useState<"load" | "save" | undefined>("load");
  const [conflict, setConflict] = useState<"stale" | "compare">();
  const [error, setError] = useState("");
  const dirty = draft && saved && (draft.text !== saved.text || draft.scope !== saved.scope);

  async function load(signal?: AbortSignal) {
    setPending("load");
    setError("");
    try {
      const current = await api<OperatorInstructions>("/instructions", { signal });
      if (signal?.aborted) return;
      setSaved(current);
      if (draft) setConflict("compare");
      else setDraft(current);
    } catch (cause) {
      if (!signal?.aborted) setError(errorText(cause));
    } finally {
      if (!signal?.aborted) setPending(undefined);
    }
  }

  useLayoutEffect(() => {
    const element = dialog.current!;
    const request = new AbortController();
    element.showModal();
    void load(request.signal);
    return () => {
      request.abort();
      element.close();
    };
  }, []);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft || !saved || !dirty || pending || conflict) return;
    setPending("save");
    setError("");
    try {
      await api("/instructions", { method: "PUT", body: { text: draft.text, scope: draft.scope, expectedRevision: saved.revision } });
      onClose();
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) setConflict("stale");
      else setError(errorText(cause));
      setPending(undefined);
    }
  }

  const saving = pending === "save";
  return <dialog ref={dialog} className="harness-dialog mh-operator-instructions" aria-labelledby="instructions-title"
    aria-describedby="instructions-intro" onCancel={event => { event.preventDefault(); if (!saving) onClose(); }}>
    <header className="harness-dialog-head">
      <div>
        <div className="mh-instructions-row">
          <h2 id="instructions-title">个人指令</h2>
          {saved && <small>版本 {saved.revision}</small>}
        </div>
        <p id="instructions-intro">所有工作区共用，从下一个 V9 回合生效。</p>
      </div>
      <button type="button" className="icon-button" aria-label="关闭个人指令" disabled={saving} onClick={onClose}>
        <X size={18} aria-hidden="true" />
      </button>
    </header>
    <form className="harness-dialog-body" onSubmit={save}>
      {draft && <>
        <fieldset disabled={!!pending} aria-describedby="instructions-audience">
          <legend>生效范围</legend>
          {(["all", "leads"] as const).map(scope => <label key={scope}>
            <input type="radio" name="scope" value={scope} checked={draft.scope === scope}
              onChange={() => setDraft({ ...draft, scope })} />
            {scopes[scope]}
          </label>)}
          <p className="harness-dialog-hint" id="instructions-audience">{draft.scope === "all"
            ? "包括直聊角色和调查、执行、审查任务的子代理。"
            : "与 Astra、Neon 直聊时也生效。他们担任子代理时不接收。"}</p>
        </fieldset>
        <div className="harness-field">
          <div className="mh-instructions-row">
            <label htmlFor="instructions-text">指令原文</label>
            <small id="instructions-length">{draft.text.length} / {operatorInstructionsLimit}</small>
          </div>
          <textarea id="instructions-text" aria-describedby="instructions-length instructions-help" autoFocus
            rows={conflict === "compare" ? 5 : 8} value={draft.text} disabled={!!pending} maxLength={operatorInstructionsLimit}
            placeholder="例如，先给结论，再列出验证结果和未确认的部分。"
            onChange={event => setDraft({ ...draft, text: event.currentTarget.value })} />
        </div>
        <p id="instructions-help" className="harness-dialog-hint">
          只共享这里的原文。角色提示词保留，<code>AGENTS.md</code> 由各工具读取。本轮要求和只读限制优先。
        </p>
      </>}
      {error && <p role="alert" className="harness-dialog-error">{error}</p>}
      {conflict === "stale" && <p role="alert" className="harness-dialog-error">其他窗口已更新指令。草稿已保留，请重新加载后核对。</p>}
      {pending === "load" && <p role="status" className="harness-dialog-hint">正在读取个人指令…</p>}
      {conflict === "compare" && saved && <section className="harness-form-section" aria-label="版本核对">
        <h3>最新版本 {saved.revision} · {scopes[saved.scope]}</h3>
        <pre tabIndex={0}>{saved.text || "未填写指令"}</pre>
        <div className="harness-dialog-actions">
          <button type="button" className="button secondary" onClick={() => { setDraft(saved); setConflict(undefined); }}>使用最新版本</button>
          <button type="button" className="button secondary" onClick={() => setConflict(undefined)}>保留草稿继续编辑</button>
        </div>
      </section>}
      <div className="harness-dialog-actions">
        {draft && <button type="button" className="button secondary harness-reset" disabled={!draft.text || !!pending}
          onClick={() => setDraft({ ...draft, text: "" })}>清空</button>}
        <button type="button" className="button secondary" disabled={saving} onClick={onClose}>取消</button>
        {conflict === "stale" || !draft
          ? <button type="button" className="button primary" disabled={!!pending} onClick={() => void load()}>重新加载</button>
          : <button type="submit" className="button primary" disabled={!dirty || !!pending || !!conflict}>
            {saving ? "保存中…" : !draft.text && saved?.text ? "保存并清空" : "保存指令"}
          </button>}
      </div>
    </form>
  </dialog>;
}
