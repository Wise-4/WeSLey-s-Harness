import type { HandoffReceipt, HandoffView, LiveTurn, RoomEvent } from "@myharness/shared";
import { useContext, useEffect, useState } from "react";
import { HandoffActions } from "../chat/Answer.js";
import { api, ApiError, errorText, roomPath } from "../shared/api.js";
import { TaskNote, taskChanges } from "../memory/TaskNote.js";

function sameSources(view: HandoffView, receipt: HandoffReceipt) {
  return view.kind === receipt.kind && view.cases.length === receipt.sourceEventIds.length &&
    view.cases.every((item, i) => item.sourceEventId === receipt.sourceEventIds[i]);
}

type Preview = { turnId: string; receipt: NonNullable<LiveTurn["handoff"]> };
type Reply = { reply: RoomEvent; receipt: HandoffReceipt };

// 共用一个懒加载入口，生成结束时不经第二次 Suspense。
export default function Handoff(props: Preview | Reply) {
  return "reply" in props ? <ReplyHandoff {...props} /> : <LiveHandoff {...props} />;
}

function LiveHandoff({ turnId, receipt }: Preview) {
  const { roomId, previews } = useContext(HandoffActions)!;
  const { preparedEventId } = receipt;
  const [view, setView] = useState<HandoffView>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    function clear() {
      controller.abort();
      previews.delete(turnId);
    }
    // 每条准备记录只读取一次。折叠与流式更新保留同一实例，切房、停止、结束时立即释放。
    for (const id of receipt.sourceEventIds) taskChanges.addEventListener(String(id), () => {
      clear();
      setView(undefined);
    }, { signal });
    void api<HandoffView>(roomPath(roomId) + "/handoff?preparedId=" + preparedEventId, { signal })
      .then(value => {
        if (signal.aborted || value.kind === "stale") return;
        previews.set(turnId, value);
        setView(value);
      }).catch(() => { /* 快速结束时预览可能已失效，正式回执会独立复核。 */ });
    return clear;
  }, [roomId, turnId, preparedEventId, previews]);
  if (!view || !sameSources(view, receipt)) return null;
  return <section className="mh-handoff" aria-label="接手预览" data-preview-turn={turnId}>
    <p>{view.kind === "missing" ? "暂未找到匹配的历史任务" : view.kind === "ambiguous"
      ? "找到多项历史任务 · 答复后可选择" : "只读接手 · 上次记录"}</p>
    {view.cases.map(item => <TaskNote key={item.sourceEventId} item={item} />)}
  </section>;
}

function ReplyHandoff({ reply, receipt }: Reply) {
  const { astraId, blocked, onOpen, onSend, selections, holdPosition, previews } = useContext(HandoffActions)!;
  // 同一回合、同一组来源才可沿用屏幕上已有的内容，避免正式回执返回前卡片塌缩。
  const [view, setView] = useState<HandoffView | undefined>(() => {
    const { turnId } = reply.payload as { turnId?: string };
    const live = turnId && previews.get(turnId);
    if (live && sameSources(live, receipt)) return live;
  });
  const [reload, setReload] = useState(0);
  const [error, setError] = useState("");
  const [pending, setPending] = useState<number>();
  const [sent, setSent] = useState<number>();
  const selected = selections.get(reply.id) ?? sent;
  const missing = receipt.kind === "missing";
  const changedLead = reply.actorId !== astraId;

  useEffect(() => {
    const refresh = () => {
      setView(undefined);
      setError("");
      setReload(value => value + 1);
    };
    for (const id of receipt.sourceEventIds) taskChanges.addEventListener(String(id), refresh);
    return () => {
      for (const id of receipt.sourceEventIds) taskChanges.removeEventListener(String(id), refresh);
    };
  }, [receipt]);

  useEffect(() => {
    if (missing || changedLead) return;
    const controller = new AbortController();
    const { signal } = controller;
    void api<HandoffView>(roomPath(reply.roomId) + "/handoff?replyId=" + reply.id, { signal })
      .then(value => { if (!signal.aborted) setView(value); })
      .catch(cause => {
        if (signal.aborted) return;
        if (cause instanceof ApiError && (cause.status === 404 || cause.status === 409)) setView({ kind: "stale", cases: [] });
        else {
          setView(undefined);
          setError(errorText(cause));
        }
      });
    return () => controller.abort();
  }, [reply.roomId, reply.id, missing, changedLead, reload]);

  async function choose(sourceEventId: number) {
    if (!onSend || blocked || pending || selected) return;
    setPending(sourceEventId);
    setError("");
    // 单独发送，不读取输入框里的收件人、引用、附件或执行授权。
    try {
      await onSend({ text: "只读接手我选中的任务", recipientRoleId: reply.actorId, requestId: "handoff-" + reply.id + "-" + sourceEventId,
        handoff: { replyEventId: reply.id, sourceEventId } });
      setSent(sourceEventId);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) setView({ kind: "stale", cases: [] });
      else setError(errorText(cause));
    } finally {
      setPending(undefined);
    }
  }

  const ambiguous = view?.kind === "ambiguous";
  return <section className="mh-handoff" aria-label="任务接手" data-handoff-reply={reply.id}>
    {changedLead ? <p>本房间的 Astra 已更换，请重新询问。</p>
      : missing || view?.kind === "missing" ? <p>没有找到可接手的任务。可以补充房间名或任务关键词。</p>
      : view?.kind === "stale" ? <p>接手记录已过期，请重新询问 Astra。</p>
      : view ? <>
        <p>{ambiguous ? selected ? "已选来源" : "想继续哪一项？仅发送只读请求。" : "只读接手 · 执行需另行确认"}</p>
        {view.cases.map(item => <TaskNote key={item.sourceEventId} item={item} onOpen={onOpen} onExpand={holdPosition}>
          {ambiguous && <button type="button" className="mh-note-action" disabled={!!(blocked || pending || selected)}
            aria-label={"只读接手 " + item.goal} onClick={() => void choose(item.sourceEventId)}>
            {pending === item.sourceEventId ? "发送中…" : selected === item.sourceEventId ? "已发送" : "只读接手"}
          </button>}
        </TaskNote>)}
        {ambiguous && !pending && !selected && blocked && <small>{blocked}</small>}
        {selected && <small role="status">已请 Astra 只读接手，未授权执行。</small>}
      </> : !error && <p role="status">正在核对接手记录…</p>}
    {error && <p role="alert">{error} {!view && <button type="button" className="mh-note-link" onClick={() => {
      setError(""); setReload(value => value + 1);
    }}>重试</button>}</p>}
  </section>;
}
