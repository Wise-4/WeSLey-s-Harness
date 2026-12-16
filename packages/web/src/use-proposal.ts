import { useEffect, useState } from "react";
import { branchNameIssue, type ProposalApproval, type RoomProposal } from "@myharness/shared";
import { api, errorText, roomPath } from "./api.js";
import type { RoomDetail } from "./types.js";

export function useProposal(room?: RoomDetail) {
  const org = room?.taskState.organization;
  const team = room?.taskState.team;
  const id = room && team && room.hasProposal !== false && !room.archivedAt && !room.taskState.processCheck &&
    !room.hasActiveJob && (!org || org.phase === "done" || org.phase === "neon") ? room.id : undefined;
  const [attempt, setAttempt] = useState(0);
  const [snapshot, setSnapshot] = useState<{ key: string; proposal?: RoomProposal; error?: string }>();
  const [drafts, setDrafts] = useState<Record<string, { eventId: number; create: boolean; branch?: string; name: string; confirmed?: string }>>({});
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
  const prior = id && drafts[id];
  const draft = prior && prior.eventId === proposal?.eventId ? prior : undefined;
  const create = draft?.create ?? !!proposal?.newBranch;
  const name = draft?.name ?? proposal?.newBranch ?? "";
  const options = (create ? proposal?.bases ?? proposal?.branches : proposal?.branches) ?? [];
  const branch = draft?.branch ?? (create ? proposal?.baseBranch ?? proposal?.suggestedBranch : proposal?.suggestedBranch);
  const source = options.find(item => item.branch === branch);
  const issue = create && (branchNameIssue(name) || options.some(item => item.branch === name ||
    item.branch.startsWith(name + "/") || name.startsWith(item.branch + "/")) && "分支已存在或路径冲突，请改名或选择已有分支。");
  const warning = !create && proposal?.newBranch ? "将改为合入已有分支，请核对目标。" :
    create && proposal?.baseBranch && branch !== proposal.baseBranch ? "本次起点与原方案不同，请核对基线。" : undefined;
  const confirmation = JSON.stringify([branch,source?.head,create]);
  const checked = draft?.confirmed === confirmation;
  const selected: Omit<ProposalApproval,"eventId"> | undefined = source && !issue && (!warning || checked) ? { ...source,
    ...(create ? {newBranch:name} : proposal?.newBranch ? {useExisting:true as const} : {}) } : undefined;
  function update(changes: Partial<Pick<typeof drafts[string],"create"|"name"|"confirmed"|"branch">>) {
    if (id && proposal) setDrafts(previous => ({...previous, [id]:{
      eventId:proposal.eventId, create, name, branch, ...changes,
    }}));
  }
  return {
    proposal, selected, source, options, name, create, issue, warning, checked,
    confirm: (value: boolean) => update({confirmed:value ? confirmation : undefined}),
    setCreate: (value:boolean) => update({create:value, branch:undefined}),
    setName: (value:string) => update({name:value}),
    reset: () => update({branch:undefined,name:proposal?.newBranch ?? "",create:!!proposal?.newBranch}),
    select: (value: string) => update({branch:value}),
    error: current?.error, loading: !!id && !current, reload: () => setAttempt(value => value + 1),
  };
}

export type ProposalView = ReturnType<typeof useProposal>;
