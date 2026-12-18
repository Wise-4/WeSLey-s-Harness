import type { CommandSpec } from "./workspace.js";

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

export const operatorInstructionsLimit = 8192;
export interface OperatorInstructions {
  text: string;
  scope: "all" | "leads";
  revision: number;
}
