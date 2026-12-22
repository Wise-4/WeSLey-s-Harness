import { Eraser, GripHorizontal, Play, Square, Terminal, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type FormEvent, type PointerEvent, type KeyboardEvent } from "react";
import type { TerminalState } from "@myharness/shared";
import { api, errorText, roomTerminalPath } from "../shared/api.js";
import type { TerminalUpdate } from "../shared/use-room.js";
import "../styles/terminal-drawer.css";

const presets = ["git status", "pnpm typecheck"];
const heightKey = "myharness.terminal.height";
const minHeight = 154;

function clampHeight(height: number) {
  return Math.round(Math.max(minHeight, Math.min(height, window.innerHeight * 0.55)));
}

function readHeight() {
  try { return clampHeight(Number(localStorage.getItem(heightKey)) || 245); }
  catch { return 245; }
}

function readHistory(roomId: string): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem("myharness.terminal.history." + roomId) ?? "[]");
    return Array.isArray(saved) ? saved.filter((entry) => typeof entry === "string") : [];
  } catch { return []; }
}

function saveHeight(height: number) {
  try { localStorage.setItem(heightKey, String(height)); } catch { /* The drawer is still resizable. */ }
}

export default function TerminalDrawer({ roomId, connected, repoPath, worktreePath, update, onClose }: {
  roomId: string; connected: boolean; repoPath?: string; worktreePath?: string; update?: TerminalUpdate; onClose(): void;
}) {
  const [height, setHeight] = useState(readHeight);
  const [state, setState] = useState<TerminalState | null>(null);
  const [command, setCommand] = useState("");
  const [history, setHistory] = useState(() => readHistory(roomId));
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const clearKey = "myharness.terminal.cleared." + roomId;
  const [cleared, setCleared] = useState<{ id: string; position: number } | undefined>(() => {
    try { return JSON.parse(sessionStorage.getItem(clearKey) ?? "null") ?? undefined; }
    catch { return undefined; }
  });
  const applied = useRef(0);
  const operation = useRef<AbortController | undefined>(undefined);
  const resize = useRef<{ y: number; height: number; current: number } | undefined>(undefined);
  const recall = useRef<number | undefined>(undefined);
  const draft = useRef("");
  const input = useRef<HTMLInputElement>(null);
  const output = useRef<HTMLPreElement>(null);
  const following = useRef(true);
  const running = state?.status === "running";
  const currentClear = cleared?.id === state?.id ? cleared : undefined;
  const offset = state?.chunkOffset ?? 0;
  const chunkStart = currentClear ? Math.max(0, currentClear.position - offset) : 0;
  const chunks = state?.chunks.slice(chunkStart) ?? [];
  const source = running ? state.source : worktreePath ? "task" : "repo";
  const cwd = running ? state.cwd : worktreePath ?? repoPath;

  useLayoutEffect(() => {
    if (!connected) applied.current = 0;
  }, [connected]);

  useLayoutEffect(() => {
    if (update && update.seq > applied.current) {
      applied.current = update.seq;
      setState(update.state);
    }
  }, [update]);

  useEffect(() => {
    const controller = new AbortController();
    const seq = applied.current;
    void api<TerminalState | null>(roomTerminalPath(roomId, "state"), { signal: controller.signal })
      .then((value) => { if (!controller.signal.aborted && applied.current === seq) setState(value); })
      .catch((failure: unknown) => { if (!controller.signal.aborted) setError(errorText(failure)); });
    return () => controller.abort();
  }, [roomId, connected]);

  useEffect(() => () => operation.current?.abort(), []);
  useLayoutEffect(() => {
    const view = output.current;
    if (view && following.current) view.scrollTop = view.scrollHeight;
  }, [state, cleared]);
  useLayoutEffect(() => { input.current?.focus(); }, []);

  async function operate(action: "run" | "stop", value = "") {
    if (operation.current || (action === "run" ? !value || running : !running)) return;
    const controller = new AbortController();
    operation.current = controller;
    setPending(true);
    setError("");
    const seq = applied.current;
    try {
      const result = await api<TerminalState | null>(roomTerminalPath(roomId, action), {
        body: action === "run" ? { command: value } : {}, signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (seq === applied.current) setState(result);
      if (action === "run") {
        const next = [value, ...history.filter((prior) => prior !== value)].slice(0, 30);
        setHistory(next);
        try { localStorage.setItem("myharness.terminal.history." + roomId, JSON.stringify(next)); } catch { /* Session history remains available. */ }
        if (command.trim() === value) setCommand("");
        recall.current = undefined;
        following.current = true;
        input.current?.focus();
      }
    } catch (failure) {
      if (!controller.signal.aborted) setError(errorText(failure));
    } finally {
      operation.current = undefined;
      if (!controller.signal.aborted) setPending(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void operate("run", command.trim());
  }

  function navigateHistory(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || !history.length || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
    const position = recall.current;
    if (position === undefined && event.key === "ArrowDown") return;
    event.preventDefault();
    if (position === undefined) draft.current = command;
    const next = (position ?? -1) + (event.key === "ArrowUp" ? 1 : -1);
    recall.current = next < 0 ? undefined : Math.min(next, history.length - 1);
    setCommand(recall.current === undefined ? draft.current : history[recall.current]!);
  }

  function beginResize(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    resize.current = { y: event.clientY, height, current: height };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function moveResize(event: PointerEvent<HTMLDivElement>) {
    if (!resize.current) return;
    resize.current.current = clampHeight(resize.current.height + resize.current.y - event.clientY);
    setHeight(resize.current.current);
  }

  function endResize() {
    if (!resize.current) return;
    saveHeight(resize.current.current);
    resize.current = undefined;
  }

  function resizeWithKeys(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    const next = clampHeight(height + (event.key === "ArrowUp" ? 18 : -18));
    setHeight(next);
    saveHeight(next);
  }

  const status = state?.status === "stopped" ? "已停止" : state?.status === "failed" ? "执行失败"
    : state?.status === "exited" ? `退出码 ${state.exitCode ?? "未知"}` : running ? "运行中" : undefined;

  return <section className="mh-terminal-drawer" aria-label="本地终端" style={{ "--mh-terminal-height": height + "px" } as CSSProperties}>
    <div className="mh-terminal-resize" role="separator" aria-label="调整终端高度" aria-orientation="horizontal"
      aria-valuemin={minHeight} aria-valuenow={height} tabIndex={0} onPointerDown={beginResize} onPointerMove={moveResize}
      onLostPointerCapture={endResize} onKeyDown={resizeWithKeys}>
      <GripHorizontal size={15} aria-hidden="true" />
    </div>
    <header>
      <Terminal size={15} aria-hidden="true" /><strong>终端</strong>
      <span className="mh-terminal-cwd" title={cwd}>{source === "task" ? "任务 Worktree" : "工作目录"}</span>
      {status && <span className="mh-terminal-status" role="status">{status}</span>}
      <div className="mh-terminal-actions">
        <button type="button" className="icon-button" onClick={() => {
          if (!state) return;
          const mark = { id: state.id, position: offset + state.chunks.length };
          setCleared(mark);
          try { sessionStorage.setItem(clearKey, JSON.stringify(mark)); }
          catch { /* Output is still hidden in this drawer. */ }
        }} disabled={!state || running && state.chunkOffset === undefined || !!currentClear && !chunks.length}
          title="清空输出" aria-label="清空输出"><Eraser size={15} aria-hidden="true" /></button>
        {running && <button type="button" className="icon-button" disabled={pending} onClick={() => { void operate("stop"); }}
          title="停止命令" aria-label="停止命令"><Square size={14} aria-hidden="true" /></button>}
        <button type="button" className="icon-button" onClick={onClose} title="收起终端" aria-label="收起终端面板">
          <X size={15} aria-hidden="true" />
        </button>
      </div>
    </header>
    <pre ref={output} className="mh-terminal-output" aria-label="终端输出" tabIndex={0} onScroll={({ currentTarget }) => {
      following.current = currentTarget.scrollHeight - currentTarget.scrollTop - currentTarget.clientHeight < 36;
    }}>
      {state && !currentClear && <span className="mh-terminal-command">$ {state.command}{"\n"}</span>}
      {state?.truncated && !currentClear && <span className="mh-terminal-command">较早输出已截断。{"\n"}</span>}
      {chunks.map(({ stream, text }, index) => <span key={offset + chunkStart + index} data-stream={stream}>{text}</span>)}
      {state?.error && !currentClear && <span data-stream="stderr">{state.error}{"\n"}</span>}
    </pre>
    {error && <p className="mh-terminal-error" role="alert">{error}</p>}
    <form onSubmit={submit}>
      <div className="mh-terminal-presets">
        {presets.map((preset) => <button type="button" key={preset} className="button secondary" disabled={pending || running}
          onClick={() => { void operate("run", preset); }}>{preset}</button>)}
      </div>
      <div className="mh-terminal-entry">
        <input ref={input} className="field" aria-label="终端命令" placeholder="输入命令" value={command} spellCheck={false}
          autoComplete="off" onKeyDown={navigateHistory} onChange={(event) => {
            recall.current = undefined;
            setCommand(event.currentTarget.value);
          }} />
        <button type="submit" className="button primary" disabled={pending || running || !command.trim()}><Play size={13} aria-hidden="true" />运行</button>
      </div>
    </form>
  </section>;
}
