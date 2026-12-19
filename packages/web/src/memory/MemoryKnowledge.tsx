import { FolderOpen } from "lucide-react";
import { useEffect, useId, useState, type FormEvent } from "react";
import type { MemoryScope, MemoryScopeFilter } from "@myharness/shared";
import { api, errorText } from "../shared/api.js";
import type { DirectoryListing, Workspace } from "../shared/types.js";
import { scopeLabels } from "./MemoryShared.js";

function MemoryDirectoryPicker({ start, onSelect, onClose }: {
  start: string; onSelect(path: string): void; onClose(): void;
}) {
  const [path, setPath] = useState(start);
  const [state, setState] = useState<{ path: string; directory?: DirectoryListing; error?: string }>();
  useEffect(() => {
    const controller = new AbortController();
    void api<DirectoryListing>("/workspaces/directories?" + new URLSearchParams({ path }), { signal: controller.signal })
      .then((directory) => { if (!controller.signal.aborted) setState({ path, directory }); })
      .catch((error: unknown) => { if (!controller.signal.aborted) setState({ path, error: errorText(error) }); });
    return () => controller.abort();
  }, [path]);
  const current = state?.path === path ? state : undefined;
  const folder = current?.directory;
  return <section className="mh-memory-directories" aria-label="本机目录选择器">
    {folder ? <>
      <div className="mh-memory-directory-header"><code>{folder.path}</code>
        <button type="button" className="button secondary" disabled={!folder.parent}
          onClick={() => folder.parent && setPath(folder.parent)}>上一级</button>
      </div>
      <div className="mh-memory-actions">
        {folder.shortcuts.map((shortcut) => <button key={shortcut.label} type="button" className="button secondary"
          onClick={() => setPath(shortcut.path)}>{shortcut.label}</button>)}
      </div>
      <div className="mh-memory-directory-list">
        {folder.entries.map((entry) => <button type="button" key={entry.path} className="button secondary"
          onClick={() => setPath(entry.path)}><FolderOpen size={14} aria-hidden="true" />{entry.name}</button>)}
        {!folder.entries.length && <p className="mh-memory-status">没有可浏览的子目录。</p>}
      </div>
    </> : current?.error ? <p className="mh-dialog-error" role="alert">{current.error}</p>
      : <p className="mh-memory-status" role="status">正在读取目录…</p>}
    <div className="mh-memory-actions">
      <button type="button" className="button secondary" onClick={onClose}>关闭目录选择</button>
      <button type="button" className="button primary" disabled={!folder} onClick={() => folder && onSelect(folder.path)}>选用此目录</button>
    </div>
  </section>;
}

export function KnowledgeInput({ kind, scope, workspace, roomId, busy, onClose, onSubmit }: {
  kind: "note" | "import"; scope: MemoryScopeFilter; workspace: Workspace; roomId?: string; busy: boolean;
  onClose(): void; onSubmit(scope: MemoryScope, form: { title: string; text: string; path: string; tags: string[] }): void;
}) {
  const initial = scope === "global" ? "global" : kind === "note" && scope === "room" && roomId ? "room" : "workspace";
  const [target, setTarget] = useState<MemoryScope>(initial);
  const pathId = useId();
  const [path, setPath] = useState("");
  const [picker, setPicker] = useState(false);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const tags = String(data.get("tags") ?? "").split(/[,，]/u).map((tag) => tag.trim()).filter(Boolean);
    onSubmit(target, { title: String(data.get("title") ?? "").trim(), text: String(data.get("text") ?? ""), path: path.trim(), tags });
  }
  return <form className="mh-memory-entry-form" onSubmit={submit} aria-label={kind === "note" ? "新增笔记" : "导入本机文档"}>
    <label>存放范围
      <select className="field" value={target} onChange={(event) => setTarget(event.target.value as MemoryScope)} disabled={busy}>
        {kind === "note" && roomId && <option value="room">{scopeLabels.room}</option>}
        <option value="workspace">{scopeLabels.workspace}</option>
        <option value="global">{scopeLabels.global}</option>
      </select>
    </label>
    {target === "global" && <p className="mh-memory-status">保存后，所有工作区的角色均可检索。</p>}
    {kind === "note" ? <>
      <label>标题<input className="field" name="title" required maxLength={256} disabled={busy} autoFocus /></label>
      <label>Markdown 或纯文本<textarea className="field" name="text" rows={7} required disabled={busy}
        placeholder="粘贴设计、复盘或阶段结论" /></label>
    </> : <>
      <div className="mh-memory-path-field">
        <label htmlFor={pathId}>文件或目录绝对路径</label>
        <div className="mh-memory-form">
          <input className="field" id={pathId} value={path} onChange={(event) => setPath(event.target.value)} required
            placeholder=".md、.markdown、.txt 或所在目录" disabled={busy} />
          <button type="button" className="button secondary" onClick={() => setPicker(!picker)} disabled={busy}
            aria-expanded={picker}>浏览目录</button>
        </div>
      </div>
      {picker && <MemoryDirectoryPicker start={workspace.repoRoot}
        onClose={() => setPicker(false)} onSelect={(selected) => { setPath(selected); setPicker(false); }} />}
    </>}
    <label>标签（可选）<input className="field" name="tags" placeholder="用逗号分隔" disabled={busy} /></label>
    <div className="mh-memory-actions">
      <button type="button" className="button secondary" onClick={onClose} disabled={busy}>取消</button>
      <button type="submit" className="button primary" disabled={busy}>{busy ? "处理中…" : kind === "note" ? "保存笔记" : "导入并同步"}</button>
    </div>
  </form>;
}
