import type { DiffReviewNote } from "@myharness/shared";
import type { StoreDatabase } from "./store-database.js";

const diffReviewColumns = `id, version, head, task_branch AS taskBranch, anchor_json AS anchorJson, body, revision,
  dispatch_event_id AS dispatchEventId, remediation_head AS remediationHead, unchanged, resolved_head AS resolvedHead`;
type DiffReviewRow = Pick<DiffReviewNote, "id" | "version" | "head" | "taskBranch" | "body" | "revision"> & {
  anchorJson: string; dispatchEventId: number | null; remediationHead: string | null; unchanged: number; resolvedHead: string | null;
};

const decodeDiffReviewNote = ({ anchorJson, dispatchEventId, remediationHead, unchanged, resolvedHead, ...note }: DiffReviewRow): DiffReviewNote =>
  ({ ...note, anchor: JSON.parse(anchorJson) as DiffReviewNote["anchor"], dispatchEventId: dispatchEventId ?? undefined,
    remediationHead: remediationHead ?? undefined, unchanged: unchanged ? true : undefined, resolvedHead: resolvedHead ?? undefined });

export class DiffReviewStore {
  constructor(private readonly database: StoreDatabase) { }

  listDiffReviewNotes(roomId: string): DiffReviewNote[] {
    return this.database.all<DiffReviewRow>(`SELECT ${diffReviewColumns} FROM diff_review_notes WHERE room_id = ? ORDER BY rowid`, roomId)
      .map(decodeDiffReviewNote);
  }

  getDiffReviewNote(roomId: string, id: string): DiffReviewNote | undefined {
    const row = this.database.get<DiffReviewRow>(`SELECT ${diffReviewColumns} FROM diff_review_notes WHERE room_id = ? AND id = ?`, roomId, id);
    return row && decodeDiffReviewNote(row);
  }

  addDiffReviewNote(roomId: string, note: DiffReviewNote, tree: string): boolean {
    return this.database.statement(`INSERT INTO diff_review_notes (room_id, id, version, head, tree, task_branch, anchor_json, body)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (room_id, version, anchor_json) DO NOTHING`)
      .run(roomId, note.id, note.version, note.head, tree, note.taskBranch, JSON.stringify(note.anchor), note.body).changes === 1;
  }

  updateDiffReviewNote(roomId: string, id: string, revision: number, body: string): boolean {
    return this.database.statement(`UPDATE diff_review_notes SET body = ?, revision = revision + 1
      WHERE room_id = ? AND id = ? AND revision = ? AND dispatch_event_id IS NULL`).run(body, roomId, id, revision).changes === 1;
  }

  deleteDiffReviewNote(roomId: string, id: string, revision: number): boolean {
    return this.database.statement(`DELETE FROM diff_review_notes WHERE room_id = ? AND id = ? AND revision = ? AND dispatch_event_id IS NULL`)
      .run(roomId, id, revision).changes === 1;
  }

  dispatchDiffReviewNote(roomId: string, id: string, revision: number, eventId: number): boolean {
    return this.database.statement(`UPDATE diff_review_notes SET dispatch_event_id = ?, revision = revision + 1
      WHERE room_id = ? AND id = ? AND revision = ? AND dispatch_event_id IS NULL`).run(eventId, roomId, id, revision).changes === 1;
  }

  diffReviewBaseHead(roomId: string, eventId: number): string | undefined {
    return this.database.get<{ head: string }>("SELECT head FROM diff_review_notes WHERE room_id = ? AND dispatch_event_id = ? LIMIT 1", roomId, eventId)?.head;
  }

  recordDiffRemediation(roomId: string, eventId: number, tree: string, commit: string): void {
    this.database.statement(`UPDATE diff_review_notes SET remediation_head = CASE WHEN tree <> ? THEN ? END,
      unchanged = tree = ?, revision = revision + 1
      WHERE room_id = ? AND dispatch_event_id = ? AND remediation_head IS NULL AND unchanged = 0`)
      .run(tree, commit, tree, roomId, eventId);
  }

  resolveDiffReviewNote(roomId: string, id: string, revision: number, head: string): boolean {
    return this.database.statement(`UPDATE diff_review_notes SET resolved_head = ?, revision = revision + 1 WHERE room_id = ?
      AND id = ? AND revision = ? AND remediation_head IS NOT NULL AND resolved_head IS NULL`)
      .run(head, roomId, id, revision).changes === 1;
  }
}
