import { statSync, watch, type FSWatcher } from "node:fs";
import type { WsEnvelope } from "@myharness/shared";
import type { RawData, WebSocket } from "ws";
import type { RoomRuntime } from "../runtime/room-runtime.js";
import { sendFrame } from "./ws-send.js";

const coalesceMs = 200;

export interface DiffInvalidatedPayload {
  mandateEpoch: number;
  unavailable?: true;
}

interface RoomWatch {
  clients: Set<WebSocket>;
  watcher?: FSWatcher;
  path?: string;
  epoch?: number;
  failedSignature?: string;
  timer?: NodeJS.Timeout;
}

function isGitMetadata(filename: string): boolean {
  return filename.split(/[\\/]+/u).some((segment) => segment.toLowerCase() === ".git");
}

function signature(path: string, epoch: number): string {
  return `${path}\0${epoch}`;
}

function directoryAvailable(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export class DiffWatchHub {
  private readonly rooms = new Map<string, RoomWatch>();
  private closed = false;

  constructor(private readonly runtime: Pick<RoomRuntime, "getRoom">) {}

  listen(roomId: string, client: WebSocket): () => void {
    const onMessage = (data: RawData, isBinary: boolean) => {
      if (isBinary) return;
      const text = Array.isArray(data) ? Buffer.concat(data).toString("utf8")
        : data instanceof ArrayBuffer ? Buffer.from(data).toString("utf8") : data.toString("utf8");
      let message: unknown;
      try { message = JSON.parse(text); } catch { return; }
      if (!message || typeof message !== "object" || Array.isArray(message)) return;
      const input = message as { type?: unknown; enabled?: unknown };
      if (input.type !== "diff.watch" || typeof input.enabled !== "boolean") return;
      if (input.enabled) this.subscribe(roomId, client);
      else this.unsubscribe(roomId, client);
    };
    client.on("message", onMessage);
    return () => {
      client.off("message", onMessage);
      this.unsubscribe(roomId, client);
    };
  }

  subscribe(roomId: string, client: WebSocket): void {
    if (this.closed) return;
    let state = this.rooms.get(roomId);
    if (!state) {
      state = { clients: new Set() };
      this.rooms.set(roomId, state);
    }
    if (state.clients.has(client)) return;
    state.clients.add(client);
    this.sync(roomId, state, { retryUnavailable: true, refreshClient: client });
  }

  unsubscribe(roomId: string, client: WebSocket): void {
    const state = this.rooms.get(roomId);
    if (!state || !state.clients.delete(client) || state.clients.size) return;
    this.clearWatcher(state);
    this.rooms.delete(roomId);
  }

  reconcile(roomId: string): void {
    const state = this.rooms.get(roomId);
    if (state && state.clients.size) this.sync(roomId, state);
  }

  dropRoom(roomId: string): void {
    const state = this.rooms.get(roomId);
    if (!state) return;
    this.clearWatcher(state);
    state.clients.clear();
    this.rooms.delete(roomId);
  }

  close(): void {
    this.closed = true;
    for (const state of this.rooms.values()) {
      this.clearWatcher(state);
      state.clients.clear();
    }
    this.rooms.clear();
  }

  private sync(roomId: string, state: RoomWatch, options: { retryUnavailable?: boolean; refreshClient?: WebSocket } = {}): void {
    const target = this.target(roomId);
    if (!target) {
      this.clearWatcher(state);
      state.failedSignature = undefined;
      return;
    }
    if (state.watcher && state.path === target.path) {
      if (state.epoch !== target.epoch) {
        state.epoch = target.epoch;
        this.clearTimer(state);
        this.send(roomId, state, target.epoch);
      } else if (options.refreshClient) {
        this.sendTo(roomId, options.refreshClient, target.epoch);
      }
      return;
    }
    if (state.watcher) this.clearWatcher(state);
    const next = signature(target.path, target.epoch);
    if (!options.retryUnavailable && state.failedSignature === next) {
      if (options.refreshClient) this.sendTo(roomId, options.refreshClient, target.epoch, true);
      return;
    }
    this.start(roomId, state, target.path, target.epoch);
  }

  private start(roomId: string, state: RoomWatch, path: string, epoch: number): void {
    let watcher: FSWatcher;
    try {
      watcher = watch(path, { recursive: true }, (_event, filename) => {
        this.onEvent(roomId, state, watcher, filename);
      });
    } catch {
      state.failedSignature = signature(path, epoch);
      this.send(roomId, state, epoch, true);
      return;
    }
    state.watcher = watcher;
    state.path = path;
    state.epoch = epoch;
    state.failedSignature = undefined;
    watcher.on("error", () => this.fail(roomId, state, watcher));
    this.send(roomId, state, epoch);
  }

  private onEvent(roomId: string, state: RoomWatch, watcher: FSWatcher,
    filename: string | Buffer | null): void {
    if (state.watcher !== watcher) return;
    const name = filename === null ? null : Buffer.isBuffer(filename) ? filename.toString("utf8") : filename;
    if (name !== null && isGitMetadata(name)) return;
    if (state.timer) return;
    state.timer = setTimeout(() => {
      state.timer = undefined;
      if (state.watcher !== watcher || !state.clients.size) return;
      const target = this.target(roomId);
      if (!target) {
        this.clearWatcher(state);
        state.failedSignature = undefined;
        return;
      }
      if (target.path !== state.path) {
        this.sync(roomId, state);
        return;
      }
      // 合并后再检查目录，避免逐事件同步 I/O；filename 非空时根目录也可能已经丢失。
      if (!directoryAvailable(target.path)) {
        this.fail(roomId, state, watcher);
        return;
      }
      state.epoch = target.epoch;
      this.send(roomId, state, target.epoch);
    }, coalesceMs);
    state.timer.unref();
  }

  private fail(roomId: string, state: RoomWatch, watcher: FSWatcher): void {
    if (state.watcher !== watcher) return;
    const target = this.target(roomId);
    this.clearWatcher(state);
    if (!target) return;
    state.failedSignature = signature(target.path, target.epoch);
    this.send(roomId, state, target.epoch, true);
  }

  private target(roomId: string): { path: string; epoch: number } | undefined {
    try {
      const room = this.runtime.getRoom(roomId);
      if (room.status !== "coding" || !room.taskState.worktreePath) return;
      return { path: room.taskState.worktreePath, epoch: room.taskState.mandateEpoch };
    } catch {
      return;
    }
  }

  private clearWatcher(state: RoomWatch): void {
    this.clearTimer(state);
    const watcher = state.watcher;
    state.watcher = undefined;
    state.path = undefined;
    state.epoch = undefined;
    if (!watcher) return;
    try { watcher.close(); } catch { /* The handle may already be closed after an error. */ }
  }

  private clearTimer(state: RoomWatch): void {
    if (!state.timer) return;
    clearTimeout(state.timer);
    state.timer = undefined;
  }

  private send(roomId: string, state: RoomWatch, mandateEpoch: number, unavailable = false): void {
    const frame = this.frame(roomId, mandateEpoch, unavailable);
    for (const client of state.clients) sendFrame(client, frame);
  }

  private sendTo(roomId: string, client: WebSocket, mandateEpoch: number, unavailable = false): void {
    sendFrame(client, this.frame(roomId, mandateEpoch, unavailable));
  }

  private frame(roomId: string, mandateEpoch: number, unavailable: boolean): string {
    const payload: DiffInvalidatedPayload = unavailable ? { mandateEpoch, unavailable: true } : { mandateEpoch };
    const envelope: WsEnvelope<DiffInvalidatedPayload> = {
      type: "diff.invalidated", roomId, seq: 0, ts: Date.now(), payload,
    };
    return JSON.stringify(envelope);
  }
}
