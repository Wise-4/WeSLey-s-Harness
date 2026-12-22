import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowUp, ChevronRight, Folder, FolderGit2, X } from "lucide-react";
import type { WorkspaceSettingsUpdate } from "@myharness/shared";
import { api, errorText } from "../shared/api.js";
import type { DirectoryListing, Workspace } from "../shared/types.js";
import type { DialogsProps } from "../shared/dialog-types.js";
import { type FormActions, field, Footer, argv } from "./DialogFrame.js";

function breadcrumbs(path: string) {
  const root = /^(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+\\?|\/)/u.exec(path)?.[0] ?? "";
  const separator = root.includes("\\") ? "\\" : "/";
  const parts = path.slice(root.length).split(separator).filter(Boolean);
  const trail = root ? [{ name: root, path: root }] : [];
  let current = root;
  for (const name of parts) {
    current += (current && !current.endsWith(separator) ? separator : "") + name;
    trail.push({ name, path: current });
  }
  return trail;
}

function projectPathTail(path: string): string {
  const parts = path.split(/[\\/]/u).filter(Boolean);
  if (parts.length <= 4) return path;
  return "…/" + parts.slice(-3).join("/");
}

export function WorkspacePicker({ actions, onSave, workspaces }: {
  actions: FormActions; onSave: DialogsProps["onRegisterWorkspace"]; workspaces: Workspace[];
}) {
  const [request, setRequest] = useState<{ path?: string }>({});
  const [directory, setDirectory] = useState<DirectoryListing>();
  const [loading, setLoading] = useState(true);
  const [browseError, setBrowseError] = useState("");
  const [name, setName] = useState<string>();
  const [selected, setSelected] = useState<Array<{ repoRoot: string; name: string }>>([]);
  const [primary, setPrimary] = useState("");
  const selectedPaths = new Set(selected.map(({ repoRoot }) => repoRoot));
  const pathNav = useRef<HTMLElement>(null);
  const known = new Map<string, { repoRoot: string; name: string; workspaces: string[] }>();
  for (const workspace of workspaces) for (const project of workspace.projects ?? []) {
    const entry = known.get(project.repoRoot) ?? { repoRoot: project.repoRoot, name: project.name, workspaces: [] };
    entry.workspaces.push(workspace.name);
    known.set(project.repoRoot, entry);
  }

  useLayoutEffect(() => {
    const nav = pathNav.current!;
    nav.scrollLeft = nav.scrollWidth;
  }, [directory?.path]);

  useEffect(() => {
    const controller = new AbortController();
    const query = request.path ? "?" + new URLSearchParams({ path: request.path }) : "";
    void api<DirectoryListing>("/workspaces/directories" + query, { signal: controller.signal }).then((listing) => {
      if (controller.signal.aborted) return;
      setDirectory(listing);
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setBrowseError(errorText(cause));
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [request]);

  function browse(path?: string) {
    actions.clearError();
    setBrowseError("");
    setLoading(true);
    setRequest({ path });
  }

  function toggle(repoRoot: string, folder: string, checked: boolean) {
    actions.clearError();
    setSelected((previous) => {
      const next = checked ? previous.some((item) => item.repoRoot === repoRoot) ? previous : [...previous, { repoRoot, name: folder }]
        : previous.filter((item) => item.repoRoot !== repoRoot);
      setPrimary((current) => next.some((item) => item.repoRoot === current) ? current : next[0]?.repoRoot ?? "");
      return next;
    });
  }

  const ready = !loading && !browseError;
  const current = ready && request.path && !selected.length ? directory : undefined;
  const title = name ?? selected[0]?.name ?? current?.name ?? "";
  return (
    <div className="mh-dialog-body mh-directory-picker">
      <p className="mh-dialog-hint">进入文件夹即可打开。也可以勾选多个目录，跨目录保留选择。</p>
      {known.size > 0 && <section className="mh-folder-selected" aria-label="已注册项目">
        <h3>复用已注册项目</h3>
        <ul>{[...known.values()].map((project) => <li key={project.repoRoot}>
          <label>
            <input type="checkbox" checked={selectedPaths.has(project.repoRoot)} disabled={actions.pending}
              onChange={(event) => toggle(project.repoRoot, project.name, event.currentTarget.checked)} />
            <span title={project.repoRoot}><strong>{project.name}</strong><small title={project.repoRoot}>{projectPathTail(project.repoRoot)} · 已在 {project.workspaces.join("、")}</small></span>
          </label>
        </li>)}</ul>
      </section>}
      {directory && directory.shortcuts.length > 0 && (
        <nav className="mh-folder-shortcuts" aria-label="快捷位置">
          {directory.shortcuts.map(({ label, path }) => (
            <button key={label} className="button secondary" type="button" aria-pressed={directory.path === path}
              onClick={() => browse(path)} disabled={actions.pending}>
              <Folder size={14} aria-hidden="true" /> {label}
            </button>
          ))}
        </nav>
      )}
      <div className="mh-folder-toolbar">
        <button className="icon-button mh-folder-up" type="button" aria-label="上一级" title="上一级"
          disabled={!directory?.parent || actions.pending} onClick={() => browse(directory?.parent)}>
          <ArrowUp size={17} aria-hidden="true" />
        </button>
        <nav ref={pathNav} className="mh-breadcrumb" aria-label="目录路径">
          {directory && breadcrumbs(directory.path).map(({ name: part, path }, index) => (
            <span key={path} className="mh-breadcrumb-segment">
              {index > 0 && <ChevronRight size={12} aria-hidden="true" />}
              {path === directory.path ? <span aria-current="location" title={path}>{part}</span>
                : <button type="button" title={path} disabled={actions.pending} onClick={() => browse(path)}>{part}</button>}
            </span>
          ))}
        </nav>
      </div>
      <section className="mh-folder-list" aria-label="目录列表" aria-busy={loading}>
        {loading ? <p role="status">读取目录中…</p> : !browseError && directory ? (
          directory.entries.length ? (
            <ul>
              {directory.entries.map(({ name: folder, path, isRepository }) => (
                <li key={path}>
                  <input type="checkbox" aria-label={(isRepository ? "选择仓库 " : "选择文件夹 ") + folder} disabled={actions.pending}
                    checked={selectedPaths.has(path)} onChange={(event) => toggle(path, folder, event.currentTarget.checked)} />
                  <button type="button" aria-label={folder} onClick={() => browse(path)} disabled={actions.pending}>
                    {isRepository ? <FolderGit2 size={17} aria-hidden="true" /> : <Folder size={17} aria-hidden="true" />}
                    <span>{folder}</span>
                    {isRepository && <small data-registered={known.has(path) || undefined}>{known.has(path) ? "已注册 · 可复用" : "Git 仓库"}</small>}
                    <ChevronRight size={14} aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ul>
          ) : <p>此目录没有可浏览的子文件夹。</p>
        ) : browseError && (
          <div className="mh-folder-error">
            <p role="alert" className="mh-dialog-error">{browseError}</p>
            <button className="button secondary" type="button" onClick={() => browse(request.path)}>重试</button>
          </div>
        )}
      </section>
      <details className="mh-folder-details">
        <summary>输入路径</summary>
        <form onSubmit={(event) => {
          event.preventDefault();
          const next = field(new FormData(event.currentTarget), "directoryPath").trim();
          if (next) browse(next);
        }}>
          <label className="mh-field">
            目录绝对路径
            <input name="directoryPath" className="mh-mono" placeholder="~/Projects" required />
          </label>
          <button type="submit" className="button secondary" disabled={actions.pending}>前往</button>
        </form>
      </details>
      <form className="mh-folder-confirm" onSubmit={(event) => {
        event.preventDefault();
        const roots = current ? [current.path] : selected.map(({ repoRoot }) => repoRoot);
        if (!roots.length || !title.trim()) return;
        actions.execute(() => onSave({ name: title.trim(), projectRoots: roots, primaryProjectRoot: primary || roots[0]! }));
      }}>
        {ready && directory && <label className="mh-folder-multiselect">
          <input type="checkbox" aria-label={directory.isRepository ? "选择当前仓库" : "选择当前文件夹"} disabled={actions.pending}
            checked={selectedPaths.has(directory.path)}
            onChange={(event) => toggle(directory.path, directory.name, event.currentTarget.checked)} />
          {directory.isRepository ? "选择当前仓库" : "选择当前文件夹"} {directory.name}
        </label>}
        <label className="mh-field">工作区名称<input value={title} placeholder="默认使用文件夹名" disabled={actions.pending} onChange={(event) => setName(event.currentTarget.value)} /></label>
        <ul className="mh-folder-selected" aria-label="工作区项目">
          {selected.map((item) => <li key={item.repoRoot}>
            <label>
              <input type="radio" name="primary" aria-label={`设为主项目 ${item.name}`} checked={primary === item.repoRoot}
                disabled={actions.pending} onChange={() => setPrimary(item.repoRoot)} />
              <span title={item.repoRoot}><strong>{item.name}{selected.length > 1 && primary === item.repoRoot ? " · 主目录" : ""}</strong><small title={item.repoRoot}>{projectPathTail(item.repoRoot)}</small></span>
            </label>
            <button type="button" className="icon-button" aria-label={`移除选择 ${item.name}`} disabled={actions.pending}
              onClick={() => toggle(item.repoRoot, item.name, false)}><X size={14} aria-hidden="true" /></button>
          </li>)}
          {!selected.length && !current && <li className="mh-dialog-hint">选择要打开的文件夹，也可以直接输入绝对路径。</li>}
        </ul>
        <Footer actions={actions} label={selected.length > 1 ? `创建 ${selected.length} 项目工作区` : current ? "打开当前文件夹" : "创建工作区"}
          disabled={(!current && !selected.length) || !title.trim()} />
      </form>
    </div>
  );
}

type ArchivePreview = {
  before: number;
  rooms: { eligible: number; busy: number; alreadyArchived: number };
  docs: { eligible: number };
};

export function WorkspaceSettingsForm({ workspace, actions, onSave, onOpen, onManage, onHistoryArchived }: {
  workspace: Workspace; actions: FormActions; onSave: DialogsProps["onSaveWorkspace"];
  onOpen: DialogsProps["onOpenDirectory"]; onManage: DialogsProps["onManageWorktrees"]; onHistoryArchived(): void;
}) {
  const settings = workspace.settings;
  const originalPrimary = workspace.projects?.[0]?.repoRoot ?? workspace.repoRoot;
  const commonFiles = [".env", ".env.local"];
  const [command, setCommand] = useState(settings?.setupCommand?.command ?? "");
  const [args, setArgs] = useState(settings?.setupCommand?.args.join("\n") ?? "");
  const [members, setMembers] = useState(() => workspace.projects?.length ? workspace.projects : [{
    repoRoot: workspace.repoRoot, name: workspace.name, defaultBranch: workspace.defaultBranch, createdAt: workspace.createdAt, position: 0,
  }]);
  const [primary, setPrimary] = useState(members[0]?.repoRoot ?? workspace.repoRoot);
  const switchingPrimary = primary !== originalPrimary;
  const [addedPath, setAddedPath] = useState("");
  const [archiveBefore, setArchiveBefore] = useState(() => {
    const date = new Date();
    date.setDate(date.getDate() - 90);
    return date.toISOString().slice(0, 10);
  });
  const [archivePreview, setArchivePreview] = useState<ArchivePreview>();
  const [archiveNotice, setArchiveNotice] = useState("");
  const [archiveError, setArchiveError] = useState("");
  const archiveBoundary = () => new Date(archiveBefore + "T23:59:59").toISOString();
  function addMember() {
    const path = addedPath.trim();
    if (!path || members.some(({ repoRoot }) => repoRoot === path)) return;
    const name = path.split(/[\\/]/u).filter(Boolean).at(-1) ?? path;
    setMembers([...members, { repoRoot: path, name, defaultBranch: "", createdAt: Date.now(), position: members.length }]);
    setPrimary((current) => current || path);
    setAddedPath("");
  }
  function removeMember(path: string) {
    if (members.length <= 1) return;
    const next = members.filter(({ repoRoot }) => repoRoot !== path);
    setMembers(next);
    if (primary === path) setPrimary(next[0]!.repoRoot);
  }
  async function previewArchive() {
    setArchiveError(""); setArchiveNotice(""); setArchivePreview(undefined);
    try {
      const preview = await api<ArchivePreview>("/maintenance/archive-preview?" + new URLSearchParams({
        before: archiveBoundary(), workspaceId: workspace.id,
      }));
      setArchivePreview(preview);
    } catch (cause) { setArchiveError(errorText(cause)); }
  }
  async function confirmArchive() {
    if (!archivePreview) return;
    setArchiveError(""); setArchiveNotice("");
    try {
      const result = await api<{ archivedRooms: number; archivedDocs: number }>("/maintenance/archive", {
        body: { before: archiveBoundary(), workspaceId: workspace.id, confirm: true },
      });
      setArchiveNotice(`已归档 ${result.archivedRooms} 个会话、${result.archivedDocs} 份历史资料。可在会话归档与记忆的「已归档资料」中恢复。`);
      setArchivePreview(undefined);
      onHistoryArchived();
    } catch (cause) { setArchiveError(errorText(cause)); }
  }
  return <form className="mh-dialog-body" onSubmit={actions.submit((data) => onSave(workspace.id, {
    name: field(data, "workspaceName").trim(),
    projectRoots: members.map(({ repoRoot }) => repoRoot),
    primaryProjectRoot: primary,
    ...(!switchingPrimary && workspace.defaultBranch ? {
      symlinkFiles: [...new Set([...data.getAll("commonFiles"), ...field(data, "extraFiles").split(/\r?\n/u).map((path) => path.trim())]
        .filter((path): path is string => typeof path === "string" && !!path))],
      setupCommand: command.trim() ? { command: command.trim(), args: argv(args), timeoutMs: settings?.setupCommand?.timeoutMs } : null,
    } : {}),
    ...(!switchingPrimary && { opener: field(data, "opener") as WorkspaceSettingsUpdate["opener"] }),
  }))}>
    <label className="mh-field">工作区名称<input name="workspaceName" defaultValue={workspace.name} required /></label>
    <fieldset className="mh-settings-group">
      <legend>项目成员与主项目</legend>
      <p className="mh-dialog-hint">会话在自己的主目录中工作。更改默认目录只影响新会话。选择 Git 仓库时可额外使用分支和交付功能。</p>
      <ul className="mh-folder-selected" aria-label="项目成员">
        {members.map((project) => <li key={project.repoRoot}>
          <label>
            <input type="radio" name="primaryProject" aria-label={`设为主项目 ${project.name}`} checked={primary === project.repoRoot}
              disabled={actions.pending} onChange={() => setPrimary(project.repoRoot)} />
            <span title={project.repoRoot}><strong>{project.name}{primary === project.repoRoot ? " · 主项目" : ""}</strong>
              <small title={project.repoRoot}>{projectPathTail(project.repoRoot)}{project.defaultBranch ? " · " + project.defaultBranch : ""}</small></span>
          </label>
          <button type="button" className="icon-button" aria-label={`移除项目 ${project.name}`} disabled={actions.pending || members.length <= 1}
            onClick={() => removeMember(project.repoRoot)}><X size={14} aria-hidden="true" /></button>
        </li>)}
      </ul>
      <div className="mh-inline-actions">
        <input className="field mh-mono" aria-label="添加项目路径" placeholder="文件夹绝对路径" value={addedPath}
          disabled={actions.pending} onChange={(event) => setAddedPath(event.currentTarget.value)} />
        <button type="button" className="button secondary" disabled={actions.pending || !addedPath.trim()} onClick={addMember}>添加项目</button>
      </div>
    </fieldset>
    {switchingPrimary ? <p className="mh-dialog-hint" role="status">默认主项目已切换。保存后重新打开设置，再编辑新主项目的初始化命令和环境文件；原主项目配置保持不变。</p> : <>
    {workspace.defaultBranch && <>
    <fieldset className="mh-settings-group">
      <legend>复制到新 Worktree 的环境文件</legend>
      <div className="mh-inline-actions">{commonFiles.map((path) => <label key={path}>
        <input type="checkbox" name="commonFiles" value={path} defaultChecked={settings?.symlinkFiles?.includes(path)} /> <code>{path}</code>
      </label>)}</div>
      <label className="mh-field">其他仓库相对路径<textarea name="extraFiles" rows={2} placeholder="每行一个文件"
        defaultValue={settings?.symlinkFiles?.filter((path) => !commonFiles.includes(path)).join("\n")} /></label>
    </fieldset>
    <fieldset className="mh-settings-group">
      <legend>新任务初始化命令</legend>
      <div className="mh-inline-actions">
        <button type="button" className="button secondary" onClick={() => { setCommand("pnpm"); setArgs("install\n--offline"); }}>
          选用 pnpm 离线安装
        </button>
      </div>
      <label className="mh-field">可执行命令<input value={command} onChange={({ target }) => setCommand(target.value)} placeholder="留空则跳过" /></label>
      {command.trim() && <label className="mh-field">命令参数<textarea value={args} rows={2} onChange={({ target }) => setArgs(target.value)} placeholder="每行一个参数" /></label>}
    </fieldset>
    </>}
    <label className="mh-field">目录打开方式<select className="field" name="opener" defaultValue={settings?.opener ?? "system"}>
      <option value="system">系统文件管理器</option><option value="code">VS Code</option><option value="agy">Antigravity</option>
    </select></label>
    </>}
    <fieldset className="mh-settings-group">
      <legend>一次性归档历史</legend>
      <p className="mh-dialog-hint">只归档此工作区中早于截止日、尚未归档且没有执行、队列或终端的会话，以及知识库笔记和导入文档。偏好与项目事实不受影响。重复执行不会改动已归档项。</p>
      <label className="mh-field">早于<input type="date" value={archiveBefore} onChange={(event) => { setArchiveBefore(event.currentTarget.value); setArchivePreview(undefined); }} /></label>
      {archivePreview && <p className="mh-memory-status">会话 {archivePreview.rooms.eligible} 个可归档 · {archivePreview.rooms.busy} 个正在使用而跳过 · 资料 {archivePreview.docs.eligible} 份；已归档会话 {archivePreview.rooms.alreadyArchived} 个保持不变。</p>}
      {archiveNotice && <p className="mh-memory-status" role="status">{archiveNotice}</p>}
      {archiveError && <p className="mh-dialog-error" role="alert">{archiveError}</p>}
      <div className="mh-inline-actions">
        <button type="button" className="button secondary" disabled={actions.pending} onClick={() => void previewArchive()}>预览归档范围</button>
        <button type="button" className="button danger" disabled={actions.pending || !archivePreview || archivePreview.rooms.eligible + archivePreview.docs.eligible === 0}
          onClick={() => void confirmArchive()}>确认归档预览范围</button>
      </div>
    </fieldset>
    <div className="mh-inline-actions">
      <button type="button" className="button secondary" disabled={actions.pending} onClick={() => actions.execute(() => onOpen(workspace.id), true)}>
        在本地打开目录
      </button>
      {members.some(member => member.defaultBranch) &&
        <button type="button" className="button secondary" disabled={actions.pending} onClick={() => onManage(workspace)}>Worktree 管理</button>}
    </div>
    <Footer actions={actions} label="保存设置" />
  </form>;
}
