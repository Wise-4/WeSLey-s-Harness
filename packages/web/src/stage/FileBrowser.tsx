import { ArrowLeft, Braces, Check, ChevronRight, Copy, File, FileCode2, FileText, Folder, FolderOpen,
  RefreshCw, Search, Settings2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { RoomFileContent, RoomFileDirectory, RoomFileSearch, RoomFileSource, WorkspaceProject } from "@myharness/shared";
import { api, errorText, roomPath } from "../shared/api.js";
import { MessageMarkdown } from "../chat/MessageMarkdown.js";
import { CodeBlock } from "../chat/CodeBlock.js";
import type { RoomDetail } from "../shared/types.js";

type FileContext = { roomId: string; source: RoomFileSource; root?: string; project?: string };
type SelectedFile = { path: string; root: string; project?: string };

function fileUrl({ roomId, source, root, project }: FileContext, params: Record<string, string>, endpoint = "/files") {
  return roomPath(roomId) + endpoint + "?" + new URLSearchParams({ source, ...params, ...(root !== undefined && { root }),
    ...(project !== undefined && { project }) });
}

function useFileData<T>(url: string | undefined, revision: number, delay = 0) {
  const [result, setResult] = useState<{ url: string; data?: T; error?: string }>();
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    const read = () => void api<T>(url, { signal: controller.signal })
      .then((data) => { if (!controller.signal.aborted) setResult({ url, data }); })
      .catch((cause: unknown) => { if (!controller.signal.aborted) setResult({ url, error: errorText(cause) }); });
    const timer = delay ? window.setTimeout(read, delay) : undefined;
    if (!delay) read();
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [url, revision, delay]);
  return result?.url === url ? result : undefined;
}

function FileGlyph({ name }: { name: string }) {
  const type = /\.[cm]?[jt]sx?$/iu.test(name) ? "script"
    : /\.(?:css|scss|less)$/iu.test(name) ? "style"
    : /\.(?:md|mdx|markdown)$/iu.test(name) ? "markdown"
    : /\.jsonc?$/iu.test(name) ? "json"
    : /(?:^\.|(?:^|\.)config\.|\.(?:ya?ml|toml|ini|conf|lock)$)/iu.test(name) ? "config"
    : "file";
  const Icon = { script: FileCode2, style: FileCode2, markdown: FileText, json: Braces, config: Settings2, file: File }[type];
  return <Icon className="mh-file-glyph" data-kind={type} size={15} aria-hidden="true" />;
}

function CopyPath({ path }: { path: string }) {
  const [status, setStatus] = useState("");
  useEffect(() => {
    if (!status) return;
    const timer = window.setTimeout(() => setStatus(""), 2200);
    return () => window.clearTimeout(timer);
  }, [status]);
  return <>
    <button type="button" className="icon-button" aria-label="复制路径" title={status || "复制路径"} onClick={async () => {
      try {
        await navigator.clipboard.writeText(path);
        setStatus("已复制路径");
      } catch {
        setStatus("无法复制路径");
      }
    }}>
      {status === "已复制路径" ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
    </button>
    <span className="mh-file-copy-status" role="status">{status}</span>
  </>;
}

function RefreshButton({ label, onClick }: { label: string; onClick(): void }) {
  return <button type="button" className="icon-button" aria-label={label} title={label} onClick={onClick}>
    <RefreshCw size={15} aria-hidden="true" />
  </button>;
}

function FileNotice({ error, children }: { error?: string; children: string }) {
  return <p role={error ? "alert" : "status"} className={error ? "mh-inspector-error" : "mh-inspector-empty"}>{error || children}</p>;
}

function Tree({ context, listing, revision, onFile, depth = 0 }: {
  context: FileContext; listing: RoomFileDirectory; revision: number;
  onFile(file: SelectedFile): void; depth?: number;
}) {
  const [expanded, setExpanded] = useState(new Set<string>());
  function toggle(path: string) {
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }

  return <>
    <ul className="mh-file-tree" data-indent={depth > 0 && depth <= 8} aria-label={listing.path || "根目录"}>
      {listing.entries.map((entry) => {
        const directory = entry.kind === "directory";
        const open = expanded.has(entry.path);
        const FolderIcon = open ? FolderOpen : Folder;
        return <li key={entry.path}>
          <button type="button" className="mh-file-entry" title={entry.path} aria-expanded={directory ? open : undefined}
            onClick={() => directory ? toggle(entry.path) : onFile({ path: entry.path, root: listing.root, project: listing.project })}>
            {directory ? <><ChevronRight className="mh-file-chevron" size={13} aria-hidden="true" />
              <FolderIcon className="mh-file-glyph" data-kind="folder" size={15} aria-hidden="true" /></>
              : <><span className="mh-file-spacer" /><FileGlyph name={entry.name} /></>}
            <span className="mh-file-name">{entry.name}</span>
            {!directory && !entry.previewable && <small>不可预览</small>}
          </button>
          {directory && open && <Directory context={{ ...context, root: listing.root }} path={entry.path}
            revision={revision} onFile={onFile} depth={depth + 1} />}
        </li>;
      })}
    </ul>
    {!listing.entries.length && <FileNotice>没有可浏览的文件</FileNotice>}
    {listing.truncated && <FileNotice>目录过大，仅展示部分条目</FileNotice>}
  </>;
}

function Directory({ context, path, revision, onFile, depth }: {
  context: FileContext; path: string; revision: number; onFile(file: SelectedFile): void; depth: number;
}) {
  const result = useFileData<RoomFileDirectory>(fileUrl(context, { path }), revision);
  return result?.data ? <Tree context={context} listing={result.data} revision={revision} onFile={onFile} depth={depth} />
    : <FileNotice error={result?.error}>读取目录中…</FileNotice>;
}

function FilePreview({ context, file, onBack }: { context: FileContext; file: SelectedFile; onBack(): void }) {
  const [revision, setRevision] = useState(0);
  const back = useRef<HTMLButtonElement>(null);
  const result = useFileData<RoomFileContent>(fileUrl({ ...context, root: file.root, project: file.project ?? context.project }, { path: file.path }, "/files/content"), revision);
  useEffect(() => { back.current?.focus(); }, []);
  const separator = file.root.startsWith("/") ? "/" : "\\";
  const absolute = (file.root.endsWith(separator) ? file.root : file.root + separator) + file.path.replaceAll("/", separator);
  const parts = file.path.split("/");
  const name = parts.pop()!;
  const content = result?.data;
  return <section className="mh-file-pane mh-file-preview" aria-label={`文件预览 ${file.path}`}>
    <header className="mh-file-header">
      <div className="mh-file-toolbar">
        <button type="button" className="mh-file-back" ref={back} onClick={onBack}><ArrowLeft size={15} aria-hidden="true" />返回目录</button>
        <div className="mh-file-actions">
          <CopyPath path={absolute} />
          <RefreshButton label="重新读取文件" onClick={() => setRevision((value) => value + 1)} />
        </div>
      </div>
      <div className="mh-file-breadcrumb" title={absolute} aria-label={file.path}>
        <FileGlyph name={name} />
        {parts.length > 0 && <span>{parts.join(" / ")} / </span>}<strong>{name}</strong>
      </div>
    </header>
    <div className="mh-file-scroll mh-file-preview-body" data-format={content?.format}>
      {content ? content.format === "markdown" ? <MessageMarkdown text={content.text} />
        : <div className="mh-message-markdown"><CodeBlock collapseLong={false}>
          <code className={content.language && `language-${content.language}`}>{content.text}</code>
        </CodeBlock></div>
        : <FileNotice error={result?.error}>读取文件中…</FileNotice>}
    </div>
  </section>;
}

function BrowserPane({ context, hasTask, onSource, projects, onProject }: {
  context: FileContext; hasTask: boolean; onSource(source: RoomFileSource): void;
  projects: WorkspaceProject[]; onProject(project?: string): void;
}) {
  const [input, setInput] = useState("");
  const [selected, setSelected] = useState<SelectedFile>();
  const [revision, setRevision] = useState(0);
  const searchInput = useRef<HTMLInputElement>(null);
  const lastEntry = useRef<HTMLElement | null>(null);
  const returning = useRef(false);
  useEffect(() => {
    if (!selected && returning.current) {
      returning.current = false;
      lastEntry.current?.focus({ preventScroll: true });
    }
  }, [selected]);
  function openFile(file: SelectedFile) {
    lastEntry.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setSelected(file);
  }

  const folder = projects.find(item => item.repoRoot === context.project)?.defaultBranch === "";
  const search = input.trim();
  const directory = useFileData<RoomFileDirectory>(fileUrl(context, { path: "" }), revision);
  const root = directory?.data?.root ?? context.root;
  const matches = useFileData<RoomFileSearch>(search && root ? fileUrl({ ...context, root }, { query: search }) : undefined, revision, 120);
  const searchResult = matches?.data;
  return <div className="mh-file-browser">
    <section className="mh-file-pane" hidden={!!selected} aria-label="文件目录">
      <header className="mh-file-header">
        <div className="mh-file-toolbar">
          {!folder && <div className="mh-file-sources" role="group" aria-label="文件来源">
            <button type="button" aria-pressed={context.source === "repo"} onClick={() => onSource("repo")}>主仓库</button>
            <button type="button" aria-pressed={context.source === "task"} onClick={() => onSource("task")} disabled={!hasTask}>任务工作区</button>
          </div>}
          {context.source === "repo" && projects.length > 1 && <select className="field" aria-label="项目"
            value={context.project ?? ""} onChange={(event) => onProject(event.currentTarget.value || undefined)}>
            <option value="">全部项目（搜索）</option>
            {projects.map((project) => <option key={project.repoRoot} value={project.repoRoot}>{project.name} · {project.repoRoot}</option>)}
          </select>}
          <RefreshButton label="刷新文件树" onClick={() => setRevision((value) => value + 1)} />
        </div>
        {root && <div className="mh-file-root">
          <code title={root}>{root}</code><CopyPath path={root} />
        </div>}
        <div className="mh-file-search">
          <Search size={15} aria-hidden="true" />
          <input ref={searchInput} aria-label="搜索文件名" placeholder="搜索文件名…" value={input}
            maxLength={170} onChange={(event) => setInput(event.currentTarget.value)} />
          {input && <button type="button" className="icon-button" aria-label="清空搜索" title="清空搜索"
            onClick={() => { setInput(""); searchInput.current?.focus(); }}><X size={14} aria-hidden="true" /></button>}
        </div>
      </header>
      <div className="mh-file-scroll" hidden={!!search}>
        {directory?.data ? <Tree context={context} listing={directory.data} revision={revision} onFile={openFile} />
          : <FileNotice error={directory?.error}>读取目录中…</FileNotice>}
      </div>
      {search && <div className="mh-file-scroll">
        {searchResult ? <>
          <ul className="mh-file-tree" aria-label="搜索结果">{(searchResult.hits ?? searchResult.paths.map((path) => ({ project: context.project ?? "", projectName: "", path }))).map(({ project, projectName, path }) => {
            const split = path.lastIndexOf("/");
            const name = path.slice(split + 1);
            const root = project || searchResult.root;
            const label = projectName || projects.find((item) => item.repoRoot === project)?.name || "";
            const parent = project ? project.slice(0, project.lastIndexOf("/")) : "";
            return <li key={project + ":" + path}><button type="button" className="mh-file-entry" title={project + " · " + path}
              onClick={() => openFile({ path, root, project })}>
              <FileGlyph name={name} /><span className="mh-file-name">{name}</span>
              <small className="mh-file-location">{label && parent ? label + " · " + parent : label || path.slice(0, split)}</small>
            </button></li>;
          })}</ul>
          {!(searchResult.hits ?? searchResult.paths).length && <FileNotice>没有匹配的文件</FileNotice>}
          {searchResult.truncated && <FileNotice>仅展示部分匹配项</FileNotice>}
        </> : <FileNotice error={matches?.error ?? directory?.error}>搜索文件中…</FileNotice>}
      </div>}
    </section>
    {selected && <FilePreview context={context} file={selected} onBack={() => {
      returning.current = true;
      setSelected(undefined);
    }} />}
  </div>;
}

export function FileBrowser({ room }: { room: RoomDetail }) {
  const taskRoot = room.taskState.worktreePath;
  const projects = room.projects ?? [];
  const [requestedSource, setSource] = useState<RoomFileSource>(taskRoot ? "task" : "repo");
  const source = requestedSource === "task" && taskRoot ? "task" : "repo";
  const [project, setProject] = useState<string | undefined>(room.projectRoot ?? projects[0]?.repoRoot);
  const root = source === "task" ? taskRoot : undefined;
  return <BrowserPane key={JSON.stringify([room.id, room.workspaceId, source, root, project])}
    context={{ roomId: room.id, source, root, project }} hasTask={!!taskRoot} onSource={setSource}
    projects={projects} onProject={setProject} />;
}
