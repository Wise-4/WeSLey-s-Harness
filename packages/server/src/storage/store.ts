import { DiffReviewStore } from "./diff-review-store.js";
import { ExternalSessionStore } from "./external-session-store.js";
import { MemoryStore } from "./memory-store.js";
import { OperatorStore } from "./operator-store.js";
import { QueueStore } from "./queue-store.js";
import { RoleStore } from "./role-store.js";
import { RoomEventStore } from "./room-event-store.js";
import { RoomSessionStore } from "./room-session-store.js";
import { RoomStore } from "./room-store.js";
import { StoreDatabase } from "./store-database.js";
import { migrateStore } from "./store-migrations.js";
import type { StoreHooks } from "./store-types.js";
import { TaskIndex } from "./task-index.js";
import { WorkerStore } from "./worker-store.js";
import { WorkspaceStore } from "./workspace-store.js";

export type { KnowledgeDocInput, KnowledgeDocSource } from "./knowledge.js";
export type { MemoryHit, MemoryItemInput, RoomEvent, RoomEventInput, RoomRecord, RoomRoleSessionRecord, WorkspaceRecord } from "./store-types.js";

export class Store {
  readonly tasks: TaskIndex;
  private readonly database: StoreDatabase;
  private readonly hooks: StoreHooks = {};
  readonly workspaces: WorkspaceStore;
  readonly roles: RoleStore;
  readonly workers: WorkerStore;
  readonly rooms: RoomStore;
  readonly diffReviews: DiffReviewStore;
  readonly externalSessions: ExternalSessionStore;
  readonly queue: QueueStore;
  readonly roomEvents: RoomEventStore;
  readonly sessions: RoomSessionStore;
  readonly memory: MemoryStore;
  readonly operatorState: OperatorStore;

  constructor(readonly dbPath: string) {
    this.database = new StoreDatabase(dbPath);
    this.tasks = new TaskIndex(sql => this.database.statement(sql));
    try {
      migrateStore(this.database);
    } catch (error) {
      this.database.close();
      throw error;
    }
    this.workspaces = new WorkspaceStore(this.database);
    this.roles = new RoleStore(this.database);
    this.workers = new WorkerStore(this.database);
    this.rooms = new RoomStore(this.database, this.workspaces);
    this.diffReviews = new DiffReviewStore(this.database);
    this.externalSessions = new ExternalSessionStore(this.database);
    this.queue = new QueueStore(this.database);
    this.roomEvents = new RoomEventStore(this.database, this.tasks, this.hooks);
    this.sessions = new RoomSessionStore(this.database);
    this.memory = new MemoryStore(this.database, this.hooks);
    this.operatorState = new OperatorStore(this.database);
  }

  get onKnowledgeChange(): StoreHooks["onKnowledgeChange"] {
    return this.hooks.onKnowledgeChange;
  }

  set onKnowledgeChange(handler: StoreHooks["onKnowledgeChange"]) {
    this.hooks.onKnowledgeChange = handler;
  }

  get onCandidatesChanged(): StoreHooks["onCandidatesChanged"] {
    return this.hooks.onCandidatesChanged;
  }

  set onCandidatesChanged(handler: StoreHooks["onCandidatesChanged"]) {
    this.hooks.onCandidatesChanged = handler;
  }

  close(): void {
    this.database.close();
  }

  transaction<T>(action: () => T): T {
    return this.database.transaction(action);
  }
}
