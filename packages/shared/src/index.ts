export type EffortLevel = string;
export type SpeedTier = "standard" | "fast";
export type RoleAccess = "discuss" | "code" | "audit";

export interface RoleProfile {
  id: string;
  handle: string;
  displayName: string;
  avatar?: string;
  isolateHostPlugins?: boolean;
  acpCommand: string;
  acpArgs: string[];
  model?: string;
  effort?: EffortLevel;
  speedTier?: SpeedTier;
  rolePrompt: string;
  profileVersion: number;
  defaultAccess: RoleAccess;
}

export interface RoomRoleOverride {
  roomId: string;
  roleId: string;
  model?: string;
  effort?: EffortLevel;
  speedTier?: SpeedTier;
}

export type RoomStatus =
  | "idle"
  | "discussing"
  | "coding"
  | "auditing"
  | "awaiting_approval"
  | "paused"
  | "interrupted_on_restart"
  | "stopping"
  | "needs_check";

export interface GitSnapshot {
  head: string;
  worktreeTree: string;
  indexTree: string;
}

export interface CommandSpec {
  command: string;
  args: string[];
  timeoutMs?: number;
}

export interface WorkspaceSettings {
  symlinkFiles?: string[];
  setupCommand?: CommandSpec;
  opener?: "system" | "code" | "agy";
}

export type WorkspaceSettingsUpdate = Omit<WorkspaceSettings, "setupCommand"> & { setupCommand?: CommandSpec | null };

export interface WorktreeSetup {
  status: "running" | "passed" | "failed" | "interrupted";
  exitCode?: number;
  detail?: string;
}

export interface ManagedWorktree {
  id: string;
  path: string;
  branch: string;
  head: string;
  dirty: boolean;
  roomId?: string;
  roomTitle?: string;
  roomStatus?: RoomStatus;
  canClean: boolean;
  category?: "active" | "dirty" | "unmerged" | "merged" | "idle";
  canPrune?: boolean;
}

export interface WorktreePruneResult {
  removed: string[];
  skipped: Array<{ id: string; reason: string }>;
}

export interface TaskCheckpoint {
  id: number;
  eventId: number;
  roleId: string;
  summary: string;
  createdAt: number;
  snapshot: GitSnapshot;
  taskBranch: string;
}

export interface TerminalState {
  id: string;
  command: string;
  cwd: string;
  source: "task" | "repo";
  status: "running" | "exited" | "stopped" | "failed";
  chunks: Array<{ stream: "stdout" | "stderr"; text: string }>;
  truncated: boolean;
  chunkOffset?: number;
  exitCode: number | null;
  startedAt: number;
  endedAt?: number;
  error?: string;
}

export interface RoomQueueItem {
  id: string;
  text: string;
  roleIds: string[];
  createdAt: number;
}

export interface RoomActivityUpdate {
  status: RoomStatus;
  updatedAt: number;
  lastActivityId?: number;
}

export interface DeliveryPreview {
  defaultBranch: string;
  defaultHead: string;
  taskBranch: string;
  taskHead: string;
  mode: "fast_forward" | "merge_commit" | "already_merged" | "conflict";
  conflicts: string[];
}

export interface DeliveryResult {
  defaultBranch: string;
  commitSha: string;
  mode: Exclude<DeliveryPreview["mode"], "conflict">;
}

export type DiffSourceKind = "task" | "working_tree" | "branch";

export interface LocalBranches {
  defaultBranch: string;
  current?: string;
  branches: string[];
}

export interface DiffSourceResult {
  source: DiffSourceKind;
  base: string;
  target: string;
  stat: string;
  files: string[];
  patch: string;
  reviewable: boolean;
}

export type RoomFileSource = "repo" | "task";

export interface RoomFileDirectory {
  source: RoomFileSource;
  root: string;
  path: string;
  parent?: string;
  entries: Array<{ name: string; path: string; kind: "directory" | "file"; size?: number; previewable?: boolean }>;
  truncated: boolean;
}

export interface RoomFileContent {
  source: RoomFileSource;
  root: string;
  path: string;
  size: number;
  text: string;
  format: "markdown" | "code";
  language?: string;
}

export interface RoomFileReference {
  source: RoomFileSource;
  path: string;
}

export interface RoomFileSearch {
  source: RoomFileSource;
  root: string;
  paths: string[];
  truncated: boolean;
}

export const imageMimeTypes = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
export type ImageMimeType = typeof imageMimeTypes[number];
export const messageMediaLimits = { imageBytes: 5 * 1024 * 1024, images: 3, fileReferences: 12 } as const;

export interface MessageImageInput {
  name: string;
  mimeType: ImageMimeType;
  data: string;
}

export interface MessageImage {
  id: string;
  name: string;
  mimeType: ImageMimeType;
  size: number;
}

export interface MessageMedia {
  attachments?: MessageImage[];
  fileReferences?: RoomFileReference[];
}

export type MessageIntent = "discuss" | "start" | "interrupt" | "continue" | "coordinate";
export type PlanApproval = "confirm" | "delegated";

export interface PendingPlan {
  epoch: number;
  sourceEventId: number;
  requestEventId?: number;
  summary: string;
  request: string;
  coordinatorRoleId: string;
  writerRoleId: string;
  auditRoleId: string;
  checkRequirements?: string[];
  test?: CommandSpec;
  experiment?: CommandSpec;
}

export interface CoordinationFields {
  coordinatorHandle?: string;
  targetHandles?: string[];
}

export interface AdoptPlanInput {
  sourceEventId: number;
  summary?: string;
  constraints: string[];
  roleHandle?: string;
  auditHandle?: string;
  test?: CommandSpec;
  experiment?: CommandSpec;
}

export type ApprovalScope = "once" | "workspace";
export type ToolPolicy = "full_auto" | "ask_unknown" | "auto_deny";

export type MemoryScope = "global" | "workspace" | "room";
export type MemoryScopeFilter = MemoryScope | "all";

export type MemoryProfileTarget = "preference" | "facts";

export interface MemoryProfile {
  target: MemoryProfileTarget;
  workspaceId?: string;
  markdown: string;
  revision: string;
  docId?: string;
}

export interface MemoryEntryInput {
  target: MemoryProfileTarget;
  section: string;
  key: string;
  content?: string;
  action: "upsert" | "remove";
  reason: string;
}

export interface MemoryUpdatedPayload extends Pick<MemoryEntryInput, "target" | "section" | "key" | "action" | "reason"> {
  workspaceId?: string;
  entryId: string;
}

export interface MemoryUndonePayload {
  eventId: number;
  target: MemoryProfileTarget;
  workspaceId?: string;
  entryId: string;
}

export interface MemoryContext {
  workspaceId?: string;
  roomId?: string;
}

export interface KnowledgeDocIndex {
  docId: string;
  scope: MemoryScope;
  title: string;
  sectionCount: number;
  summary: string;
  tags: string[];
  updatedAt: number;
}

export interface KnowledgeDoc extends KnowledgeDocIndex {
  sourcePath?: string;
}

export interface ScopedMemoryHit {
  id: number;
  scope: MemoryScope;
  docId?: string;
  sectionId?: number;
  sectionPath?: string;
  roomId?: string;
  sourceEventId?: number;
  sourceKind: "plan" | "experiment" | "audit" | "conclusion" | "imported";
  title: string;
  snippet: string;
  createdAt: number;
}

export interface MemorySectionSelector {
  itemId?: number;
  docId?: string;
  sectionPath?: string;
}

export type MemorySectionResult =
  | { kind: "section"; item: ScopedMemoryHit; text: string; truncated: boolean }
  | { kind: "index"; doc: KnowledgeDocIndex; sections: Array<{
      sectionId: number; sectionPath: string; title: string; summary: string;
    }>; truncated: boolean };

export interface KnowledgeImportResult {
  imported: number;
  updated: number;
  unchanged: number;
  deleted: number;
}

export interface WorkspaceToolGrant {
  workspaceId: string;
  grantKey: string;
  label: string;
  createdAt: number;
}

export interface DeniedTool {
  label: string;
  grantKey?: string;
}

export interface EmptyFailure {
  reason: "tool_denied" | "tools_failed";
  deniedTools: DeniedTool[];
}

export interface ContinueTarget {
  roleIds: string[];
  action: "code" | "discuss";
}

export interface ApprovalDecisionInput {
  decision: "allow" | "deny";
  scope?: ApprovalScope;
}

export interface StopTurnResult {
  turnId: string;
  stopReason: "cancelled";
}

export interface RoomRenameInput {
  title: string;
}

export interface RoomUpdateInput {
  title?: string;
  toolPolicy?: ToolPolicy;
  leaderRoleId?: string | null;
  leaderAutoApprove?: boolean;
}

export interface DeleteResult {
  id: string;
  deleted: true;
}

export interface TaskState {
  roomId: string;
  mandateEpoch: number;
  activePlanVersion: number;
  activePlanSummary: string;
  pendingPlan?: PendingPlan;
  planApproval?: PlanApproval;
  leaderRoleId?: string;
  leaderAutoApprove?: boolean;
  toolPolicy?: ToolPolicy;
  taskBranch?: string;
  worktreePath?: string;
  baseCommitSha?: string;
  lastShadowTreeSha?: string;
  lastTestCommand?: string;
  lastTestExitCode?: number;
  lastAuditedTreeSha?: string;
  finalCommitSha?: string;
  consecutiveStallCount: number;
  activeWriterRoleId?: string;
  pauseReason?: string;
  writerRoleId?: string;
  auditRoleId?: string;
  taskSourceEventId?: number;
  setup?: WorktreeSetup;
  discussionResume?: { sourceEventId: number; roleIds: string[] };
  test?: CommandSpec;
  experiment?: CommandSpec;
  turnSnapshot?: GitSnapshot;
  stoppedSnapshot?: GitSnapshot;
  ownedProcessIds?: number[];
}

export type RoomEventKind =
  | "agent_silent"
  | "checkpoint.created"
  | "memory.updated"
  | "memory.undone"
  | "human_message"
  | "agent_message"
  | "attachment_notice"
  | "plan_proposed"
  | "plan_adopted"
  | "tool_denied"
  | "direct_start"
  | "experiment_result"
  | "handoff_queued"
  | "code_snapshot"
  | "test_result"
  | "audit_verdict"
  | "commit_created"
  | "approval_requested"
  | "approval_resolved"
  | "paused"
  | "stopped"
  | "quota_exhausted"
  | "model_switched"
  | "worktree_missing"
  | "restart_detected";

export const roomActivityKinds = ["agent_message", "commit_created", "paused", "stopped", "quota_exhausted", "agent_silent"] as const satisfies readonly RoomEventKind[];

export interface AcpConfigOptionView {
  id: string;
  key?: "model" | "effort" | "speed" | "mode";
  name: string;
  category?: string;
  currentValue: string | boolean;
  options: Array<{ value: string | boolean; name: string }>;
}

export interface AgentToolActivity {
  id: string;
  title?: string;
  kind?: string;
  status?: "pending" | "in_progress" | "completed" | "failed";
  locations?: string[];
  updatedAt: number;
}

export interface LiveTurn {
  roleId: string;
  turnId: string;
  startedAt: number;
  lastSeq: number;
  text: string;
  thought: string;
  tool: string[];
  toolActivity?: AgentToolActivity[];
  configOptions: AcpConfigOptionView[];
}

export interface AgentChunk {
  roleId: string;
  turnId: string;
  channel: "text" | "thought" | "tool";
  delta: string;
  startedAt?: number;
  configOptions?: AcpConfigOptionView[];
  toolUpdate?: AgentToolActivity;
}

export function appendTurnChunk(turn: LiveTurn, chunk: AgentChunk, seq: number): LiveTurn {
  if (chunk.channel === "tool") {
    const line = chunk.delta.trim().slice(0, 1000);
    const tool = line && line !== turn.tool.at(-1) ? [...turn.tool.slice(-29), line] : turn.tool;
    if (!chunk.toolUpdate) return { ...turn, tool, lastSeq: seq };
    const update = chunk.toolUpdate;
    const prior = turn.toolActivity ?? [];
    const known = prior.some(({ id }) => id === update.id);
    const toolActivity = known
      ? prior.map((entry) => entry.id === update.id ? { ...entry, ...update } : entry)
      : [...prior.slice(-29), update];
    return { ...turn, tool, toolActivity, lastSeq: seq };
  }
  const limit = chunk.channel === "text" ? 128_000 : 24_000;
  return { ...turn, [chunk.channel]: (turn[chunk.channel] + chunk.delta).slice(-limit), lastSeq: seq };
}

export interface WsEnvelope<T = unknown> {
  type:
    | "room.state_changed"
    | "room.queue_changed"
    | "workspace.room_activity"
    | "terminal.updated"
    | "event.appended"
    | "agent.chunk"
    | "diff.updated"
    | "turn.retries_changed"
    | "approval.requested"
    | "approval.resolved";
  roomId: string;
  seq: number;
  ts: number;
  payload: T;
}

export { findRoleMentions, maskRoleMentionCode, isRoleHandle, normalizeRoleHandle, roleHandlePattern, type RoleMention } from "./mentions.js";

export { heldWriterTarget, leaderExecutionForbidden, resolveMessageRoutePreview, resolveMessageTaskRoles,
  type MessageRouteContext, type MessageRouteInput, type MessageRoutePreview } from "./message-route.js";

export { parsePatch, type PatchFile, type PatchLine } from "./patch.js";
