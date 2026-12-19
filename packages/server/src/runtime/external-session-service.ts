import {
  parseExternalSessionReference, type ExternalSessionExcerpt, type ExternalSessionSource, type ExternalSessionView,
} from "@myharness/shared";
import { HttpError } from "../errors.js";
import type { ExternalSessionRecord, ExternalSessionSnapshot, ExternalSessionStore } from "../storage/external-session-store.js";
import type { RoomRecord } from "../storage/store.js";
import { requireUnarchived } from "./room-context.js";
import {
  clipText, ExternalSessionReadError, type ExternalSessionReadMessage, type ExternalSessionReadResult, type ExternalSessionReader,
} from "./external-session-reader.js";

const excerptChars = 4_000;

interface ExternalSessionServiceOptions {
  store: ExternalSessionStore;
  getRoom(roomId: string): RoomRecord;
  run<T>(roomId: string, command: () => T | Promise<T>): Promise<T>;
  maintenance: Pick<Set<string>, "has">;
  reader: ExternalSessionReader;
}

interface Inflight {
  generation: number;
  source: ExternalSessionSource;
  sessionId: string;
  controller: AbortController;
  promise: Promise<ExternalSessionView>;
}

function makeExcerpt(
  message: ExternalSessionReadMessage, position: number, id: number, observedAt: number, previous?: ExternalSessionExcerpt,
): ExternalSessionExcerpt {
  const text = clipText(message.text, excerptChars);
  return {
    id,
    role: message.role,
    text,
    position,
    observedAt: previous?.observedAt ?? observedAt,
    truncated: message.truncated || text.length !== message.text.length,
  };
}

function snapshotOf({ generation: _generation, ...snapshot }: ExternalSessionRecord): ExternalSessionSnapshot {
  return snapshot;
}

function excerptKey(position: number, role: string, text: string): string {
  return `${position}\0${role}\0${text}`;
}

function successPlan(current: ExternalSessionRecord, result: ExternalSessionReadResult, now: number): ExternalSessionSnapshot {
  const { publicCount, digest } = result;
  let mode: "unchanged" | "append" | "replace" = "replace";
  let lastIncrement = 0;
  let historyChanged = false;
  if (current.lastSuccessAt != null) {
    if (publicCount === current.publicCount) {
      if (digest === current.digest) mode = "unchanged";
      else historyChanged = true;
    } else if (publicCount > current.publicCount) {
      if (result.prefixDigest === current.digest) {
        mode = "append";
        lastIncrement = publicCount - current.publicCount;
      } else historyChanged = true;
    } else historyChanged = true;
  }

  let nextExcerptId = current.nextExcerptId;
  for (const excerpt of current.excerpts) nextExcerptId = Math.max(nextExcerptId, excerpt.id);
  let excerpts: ExternalSessionExcerpt[];
  if (mode === "unchanged") {
    excerpts = current.excerpts;
  } else {
    const messages = result.messages;
    const start = Math.max(0, publicCount - messages.length);
    const previous = new Map(current.excerpts.map((excerpt) =>
      [excerptKey(excerpt.position, excerpt.role, excerpt.text), excerpt] as const));
    excerpts = messages.map((message, index) => {
      const position = start + index;
      const text = clipText(message.text, excerptChars);
      const old = previous.get(excerptKey(position, message.role, text));
      return makeExcerpt(message, position, old?.id ?? ++nextExcerptId, now, old);
    });
  }

  return {
    ...snapshotOf(current),
    active: true,
    publicCount,
    digest,
    lastSuccessAt: now,
    lastAttemptAt: now,
    lastError: undefined,
    lastIncrement,
    historyChanged,
    partial: result.partial,
    partialReason: result.partial ? result.partialReason : undefined,
    nextExcerptId,
    excerpts,
  };
}

function failurePlan(current: ExternalSessionRecord, error: unknown, now: number): ExternalSessionSnapshot {
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
  const kept = current.lastSuccessAt != null ? "已保留上次成功记录" : "未更新快照";
  const reason = error instanceof ExternalSessionReadError && error.kind === "timeout" ? `读取超时，${kept}`
    : error instanceof ExternalSessionReadError && error.kind === "adapter" ? `Codex 只读适配器不可用，${kept}`
      : /(?:unknown|not found|no such).*(?:session|thread)|(?:session|thread).*(?:unknown|not found|does not exist)/u.test(message)
        ? `线程不存在或不可读，${kept}`
        : /auth(?:entication)? required|unauthorized|not logged in|invalid api key/u.test(message)
          ? `Codex 认证不可用，${kept}`
          : `读取失败，${kept}`;
  return { ...snapshotOf(current), lastAttemptAt: now, lastError: reason };
}

export class ExternalSessionService {
  private readonly inflight = new Map<string, Inflight>();
  private closing = false;

  constructor(private readonly options: ExternalSessionServiceOptions) {}

  view(roomId: string): ExternalSessionView {
    return this.viewFor(roomId, this.inflight.has(roomId));
  }

  async wait(roomId: string): Promise<ExternalSessionView> {
    const inflight = this.inflight.get(roomId);
    if (inflight) await inflight.promise.catch(() => undefined);
    return this.view(roomId);
  }

  async bind(roomId: string, rawReference: unknown): Promise<ExternalSessionView> {
    let reference;
    try {
      reference = parseExternalSessionReference(rawReference);
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : "请输入有效的 Codex 线程链接或 UUID");
    }
    if (reference.source !== this.options.reader.source) throw new HttpError(400, "该来源暂不支持只读读取");
    return this.options.run(roomId, () => {
      if (this.closing) throw new HttpError(409, "服务正在关闭");
      this.assertNotMaintaining(roomId);
      const room = this.options.getRoom(roomId);
      requireUnarchived(room);
      const previous = this.options.store.get(roomId);
      if (!(previous?.active && previous.source === reference.source && previous.sessionId === reference.sessionId)) {
        if (!this.options.store.bind(roomId, reference)) throw new HttpError(409, "关联已变更，请重试");
        this.invalidate(roomId);
      }
      return this.viewFor(roomId, this.inflight.has(roomId));
    });
  }

  async unbind(roomId: string): Promise<ExternalSessionView> {
    return this.options.run(roomId, () => {
      if (this.closing) throw new HttpError(409, "服务正在关闭");
      this.assertNotMaintaining(roomId);
      const room = this.options.getRoom(roomId);
      requireUnarchived(room);
      this.options.store.unbind(roomId);
      this.invalidate(roomId);
      return this.viewFor(roomId, false);
    });
  }

  async refresh(roomId: string): Promise<ExternalSessionView> {
    const prepared = await this.options.run(roomId, () => {
      if (this.closing) throw new HttpError(409, "服务正在关闭");
      this.assertNotMaintaining(roomId);
      const room = this.options.getRoom(roomId);
      requireUnarchived(room);
      const record = this.options.store.get(roomId);
      if (!record?.active || !record.source || !record.sessionId) throw new HttpError(409, "房间尚未关联外部会话");
      if (record.source !== this.options.reader.source) throw new HttpError(400, "该来源暂不支持只读读取");
      const existing = this.inflight.get(roomId);
      if (existing && existing.generation === record.generation && existing.source === record.source && existing.sessionId === record.sessionId) {
        return { promise: existing.promise };
      }
      if (existing) {
        this.inflight.delete(roomId);
        existing.controller.abort();
      }
      const controller = new AbortController();
      const job: Inflight = {
        generation: record.generation, source: record.source, sessionId: record.sessionId, controller,
        promise: Promise.resolve().then(() => this.performRefresh(roomId, record, controller.signal))
          .finally(() => { if (this.inflight.get(roomId)?.controller === controller) this.inflight.delete(roomId); }),
      };
      this.inflight.set(roomId, job);
      return { promise: job.promise };
    });
    return prepared.promise;
  }

  invalidate(roomId: string): void {
    const job = this.inflight.get(roomId);
    if (!job) return;
    this.inflight.delete(roomId);
    job.controller.abort();
  }

  async close(): Promise<void> {
    this.closing = true;
    const jobs = [...this.inflight.values()];
    this.inflight.clear();
    for (const job of jobs) job.controller.abort();
    await Promise.allSettled(jobs.map((job) => job.promise));
  }

  private viewFor(roomId: string, refreshing: boolean): ExternalSessionView {
    this.options.getRoom(roomId);
    const record = this.options.store.get(roomId);
    if (!record?.active || !record.source || !record.sessionId || !record.reference) return { excerpts: [], refreshing };
    return {
      session: {
        source: record.source,
        sessionId: record.sessionId,
        reference: record.reference,
        publicCount: record.publicCount,
        ...(record.lastSuccessAt != null && { lastSuccessAt: record.lastSuccessAt }),
        ...(record.lastAttemptAt != null && { lastAttemptAt: record.lastAttemptAt }),
        ...(record.lastError && { lastError: record.lastError, lastErrorAt: record.lastAttemptAt }),
        lastIncrement: record.lastIncrement,
        historyChanged: record.historyChanged,
        partial: record.partial,
        ...(record.partialReason && { partialReason: record.partialReason }),
      },
      excerpts: record.excerpts,
      refreshing,
    };
  }

  private async performRefresh(roomId: string, expected: ExternalSessionRecord, signal: AbortSignal): Promise<ExternalSessionView> {
    if (signal.aborted) throw new HttpError(409, "读取已取消，本次读取结果已丢弃");
    if (this.closing) throw new HttpError(409, "服务正在关闭，本次读取结果已丢弃");
    let result: ExternalSessionReadResult | undefined;
    let failure: unknown;
    try {
      result = await this.options.reader.read(expected.sessionId!, signal,
        expected.lastSuccessAt != null ? expected.publicCount : undefined);
    } catch (error) {
      failure = error;
    }
    return this.options.run(roomId, () => {
      if (signal.aborted) throw new HttpError(409, "读取已取消，本次读取结果已丢弃");
      if (this.closing) throw new HttpError(409, "服务正在关闭，本次读取结果已丢弃");
      if (this.options.maintenance.has(roomId)) throw new HttpError(409, "房间正在维护，本次读取结果已丢弃");
      const room = this.options.getRoom(roomId);
      const current = this.options.store.get(roomId);
      this.assertCurrent(room, current, expected);
      const next = result ? successPlan(current!, result, Date.now()) : failurePlan(current!, failure, Date.now());
      if (!this.options.store.commit(roomId, expected.generation, next)) {
        throw new HttpError(409, "关联已变更，本次读取结果已丢弃");
      }
      return this.viewFor(roomId, false);
    });
  }

  private assertCurrent(room: RoomRecord, current: ExternalSessionRecord | undefined, expected: ExternalSessionRecord): void {
    requireUnarchived(room);
    if (!current?.active || current.generation !== expected.generation || current.source !== expected.source ||
        current.sessionId !== expected.sessionId) {
      throw new HttpError(409, "关联已变更，本次读取结果已丢弃");
    }
  }

  private assertNotMaintaining(roomId: string): void {
    if (this.options.maintenance.has(roomId)) throw new HttpError(409, "房间正在维护，请稍后重试");
  }
}
