import { existsSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { MemoryContext, MemoryScopeFilter, ScopedMemoryHit, SemanticState } from "@myharness/shared";
import type { VectorCandidate } from "../storage/memory-store.js";
import type { Store } from "../storage/store.js";
import { visibleMemory } from "../storage/knowledge.js";
import { sensitive, privateMaterial, reusableHistory } from "../storage/memory-safety.js";

type Query = { history: boolean; text: string; where: string; values: Array<string | number | null> };
type Pending = (ids: number[]) => void;

// 排名仅用于决定取哪些原件。高相似度也不能让一条记录成为已验证的事实。
function combine<T extends { id: number }>(exact: T[], nearby: T[], limit: number) {
  const ranks = new Map<number, { hit: T; score: number }>();
  for (const list of [exact, nearby]) list.forEach((hit, i) => {
    const rank = ranks.get(hit.id) ?? { hit, score: 0 };
    rank.score += 1 / (61 + i);
    ranks.set(hit.id, rank);
  });
  return [...ranks.values()].sort((a,b) => b.score - a.score).slice(0,limit).map(x => x.hit);
}

function needsMeaning(text: string, exact: ScopedMemoryHit[]) {
  // 精确标识符和文件路径交给词法检索，中文模型可能把它们编码成同一串未知词。
  if (/^[\w$.:@/\\-]+$/u.test(text) || text.length < 3) return false;
  const phrase = text.toLowerCase();
  return !exact.some(hit => (hit.title + " " + hit.snippet).toLowerCase().includes(phrase));
}

// 等待推理时原件可能已修改或被撤销。两路都从同一批重新核实的内容取正文。
function mergeCurrent(exact: ScopedMemoryHit[], ids: number[], limit: number,
  load: (requested: number[]) => ScopedMemoryHit[]) {
  const rows = load([...new Set([...ids, ...exact.map(hit => hit.id)])]);
  const visible = new Map(rows.map(hit => [hit.id,hit]));
  return combine(exact.flatMap(hit => visible.get(hit.id) ?? []), ids.flatMap(id => visible.get(id) ?? []), limit);
}

export class Recall {
  state: SemanticState = "off";
  private readonly dir: string;
  private worker?: Worker;
  private idle?: NodeJS.Timeout;
  private serial = 0;
  get semanticQueries() { return this.serial; }
  private readonly pending = new Map<number,Pending>();
  private refresh?: NodeJS.Immediate;
  private readyWaiters: Array<() => void> = [];
  private changeRevision = 0;
  private changedFrom: number | null = null;

  constructor(private readonly store: Store, dataDir: string) {
    this.dir = process.env.MYHARNESS_EMBEDDING_DIR ?? join(dataDir, "models", "bge-small-zh-v1.5");
    if (this.dir && store.dbPath !== ":memory:" && existsSync(this.dir)) this.state = "standby";
  }

  private start() {
    const { store, dir } = this;
    this.state = "indexing";
    this.changeRevision = 0;
    this.changedFrom = null;
    const worker = this.worker = new Worker(new URL("./semantic-worker.mjs", import.meta.url), {
      workerData: { dir, path: store.dbPath, sensitive: privateMaterial.source, reusableHistory }, execArgv: [],
    });
    worker.on("message", message => this.onWorkerMessage(worker, message));
    worker.on("error", error => {
      if (worker !== this.worker) return;
      console.warn("本地语义索引不可用，仍可全文检索", error.message);
      this.detach("unavailable");
      void worker.terminate();
    });
    worker.on("exit", () => {
      if (worker === this.worker) this.detach("unavailable");
    });
    worker.unref();
    store.onKnowledgeChange = id => {
      if (!this.worker) return;
      this.changeRevision++;
      if (id !== undefined) this.changedFrom = this.changedFrom === null ? id : Math.min(this.changedFrom, id);
      this.refresh ??= setImmediate(() => {
        this.refresh = undefined;
        this.sendSync();
      });
    };
    return worker;
  }

  private sendSync() {
    if (this.refresh) {
      clearImmediate(this.refresh);
      this.refresh = undefined;
    }
    const worker = this.worker;
    if (!worker) return;
    const from = this.changedFrom;
    this.changedFrom = null;
    try {
      worker.postMessage({ type: "sync", from, revision: this.changeRevision });
    } catch (error) {
      console.warn("本地语义索引不可用，仍可全文检索", error instanceof Error ? error.message : String(error));
      this.detach("unavailable");
      void worker.terminate();
    }
  }

  private onWorkerMessage(worker: Worker, message: unknown) {
    if (worker !== this.worker || !message || typeof message !== "object") return;
    const data = message as Record<string, unknown>;
    if (data.type === "ready") {
      if (!Number.isSafeInteger(data.revision)) return;
      if (data.revision === this.changeRevision) {
        if (this.state === "indexing") this.state = "ready";
        const waiters = this.readyWaiters;
        this.readyWaiters = [];
        for (const send of waiters) send();
      } else if (typeof data.revision === "number" && data.revision < this.changeRevision) {
        this.sendSync();
      }
      return;
    }
    if (data.type === "vectors") {
      if (!Number.isSafeInteger(data.batchId) || !Array.isArray(data.entries) || data.entries.length > 8) {
        this.detach("unavailable");
        void worker.terminate();
        return;
      }
      let result;
      try {
        result = this.store.memory.storeVectors(data.entries as VectorCandidate[]);
      } catch (error) {
        console.warn("本地语义索引不可用，仍可全文检索", error instanceof Error ? error.message : String(error));
        this.detach("unavailable");
        void worker.terminate();
        return;
      }
      try {
        worker.postMessage({ type: "stored", batchId: data.batchId, ok: result.rejected === 0 });
      } catch (error) {
        console.warn("本地语义索引不可用，仍可全文检索", error instanceof Error ? error.message : String(error));
        this.detach("unavailable");
        void worker.terminate();
      }
      return;
    }
    if (data.type === "query-result") {
      if (!Number.isSafeInteger(data.id) || !Array.isArray(data.ids)) return;
      const resolve = this.pending.get(data.id as number);
      if (!resolve) return;
      const ids = data.ids;
      if (ids.length > 24) {
        resolve([]);
        return;
      }
      if (!ids.every(id => Number.isSafeInteger(id) && (id as number) > 0)) {
        resolve([]);
        return;
      }
      resolve(ids as number[]);
      return;
    }
    if (data.type === "error") {
      console.warn("本地语义索引不可用，仍可全文检索", typeof data.message === "string" ? data.message : "worker error");
      this.detach("unavailable");
      void worker.terminate();
    }
  }

  private detach(state: SemanticState) {
    this.state = state;
    this.worker = undefined;
    clearTimeout(this.idle);
    this.idle = undefined;
    this.store.onKnowledgeChange = undefined;
    clearImmediate(this.refresh);
    this.refresh = undefined;
    this.changedFrom = null;
    for (const resolve of [...this.pending.values()]) resolve([]);
    this.pending.clear();
    this.readyWaiters = [];
  }

  async close() {
    const worker = this.worker;
    this.detach("off");
    await worker?.terminate();
  }

  private async nearest(query: Query) {
    // 精确查询、发送消息和打开界面都不启动模型。仅第一条语义查询等待冷加载。
    const cold = this.state === "standby";
    let worker: Worker;
    try {
      worker = this.worker ?? this.start();
    } catch (error) {
      console.warn("本地语义索引不可用，仍可全文检索", error instanceof Error ? error.message : String(error));
      this.detach("unavailable");
      return [];
    }
    clearTimeout(this.idle);
    this.idle = setTimeout(() => {
      this.detach("standby");
      void worker.terminate();
    }, 180_000).unref();
    const id = ++this.serial;
    return new Promise<number[]>(resolve => {
      let settled = false;
      let waiter: (() => void) | undefined;
      let timer: NodeJS.Timeout;
      const finish = (ids: number[]) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.pending.delete(id);
        if (waiter) this.readyWaiters = this.readyWaiters.filter(send => send !== waiter);
        resolve(ids);
      };
      timer = setTimeout(() => finish([]), cold ? 1200 : 300);
      this.pending.set(id, finish);
      const send = () => {
        if (!this.pending.has(id) || worker !== this.worker) return;
        try {
          worker.postMessage({ type: "query", id, ...query });
        } catch (error) {
          console.warn("本地语义索引不可用，仍可全文检索", error instanceof Error ? error.message : String(error));
          this.detach("unavailable");
          void worker.terminate();
          finish([]);
        }
      };
      if (cold) {
        waiter = send;
        this.readyWaiters.push(waiter);
      } else {
        send();
      }
    });
  }

  async search(context: MemoryContext, text: string, scope: MemoryScopeFilter, limit: number, offset = 0,
    through = Number.MAX_SAFE_INTEGER, expand = false, archive: "active" | "archived" | "all" = "all"): Promise<ScopedMemoryHit[]> {
    const exact = this.store.memory.searchScopedMemory(context, text, scope, limit, offset, through, archive);
    if ((this.state !== "ready" && this.state !== "standby") || offset ||
        !expand && (exact.length === limit || !needsMeaning(text, exact)) || sensitive(text)) return exact;
    const visible = visibleMemory(context, scope, "item");
    const archived = archive === "all" ? "" : archive === "active"
      ? " AND (item.doc_id IS NULL OR NOT EXISTS (SELECT 1 FROM knowledge_docs AS doc WHERE doc.id = item.doc_id AND doc.archived_at IS NOT NULL))"
      : " AND EXISTS (SELECT 1 FROM knowledge_docs AS doc WHERE doc.id = item.doc_id AND doc.archived_at IS NOT NULL)";
    const ids = await this.nearest({ history:false, text, where: visible.sql + archived,
      values: [...visible.values as (string | null)[], through] });
    return mergeCurrent(exact,ids,limit, requested => this.store.memory.memoryByIds(context,scope,requested,through,archive));
  }

  async history(roomId: string, text: string, limit: number, through: number) {
    const exact = this.store.memory.historyMatches(roomId, text, through, limit);
    if ((this.state !== "ready" && this.state !== "standby") || !needsMeaning(text, exact) || sensitive(text)) return exact;
    const ids = await this.nearest({ history:true, text, where:"", values:[roomId, through] });
    return mergeCurrent(exact,ids,limit, requested => this.store.memory.historyByIds(roomId,requested,through));
  }
}
