import { useEffect, useState } from "react";
import type { TaskMemory } from "@myharness/shared";
import { api, ApiError, errorText } from "../shared/api.js";
import type { MemorySource } from "../shared/types.js";
import { TaskNote, taskChanges } from "./TaskNote.js";

interface CasePage { cases: TaskMemory[]; beforeId?: number }

export function WorkExperience({ workspaceId, disabled, onOpen }: {
  workspaceId: string; disabled: boolean; onOpen(hit: MemorySource): void;
}) {
  const [page, setPage] = useState<CasePage>();
  const [query, setQuery] = useState<{ beforeId?: number }>({});
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState<number>();
  const [archiveView, setArchiveView] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    const { beforeId } = query;
    const params = new URLSearchParams({ workspaceId, limit: beforeId ? "6" : "2", archive: archiveView ? "archived" : "active" });
    if (beforeId) params.set("beforeId", String(beforeId));
    setLoading(true);
    setError("");
    void api<CasePage>("/memory/cases?" + params, { signal: controller.signal })
      .then(value => {
        if (!controller.signal.aborted) setPage(current => beforeId && current
          ? { ...value, cases: current.cases.concat(value.cases) } : value);
      })
      .catch(cause => {
        if (controller.signal.aborted) return;
        if (cause instanceof ApiError && cause.status === 404) setPage({ cases: [] });
        else setError(errorText(cause));
      }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [workspaceId, query, archiveView]);

  async function toggle(item: TaskMemory) {
    const excluded = !item.excluded;
    setPending(item.sourceEventId);
    setNotice("");
    setError("");
    try {
      await api("/memory/cases/" + item.sourceEventId, { body: { roomId: item.roomId, excluded } });
      setPage(current => current && { ...current, cases: current.cases.map(row =>
        row.sourceEventId === item.sourceEventId ? { ...row, excluded } : row) });
      setNotice(excluded ? "已从接手候选中排除，原件保留。" : "已恢复为接手候选。");
      taskChanges.dispatchEvent(new Event(String(item.sourceEventId)));
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) {
        setNotice("来源记录已变化，请核对最新内容。");
        setQuery({});
      } else setError(errorText(cause));
    } finally {
      setPending(undefined);
    }
  }

  return <section aria-label="工作经验" className="mh-work-experience">
    <h3>工作经验 <small>本项目</small>
      <button type="button" className="mh-memory-link" aria-pressed={archiveView}
        onClick={() => { setArchiveView(!archiveView); setQuery({}); }}>
        {archiveView ? "返回在用经验" : "查看已归档经验"}
      </button>
    </h3>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {!error && !page?.cases.length && <p className="mh-memory-status">{page ? "暂时没有工作经验。" : "正在读取工作经验…"}</p>}
    {page?.cases.map(item => <TaskNote key={item.sourceEventId} item={item} onOpen={onOpen}>
      {item.archived ? <small>恢复来源房间后可更改</small>
        : <button type="button" className="mh-note-action" disabled={disabled || !!pending || loading}
          onClick={() => void toggle(item)}>{pending === item.sourceEventId ? "更新中…" : item.excluded ? "恢复接手" : "排除接手"}</button>}
    </TaskNote>)}
    {page?.beforeId && <button type="button" className="mh-memory-link" disabled={loading || !!pending}
      onClick={() => setQuery({ beforeId: page.beforeId })}>{loading ? "正在读取…" : "查看更多工作经验"}</button>}
  </section>;
}
