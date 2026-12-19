import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { basename } from "node:path";
import type {
  DeleteResult, DiffReviewNote, RoomDisplayState, RoomFileReference, RoomResumeInput, RoomStateChanged, RoomUpdateInput,
  RoleProfile, WorkspaceProject, WorkspaceSettingsUpdate, WsEnvelope,
} from "@myharness/shared";
import { HttpError } from "../errors.js";
import { inspectRepository } from "../git/git-guard.js";
import type { RoomRecord, WorkspaceRecord } from "../storage/store.js";
import type { Store } from "../storage/store.js";
import type { McpBridgeContract } from "./mcp-actions.js";
import { ExternalSessionService } from "./external-session-service.js";
import { codexExternalSessionReader, type ExternalSessionReader } from "./external-session-reader.js";
import { RoomCore } from "./room-core.js";
import { RoomLifecycle } from "./room-lifecycle.js";
import { RoomReview } from "./room-review.js";
import { requireUnarchived } from "./room-context.js";
import { MessageDispatcher } from "./message-dispatcher.js";
import { OperatorStateService } from "./operator-state.js";
import { roomFileError, validateRoomFileReference } from "./room-files.js";
import { conflict, errorMessage } from "./room-state.js";
import { acpConfigKeys } from "./turn-runner.js";
import { WorkAuthorization } from "./work-authorization.js";
import type { OverrideInput, RoleInput } from "./inputs.js";

export { composeRolePrompt } from "./turn-runner.js";

export class RoomRuntime {
  private readonly core: RoomCore;
  private readonly messages: MessageDispatcher;
  private readonly lifecycle: RoomLifecycle;
  private readonly work: WorkAuthorization;
  private readonly review: RoomReview;
  readonly memoryProfiles: RoomCore["memoryProfiles"];
  readonly retention: RoomCore["retention"];
  readonly recall: RoomCore["recall"];
  readonly handoffs: RoomCore["handoffs"];
  readonly delivery: RoomCore["delivery"];
  readonly terminal: RoomCore["terminal"];
  readonly operatorState: OperatorStateService;
  readonly externalSessions: ExternalSessionService;

  constructor(readonly store: Store, dataDir: string, mcp: McpBridgeContract,
    externalSessionReader: ExternalSessionReader = codexExternalSessionReader) {
    let messages: MessageDispatcher | undefined;
    this.core = new RoomCore(store, dataDir, mcp, (roomId) => messages?.drainQueue(roomId));
    this.work = new WorkAuthorization(this.core);
    messages = this.messages = new MessageDispatcher(this.core, this.work,
      (roomId, reference, signal) => this.validateFileReference(roomId, reference, signal));
    this.externalSessions = new ExternalSessionService({
      store: store.externalSessions,
      getRoom: (roomId) => this.core.getRoom(roomId),
      run: (roomId, command) => this.core.queue.run(roomId, command),
      maintenance: this.core.maintenance,
      reader: externalSessionReader,
    });
    this.lifecycle = new RoomLifecycle(this.core, this.work, (roomIds) => this.invalidateExternalSessions(roomIds));
    this.review = new RoomReview(this.core);
    this.memoryProfiles = this.core.memoryProfiles;
    this.retention = this.core.retention;
    this.recall = this.core.recall;
    this.handoffs = this.core.handoffs;
    this.delivery = this.core.delivery;
    this.terminal = this.core.terminal;
    this.operatorState = new OperatorStateService(store, (change) => this.broadcast("operator.state_changed", change));
  }

  subscribe(listener: (event: WsEnvelope) => void) {
    return this.core.subscribe(listener);
  }

  broadcast(type: WsEnvelope["type"], payload: unknown): void {
    this.core.broadcast(type, payload);
  }

  getRoom(id: string): RoomRecord {
    return this.core.getRoom(id);
  }

  publishCandidateCount(roomId: string) {
    this.core.projection.publishCandidateCount(roomId);
  }

  undoMemoryWrite(roomId: string, eventId: number): { undone: true } {
    const room = this.core.getRoom(roomId);
    requireUnarchived(room);
    const event = this.memoryProfiles.undo(room, eventId);
    this.core.emit(roomId, "event.appended", event);
    this.core.publishState(this.core.getRoom(roomId));
    return { undone: true };
  }

  project(room: RoomRecord): WorkspaceProject {
    return this.core.project(room);
  }

  projectWorkspace(room: RoomRecord): WorkspaceRecord {
    return this.core.projectWorkspace(room);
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
      const existing = this.store.workspaces.listWorkspaces().find(workspace => workspace.projects?.length === 1 &&
        workspace.projects[0]!.repoRoot === primary.repoRoot);
      if (existing) conflict("That Git repository is already registered as a single-project workspace");
    }
    const id = randomUUID();
    const now = Date.now();
    const projects: WorkspaceProject[] = canonical.map((repository, position) => ({
      ...repository, name: basename(repository.repoRoot), createdAt: now, position,
    })).sort((left, right) => left.repoRoot === primary.repoRoot ? -1 : right.repoRoot === primary.repoRoot ? 1 : left.position - right.position)
      .map((project, position) => ({ ...project, position }));
    const taken = this.store.workspaces.listWorkspaces(true).some(({ repoRoot }) => repoRoot === primary.repoRoot);
    const workspace: WorkspaceRecord = {
      id, name: input.name, repoRoot: primary.repoRoot, defaultBranch: primary.defaultBranch,
      createdAt: now, projects,
    };
    this.store.workspaces.putWorkspace(workspace, projects.length > 1 || taken ? "__workspace__:" + id : primary.repoRoot);
    return this.core.workspace(id);
  }

  async updateWorkspace(id: string, patch: WorkspaceSettingsUpdate & {
    name?: string; projectRoots?: string[]; primaryProjectRoot?: string;
  }) {
    const workspace = this.core.workspace(id);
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
        const rooms = this.store.rooms.listRooms(id, "all");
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
    if (!this.store.workspaces.getWorkspace(id)) throw new HttpError(404, "Workspace was removed while validating the change");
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
    this.store.workspaces.putWorkspace(updated);
    return this.core.workspace(id);
  }

  deleteWorkspace(id: string) {
    this.core.workspace(id);
    const roomIds = this.store.rooms.listRooms(id, "all").map(room => room.id);
    return this.core.queue.runMany(roomIds, () => {
      const workspace = this.core.workspace(id);
      const rooms = this.store.rooms.listRooms(id, "all");
      const busy = rooms.flatMap(room => this.core.roomBusy(room) ? [room.title] : []);
      if (busy.length) conflict("请先停止这些会话的执行、队列或终端：" + busy.join("、"));
      const deletedAt = Date.now();
      this.store.workspaces.setWorkspaceDeleted(id, deletedAt);
      this.invalidateExternalSessions(rooms.map(room => room.id));
      this.core.broadcast("workspace.removed", { workspaceId: id });
      return { ...workspace, deletedAt };
    });
  }

  restoreWorkspace(id: string) {
    const workspace = this.store.workspaces.getWorkspace(id, true);
    if (!workspace) throw new HttpError(404, "Workspace not found");
    this.store.workspaces.setWorkspaceDeleted(id, null);
    return this.core.workspace(id);
  }

  async putRole(input: RoleInput, roleId?: string): Promise<RoleProfile> {
    const previous = roleId ? this.core.role(roleId) : undefined;
    const defaultAccess = input.defaultAccess ?? previous?.defaultAccess ?? "discuss";
    const isolateHostPlugins = input.isolateHostPlugins ?? previous?.isolateHostPlugins;
    const resetsAcpDefault = previous && acpConfigKeys.some((key) => previous[key] !== undefined && input[key] === undefined);
    const changed = previous && (
      previous.handle !== input.handle || previous.displayName !== input.displayName || previous.rolePrompt !== input.rolePrompt ||
      previous.acpCommand !== input.acpCommand || !!previous.isolateHostPlugins !== !!isolateHostPlugins ||
      previous.defaultAccess !== defaultAccess || JSON.stringify(previous.acpArgs) !== JSON.stringify(input.acpArgs) || resetsAcpDefault
    );
    const avatar = input.avatar === null ? undefined : input.avatar ?? previous?.avatar;
    const routing = input.routing === null ? undefined : input.routing ?? previous?.routing;
    const role = { ...input, avatar, defaultAccess, isolateHostPlugins, routing, id: roleId ?? randomUUID(),
      profileVersion: (previous?.profileVersion ?? 1) + (changed ? 1 : 0) };
    const save = () => {
      if (this.store.roles.listRoles().some((item) => item.handle === input.handle && item.id !== roleId)) conflict("Role handle already exists");
      this.store.roles.putRole(role);
    };
    if (roleId && (changed || acpConfigKeys.some((key) => previous?.[key] !== role[key]))) await this.changeRole(roleId, save);
    else save();
    return role;
  }

  private async changeRole(roleId: string, apply: () => void): Promise<void> {
    if (this.core.isClosing() || this.core.changingRoles.has(roleId) || [...this.core.roomRoleChanges.values()].includes(roleId)) {
      conflict("This role is changing its ACP configuration or the daemon is closing");
    }
    if (this.core.roleAssigned(roleId)) conflict("Stop the role's active turns before changing its ACP configuration");
    this.core.changingRoles.add(roleId);
    try {
      await this.core.turns.retirePool((key) => key.roleId === roleId);
      if (this.core.isClosing()) conflict("The daemon is closing");
      apply();
    } finally {
      this.core.changingRoles.delete(roleId);
    }
  }

  createRoom(workspaceId: string, title: string, projectRoot?: string): RoomRecord {
    const workspace = this.core.workspace(workspaceId);
    const projects = workspace.projects ?? [];
    const project = projectRoot ? projects.find(({ repoRoot }) => repoRoot === projectRoot) : projects[0];
    if (!project) throw new HttpError(400, "Select a project that belongs to this workspace");
    const id = randomUUID();
    const now = Date.now();
    const room: RoomRecord = {
      id, workspaceId, projectRoot: project.repoRoot, title, status: "idle", createdAt: now, updatedAt: now, archivedAt: null,
      taskState: { roomId: id, mandateEpoch: 0, inboxGroup: "idle", team: this.operatorState.newRoomTeam() },
    };
    this.store.rooms.createRoom(room);
    return room;
  }

  async deleteRole(roleId: string): Promise<DeleteResult> {
    this.core.role(roleId);
    const assigned = this.store.rooms.listRooms().some(({ taskState: { team, organization: org } }) => {
      if (team && [team.neonRoleId, team.astraRoleId, ...team.subagentRoleIds].includes(roleId)) return true;
      if (!org || org.phase === "done" || org.engineering?.result) return false;
      if (org.engineering?.reviewerRoleId === roleId || org.delegation?.workerRoleIds.includes(roleId) ||
          org.delegation?.reviewerRoleId === roleId) return true;
      return org.nodes.some(node => node.roleId === roleId &&
        (org.workerBatch?.nodeIds.includes(node.id) || node.planItemKey && node.workerStage !== "merged"));
    });
    if (assigned) conflict("Role is still assigned to a running or unfinished task");
    await this.changeRole(roleId, () => this.store.roles.deleteRole(roleId));
    this.operatorState.roleDeleted(roleId);
    return { id: roleId, deleted: true };
  }

  childDiff(roomId: string, nodeId: string) { return this.core.projection.childDiff(roomId, nodeId); }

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
    return this.core.projection.roomEvents(roomId, cursor, limit, direction);
  }

  agentHistory(roomId: string, roleId: string, scope: "room" | "task", nodeId?: string, beforeId?: number, limit?: number) {
    return this.core.projection.agentHistory(roomId, roleId, scope, nodeId, beforeId, limit);
  }

  agentHistoryDetail(roomId: string, eventId: number) {
    return this.core.projection.agentHistoryDetail(roomId, eventId);
  }

  agentHistoryDiff(roomId: string, eventId: number) {
    return this.core.projection.agentHistoryDiff(roomId, eventId);
  }

  roomMilestones(roomId: string, afterId: number, taskId?: number) {
    return this.core.projection.roomMilestones(roomId, afterId, taskId);
  }

  diffReviewNotes(roomId: string): DiffReviewNote[] {
    return this.core.projection.diffReviewNotes(roomId);
  }

  async createDiffReviewNote(roomId: string, input: Parameters<RoomReview["createDiffReviewNote"]>[1]): Promise<DiffReviewNote> {
    return this.review.createDiffReviewNote(roomId, input);
  }

  async updateDiffReviewNote(roomId: string, id: string, input: Parameters<RoomReview["updateDiffReviewNote"]>[2]): Promise<DiffReviewNote> {
    return this.review.updateDiffReviewNote(roomId, id, input);
  }

  async deleteDiffReviewNote(roomId: string, id: string, revision: number): Promise<DeleteResult> {
    return this.review.deleteDiffReviewNote(roomId, id, revision);
  }

  async dispatchDiffReview(roomId: string, input: Parameters<RoomReview["dispatchDiffReview"]>[1]) {
    return this.review.dispatchDiffReview(roomId, input);
  }

  async resolveDiffReviewNote(roomId: string, id: string, input: Parameters<RoomReview["resolveDiffReviewNote"]>[2]): Promise<DiffReviewNote> {
    return this.review.resolveDiffReviewNote(roomId, id, input);
  }

  roomSummary<T extends RoomRecord>(room: T, projection?: Parameters<RoomCore["projection"]["roomSummary"]>[1]): T & { displayState?: RoomDisplayState } {
    return this.core.projection.roomSummary(room, projection);
  }

  roomState(room: RoomRecord, jobs?: Parameters<RoomCore["projection"]["roomState"]>[1]): RoomStateChanged {
    return this.core.projection.roomState(room, jobs);
  }

  async readRoom(roomId: string, includeDiff = true, cursor?: Parameters<RoomCore["projection"]["readRoom"]>[2]) {
    return this.core.projection.readRoom(roomId, includeDiff, cursor);
  }

  getMemorySource(workspaceId: string, eventId: number) {
    return this.core.projection.getMemorySource(workspaceId, eventId);
  }

  async handoffPreview(roomId: string, preparedId: number) {
    return this.core.projection.handoffPreview(roomId, preparedId);
  }

  async readAttachment(roomId: string, id: string) {
    return this.core.projection.readAttachment(roomId, id);
  }

  startQueuedMessages(): void { this.messages.startQueuedMessages(); }
  sendMessage(roomId: string, input: Parameters<MessageDispatcher["sendMessage"]>[1]) { return this.messages.sendMessage(roomId, input); }
  cancelQueued(roomId: string, id?: string) { return this.messages.cancelQueued(roomId, id); }
  pendingProposal(roomId: string) { return this.work.pendingProposal(roomId); }

  externalSession(roomId: string) { return this.externalSessions.view(roomId); }
  waitExternalSession(roomId: string) { return this.externalSessions.wait(roomId); }
  bindExternalSession(roomId: string, reference: unknown) { return this.externalSessions.bind(roomId, reference); }
  refreshExternalSession(roomId: string) { return this.externalSessions.refresh(roomId); }
  unbindExternalSession(roomId: string) { return this.externalSessions.unbind(roomId); }

  updateRoom(roomId: string, input: RoomUpdateInput): Promise<RoomRecord> { return this.lifecycle.updateRoom(roomId, input); }
  archivePreview(before: number, workspaceId?: string, roomIds?: string[], docIds?: string[]) {
    return this.lifecycle.archivePreview(before, workspaceId, roomIds, docIds);
  }
  archiveHistory(input: { before: number; workspaceId?: string; roomIds?: string[]; docIds?: string[] }) {
    return this.lifecycle.archiveHistory(input);
  }
  setRoomArchived(roomId: string, archived: boolean): Promise<RoomRecord> {
    return this.lifecycle.setRoomArchived(roomId, archived);
  }
  deleteRoom(roomId: string): Promise<DeleteResult> {
    return this.lifecycle.deleteRoom(roomId);
  }
  dismissNotice(roomId: string): Promise<RoomRecord> { return this.lifecycle.dismissNotice(roomId); }
  recheckProcesses(roomId: string, acknowledgement?: Parameters<RoomLifecycle["recheckProcesses"]>[1]): Promise<RoomRecord> {
    return this.lifecycle.recheckProcesses(roomId, acknowledgement);
  }
  decide(roomId: string, input: Parameters<RoomLifecycle["decide"]>[1]): Promise<RoomRecord> { return this.lifecycle.decide(roomId, input); }
  resume(roomId: string, input?: RoomResumeInput): Promise<RoomRecord> { return this.lifecycle.resume(roomId, input); }
  endTask(roomId: string, input: Parameters<RoomLifecycle["endTask"]>[1]): Promise<RoomRecord> { return this.lifecycle.endTask(roomId, input); }
  overrideRole(roomId: string, roleId: string, input: OverrideInput) { return this.lifecycle.overrideRole(roomId, roleId, input); }
  resetRoleSession(roomId: string, roleId: string) { return this.lifecycle.resetRoleSession(roomId, roleId); }
  stop(roomId: string): Promise<RoomRecord> { return this.lifecycle.stop(roomId); }
  stopTurn(roomId: string, turnId: string) { return this.lifecycle.stopTurn(roomId, turnId); }
  recover(): Promise<void> { return this.lifecycle.recover(); }
  async close(): Promise<void> {
    await this.externalSessions.close();
    await this.lifecycle.close();
  }

  private invalidateExternalSessions(roomIds: readonly string[]): void {
    for (const roomId of roomIds) this.externalSessions.invalidate(roomId);
  }
}
