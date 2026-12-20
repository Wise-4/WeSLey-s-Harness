import { roomMilestoneLabels, type AgentHistoryDetail, type AgentHistoryEntry, type AgentHistoryPage, type AgentParticipant,
  type DecisionCard, type DecisionInput, type MessageImage, type RoomEvent, type RoomEventKind, type RoomHistoryContext, type RoomHistoryPage,
  type RoomMilestone, type TaskState, type TurnActivity, type WorkAttemptReceipt, type WorkMilestone, type WorkerTestEvidence } from "@myharness/shared";
import { buildSearchMatch } from "./memory-tokenizer.js";
import { unrecorded } from "./memory-safety.js";
import type { TaskIndex } from "./task-index.js";
import type { StoreDatabase } from "./store-database.js";
import type { RoomEventInput, RoomRecord, StoreHooks } from "./store-types.js";

const eventFields = `id, room_id AS roomId, workspace_id AS workspaceId, seq, kind, actor_type AS actorType,
  actor_id AS actorId, mandate_epoch AS mandateEpoch, content_text AS contentText, created_at AS createdAt`;
const eventColumns = `${eventFields}, payload_json AS payloadJson`;
const agentHistoryKinds = "'agent_message', 'agent_assigned', 'agent_artifact', 'tool_denied'";
const agentHistorySystemKinds = "'agent_silent', 'test_result'";
type EventRow = Omit<RoomEvent, "contentText" | "payload"> & { contentText: string | null; payloadJson: string | null };

function decodeEvent({ contentText, payloadJson, ...fields }: EventRow): RoomEvent {
  return {
    ...fields,
    ...(contentText !== null && { contentText }),
    ...(payloadJson !== null && { payload: JSON.parse(payloadJson) as unknown }),
  };
}

export class RoomEventStore {
  constructor(private readonly database: StoreDatabase, private readonly tasks: TaskIndex, private readonly hooks: StoreHooks) { }

  appendEvent(room: RoomRecord, event: RoomEventInput): RoomEvent {
    const row = this.database.statement(`INSERT INTO events (room_id, workspace_id, seq, kind, actor_type, actor_id, mandate_epoch,
      content_text, payload_json, created_at)
      VALUES (?, ?, COALESCE((SELECT MAX(seq) FROM events WHERE room_id = ?), 0) + 1, ?, ?, ?, ?, ?, ?, ?)
      RETURNING ${eventColumns}`).get(room.id, room.workspaceId, room.id, event.kind, event.actorType, event.actorId,
      event.mandateEpoch ?? room.taskState.mandateEpoch, event.contentText ?? null, JSON.stringify(event.payload) ?? null,
      Date.now()) as EventRow;
    if (event.kind === "human_message" || event.kind === "agent_message") this.hooks.onKnowledgeChange?.();
    if (event.kind !== "context_prepared" && event.kind !== "agent_silent") this.tasks.onPending?.();
    return decodeEvent(row);
  }

  listRoomEventsByKind(roomId: string, kind: RoomEventKind): RoomEvent[] {
    return this.database.all<EventRow>(`SELECT ${eventColumns} FROM events WHERE room_id = ? AND kind = ? ORDER BY id DESC`, roomId, kind)
      .map(decodeEvent);
  }

  reviewMaterialCandidates(roomId: string, afterId: number, proposalEventId?: number, taskSourceEventId?: number,
    beforeId = Number.MAX_SAFE_INTEGER, limit = 128): RoomEvent[] {
    const rows = this.database.statement(`SELECT ${eventColumns} FROM events
      WHERE room_id = $room AND id > $after AND id < $before
        AND COALESCE(json_extract(payload_json, '$.externalHistory'), 0) = 0
        AND (
          (kind = 'human_message'
            AND json_extract(payload_json, '$.reviewEventId') IS NULL
            AND (
              (json_type(payload_json, '$.attachments') = 'array' AND json_array_length(payload_json, '$.attachments') > 0) OR
              (json_type(payload_json, '$.fileReferences') = 'array' AND json_array_length(payload_json, '$.fileReferences') > 0) OR
              (json_type(payload_json, '$.sourceEventIds') = 'array' AND json_array_length(payload_json, '$.sourceEventIds') > 0)
            )
          )
          OR (kind IN ('test_result', 'commit_created', 'agent_artifact')
            AND (
              ($proposal IS NOT NULL AND json_extract(payload_json, '$.proposalEventId') = $proposal) OR
              ($task IS NOT NULL AND (json_extract(payload_json, '$.taskSourceEventId') = $task OR json_extract(payload_json, '$.requestEventId') = $task))
            )
          )
        )
      ORDER BY id DESC LIMIT $limit`)
      .all({ room: roomId, after: afterId, before: beforeId, proposal: proposalEventId ?? null,
        task: taskSourceEventId ?? null, limit }) as EventRow[];
    return rows.map(decodeEvent);
  }

  hasReviewStaleNotice(roomId: string, reviewEventId: number, requestEventId?: number): boolean {
    return this.database.get(`SELECT 1 FROM events WHERE room_id = ? AND kind = 'work_progress'
      AND json_extract(payload_json, '$.stage') = 'review_stale'
      AND json_extract(payload_json, '$.reviewEventId') = ?
      AND (? IS NULL OR json_extract(payload_json, '$.requestEventId') = ?) LIMIT 1`,
      roomId, reviewEventId, requestEventId ?? null, requestEventId ?? null) !== undefined;
  }

  roomEventPage(roomId: string, beforeId: number | undefined, limit: number): RoomHistoryPage {
    const rows = beforeId === undefined
      ? this.database.all<EventRow>(`SELECT ${eventColumns} FROM events WHERE room_id = ? ORDER BY id DESC LIMIT ?`, roomId, limit + 1)
      : this.database.all<EventRow>(`SELECT ${eventColumns} FROM events WHERE room_id = ? AND id < ? ORDER BY id DESC LIMIT ?`, roomId, beforeId, limit + 1);
    const events = rows.slice(0, limit).reverse().map(decodeEvent);
    return { events, hasMoreEvents: rows.length > limit,
      ...(beforeId !== undefined && { historyContext: this.historyContext(roomId, events) }) };
  }

  // 房间事件 ID 跨房间交错，用两次有界索引查找，不能用 ID 加减推断距离。
  roomEventWindow(roomId: string, id: number, limit: number, around: boolean): RoomHistoryPage | undefined {
    const earlier = around ? Math.floor(limit / 2) : 0;
    const before = around ? this.database.all<EventRow>(`SELECT ${eventColumns} FROM events
      WHERE room_id = ? AND id < ? ORDER BY id DESC LIMIT ?`, roomId, id, earlier + 1) : [];
    const later = limit - Math.min(earlier, before.length);
    const after = this.database.all<EventRow>(`SELECT ${eventColumns} FROM events
      WHERE room_id = ? AND id ${around ? ">=" : ">"} ? ORDER BY id LIMIT ?`, roomId, id, later + 1);
    if (around && after[0]?.id !== id) return;
    const events = [...before.slice(0, earlier).reverse(), ...after.slice(0, later)].map(decodeEvent);
    return { events, hasMoreEvents: !around || before.length > earlier, hasNewerEvents: after.length > later,
      historyContext: this.historyContext(roomId, events) };
  }

  // 补上窗口外的结果，避免旧拍板重新变成待选、已撤销的记忆重新显示为有效。
  private historyContext(roomId: string, events: RoomEvent[]): RoomHistoryContext | undefined {
    const cards: string[] = [], updates: number[] = [];
    for (const event of events) {
      if (event.kind === "decision_requested") cards.push((event.payload as DecisionCard).id);
      if (event.kind === "memory.updated") updates.push(event.id);
    }
    if (!cards.length && !updates.length) return;
    return this.historyOutcomes(roomId, events.at(-1)!.id, cards, updates);
  }

  // 断线补查只从原事件提取拍板卡 ID 或记忆更新 ID，不读取正文。
  roomHistoryContext(roomId: string, ids: number[]): RoomHistoryContext | undefined {
    const events = this.database.all<{ id: number; kind: string; cardId: string }>(`SELECT id, kind,
      json_extract(payload_json, '$.id') AS cardId FROM events WHERE room_id = ?
      AND id IN (SELECT value FROM json_each(?)) AND kind IN ('decision_requested', 'memory.updated')`, roomId, JSON.stringify(ids));
    if (events.length !== ids.length) return;
    const cards: string[] = [], updates: number[] = [];
    for (const event of events) {
      if (event.kind === "decision_requested") cards.push(event.cardId);
      else updates.push(event.id);
    }
    return this.historyOutcomes(roomId, Math.min(...ids), cards, updates);
  }

  private historyOutcomes(roomId: string, last: number, cards: string[], updates: number[]): RoomHistoryContext {
    const context: RoomHistoryContext = {};
    if (cards.length) context.answers = this.database.all<{ cardId: string; optionId: string | null; text: string | null }>(
      `SELECT json_extract(payload_json, '$.cardId') AS cardId,
        json_extract(payload_json, '$.optionId') AS optionId, json_extract(payload_json, '$.text') AS text
      FROM events WHERE room_id = ? AND id > ? AND kind = 'human_message'
        AND json_extract(payload_json, '$.cardId') IS NOT NULL
        AND json_extract(payload_json, '$.cardId') IN (SELECT value FROM json_each(?))`, roomId, last, JSON.stringify(cards))
      .map(({ cardId, optionId, text }): DecisionInput => optionId === null
        ? { cardId, text: text! } : { cardId, optionId, ...(text !== null && { text }) });
    if (updates.length) context.undone = this.database.all<{ id: number }>(`SELECT json_extract(payload_json, '$.eventId') AS id
      FROM events WHERE room_id = ? AND id > ? AND kind = 'memory.undone'
        AND json_extract(payload_json, '$.eventId') IN (SELECT value FROM json_each(?))`, roomId, last, JSON.stringify(updates))
      .map(row => row.id);
    return context;
  }

  agentParticipants(roomId: string): AgentParticipant[] {
    return this.database.all<AgentParticipant>(`SELECT actor_id AS roleId, SUM(kind = 'agent_message') AS turns, MAX(created_at) AS lastAt
      FROM events WHERE room_id = ? AND kind IN (${agentHistoryKinds}) GROUP BY actor_id
      ORDER BY lastAt DESC, roleId`, roomId);
  }

  agentHistory(roomId: string, roleId: string, scope: { nodeId?: string; taskId?: number; legacyAncestor?: boolean },
    beforeId = Number.MAX_SAFE_INTEGER, limit = 12): AgentHistoryPage {
    const rows = this.database.all<Omit<AgentHistoryEntry, "hasDiff"> & { hasDiff: number }>(`WITH history AS (
      SELECT e.*, COALESCE(json_extract(payload_json, '$.nodeId'), json_extract(payload_json, '$.instanceId')) AS nodeId
      FROM events AS e WHERE room_id = ? AND id < ? AND kind IN (${agentHistoryKinds}) AND actor_id = ?
      UNION ALL
      SELECT e.*, json_extract(payload_json, '$.nodeId') AS nodeId FROM events AS e
      WHERE room_id = ? AND id < ? AND kind IN (${agentHistorySystemKinds})
        AND kind = 'agent_silent' AND json_extract(payload_json, '$.roleId') = ?
      UNION ALL
      SELECT e.*, CASE WHEN COUNT(*) = 1 THEN json_extract(node.value, '$.id') END AS nodeId
      FROM events AS e, json_each(e.payload_json, '$.history.nodes') AS node
      WHERE e.room_id = ? AND e.id < ? AND e.kind IN (${agentHistorySystemKinds}) AND e.kind = 'test_result'
        AND json_extract(node.value, '$.roleId') = ? AND (? IS NULL OR json_extract(node.value, '$.id') = ?)
      GROUP BY e.id
    )
    SELECT id, kind, created_at AS createdAt, substr(content_text, 1, 180) AS preview, nodeId,
      json_extract(payload_json, '$.stopReason') AS stopReason,
      json_extract(payload_json, '$.commit') AS "commit",
      CASE WHEN kind = 'test_result' THEN json_extract(payload_json, '$.history.exitCode') END AS exitCode,
      (kind = 'agent_artifact' OR (kind = 'test_result' AND json_extract(payload_json, '$.history.refId') IS NOT NULL)) AS hasDiff
    FROM history WHERE nodeId = ? OR (
      (? IS NULL OR COALESCE(json_extract(payload_json, '$.taskSourceEventId'), json_extract(payload_json, '$.requestEventId')) = ?)
      AND (? IS NULL OR (? = 1 AND nodeId IS NULL AND kind = 'agent_message')))
    ORDER BY id DESC LIMIT ?`, roomId, beforeId, roleId, roomId, beforeId, roleId, roomId, beforeId, roleId, scope.nodeId ?? null, scope.nodeId ?? null,
    scope.nodeId ?? null, scope.taskId ?? null, scope.taskId ?? null, scope.nodeId ?? null, scope.legacyAncestor ? 1 : 0, limit + 1);
    const entries = rows.slice(0, limit).map(({ id, kind, createdAt, preview, nodeId, stopReason, commit, exitCode, hasDiff }) => ({
      id, kind, createdAt, hasDiff: !!hasDiff,
      ...(preview && { preview }), ...(nodeId && { nodeId }), ...(stopReason && { stopReason }), ...(commit && { commit }),
      ...(exitCode != null && { exitCode }),
    }));
    return { entries, ...(rows.length > limit && { beforeId: entries.at(-1)!.id }) };
  }

  agentHistoryDetail(roomId: string, id: number): AgentHistoryDetail | undefined {
    const row = this.database.get<{ text: string | null; activity: string | null }>(`SELECT content_text AS text,
      CASE WHEN kind = 'agent_message' THEN json_extract(payload_json, '$.activity') END AS activity
      FROM events WHERE room_id = ? AND id = ? AND kind IN (${agentHistoryKinds}, ${agentHistorySystemKinds})`, roomId, id);
    if (!row) return;
    const activity = row.activity ? JSON.parse(row.activity) as TurnActivity : undefined;
    const tools = activity?.toolActivity?.length
      ? activity.toolActivity.map(({ title, kind, status }) => ({ title, kind, status }))
      : activity?.tool.map((title) => ({ title }));
    return { ...(row.text !== null && { text: row.text }), ...(tools?.length && { tools, toolCount: activity?.toolCount ?? tools.length }) };
  }

  workMilestones(roomId: string, taskId: number, afterId: number): WorkMilestone[] {
    // 只投影和该次委托有关的元数据，避免将工具输出和完整 Diff 带到进展栏。
    const rows = this.database.statement(`WITH ids AS (
      SELECT id FROM events WHERE room_id = $room AND id > $after AND json_extract(payload_json,'$.taskSourceEventId') = $task
        AND kind IN ('human_message','decision_requested','work_proposed','agent_assigned','work_inputs_bound','work_progress',
          'agent_artifact','test_result','work_audit','technical_result','commit_created','briefing')
        AND (kind <> 'agent_assigned' OR json_extract(payload_json,'$.planItemKey') IS NOT NULL)
        AND (kind <> 'human_message' OR json_extract(payload_json,'$.mode') IN ('steer','supplement')
          OR json_extract(payload_json,'$.cardId') IS NOT NULL)
      UNION SELECT $task
      UNION SELECT json_extract(payload_json,'$.proposalEventId') FROM events WHERE room_id=$room AND id=$task
    )
    SELECT id,kind,created_at AS createdAt,$task AS taskSourceEventId,
      substr(trim(COALESCE(json_extract(payload_json,'$.question'),json_extract(payload_json,'$.summary'),content_text,
        json_extract(payload_json,'$.commit'),'')),1,160) AS summary,
      json_extract(payload_json,'$.nodeId') AS nodeId,
      json_extract(payload_json,'$.planItemKey') AS planItemKey,
      coalesce(json_extract(payload_json,'$.tree'),json_extract(payload_json,'$.snapshot.worktreeTree')) AS tree,
      CASE WHEN kind='test_result' THEN CASE WHEN json_extract(payload_json,'$.timedOut') THEN -1
        ELSE coalesce(json_extract(payload_json,'$.code'),-1) END END AS exitCode,
      json_extract(payload_json,'$.verdict') AS verdict,json_extract(payload_json,'$.stage') AS stage
    FROM events WHERE room_id=$room AND id IN (SELECT id FROM ids) AND id>$after ORDER BY id`)
      .all({ room: roomId, task: taskId, after: afterId }) as unknown as WorkMilestone[];
    for (const entry of rows) {
      for (const key of ["nodeId", "planItemKey", "tree", "verdict", "stage", "exitCode"] as const) {
        if (entry[key] == null) delete entry[key];
      }
    }
    return rows;
  }

  acceptedEventId(roomId: string, taskId: number, acceptedAt: number) {
    return this.database.get<{ id: number }>(`SELECT id FROM events WHERE room_id=? AND kind='technical_result'
      AND json_extract(payload_json,'$.taskSourceEventId')=? AND json_extract(payload_json,'$.acceptedAt')=?
      ORDER BY id DESC LIMIT 1`, roomId, taskId, acceptedAt)?.id;
  }

  roomMilestones(roomId: string, afterId: number): RoomMilestone[] {
    const kinds = Object.keys(roomMilestoneLabels);
    return this.database.all<RoomMilestone>(`SELECT id, kind, created_at AS createdAt, substr(trim(COALESCE(
        CASE kind WHEN 'decision_requested' THEN json_extract(payload_json, '$.question')
          WHEN 'briefing' THEN json_extract(payload_json, '$.summary') END, content_text, '')), 1, 160) AS summary
      FROM events WHERE room_id = ? AND id > ? AND kind IN (${kinds.map(() => "?").join(", ")})
        AND (kind <> 'human_message' OR json_extract(payload_json, '$.cardId') IS NULL)
        AND (kind <> 'test_result' OR json_extract(payload_json, '$.code') <> 0
          OR json_extract(payload_json, '$.timedOut') = 1 OR json_extract(payload_json, '$.signal') IS NOT NULL)
        AND (kind <> 'agent_message' OR json_extract(payload_json, '$.stopReason') <> 'end_turn'
          OR json_extract(payload_json, '$.emptyFailure') IS NOT NULL)
      ORDER BY id`, roomId, afterId, ...kinds).map((row) => ({
        ...row, summary: row.summary.trimStart().split(/\r?\n/, 1)[0]!.trim(),
      }));
  }

  roomEventCursor(roomId: string): number {
    return this.database.get<{ id: number }>("SELECT id FROM events WHERE room_id = ? ORDER BY id DESC LIMIT 1", roomId)?.id ?? 0;
  }

  /** Pre-focus V9 rooms: only an observed read-only direct ACP turn is proof of the addressee. */
  legacyConversation(room: RoomRecord): TaskState["conversation"] {
    // 去掉 h.id 的列亲和性，SQLite 才能按 direct_context_request 的 JSON 表达式等值查找。
    const rows = this.database.all<{ id: number; roleId: string | null }>(`SELECT h.id, CASE WHEN json_extract(h.payload_json,'$.mode')='work' THEN NULL ELSE (
      SELECT json_extract(p.payload_json,'$.roleId') FROM events p
      WHERE p.room_id=h.room_id AND p.kind='context_prepared' AND json_extract(p.payload_json,'$.requestEventId')=+h.id
        AND json_extract(p.payload_json,'$.tier')='direct' AND json_extract(p.payload_json,'$.access')='readonly'
      ORDER BY p.id DESC LIMIT 1) END AS roleId FROM events h
      WHERE h.room_id=? AND h.id>? AND h.kind='human_message' AND json_extract(h.payload_json,'$.cardId') IS NULL
      AND coalesce(json_extract(h.payload_json,'$.mode'),'') NOT IN ('steer','supplement')
      ORDER BY h.id DESC LIMIT 16`,
      room.id, room.taskState.taskSourceEventId ?? 0);
    const latest = rows[0];
    if (!latest?.roleId) return null;
    let anchorEventId = latest.id;
    for (const row of rows) {
      if (row.roleId !== latest.roleId) break;
      anchorEventId = row.id;
    }
    return { roleId: latest.roleId, requestEventId: latest.id, anchorEventId };
  }

  conversationStopReason(roomId: string, focus: NonNullable<TaskState["conversation"]>) {
    return this.database.get<{ stopReason: string }>(`SELECT json_extract(payload_json,'$.stopReason') AS stopReason FROM events
      WHERE room_id=? AND actor_id=? AND kind='agent_message' AND json_extract(payload_json,'$.sideDiscussion')=1
      AND json_extract(payload_json,'$.requestEventId')=? ORDER BY id DESC LIMIT 1`,
      roomId, focus.roleId, focus.requestEventId)?.stopReason;
  }

  /** A resume click is not permission to repeat an uncertain write. Keep even a previous unresolved attempt in scope. */
  directResumeAccess(room: RoomRecord, focus: NonNullable<TaskState["conversation"]>): "readonly" | "edit" | "reconcile" {
    const edit = this.database.get<{ uncertain: number }>(`SELECT max(NOT EXISTS (
      SELECT 1 FROM events r WHERE r.room_id=p.room_id AND r.actor_id=? AND r.kind='agent_message'
        AND json_extract(r.payload_json,'$.sideDiscussion')=1 AND json_extract(r.payload_json,'$.requestEventId')=?
        AND json_extract(r.payload_json,'$.turnId')=json_extract(p.payload_json,'$.turnId')
        AND json_extract(r.payload_json,'$.mayHaveWritten')=0
    )) AS uncertain FROM events p WHERE p.room_id=? AND p.kind='context_prepared'
        AND json_extract(p.payload_json,'$.tier')='direct' AND json_extract(p.payload_json,'$.roleId')=?
        AND json_extract(p.payload_json,'$.requestEventId')=? AND json_extract(p.payload_json,'$.access')='edit'
      GROUP BY p.room_id`, focus.roleId, focus.requestEventId, room.id, focus.roleId, focus.requestEventId);
    if (edit) return edit.uncertain ? "reconcile" : "edit";
    const original = this.database.get<{ access: string | null }>("SELECT json_extract(payload_json,'$.directAccess') AS access FROM events WHERE room_id=? AND id=? AND kind='human_message'", room.id, focus.requestEventId);
    // The daemon writes context_prepared before submitting an edit prompt. Older direct requests were read-only.
    return original?.access === "edit" ? "edit" : "readonly";
  }

  conversationReplies(roomId: string, focus: NonNullable<TaskState["conversation"]>) {
    return this.database.all<{ id: number; requestEventId: number; stopReason: string }>(`SELECT id,
      json_extract(payload_json,'$.requestEventId') AS requestEventId, json_extract(payload_json,'$.stopReason') AS stopReason
      FROM events WHERE room_id=? AND actor_id=? AND kind='agent_message'
        AND json_extract(payload_json,'$.sideDiscussion')=1
        AND json_extract(payload_json,'$.requestEventId') BETWEEN ? AND ? ORDER BY id DESC LIMIT 3`,
      roomId, focus.roleId, focus.anchorEventId, focus.requestEventId);
  }

  workAuditEvent(roomId: string, source: number, nodeId: string, revision: number) {
    return this.database.get<{ id: number }>("SELECT id FROM events WHERE room_id=? AND kind='work_audit' AND json_extract(payload_json,'$.taskSourceEventId')=? AND json_extract(payload_json,'$.nodeId')=? AND json_extract(payload_json,'$.acceptanceRevision')=? ORDER BY id DESC LIMIT 1", roomId, source, nodeId, revision);
  }

  unconfirmedWrites(roomId: string, source: number, afterId: number) {
    return this.database.all<{ id: number; nodeId: string | null }>(`SELECT p.id AS id,json_extract(p.payload_json,'$.nodeId') AS nodeId
      FROM events AS p WHERE p.room_id=? AND p.id>? AND p.kind='context_prepared'
      AND json_extract(p.payload_json,'$.taskSourceEventId')=? AND json_extract(p.payload_json,'$.access')='edit'
      AND json_extract(p.payload_json,'$.tier') IN ('subagent','astra') AND NOT EXISTS (
        SELECT 1 FROM events AS reply WHERE reply.room_id=p.room_id AND reply.id>p.id AND reply.kind='agent_message'
        AND json_extract(reply.payload_json,'$.turnId')=json_extract(p.payload_json,'$.turnId')
        AND json_extract(reply.payload_json,'$.stopReason') <> 'provider_error') ORDER BY p.id`, roomId, afterId, source);
  }

  workProposal(room: RoomRecord): RoomEvent | undefined {
    if (room.taskState.organization?.phase !== "done" || !room.taskState.taskSourceEventId) return;
    const row = this.database.get<EventRow>(`SELECT ${eventColumns} FROM events WHERE room_id = ? AND kind = 'work_proposed'
      AND json_extract(payload_json, '$.taskSourceEventId') = ? AND id > ? ORDER BY id DESC LIMIT 1`,
      room.id, room.taskState.taskSourceEventId, room.taskState.proposalsClearedThrough ?? 0);
    return row && decodeEvent(row);
  }

  dialogueProposal(room: RoomRecord, roleId: string): RoomEvent | undefined {
    const after = Math.max(room.taskState.taskSourceEventId ?? 0, room.taskState.organization?.conversationPlanEventId ?? 0,
      room.taskState.proposalsClearedThrough ?? 0);
    const row = this.database.get<EventRow>(`SELECT ${eventColumns} FROM events WHERE room_id=?
      AND (actor_id IN (?,?) OR json_extract(payload_json,'$.astraRoleId')=?) AND kind='work_proposed'
      AND json_extract(payload_json,'$.scope')='dialogue' AND id>?
      ORDER BY id DESC LIMIT 1`, room.id, roleId, room.taskState.team?.neonRoleId ?? null, roleId, after);
    if (row) return decodeEvent(row);
    // Before proposal actions were available, a successful answer to an explicit request for a plan was the only record.
    const replies = this.database.all<{ id: number; request: string }>(`SELECT r.id, h.content_text AS request
      FROM events r JOIN events h ON h.room_id=r.room_id AND h.id=json_extract(r.payload_json,'$.requestEventId')
      WHERE r.room_id=? AND r.actor_id=? AND r.kind='agent_message' AND h.kind='human_message'
      AND json_extract(r.payload_json,'$.sideDiscussion')=1 AND json_extract(r.payload_json,'$.stopReason')='end_turn'
      AND json_extract(r.payload_json,'$.requestEventId') IS NOT NULL
      AND json_extract(r.payload_json,'$.externalHistory') IS NULL
      AND r.id>? AND r.content_text<>'' ORDER BY r.id DESC LIMIT 16`,
      room.id, roleId, after);
    for (const { id, request } of replies) {
      if (/(?:后续.{0,12}(?:怎么做|如何推进)|(?:给|说|谈|讲|写|出|提供).{0,16}(?:方案|计划|思路)|怎么改|how (?:should|would) (?:we|you) proceed)/iu.test(request)) {
        return this.getEvent(room.workspaceId, id);
      }
    }
  }

  requestReceipt(roomId: string, id: string) {
    return this.database.get<{ digest: string; json: string }>("SELECT digest, response_json AS json FROM room_requests WHERE room_id = ? AND request_id = ?", roomId, id);
  }

  writeRequestReceipt(roomId: string, id: string, digest: string, result: unknown) {
    this.database.statement(`INSERT INTO room_requests VALUES (?,?,?,?) ON CONFLICT(room_id,request_id) DO UPDATE SET response_json = excluded.response_json
      WHERE digest = excluded.digest`).run(roomId, id, digest, JSON.stringify(result));
  }

  stoppedDialogueRequests(roomId: string, afterId: number, throughId: number) {
    return new Set(this.database.all<{ request: number }>(`SELECT json_extract(payload_json,'$.requestEventId') AS request
      FROM events WHERE room_id=? AND id>? AND id<=? AND kind='stopped' AND json_extract(payload_json,'$.beforePrompt')=1`,
      roomId, afterId, throughId).map(row => row.request));
  }

  /** Public context candidates. The event cutoff is applied before every bounded selection. */
  contextHistory(roomId: string, throughEventId: number, sourceEventIds: number[] = [], afterEventId = 0): RoomEvent[] {
    const rows = this.database.statement(`WITH messages AS (
      SELECT id FROM events WHERE room_id = $room AND id > $after AND id <= $through
        AND kind = 'human_message' AND content_text <> '' ORDER BY id DESC LIMIT 16
    ), updates AS (
      SELECT id FROM events WHERE room_id = $room AND id > $after AND id <= $through
        AND (kind IN ('decision_requested', 'briefing', 'test_result', 'commit_created', 'work_proposed', 'work_audit', 'technical_result') OR
          (kind = 'agent_message' AND actor_id IN (
            SELECT json_extract(task_state_json, '$.team.neonRoleId') FROM rooms WHERE id = $room
            UNION ALL SELECT json_extract(task_state_json, '$.team.astraRoleId') FROM rooms WHERE id = $room
          ))) ORDER BY id DESC LIMIT 12
    ), pinned AS (
      SELECT id FROM events WHERE room_id = $room AND id <= $through AND id IN (SELECT value FROM json_each($sources)) AND kind IN
        ('human_message', 'agent_message', 'briefing', 'decision_requested', 'test_result', 'commit_created', 'agent_assigned',
         'work_inputs_bound', 'work_proposed', 'work_audit', 'technical_result', 'agent_artifact')
    )
    SELECT ${eventFields}, CASE WHEN kind <> 'agent_message' OR $after > 0 THEN payload_json
      ELSE json_object('externalHistory',json_extract(payload_json,'$.externalHistory'),
        'historyIds',json_extract(payload_json,'$.historyIds'),
        'requestEventId',json_extract(payload_json,'$.requestEventId')) END AS payloadJson
    FROM events WHERE id IN (
      SELECT id FROM messages UNION ALL SELECT id FROM updates UNION ALL SELECT id FROM pinned
    ) ORDER BY id`).all({ $room: roomId, $after: afterEventId, $through: throughEventId,
      $sources: JSON.stringify(sourceEventIds) }) as EventRow[];
    return rows.map(decodeEvent);
  }

  workAssignments(roomId: string, throughEventId: number, sourceEventIds: number[]) {
    if (!sourceEventIds.length) return [];
    return this.database.all<EventRow>(`SELECT ${eventColumns} FROM events WHERE id IN (
      SELECT max(id) FROM events WHERE room_id=? AND id<=? AND kind IN ('agent_assigned','work_inputs_bound')
      AND json_extract(payload_json,'$.planItemKey') IS NOT NULL
      AND json_extract(payload_json,'$.taskSourceEventId') IN (SELECT value FROM json_each(?))
      GROUP BY json_extract(payload_json,'$.nodeId') ORDER BY max(id) DESC LIMIT 16
    ) ORDER BY id DESC`, roomId, throughEventId, JSON.stringify(sourceEventIds)).map(decodeEvent);
  }

  recallContext(roomId: string, throughEventId: number, query: string, limit = 8): RoomEvent[] {
    const terms = query.toLowerCase().match(/\p{Script=Han}+|[a-z][a-z0-9_$-]{2,}/gu) ?? [];
    const tokens = [...new Set(terms.flatMap(term => {
      const chars = [...term];
      return /\p{Script=Han}/u.test(term) ? chars.slice(1).map((_, index) => chars.slice(index, index + 2).join("")) : [term];
    }))].slice(0, 48);
    if (!tokens.length) return [];
    const match = tokens.map(token => buildSearchMatch(token)).filter(Boolean).join(" OR ");
    return this.database.all<EventRow>(`SELECT ${eventColumns.split(", ").map(column => "e." + column).join(", ")}
      FROM room_search_fts AS f
      JOIN room_search_entries AS entry ON entry.id = f.rowid
      JOIN events AS e ON e.id = entry.event_id AND e.room_id = entry.room_id
      WHERE room_search_fts MATCH ? AND e.room_id = ? AND e.id <= ? AND e.kind = 'human_message' AND ${unrecorded}
      ORDER BY bm25(room_search_fts), e.id DESC LIMIT ?`, match, roomId, throughEventId, limit)
      .map(decodeEvent);
  }

  workVerificationEvent(roomId: string, taskSourceEventId: number, tree: string, acceptanceRevision: number,
    command: WorkerTestEvidence["command"], throughEventId = Number.MAX_SAFE_INTEGER,
    head?: string, indexTree?: string): RoomEvent | undefined {
    const row = this.database.get<EventRow>(`SELECT ${eventColumns} FROM events WHERE room_id = ? AND id <= ?
      AND kind = 'test_result' AND json_extract(payload_json, '$.taskSourceEventId') = ?
      AND json_extract(payload_json, '$.tree') = ? AND json_extract(payload_json, '$.acceptanceRevision') = ?
      AND json_extract(payload_json, '$.command') = ?
      AND (? IS NULL OR json_extract(payload_json, '$.head') IS NULL OR json_extract(payload_json, '$.head') = ?)
      AND (? IS NULL OR json_extract(payload_json, '$.indexTree') IS NULL OR json_extract(payload_json, '$.indexTree') = ?)
      ORDER BY id DESC LIMIT 1`,
      roomId, throughEventId, taskSourceEventId, tree, acceptanceRevision, JSON.stringify(command),
      head ?? null, head ?? null, indexTree ?? null, indexTree ?? null);
    return row && decodeEvent(row);
  }

  /** Successful command records for earlier verified trees on the same room, task and acceptance revision. */
  acceptanceVerificationCandidates(roomId: string, taskSourceEventId: number, acceptanceRevision: number,
    beforeId: number, excludeTree: string, limit = 64): RoomEvent[] {
    return this.database.all<EventRow>(`SELECT ${eventColumns} FROM events WHERE room_id = ? AND id < ?
      AND kind = 'test_result'
      AND json_extract(payload_json, '$.taskSourceEventId') = ?
      AND json_extract(payload_json, '$.acceptanceRevision') = ?
      AND json_extract(payload_json, '$.tree') IS NOT NULL
      AND json_extract(payload_json, '$.tree') <> ?
      AND json_extract(payload_json, '$.command.command') IS NOT NULL
      AND json_extract(payload_json, '$.command.args') IS NOT NULL
      AND coalesce(json_extract(payload_json, '$.timedOut'), 0) = 0
      AND coalesce(json_extract(payload_json, '$.exitCode'), json_extract(payload_json, '$.code')) = 0
      ORDER BY id DESC LIMIT ?`, roomId, beforeId, taskSourceEventId, acceptanceRevision, excludeTree, limit).map(decodeEvent);
  }

  /** Receipt identity comes from the original reply; current node summaries never enrich history. */
  taskAttemptReceipts(roomId: string, taskSourceEventId: number, throughEventId: number, limit = 24): WorkAttemptReceipt[] {
    const replies = this.database.all<{
      id: number; roleId: string; turnId: string; nodeId: string | null; stopReason: string | null;
      summary: string | null; summaryTruncated: number; testJson: string | null;
    }>(`SELECT e.id, e.actor_id AS roleId, json_extract(e.payload_json, '$.turnId') AS turnId,
      COALESCE(json_extract(e.payload_json, '$.nodeId'), json_extract(e.payload_json, '$.instanceId')) AS nodeId,
      json_extract(e.payload_json, '$.stopReason') AS stopReason, substr(e.content_text, 1, 640) AS summary,
      length(e.content_text) > 640 AS summaryTruncated, a.test_json AS testJson
      FROM events AS e LEFT JOIN worker_attempts AS a
        ON a.turn_id = json_extract(e.payload_json, '$.turnId') AND a.room_id = e.room_id AND a.role_id = e.actor_id
      WHERE e.room_id = ? AND e.id <= ? AND e.kind = 'agent_message'
        AND json_extract(e.payload_json,'$.externalHistory') IS NULL
        AND json_extract(e.payload_json, '$.turnId') IS NOT NULL
        AND COALESCE(json_extract(e.payload_json, '$.taskSourceEventId'), json_extract(e.payload_json, '$.requestEventId')) = ?
      ORDER BY e.id DESC LIMIT ?`, roomId, throughEventId, taskSourceEventId, limit);
    return replies.reverse().map(row => {
      const receipt: WorkAttemptReceipt = {
        replyEventId: row.id, turnId: row.turnId, roleId: row.roleId, taskSourceEventId,
        ...(row.nodeId && { nodeId: row.nodeId }), stopReason: row.stopReason ?? "unknown",
        summary: row.summary ?? "", summaryTruncated: !!row.summaryTruncated,
        verification: { state: "unknown" },
      };
      if (row.stopReason !== "end_turn" || !row.nodeId) return receipt;
      const next = this.database.get<{ id: number | null }>(`SELECT MIN(id) AS id FROM events WHERE room_id = ? AND id > ?
        AND kind = 'agent_message'
        AND COALESCE(json_extract(payload_json, '$.nodeId'), json_extract(payload_json, '$.instanceId')) = ?
        AND json_extract(payload_json, '$.turnId') IS NOT NULL`, roomId, row.id, row.nodeId)?.id;
      const events = this.database.all<EventRow>(`SELECT ${eventColumns} FROM events WHERE room_id = ? AND id > ? AND id <= ?
        AND kind IN ('test_result', 'agent_artifact') AND json_extract(payload_json, '$.nodeId') = ?
        AND COALESCE(json_extract(payload_json, '$.taskSourceEventId'), json_extract(payload_json, '$.requestEventId')) = ?
        AND (json_extract(payload_json, '$.turnId') = ? OR
          (json_extract(payload_json, '$.turnId') IS NULL AND id < ?))
        ORDER BY id`, roomId, row.id, throughEventId, row.nodeId, taskSourceEventId, row.turnId,
        next ?? Number.MAX_SAFE_INTEGER).map(decodeEvent);
      const savedTest = row.testJson ? JSON.parse(row.testJson) as WorkerTestEvidence : undefined;
      const checks = events.filter(event => {
        if (event.kind !== "test_result") return false;
        const payload = event.payload as {
          turnId?: string; tree?: string; command?: WorkerTestEvidence["command"]; code?: number;
          exitCode?: number; timedOut?: boolean;
        };
        if (!payload.tree || !payload.command || (!payload.timedOut && payload.exitCode === undefined && payload.code === undefined)) return false;
        return payload.turnId === row.turnId || savedTest && payload.tree === savedTest.tree &&
          JSON.stringify(payload.command) === JSON.stringify(savedTest.command) &&
          (payload.exitCode ?? (payload.timedOut ? -1 : payload.code ?? -1)) === savedTest.exitCode;
      });
      if (checks.length === 1) {
        const check = checks[0]!;
        const payload = check.payload as {
          tree: string; command: WorkerTestEvidence["command"]; code?: number; exitCode?: number; timedOut?: boolean;
        };
        receipt.verification = { state: "recorded", eventId: check.id, command: payload.command,
          tree: payload.tree, exitCode: payload.exitCode ?? (payload.timedOut ? -1 : payload.code ?? -1),
          timedOut: !!payload.timedOut };
      }
      const artifacts = events.filter(event => event.kind === "agent_artifact");
      if (artifacts.length === 1) {
        const artifact = artifacts[0]!;
        const { commit } = artifact.payload as { commit: string };
        receipt.artifact = { eventId: artifact.id, commit };
      }
      return receipt;
    });
  }

  getEvent(workspaceId: string, eventId: number): RoomEvent | undefined {
    const row = this.database.get<EventRow>(`SELECT ${eventColumns} FROM events WHERE workspace_id = ? AND id = ?`, workspaceId, eventId);
    return row && decodeEvent(row);
  }

  eventsByIds(workspaceId: string, ids: number[]): Map<number, RoomEvent> {
    if (!ids.length) return new Map();
    const rows = this.database.all<EventRow>(`SELECT ${eventColumns} FROM events
      WHERE workspace_id = ? AND id IN (SELECT value FROM json_each(?))`, workspaceId, JSON.stringify(ids));
    return new Map(rows.map(row => {
      const event = decodeEvent(row);
      return [event.id, event];
    }));
  }

  // 直聊和工程共用回执。保留旧命中的身份用于核对，不把旧授权带到下一轮。
  historyReadAt(roomId: string, roleId: string, cursor: number): number[] {
    const row = this.database.get<{ ids: string }>(`SELECT json_extract(payload_json,'$.historyIds') AS ids FROM events
      WHERE room_id=? AND actor_id=? AND id>? AND kind='agent_message' AND json_extract(payload_json,'$.externalHistory')=1
        AND json_extract(payload_json,'$.contextDelivery.throughEventId')=? ORDER BY id DESC LIMIT 1`, roomId, roleId, cursor, cursor);
    return row?.ids ? JSON.parse(row.ids) : [];
  }

  getMessageImage(roomId: string, id: string): MessageImage | undefined {
    const row = this.database.get<{ value: string }>(`SELECT image.value FROM events, json_each(events.payload_json, '$.attachments') AS image
      WHERE events.room_id = ? AND events.kind = 'human_message' AND json_extract(image.value, '$.id') = ? LIMIT 1`, roomId, id);
    return row && JSON.parse(row.value) as MessageImage;
  }
}
