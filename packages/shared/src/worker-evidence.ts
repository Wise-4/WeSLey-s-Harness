import type { WorkerAttempt, WorkerFeedback } from "./index.js";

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
  tests: { passed: number; failed: number; unknown: number };
  conflicts: number;
  sessions: { new: number; load: number; unknown: number };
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
        summary: { execution, nodes: 0, turns: 0, completedTurns: 0, timeoutTurns: 0, failedTurns: 0,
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
    group.summary.turns++;
    if (attempt.outcome === "completed") group.summary.completedTurns++;
    if (attempt.outcome === "timeout") group.summary.timeoutTurns++;
    if (["failed", "empty_reply"].includes(attempt.outcome ?? "")) group.summary.failedTurns++;
    group.summary.sessions[attempt.execution?.sessionMode ?? "unknown"]++;
  }
  return [...groups.values()].map(({ summary, latest, conflicts }) => {
    summary.nodes = latest.size;
    summary.conflicts = conflicts.size;
    for (const attempt of latest.values()) {
      if (!attempt.test) summary.tests.unknown++;
      else if (attempt.test.exitCode === 0) summary.tests.passed++;
      else summary.tests.failed++;
    }
    return summary;
  });
}
