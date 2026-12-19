import type { AgentToolActivity, DeniedTool, WorkerExperience } from "@myharness/shared";
import type { RoomRecord, Store } from "../storage/store.js";
import type { MemoryProfiles } from "../storage/memory-profiles.js";
import type { DispatchReceipt, McpBridgeContract, OrganizationAction, WorkerExperienceInput } from "./mcp-actions.js";
import type { turnMemory } from "./turn-memory.js";
import { recoveryReports, type TurnContext, type TurnOptions } from "./turn-session.js";
import type { Job } from "./turn-types.js";

export class TurnToolState {
  prompting = false;
  dispatched?: OrganizationAction["type"];
  dispatchPending?: Promise<DispatchReceipt>;
  effectStarted = false;
  lastToolFailed = false;
  auditReminder = false;
  recovery?: { reason: "tool_denied" | "tools_failed"; firstStopReason: string };
  readonly deniedTools = new Map<string, DeniedTool>();
  readonly toolStatuses = new Map<string, AgentToolActivity["status"]>();
  readonly deniedCallIds = new Set<string>();

  settledTools(): boolean {
    return this.toolStatuses.size > 0 &&
      [...this.toolStatuses.values()].every(status => status === "failed" || status === "completed");
  }

  statuses(): AgentToolActivity["status"][] {
    return [...this.toolStatuses.values()];
  }

  allCompleted(): boolean {
    return this.toolStatuses.size > 0 && [...this.toolStatuses.values()].every(status => status === "completed");
  }

  hasPendingDispatch(): boolean {
    return this.dispatched !== undefined || this.dispatchPending !== undefined;
  }

  toolsFailed(): boolean {
    return this.toolStatuses.size > 0 && [...this.toolStatuses.values()].every(status => status === "failed");
  }

  observeTool(toolUpdate: AgentToolActivity, mode: "readonly" | "edit"): void {
    if (toolUpdate.status || !this.toolStatuses.has(toolUpdate.id)) {
      this.toolStatuses.set(toolUpdate.id, toolUpdate.status);
      this.lastToolFailed = toolUpdate.status === "failed";
      // A host may run its tools without asking the ACP client for permission.
      if (mode === "edit" && toolUpdate.category !== "read" && toolUpdate.status &&
        toolUpdate.status !== "pending" && (toolUpdate.status === "completed" || !this.deniedCallIds.has(toolUpdate.id))) {
        this.effectStarted = true;
      }
      if (mode === "readonly" && toolUpdate.category === "edit" && toolUpdate.status === "completed") this.effectStarted = true;
    }
  }

  deny(callId: string, label: string): void {
    this.deniedCallIds.add(callId);
    this.lastToolFailed = true;
    this.toolStatuses.set(callId, "failed");
    this.deniedTools.set(label, { label });
  }

  async dispatch(action: OrganizationAction, context: TurnDispatchContext): Promise<DispatchReceipt> {
    const current = context.currentToolTurn();
    if (this.dispatched || this.dispatchPending) throw new Error("This turn has already dispatched an action");
    const onAction = context.options.onAction;
    if (!onAction) throw new Error("No orchestration action is available");
    context.checkHandoff(action);
    if (action.type === "report" && action.reviewResolution && !context.options.reviewBinding) {
      throw new Error("report.reviewResolution is only available in a directed review turn");
    }
    if (context.options.reviewBinding && (action.type !== "report" || !action.reviewResolution ||
        action.proposalReview || action.conditionCheck)) {
      throw new Error("A directed review turn only accepts report.reviewResolution");
    }
    const ids = action.type === "report" ? [
      ...action.evidenceEventIds ?? [], ...action.proposalReview?.evidenceEventIds ?? [],
      ...action.reviewResolution?.evidenceEventIds ?? [], ...action.conditionCheck?.evidenceEventIds ?? [],
      ...(action.proposalReview ? [action.proposalReview.proposalEventId] : []),
    ] : action.type === "propose_work" ? [...action.sourceEventIds ?? [], ...(action.basedOnEventId ? [action.basedOnEventId] : [])] : undefined;
    if (action.type === "assign_workers" && (current.taskState.organization?.materialEventIds?.at(-1) ?? 0) > context.memoryThrough) {
      throw new Error("派工前收到新的补充材料，请先核对最新要求。");
    }
    const liveEvidence = action.type === "report" ? action.conditionCheck?.evidenceEventIds : undefined;
    if (ids?.some(id => {
      const source = context.store.roomEvents.getEvent(context.turnRoom.workspaceId,id);
      return id > context.memoryThrough && !liveEvidence?.includes(id) || source?.roomId !== context.turnRoom.id || context.store.memory.withdrawnMessage(source) ||
        (source.payload as {externalHistory?:boolean})?.externalHistory;
    })) throw new Error("Result evidence must reference an existing visible event in this room");
    if (this.auditReminder && action.type !== "submit_audit" && action.type !== "escalate_functional") throw new Error("Only the pending audit may be submitted");
    if (this.recovery && !recoveryReports.has(action.type)) throw new Error("Tool recovery can only report existing evidence");
    this.effectStarted = true;
    this.dispatchPending = Promise.resolve(onAction(action, context.currentToolTurn));
    try {
      const receipt = await this.dispatchPending;
      this.dispatched = action.type;
      return receipt;
    } finally {
      this.dispatchPending = undefined;
    }
  }
}

export interface TurnDispatchContext {
  store: Store;
  turnRoom: RoomRecord;
  options: TurnOptions;
  memoryThrough: number;
  checkHandoff: (value: unknown) => void;
  currentToolTurn: () => RoomRecord;
}

export interface TurnMcpContext {
  store: Store;
  roomState: TurnContext;
  turnRoom: RoomRecord;
  memoryProfiles: MemoryProfiles;
  job: Job;
  roleId: string;
  mode: "readonly" | "edit";
  options: TurnOptions;
  lead: boolean;
  memoryTurn: ReturnType<typeof turnMemory>["turn"];
  memoryTools: ReturnType<typeof turnMemory>["tools"];
  checkHandoff: (value: unknown) => void;
  toolState: TurnToolState;
  currentToolTurn: () => RoomRecord;
}

export function bindTurnMcp(context: TurnMcpContext, mcp: McpBridgeContract, http: boolean, uniqueName: boolean) {
  const { store, roomState, turnRoom, memoryProfiles, job, roleId, mode, options, lead, memoryTurn, memoryTools,
    checkHandoff, toolState, currentToolTurn } = context;
  return mcp.bind({
    actions: options.actions ?? [],
    dispatch: action => toolState.dispatch(action, {
      store, turnRoom, options, memoryThrough: memoryTurn.through, checkHandoff, currentToolTurn,
    }),
    ...memoryTools,
    upsertMemoryEntry: (entry) => {
      const current = currentToolTurn();
      if (options.checkout === "private") throw new Error("An inspection checkout cannot publish project memory");
      if (mode === "readonly") throw new Error("Read-only turns cannot change memory");
      checkHandoff(entry);
      if (entry.provenance && (entry.provenance.sourceEventId > memoryTurn.through ||
          (entry.provenance.kind === "explicit" && entry.provenance.sourceEventId !== job.sourceEventId))) {
        throw new Error("Cite the current operator request or verified evidence available on this turn");
      }
      if (entry.target === "preference") {
        const team = current.taskState.team;
        const allowed = team && lead && options.personalDialogue && !options.instanceId;
        if (!allowed) throw new Error("Only a room lead in conversation with the operator may update global preferences");
      }
      if (toolState.recovery) throw new Error("Tool recovery cannot change memory");
      toolState.effectStarted = true;
      const { event, ...receipt } = memoryProfiles.upsert(current, roleId, entry);
      if (event) roomState.emit(current.id, "event.appended", event);
      return receipt;
    },
    saveWorkerExperience: options.astraRouting && ((input: WorkerExperienceInput): WorkerExperience => {
      currentToolTurn();
      checkHandoff(input);
      if (toolState.recovery) throw new Error("Tool recovery cannot change worker experience");
      toolState.effectStarted = true;
      return options.astraRouting!.saveExperience(input);
    }),
  }, http, uniqueName);
}
