import type { AttentionLevel, RoomActivityUpdate, RoomEvent, RoomRecord } from "@myharness/shared";

const expectedPauses = new Set(["Stopped by operator", "Turn stopped by operator", "Turn restored", "Daemon is shutting down"]);

export interface AttentionDecision {
  notice?: RoomActivityUpdate["notice"];
  attention: AttentionLevel;
  openedProposalEventId?: number;
}

export class AttentionRouter {
  route(room: RoomRecord, event?: RoomEvent): AttentionDecision {
    const notice = this.notice(room, event);
    const proposal = room.taskState.mainline?.proposal;
    const opensProposal = (event?.kind === "agent_message" || event?.kind === "work_proposed") &&
      proposal?.status === "open" && proposal.eventId === event.id;
    return { ...(notice && { notice }), attention: this.attention(room, event, notice), ...(opensProposal && { openedProposalEventId: event.id }) };
  }

  private notice(room: RoomRecord, event?: RoomEvent): RoomActivityUpdate["notice"] {
    switch (event?.kind) {
      case "decision_requested": return "approval";
      case "briefing":
        return room.taskState.organization?.evidence && room.taskState.finalCommitSha ? "delivery" : "completed";
      case "quota_exhausted": return "failure";
      case "agent_message": {
        const turn = event.payload as { sideDiscussion?: boolean; stopReason?: string } | undefined;
        if (turn?.sideDiscussion && turn.stopReason === "end_turn") return "reply";
        break;
      }
      case "paused":
        if ((event.payload as { sideDiscussion?: boolean } | undefined)?.sideDiscussion) return "reply_failed";
        if ((room.status === "paused" || room.status === "needs_check") && !expectedPauses.has(event.contentText ?? "")) return "failure";
    }
  }

  private attention(room: RoomRecord, event: RoomEvent | undefined, notice: RoomActivityUpdate["notice"]): AttentionLevel {
    if (notice === "approval" || notice === "failure" || notice === "reply_failed" ||
        room.status === "needs_check" || room.status === "awaiting_approval" || room.status === "interrupted_on_restart" ||
        !!room.taskState.organization?.decision ||
        room.taskState.mainline?.proposal?.status === "open" ||
        room.taskState.mainline?.pendingConditional?.status === "blocked") return "P0";
    if (notice === "delivery" || notice === "completed" || event?.kind === "briefing") return "P1";
    return "P2";
  }
}
