import { useEffect, useState } from "react";
import type { RoomProposal } from "@myharness/shared";
import { api, errorText, roomPath } from "./api.js";
import type { RoomDetail } from "./types.js";

export function useProposal(room?: RoomDetail) {
  const org = room?.taskState.organization;
  const team = room?.taskState.team;
  const id = room && team && room.hasProposal !== false && !room.archivedAt && !room.taskState.processCheck &&
    !room.hasActiveJob && (!org || org.phase === "done" || org.phase === "neon") ? room.id : undefined;
  const [attempt, setAttempt] = useState(0);
  const [snapshot, setSnapshot] = useState<{ key: string; proposal?: RoomProposal; error?: string }>();
  const [choice, setChoice] = useState<{ eventId: number; branch: string }>();
  const key = JSON.stringify([id, team?.astraRoleId, team?.neonRoleId, room?.taskState.mandateEpoch, room?.events.at(-1)?.id, attempt]);

  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    void api<{ proposal?: RoomProposal }>(roomPath(id) + "/proposal", { signal: controller.signal })
      .then(({ proposal }) => { if (!controller.signal.aborted) setSnapshot({ key, proposal }); })
      .catch(cause => { if (!controller.signal.aborted) setSnapshot({ key, error: errorText(cause) }); });
    return () => controller.abort();
  }, [id, key]);

  const current = snapshot?.key === key ? snapshot : undefined;
  const proposal = current?.proposal;
  const branch = choice && choice.eventId === proposal?.eventId ? choice.branch : proposal?.suggestedBranch;
  return {
    proposal, selected: proposal?.branches.find(item => item.branch === branch),
    select: (eventId: number, branch: string) => setChoice({ eventId, branch }),
    error: current?.error, loading: !!id && !current, reload: () => setAttempt(value => value + 1),
  };
}

export type ProposalView = ReturnType<typeof useProposal>;
