import type { RoomQueueItem } from "@myharness/shared";
import type { StoreDatabase } from "./store-database.js";

export class QueueStore {
  constructor(private readonly database: StoreDatabase) { }

  queuedRoomIds(): string[] {
    return this.database.all<{ roomId: string }>("SELECT DISTINCT room_id AS roomId FROM room_message_queue").map(({ roomId }) => roomId);
  }

  queueItems(roomId: string): RoomQueueItem[] {
    return this.database.all<Omit<RoomQueueItem, "roleIds"> & { roleIdsJson: string }>(
      `SELECT id, text, role_ids_json AS roleIdsJson, created_at AS createdAt
       FROM room_message_queue WHERE room_id = ? ORDER BY position`, roomId)
      .map(({ roleIdsJson, ...item }) => ({ ...item, roleIds: JSON.parse(roleIdsJson) as string[] }));
  }

  queueHead(roomId: string): { id: string; input: string } | undefined {
    return this.database.get("SELECT id, input_json AS input FROM room_message_queue WHERE room_id = ? ORDER BY position LIMIT 1", roomId);
  }

  hasQueuedReview(roomId: string, reviewEventId: number): boolean {
    return this.database.get("SELECT 1 FROM room_message_queue WHERE room_id = ? AND json_extract(input_json, '$.reviewEventId') = ? LIMIT 1",
      roomId, reviewEventId) !== undefined;
  }

  queuedReviewEventIds(roomId: string): number[] {
    return this.database.all<{ reviewEventId: number }>(`SELECT DISTINCT json_extract(input_json, '$.reviewEventId') AS reviewEventId
      FROM room_message_queue WHERE room_id = ? AND json_extract(input_json, '$.reviewEventId') IS NOT NULL`, roomId)
      .map(row => row.reviewEventId);
  }

  hasQueuedMessage(roomId: string, id?: string): boolean {
    return (id === undefined
      ? this.database.get("SELECT 1 FROM room_message_queue WHERE room_id = ? LIMIT 1", roomId)
      : this.database.get("SELECT 1 FROM room_message_queue WHERE room_id = ? AND id = ?", roomId, id)) !== undefined;
  }

  queueUsage(roomId: string): { size: number; imageBytes: number } {
    return this.database.get("SELECT COUNT(*) AS size, COALESCE(SUM(image_bytes), 0) AS imageBytes FROM room_message_queue WHERE room_id = ?", roomId)!;
  }

  enqueueMessage(roomId: string, item: RoomQueueItem, inputJson: string, imageBytes: number): void {
    this.database.statement(`INSERT INTO room_message_queue (room_id, id, text, role_ids_json, created_at, input_json, image_bytes)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(roomId, item.id, item.text, JSON.stringify(item.roleIds), item.createdAt, inputJson, imageBytes);
  }

  deleteQueuedMessages(roomId: string, id?: string): boolean {
    const result = id === undefined
      ? this.database.statement("DELETE FROM room_message_queue WHERE room_id = ?").run(roomId)
      : this.database.statement("DELETE FROM room_message_queue WHERE room_id = ? AND id = ?").run(roomId, id);
    return Number(result.changes) > 0;
  }
}
