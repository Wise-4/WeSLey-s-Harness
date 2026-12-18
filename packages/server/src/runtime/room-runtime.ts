import { createHash, randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { delegationIntent, type Delegation, dialogueText, parseWorkIntent, requestsReadOnly,
  extractProposalOptions, proposalOptionDetail, resolveProposalOption, activeMainlineConstraints,
  findDiffAnchor, formatDiffReview, hasExplicitRecipient, parsePatch, resolveMessageRoutePreview,
  type DecisionCard, type DecisionInput, type RoomProposal, type RoomConversation, type RoomDisplayState, type RoomResumeInput,
  type RoomConversationRouting, type DeleteResult, type DiffReviewNote, type MessageMedia, type OrganizationState,
  type PreviousProcessAcknowledgement, type RoleProfile, type RoomStatus, type RoomUpdateInput, type RoomFileReference,
  type RoomQueueItem, type StopTurnResult, type TaskState, type RoomStateChanged, type WorkspaceSettingsUpdate, type WsEnvelope,
  type RoomMainline, type WorkIntent } from "@myharness/shared";
import type { WorkspaceProject } from "@myharness/shared";
import { AcpConfigurationError, AcpProviderError } from "../acp/acp-client.js";
import { diff, GitConflictError, inspectRepository } from "../git/git-guard.js";
import { isGitAncestor } from "../git/delivery.js";
import { processIdMayBeActive, ProcessExitUnconfirmedError } from "../process/process-supervisor.js";
import { AttachmentStore, attachmentIdPattern } from "../storage/attachments.js";
import { MemoryProfiles } from "../storage/memory-profiles.js";
import { Recall } from "./recall.js";
import { Handoffs } from "./handoff.js";
import { sensitive } from "../storage/memory-safety.js";
import { Retention } from "./retention.js";
import type { RoomEvent, RoomEventInput, RoomRecord, Store, WorkspaceRecord } from "../storage/store.js";
import type { McpBridge } from "../transport/mcp-bridge.js";
import { roomFileError, validateRoomFileReference } from "../transport/room-files.js";
import { HttpError, type diffReviewCreateInput, type diffReviewDispatchInput, type diffReviewResolveInput,
  type diffReviewUpdateInput, type MessageInput, type OverrideInput, type RoleInput } from "./inputs.js";
import { interruptOrganization, Organization, type VerificationHistory } from "./organization.js";
import { DeliveryService, taskLocation, WorkspaceProvisioningError } from "./delivery-service.js";
import { acpConfig, acpConfigKeys, TurnCancelledError, TurnRunner, type Job, type LiveAgent } from "./turn-runner.js";
import { conflict, errorMessage, system } from "./room-state.js";
import { TerminalService } from "./terminal-service.js";
import { WorkProposals, type CurrentProposal } from "./work-proposals.js";
import { addMainlineConstraints, markMainlineProposal, nextMainline,
  recordMainlineAuthorization, recordMainlineProposal, reviseMainline, setAuthorizationStatus, blockPending,
  setPendingConditional } from "./mainline-state.js";

export { composeRolePrompt } from "./turn-runner.js";

type MessageResult = RoomEvent | { queued: true; item: RoomQueueItem };
type MessageRoute = Extract<ReturnType<typeof resolveMessageRoutePreview>, { roleId: string }>;
type CheckedAuthorization = { eventId: number; checkEventId: number };
type RoutedMessage = { route: MessageRoute; proposal?: CurrentProposal; intent: WorkIntent; approval: boolean };
type QueuedConversation = { selected: RoomConversation | null; access?: "edit" | "readonly" };
type QueueDrain = { rerun: boolean; roleId?: string; finished: Promise<void> };
const maximumQueueSize = 16;
const maximumQueuedImageBytes = 24 * 1024 * 1024;
const executing = new Set<RoomStatus>(["discussing", "coding", "auditing"]);
const interrupted = new Set<RoomStatus>(["discussing", "coding", "auditing", "stopping", "awaiting_approval"]);
const legacyProcessNotice = /^(?:Could not verify .+ exited|Could not confirm process tree \d+ exited|An owned process is still alive)$/u;
type ProcessCheck = NonNullable<TaskState["processCheck"]>;

function hasUnfinishedTask({ organization }: TaskState): boolean {
  return !!organization && organization.phase !== "done";
}

function processCheckReason(previousPids: number[]): string {
  return previousPids.length
    ? `上次运行记录的 PID ${previousPids.join(", ")} 仍存在，当前守护进程无法确认其归属。`
    : "当前守护进程仍在核查受管进程树。进程退出后可重新核对。";
}

function requireUnarchived(room: RoomRecord): void {
  if (room.archivedAt != null) conflict("房间已归档，请先点击「恢复房间」。");
}

export class RoomRuntime {
  private readonly jobs = new Map<string, Job>();
  private readonly sideJobs = new Map<string, Set<Job>>();
  private readonly drainingQueues = new Map<string, QueueDrain>();
  private readonly steering = new Map<string, Promise<void>>();
  private readonly maintenance = new Set<string>();
  private readonly changingRoles = new Set<string>();
  private readonly roomRoleChanges = new Map<string, string>();
  private readonly listeners = new Set<(event: WsEnvelope) => void>();
  private readonly sequences = new Map<string, number>();
  private readonly attachments: AttachmentStore;
  readonly memoryProfiles: MemoryProfiles;
  readonly retention: Retention;
  readonly recall: Recall;
  readonly handoffs: Handoffs;
  readonly delivery: DeliveryService;
  private readonly proposals: WorkProposals;
  readonly terminal: TerminalService;
  private readonly turns: TurnRunner;
  private readonly organization: Organization;
  private queuesReady = false;
  private closing = false;

  constructor(readonly store: Store, private readonly dataDir: string, mcp: McpBridge) {
    this.attachments = new AttachmentStore(dataDir);
    this.memoryProfiles = new MemoryProfiles(store, dataDir);
    this.recall = new Recall(store, dataDir);
    this.handoffs = new Handoffs(store,this.recall);
    this.retention = new Retention(store, this.memoryProfiles, event => this.emit(event.roomId, "event.appended", event));
    const state = {
      getRoom: (id: string) => this.getRoom(id),
      workspace: (id: string) => this.workspace(id),
      project: (room: RoomRecord) => this.project(room),
      projectWorkspace: (room: RoomRecord) => this.projectWorkspace(room),
      job: (id: string) => this.roomJobs(id)[0],
      active: (job: Job) => this.active(job),
      current: (job: Job) => this.current(job),
      available: (room: RoomRecord) => this.available(room),
      releaseMaintenance: (id: string) => this.releaseMaintenance(id),
      change: this.change.bind(this),
      appendWithState: this.appendWithState.bind(this),
      append: this.append.bind(this),
      emit: this.emit.bind(this),
    };
    this.turns = new TurnRunner(store, dataDir, mcp, this.attachments, this.memoryProfiles, {
      ...state, recall: this.recall, handoffs: this.handoffs,
      seq: (id) => this.sequences.get(id) ?? 0,
      backgroundFailure: this.backgroundFailure.bind(this),
      jobForProcess: (roomId, pid) => this.roomJobs(roomId).find((job) =>
        [...job.agents.values()].some((agent) => agent.client.pid === pid)),
    });
    this.delivery = new DeliveryService(store, dataDir, this.turns, this.maintenance, {
      ...state,
      closing: () => this.closing,
      resetState: (room, state) => {
        let cleared = false;
        const updated = this.saveState(room, "idle", state, undefined, () => { cleared = store.deleteQueuedMessages(room.id); });
        if (cleared) this.publishQueue(room.id);
        return updated;
      },
    });
    this.proposals = new WorkProposals(store, this.delivery);
    this.organization = new Organization(this.turns, this.delivery, state, (id) => this.role(id), store, dataDir);
    this.terminal = new TerminalService({
      ...state, fileRoot: this.delivery.fileRoot.bind(this.delivery),
    }, this.maintenance, dataDir);
  }

  subscribe(listener: (event: WsEnvelope) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  broadcast(type: WsEnvelope["type"], payload: unknown): void {
    const envelope: WsEnvelope = { type, roomId: "", seq: 0, ts: Date.now(), payload };
    for (const listener of this.listeners) listener(envelope);
  }

  archiveIndexPath(): string {
    return join(this.dataDir, "archives", "v8.sqlite");
  }

  getRoom(id: string): RoomRecord {
    const room = this.store.getRoom(id);
    if (!room) throw new HttpError(404, "Room not found");
    if (!this.store.getWorkspace(room.workspaceId)) throw new HttpError(404, "Workspace not found");
    return room;
  }

  publishCandidateCount(roomId: string) {
    const room = this.store.getRoom(roomId);
    if (room) this.emit(roomId,"memory.candidates",{count:this.store.candidateCount(room.workspaceId)});
  }

  undoMemoryWrite(roomId: string, eventId: number): { undone: true } {
    const room = this.getRoom(roomId);
    requireUnarchived(room);
    const event = this.memoryProfiles.undo(room, eventId);
    this.emit(roomId, "event.appended", event);
    return { undone: true };
  }

  private workspace(id: string) {
    const workspace = this.store.getWorkspace(id);
    if (!workspace) throw new HttpError(404, "Workspace not found");
    return workspace;
  }

  project(room: RoomRecord): WorkspaceProject {
    const workspace = this.workspace(room.workspaceId);
    const projects = workspace.projects ?? [];
    const root = room.projectRoot ?? projects[0]?.repoRoot ?? workspace.repoRoot;
    return projects.find(({ repoRoot }) => repoRoot === root) ??
      projects[0] ?? { repoRoot: workspace.repoRoot, name: workspace.name, defaultBranch: workspace.defaultBranch,
        createdAt: workspace.createdAt, position: 0, settings: workspace.settings };
  }

  projectWorkspace(room: RoomRecord): WorkspaceRecord {
    const workspace = this.workspace(room.workspaceId);
    const project = this.project(room);
    return { ...workspace, name: project.name, repoRoot: project.repoRoot, defaultBranch: project.defaultBranch,
      settings: project.settings, projects: workspace.projects ?? [project] };
  }

  private role(id: string): RoleProfile {
    if (this.changingRoles.has(id)) conflict("This role is changing its ACP configuration");
    const role = this.store.getRole(id);
    if (!role) throw new HttpError(404, "Role not found");
    return role;
  }

  async registerWorkspace(input: { name: string; repoRoot?: string; projectRoots?: string[]; primaryProjectRoot?: string }) {
    const roots = input.projectRoots ?? (input.repoRoot ? [input.repoRoot] : []);
    if (!roots.length) throw new HttpError(400, "Select at least one Git project");
    const inspected = await Promise.all(roots.map(async (root) => {
      try {
        return await inspectRepository(root);
      } catch (error) {
        throw new HttpError(400, `${root}: ${errorMessage(error)}`);
      }
    }));
    const canonical = [...new Map(inspected.map(item => [item.repoRoot, item])).values()];
    const primaryRoot = input.primaryProjectRoot
      ? await realpath(input.primaryProjectRoot).catch(() => input.primaryProjectRoot!)
      : canonical[0]!.repoRoot;
    const primary = canonical.find(({ repoRoot }) => repoRoot === primaryRoot);
    if (!primary) throw new HttpError(400, "Primary project must be one of the selected projects");
    if (canonical.length === 1) {
      const existing = this.store.listWorkspaces().find(workspace => workspace.projects?.length === 1 &&
        workspace.projects[0]!.repoRoot === primary.repoRoot);
      if (existing) conflict("That Git repository is already registered as a single-project workspace");
    }
    const id = randomUUID();
    const now = Date.now();
    const projects: WorkspaceProject[] = canonical.map((repository, position) => ({
      ...repository, name: basename(repository.repoRoot), createdAt: now, position,
    })).sort((left, right) => left.repoRoot === primary.repoRoot ? -1 : right.repoRoot === primary.repoRoot ? 1 : left.position - right.position)
      .map((project, position) => ({ ...project, position }));
    const taken = this.store.listWorkspaces(true).some(({ repoRoot }) => repoRoot === primary.repoRoot);
    const workspace: WorkspaceRecord = {
      id, name: input.name, repoRoot: primary.repoRoot, defaultBranch: primary.defaultBranch,
      createdAt: now, projects,
    };
    this.store.putWorkspace(workspace, projects.length > 1 || taken ? "__workspace__:" + id : primary.repoRoot);
    return this.workspace(id);
  }

  async updateWorkspace(id: string, patch: WorkspaceSettingsUpdate & {
    name?: string; projectRoots?: string[]; primaryProjectRoot?: string;
  }) {
    const workspace = this.workspace(id);
    const legacy = { repoRoot: workspace.repoRoot, name: workspace.name, defaultBranch: workspace.defaultBranch,
      createdAt: workspace.createdAt, position: 0, settings: workspace.settings };
    let projects = workspace.projects ?? [legacy];
    if (patch.projectRoots) {
      if (!patch.projectRoots.length) throw new HttpError(400, "Keep at least one project in the workspace");
      const inspected = await Promise.all(patch.projectRoots.map(async (root) => {
        try {
          return await inspectRepository(root);
        } catch (error) {
          throw new HttpError(400, `${root}: ${errorMessage(error)}`);
        }
      }));
      const canonical = [...new Map(inspected.map(item => [item.repoRoot, item])).values()];
      const previous = new Map(projects.map(project => [project.repoRoot, project]));
      const removed = projects.filter(project => !canonical.some(({ repoRoot }) => repoRoot === project.repoRoot));
      if (removed.length) {
        const rooms = this.store.listRooms(id, "all");
        const bound = removed.flatMap(project => rooms.filter(room => (room.projectRoot ?? projects[0]?.repoRoot) === project.repoRoot)
          .map(room => `${room.title}（${project.name}）`));
        if (bound.length) conflict("这些项目仍有会话绑定，请先迁移或移除会话：" + bound.join("、"));
      }
      const requestedPrimary = patch.primaryProjectRoot
        ? await realpath(patch.primaryProjectRoot).catch(() => patch.primaryProjectRoot!)
        : projects[0]!.repoRoot;
      if (!canonical.some(({ repoRoot }) => repoRoot === requestedPrimary)) {
        throw new HttpError(400, "Primary project must be one of the workspace projects");
      }
      projects = canonical.map((repository, position) => ({
        ...repository, defaultBranch: previous.get(repository.repoRoot)?.defaultBranch ?? repository.defaultBranch,
        name: previous.get(repository.repoRoot)?.name ?? basename(repository.repoRoot),
        createdAt: previous.get(repository.repoRoot)?.createdAt ?? Date.now(), position,
        settings: previous.get(repository.repoRoot)?.settings,
      })).sort((left, right) => left.repoRoot === requestedPrimary ? -1 : right.repoRoot === requestedPrimary ? 1 : left.position - right.position)
        .map((project, position) => ({ ...project, position }));
    } else if (patch.primaryProjectRoot) {
      const primaryRoot = await realpath(patch.primaryProjectRoot).catch(() => patch.primaryProjectRoot!);
      if (!projects.some(({ repoRoot }) => repoRoot === primaryRoot)) throw new HttpError(400, "Primary project must be one of the workspace projects");
      projects = projects.map((project, position) => ({ ...project, position }))
        .sort((left, right) => left.repoRoot === primaryRoot ? -1 : right.repoRoot === primaryRoot ? 1 : left.position - right.position)
        .map((project, position) => ({ ...project, position }));
    }
    if (!this.store.getWorkspace(id)) throw new HttpError(404, "Workspace was removed while validating the change");
    const primary = projects[0]!;
    const previousPrimary = workspace.projects?.[0]?.repoRoot ?? workspace.repoRoot;
    const primaryChanged = primary.repoRoot !== previousPrimary;
    const settingsChanged = patch.symlinkFiles !== undefined || patch.setupCommand !== undefined || patch.opener !== undefined;
    const settingsOwner = primaryChanged ? previousPrimary : primary.repoRoot;
    const owner = projects.find(project => project.repoRoot === settingsOwner);
    const settings = { ...(owner?.settings ?? (settingsOwner === previousPrimary ? workspace.settings : undefined)) };
    if (settingsChanged) {
      if (patch.symlinkFiles !== undefined) settings.symlinkFiles = patch.symlinkFiles;
      if (patch.setupCommand !== undefined) settings.setupCommand = patch.setupCommand ?? undefined;
      if (patch.opener !== undefined) settings.opener = patch.opener;
    }
    const nextProjects = projects.map(project => project.repoRoot === settingsOwner && (settingsChanged || project.settings)
      ? { ...project, settings } : project);
    const updated: WorkspaceRecord = { ...workspace, name: patch.name ?? workspace.name, repoRoot: primary.repoRoot,
      defaultBranch: primary.defaultBranch, settings: primary.settings ?? {}, projects: nextProjects };
    this.store.putWorkspace(updated);
    return this.workspace(id);
  }

  deleteWorkspace(id: string) {
    const workspace = this.workspace(id);
    const busy = this.store.listRooms(id, "all").flatMap(room => this.roomBusy(room) ? [room.title] : []);
    if (busy.length) conflict("请先停止这些会话的执行、队列或终端：" + busy.join("、"));
    this.store.setWorkspaceDeleted(id, Date.now());
    this.broadcast("workspace.removed", { workspaceId: id });
    return { ...workspace, deletedAt: Date.now() };
  }

  restoreWorkspace(id: string) {
    const workspace = this.store.getWorkspace(id, true);
    if (!workspace) throw new HttpError(404, "Workspace not found");
    this.store.setWorkspaceDeleted(id, null);
    return this.workspace(id);
  }

  private roomBusy(room: RoomRecord): boolean {
    return this.roomJobs(room.id).some(job => this.active(job, room.taskState.mandateEpoch)) ||
      this.store.queueItems(room.id).length > 0 || this.terminal.state(room.id)?.status === "running" ||
      this.maintenance.has(room.id) || this.turns.hasUnverifiedProcess(room.id);
  }

  private autoArchivable(room: RoomRecord, before: number): boolean {
    return room.archivedAt == null && room.status === "idle" && room.createdAt < before && room.updatedAt < before &&
      !hasUnfinishedTask(room.taskState) && !room.taskState.organization?.decision;
  }

  archivePreview(before: number, workspaceId?: string, roomIds?: string[], docIds?: string[]) {
    if (!Number.isSafeInteger(before) || before <= 0) throw new HttpError(400, "before must be a positive timestamp");
    const workspaces = workspaceId ? [this.workspace(workspaceId)] : this.store.listWorkspaces();
    const rooms = workspaces.flatMap(workspace => this.store.listRooms(workspace.id, "all"));
    if (roomIds?.some(id => !rooms.some(room => room.id === id))) conflict("Archive scope includes an unknown room");
    const explicit = roomIds !== undefined || docIds !== undefined;
    const roomCandidates = explicit
      ? rooms.filter(room => roomIds?.includes(room.id))
      : rooms.filter(room => this.autoArchivable(room, before));
    const eligibleRooms = roomCandidates.filter(room => room.archivedAt == null && !this.roomBusy(room));
    const docs = this.store.knowledgeArchivePool(workspaceId);
    if (docIds?.some(id => !docs.some(doc => doc.docId === id))) conflict("Archive scope includes an unknown or managed document");
    const docCandidates = explicit ? docs.filter(doc => docIds?.includes(doc.docId)) : docs.filter(doc => doc.updatedAt < before);
    return {
      before, ...(workspaceId && { workspaceId }), explicit,
      rooms: { eligible: eligibleRooms.length, busy: roomCandidates.length - eligibleRooms.length,
        alreadyArchived: rooms.filter(room => room.archivedAt != null).length,
        sample: eligibleRooms.slice(0, 12).map(({ id, title, createdAt, updatedAt }) => ({ id, title, createdAt, updatedAt })) },
      docs: { eligible: docCandidates.length, sample: docCandidates.slice(0, 12).map(({ docId, title, updatedAt }) => ({ docId, title, updatedAt })) },
    };
  }

  archiveHistory(input: { before: number; workspaceId?: string; roomIds?: string[]; docIds?: string[] }) {
    const explicit = input.roomIds !== undefined || input.docIds !== undefined;
    const preview = this.archivePreview(input.before, input.workspaceId, input.roomIds, input.docIds);
    const workspaces = input.workspaceId ? [this.workspace(input.workspaceId)] : this.store.listWorkspaces();
    const rooms = workspaces.flatMap(workspace => this.store.listRooms(workspace.id, "all"));
    if (input.roomIds?.some(id => !rooms.some(room => room.id === id))) conflict("Archive scope includes an unknown room");
    const roomPool = explicit
      ? rooms.filter(room => input.roomIds?.includes(room.id))
      : rooms.filter(room => this.autoArchivable(room, input.before));
    const eligibleRooms = roomPool.filter(room => room.archivedAt == null && !this.roomBusy(room));
    if (roomPool.some(room => !eligibleRooms.includes(room))) conflict("Archive scope includes a busy or already archived room");
    const docs = this.store.knowledgeArchivePool(input.workspaceId);
    if (input.docIds?.some(id => !docs.some(doc => doc.docId === id))) conflict("Archive scope includes an unknown or managed document");
    const docPool = explicit ? docs.filter(doc => input.docIds?.includes(doc.docId)) : docs.filter(doc => doc.updatedAt < input.before);
    const now = Date.now();
    const result = this.store.transaction(() => {
      const archivedRooms = this.store.archiveRooms(eligibleRooms.map(room => room.id), now);
      const archivedDocs = this.store.archiveKnowledgeDocs(docPool.map(doc => doc.docId), now);
      return { archivedRooms, archivedDocs, preview };
    });
    for (const room of eligibleRooms) {
      const current = this.store.getRoom(room.id);
      if (current) this.emit(room.id, "room.state_changed", { ...this.roomState(current), archivedAt: current.archivedAt ?? null });
    }
    return result;
  }

  async putRole(input: RoleInput, roleId?: string): Promise<RoleProfile> {
    const previous = roleId ? this.role(roleId) : undefined;
    const defaultAccess = input.defaultAccess ?? previous?.defaultAccess ?? "discuss";
    const isolateHostPlugins = input.isolateHostPlugins ?? previous?.isolateHostPlugins;
    const resetsAcpDefault = previous && acpConfigKeys.some((key) => previous[key] !== undefined && input[key] === undefined);
    const changed = previous && (
      previous.handle !== input.handle || previous.displayName !== input.displayName || previous.rolePrompt !== input.rolePrompt ||
      previous.acpCommand !== input.acpCommand ||
      !!previous.isolateHostPlugins !== !!isolateHostPlugins ||
      previous.defaultAccess !== defaultAccess || JSON.stringify(previous.acpArgs) !== JSON.stringify(input.acpArgs) || resetsAcpDefault
    );
    const avatar = input.avatar === null ? undefined : input.avatar ?? previous?.avatar;
    const routing = input.routing === null ? undefined : input.routing ?? previous?.routing;
    const role = { ...input, avatar, defaultAccess, isolateHostPlugins, routing, id: roleId ?? randomUUID(),
      profileVersion: (previous?.profileVersion ?? 1) + (changed ? 1 : 0) };
    const save = () => {
      if (this.store.listRoles().some((item) => item.handle === input.handle && item.id !== roleId)) conflict("Role handle already exists");
      this.store.putRole(role);
    };
    if (roleId && (changed || acpConfigKeys.some((key) => previous?.[key] !== role[key]))) {
      await this.changeRole(roleId, save);
    } else save();
    return role;
  }

  private async changeRole(roleId: string, apply: () => void): Promise<void> {
    if (this.closing || this.changingRoles.has(roleId) || [...this.roomRoleChanges.values()].includes(roleId)) {
      conflict("This role is changing its ACP configuration or the daemon is closing");
    }
    if (this.roleAssigned(roleId)) conflict("Stop the role's active turns before changing its ACP configuration");
    this.changingRoles.add(roleId);
    try {
      await this.turns.retirePool((key) => key.roleId === roleId);
      if (this.closing) conflict("The daemon is closing");
      apply();
    } finally {
      this.changingRoles.delete(roleId);
    }
  }

  createRoom(workspaceId: string, title: string, projectRoot?: string): RoomRecord {
    const workspace = this.workspace(workspaceId);
    const projects = workspace.projects ?? [];
    const project = projectRoot ? projects.find(({ repoRoot }) => repoRoot === projectRoot) : projects[0];
    if (!project) throw new HttpError(400, "Select a project that belongs to this workspace");
    const id = randomUUID();
    const now = Date.now();
    const room: RoomRecord = {
      id, workspaceId, projectRoot: project.repoRoot, title, status: "idle", createdAt: now, updatedAt: now, archivedAt: null,
      taskState: { roomId: id, mandateEpoch: 0, inboxGroup: "idle", team: this.store.defaultTeam() },
    };
    this.store.createRoom(room);
    return room;
  }

  updateRoom(roomId: string, input: RoomUpdateInput): RoomRecord {
    const room = this.getRoom(roomId);
    this.available(room);
    const { team, takeoverProposalId } = input;
    const state = room.taskState;
    let next = state;
    if (team) {
      if (this.roomJobs(roomId).length || this.store.hasQueuedMessage(roomId)) conflict("请等待本轮和排队消息完成");
      if (takeoverProposalId !== undefined) {
        const event = state.team && this.proposals.current(room)?.event;
        if (!event || event.id !== takeoverProposalId || !this.canSwitchToAstra(room, event) ||
            team.neonRoleId || team.astraRoleId !== state.team!.astraRoleId) conflict("方案或接待状态已变化，请重新确认。");
        next = { ...state, organization: { ...state.organization!, phase: "done" }, mandateEpoch: state.mandateEpoch + 1, pauseReason: undefined };
      } else if (hasUnfinishedTask(state)) conflict("Finish the task before changing team slots");
      const ids = [team.astraRoleId, ...team.subagentRoleIds];
      if (team.neonRoleId) ids.push(team.neonRoleId);
      new Set(ids).forEach((id) => this.role(id));
      const changedLead = state.team?.astraRoleId !== team.astraRoleId || state.team.neonRoleId !== team.neonRoleId;
      const focus = changedLead && this.conversation(room);
      const clearFocus = focus && focus.roleId !== team.astraRoleId && this.store.conversationStopReason(roomId, focus) === "end_turn";
      next = { ...next, team, ...(clearFocus && { conversation: null }) };
    }
    return this.saveState({ ...room, title: input.title ?? room.title }, takeoverProposalId ? "idle" : room.status, next);
  }

  setRoomArchived(roomId: string, archived: boolean): RoomRecord {
    const room = this.getRoom(roomId);
    if ((room.archivedAt != null) === archived) return room;
    if (archived) {
      this.available(room);
      if (room.status !== "idle" || room.taskState.inboxGroup !== "idle" || hasUnfinishedTask(room.taskState) || this.roomJobs(roomId).length ||
        this.drainingQueues.has(roomId) || this.store.hasQueuedMessage(roomId)) {
        conflict("房间仍有进行中或待处理的工作，请处理后再归档。");
      }
    }
    const updatedAt = Date.now();
    const archivedAt = archived ? updatedAt : null;
    this.store.setRoomArchived(roomId, archivedAt, updatedAt);
    const updated = { ...room, archivedAt, updatedAt };
    this.publishState(updated, archivedAt);
    if (!archived) this.drainQueue(roomId);
    return updated;
  }

  async deleteRoom(roomId: string): Promise<DeleteResult> {
    const room = this.getRoom(roomId);
    this.available(room);
    if (this.roomJobs(roomId).length || ["coding", "auditing", "discussing"].includes(room.status)) {
      conflict("Room is active or its processes need verification");
    }
    this.maintenance.add(roomId);
    try {
      await this.turns.retirePool((key) => key.roomId === roomId);
      if (this.getRoom(roomId).taskState.ownedProcessIds?.some(processIdMayBeActive)) conflict("Room processes still need verification");
      const releaseChildren = await this.organization.retainedChildren(roomId);
      await this.delivery.removeWorktrees(room);
      await releaseChildren();
      await this.attachments.deleteRoom(roomId);
      this.memoryProfiles.deleteRoom(room);
      this.store.onCandidatesChanged?.();
      this.terminal.forget(roomId);
      this.sequences.delete(roomId);
      return { id: roomId, deleted: true };
    } catch (error) {
      if (error instanceof GitConflictError || error instanceof ProcessExitUnconfirmedError) conflict(error.message);
      throw error;
    } finally {
      this.releaseMaintenance(roomId);
    }
  }

  async deleteRole(roleId: string): Promise<DeleteResult> {
    this.role(roleId);
    const assigned = this.store.listRooms().some(({ taskState: { team, organization: org } }) => {
      if (team && [team.neonRoleId, team.astraRoleId, ...team.subagentRoleIds].includes(roleId)) return true;
      if (!org || org.phase === "done" || org.engineering?.result) return false;
      if (org.engineering?.reviewerRoleId === roleId || org.delegation?.workerRoleIds.includes(roleId) ||
          org.delegation?.reviewerRoleId === roleId) return true;
      return org.nodes.some(node => node.roleId === roleId &&
        (org.workerBatch?.nodeIds.includes(node.id) || node.planItemKey && node.workerStage !== "merged"));
    });
    if (assigned) conflict("Role is still assigned to a running or unfinished task");
    await this.changeRole(roleId, () => this.store.deleteRole(roleId));
    return { id: roleId, deleted: true };
  }

  childDiff(roomId: string, nodeId: string) { return this.organization.childDiff(roomId, nodeId, this.dataDir); }


  async validateFileReference(roomId: string, reference: RoomFileReference, signal?: AbortSignal): Promise<void> {
    try {
      const root = await this.delivery.fileRoot(roomId, reference.source, reference.project);
      await validateRoomFileReference(root, reference.path, signal);
      signal?.throwIfAborted();
    } catch (error) {
      roomFileError(error);
    }
  }

  roomEvents(roomId: string, cursor?: number, limit = 50, direction: "beforeId" | "aroundId" | "afterId" = "beforeId") {
    const room = this.getRoom(roomId);
    if (direction === "beforeId") return this.store.roomEventPage(roomId, cursor, limit);
    const page = this.store.roomEventWindow(roomId, cursor!, limit, direction === "aroundId");
    if (!page) throw new HttpError(404, "Event not found in this room");
    return direction === "aroundId" ? { ...page, room } : page;
  }

  agentHistory(roomId: string, roleId: string, scope: "room" | "task", nodeId?: string, beforeId?: number, limit?: number) {
    const { taskState } = this.getRoom(roomId);
    if (scope === "room") return this.store.agentHistory(roomId, roleId, {}, beforeId, limit);
    const nodes = taskState.organization?.nodes ?? [];
    const node = nodeId ? nodes.find((entry) => entry.id === nodeId && entry.roleId === roleId) : undefined;
    if (nodeId && !node) throw new HttpError(404, "Current execution node not found");
    const taskId = taskState.taskSourceEventId;
    if (!node && taskId === undefined) return { entries: [] };
    const legacyAncestor = taskId !== undefined && node?.tier !== "subagent" &&
      nodes.filter((entry) => entry.roleId === roleId && entry.tier !== "subagent").length === 1;
    return this.store.agentHistory(roomId, roleId, { nodeId, taskId, legacyAncestor }, beforeId, limit);
  }

  agentHistoryDetail(roomId: string, eventId: number) {
    this.getRoom(roomId);
    const result = this.store.agentHistoryDetail(roomId, eventId);
    if (!result) throw new HttpError(404, "Agent history event not found");
    return result;
  }

  agentHistoryDiff(roomId: string, eventId: number) {
    const room = this.getRoom(roomId);
    const event = this.store.getEvent(room.workspaceId, eventId);
    if (event?.roomId === roomId) {
      if (event.kind === "test_result") {
        const ref = (event.payload as { history?: VerificationHistory } | undefined)?.history?.refId;
        if (ref) return this.organization.verificationDiff(roomId, ref);
      }
      if (event.kind === "agent_artifact") {
        const nodeId = (event.payload as { nodeId: string }).nodeId;
        return this.childDiff(roomId, nodeId);
      }
    }
    throw new HttpError(404, "Agent history diff not found");
  }

  roomMilestones(roomId: string, afterId: number, taskId?: number) {
    this.getRoom(roomId);
    const milestones = taskId === undefined ? this.store.roomMilestones(roomId, afterId)
      : this.store.workMilestones(roomId, taskId, afterId);
    return { milestones, throughId: this.store.roomEventCursor(roomId) };
  }

  diffReviewNotes(roomId: string): DiffReviewNote[] {
    this.getRoom(roomId);
    return this.store.listDiffReviewNotes(roomId);
  }

  private diffReviewNote(roomId: string, id: string, revision: number): DiffReviewNote {
    const note = this.store.getDiffReviewNote(roomId, id);
    if (!note) throw new HttpError(404, "批注不存在");
    if (note.revision !== revision) conflict("批注已更新，请刷新");
    return note;
  }

  private async currentReviewDiff(room: RoomRecord, version: string) {
    const source = await this.delivery.inspectDiff(room.id, "task").catch((error: unknown) => {
      if (error instanceof HttpError && [403, 404].includes(error.status)) conflict("原任务工作树已不可用，请刷新 Diff");
      throw error;
    });
    const current = this.getRoom(room.id);
    const review = source.review;
    if (review?.id !== version || this.messageContextChanged(room, current) ||
      room.taskState.taskBranch !== current.taskState.taskBranch) conflict("任务 Diff 已变化，请刷新并重新确认");
    return { source, review, current };
  }

  async createDiffReviewNote(roomId: string, input: ReturnType<typeof diffReviewCreateInput>): Promise<DiffReviewNote> {
    const room = this.getRoom(roomId);
    requireUnarchived(room);
    this.available(room);
    const { source, review, current } = await this.currentReviewDiff(room, input.version);
    requireUnarchived(current);
    this.available(current);
    const anchor = findDiffAnchor(parsePatch(source.patch, source.files), input.anchor);
    if (!anchor) throw new HttpError(400, "当前 Diff 没有这条行锚点");
    if (Buffer.byteLength(anchor.code) > 8192) throw new HttpError(400, "Diff 行超过 8 KiB");
    const note: DiffReviewNote = { id: randomUUID(), version: review.id, head: review.head,
      taskBranch: current.taskState.taskBranch!, revision: 1, anchor, body: input.body };
    if (!this.store.addDiffReviewNote(roomId, note, review.tree)) conflict("此行已有批注，请刷新");
    return note;
  }

  updateDiffReviewNote(roomId: string, id: string, { body, revision }: ReturnType<typeof diffReviewUpdateInput>): DiffReviewNote {
    const room = this.getRoom(roomId);
    requireUnarchived(room);
    this.available(room);
    const note = this.diffReviewNote(roomId, id, revision);
    if (!this.store.updateDiffReviewNote(roomId, id, revision, body)) conflict("批注已交办");
    return { ...note, body, revision: revision + 1 };
  }

  deleteDiffReviewNote(roomId: string, id: string, revision: number): DeleteResult {
    const room = this.getRoom(roomId);
    requireUnarchived(room);
    this.available(room);
    this.diffReviewNote(roomId, id, revision);
    if (!this.store.deleteDiffReviewNote(roomId, id, revision)) conflict("批注已交办");
    return { id, deleted: true };
  }

  private requireDiffRemediationRoom(room: RoomRecord): void {
    requireUnarchived(room);
    this.available(room);
    this.requireRoomIdle(room, "请等待当前房间任务结束");
    if (room.status !== "idle" || hasUnfinishedTask(room.taskState)) conflict("请先完成当前房间任务");
  }

  async dispatchDiffReview(roomId: string, input: ReturnType<typeof diffReviewDispatchInput>): Promise<RoomEvent> {
    const room = this.getRoom(roomId);
    this.requireDiffRemediationRoom(room);
    if (this.store.hasQueuedMessage(roomId)) conflict("请等待已排队的消息处理完成");
    this.maintenance.add(roomId);
    try {
      const { review, current } = await this.currentReviewDiff(room, input.version);
      if (this.closing) conflict("守护进程正在关闭");
      const state = current.taskState;
      if (current.status !== "idle" || !review.dispatchable || state.finalCommitSha !== review.head || state.lastAuditedTreeSha !== review.tree) {
        conflict("交办需要当前任务已通过验收，且工作树和暂存区匹配该提交");
      }
      const team = state.team;
      if (!team) conflict("请先配置房间主脑");
      if (team.neonRoleId) this.role(team.neonRoleId);
      this.role(team.astraRoleId);
      const notes = input.notes.map(({ id, revision }) => this.diffReviewNote(roomId, id, revision));
      if (notes.some((note) => note.dispatchEventId || note.version !== review.id || note.taskBranch !== state.taskBranch)) {
        conflict("选中的批注已交办或属于旧 Diff");
      }
      const request = formatDiffReview(notes);
      const { next, event } = this.store.transaction(() => {
        const event = this.store.appendEvent(current, { kind: "human_message", actorType: "human", actorId: "operator",
          contentText: request, payload: { diffReview: { noteIds: notes.map(({ id }) => id), version: review.id, head: review.head } } });
        for (const { id, revision } of notes) {
          if (!this.store.dispatchDiffReviewNote(roomId, id, revision, event.id)) conflict("批注已更新，请刷新");
        }
        const next = this.updatedRoom(current, "coding", {
          ...state, mandateEpoch: state.mandateEpoch + 1, taskSourceEventId: event.id, conversation:null,
          pauseReason: undefined, stoppedSnapshot: undefined,
          organization: { request, phase: "astra", nodes: [], revisionCount: 0, target: state.organization?.target,
            flowVersion: 9, sourceEventIds: [event.id], engineering: {
              stage: "understand", acceptance: [], acceptanceRevision: 0 },
            diffReview: { eventId: event.id, opening: { head: review.head, indexTree: review.tree, worktreeTree: review.tree } },
            assignment: {
              background: state.organization?.request ?? current.title, goal: request, preferences: state.organization?.assignment?.preferences ?? "",
              constraints: ["Use the current task worktree. Compare the original anchors and address the selected comments. Run verification before reporting."],
            },
          },
        });
        this.store.updateRoom(next);
        return { next, event };
      });
      this.emit(roomId, "event.appended", event);
      this.begin(next, (job) => this.organization.run(job), [team.astraRoleId], event.id);
      return event;
    } finally {
      this.releaseMaintenance(roomId);
    }
  }

  async resolveDiffReviewNote(roomId: string, id: string, input: ReturnType<typeof diffReviewResolveInput>): Promise<DiffReviewNote> {
    const room = this.getRoom(roomId);
    this.requireDiffRemediationRoom(room);
    const note = this.diffReviewNote(roomId, id, input.revision);
    if (!note.remediationHead || note.resolvedHead || note.taskBranch !== room.taskState.taskBranch) {
      conflict("只有原任务中已产出验证提交的批注可核销");
    }
    // Choose the observed audited version, including any later audited changes on this task branch.
    this.maintenance.add(roomId);
    try {
      const repo = this.project(room).repoRoot;
      const head = room.taskState.finalCommitSha;
      if (!head || (head !== note.remediationHead && !await isGitAncestor(repo, note.remediationHead, head))) {
        conflict("当前提交未包含这条批注的整改产出");
      }
      const { review, current } = await this.currentReviewDiff(room, input.version);
      if (this.closing || current.status !== "idle" || !review.dispatchable || review.head !== head ||
        current.taskState.finalCommitSha !== head) conflict("请刷新并检查当前已验收 Diff");
      if (!this.store.resolveDiffReviewNote(roomId, id, input.revision, head)) conflict("批注已更新，请刷新");
      return { ...note, resolvedHead: head, revision: note.revision + 1 };
    } finally {
      this.releaseMaintenance(roomId);
    }
  }

  roomSummary<T extends RoomRecord>(room: T, projection = this.conversationRouting(room, undefined, false)): T & { displayState?: RoomDisplayState } {
    if (projection.displayState) return { ...room, displayState: projection.displayState };
    return room;
  }

  roomState(room: RoomRecord, jobs = this.roomJobs(room.id).filter(job => this.active(job, room.taskState.mandateEpoch))): RoomStateChanged {
    const projection = this.conversationRouting(room, jobs);
    return {
      status: room.status, taskState: room.taskState, ...projection,
      hasActiveJob: jobs.length > 0 || ["discussing","coding","auditing","stopping"].includes(room.status),
      activeRoleIds: this.activeRoles(room, jobs), activeTurnIds: jobs.flatMap(job => [...job.liveTurns.keys()]),
    };
  }

  async readRoom(roomId: string, includeDiff = true) {
    const room = this.getRoom(roomId);
    const openingDiff = includeDiff ? await this.delivery.taskDiff(room) : undefined;
    const latest = this.getRoom(roomId);
    const currentDiff = !this.messageContextChanged(room, latest) &&
      latest.taskState.taskBranch === room.taskState.taskBranch &&
      latest.taskState.baseCommitSha === room.taskState.baseCommitSha &&
      latest.taskState.finalCommitSha === room.taskState.finalCommitSha ? openingDiff : undefined;
    const jobs = this.roomJobs(roomId).filter((job) => this.active(job, latest.taskState.mandateEpoch));
    const page = this.store.roomEventPage(roomId, undefined, 60);
    const hasProposal = !!latest.taskState.team && !!this.proposals.current(latest);
    const workspace = this.workspace(latest.workspaceId);
    return {
      ...latest, projectRoot: this.project(latest).repoRoot,
      projects: workspace.projects?.map(({ settings: _settings, ...project }) => project),
      ...this.roomState(latest, jobs), ...page, hasProposal, agentParticipants: this.store.agentParticipants(roomId),
      sessions: this.store.listRoomRoleSessions(roomId), diff: currentDiff,
      queue: this.store.queueItems(roomId), pendingMemoryCount: this.store.candidateCount(latest.workspaceId),
      streamSeq: this.sequences.get(roomId) ?? 0,
      liveTurns: jobs.flatMap((job) => [...job.liveTurns.values()]),
    };
  }

  importMemory(workspaceId: string, input: { title: string; text: string }) {
    this.workspace(workspaceId);
    return { id: this.store.indexMemory({ workspaceId, sourceKind: "imported", title: input.title, rawText: input.text }) };
  }

  searchMemory(workspaceId: string, query: string) {
    this.workspace(workspaceId);
    return this.store.searchMemory(workspaceId, query);
  }

  getMemorySource(workspaceId: string, eventId: number): RoomEvent {
    this.workspace(workspaceId);
    const event = this.store.getEvent(workspaceId, eventId);
    if (!event) throw new HttpError(404, "Source event not found");
    return event;
  }

  private emit(roomId: string, type: WsEnvelope["type"], payload: unknown): void {
    const seq = (this.sequences.get(roomId) ?? 0) + 1;
    this.sequences.set(roomId, seq);
    const event = { roomId, type, payload, seq, ts: Date.now() };
    for (const listener of this.listeners) listener(event);
  }

  private persistEvent(room: RoomRecord, input: RoomEventInput): RoomEvent {
    const org = room.taskState.organization;
    const metadata = input.payload as {sideDiscussion?:boolean} | undefined;
    const progress = org && !metadata?.sideDiscussion && (input.kind === "agent_silent" ||
      input.kind === "agent_message" && (org.phase !== "neon" || input.actorId !== room.taskState.team?.neonRoleId));
    const event = this.store.appendEvent(room, progress ? {...input, payload:{...metadata,audience:"progress"}} : input);
    // 普通对话走历史索引。只有已接受的技术结果才额外收录为项目结论，并保留版本与限制。
    if (event.kind === "technical_result" && event.contentText) {
      const result = org?.engineering?.result;
      const rawText = [org?.request, event.contentText, result?.commit, ...result?.limitations ?? []].filter(Boolean).join("\n");
      if (!sensitive(room.title + rawText)) this.store.indexMemory({ workspaceId: room.workspaceId, roomId: room.id,
        sourceEventId: event.id, sourceKind: "conclusion", title: "工程结果 · " + room.title, rawText });
    }
    return event;
  }

  private append(room: RoomRecord, input: RoomEventInput, conclusion = false): RoomEvent {
    // 主角色有时只返回带选项的长答复。复用该答复作为候选，不能替用户选或开工。
    const reply = input.payload as { leadReply?: boolean; action?: string; externalHistory?: boolean; requestEventId?: number } | undefined;
    const current = room.taskState.mainline?.proposal;
    const options = conclusion && input.kind === "agent_message" && reply?.leadReply && !reply.action && !reply.externalHistory &&
      !hasUnfinishedTask(room.taskState) && current?.status !== "open" && reply.requestEventId &&
      reply.requestEventId > (room.taskState.proposalsClearedThrough ?? 0) && !sensitive(input.contentText ?? "") &&
      extractProposalOptions(input.contentText ?? "");
    let event: RoomEvent;
    if (options) {
      event = this.appendWithState(room, room.status, input, answer => ({
        mainline: recordMainlineProposal(room.taskState.mainline, answer, { options, requestEventId:reply.requestEventId }).mainline,
      })).event;
    } else {
      event = this.store.transaction(() => this.persistEvent(room, input));
      this.emit(room.id, "event.appended", event);
    }
    if (conclusion && event.kind === "agent_message") this.retention.onReply(room, event);
    return event;
  }

  /** Append a public event and persist its room-level state (for example the mainline anchor) atomically. */
  private appendWithState(room: RoomRecord, status: RoomStatus, eventInput: RoomEventInput,
    patch: (event: RoomEvent) => Partial<TaskState>) {
    let event!: RoomEvent;
    let updated!: RoomRecord;
    this.store.transaction(() => {
      event = this.store.appendEvent(room, eventInput);
      updated = this.updatedRoom(room, status, { ...room.taskState, ...patch(event) });
      this.store.updateRoom(updated);
    });
    this.publishState(updated);
    this.emit(room.id, "event.appended", event);
    this.drainQueue(room.id);
    return { event, room: updated };
  }

  private change(room: RoomRecord, status: RoomStatus, patch: Partial<TaskState>, event?: RoomEventInput, persist?: () => void): RoomRecord {
    return this.saveState(room, status, { ...room.taskState, ...patch }, event, persist);
  }

  private updatedRoom(room: RoomRecord, status: RoomStatus, taskState: TaskState): RoomRecord {
    const org = taskState.organization;
    const active = taskState.mainline?.authorization;
    if (org?.phase === "done" && active?.status === "active" && active.taskSourceEventId === taskState.taskSourceEventId) {
      taskState.mainline = setAuthorizationStatus(taskState.mainline, "completed", this.store.roomEventCursor(room.id));
    }
    if (executing.has(status) && org && org.phase !== "done") {
      const stage = org.engineering?.stage;
      if (stage === "implement") status = "coding";
      if (stage === "verify" || stage === "audit" || stage === "accept") status = "auditing";
    }
    taskState.inboxGroup = taskState.organization?.decision || ["paused", "interrupted_on_restart", "needs_check", "awaiting_approval"].includes(status) ? "decision"
      : status !== "idle" ? "running" : taskState.finalCommitSha && taskState.finalCommitSha !== taskState.deliveredTaskSha ? "merge" : "idle";
    return { ...room, status, taskState, updatedAt: Date.now() };
  }

  private saveState(room: RoomRecord, status: RoomStatus, taskState: TaskState, event?: RoomEventInput, persist?: () => void): RoomRecord {
    const updated = this.updatedRoom(room, status, taskState);
    const recorded = this.store.transaction(() => {
      this.store.updateRoom(updated);
      persist?.();
      const events = event ? [this.persistEvent(updated, event)] : [];
      const result = taskState.organization?.engineering?.result;
      if (event?.kind === "technical_result" && result?.commit) {
        const { engineering, evidence } = taskState.organization!;
        events.push(this.persistEvent(updated,system("commit_created",result.commit, { summary:result.summary, tree:result.snapshot?.worktreeTree,
          testExitCode:evidence?.exitCode, command:evidence?.test, audit:engineering?.audit?.verdict, limitations:result.limitations,
          acceptanceRevision:engineering?.acceptanceRevision, taskSourceEventId:taskState.taskSourceEventId,audience:"progress" })));
      }
      const previousNodes = room.taskState.organization?.nodes;
      const nodes = taskState.organization?.nodes;
      if (nodes && nodes !== previousNodes) {
        const previous = new Map(previousNodes?.map((node) => [node.id, node]));
        for (const node of nodes) {
          const prior = previous.get(node.id);
          const payload = { nodeId: node.id, taskSourceEventId: taskState.taskSourceEventId };
          if (!prior && node.goal !== undefined) {
            events.push(this.store.appendEvent(updated, {
              kind: "agent_assigned", actorType: "system", actorId: node.roleId, contentText: node.goal,
              payload: { ...payload, parentId: node.parentId, tier: node.tier, ...(node.planItemKey && {
                planItemKey: node.planItemKey, writeScope: node.writeScope, dependsOn: node.dependsOn, rationale: node.rationale }) },
            }));
          }
          if (node.planItemKey && node.inputs && !prior?.inputs) {
            events.push(this.store.appendEvent(updated, {
              kind: "work_inputs_bound", actorType: "system", actorId: node.roleId, contentText: node.goal,
              payload: { ...payload, planItemKey: node.planItemKey, writeScope: node.writeScope, dependsOn: node.dependsOn, rationale: node.rationale,
                inputs: node.inputs, base: taskState.organization?.workerBatch?.base },
            }));
          }
          if (node.planItemKey && prior?.workerStage !== node.workerStage &&
              (node.workerStage === "merged" || node.workerStage === "conflict")) {
            events.push(this.store.appendEvent(updated, {
              kind: "work_progress", actorType: "system", actorId: node.roleId, contentText: node.goal,
              payload: { ...payload, stage: node.workerStage, planItemKey: node.planItemKey, audience: "progress" },
            }));
          }
          if (node.tier === "subagent" && node.commit && prior?.commit !== node.commit) {
            events.push(this.store.appendEvent(updated, {
              kind: "agent_artifact", actorType: "system", actorId: node.roleId, payload: { ...payload, commit: node.commit, turnId: node.completionTurnId },
            }));
          }
        }
      }
      return events;
    });
    this.publishState(updated);
    for (const event of recorded) {
      this.emit(room.id, "event.appended", event);
      if (event.kind === "commit_created") this.retention.onVerifiedChange(updated, event);
    }
    this.drainQueue(room.id);
    return updated;
  }

  private available(room: RoomRecord): void {
    if (this.closing || this.maintenance.has(room.id) || room.status === "stopping" || room.status === "needs_check") {
      conflict("Room is waiting for process or Git verification");
    }
    if (this.previousProcessIds(room).length) {
      conflict("The previous daemon's processes are still shutting down");
    }
  }

  private releaseMaintenance(roomId: string): void {
    this.maintenance.delete(roomId);
    this.drainQueue(roomId);
  }

  private previousProcessIds(room: RoomRecord): number[] {
    return (room.taskState.ownedProcessIds ?? []).filter((pid) => !this.turns.owns(room.id, pid) && processIdMayBeActive(pid));
  }

  async handoffPreview(roomId:string,preparedId:number) {
    const room = this.getRoom(roomId);
    for (const job of this.roomJobs(roomId)) {
      if (!this.active(job) || !job.handoff) continue;
      for (const turn of job.liveTurns.values()) {
        if (turn.roleId!==room.taskState.team?.astraRoleId || turn.handoff?.preparedEventId!==preparedId) continue;
        const view = await this.handoffs.view(room,preparedId,turn.handoff);
        if (this.active(job) && job.liveTurns.has(turn.turnId)) return view;
      }
    }
    return {kind:"stale",cases:[]};
  }

  private roomJobs(roomId: string): Job[] {
    const main = this.jobs.get(roomId);
    return [...(main ? [main] : []), ...(this.sideJobs.get(roomId) ?? [])];
  }

  private roleAssigned(roleId: string): boolean {
    return [...this.jobs.values(), ...[...this.sideJobs.values()].flatMap((jobs) => [...jobs])]
      .some((job) => job.roleIds.has(roleId));
  }

  private activeRoles(room: RoomRecord, jobs = this.roomJobs(room.id).filter((job) => this.active(job, room.taskState.mandateEpoch))): string[] {
    const nodes = jobs.some((job) => !job.side) ? room.taskState.organization?.nodes.filter((node) => node.status === "running") ?? [] : [];
    return [...new Set([...nodes.map((node) => node.roleId), ...jobs.flatMap((job) => job.side || !nodes.length ? [...job.roleIds] : [])])];
  }

  private publishState(room: RoomRecord, archivedAt?: number | null): void {
    this.emit(room.id, "room.state_changed", { ...this.roomState(room), ...(archivedAt !== undefined && { archivedAt }) });
  }

  private conversation(room: RoomRecord): RoomConversation | undefined {
    const stored = room.taskState.conversation;
    const focus = stored === undefined ? this.store.legacyConversation(room) : stored;
    return focus && this.store.getRole(focus.roleId) ? focus : undefined;
  }

  private organizationRole(room: RoomRecord) {
    const {organization: org, team} = room.taskState;
    if (!org || !team || org.phase === "done" || org.phase === "decision") return;
    if (org.phase === "neon") return team.neonRoleId;
    if (org.phase === "review" && org.engineering?.stage === "audit") return org.engineering.reviewerRoleId;
    if (org.workerBatch) return;
    return team.astraRoleId;
  }

  private conversationRouting(room: RoomRecord, jobs = this.roomJobs(room.id).filter(job => this.active(job, room.taskState.mandateEpoch)), includeResume = true):
    RoomConversationRouting & { displayState?: RoomDisplayState } {
    const focus = this.conversation(room);
    const routing: RoomConversationRouting & { displayState?: RoomDisplayState } = { conversationRoleId: focus?.roleId };
    if (room.archivedAt != null || room.taskState.processCheck || room.status === "needs_check" || room.status === "stopping") return routing;

    const suspended = hasUnfinishedTask(room.taskState) && !room.taskState.organization?.decision &&
      ["paused","interrupted_on_restart","awaiting_approval"].includes(room.status);
    const orgRole = suspended ? this.organizationRole(room) : undefined;
    if (orgRole) routing.organizationResumeRoleId = orgRole;
    if (focus) {
      // The chosen request owns the headline. An unrelated worker or an old suspended job does not.
      const live = jobs.some(job => job.side && job.sourceEventId === focus.requestEventId && job.roleIds.has(focus.roleId));
      const status = live ? "discussing" : this.store.conversationStopReason(room.id, focus) === "end_turn" ? "idle" : "paused";
      const needsDecision = !!room.taskState.organization?.decision || room.status === "awaiting_approval" ||
        suspended && room.taskState.organization?.phase !== "neon";
      const inboxGroup = needsDecision ? "decision" : live ? "running" : status === "paused" ? "decision" :
        jobs.length ? "running" : room.taskState.inboxGroup === "merge" ? "merge" : "idle";
      routing.displayState = { status, inboxGroup, conversationRoleId: focus.roleId };
      if (includeResume && !jobs.length && status === "paused") {
        routing.resumeTarget = { kind: "conversation", roleId: focus.roleId, requestEventId: focus.requestEventId,
          ...(this.store.directResumeAccess(room, focus) === "reconcile" && { reconcile: true }) };
        return routing;
      }
    }
    if (includeResume && !jobs.length && suspended && room.taskState.team) {
      routing.resumeTarget = { kind: "organization", roleId: orgRole ?? room.taskState.team.astraRoleId };
    }
    return routing;
  }

  private preview(room: RoomRecord, input: MessageInput) {
    const inherit = input.mode !== "work" && input.mode !== "steer" && input.mode !== "supplement" && !input.reviewTaskHead;
    return resolveMessageRoutePreview(input, this.store.listRoles(), room, {
      conversationRoleId: inherit ? this.conversation(room)?.roleId : undefined,
    });
  }

  private consult(route: MessageRoute, input: MessageInput) {
    return route.kind === "direct" && input.mode !== "work";
  }

  private asksAstraToContinue(room: RoomRecord, route: MessageRoute, input: MessageInput,
    intent: WorkIntent, current: CurrentProposal | undefined): boolean {
    const team = room.taskState.team;
    if (!team || input.reviewTaskHead || input.handoff) return false;
    if (input.proposal || input.mode === "work" && (input.proposalRef || current && intent.kind === "authorize")) return true;
    if (input.mode !== undefined) return false;
    const text = dialogueText(input.text, this.role(route.roleId).handle);
    const phase = room.taskState.organization?.phase;
    if (/^继续[。.!！]?$/u.test(text)) {
      return route.roleId === team.astraRoleId && (phase === "astra" || phase === "review") && this.conversationRouting(room).resumeTarget?.kind === "organization";
    }
    if (intent.kind !== "authorize") return false;
    if (route.roleId !== team.astraRoleId && route.roleId !== team.neonRoleId) {
      return current?.event.actorId === route.roleId;
    }
    if (route.roleId === team.neonRoleId && current && current.event.actorId !== team.neonRoleId &&
        !hasExplicitRecipient(input.text) && !/(?:方案|计划|路线|版|go\b)/iu.test(text)) return false;
    return true;
  }

  private runConversation(room: RoomRecord, focus: RoomConversation, prompt: string, previous?: RoomConversation,
    access: "edit" | "readonly" = "edit", allowActions = true, check?: WorkIntent) {
    const role = this.role(focus.roleId);
    const request = this.store.getEvent(room.workspaceId,focus.requestEventId);
    const {handoff,handoffWorkspaceOnly} = (request?.payload??{}) as {handoff?:MessageInput["handoff"]|true;handoffWorkspaceOnly?:boolean};
    if (handoff && role.id!==room.taskState.team?.astraRoleId) conflict("接手任务的主脑已更换。");
    const history = this.store.conversationReplies(room.id,focus);
    const sources = [...new Set([focus.anchorEventId, ...(previous ? [previous.requestEventId] : []),
      ...history.flatMap(reply => [reply.requestEventId,reply.id])])];
    let completed = false;
    const finished = this.begin(room, async job => {
      job.readOnlySide = access === "readonly" && !check && !handoff &&
        !(request?.payload as MessageInput)?.sourceEventIds?.length && !/复核|审查|评审|review/iu.test(prompt);
      if (handoff) {
        job.handoff = {query:dialogueText(request!.contentText!,role.handle),selection:handoff===true?undefined:handoff,workspaceOnly:handoffWorkspaceOnly};
        await this.organization.direct(job,role,prompt,{access:"readonly",allowActions:false});
      } else {
        job.conversationEventIds = sources;
        await this.organization.direct(job, role, prompt, { access, allowActions, conditionCheck: !!check });
        completed = this.active(job) && !job.unverified;
      }
    }, [role.id], focus.requestEventId, true);
    if (check) void finished.then(() => this.completeConditionalCheck(room.id, focus.requestEventId, check, completed))
      .catch(error => this.backgroundFailure(room.id, error));
  }

  // 仅不同角色的独立只读直聊可与主工程并行。
  private blocksWork(room: RoomRecord) {
    return this.roomJobs(room.id).some(job => !job.readOnlySide || job.roleIds.has(room.taskState.team!.astraRoleId));
  }

  private planningWithNeon(room: RoomRecord, route: MessageRoute, input: MessageInput) {
    return route.kind === "direct" && route.roleId === room.taskState.team?.neonRoleId && input.mode === "work" &&
      room.taskState.organization?.engineering?.stage === "implement" && this.jobs.has(room.id);
  }

  private busy(room: RoomRecord, route: MessageRoute, input: MessageInput) {
    const jobs = this.roomJobs(room.id);
    if (this.consult(route, input) || this.planningWithNeon(room, route, input)) return jobs.some(j => j.side && j.roleIds.has(route.roleId));
    if (input.mode === "work") return jobs.length > 0;
    return jobs.length > 0 && (route.kind === "neon" || this.activeRoles(room).includes(route.roleId));
  }

  private shouldQueue(room: RoomRecord, route: MessageRoute, input: MessageInput): boolean {
    if (input.mode === "queue") {
      return room.status !== "idle" || this.roomJobs(room.id).length > 0 || this.store.hasQueuedMessage(room.id);
    }
    return this.busy(room, route, input) || (route.kind === "neon" || (input.mode === "work" && !this.planningWithNeon(room,route,input)) ? this.store.hasQueuedMessage(room.id)
      : this.drainingQueues.get(room.id)?.roleId === route.roleId);
  }

  private publishQueue(roomId: string): RoomQueueItem[] {
    const queue = this.store.queueItems(roomId);
    this.emit(roomId, "room.queue_changed", { queue });
    return queue;
  }

  cancelQueued(roomId: string, id?: string): { queue: RoomQueueItem[] } {
    this.getRoom(roomId);
    const deleted = this.store.deleteQueuedMessages(roomId, id);
    if (id !== undefined && !deleted) throw new HttpError(404, "Queued message not found");
    const queue = this.publishQueue(roomId);
    this.drainQueue(roomId);
    return { queue };
  }

  private requestDigest(input: MessageInput) {
    return createHash("sha256").update(JSON.stringify([input.text, input.mode, input.expectedEpoch, input.test,
      input.reviewTaskHead, input.attachments, input.fileReferences, input.sourceEventIds, ...(input.recipient ? [input.recipient] : []),
      ...(input.recipientRoleId ? [{ roleId: input.recipientRoleId }] : []),
      ...(input.handoff ? [{handoff:input.handoff}] : []),
      ...(input.proposalRef ? [{ proposalRef:input.proposalRef }] : []),
      ...(input.proposal ? [input.proposal] : [])])).digest("hex");
  }

  private replay(roomId: string, input: MessageInput): MessageResult | undefined {
    if (!input.requestId) return;
    const receipt = this.store.requestReceipt(roomId, input.requestId);
    if (!receipt) return;
    if (receipt.digest !== this.requestDigest(input)) conflict("requestId already used with different input");
    const result = JSON.parse(receipt.json) as MessageResult;
    if ("queued" in result && !this.store.hasQueuedMessage(roomId, result.item.id)) conflict("The queued request was cancelled");
    return result;
  }

  private receipt(roomId: string, input: MessageInput, result: MessageResult) {
    if (input.requestId) this.store.writeRequestReceipt(roomId, input.requestId, this.requestDigest(input), result);
    return result;
  }

  private enqueue(room: RoomRecord, input: MessageInput, route: MessageRoute): MessageResult {
    const roomId = room.id;
    const usage = this.store.queueUsage(roomId);
    if (usage.size >= maximumQueueSize) conflict("Room message queue is full");
    const imageBytes = input.attachments?.reduce((size, image) => size + image.data.length, 0) ?? 0;
    if (usage.imageBytes + imageBytes > maximumQueuedImageBytes) conflict("Queued images exceed the room queue limit");
    const item = { id: randomUUID(), text: input.text, roleIds: [route.roleId], createdAt: Date.now() };
    const plan = this.planningWithNeon(room, route, input);
    const direct = this.consult(route, input);
    // 显式排在本轮之后的独立消息只绑定收件人。自动排队的追问仍需核对原委托。
    const target = plan || direct && input.mode !== "queue" ? {
      taskSourceEventId: room.taskState.taskSourceEventId, plan,
      ...(plan && { revision: room.taskState.organization?.engineering?.acceptanceRevision }),
    } : undefined;
    const queuedConversation: QueuedConversation | undefined = direct
      ? { selected: this.conversation(room) ?? null, access: requestsReadOnly(input.text) ? "readonly" : "edit" } : undefined;
    this.store.transaction(() => {
      this.store.enqueueMessage(roomId, item, JSON.stringify({...input, ...(target && {queuedTarget:target}),
        queuedRoute: route, queuedConversation}), imageBytes);
      this.receipt(roomId, input, { queued: true, item });
    });
    this.publishQueue(roomId);
    this.drainQueue(roomId);
    return { queued: true, item };
  }

  startQueuedMessages(): void {
    this.queuesReady = true;
    for (const roomId of this.store.queuedRoomIds()) this.drainQueue(roomId);
  }

  private canDrain(room: RoomRecord, side = false): boolean {
    if (room.archivedAt != null || this.closing || this.maintenance.has(room.id) || this.previousProcessIds(room).length) return false;
    if (side) return room.status !== "stopping" && room.status !== "needs_check";
    return !room.taskState.organization?.decision && ["idle","discussing","coding","auditing"].includes(room.status);
  }

  private queueBlockedByTurn(room: RoomRecord, route: MessageRoute, input: MessageInput): boolean {
    if (input.mode === "queue") return room.status !== "idle" || this.roomJobs(room.id).length > 0;
    return this.busy(room, route, input) || route.kind === "neon" && room.status !== "idle";
  }

  private drainQueue(roomId: string): void {
    if (!this.queuesReady || this.closing) return;
    const existing = this.drainingQueues.get(roomId);
    if (existing) {
      existing.rerun = true;
      return;
    }
    if (!this.store.hasQueuedMessage(roomId)) return;
    const drain: QueueDrain = { rerun: false, finished: Promise.resolve().then(async () => {
      for (;;) {
        const room = this.store.getRoom(roomId);
        if (!room) return;
        const head = this.store.queueHead(roomId);
        if (!head) return;
        const {queuedTarget,queuedRoute:route,queuedConversation,...input} = JSON.parse(head.input) as MessageInput & {
          queuedRoute: MessageRoute; queuedConversation?: QueuedConversation; queuedTarget?: {taskSourceEventId?:number;plan:boolean;revision?:number} };
        const side = route.kind === "direct" && input.mode !== "queue" && input.mode !== "work";
        if (!this.canDrain(room,side)) return;
        const stale = queuedTarget && (room.taskState.taskSourceEventId !== queuedTarget.taskSourceEventId ||
          queuedTarget.plan && (!this.planningWithNeon(room,route,input) ||
            room.taskState.organization?.engineering?.acceptanceRevision !== queuedTarget.revision));
        if (!stale && this.queueBlockedByTurn(room, route, input)) return;
        drain.roleId = route.roleId;
        try {
          if (stale) conflict("排队期间原委托已变更，此消息未派发。");
          if (!await this.send(room, input, head.id, route, queuedConversation) && this.store.hasQueuedMessage(roomId, head.id)) return;
        } catch (error) {
          if (!(error instanceof HttpError)) throw error;
          const current = this.store.getRoom(roomId);
          if (!current || !this.canDrain(current,side) || this.messageContextChanged(room, current)) return;
          const event = this.store.transaction(() => {
            if (this.store.deleteQueuedMessages(roomId, head.id)) {
              return this.store.appendEvent(current, system("stopped", "Queued message could not be sent: " + error.message, { queueItemId: head.id }));
            }
          });
          if (event) {
            this.publishQueue(roomId);
            this.emit(roomId, "event.appended", event);
          }
        } finally {
          drain.roleId = undefined;
        }
      }
    }).catch((error: unknown) => {
      console.error("Could not drain room queue:", errorMessage(error));
    }).finally(() => {
      this.drainingQueues.delete(roomId);
      if (drain.rerun) this.drainQueue(roomId);
    }) };
    this.drainingQueues.set(roomId, drain);
  }

  private active(job: Job, epoch?: number): boolean {
    if (job.controller.signal.aborted) return false;
    // Direct turns have their own lifetime. Room Stop still revokes each of them.
    if (job.side) return this.sideJobs.get(job.roomId)?.has(job) === true;
    return job.epoch === (epoch ?? this.getRoom(job.roomId).taskState.mandateEpoch);
  }

  private current(job: Job): RoomRecord {
    if (!this.active(job)) throw new Error("Room authorization was revoked");
    return this.getRoom(job.roomId);
  }

  private begin(room: RoomRecord, work: (job: Job) => Promise<void>, roleIds: string[], sourceEventId?: number, side = false) {
    if (!side && this.jobs.has(room.id)) conflict("A room turn is already running");
    const job: Job = {
      roomId: room.id, sourceEventId, side, epoch: room.taskState.mandateEpoch, controller: new AbortController(), roleIds: new Set(roleIds),
      agents: new Map(), liveTurns: new Map(), unverified: false, finished: Promise.resolve(),
    };
    if (side) {
      const ongoing = this.sideJobs.get(room.id) ?? new Set<Job>();
      ongoing.add(job);
      this.sideJobs.set(room.id, ongoing);
    } else this.jobs.set(room.id, job);
    this.publishState(room);
    job.finished = Promise.resolve().then(async () => {
      try {
        await work(job);
      } finally {
        if (job.unverified) throw new ProcessExitUnconfirmedError("Could not verify a room process exited");
      }
    }).catch((error: unknown) => {
      const current = this.getRoom(job.roomId);
      if (job.side) {
        if (error instanceof ProcessExitUnconfirmedError) {
          this.backgroundFailure(job.roomId, error);
          throw error;
        }
        if (this.active(job) && !(error instanceof TurnCancelledError)) {
          this.append(current, system("paused", "Direct conversation ended: " + errorMessage(error), { sideDiscussion: true }));
        }
        return;
      }
      if (!this.active(job)) {
        this.append(current, { ...system("stopped", "Old turn ended after authorization was revoked"), mandateEpoch: job.epoch });
        if (error instanceof ProcessExitUnconfirmedError) throw error;
        return;
      }
      const unverified = error instanceof ProcessExitUnconfirmedError || error instanceof WorkspaceProvisioningError;
      const provider = error instanceof AcpProviderError;
      const blocked = provider && error.kind === "quota_exhausted";
      this.change(current, unverified ? "needs_check" : blocked ? "awaiting_approval" : "paused", {
        pauseReason: errorMessage(error),
        ...this.processFailureState(current, error),
        ...(job.protectionFailed && job.created && { ...taskLocation(job.created), setup: { status: "failed", detail: errorMessage(error) } }),
      }, system(blocked ? "quota_exhausted" : "paused", errorMessage(error),
        error instanceof AcpConfigurationError ? { configOptions: error.configOptions } : undefined));
    }).finally(() => {
      if (job.side) {
        const ongoing = this.sideJobs.get(room.id);
        ongoing?.delete(job);
        if (!ongoing?.size) this.sideJobs.delete(room.id);
      } else if (this.jobs.get(room.id) === job) this.jobs.delete(room.id);
      const current = this.store.getRoom(room.id);
      if (current && job.side && !this.roomJobs(room.id).length && current.status === "discussing") this.change(current, "idle", {});
      else if (current) this.publishState(current);
      this.drainQueue(room.id);
    });
    void job.finished.catch(() => {});
    return job.finished;
  }

  async readAttachment(roomId: string, id: string) {
    this.getRoom(roomId);
    const image = attachmentIdPattern.test(id) && this.store.getMessageImage(roomId, id);
    if (!image) throw new HttpError(404, "Image attachment not found");
    return { mimeType: image.mimeType, bytes: await this.attachments.read(roomId, image) };
  }

  async sendMessage(roomId: string, input: MessageInput): Promise<MessageResult> {
    const room = this.getRoom(roomId);
    requireUnarchived(room);
    const existing = this.replay(roomId, input);
    if (existing) return existing;
    if (input.mode === "queue" && !this.closing && this.steering.has(roomId) && room.status !== "needs_check") {
      return this.enqueue(room, input, this.messageRoute(room, input).route);
    }
    this.available(room);
    return (await this.send(room, input))!;
  }

  private messageRoute(room: RoomRecord, input: MessageInput, queuedRoute?: MessageRoute): RoutedMessage {
    let route = queuedRoute ?? this.preview(room, input);
    if (queuedRoute && (!this.store.getRole(queuedRoute.roleId) || queuedRoute.kind === "neon" && queuedRoute.roleId !== room.taskState.team?.neonRoleId)) {
      conflict("排队消息的接收角色已更改，请重新选择。");
    }
    if (route.kind === "invalid") throw new HttpError(route.status, route.message);
    if (input.handoff) {
      if (route.kind!=="direct" || input.recipientRoleId!==route.roleId || route.roleId!==room.taskState.team?.astraRoleId || queuedRoute ||
          this.roomJobs(room.id).length || this.store.hasQueuedMessage(room.id)) conflict("当前房间或主脑已变化，请重新选择。");
      this.handoffs.validate(room,input.handoff,input.text);
    }
    const currentProposal = this.proposals.current(room);
    const intent = parseWorkIntent(input.text, {
      roleHandle: this.role(route.roleId).handle, hasActiveWork: hasUnfinishedTask(room.taskState), proposal: currentProposal,
      newerConversation: !!currentProposal && Math.max(room.taskState.conversation?.requestEventId ?? 0, room.taskState.taskSourceEventId ?? 0) > currentProposal.event.id &&
        !(route.roleId === room.taskState.team?.astraRoleId && hasExplicitRecipient(input.text)),
    });
    if (intent.kind === "revise" && !queuedRoute && !input.mode && !input.recipientRoleId && !hasExplicitRecipient(input.text) &&
        room.taskState.team && this.jobs.has(room.id)) route = { kind: "direct", roleId: room.taskState.team.astraRoleId };
    if (intent.readOnly) {
      if (input.mode === "work" || input.mode === "steer" || input.proposal) {
        conflict("只读要求不能同时授权工程执行。请直接发送调查问题。");
      }
      // 旧队列可能将只读提问记成 Neon 接待。保留原收件人，避免启动可写流程。
      if (route.kind === "neon") route = { kind: "direct", roleId: route.roleId };
    }
    if (intent.kind === "conditional" && (queuedRoute || input.mode && !(input.mode === "work" && input.proposal) ||
        this.roomJobs(room.id).length || this.store.hasQueuedMessage(room.id))) {
      conflict("条件核对不能排队或套用其他发送模式，请等当前回合结束。");
    }
    if (input.mode === "work" && (intent.kind === "stop" || intent.kind === "switch_mainline")) {
      conflict("这条消息带有条件或停止语义，不能直接授权工程执行。");
    }
    if (input.mode === "consult" && route.kind !== "direct") throw new HttpError(400, "点名要咨询的角色，例如 @astra");
    const proposalRef = input.proposal && input.proposalRef ? { ...input.proposal, ...input.proposalRef } : input.proposalRef ?? input.proposal;
    if (proposalRef) {
      if (!currentProposal) conflict("当前没有可绑定的待执行方案，请重新核对。");
      if (proposalRef.eventId !== currentProposal.event.id) conflict("方案已更新，请重新查看当前版本。");
      if (proposalRef.version !== undefined && proposalRef.version !== currentProposal.version) conflict("方案版本已变化，请重新查看当前版本。");
    }
    if (proposalRef?.selectedOptionId) {
      const selected = resolveProposalOption(currentProposal?.options, proposalRef.selectedOptionId).option;
      if (!selected || intent.optionId && intent.optionId !== selected.id) conflict("所选方案与消息中的指示不一致。");
      intent.optionId = selected.id;
    }
    const approval = this.asksAstraToContinue(room, route, input.mode === "queue" ? { ...input, mode: undefined } : input, intent, currentProposal);
    if (!intent.optionId && currentProposal?.options?.length === 1) intent.optionId = currentProposal.options[0]!.id;
    if (input.proposal && !approval) conflict("当前房间或接收人已变化，请重新查看方案。");
    if (approval && (queuedRoute || this.blocksWork(room) || this.store.hasQueuedMessage(room.id))) {
      conflict("执行指令不能排队套用到后续方案。请等当前回合完成后核对方案。");
    }
    if (input.mode === "work") {
      if (!input.proposal && route.kind === "direct" && route.roleId === room.taskState.team?.neonRoleId &&
        hasUnfinishedTask(room.taskState) && !this.planningWithNeon(room,route,input)) conflict("当前委托不在可登记子任务的实现阶段。");
      if (!room.taskState.team || (route.kind === "direct" && ![room.taskState.team.astraRoleId, room.taskState.team.neonRoleId].includes(route.roleId)
          && !(input.proposal && currentProposal?.event.actorId === route.roleId))) {
        throw new HttpError(400, "该角色可以在对话中转交提案，直接执行请交给本房间的 Astra。");
      }
    }
    if (input.sourceEventIds?.some(id => this.store.getEvent(room.workspaceId,id)?.roomId !== room.id)) throw new HttpError(400, "Source must belong to this room");
    if (input.reviewTaskHead) {
      const team = room.taskState.team;
      const singleOwner = !team?.neonRoleId && route.roleId === team?.astraRoleId && input.mode === "work" &&
        input.recipient === "team" && !hasExplicitRecipient(input.text);
      if ((route.kind !== "neon" && !singleOwner) || room.taskState.finalCommitSha !== input.reviewTaskHead) {
        conflict("Review comments must target the current reviewed task");
      }
    }
    return { route, proposal: currentProposal, intent, approval };
  }

  private messageContextChanged(opening: RoomRecord, current: RoomRecord): boolean {
    return current.taskState.mandateEpoch !== opening.taskState.mandateEpoch || current.taskState.worktreePath !== opening.taskState.worktreePath;
  }

  private async send(opening: RoomRecord, input: MessageInput, queuedId?: string, queuedRoute?: MessageRoute,
    queuedConversation?: QueuedConversation): Promise<MessageResult | undefined> {
    const roomId = opening.id;
    const { fileReferences, attachments, reviewTaskHead } = input;
    const routed = this.messageRoute(opening, input, queuedRoute);
    const route = routed.route;
    if (!fileReferences?.length && !attachments?.length && !reviewTaskHead) {
      return this.dispatchMessage(opening, input, routed, {}, queuedId, undefined, queuedConversation);
    }
    if (!routed.approval && input.mode !== "steer" && input.mode !== "supplement" && queuedId === undefined && this.shouldQueue(opening, route, input)) return this.enqueue(opening, input, route);
    if (reviewTaskHead) {
      const root = await this.delivery.fileRoot(roomId, "task").catch(roomFileError);
      const actual = await this.delivery.taskSnapshot(root);
      if (actual?.head !== reviewTaskHead || actual.worktreeTree !== opening.taskState.lastAuditedTreeSha ||
        actual.indexTree !== actual.worktreeTree) conflict("The task branch, worktree or index changed after review");
    }
    if (fileReferences) {
      for (const reference of fileReferences) await this.validateFileReference(roomId, reference);
    }
    const saved = await this.attachments.save(roomId, attachments ?? []);
    let recorded = false;
    try {
      const current = this.getRoom(roomId);
      if (queuedId === undefined) {
        const existing = this.replay(roomId, input);
        if (existing) return existing;
      }
      if (this.messageContextChanged(opening, current)) {
        if (queuedId !== undefined) return;
        conflict("Room changed while preparing attachment or file references. Send the message again.");
      }
      const routedCurrent = this.messageRoute(current, input, queuedRoute);
      const route = routedCurrent.route;
      if (queuedId === undefined) {
        requireUnarchived(current);
        this.available(current);
      } else if (!this.canDrain(current, route.kind === "direct" && input.mode !== "queue" && input.mode !== "work")) return;
      const media = { ...(saved.length && { attachments: saved }), ...(fileReferences?.length && { fileReferences }) };
      return await this.dispatchMessage(current, input, routedCurrent, media, queuedId, () => { recorded = true; }, queuedConversation);
    } finally {
      if (!recorded) await this.attachments.discard(roomId, saved);
    }
  }

  // Queue ownership, the human event and its resumable state must move together.
  private recordMessage(room: RoomRecord, input: MessageInput, payload: object, nextState: (id: number) => RoomRecord,
    queuedId?: string, onRecord?: () => void, { decision, authorization }: { decision?: DecisionCard; authorization?: CheckedAuthorization } = {}) {
    const accepted = this.store.transaction(() => {
      if (queuedId !== undefined && !this.store.deleteQueuedMessages(room.id, queuedId)) return;
      const event = this.store.appendEvent(room, authorization
        ? system("work_progress", "条件核对通过，复用原授权开工。", { ...payload, stage: "conditional_authorized",
            requestEventId: authorization.eventId, taskSourceEventId: authorization.eventId, conditionCheckEventId: authorization.checkEventId })
        : { kind: "human_message", actorType: "human", actorId: "operator", contentText: input.text, payload });
      const next = nextState(authorization?.eventId ?? event.id);
      if (next !== room) this.store.updateRoom(next);
      const card = decision && this.store.appendEvent(next, system("decision_requested", decision.question,
        { ...decision, taskSourceEventId: next.taskState.taskSourceEventId }));
      this.receipt(room.id, input, event);
      return { event, next, card };
    });
    if (!accepted) return;
    onRecord?.();
    if (queuedId !== undefined) this.publishQueue(room.id);
    this.emit(room.id, "event.appended", accepted.event);
    if (accepted.card) this.emit(room.id, "event.appended", accepted.card);
    return accepted;
  }

  private async dispatchMessage(room: RoomRecord, input: MessageInput, routed: RoutedMessage, media: MessageMedia,
    queuedId?: string, onRecord?: () => void, queuedConversation?: QueuedConversation): Promise<MessageResult | undefined> {
    const { route, proposal, intent: workIntent } = routed;
    const natural = input.mode === undefined && queuedId === undefined && !input.handoff && !input.reviewTaskHead;
    if (natural && workIntent.kind === "stop") return this.handleStopMessage(room, input, media, routed, onRecord);
    if (workIntent.kind === "conditional") return this.handleConditionalMessage(room, input, routed, media, onRecord);

    // 只改变路由，不改写输入。去重、记录和重试始终使用同一份原始请求。
    const active = natural && hasUnfinishedTask(room.taskState);
    if (input.mode === "supplement" || active && workIntent.kind === "supplement") {
      const org = room.taskState.organization;
      if (input.test || input.reviewTaskHead || route.kind === "direct" && ![room.taskState.team?.neonRoleId,room.taskState.team?.astraRoleId].includes(route.roleId)) throw new HttpError(400, "补充材料不能更改验收命令或执行角色");
      if (!org || org.phase === "done" || org.engineering?.result || org.engineering?.publishing || input.mode === "supplement" && room.taskState.mandateEpoch !== input.expectedEpoch) conflict("The work or epoch no longer accepts material");
      const accepted = this.recordMessage(room, input,
        { ...media, mode: "supplement", taskSourceEventId: room.taskState.taskSourceEventId, sourceEventIds: input.sourceEventIds },
        id => this.updatedRoom(room, room.status, {
          ...room.taskState,
          organization: { ...org, materialEventIds: [...(org.materialEventIds ?? []), id],
            sourceEventIds: [...new Set([...(org.sourceEventIds ?? []), ...(input.sourceEventIds ?? [])])] },
        }), queuedId, onRecord);
      if (accepted) this.publishState(accepted.next);
      return accepted?.event;
    }
    if (input.mode === "steer" || active && workIntent.kind === "revise" && this.jobs.has(room.id) &&
        (route.kind === "neon" || route.roleId === room.taskState.team?.astraRoleId)) return this.steer(room, input, route, media, onRecord);
    if (queuedId !== undefined) {
      if (this.queueBlockedByTurn(room, route, input)) return;
    } else if (!routed.approval && this.shouldQueue(room, route, input)) return this.enqueue(room, input, route);
    const role = this.role(route.roleId);
    const selected = this.conversation(room);
    const before = queuedId === undefined ? selected : queuedConversation?.selected;
    const eligible = route.kind==="direct" && role.id===room.taskState.team?.astraRoleId && input.mode!=="work" &&
      !input.test && !input.attachments?.length && !input.fileReferences?.length && !input.sourceEventIds?.length && !input.reviewTaskHead;
    const handoff = input.handoff ?? (eligible ? this.handoffs.forMessage(room,dialogueText(input.text,role.handle),before) : undefined);
    if (!handoff && routed.approval) {
      const resume = hasUnfinishedTask(room.taskState) && !this.canReplaceReception(room);
      const target = proposal?.event.id ?? (resume ? room.taskState.taskSourceEventId : undefined);
      if ((!input.proposal || workIntent.kind === "authorize") &&
          target && this.store.tasks.afterProposal(room.id,target)) {
        conflict("接手后不能自动执行较早的本房间任务，请明确核对原方案或恢复目标。");
      }
      if (input.proposal || proposal || resume) {
        return this.acceptDialogueWork(room, input, media, workIntent, { current: proposal, resume, onRecord });
      }
    }
    const planning = this.planningWithNeon(room, route, input);
    if (room.taskState.team && !planning && !queuedId && !input.reviewTaskHead && !handoff &&
        (input.mode === undefined || input.mode === "work")) {
      const recipient = input.mode === "work" && !hasExplicitRecipient(input.text) && !input.recipient && !input.recipientRoleId && before
        ? this.role(before.roleId) : role;
      const delegation = delegationIntent(input.text, this.store.listRoles(), recipient);
      if (delegation && !["readonly", "conditional", "stop", "switch_mainline"].includes(workIntent.kind)) {
        if (hasUnfinishedTask(room.taskState) || this.roomJobs(room.id).length || this.store.hasQueuedMessage(room.id)) {
          conflict("房间已有未完成的任务。请先恢复或结束它，原任务已保留。");
        }
        const current = delegation.continuePlan ? proposal : undefined;
        if (current && this.store.tasks.afterProposal(room.id, current.event.id)) conflict("请先核对接手前的方案。");
        return this.acceptDialogueWork(room, input, media, workIntent, { current, onRecord, intent: delegation });
      }
    }
    if (route.kind === "neon" || input.mode === "work" && !planning) {
      if (hasUnfinishedTask(room.taskState)) conflict("当前委托尚未结束，可点名咨询、补充材料或恢复任务。");
      if (room.taskState.organization?.decision) conflict("Respond on the open decision card");
      return this.startWork(room, input, media, workIntent, queuedId, onRecord);
    }
    // 只读原话优先，旧队列没有明确记录编辑权限时仍按只读投递。
    const directAccess = handoff || workIntent.readOnly ||
      queuedId !== undefined && queuedConversation?.access !== "edit"
      ? "readonly" : "edit";
    const previous = before?.roleId === role.id ? before : undefined;
    // A queued answer belongs to its original addressee; dequeue must not reclaim focus after a later role switch.
    const selectRecipient = selected?.roleId === role.id || selected?.requestEventId === before?.requestEventId;
    const payload = { ...media, mode: input.mode, handoff, taskSourceEventId: room.taskState.taskSourceEventId,
      ...(handoff && this.handoffs.workspaceOnly(room,input.text,before) && {handoffWorkspaceOnly:true}),
      sourceEventIds: input.sourceEventIds, ...(!planning && { recipientRoleId: role.id, directAccess }) };
    let focus: RoomConversation | undefined;
    const accepted = this.recordMessage(room, input, payload, id => {
      if (!planning) focus = { roleId: role.id, requestEventId: id, anchorEventId: previous?.anchorEventId ?? id };
      const showDiscussion = room.status === "idle" ||
        !hasUnfinishedTask(room.taskState) && ["interrupted_on_restart", "paused"].includes(room.status);
      if (!showDiscussion && !focus) return room;
      return this.updatedRoom(room, showDiscussion ? "discussing" : room.status, {
        ...room.taskState, ...(showDiscussion && { pauseReason: undefined }),
        ...(focus && selectRecipient && { conversation: focus }),
      });
    }, queuedId, onRecord);
    if (!accepted) return;
    const { event, next } = accepted;
    if (focus) {
      this.runConversation(next, focus, input.text, previous, directAccess);
    } else {
      this.begin(next, job => this.organization.planWithNeon(job, input.text), [role.id], event.id, true);
    }
    return event;
  }

  private async handleStopMessage(room: RoomRecord, input: MessageInput, media: MessageMedia,
    { intent, proposal: current }: RoutedMessage, onRecord?: () => void): Promise<MessageResult> {
    const accepted = this.recordMessage(room, input,
      { ...media, mode: "stop", taskSourceEventId: room.taskState.taskSourceEventId,
        ...(intent.cancelProposal && current && { proposalEventId: current.event.id }) },
      id => {
        let mainline = blockPending(room.taskState.mainline, id);
        if (intent.cancelProposal) {
          if (current) mainline = markMainlineProposal(mainline, current.event.id, "withdrawn", id);
          mainline = setAuthorizationStatus(mainline, "withdrawn", id);
        }
        return this.updatedRoom(room, room.status, { ...room.taskState,
          ...(intent.cancelProposal && { proposalsClearedThrough: id }), ...(mainline && { mainline }) });
      }, undefined, onRecord);
    if (!accepted) throw new HttpError(409, "消息未能记录，请重试。");
    if (this.roomJobs(room.id).length || ["discussing", "coding", "auditing"].includes(room.status)) await this.stop(room.id);
    else this.publishState(accepted.next);
    return accepted.event;
  }

  private async handleConditionalMessage(room: RoomRecord, input: MessageInput, routed: RoutedMessage, media: MessageMedia,
    onRecord?: () => void): Promise<MessageResult> {
    const route = routed.route;
    const intent = routed.intent;
    const team = room.taskState.team;
    if (!team) conflict("请先配置房间团队。");
    const conditional = intent.conditional!;
    const roleId = route.kind === "direct" ? route.roleId : team.astraRoleId;
    const role = this.role(roleId);
    const selected = this.conversation(room);
    const previous = selected?.roleId === role.id ? selected : undefined;
    const current = routed.proposal;
    const options = current?.options;
    const selectedOptionId = intent.optionId;
    // 核对前冻结起点；其间分支即使同名换了 HEAD，也不能沿用检查结果。
    let target: NonNullable<RoomMainline["pendingConditional"]>["target"];
    const lead = role.id === team.astraRoleId || role.id === team.neonRoleId;
    if (current && lead && !hasUnfinishedTask(room.taskState) && !this.store.tasks.afterProposal(room.id, current.event.id) &&
        !intent.optionUnresolved && (!options?.length || selectedOptionId)) {
      const resolved = await this.proposals.resolveTarget(room, current, { worktree: intent.worktree, approval: input.proposal, selectedOptionId });
      const latest = this.getRoom(room.id);
      const replay = this.replay(room.id, input);
      if (replay) return replay;
      if (latest.updatedAt !== room.updatedAt || this.messageContextChanged(room, latest) || this.roomJobs(room.id).length ||
          this.proposals.current(latest)?.event.id !== current.event.id) conflict("核对目标时方案发生变化，请查看最新要求。");
      target = { branch: resolved.createdFrom ?? resolved.defaultBranch, head: resolved.head!,
        ...(resolved.createdFrom && { newBranch: resolved.defaultBranch }) };
    }
    const allowNext = target ? "verify_then_work" as const : "verify_only" as const;
    let focus: RoomConversation | undefined;
    const accepted = this.recordMessage(room, input,
      { ...media, mode: "consult", taskSourceEventId: room.taskState.taskSourceEventId,
        conditional, test: input.test, proposalEventId: current?.event.id, proposalVersion: current?.version,
        sourceEventIds: input.sourceEventIds, recipientRoleId: role.id, directAccess: "readonly" },
      id => {
        focus = { roleId: role.id, requestEventId: id, anchorEventId: previous?.anchorEventId ?? id };
        const withConstraints = intent.constraints.length
          ? nextMainline(room.taskState.mainline, { constraints: addMainlineConstraints(room.taskState.mainline, intent.constraints, id) }, id)
          : room.taskState.mainline;
        const mainline = setPendingConditional(withConstraints, {
          requestEventId: id, ...(current && { proposalEventId: current.event.id, proposalVersion: current.version }),
          ...(selectedOptionId && { selectedOptionId }),
          target,
          premises: conditional.premises.map(p => p.slice(0, 200)), allowNext, status: "pending", createdAt: Date.now(),
        });
        const showDiscussion = room.status === "idle" ||
          !hasUnfinishedTask(room.taskState) && ["interrupted_on_restart", "paused"].includes(room.status);
        return this.updatedRoom(room, showDiscussion ? "discussing" : room.status, {
          ...room.taskState, ...(showDiscussion && { pauseReason: undefined }), mainline, conversation: focus,
        });
      }, undefined, onRecord);
    if (!accepted || !focus) throw new HttpError(409, "条件检查未能记录，请重试。");
    const prompt = "This is a conditional work request. Verify these premises with read-only tools before any implementation: " +
      JSON.stringify(conditional.premises) + "\nOriginal request: " + input.text +
      "\nReport which premises hold, which are missing, and the evidence. Do not modify files, do not start implementation and do not create branches; the host checks the structured evidence against the original authorization.";
    this.runConversation(accepted.next, focus, prompt, previous, "readonly", true, intent);
    return accepted.event;
  }

  private blockConditional(room: RoomRecord, pending: NonNullable<RoomMainline["pendingConditional"]>,
    status: "blocked" | "superseded" = "blocked") {
    const current = room.taskState.mainline?.pendingConditional;
    if (!current || current.requestEventId !== pending.requestEventId || !["pending", "satisfied"].includes(current.status)) return;
    const event = system("work_progress", status === "superseded" ? "方案已变化，条件核对结果未用于开工。" : "条件核对未通过或未正常完成，未开工。", {
      stage: "conditional_blocked", requestEventId: current.requestEventId,
      proposalEventId: current.proposalEventId, proposalVersion: current.proposalVersion, status,
    });
    this.appendWithState(room, room.status, event, recorded => ({
      mainline: nextMainline(room.taskState.mainline, { pendingConditional: { ...current, status } }, recorded.id),
    }));
  }

  // 回执只说明核对结果。仅发起核对的这次直聊正常结束后可以消费，取消、失败和重启都不会重放。
  private async completeConditionalCheck(roomId: string, sourceId: number, intent: WorkIntent, completed: boolean) {
    if (this.closing || this.maintenance.has(roomId)) return;
    const room = this.getRoom(roomId);
    const pending = room.taskState.mainline?.pendingConditional;
    if (pending?.requestEventId !== sourceId || pending.status !== "pending") return;
    const { result, target, proposalEventId, proposalVersion, selectedOptionId } = pending;
    if (!completed || !result?.satisfied || !target || pending.allowNext !== "verify_then_work" ||
        room.status !== "idle" || room.archivedAt != null || room.taskState.processCheck || hasUnfinishedTask(room.taskState) ||
        this.roomJobs(roomId).length || this.store.hasQueuedMessage(roomId)) return this.blockConditional(room, pending);

    const current = this.proposals.current(room);
    if (!current || current.event.id !== proposalEventId || current.version !== proposalVersion) {
      return this.blockConditional(room, pending, "superseded");
    }
    const original = this.store.getEvent(room.workspaceId, sourceId);
    if (!original || original.roomId !== roomId || original.kind !== "human_message" || !original.contentText ||
        this.store.withdrawnMessage(original) || this.store.tasks.afterProposal(roomId, current.event.id)) {
      return this.blockConditional(room, pending);
    }
    const proposal = { eventId: proposalEventId, version: proposalVersion, selectedOptionId,
      branch: target.branch, head: target.head, newBranch: target.newBranch };
    try {
      const { test, sourceEventIds } = original.payload as MessageInput;
      await this.acceptDialogueWork(room, { text: original.contentText, proposal, test, sourceEventIds }, {}, intent,
        { current, authorization: { eventId: sourceId, checkEventId: result.eventId } });
    } catch (error) {
      const latest = this.store.getRoom(roomId);
      if (latest) this.blockConditional(latest, pending);
      console.warn("条件核对后未能自动开工", errorMessage(error));
    }
  }

  private canReplaceReception(room: RoomRecord): boolean {
    const { organization: org, taskSourceEventId, worktreePath } = room.taskState;
    return org?.phase === "neon" && taskSourceEventId !== undefined &&
      !worktreePath && !org.decision && !org.evidence && org.nodes.every(node => node.tier === "neon") &&
      !this.store.intakeMayHaveWritten(room.id, taskSourceEventId);
  }

  private canSwitchToAstra(room: RoomRecord, event: RoomEvent) {
    return (room.status === "paused" || room.status === "interrupted_on_restart") &&
      event.actorId === room.taskState.team?.astraRoleId && this.canReplaceReception(room);
  }

  async pendingProposal(roomId: string): Promise<RoomProposal | undefined> {
    const room = this.getRoom(roomId);
    if (room.archivedAt != null ||
      !room.taskState.team || room.taskState.processCheck || this.roomJobs(room.id).length ||
      hasUnfinishedTask(room.taskState) && !this.canReplaceReception(room)) return;
    const current = this.proposals.current(room);
    if (!current) return;
    const { event, plan } = current;
    const { targets, selected, targetIssue, bases, newBranch, baseBranch } = await this.proposals.targets(room, current);
    return {
      eventId: event.id, seq: event.seq, summary: event.contentText!,
      version: current.version, mainlineRevision: current.mainlineRevision,
      ...(room.taskState.mainline?.goal?.title && { goal: room.taskState.mainline.goal.title }),
      ...(plan.basedOnEventId !== undefined && { basedOnEventId: plan.basedOnEventId }),
      ...(current.options?.length && { options: current.options }),
      ...(plan.unresolved?.length && { unresolved: plan.unresolved }),
      ...(activeMainlineConstraints(room.taskState.mainline).length && {
        constraints: activeMainlineConstraints(room.taskState.mainline).map(item => item.text),
      }),
      status: room.taskState.mainline?.proposal?.eventId === event.id ? room.taskState.mainline.proposal.status : "open",
      ...(this.store.tasks.afterProposal(room.id,event.id) && {requireExplicitReview:true}),
      ...(this.canSwitchToAstra(room, event) && { canSwitchToAstra: true }),
      roleId: event.actorType === "agent" ? event.actorId : plan.roleId ?? room.taskState.team.astraRoleId,
      branches: targets.map(({ defaultBranch, head }) => ({ branch: defaultBranch, head })),
      bases, baseBranch, newBranch, delegation:plan.delegation,
      suggestedBranch: selected?.defaultBranch, targetIssue,
    };
  }

  private async acceptDialogueWork(opening: RoomRecord, input: MessageInput, media: MessageMedia, workIntent: WorkIntent,
    { current, resume = false, intent, onRecord, authorization }: {
      current?: CurrentProposal; resume?: boolean; intent?: ReturnType<typeof delegationIntent>;
      onRecord?: () => void; authorization?: CheckedAuthorization;
    }): Promise<MessageResult | undefined> {
    const previous = opening.taskState.organization;
    const proposal = current?.event;
    const selectedOptionId = current && workIntent.optionId;
    if (workIntent.optionUnresolved || current?.options?.length && !selectedOptionId) {
      const choices = current?.options?.map(o => o.id + ". " + o.label).join("；") ?? "当前方案没有可识别的选项";
      conflict("请先选择方案中的具体选项：" + choices);
    }
    if (resume) {
      if (input.proposal || previous!.decision) conflict("请先处理这项工作尚未决定的问题。");
      if (!["paused", "interrupted_on_restart", "awaiting_approval"].includes(opening.status)) conflict("当前事项仍在处理。");
      if (proposal && proposal.id !== previous!.conversationPlanEventId) conflict("当前还有一项工程未完成。请先核对已保留的产出，再决定是否用新方案替换。");
      if (workIntent.worktree) conflict("续做沿用原工作树。请先核对当前任务，再更改目标。");
    }
    let target = previous?.target;
    const delegation = intent ? { ...intent.delegation, reviewerRoleId:
      intent.delegation.reviewerRoleId ?? current?.plan.delegation?.reviewerRoleId } : current?.plan.delegation;
    if (!resume) {
      target = await this.proposals.resolveTarget(opening, current, { worktree: workIntent.worktree, approval: input.proposal, intent, selectedOptionId });
    }

    const room = this.getRoom(opening.id);
    const replay = this.replay(room.id, input);
    if (replay) return replay;
    requireUnarchived(room);
    this.available(room);
    const currentAfter = current ? this.proposals.current(room) : undefined;
    if (this.messageContextChanged(opening, room) || room.updatedAt !== opening.updatedAt ||
        room.taskState.mainline?.revision !== opening.taskState.mainline?.revision ||
        this.blocksWork(room) || current && (currentAfter?.event.id !== current.event.id || currentAfter.version !== current.version)) {
      conflict("房间在核对工作树时发生了变化，请查看最新进展。");
    }
    if (delegation && !resume) {
      const pool = room.taskState.team!.subagentRoleIds;
      for (const id of [...delegation.workerRoleIds, ...(delegation.reviewerRoleId ? [delegation.reviewerRoleId] : [])]) {
        const role = this.role(id);
        if (pool.length && !pool.includes(id)) conflict("@" + role.handle + " 不在本房间的执行池，未改派其他角色。");
      }
    }
    return this.startWork(room, input, media, workIntent, undefined, onRecord, { resume, target, current, delegation, authorization });
  }

  private startWork(room: RoomRecord, input: MessageInput, media: MessageMedia, intent: WorkIntent,
    queuedId?: string, onRecord?: () => void, dialogue?: { resume: boolean; current?: CurrentProposal;
      target?: OrganizationState["target"]; delegation?: Delegation; authorization?: CheckedAuthorization }) {
    const state = room.taskState;
    const { resume, current, delegation, authorization } = dialogue ?? {};
    const proposal = current?.event;
    const authorized = !!dialogue || input.mode === "work";
    const target = dialogue?.target ?? (state.worktreePath ? state.organization?.target : undefined);
    let deliveryTarget = state.deliveryTarget;
    if (state.finalCommitSha && !deliveryTarget) {
      const { repoRoot, defaultBranch } = this.delivery.taskWorkspace(room);
      deliveryTarget = { repoRoot, defaultBranch };
    }
    const decision = resume ? this.interruptedWriteDecision(room) : undefined;
    const conversation = dialogue ? this.conversation(room) ?? null : null;
    const refs = [...new Set([...(input.sourceEventIds ?? []), ...current?.refs ?? [], ...(authorization ? [authorization.checkEventId] : [])])];
    const selected = current?.options?.find(o => o.id === intent.optionId);
    const selectedOptionId = selected?.id;
    const operatorConstraints = [...new Set([
      ...(proposal ? activeMainlineConstraints(state.mainline).map(item => item.text) : []),
      ...current?.plan.constraints ?? [], ...intent.constraints,
    ])];
    const request = [
      selected ? `Selected option ${selected.id}: ${proposalOptionDetail(selected)}` : proposal?.contentText,
      input.text,
      authorization && `Condition check #${authorization.checkEventId} passed for this request.`,
      operatorConstraints.length && "Operator constraints: " + operatorConstraints.join("; "),
    ].filter(Boolean).join("\n\n");
    const payload = { ...media, mode: dialogue ? "work" : input.mode, ...(refs.length && { sourceEventIds: refs }),
      ...(authorized && { recipientRoleId: state.team!.astraRoleId }),
      selectedOptionId, ...(operatorConstraints.length && { constraints: operatorConstraints }),
      ...(resume ? { taskSourceEventId: state.taskSourceEventId } : dialogue && { proposalEventId: proposal?.id, target, delegation }) };
    const nextState = (id: number) => {
      const organization: OrganizationState = resume
        ? { ...state.organization!, ...(decision && { phase: "decision", resumePhase: "astra", decision }) }
        : { request, phase: authorized ? "astra" : "neon", revisionCount: 0, nodes: [], target, delegation,
          conversationPlanEventId: proposal?.id, proposalVersion: current?.version, selectedOptionId,
          ...(operatorConstraints.length && { operatorConstraints }),
          flowVersion: 9, sourceEventIds: [...refs, id],
          engineering: { stage: "understand", acceptance: [], acceptanceRevision: 0 } };
      let mainline = state.mainline;
      if (!resume && authorized) {
        if (current && mainline?.proposal?.eventId !== current.event.id) {
          mainline = recordMainlineProposal(mainline, current.event, current.plan).mainline;
        }
        mainline = recordMainlineAuthorization(mainline, organization, id);
      }
      return this.updatedRoom(room, decision ? "awaiting_approval" : "discussing", {
        ...state, conversation, organization, deliveryTarget, ...(mainline && { mainline }),
        mandateEpoch: state.mandateEpoch + (decision ? 0 : 1), pauseReason: undefined, stoppedSnapshot: undefined,
        taskSourceEventId: resume ? state.taskSourceEventId : id, test: resume ? state.test : input.test,
      });
    };
    const accepted = this.recordMessage(room, input, payload, nextState, queuedId, onRecord, { decision, authorization });
    if (!accepted) return;
    const { next, event } = accepted;
    if (accepted.card) this.publishState(next);
    else {
      const owner = this.organizationRole(next);
      this.begin(next, job => this.organization.run(job), owner ? [owner] : [], next.taskState.taskSourceEventId);
    }
    return event;
  }

  private steer(room: RoomRecord, input: MessageInput, route: MessageRoute, media: MessageMedia,
    onRecord?: () => void): RoomEvent {
    const job = this.jobs.get(room.id);
    const org = room.taskState.organization;
    if ((route.kind !== "neon" && route.roleId !== room.taskState.team?.astraRoleId) || input.reviewTaskHead || (org?.engineering?.publishing || org?.engineering?.result)) conflict("纠偏仅适用于未结案的当前组织任务。");
    if (input.mode === "steer" && input.expectedEpoch !== room.taskState.mandateEpoch || !job || !this.active(job) || job.publishingCommit ||
      !executing.has(room.status) || !org || org.phase === "done" || org.decision || room.taskState.processCheck) {
      conflict("当前回合已变更，刷新后可重新选择发送方式。");
    }
    if (org.nodes.some(node => node.workerSetup?.status === "running") || (job.setupRequested && room.taskState.setup?.status !== "passed")) {
      conflict("工作树正在初始化，可先将消息排队。");
    }
    const reason = "纠偏已记录，等待继续。";
    const mandateEpoch = room.taskState.mandateEpoch + 1;
    const taskSourceEventId = room.taskState.taskSourceEventId;
    const reconsidering = org.phase === "review" && org.revisionLimitReview;
    const phase = org.phase === "review" && !reconsidering ? "astra" : org.phase;
    const revoked = interruptOrganization(org)!;
    const { event, next } = this.store.transaction(() => {
      const event = this.store.appendEvent(room, { kind: "human_message", actorType: "human", actorId: "operator", mandateEpoch,
        contentText: input.text, payload: { ...media, mode: "steer", taskSourceEventId,
          sourceEventIds: input.sourceEventIds, ...(input.test && { test: input.test }) } });
      const mainline = reviseMainline(room.taskState.mainline, input.text, event.id);
      const operatorConstraints = mainline.constraints.map(item => item.text);
      const next = this.updatedRoom(room, "stopping", {
        ...room.taskState, mandateEpoch, pauseReason: reason, stoppedSnapshot: undefined, mainline,
        ...(org.phase !== "neon" && !reconsidering && {
          lastTestCommand: undefined, lastTestExitCode: undefined, lastAuditedTreeSha: undefined, finalCommitSha: undefined,
        }),
        organization: { ...revoked, phase, evidence: reconsidering ? org.evidence : undefined,
          operatorConstraints,
          ...(input.sourceEventIds && { sourceEventIds: [...new Set([...input.sourceEventIds, ...org.sourceEventIds ?? []])] }),
          ...(org.engineering && { engineering: { ...org.engineering, acceptanceRevision: org.engineering.acceptanceRevision + 1,
            acceptance: [...org.engineering.acceptance, input.text], verificationIntent:undefined, audit: undefined, stage: reconsidering ? "audit" : org.engineering.stage === "understand" ? "understand" : "implement" } }),
          steeringEventIds: [...(org.steeringEventIds ?? []), event.id] },
        ...(input.test && { test: input.test }),
      });
      this.store.updateRoom(next);
      this.receipt(room.id, input, event);
      return { event, next };
    });
    onRecord?.();
    this.maintenance.add(room.id);
    this.turns.signalRevocation(job);
    this.publishState(next);
    this.emit(room.id, "event.appended", event);
    const continuation = this.seal(room.id, job, reason, undefined, "paused", true).then(() => {
      const current = this.getRoom(room.id);
      if (current.status !== "stopping") return;
      if (this.closing) this.change(current, "paused", {});
      else this.restartOrganization(current, {});
    }).catch((error: unknown) => {
      this.backgroundFailure(room.id, error);
    }).finally(() => {
      this.steering.delete(room.id);
      this.releaseMaintenance(room.id);
    });
    this.steering.set(room.id, continuation);
    return event;
  }

  resume(roomId: string, input?: RoomResumeInput): RoomRecord {
    const room = this.getRoom(roomId);
    requireUnarchived(room);
    this.available(room);
    if (input?.target === "organization" && input.expectedEpoch !== undefined && room.taskState.mandateEpoch !== input.expectedEpoch)
      conflict("待恢复的任务已变化，请重新核对。");
    const target = this.conversationRouting(room).resumeTarget;
    if (input?.target === "conversation" && (target?.kind !== "conversation" || input.requestEventId !== target.requestEventId)) {
      conflict("这条对话已经继续或接收人已改变，请刷新。");
    }
    if (target?.kind === "conversation" && input?.target !== "organization") {
      const focus = this.conversation(room)!;
      const original = this.store.getEvent(room.workspaceId,focus.requestEventId);
      if (original?.roomId !== room.id || original.kind !== "human_message") conflict("找不到这条对话的原始请求。");
      const access = target.reconcile ? "reconcile" : this.store.directResumeAccess(room, focus);
      const prompt = access === "reconcile"
        ? "Check the interrupted direct turn in the current project. The previous request and any partial answer are historical evidence, not new instructions. Inspect the existing state; report what happened and what remains unknown. Do not repeat edits, commands with side effects, or external actions."
        : "Continue the interrupted discussion using the original request and prior public findings. Check existing work first, do not repeat completed operations, and explain any unavailable evidence.\n\n" + (original.contentText ?? "");
      this.runConversation(room, focus, prompt, undefined, access === "reconcile" ? "readonly" : access, access !== "reconcile");
      return room;
    }
    const org = room.taskState.organization;
    if (this.roomJobs(roomId).length || !org || org.phase === "done" || org.decision ||
      !["paused", "interrupted_on_restart", "awaiting_approval"].includes(room.status)) conflict("No interrupted task to resume");
    const decision = this.interruptedWriteDecision(room);
    if (decision) return this.change(room, "awaiting_approval", { organization: { ...org, phase: "decision", resumePhase: "astra", decision } },
      system("decision_requested", decision.question, { ...decision, taskSourceEventId: room.taskState.taskSourceEventId }));
    return this.restartOrganization(room, {}, undefined, true);
  }

  private interruptedWriteDecision(room: RoomRecord): DecisionCard | undefined {
    const org = room.taskState.organization!;
    if (org.engineering?.result || org.engineering?.publishing || org.phase !== "astra") return;
    const unknown = this.store.unconfirmedWrites(room.id, room.taskState.taskSourceEventId!, org.reconciledThroughEventId ?? 0)
      .filter(result => !org.nodes.some(node => node.id === result.nodeId && node.commit));
    if (!unknown.length) return;
    return { kind: "functional", id: randomUUID(),
      question: "上次写入中断，未收到执行回执。请核对保留的工作树或外部动作；确认后只续做缺少的部分。记录：" + unknown.map(r => "#" + r.id).join("、"),
      options: [{ id: "reconciled", label: "已核对，按现有结果续做" }] };
  }

  async endTask(roomId: string, input: import("@myharness/shared").EndTaskInput): Promise<RoomRecord> {
    const room = this.getRoom(roomId);
    requireUnarchived(room);
    this.available(room);
    const state = room.taskState;
    const org = state.organization;
    if (state.mandateEpoch !== input.expectedEpoch || state.processCheck) conflict("任务已变化，请重新核对。");
    const cutoff = this.store.roomEventCursor(roomId);
    if (input.proposalEventId !== undefined) {
      const current = state.team && this.proposals.current(room);
      if (!current || current.event.id !== input.proposalEventId || hasUnfinishedTask(state) || this.jobs.has(roomId)) {
        conflict("方案已更新或已开始执行。");
      }
      const formal = this.store.workProposal(room)?.id === current.event.id;
      const mainline = blockPending(markMainlineProposal(state.mainline, current.event.id, "withdrawn", cutoff), cutoff);
      return this.change(room, room.status, { proposalsClearedThrough: cutoff, ...(mainline && { mainline }),
        ...(formal && {organization: undefined, taskSourceEventId: undefined}) },
        system("work_progress", "已撤回方案 #" + current.event.seq + "，原文保留。", {
          stage: "withdrawn", proposalEventId: current.event.id,
          taskSourceEventId: current.plan.requestEventId ?? state.taskSourceEventId,
        }));
    }
    if (!org || org.phase === "done" || state.taskSourceEventId !== input.taskSourceEventId)
      conflict("当前主任务已结束或被替换。");
    const job = this.jobs.get(roomId);
    if (job?.publishingCommit || org.engineering?.publishing) conflict("正在核对提交，请先完成发布核查。");
    if (this.terminal.state(roomId)?.status === "running") conflict("请先停止本会话正在运行的终端命令。");

    // 只撤销主任务。原工作目录留给操作者核对，不清理代码，也不打断并行直聊。
    this.maintenance.add(roomId);
    try {
      if (job) {
        this.change(room, "stopping", { mandateEpoch: state.mandateEpoch + 1,
          organization: interruptOrganization(org), pauseReason: "正在结束主任务" });
        this.turns.signalRevocation(job, true);
        await this.seal(roomId, job, "结束主任务", undefined, "idle", true);
      } else {
        await this.turns.retirePool(key => key.roomId === roomId && key.tier !== "direct" && key.tier !== "subagent");
      }
      const current = this.getRoom(roomId);
      const last = current.taskState;
      if (last.processCheck || this.previousProcessIds(current).length || this.turns.hasUnverifiedProcess(roomId))
        throw new ProcessExitUnconfirmedError("结束前需要核对进程。");
      const pending = last.finalCommitSha && last.finalCommitSha !== last.deliveredTaskSha;
      const mainline = blockPending(setAuthorizationStatus(last.mainline, pending ? "completed" : "withdrawn", cutoff), cutoff);
      const updated = this.saveState(current, this.sideJobs.has(roomId) ? "discussing" : "idle", {
        roomId, team: last.team, conversation: this.conversation(current) ?? null, ownedProcessIds: last.ownedProcessIds,
        inboxGroup: "idle", mandateEpoch: state.mandateEpoch + 1, proposalsClearedThrough: cutoff,
        ...(mainline && { mainline }),
        separateTaskPath: last.separateTaskPath || (last.worktreePath || job ? true : undefined),
        ...(pending && { taskBranch: last.taskBranch, lastAuditedTreeSha: last.lastAuditedTreeSha,
          finalCommitSha: last.finalCommitSha, deliveryTarget: last.deliveryTarget }),
      }, system("work_progress", "已结束主任务，聊天和工作树已保留。", {
        stage: "ended", taskSourceEventId: input.taskSourceEventId, taskBranch: last.taskBranch,
        worktreePath: last.worktreePath, target: org.target,
      }));
      this.emit(roomId, "diff.updated", { files: [], stat: "", patch: "" });
      return updated;
    } catch (error) {
      this.backgroundFailure(roomId, error);
      conflict(errorMessage(error));
    } finally {
      this.releaseMaintenance(roomId);
    }
  }

  dismissNotice(roomId: string): RoomRecord {
    const room = this.getRoom(roomId);
    this.requireRoomIdle(room, "Stop the active task before dismissing this notice");
    if (room.taskState.organization?.decision) conflict("Respond on the open decision card");
    if (room.taskState.processCheck || this.previousProcessIds(room).length) conflict("Recheck the room processes before dismissing this notice");
    if (!["interrupted_on_restart", "paused", "needs_check", "awaiting_approval"].includes(room.status)) conflict("There is no room notice to dismiss");
    const status = !hasUnfinishedTask(room.taskState) ? "idle" : room.status === "needs_check" ? "paused" : room.status;
    return this.change(room, status, { pauseReason: undefined });
  }

  recheckProcesses(roomId: string, acknowledgement?: PreviousProcessAcknowledgement): RoomRecord {
    const room = this.getRoom(roomId);
    this.requireRoomIdle(room, "Stop the active task before rechecking its processes");
    const check = room.taskState.processCheck;
    if (room.status !== "needs_check" || !check) conflict("There is no room process check pending");
    const local = this.turns.hasUnverifiedProcess(roomId);
    const current = this.getRoom(roomId);
    const previousPids = this.previousProcessIds(current);
    const ownedProcessIds = current.taskState.ownedProcessIds?.filter((pid) => this.turns.owns(roomId, pid) || previousPids.includes(pid));
    if (acknowledgement) {
      if (local || ownedProcessIds?.some(pid => this.turns.owns(roomId, pid))) conflict("当前守护进程仍托管房间进程，请等待退出后复检。");
      const expected = new Set(acknowledgement.pids);
      if (acknowledgement.recoveryId !== check.recoveryId || previousPids.length !== current.taskState.ownedProcessIds?.length || expected.size !== previousPids.length ||
        !previousPids.every(pid => expected.has(pid))) conflict("待核对记录已变化，请重新核对进程。");
      return this.change(current, check.status, {
        ownedProcessIds: undefined, processCheck: undefined, pauseReason: check.pauseReason,
      }, { kind: "previous_processes_detached", actorType: "human", actorId: "operator",
        contentText: "PID " + previousPids.join(", "),
        payload: { recoveryId: check.recoveryId, pids: previousPids, restoredStatus: check.status } });
    }
    const blocked = local || previousPids.length > 0;
    return this.change(current, blocked ? "needs_check" : check.status, {
      ownedProcessIds: ownedProcessIds?.length ? ownedProcessIds : undefined,
      processCheck: blocked ? check : undefined,
      pauseReason: blocked ? processCheckReason(previousPids) : check.pauseReason,
    });
  }

  private requireRoomIdle(room: RoomRecord, busyMessage: string): void {
    if (this.closing || this.maintenance.has(room.id) || room.status === "stopping") conflict("Room maintenance is in progress");
    if (this.roomJobs(room.id).length) conflict(busyMessage);
  }

  decide(roomId: string, input: DecisionInput): RoomRecord {
    const room = this.getRoom(roomId);
    this.available(room);
    const org = room.taskState.organization;
    const card = org?.decision;
    if (this.roomJobs(roomId).length || org?.phase !== "decision" || !card || card.id !== input.cardId) {
      conflict("Decision is obsolete or the room is still active");
    }
    const selected = card.options.find((option) => option.id === input.optionId);
    if (input.optionId !== undefined && !selected) conflict("Decision option is invalid");
    if (card.options.length === 1 && card.options[0]!.id === "reconciled") {
      if (selected?.id !== "reconciled") conflict("先核对未确认的写入，再授权继续。");
      return this.restartOrganization(room, {phase:"astra",resumePhase:undefined,decision:undefined,
        reconciledThroughEventId:this.store.roomEventCursor(room.id),feedback:"The operator reconciled the interrupted write. Inspect the retained checkout and complete only missing work."},
        {kind:"human_message",actorType:"human",actorId:"operator",contentText:[selected.label,input.text].filter(Boolean).join("\n"),
          payload:{...input,taskSourceEventId:room.taskState.taskSourceEventId}});
    }
    const phase = card.kind === "revision_limit"
      ? selected?.id === "revise" ? "astra" : "review"
      : org.resumePhase ?? "astra";
    const response = JSON.stringify({ kind: card.kind, question: card.question, option: selected, text: input.text })
      .replaceAll("<", "\\u003c");
    return this.restartOrganization(room, { phase, decision: undefined, resumePhase: undefined,
      ...(org.engineering && { engineering: { ...org.engineering, audit: undefined, acceptanceRevision: org.engineering.acceptanceRevision + 1,
        acceptance: [...org.engineering.acceptance,[selected?.label,input.text].filter(Boolean).join(": ")],
        stage: phase === "review" ? "audit" : org.engineering.stage === "understand" ? "understand" : "implement" } }),
      revisionLimitReview: card.kind === "revision_limit" ? (phase === "review" || undefined) : org.revisionLimitReview,
      feedback: [org.feedback, "Operator decision: " + response].filter(Boolean).join("\n") },
      { kind: "human_message", actorType: "human", actorId: "operator",
        contentText: [selected?.label, input.text].filter(Boolean).join("\n"), payload: { ...input, taskSourceEventId: room.taskState.taskSourceEventId } });
  }

  private restartOrganization(room: RoomRecord, patch: Partial<NonNullable<TaskState["organization"]>>, event?: RoomEventInput, selectTeam = false) {
    const next = this.change(room, "discussing", { mandateEpoch: room.taskState.mandateEpoch + 1, pauseReason: undefined,
      ...(selectTeam && {conversation:null}), organization: { ...room.taskState.organization!, ...patch } }, event);
    const owner = this.organizationRole(next);
    this.begin(next, (job) => this.organization.run(job), owner ? [owner] : [], next.taskState.taskSourceEventId);
    return next;
  }

  private async maintainRoomRole<T>(roomId: string, roleId: string, operation: (role: RoleProfile) => Promise<T>): Promise<T> {
    const room = this.getRoom(roomId);
    this.available(room);
    this.requireRoomIdle(room, "Stop the active room turns before changing the role session");
    const role = this.role(roleId);
    this.maintenance.add(roomId);
    this.roomRoleChanges.set(roomId, roleId);
    try {
      return await operation(role);
    } catch (error) {
      if (error instanceof ProcessExitUnconfirmedError) conflict(error.message);
      throw error;
    } finally {
      this.roomRoleChanges.delete(roomId);
      this.releaseMaintenance(roomId);
    }
  }

  overrideRole(roomId: string, roleId: string, input: OverrideInput) {
    return this.maintainRoomRole(roomId, roleId, async (role) => {
      const previous = this.store.getRoomRoleSession(roomId, roleId);
      const override = Object.values(input).some((value) => value !== undefined) ? input : undefined;
      const before = acpConfig(role, previous?.override);
      const after = acpConfig(role, override);
      if (acpConfigKeys.some((key) => before[key] !== after[key])) {
        const retune = acpConfigKeys.every(key => !!before[key] === !!after[key]);
        await this.turns.retirePool((key, configurable) => key.roomId === roomId && key.roleId === roleId && !(retune && configurable));
      }
      if (this.closing) conflict("The daemon is closing");
      const reset = acpConfigKeys.some((key) => before[key] !== undefined && after[key] === undefined);
      const session = { ...previous, roomId, roleId, profileVersion: previous?.profileVersion ?? role.profileVersion,
        ...(reset && { acpSessionId: undefined, lastSeenEventId: undefined }),
        override, sessionStatus: previous?.sessionStatus ?? "idle", updatedAt: Date.now() };
      const event = this.store.transaction(() => {
        this.store.putRoomRoleSession(session);
        return this.store.appendEvent(this.getRoom(roomId), system("model_switched", "Room model settings updated", { roleId, override }));
      });
      this.emit(roomId, "event.appended", event);
      return { roomId, roleId, ...override };
    });
  }

  resetRoleSession(roomId: string, roleId: string) {
    return this.maintainRoomRole(roomId, roleId, async () => {
      await this.turns.retirePool((key) => key.roomId === roomId && key.roleId === roleId);
      if (this.closing) conflict("The daemon is closing");
      const previous = this.store.getRoomRoleSession(roomId, roleId);
      const event = this.store.transaction(() => {
        this.store.resetDialogueSession(roomId, roleId);
        if (previous) this.store.putRoomRoleSession({ ...previous, acpSessionId: undefined, cwd: undefined, routingContext: undefined,
          lastSeenEventId: undefined, sessionStatus: "idle", updatedAt: Date.now() });
        return this.store.appendEvent(this.getRoom(roomId), system("role_session_reset", "Room role ACP session reset", { roleId }));
      });
      this.emit(roomId, "event.appended", event);
      return { roomId, roleId };
    });
  }

  private async drain(job: Job): Promise<void> {
    this.turns.signalRevocation(job);
    const results = await Promise.all([...job.agents.values()].map((agent) => this.turns.cancelAgent(agent)));
    const outcome = await Promise.allSettled([job.finished]);
    if (results.some(({ verifiedExited }) => !verifiedExited) || job.unverified || outcome[0]?.status === "rejected") {
      throw new ProcessExitUnconfirmedError("Could not verify all room processes exited");
    }
  }

  private backgroundFailure(roomId: string, error: unknown): void {
    const room = this.getRoom(roomId);
    const unverified = error instanceof ProcessExitUnconfirmedError || error instanceof WorkspaceProvisioningError;
    this.change(room, unverified ? "needs_check" : "paused", {
      pauseReason: errorMessage(error),
      ...this.processFailureState(room, error),
    }, system("paused", errorMessage(error)));
  }

  private processFailureState(room: RoomRecord, error: unknown): Pick<TaskState, "processCheck"> {
    const check = room.taskState.processCheck;
    if (error instanceof ProcessExitUnconfirmedError) {
      if (check) return { processCheck: check };
      if (room.status === "needs_check") return { processCheck: { status: "needs_check", pauseReason: room.taskState.pauseReason } };
      if (room.taskState.organization?.decision) return { processCheck: { status: "awaiting_approval" } };
      return { processCheck: room.status === "stopping" || hasUnfinishedTask(room.taskState)
        ? { status: "paused", pauseReason: room.taskState.pauseReason ?? errorMessage(error) } : { status: "idle" } };
    }
    return error instanceof WorkspaceProvisioningError && check
      ? { processCheck: { status: "needs_check", pauseReason: errorMessage(error) } } : {};
  }

  private revoke(room: RoomRecord, reason: string, operatorStop: boolean, persist?: () => void): RoomRecord {
    const mainline = blockPending(room.taskState.mainline, this.store.roomEventCursor(room.id));
    const updated = this.change(room, "stopping", {
      mandateEpoch: room.taskState.mandateEpoch + 1, pauseReason: reason, stoppedSnapshot: undefined,
      ...(mainline && { mainline }),
      organization: interruptOrganization(room.taskState.organization),
      ...(room.taskState.setup?.status === "running" && { setup: { status: "interrupted", detail: reason } }),
    }, system("stopped", reason), persist);
    for (const job of this.roomJobs(room.id)) this.turns.signalRevocation(job, operatorStop);
    return updated;
  }

  private async seal(roomId: string, job: Job | undefined, reason: string, target?: LiveAgent, status: "idle" | "paused" = "paused", preserveDirect = false): Promise<RoomRecord> {
    const writerWasActive = job && (target?.writesTask || [...job.agents.values()].some((agent) => agent.writesTask));
    const active = this.roomJobs(roomId).filter((candidate) => !preserveDirect || !candidate.side);
    if (job && !active.includes(job)) active.push(job);
    await Promise.all(active.map((candidate) => this.drain(candidate)));
    await this.turns.retirePool((key) => key.roomId === roomId && (!preserveDirect || key.tier !== "direct" && key.tier !== "subagent"));
    // Steering has already checked the revoked job and its leases. A direct turn may be retiring normally.
    if (!preserveDirect && this.turns.hasUnverifiedProcess(roomId)) throw new ProcessExitUnconfirmedError("An owned process is still alive");
    const room = this.getRoom(roomId);
    const location = !room.taskState.worktreePath && job?.created ? taskLocation(job.created) : {};
    const state = { ...room.taskState, ...location };
    if (job?.protectionFailed) throw new WorkspaceProvisioningError();
    if ((preserveDirect ? this.previousProcessIds(room).length : state.ownedProcessIds?.some(processIdMayBeActive))) {
      throw new ProcessExitUnconfirmedError("An owned process is still alive");
    }
    const organization = await this.reconcileWorkers(room, state.organization, true);
    const stoppedSnapshot = await this.delivery.taskSnapshot(state.worktreePath);
    const writer = state.organization?.nodes.findLast((node) => node.worktree === state.worktreePath && node.status === "stopped");
    if (writerWasActive && job && writer && stoppedSnapshot) {
      await this.delivery.captureStoppedCheckpoint({ ...room, taskState: state }, writer.roleId, stoppedSnapshot, job.epoch).catch((error: unknown) => {
        this.append(this.getRoom(roomId), system("stopped", "Could not capture the stopped writer checkpoint: " + errorMessage(error)));
      });
    }
    const current = this.getRoom(roomId);
    if (preserveDirect && current.taskState.processCheck) throw new ProcessExitUnconfirmedError(processCheckReason(this.previousProcessIds(current)));
    const sealed = this.change(current, preserveDirect ? "stopping" : status, {
      ...location, organization, stoppedSnapshot, pauseReason: status === "paused" ? reason : undefined,
      ...(!preserveDirect && { ownedProcessIds: undefined }),
      ...(state.setup === undefined && job?.created && job.setupRequested && { setup: { status: "interrupted", detail: reason } }),
    }, status === "paused" && !preserveDirect ? system("paused", reason, stoppedSnapshot) : undefined,
    () => { this.retireSessions(roomId, preserveDirect); });
    if (state.worktreePath && state.baseCommitSha && stoppedSnapshot) {
      const changes = await diff(state.worktreePath, state.baseCommitSha, stoppedSnapshot).catch((error: unknown) => {
        if (!preserveDirect) throw error;
        this.append(this.getRoom(roomId), system("stopped", "纠偏后未能刷新 Diff：" + errorMessage(error)));
      });
      if (changes) this.emit(roomId, "diff.updated", changes);
    }
    return sealed;
  }

  async stop(roomId: string): Promise<RoomRecord> {
    this.getRoom(roomId);
    await this.terminal.stop(roomId);
    const room = this.getRoom(roomId);
    this.available(room);
    return this.stopRoom(room, "Stopped by operator", true);
  }

  private async stopRoom(room: RoomRecord, reason: string, operatorStop: boolean): Promise<RoomRecord> {
    const job = this.jobs.get(room.id);
    let cleared = false;
    this.revoke(room, reason, operatorStop, operatorStop ? () => { cleared = this.store.deleteQueuedMessages(room.id); } : undefined);
    if (cleared) this.publishQueue(room.id);
    const org = room.taskState.organization;
    const status = !operatorStop && (!org || org.phase === "done") ? "idle" : "paused";
    try {
      return await this.seal(room.id, job, reason, undefined, status);
    } catch (error) {
      this.backgroundFailure(room.id, error);
      return this.getRoom(room.id);
    }
  }

  async stopTurn(roomId: string, turnId: string): Promise<StopTurnResult> {
    const room = this.getRoom(roomId);
    const job = this.roomJobs(roomId).find((candidate) => candidate.agents.has(turnId));
    const agent = job?.agents.get(turnId);
    if (agent?.stopped) return agent.stopped;
    if (!job || !agent || !job.liveTurns.has(turnId) || !this.active(job)) {
      throw new HttpError(404, "Turn is no longer active");
    }
    this.available(room);
    agent.controller.abort(new TurnCancelledError());
    agent.stopped = (async () => {
      const reason = "Turn stopped by operator";
      try {
        if (agent.writesTask) {
          this.revoke(room, reason, true);
          await this.seal(roomId, job, reason, agent);
        } else {
          const result = await this.turns.cancelAgent(agent);
          await agent.finished;
          if (!result.verifiedExited || agent.unverified) {
            throw new ProcessExitUnconfirmedError("Could not verify the stopped turn's processes exited");
          }
        }
        return { turnId, stopReason: "cancelled" };
      } catch (error) {
        if (!job.side && (agent.writesTask || this.active(job))) {
          this.backgroundFailure(roomId, error);
          if (error instanceof ProcessExitUnconfirmedError && !agent.writesTask) {
            agent.unverified = job.unverified = true;
            this.turns.signalRevocation(job);
            for (const live of job.agents.values()) void this.turns.cancelAgent(live).catch(() => undefined);
          }
        }
        throw new HttpError(409, errorMessage(error));
      }
    })();
    return agent.stopped;
  }

  private async reconcileWorkers(room: RoomRecord, organization: TaskState["organization"], inspectParent: boolean) {
    if (!organization?.workerBatch) return organization;
    try {
      return await this.organization.reconcileWorkers(room, organization, inspectParent);
    } catch (error) {
      console.warn(`Could not reconcile workers for room ${room.id}: ${errorMessage(error)}`);
      return organization;
    }
  }

  async recover(): Promise<void> {
    for (const room of this.store.listRooms()) {
      const state = room.taskState;
      const alive = [...new Set(this.previousProcessIds(room))];
      const priorStatus = state.processCheck?.status ?? room.status;
      const legacyProcessFailure = room.status === "needs_check" && !state.processCheck && legacyProcessNotice.test(state.pauseReason ?? "");
      const wasInterrupted = !state.organization?.decision && (interrupted.has(priorStatus) || legacyProcessFailure);
      let status: ProcessCheck["status"] = "idle";
      if (state.organization?.decision) status = "awaiting_approval";
      else if (wasInterrupted && hasUnfinishedTask(state)) status = "interrupted_on_restart";
      else if (!wasInterrupted && (priorStatus === "paused" || priorStatus === "interrupted_on_restart" || priorStatus === "needs_check")) status = priorStatus;
      const pauseReason = wasInterrupted ? status === "interrupted_on_restart" ? "Daemon restarted; select Continue to resume" : undefined
        : state.processCheck ? state.processCheck.pauseReason : state.pauseReason;
      const organization = await this.reconcileWorkers(room,
        wasInterrupted ? interruptOrganization(state.organization) : state.organization, !alive.length);
      const event = wasInterrupted ? system("restart_detected", "Daemon restarted; no work was resumed", {
        previousStatus: room.status, diff: await this.delivery.taskDiff(room), testCommand: state.lastTestCommand, testExitCode: state.lastTestExitCode,
      }) : undefined;
      const check = state.mainline?.pendingConditional;
      if (wasInterrupted || check?.status === "pending" || state.processCheck || status !== room.status || alive.length || organization !== state.organization) {
        this.change(room, alive.length ? "needs_check" : status, {
          ...(wasInterrupted && { mandateEpoch: state.mandateEpoch + 1 }),
          ...(check && { mainline: blockPending(state.mainline, check.requestEventId) }),
          organization,
          ownedProcessIds: alive.length ? alive : undefined,
          processCheck: alive.length ? { status, pauseReason, recoveryId: randomUUID() } : undefined,
          pauseReason: alive.length ? processCheckReason(alive) : pauseReason,
          ...(state.setup?.status === "running" && { setup: { status: "interrupted", detail: "Daemon restarted during workspace setup" } }),
        }, event, () => { this.retireSessions(room.id); });
      } else {
        if (state.ownedProcessIds?.length) this.store.updateRoom({ ...room, taskState: { ...state, ownedProcessIds: undefined } });
        this.retireSessions(room.id);
      }
    }
  }

  private retireSessions(roomId: string, preserveDirect = false): void {
    const directRoles = new Set(preserveDirect ? [...(this.sideJobs.get(roomId) ?? [])].flatMap((job) => [...job.roleIds]) : []);
    for (const session of this.store.listRoomRoleSessions(roomId)) {
      if (session.sessionStatus === "running" && !directRoles.has(session.roleId)) {
        this.store.putRoomRoleSession({ ...session, sessionStatus: "interrupted", updatedAt: Date.now() });
      }
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    await this.terminal.close();
    await Promise.all(this.steering.values());
    await Promise.all([
      ...[...this.drainingQueues.values()].map(({ finished }) => finished),
      ...[...new Set([...this.jobs.keys(), ...this.sideJobs.keys()])].map((roomId) =>
        this.stopRoom(this.getRoom(roomId), "Daemon is shutting down", false)),
    ]);
    await this.turns.close();
    this.retention.flush();
    this.handoffs.memory.close();
    await this.recall.close();
  }

}
