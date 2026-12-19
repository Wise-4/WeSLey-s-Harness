import { summarizeWorkerCombinations, workerFeedbackSampleSize, type AttributedWorkerFeedback, type RecordedWorkerAttempt,
  type RoomRecord, type WorkerAttempt, type WorkerExecutionSnapshot, type WorkerExperience, type WorkerFailure, type WorkerOutcome,
  type WorkerTestEvidence } from "@myharness/shared";
import type { StoreDatabase } from "./store-database.js";

export class WorkerStore {
  constructor(private readonly database: StoreDatabase) { }

  startWorkerAttempt(room: RoomRecord, roleId: string, attempt: Pick<WorkerAttempt, "nodeId" | "turnId" | "startedAt" | "reworkOf">,
    source = room.taskState.taskSourceEventId): void {
    this.database.statement(`INSERT INTO worker_attempts (workspace_id, room_id, role_id, node_id, turn_id, started_at, rework_of, task_source_event_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (turn_id) DO NOTHING`)
      .run(room.workspaceId, room.id, roleId, attempt.nodeId, attempt.turnId, attempt.startedAt, attempt.reworkOf ?? null,
        source ?? null);
  }

  recordWorkerExecution(turnId: string, execution: WorkerExecutionSnapshot): void {
    this.database.statement("UPDATE worker_attempts SET execution_json = ? WHERE turn_id = ? AND execution_json IS NULL AND outcome IS NULL")
      .run(JSON.stringify(execution), turnId);
  }

  finishWorkerAttempt(turnId: string, outcome: WorkerOutcome, durationMs: number, failure?: WorkerFailure): void {
    this.database.statement("UPDATE worker_attempts SET outcome = ?, duration_ms = ?, failure_kind = ? WHERE turn_id = ? AND outcome IS NULL")
      .run(outcome, durationMs, failure ?? null, turnId);
  }

  recordWorkerTest(turnId: string, test: WorkerTestEvidence): void {
    this.database.statement("UPDATE worker_attempts SET test_json = ? WHERE turn_id = ? AND outcome = 'completed' AND test_json IS NULL")
      .run(JSON.stringify(test), turnId);
  }

  recordWorkerConflict(roomId: string, nodeId: string): void {
    this.database.statement(`UPDATE worker_attempts SET merge_conflict = 1 WHERE turn_id = (
      SELECT turn_id FROM worker_attempts WHERE room_id = ? AND node_id = ? AND outcome = 'completed'
      ORDER BY started_at DESC, rowid DESC LIMIT 1
    )`).run(roomId, nodeId);
  }

  hasFinishedWorkerAttempt(roomId: string, nodeId: string): boolean {
    return !!this.database.get("SELECT 1 FROM worker_attempts WHERE room_id = ? AND node_id = ? AND outcome IS NOT NULL LIMIT 1", roomId, nodeId);
  }

  workerExperience(workspaceId: string, roleId: string): WorkerExperience {
    const row = this.database.get<{ note: string; revision: number; updatedAt: number; sourceJson: string | null }>(`
      SELECT note, revision, updated_at AS updatedAt, source_json AS sourceJson FROM worker_experience WHERE workspace_id = ? AND role_id = ?`,
      workspaceId, roleId);
    if (!row) return { note: "", revision: 0 };
    const { sourceJson, ...experience } = row;
    return sourceJson ? { ...experience, source: JSON.parse(sourceJson) as WorkerExperience["source"] } : experience;
  }

  saveWorkerExperience(workspaceId: string, roleId: string, note: string, expectedRevision: number, source?: WorkerExperience["source"]): WorkerExperience | undefined {
    return this.database.transaction(() => {
      const current = this.workerExperience(workspaceId, roleId);
      if (current.revision !== expectedRevision) return;
      if (note === current.note && JSON.stringify(source) === JSON.stringify(current.source)) return current;
      const revision = current.revision + 1;
      const updatedAt = Date.now();
      this.database.statement(`INSERT INTO worker_experience (workspace_id, role_id, note, revision, updated_at, source_json) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (workspace_id, role_id) DO UPDATE SET note = excluded.note, revision = excluded.revision,
          updated_at = excluded.updated_at, source_json = excluded.source_json`)
        .run(workspaceId, roleId, note, revision, updatedAt, JSON.stringify(source) ?? null);
      return { note, revision, updatedAt, source };
    });
  }

  workerFeedback(workspaceId: string, roleId: string): AttributedWorkerFeedback {
    type Row = Pick<WorkerAttempt, "roomId" | "nodeId" | "turnId" | "startedAt"> & {
      outcome: WorkerOutcome | null; durationMs: number | null; testJson: string | null; conflict: number; reworkOf: string | null;
      executionJson: string | null; taskSourceEventId: number | null; failure: WorkerFailure | null;
    };
    const attempts = this.database.all<Row>(`
      WITH recent AS (
        SELECT room_id, node_id FROM worker_attempts WHERE workspace_id = ? AND role_id = ? GROUP BY room_id, node_id
        ORDER BY MAX(started_at) DESC, room_id, node_id LIMIT ?
      )
      SELECT room_id AS roomId, node_id AS nodeId, turn_id AS turnId, started_at AS startedAt, outcome,
        duration_ms AS durationMs, test_json AS testJson, merge_conflict AS conflict, rework_of AS reworkOf,
        execution_json AS executionJson, task_source_event_id AS taskSourceEventId, failure_kind AS failure
      FROM worker_attempts WHERE workspace_id = ? AND role_id = ? AND (room_id, node_id) IN (SELECT room_id, node_id FROM recent)
      ORDER BY started_at DESC, rowid DESC`, workspaceId, roleId, workerFeedbackSampleSize, workspaceId, roleId);
    const recorded: RecordedWorkerAttempt[] = attempts.map(({ outcome, durationMs, testJson, conflict, reworkOf, executionJson, taskSourceEventId, failure, ...attempt }) => ({
      ...attempt, ...(outcome !== null && { outcome }), ...(durationMs !== null && { durationMs }),
      ...(failure && { failure }),
      ...(testJson !== null && { test: JSON.parse(testJson) as WorkerTestEvidence }),
      conflict: !!conflict, ...(reworkOf !== null && { reworkOf }),
      ...(executionJson !== null && { execution: JSON.parse(executionJson) as WorkerExecutionSnapshot }),
      ...(taskSourceEventId !== null && { taskSourceEventId }),
    }));
    return { experience: this.workerExperience(workspaceId, roleId), attempts: recorded,
      ...(recorded.length && { combinations: summarizeWorkerCombinations(recorded) }) };
  }
}
