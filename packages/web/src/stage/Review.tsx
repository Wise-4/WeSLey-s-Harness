import { ArrowUpRight, Check, CircleAlert, HelpCircle, LoaderCircle, ShieldCheck } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { MainlineReview, RoleProfile } from "@myharness/shared";
import { ApiError, errorText } from "../shared/api.js";
import type { MessageDraft, RoomDetail } from "../shared/types.js";

interface ReviewProps {
  room: RoomDetail;
  roles: RoleProfile[];
  proposal: { eventId: number; version: number; selectedOptionId?: string };
  reviews: MainlineReview[];
  onSend(draft: MessageDraft): Promise<void>;
  onLocateEvent(id: number): void;
}

const verdictLabels = { agree: "同意", disagree: "异议", uncertain: "存疑" } as const;
const resolutionLabels = { adopt: "已采纳", reject: "已驳回", insufficient: "证据不足" } as const;

function reviewRequest(room: RoomDetail, reviewEventId: number, requestId?: string) {
  return room.events.filter(event => event.kind === "human_message" &&
    (event.payload as { reviewEventId?: number; requestId?: string } | undefined)?.reviewEventId === reviewEventId &&
    (requestId === undefined || (event.payload as { requestId?: string }).requestId === requestId)).at(-1);
}

function requestEnded(room: RoomDetail, requestId: number, reviewEventId: number): boolean {
  return room.events.some(event => event.id > requestId && (
    event.kind === "agent_message" && (event.payload as { requestEventId?: number } | undefined)?.requestEventId === requestId ||
    event.kind === "work_audit" && (event.payload as { stage?: string; reviewEventId?: number } | undefined)?.stage === "review_resolution" &&
      (event.payload as { reviewEventId?: number }).reviewEventId === reviewEventId ||
    event.kind === "stopped" && (event.payload as { requestEventId?: number } | undefined)?.requestEventId === requestId ||
    event.kind === "paused" && (event.payload as { sideDiscussion?: boolean } | undefined)?.sideDiscussion
  ));
}

function hasNewMaterial(room: RoomDetail, afterId: number, proposalEventId: number): boolean {
  const taskSourceEventId = room.taskState.taskSourceEventId;
  const bound = (event: RoomDetail["events"][number]) => {
    const payload = event.payload as { proposalEventId?: number; taskSourceEventId?: number; requestEventId?: number } | undefined;
    return payload?.proposalEventId === proposalEventId ||
      taskSourceEventId !== undefined && (payload?.taskSourceEventId === taskSourceEventId || payload?.requestEventId === taskSourceEventId);
  };
  return room.events.some(event => {
    if (event.id <= afterId) return false;
    if (["test_result", "technical_result", "commit_created"].includes(event.kind)) return bound(event);
    if (event.kind === "work_audit") {
      const stage = (event.payload as { stage?: string } | undefined)?.stage;
      return stage !== "proposal_review" && stage !== "review_resolution" && bound(event);
    }
    if (event.kind === "human_message") {
      const payload = event.payload as { reviewEventId?: number; attachments?: unknown[]; fileReferences?: unknown[]; sourceEventIds?: number[]; mode?: string } | undefined;
      if (payload?.reviewEventId !== undefined) return false;
      return !!payload?.attachments?.length || !!payload?.fileReferences?.length || !!payload?.sourceEventIds?.length || payload?.mode === "supplement";
    }
    return false;
  });
}

function EvidenceLinks({ ids, onLocateEvent }: { ids: number[]; onLocateEvent(id: number): void }) {
  if (!ids.length) return null;
  return <div className="mh-progress-heading" aria-label="复核证据">
    {ids.map(id => <button type="button" className="mh-progress-link" key={id} aria-label={`查看证据 #${id}`}
      onClick={() => onLocateEvent(id)}>
      证据 #{id}<ArrowUpRight size={12} aria-hidden="true" />
    </button>)}
  </div>;
}

function ReviewItem({ review, proposal, room, roles, onSend, onLocateEvent }: ReviewProps & { review: MainlineReview }) {
  const [pending, setPending] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [submittedRequestId, setSubmittedRequestId] = useState<string | undefined>(undefined);
  const [error, setError] = useState("");
  const retryId = useRef<string | undefined>(undefined);
  const author = roles.find(role => role.id === review.roleId);
  const resolution = review.resolution;
  const latestRequest = reviewRequest(room, review.eventId);
  const submittedRequest = submittedRequestId ? reviewRequest(room, review.eventId, submittedRequestId) : undefined;
  const ended = latestRequest ? requestEnded(room, latestRequest.id, review.eventId) || !room.hasActiveJob : false;
  const resolutionIsCurrent = !!resolution && (!latestRequest || resolution.eventId > latestRequest.id);
  const active = !!latestRequest && !ended && !resolutionIsCurrent && room.hasActiveJob;
  const canRecheck = resolution?.verdict === "insufficient" && hasNewMaterial(room, resolution.eventId, proposal.eventId);
  const eligible = review.status === "open" && !room.archivedAt && !!room.taskState.team?.astraRoleId &&
    (!resolution || canRecheck);
  const canCheck = eligible && !pending && !submitted && !active;

  useEffect(() => {
    if (!submitted) return;
    if (submittedRequest) {
      if (requestEnded(room, submittedRequest.id, review.eventId) || !room.hasActiveJob) {
        setSubmitted(false);
        setSubmittedRequestId(undefined);
      }
      return;
    }
    if (room.hasActiveJob || (room.queue?.length ?? 0) > 0) return;
    const timer = setTimeout(() => { setSubmitted(false); setSubmittedRequestId(undefined); }, 2000);
    return () => clearTimeout(timer);
  }, [submitted, submittedRequest?.id, room.hasActiveJob, room.queue?.length, room.events.length, review.eventId]);

  async function check() {
    if (!canCheck) return;
    const requestId = retryId.current ?? `review:${crypto.randomUUID()}`;
    retryId.current = requestId;
    setPending(true);
    setError("");
    try {
      await onSend({
        text: "让 Astra 核实这条复核意见。",
        requestId,
        reviewEventId: review.eventId,
        proposalRef: { eventId: proposal.eventId, version: proposal.version,
          ...(proposal.selectedOptionId && { selectedOptionId: proposal.selectedOptionId }) },
      });
      retryId.current = undefined;
      setSubmittedRequestId(requestId);
      setSubmitted(true);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status >= 400 && cause.status < 500) retryId.current = undefined;
      setError(errorText(cause));
    } finally {
      setPending(false);
    }
  }

  const waiting = pending || active || submitted;
  const authorLabel = author?.displayName ?? author?.handle ?? "审查者";
  const label = pending ? "正在提交…" : active ? "Astra 正在核实…" : submitted ? "已提交，等待 Astra"
    : resolution?.verdict === "insufficient" ? "再次让 Astra 核实" : ended ? "重试核实" : "让 Astra 核实";

  return <article className="mh-review" aria-label={`复核意见 #${review.eventId}`}>
    <header className="mh-progress-heading">
      <ShieldCheck size={15} aria-hidden="true" />
      <strong>{authorLabel} · {verdictLabels[review.verdict]}</strong>
      <button type="button" className="mh-progress-link"
        aria-label={`查看复核意见 #${review.eventId}：${authorLabel} · ${verdictLabels[review.verdict]}`}
        onClick={() => onLocateEvent(review.eventId)}>
        查看复核意见<ArrowUpRight size={13} aria-hidden="true" />
      </button>
    </header>
    {!!review.differences.length && <p>{review.differences.join("；")}</p>}
    {review.impact && <small>影响：{review.impact}</small>}
    <EvidenceLinks ids={review.evidenceEventIds} onLocateEvent={onLocateEvent} />
    {resolution && <div role="status" aria-live="polite">
      <div className="mh-progress-heading">
        {resolution.verdict === "adopt" ? <Check size={15} aria-hidden="true" />
          : resolution.verdict === "reject" ? <CircleAlert size={15} aria-hidden="true" />
            : <HelpCircle size={15} aria-hidden="true" />}
        <strong>Astra 核实：{resolutionLabels[resolution.verdict]}</strong>
        <button type="button" className="mh-progress-link" aria-label={`查看核实结果 #${resolution.eventId}`}
          onClick={() => onLocateEvent(resolution.eventId)}>
          查看核实结果<ArrowUpRight size={13} aria-hidden="true" />
        </button>
      </div>
      <p>{resolution.summary}</p>
      {resolution.impact && <small>影响：{resolution.impact}</small>}
      <EvidenceLinks ids={resolution.evidenceEventIds} onLocateEvent={onLocateEvent} />
    </div>}
    {eligible ? <button type="button" className="button secondary" disabled={!canCheck || waiting}
      aria-busy={waiting || undefined} onClick={() => { void check(); }}>
      {waiting ? <LoaderCircle size={14} aria-hidden="true" /> : <ShieldCheck size={14} aria-hidden="true" />}
      {label}
    </button> : resolution?.verdict === "insufficient" && !canRecheck ? <p className="mh-pending-coverage">补充新材料后可手动再次核实。</p>
      : !resolution && review.status === "open" && !room.archivedAt && !room.taskState.team?.astraRoleId
        ? <p className="mh-pending-coverage">当前无法发起核实。</p> : null}
    {error && <p role="alert" className="mh-inspector-error">{error}</p>}
  </article>;
}

export function Review(props: ReviewProps) {
  return <section className="mh-review-list" aria-label="复核意见">
    {props.reviews.map(review => <ReviewItem key={review.eventId} {...props} review={review} />)}
  </section>;
}
