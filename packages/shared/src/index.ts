export { delegationIntent, branchNameIssue, type Delegation } from "./delegation.js";
import type { MessageRouteInput, RoomConversationRouting } from "./message-route.js";
export { conversationApproval, dialogueText, explicitWorktree, requestsReadOnly } from "./conversation-work.js";
import type { EngineeringState } from "./engineering.js";
export type { EngineeringAudit, EngineeringCoverage, EngineeringCoverageItem, EngineeringResult, EngineeringState } from "./engineering.js";

export type EffortLevel = string;
export type SpeedTier = "standard" | "fast";
export type RoleAccess = "discuss" | "code" | "audit";

export interface RoleRouting {
  capabilityLabel?: string;
  cost?: "included" | "metered";
}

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
  routing?: RoleRouting;
  profileVersion: number;
  defaultAccess: RoleAccess;
}

export const workerFeedbackSampleSize = 20;
export const workerExperienceLimit = 400;
export const routingCapabilityLimit = 120;

export type WorkerOutcome = "completed" | "failed" | "empty_reply" | "timeout" | "cancelled";
export type WorkerFailure = "auth_required" | "quota_exhausted" | "provider_error" | "configuration" | "tool_denied" | "tools_failed";

export interface WorkerTestEvidence {
  command: CommandSpec;
  tree: string;
  exitCode: number;
  timedOut: boolean;
}

export interface WorkerAttempt {
  roomId: string;
  nodeId: string;
  turnId: string;
  startedAt: number;
  outcome?: WorkerOutcome;
  failure?: WorkerFailure;
  durationMs?: number;
  test?: WorkerTestEvidence;
  conflict?: boolean;
  reworkOf?: string;
}

export interface WorkerExperience {
  note: string;
  revision: number;
  updatedAt?: number;
  source?: { roomId: string; nodeId: string; astraRoleId: string };
}

export interface WorkerFeedback {
  combinations?: import("./worker-evidence.js").WorkerCombinationSummary[];
  experience: WorkerExperience;
  attempts: WorkerAttempt[];
}

export function summarizeWorkerAttempts(attempts: WorkerAttempt[]) {
  const latest = new Map<string, WorkerAttempt>();
  const conflicts = new Set<string>();
  const outcomes = { completed: 0, failed: 0, empty_reply: 0, timeout: 0, cancelled: 0, unfinished: 0 };
  let durationMs = 0;
  let timedAttempts = 0;
  for (const attempt of attempts) {
    const key = attempt.roomId + ":" + attempt.nodeId;
    const previous = latest.get(key);
    if (!previous || previous.startedAt < attempt.startedAt) latest.set(key, attempt);
    if (attempt.conflict) conflicts.add(key);
    outcomes[attempt.outcome ?? "unfinished"]++;
    if (attempt.durationMs !== undefined) {
      durationMs += attempt.durationMs;
      timedAttempts++;
    }
  }
  const nodes = [...latest.values()];
  const tests = nodes.flatMap(({ test }) => test ? [test] : []);
  const passed = tests.filter(({ exitCode, timedOut }) => !timedOut && exitCode === 0).length;
  return {
    nodes: nodes.length, turns: attempts.length, outcomes, timedAttempts,
    averageDurationMs: timedAttempts ? Math.round(durationMs / timedAttempts) : null,
    tests: { passed, failed: tests.length - passed, unknown: nodes.length - tests.length },
    conflicts: conflicts.size, reworks: nodes.filter(({ reworkOf }) => reworkOf).length,
  };
}

export interface RoomRoleOverride {
  roomId: string;
  roleId: string;
  model?: string;
  effort?: EffortLevel;
  speedTier?: SpeedTier;
}

export type OverrideInput = Pick<RoomRoleOverride, "model" | "effort" | "speedTier">;
export type RoleInput = Omit<RoleProfile, "id" | "profileVersion" | "defaultAccess" | "avatar" | "routing"> &
  Partial<Pick<RoleProfile, "defaultAccess">> & { avatar?: string | null; routing?: RoleRouting | null };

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

export interface WorkspaceRecord {
  id: string;
  name: string;
  repoRoot: string;
  defaultBranch: string;
  createdAt: number;
  settings?: WorkspaceSettings;
  projects?: WorkspaceProject[];
  deletedAt?: number | null;
}

export interface WorkspaceProject {
  repoRoot: string;
  name: string;
  defaultBranch: string;
  createdAt: number;
  settings?: WorkspaceSettings;
  position: number;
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

/** Status of the selected dialogue; the organization's persisted status remains separate. */
export interface RoomDisplayState {
  status: RoomStatus;
  inboxGroup: InboxGroup;
  conversationRoleId: string;
}

export interface RoomActivityUpdate {
  workspaceId: string;
  title: string;
  status: RoomStatus;
  inboxGroup: InboxGroup;
  displayState?: RoomDisplayState;
  updatedAt: number;
  archivedAt?: number | null;
  lastActivityId?: number;
  notice?: "approval" | "completed" | "delivery" | "failure" | "reply" | "reply_failed";
}

export interface RoomSearchHit {
  roomId: string;
  title: string;
  archivedAt: number | null;
  eventId: number | null;
  snippet: string | null;
}

export interface RoomSearchPage {
  hits: RoomSearchHit[];
  beforeId?: number;
}

export interface DeliveryPreview {
  baseHead?: string;
  baseBranch?: string;
  originalBranch?: string;
  proposedBranch?: string;
  alternatives?: { branch: string; checkedOut: boolean }[];
  targetVersion?: string;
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
  review?: import("./diff-review.js").DiffReviewVersion;
}

export type RoomFileSource = "repo" | "task";

export interface RoomFileDirectory {
  source: RoomFileSource;
  root: string;
  project?: string;
  projectName?: string;
  path: string;
  parent?: string;
  entries: Array<{ name: string; path: string; kind: "directory" | "file"; size?: number; previewable?: boolean }>;
  truncated: boolean;
}

export interface RoomFileContent {
  source: RoomFileSource;
  root: string;
  project?: string;
  projectName?: string;
  path: string;
  size: number;
  text: string;
  format: "markdown" | "code";
  language?: string;
}

export interface RoomFileReference {
  source: RoomFileSource;
  path: string;
  project?: string;
}

export interface RoomFileSearch {
  source: RoomFileSource;
  root: string;
  paths: string[];
  hits?: Array<{ project: string; projectName: string; path: string }>;
  truncated: boolean;
}

export const imageMimeTypes = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
export type ImageMimeType = typeof imageMimeTypes[number];
export const messageMediaLimits = { imageBytes: 5 * 1024 * 1024, images: 3, fileReferences: 12 } as const;

export type MessageDelivery =
  | { mode?: "queue" | "work" | "consult"; expectedEpoch?: never }
  | { mode: "steer"; expectedEpoch: number }
  | { mode: "supplement"; expectedEpoch: number };

export type MessageInput = MessageRouteInput & MessageDelivery & {
  proposal?: ProposalApproval;
  handoff?: import("./task-memory.js").HandoffSelection;
  requestId?: string;
  sourceEventIds?: number[];
  attachments?: MessageImageInput[];
  fileReferences?: RoomFileReference[];
  test?: CommandSpec;
  reviewTaskHead?: string;
};

export interface ProposalApproval {
  useExisting?: true;
  newBranch?: string;
  eventId: number;
  branch: string;
  head: string;
}

export interface RoomProposal {
  eventId: number;
  seq: number;
  summary: string;
  roleId: string;
  canSwitchToAstra?: true;
  requireExplicitReview?: boolean;
  branches: Array<{ branch: string; head: string }>;
  bases?: Array<{ branch: string; head: string }>;
  newBranch?: string;
  baseBranch?: string;
  delegation?: import("./delegation.js").Delegation;
  suggestedBranch?: string;
  targetIssue?: string;
}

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

export type MemoryScope = "global" | "workspace" | "room";
export type MemoryScopeFilter = MemoryScope | "all";

export type MemoryProfileTarget = "preference" | "facts";

export type SemanticState = "off" | "standby" | "indexing" | "ready" | "unavailable";

export interface MemoryCandidate {
  id: number;
  previous?: { section: string; content: string; updateEventId?: number };
  target: MemoryProfileTarget;
  key: string;
  content: string;
  reason: string;
  createdAt: number;
  roomId?: string;
  sourceEventId?: number;
}

export interface MemoryProfile {
  evidence?: import("./memory-evidence.js").MemoryProfileEvidence[];
  target: MemoryProfileTarget;
  workspaceId?: string;
  markdown: string;
  revision: string;
  docId?: string;
}

export interface MemoryEntryProvenance {
  kind: "explicit" | "observed" | "inferred";
  sourceEventId: number;
  quote?: string;
}

export interface MemoryEntryInput {
  target: MemoryProfileTarget;
  section: string;
  key: string;
  content?: string;
  action: "upsert" | "remove";
  reason: string;
  provenance?: MemoryEntryProvenance;
}

export interface MemoryUpdatedPayload extends Pick<MemoryEntryInput, "target" | "section" | "key" | "action" | "reason" | "provenance"> {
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
  archivedAt?: number;
}

export interface KnowledgeDoc extends KnowledgeDocIndex {
  sourcePath?: string;
}

export interface ScopedMemoryHit {
  id: number;
  scope: MemoryScope;
  workspaceId?: string;
  workspaceName?: string;
  docId?: string;
  sectionId?: number;
  sectionPath?: string;
  roomId?: string;
  sourceEventId?: number;
  sourceKind: "plan" | "experiment" | "audit" | "conclusion" | "imported" | "message";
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

export interface DeniedTool {
  label: string;
}

export interface EmptyFailure {
  reason: "tool_denied" | "tools_failed";
  deniedTools: DeniedTool[];
}

export interface StopTurnResult {
  turnId: string;
  stopReason: "cancelled";
}

export interface RoomRenameInput {
  title: string;
}

export interface TeamConfig {
  /** V9 allows Astra to handle reception and final communication on its own. */
  neonRoleId?: string;
  astraRoleId: string;
  /** An empty list allows assignments to any registered role. */
  subagentRoleIds: string[];
  maxConcurrency: number;
}

export function suggestedTeam(roles: readonly Pick<RoleProfile, "id" | "handle">[]): TeamConfig {
  const astraRoleId = roles.find(({ handle }) => handle === "astra")?.id ?? "";
  return { astraRoleId, maxConcurrency: 10, subagentRoleIds: [] };
}

export interface ExecutionNode {
  id: string;
  parentId?: string;
  tier: "neon" | "astra" | "subagent";
  roleId: string;
  status: "running" | "completed" | "failed" | "stopped" | "waiting";
  /** Immutable assignment, present on newly dispatched nodes. */
  goal?: string;
  /** Durable per-work key, independent of the assigning role, epoch and ACP turn. */
  planItemKey?: string;
  writeScope?: string[];
  dependsOn?: string[];
  rationale?: string;
  /** Immutable producer identities actually consumed by this assignment. */
  inputs?: Array<{ planItemKey: string; nodeId: string; commit: string }>;
  completionTurnId?: string;
  resolution?: { commit: string; tree: string; testEventId: number };
  /** Durable dispatch phase for isolated editing workers. */
  workerStage?: "queued" | "running" | "committed" | "merged" | "conflict" | "interrupted" | "failed";
  workerSetup?: WorktreeSetup;
  workerTest?: CommandSpec;
  reworkOf?: string;
  /** Most recent public activity summary for this worker. */
  progress?: string;
  summary: string;
  startedAt: number;
  endedAt?: number;
  changes?: string;
  worktree?: string;
  commit?: string;
}

export interface AgentParticipant {
  roleId: string;
  turns: number;
  lastAt: number;
}

export type AgentHistoryKind = "agent_assigned" | "agent_message" | "agent_silent" | "tool_denied" | "agent_artifact" | "test_result";

export interface AgentHistoryEntry {
  id: number;
  kind: AgentHistoryKind;
  createdAt: number;
  preview?: string;
  nodeId?: string;
  stopReason?: string;
  commit?: string;
  exitCode?: number;
  hasDiff: boolean;
}

export interface AgentHistoryPage {
  entries: AgentHistoryEntry[];
  beforeId?: number;
}

export interface AgentHistoryDetail {
  text?: string;
  tools?: Array<Pick<AgentToolActivity, "title" | "kind" | "status">>;
  toolCount?: number;
}

export interface DecisionCard {
  kind: "functional" | "revision_limit";
  id: string;
  question: string;
  options: Array<{ id: string; label: string }>;
}

export const decisionTextLimit = 4000;

// Also stored as the payload of the operator's decision event.
export type DecisionInput = { cardId: string } & (
  { optionId: string; text?: string } | { optionId?: undefined; text: string }
);

export interface WorkerBatch {
  id: string;
  nodeIds: string[];
  base: string;
  opening: GitSnapshot;
  integration?: { tree: string; nodeIds: string[] };
}

export interface OrganizationState {
  /** Stored with the task so an incompatible database can be rejected before recovery. */
  flowVersion?: 9;
  conversationPlanEventId?: number;
  delegation?: import("./delegation.js").Delegation;
  target?: { repoRoot: string; defaultBranch: string; head?: string; createdFrom?: string; pendingCreation?: boolean };
  sourceEventIds?: number[];
  materialEventIds?: number[];
  reconciledThroughEventId?: number;
  engineering?: EngineeringState;
  nodes: ExecutionNode[];
  diffReview?: { eventId: number; opening?: GitSnapshot };
  workerBatch?: WorkerBatch;
  steeringEventIds?: number[];
  request: string;
  revisionCount: number;
  phase: "neon" | "astra" | "review" | "decision" | "done";
  resumePhase?: "neon" | "astra" | "review";
  revisionLimitReview?: boolean;
  briefing?: { summary: string; files: string[]; verification: string };
  decision?: DecisionCard;
  assignment?: { background: string; goal: string; constraints: string[]; preferences: string };
  evidence?: { head: string; tree: string; indexTree: string; files: string[]; stat: string; verification: string; exitCode: number; test: CommandSpec };
  feedback?: string;
}

export type InboxGroup = "decision" | "running" | "merge" | "idle";

export interface RoomUpdateInput {
  title?: string;
  team?: TeamConfig;
  takeoverProposalId?: number;
}

export interface DeleteResult {
  id: string;
  deleted: true;
}

/** The operator's last addressed conversation, separate from the organization owner. */
export interface RoomConversation {
  roleId: string;
  requestEventId: number;
  anchorEventId: number;
}

export type EndTaskInput = { expectedEpoch: number } & (
  | { taskSourceEventId: number; proposalEventId?: never }
  | { proposalEventId: number; taskSourceEventId?: never }
);

export interface TaskState {
  proposalsClearedThrough?: number;
  /** 结束任务时保留旧目录，此后为新委托分配独立目录。 */
  separateTaskPath?: true;
  /** Absent on older rooms; null means the operator returned to the team. */
  conversation?: RoomConversation | null;
  roomId: string;
  mandateEpoch: number;
  team?: TeamConfig;
  inboxGroup: InboxGroup;
  organization?: OrganizationState;
  taskBranch?: string;
  worktreePath?: string;
  baseCommitSha?: string;
  lastShadowTreeSha?: string;
  lastTestCommand?: string;
  lastTestExitCode?: number;
  lastAuditedTreeSha?: string;
  finalCommitSha?: string;
  /** Retained until this audited commit is replaced, even if its checkout is removed. */
  deliveryTarget?: Pick<WorkspaceRecord, "repoRoot" | "defaultBranch"> & {
    version?: string; originalBranch?: string; baseBranch?: string; proposalEventId?: number; sourceEventId?: number;
  };
  deliveredTaskSha?: string;
  pauseReason?: string;
  taskSourceEventId?: number;
  setup?: WorktreeSetup;
  test?: CommandSpec;
  turnSnapshot?: GitSnapshot;
  stoppedSnapshot?: GitSnapshot;
  ownedProcessIds?: number[];
  processCheck?: {
    status: "idle" | "paused" | "interrupted_on_restart" | "awaiting_approval" | "needs_check";
    pauseReason?: string;
    recoveryId?: string;
  };
}

export interface PreviousProcessAcknowledgement {
  recoveryId: string;
  pids: number[];
}

export interface RoomRecord {
  id: string;
  workspaceId: string;
  projectRoot?: string;
  title: string;
  status: RoomStatus;
  taskState: TaskState;
  createdAt: number;
  updatedAt: number;
  archivedAt?: number | null;
}

export interface RoomEvent {
  id: number;
  roomId: string;
  workspaceId: string;
  seq: number;
  kind: StoredEventKind;
  actorType: "human" | "agent" | "system";
  actorId: string;
  mandateEpoch: number;
  contentText?: string;
  payload?: unknown;
  createdAt: number;
}

export interface RoomHistoryContext {
  answers?: DecisionInput[];
  undone?: number[];
}

export interface RoomHistoryPage {
  events: RoomEvent[];
  hasMoreEvents: boolean;
  hasNewerEvents?: boolean;
  historyContext?: RoomHistoryContext;
}

export interface RoomStateChanged extends RoomConversationRouting {
  status: RoomStatus;
  taskState: TaskState;
  displayState?: RoomDisplayState;
  archivedAt?: number | null;
  hasActiveJob?: boolean;
  activeRoleIds?: string[];
  activeTurnIds?: string[];
}

export type RoomEventKind =
  | "acp_setup_retry"
  | "work_proposed"
  | "work_progress"
  | "work_inputs_bound"
  | "work_audit"
  | "technical_result"
  | "context_prepared"
  | "agent_silent"
  | "agent_assigned"
  | "agent_artifact"
  | "checkpoint.created"
  | "memory.updated"
  | "memory.confirmed"
  | "memory.undone"
  | "human_message"
  | "agent_message"
  | "attachment_notice"
  | "decision_requested"
  | "briefing"
  | "tool_denied"
  | "code_snapshot"
  | "test_result"
  | "commit_created"
  | "paused"
  | "stopped"
  | "quota_exhausted"
  | "model_switched"
  | "role_session_reset"
  | "previous_processes_detached"
  | "worktree_missing"
  | "restart_detected";

// Persisted V1–V7 events keep their original kind when clients page through history.
export type StoredEventKind = RoomEventKind | "plan_proposed" | "plan_adopted" | "direct_start" | "experiment_result" |
  "handoff_queued" | "audit_verdict" | "approval_requested" | "approval_resolved";

export const roomActivityKinds = ["agent_message", "briefing", "decision_requested", "commit_created", "paused", "stopped", "quota_exhausted", "agent_silent"] as const satisfies readonly RoomEventKind[];
export function isRoomActivity(event: {kind:string;payload?:unknown}): boolean {
  return roomActivityKinds.some(kind => kind === event.kind) && (event.payload as {audience?:string} | undefined)?.audience !== "progress";
}


export const roomMilestoneLabels = {
  human_message: "操作者",
  decision_requested: "拍板",
  briefing: "简报",
  paused: "暂停",
  stopped: "中断",
  quota_exhausted: "额度受限",
  restart_detected: "服务重启",
  tool_denied: "工具被拒绝",
  attachment_notice: "附件异常",
  worktree_missing: "工作树缺失",
  agent_silent: "角色静默",
  test_result: "验证失败",
  agent_message: "回复异常",
} as const satisfies Partial<Record<RoomEventKind, string>>;

export interface RoomMilestone {
  id: number;
  kind: keyof typeof roomMilestoneLabels;
  createdAt: number;
  summary: string;
}

export interface WorkMilestone extends Omit<RoomMilestone, "kind"> {
  kind: RoomEventKind;
  taskSourceEventId: number;
  nodeId?: string;
  planItemKey?: string;
  tree?: string;
  exitCode?: number;
  verdict?: string;
  stage?: string;
}

export interface AcpConfigOptionView {
  id: string;
  key?: "model" | "effort" | "speed" | "mode";
  name: string;
  category?: string;
  currentValue: string | boolean;
  options: Array<{ value: string | boolean; name: string }>;
}

export type ToolCategory = "read" | "edit" | "command" | "other";
export type TurnBlock = { type: "thought"; text: string } | { type: "text"; text: string } | { type: "tool"; toolId: string };

const editTool = /(?:^|[^a-z0-9])(?:multi[_ -]?edit|apply[_ -]?(?:edits|patch)|edit(?:ing)?|writ(?:e|ing)|replace|patch)(?:[^a-z0-9]|$)/iu;
const commandTool = /(?:^|[^a-z0-9])(?:bash|execute|run[_ -]?(?:shell[_ -]?)?command)(?:[^a-z0-9]|$)/iu;
const readTool = /(?:^|[^a-z0-9])(?:read(?:ing)?|view|search(?:ing)?|grep|glob)(?:[^a-z0-9]|$)/iu;

export function toolCategory(tool: { kind?: string | null; title?: string | null; name?: string | null; fileChanges?: readonly unknown[] }): ToolCategory {
  const name = tool.name?.split("__").at(-1) ?? "";
  if (tool.fileChanges?.length || /^(?:edit|delete|move)$/iu.test(tool.kind ?? "") || editTool.test(name)) return "edit";
  if (tool.kind === "execute" || commandTool.test(name)) return "command";
  if (/^(?:read|search|fetch)$/iu.test(tool.kind ?? "") || readTool.test(name)) return "read";
  const title = tool.title?.trimStart() ?? "";
  const prefix = title.match(/^[a-z][a-z_-]*(?: (?:edits|patch|command|shell command)\b)?/iu)?.[0] ?? "";
  return editTool.test(prefix) ? "edit" : commandTool.test(prefix) ? "command" : readTool.test(prefix) ? "read" : "other";
}

export interface AgentToolActivity {
  id: string;
  title?: string;
  kind?: string;
  status?: "pending" | "in_progress" | "completed" | "failed";
  locations?: string[];
  updatedAt: number;
  category?: ToolCategory;
}

export interface TurnActivity {
  thought?: string;
  tool: string[];
  toolActivity?: AgentToolActivity[];
  toolCount?: number;
  toolCounts?: Record<ToolCategory, number>;
  blocks?: TurnBlock[];
}

/** Monotonic offsets in milliseconds from entering one role attempt, not from the whole task. */
export interface TurnTiming {
  acquiredMs: number;
  initializedMs: number;
  configuredMs: number;
  submittedMs: number;
  firstActivityMs?: number;
  firstTextMs?: number;
  firstToolMs?: number;
  queueMs?: number;
  hot: boolean;
  resumed: boolean;
}

export interface LiveTurn extends TurnActivity {
  handoff?: import("./task-memory.js").HandoffReceipt & { preparedEventId: number };
  roleId: string;
  profileVersion?: number;
  phase?: "connecting" | "opening" | "restoring" | "waiting";
  hostNotice?: string;
  queuePosition?: number;
  turnId: string;
  nodeId?: string;
  requestEventId?: number;
  startedAt: number;
  lastSeq: number;
  text: string;
  thought: string;
  configOptions: AcpConfigOptionView[];
}

export type TurnProgress = LiveTurn | { turnId: string; phase: "ended" };

export interface AgentChunk {
  roleId: string;
  profileVersion?: number;
  turnId: string;
  nodeId?: string;
  requestEventId?: number;
  channel: "text" | "thought" | "tool";
  delta: string;
  startedAt?: number;
  configOptions?: AcpConfigOptionView[];
  toolUpdate?: AgentToolActivity;
  previousToolCategory?: ToolCategory;
}

const toolHistoryLimit = 500;
const blockHistoryLimit = 1024;

export function appendTurnChunk(turn: LiveTurn, chunk: AgentChunk, seq: number): LiveTurn {
  if (turn.phase || turn.hostNotice || turn.queuePosition) {
    turn = { ...turn, phase: undefined, ...(chunk.channel!=="text" && {queuePosition:undefined,hostNotice:undefined}) };
  }
  const blocks = turn.blocks ?? [];
  if (chunk.channel === "tool") {
    const line = chunk.delta.trim().slice(0, 1000);
    const tool = line && line !== turn.tool.at(-1) ? [...turn.tool.slice(1 - toolHistoryLimit), line] : turn.tool;
    if (!chunk.toolUpdate) return { ...turn, tool, lastSeq: seq };
    const update = chunk.toolUpdate;
    const prior = turn.toolActivity ?? [];
    const index = prior.findIndex(({ id }) => id === update.id);
    const known = prior[index];
    const merged = { ...known, ...update };
    const category = update.category ?? toolCategory(merged);
    const previous = chunk.previousToolCategory ?? (known && (known.category ?? toolCategory(known)));
    const toolCounts = { ...(turn.toolCounts ?? { read: 0, edit: 0, command: 0, other: 0 }) };
    if (!turn.toolCounts) for (const entry of prior) toolCounts[entry.category ?? toolCategory(entry)]++;
    if (previous) toolCounts[previous]--;
    toolCounts[category]++;
    const toolCount = (turn.toolCount ?? prior.length) + (previous ? 0 : 1);
    if (previous && !known) return { ...turn, tool, toolCount, toolCounts, lastSeq: seq };
    const toolActivity = prior.slice();
    if (known) toolActivity[index] = { ...merged, category };
    else toolActivity.push({ ...merged, category });
    const removed = toolActivity.length > toolHistoryLimit ? toolActivity.shift() : undefined;
    const kept = removed ? blocks.filter((block) => block.type !== "tool" || block.toolId !== removed.id) : blocks;
    return { ...turn, tool, toolActivity, toolCount, toolCounts, lastSeq: seq,
      blocks: previous ? kept : [...kept.slice(1 - blockHistoryLimit), { type: "tool", toolId: update.id }] };
  }
  const channel = chunk.channel;
  if (!chunk.delta) return { ...turn, lastSeq: seq };
  const limit = channel === "text" ? 128_000 : 24_000;
  const last = blocks.at(-1);
  const continued = last?.type === channel;
  const delta = chunk.delta.slice(-limit);
  const prefix = channel === "text" && turn.text && !continued ? "\n\n" : "";
  const next = [...blocks.slice(continued ? 0 : 1 - blockHistoryLimit, continued ? -1 : undefined),
    { type: channel, text: ((continued ? last.text : "") + delta).slice(-limit) }];
  let remaining = limit;
  for (let i = next.length - 1; i >= 0; i--) {
    const block = next[i]!;
    if (block.type !== channel) continue;
    if (!remaining) next.splice(i, 1);
    else if (block.text.length > remaining) {
      next[i] = { type: channel, text: block.text.slice(-remaining) };
      remaining = 0;
    } else remaining -= block.text.length;
  }
  return { ...turn, [channel]: (turn[channel] + prefix + delta).slice(-limit), blocks: next, lastSeq: seq };
}

export interface WsEnvelope<T = unknown> {
  type:
    | "room.state_changed"
    | "room.queue_changed"
    | "memory.candidates"
    | "workspace.room_activity"
    | "workspace.removed"
    | "terminal.updated"
    | "event.appended"
    | "turn.progress"
    | "agent.chunk"
    | "diff.updated";
  roomId: string;
  seq: number;
  ts: number;
  payload: T;
}

export { findRoleMentions, maskRoleMentionCode, isRoleHandle, normalizeRoleHandle, roleHandlePattern, type RoleMention } from "./mentions.js";

export { hasExplicitRecipient, resolveMessageRoutePreview, type MessageRouteInput, type MessageRoutePreview, type RoomConversationRouting, type RoomResumeInput } from "./message-route.js";

export { parsePatch, type PatchFile, type PatchLine } from "./patch.js";
export * from "./diff-review.js";

export * from "./work-context.js";
export * from "./worker-evidence.js";
export * from "./memory-evidence.js";
export * from "./task-memory.js";

export const operatorInstructionsLimit = 8192;
export interface OperatorInstructions {
  text: string;
  scope: "all" | "leads";
  revision: number;
}
