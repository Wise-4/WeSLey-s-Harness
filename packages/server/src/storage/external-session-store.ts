import type { ExternalSessionExcerpt, ExternalSessionReference, ExternalSessionSource } from "@myharness/shared";
import type { StoreDatabase } from "./store-database.js";

export interface ExternalSessionSnapshot {
  active: boolean;
  source?: ExternalSessionSource;
  sessionId?: string;
  reference?: string;
  publicCount: number;
  digest: string;
  lastSuccessAt?: number;
  lastAttemptAt?: number;
  lastError?: string;
  lastIncrement: number;
  historyChanged: boolean;
  partial: boolean;
  partialReason?: string;
  nextExcerptId: number;
  excerpts: ExternalSessionExcerpt[];
}

export interface ExternalSessionRecord extends ExternalSessionSnapshot {
  generation: number;
}

type SessionRow = { generation: number; snapshotJson: string };

function inactiveSnapshot(): ExternalSessionSnapshot {
  return {
    active: false, publicCount: 0, digest: "", lastIncrement: 0, historyChanged: false,
    partial: false, nextExcerptId: 0, excerpts: [],
  };
}

export class ExternalSessionStore {
  constructor(private readonly database: StoreDatabase) {}

  get(roomId: string): ExternalSessionRecord | undefined {
    const row = this.database.get<SessionRow>("SELECT generation, snapshot_json AS snapshotJson FROM room_external_sessions WHERE room_id = ?", roomId);
    if (!row) return undefined;
    return { ...(JSON.parse(row.snapshotJson) as ExternalSessionSnapshot), generation: row.generation };
  }

  bind(roomId: string, reference: ExternalSessionReference): ExternalSessionRecord | undefined {
    return this.database.transaction(() => {
      const previous = this.get(roomId);
      if (previous?.active && previous.source === reference.source && previous.sessionId === reference.sessionId) return previous;
      const generation = (previous?.generation ?? 0) + 1;
      const snapshot: ExternalSessionSnapshot = {
        ...inactiveSnapshot(), active: true, source: reference.source, sessionId: reference.sessionId, reference: reference.reference,
      };
      if (!previous) {
        this.database.statement("INSERT INTO room_external_sessions (room_id, generation, snapshot_json) VALUES (?, ?, ?)")
          .run(roomId, generation, JSON.stringify(snapshot));
      } else {
        const changed = this.database.statement(`UPDATE room_external_sessions SET generation = ?, snapshot_json = ?
          WHERE room_id = ? AND generation = ?`).run(generation, JSON.stringify(snapshot), roomId, previous.generation).changes === 1;
        if (!changed) return undefined;
      }
      return this.get(roomId);
    });
  }

  unbind(roomId: string): boolean {
    return this.database.transaction(() => {
      const previous = this.get(roomId);
      if (!previous?.active) return false;
      return this.database.statement(`UPDATE room_external_sessions SET generation = generation + 1, snapshot_json = ?
        WHERE room_id = ? AND generation = ?`).run(JSON.stringify(inactiveSnapshot()), roomId, previous.generation).changes === 1;
    });
  }

  commit(roomId: string, expectedGeneration: number, next: ExternalSessionSnapshot): boolean {
    return this.database.transaction(() => {
      const current = this.get(roomId);
      if (!current?.active || current.generation !== expectedGeneration) return false;
      return this.database.statement("UPDATE room_external_sessions SET generation = generation + 1, snapshot_json = ? WHERE room_id = ? AND generation = ?")
        .run(JSON.stringify(next), roomId, expectedGeneration).changes === 1;
    });
  }
}
