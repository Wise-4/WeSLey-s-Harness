import { ChevronRight, FileCode2, Folder, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import type { RoomFileContent, RoomFileDirectory, RoomFileSource } from "@myharness/shared";
import { api, errorText, roomPath } from "./api.js";
import { CodeFrame, MessageMarkdown } from "./Chat.js";
import type { RoomDetail } from "./types.js";

function query(source: RoomFileSource, path: string, root?: string) {
  return "?" + new URLSearchParams({ source, path, ...(root !== undefined && { root }) });
}

function Directory({ roomId, source, path, root, onFile, depth = 0 }: {
  roomId: string; source: RoomFileSource; path: string; root?: string; onFile(path: string, root: string): void; depth?: number;
}) {
  const [listing, setListing] = useState<RoomFileDirectory>();
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [expanded, setExpanded] = useState(new Set<string>());
  useEffect(() => {
    const controller = new AbortController();
    setListing(undefined);
    setError("");
    void api<RoomFileDirectory>(roomPath(roomId) + "/files" + query(source, path, root), { signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted) setListing(result); })
      .catch((cause: unknown) => { if (!controller.signal.aborted) setError(errorText(cause)); });
    return () => controller.abort();
  }, [roomId, source, path, root, retry]);

  if (error) return <div className="mh-file-error">
    <p role="alert" className="mh-inspector-error">{error}</p>
    <button type="button" className="button secondary" onClick={() => setRetry(retry + 1)}>重试目录</button>
  </div>;
  if (!listing) return <p role="status" className="mh-inspector-empty">读取目录中…</p>;
  return <>
    {!depth && <p className="mh-file-root" title={listing.root}>{listing.root}</p>}
    <ul className="mh-file-tree" data-flat={depth > 6 || undefined} aria-label={path || "根目录"}>
      {listing.entries.map((entry) => <li key={entry.path}>
        <button type="button" className="mh-file-entry" title={entry.path}
          aria-expanded={entry.kind === "directory" ? expanded.has(entry.path) : undefined}
          disabled={entry.kind === "file" && !entry.previewable}
          onClick={() => {
            if (entry.kind === "file") { onFile(entry.path, listing.root); return; }
            setExpanded((previous) => {
              const next = new Set(previous);
              if (next.has(entry.path)) next.delete(entry.path);
              else next.add(entry.path);
              return next;
            });
          }}>
          {entry.kind === "directory" ? <ChevronRight size={13} aria-hidden="true" /> : <span className="mh-file-spacer" />}
          {entry.kind === "directory" ? <Folder size={15} aria-hidden="true" /> : <FileCode2 size={15} aria-hidden="true" />}
          <span>{entry.name}</span>
          {entry.kind === "file" && !entry.previewable && <small>不可预览</small>}
        </button>
        {entry.kind === "directory" && expanded.has(entry.path) &&
          <Directory roomId={roomId} source={source} root={listing.root} path={entry.path} depth={depth + 1} onFile={onFile} />}
      </li>)}
    </ul>
    {!listing.entries.length && <p className="mh-inspector-empty">没有可浏览的文件。</p>}
    {listing.truncated && <p role="status" className="mh-inspector-empty">目录过大，仅展示部分条目。</p>}
  </>;
}

function FilePreview({ roomId, source, path, root }: { roomId: string; source: RoomFileSource; path: string; root: string }) {
  const [content, setContent] = useState<RoomFileContent>();
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setContent(undefined);
    setError("");
    void api<RoomFileContent>(roomPath(roomId) + "/files/content" + query(source, path, root), { signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted) setContent(result); })
      .catch((cause: unknown) => { if (!controller.signal.aborted) setError(errorText(cause)); });
    return () => controller.abort();
  }, [roomId, source, path, root, retry]);
  return <section className="mh-file-preview" aria-label={`文件预览 ${path}`}>
    <header><strong title={path}>{path}</strong>
      <button type="button" className="icon-button" aria-label="重新读取文件" onClick={() => setRetry(retry + 1)}>
        <RefreshCw size={14} aria-hidden="true" />
      </button>
    </header>
    {error ? <p role="alert" className="mh-inspector-error">{error}</p>
      : content ? content.format === "markdown" ? <MessageMarkdown text={content.text} />
        : <div className="mh-message-markdown"><CodeFrame><code className={`language-${content.language}`}>{content.text}</code></CodeFrame></div>
        : <p role="status" className="mh-inspector-empty">读取文件中…</p>}
  </section>;
}

function FileTree({ roomId, source, root }: { roomId: string; source: RoomFileSource; root?: string }) {
  const [selected, setSelected] = useState<{ path: string; root: string }>();
  return <>
    <Directory roomId={roomId} source={source} path="" root={root} onFile={(path, fileRoot) => setSelected({ path, root: fileRoot })} />
    {selected && <FilePreview key={`${selected.root}:${selected.path}`} roomId={roomId} source={source} {...selected} />}
  </>;
}

export function FileBrowser({ room }: { room: RoomDetail }) {
  const [requestedSource, setSource] = useState<RoomFileSource>(room.taskState.worktreePath ? "task" : "repo");
  const [revision, setRevision] = useState(0);
  const source = requestedSource === "task" && !room.taskState.worktreePath ? "repo" : requestedSource;
  const root = source === "task" ? room.taskState.worktreePath : undefined;
  return <div className="mh-file-browser">
    <div className="mh-file-toolbar">
      <label>文件来源 <select aria-label="文件来源" value={source} onChange={(event) => setSource(event.target.value as RoomFileSource)}>
        <option value="repo">注册仓库</option>
        <option value="task" disabled={!room.taskState.worktreePath}>任务工作区</option>
      </select></label>
      <button type="button" className="icon-button" aria-label="刷新文件树" onClick={() => setRevision(revision + 1)}>
        <RefreshCw size={15} aria-hidden="true" />
      </button>
    </div>
    <FileTree key={`${room.id}:${room.workspaceId}:${source}:${root ?? ""}:${revision}`} roomId={room.id} source={source} root={root} />
  </div>;
}
