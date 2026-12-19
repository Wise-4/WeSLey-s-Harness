import type { OverrideInput, SpeedTier, WorkerAttempt, WorkerFailure, WorkerExperience } from "./roles.js";

export const speedTierValues: Record<SpeedTier, readonly (boolean | string)[]> = {
  fast: [true, "fast", "on"], standard: [false, "standard", "normal", "default", "off"],
};

export interface WorkerExecutionSnapshot {
  executable: string;
  host: "codex" | "claude-code" | "antigravity" | "custom";
  adapter: string | null;
  adapterVersion: string | null;
  model: string | null;
  effort: string | null;
  speed: string | boolean | null;
  profileVersion: number;
  sessionMode: "new" | "load";
  taskKind: "implementation" | "review" | "investigation" | "unknown";
}

export interface RecordedWorkerAttempt extends WorkerAttempt {
  taskSourceEventId?: number;
  execution?: WorkerExecutionSnapshot;
}

export interface WorkerCombinationSummary {
  execution: Omit<WorkerExecutionSnapshot, "sessionMode"> | null;
  nodes: number;
  turns: number;
  completedTurns: number;
  timeoutTurns: number;
  failedTurns: number;
  failureCauses?: Partial<Record<WorkerFailure, number>>;
  emptyReplyTurns: number;
  cancelledTurns: number;
  timedTurns: number;
  totalDurationMs: number;
  failedTestTurns: number;
  testTimeouts: number;
  reworks: number;
  tests: { passed: number; failed: number; unknown: number };
  conflicts: number;
  sessions: { new: number; load: number; unknown: number };
}

export interface WorkerFeedback {
  combinations?: WorkerCombinationSummary[];
  experience: WorkerExperience;
  attempts: WorkerAttempt[];
}

// 只用已独立验过的同配置实现节点。没有回执、宿主不可用和审查次数都不能代表代码质量。
export function implementationAdvice({tests,conflicts}: Pick<WorkerCombinationSummary,"tests"|"conflicts">) {
  const tested = tests.passed + tests.failed;
  if (tested < 3) return;
  const reason = "同配置实现的独立测试通过 " + tests.passed + "/" + tested + "，冲突 " + conflicts + " 次";
  return tests.failed || conflicts ? reason + "。缩小写入范围，分步验证。" : reason + "。技能匹配时优先考虑。";
}

export interface AttributedWorkerFeedback extends WorkerFeedback {
  attempts: RecordedWorkerAttempt[];
  combinations?: WorkerCombinationSummary[];
}

export function summarizeWorkerCombinations(attempts: readonly RecordedWorkerAttempt[]): WorkerCombinationSummary[] {
  const groups = new Map<string, { summary: WorkerCombinationSummary; latest: Map<string, RecordedWorkerAttempt>; conflicts: Set<string> }>();
  for (const attempt of attempts) {
    let execution: WorkerCombinationSummary["execution"] = null;
    if (attempt.execution) {
      const { sessionMode: _sessionMode, ...identity } = attempt.execution;
      execution = identity;
    }
    const key = JSON.stringify(execution && [execution.executable, execution.host, execution.adapter,
      execution.adapterVersion, execution.model, execution.effort, execution.speed, execution.profileVersion, execution.taskKind]);
    let group = groups.get(key);
    if (!group) {
      group = {
        summary: { execution, nodes: 0, turns: 0, completedTurns: 0, timeoutTurns: 0, failedTurns: 0, emptyReplyTurns: 0,
          cancelledTurns: 0, timedTurns: 0, totalDurationMs: 0, failedTestTurns: 0, testTimeouts: 0, reworks: 0,
          tests: { passed: 0, failed: 0, unknown: 0 }, conflicts: 0, sessions: { new: 0, load: 0, unknown: 0 } },
        latest: new Map(),
        conflicts: new Set(),
      };
      groups.set(key, group);
    }
    const identity = attempt.roomId + ":" + attempt.nodeId;
    const previous = group.latest.get(identity);
    if (!previous || previous.startedAt < attempt.startedAt) {
      group.latest.set(identity, attempt);
    }
    if (attempt.conflict) group.conflicts.add(identity);
    const { summary } = group;
    summary.turns++;
    if (attempt.outcome === "completed") summary.completedTurns++;
    if (attempt.outcome === "timeout") summary.timeoutTurns++;
    if (attempt.outcome === "cancelled") summary.cancelledTurns++;
    if (attempt.outcome === "empty_reply") summary.emptyReplyTurns++;
    if (attempt.outcome === "failed" || attempt.outcome === "empty_reply") summary.failedTurns++;
    if (attempt.failure) {
      const causes = summary.failureCauses ??= {};
      causes[attempt.failure] = (causes[attempt.failure] ?? 0) + 1;
    }
    if (attempt.durationMs !== undefined) {
      summary.timedTurns++;
      summary.totalDurationMs += attempt.durationMs;
    }
    if (attempt.test?.timedOut) summary.testTimeouts++;
    if (attempt.test && (attempt.test.timedOut || attempt.test.exitCode !== 0)) summary.failedTestTurns++;
    summary.sessions[attempt.execution?.sessionMode ?? "unknown"]++;
  }
  return [...groups.values()].map(({ summary, latest, conflicts }) => {
    summary.nodes = latest.size;
    summary.conflicts = conflicts.size;
    for (const attempt of latest.values()) {
      if (attempt.reworkOf) summary.reworks++;
      if (!attempt.test) summary.tests.unknown++;
      else if (!attempt.test.timedOut && attempt.test.exitCode === 0) summary.tests.passed++;
      else summary.tests.failed++;
    }
    return summary;
  });
}

export type WorkerHost = Pick<WorkerExecutionSnapshot, "executable" | "host" | "adapter" | "adapterVersion" | "profileVersion">;

/** Compare observed executions with this room's effective request. Unknown defaults are not a match. */
export function matchingWorkerCombinations(current: WorkerHost, { model, effort, speedTier }: OverrideInput,
  groups: readonly WorkerCombinationSummary[]) {
  const speeds = speedTier ? speedTierValues[speedTier] : [null];
  return groups.flatMap(({ execution, sessions, failedTurns, ...summary }) => {
    if (!execution || !model || !effort || execution.taskKind === "unknown" ||
        execution.host !== current.host || execution.executable !== current.executable ||
        execution.adapter !== current.adapter || execution.adapterVersion !== current.adapterVersion ||
        execution.profileVersion !== current.profileVersion || execution.model !== model || execution.effort !== effort ||
        !speeds.some(value => execution.speed === value)) return [];
    return [{ kind: execution.taskKind, speed: execution.speed, ...summary,
      errorTurns: failedTurns - summary.emptyReplyTurns, testedNodes: summary.tests.passed + summary.tests.failed }];
  });
}
