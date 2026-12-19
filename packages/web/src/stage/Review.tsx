import { ArrowUpRight, Check, CircleAlert, HelpCircle, LoaderCircle, ShieldCheck } from "lucide-react";
import { useRef, useState } from "react";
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
  const [error, setError] = useState("");
  const retryId = useRef<string | undefined>(undefined);
  const author = roles.find(role => role.id === review.roleId);
  const resolution = review.resolution;
  const state = room.mainlineView?.reviews?.find(item => item.eventId === review.eventId);
  const checking = !!state?.checking;
  const canRecheck = !!state?.canRecheck;
  const eligible = review.status === "open" && !room.archivedAt && !!room.taskState.team?.astraRoleId &&
    (!resolution || resolution.verdict === "insufficient" && (canRecheck || checking));
  const waiting = pending || checking;
  const canCheck = eligible && !waiting;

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
    } catch (cause) {
      if (cause instanceof ApiError && cause.status >= 400 && cause.status < 500) retryId.current = undefined;
      setError(errorText(cause));
    } finally {
      setPending(false);
    }
  }

  const authorLabel = author?.displayName ?? author?.handle ?? "审查者";
  const label = pending ? "正在提交…" : checking ? "Astra 正在核实…"
    : resolution?.verdict === "insufficient" ? "再次让 Astra 核实" : "让 Astra 核实";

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
    </button> : resolution?.verdict === "insufficient" && !canRecheck && !checking ? <p className="mh-pending-coverage">补充新材料后可手动再次核实。</p>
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
