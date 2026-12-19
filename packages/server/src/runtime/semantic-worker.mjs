import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { Tokenizer } from "@huggingface/tokenizers";
import * as ort from "onnxruntime-web";

// 文件仅从本地读取。Worker 只读扫描原文与缓存向量；写入由主进程串行完成。
const { dir, path, sensitive, reusableHistory } = workerData;
const skip = new RegExp(sensitive, "iu");
const json = name => JSON.parse(readFileSync(join(dir, name), "utf8"));
const vocab = json("tokenizer.json");
const config = json("tokenizer_config.json");
const tokenizer = new Tokenizer(vocab, config);
const weights = readFileSync(join(dir, "onnx", "model_quantized.onnx"));
const model = createHash("sha256").update(weights).update(JSON.stringify([vocab, config, "mean-v1"])).digest("hex");
ort.env.wasm.numThreads = 1;
const session = await ort.InferenceSession.create(weights, { executionProviders: ["wasm"] });
const db = new DatabaseSync(path, { readOnly: true });
db.exec("PRAGMA busy_timeout=3000; PRAGMA query_only=ON");

async function encode(text) {
  const { ids } = tokenizer.encode(text.slice(0, 2048));
  if (ids.length > 512) ids.splice(511, ids.length - 512);
  const dims = [1,ids.length];
  const feeds = Object.fromEntries(session.inputNames.map(name => {
    const data = name === "input_ids" ? BigInt64Array.from(ids, BigInt)
      : new BigInt64Array(ids.length).fill(name === "attention_mask" ? 1n : 0n);
    return [name,new ort.Tensor("int64", data, dims)];
  }));
  const hidden = (await session.run(feeds))[session.outputNames[0]];
  const width = hidden.dims[2];
  if (!width) return null;
  const vector = new Float32Array(width);
  for (let i = 0; i < hidden.data.length; i++) vector[i % width] += hidden.data[i];
  const norm = Math.hypot(...vector);
  // 零范数或非有限输出不能写入向量缓存，避免产生无效向量。
  if (!Number.isFinite(norm) || norm === 0) return null;
  for (let i = 0; i < vector.length; i++) vector[i] /= norm;
  return vector;
}

const sha256 = text => createHash("sha256").update(text).digest("hex");
const yieldTurn = () => new Promise(resolve => setImmediate(resolve));

// 索引只保存可重建的派生数据。主进程写入前会再次复核原件，防止慢推理复活已删除或覆盖的条目。
const sources = [
  ["item", "memory_items", "title || char(10) || raw_text", "1"],
  ["event", "events", "content_text", reusableHistory],
].map(([kind, table, body, filter]) => ({
  kind,
  cursor: 0,
  end: db.prepare(`SELECT coalesce(max(id),0) AS id FROM ${table}`),
  scan: db.prepare(`SELECT id, substr(${body},1,2048) text FROM ${table} e WHERE id>? AND id<=? AND ${filter}
    AND NOT EXISTS (SELECT 1 FROM memory_vectors v WHERE v.kind='${kind}' AND v.source_id=e.id AND v.model=?) ORDER BY id LIMIT 8`),
}));

let running = false;
let failed = false;
let dirty = false;
let changedFrom = Infinity;
let targetRevision = 0;
let nextBatchId = 0;
const pendingAcks = new Map();

function storeBatch(entries) {
  const batchId = ++nextBatchId;
  return new Promise(resolve => {
    pendingAcks.set(batchId, resolve);
    parentPort.postMessage({ type: "vectors", batchId, entries });
  });
}

async function index() {
  if (running || failed) return;
  running = true;
  try {
    do {
      dirty = false;
      // 事件只追加。知识文档替换后生成新行，原位更新的条目从收到通知的最小 ID 复核。
      if (Number.isFinite(changedFrom)) sources[0].cursor = Math.min(sources[0].cursor, Math.max(0, changedFrom - 1));
      changedFrom = Infinity;
      for (const source of sources) {
        const end = source.end.get().id;
        while (source.cursor < end) {
          const from = source.cursor;
          const batch = source.scan.all(from, end, model);
          if (!batch.length) {
            source.cursor = end;
            break;
          }
          const entries = [];
          for (const { id, text } of batch) {
            if (skip.test(text)) continue;
            const vec = await encode(text);
            if (!vec) continue;
            entries.push({ kind: source.kind, sourceId: id, model, digest: sha256(text), dimensions: vec.length, embedding: vec });
            await yieldTurn();
          }
          const through = batch[batch.length - 1].id;
          if (entries.length && !(await storeBatch(entries))) {
            source.cursor = from;
            dirty = true;
            break;
          }
          source.cursor = through;
          if (dirty) break;
        }
        if (dirty) break;
      }
    } while (dirty);
    running = false;
    parentPort.postMessage({ type: "ready", revision: targetRevision });
  } catch (error) {
    failed = true;
    running = false;
    parentPort.postMessage({ type: "error", message: error instanceof Error ? error.message : String(error) });
  }
}

async function search({ id, text, where, values, history }) {
  try {
    const input = await encode(text);
    if (!input) {
      parentPort.postMessage({ type: "query-result", id, ids: [] });
      return;
    }
    const from = history
      ? "events e ON e.id=v.source_id WHERE v.kind='event' AND e.room_id<>? AND e.id<=? AND " + reusableHistory
      : "memory_items item ON item.id=v.source_id WHERE v.kind='item' AND " + where +
        " AND (item.source_event_id IS NULL OR item.source_event_id<=?)";
    const rows = db.prepare("SELECT v.source_id,v.embedding FROM memory_vectors v JOIN " + from + " AND v.model=? AND v.dimensions=?");
    const best = [];
    for (const row of rows.iterate(...values,model,input.length)) {
      const bytes = row.embedding;
      const vec = new Float32Array(bytes.buffer,bytes.byteOffset,input.length);
      let similarity = 0;
      for (let i = 0; i < input.length; i++) similarity += input[i]*vec[i];
      if (similarity <= 0 || (best.length === 24 && similarity <= best[23].similarity)) continue;
      best.push({id:row.source_id,similarity});
      best.sort((a,b) => b.similarity-a.similarity || b.id-a.id);
      if (best.length > 24) best.pop();
    }
    parentPort.postMessage({ type: "query-result", id, ids: best.map(x => x.id) });
  } catch {
    parentPort.postMessage({ type: "query-result", id, ids: [] });
  }
}

parentPort.on("message", msg => {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "stored") {
    const resolve = pendingAcks.get(msg.batchId);
    if (!resolve) return;
    pendingAcks.delete(msg.batchId);
    resolve(msg.ok === true);
    return;
  }
  if (msg.type === "sync") {
    if (failed) return;
    targetRevision = Math.max(targetRevision, msg.revision);
    if (msg.from !== null && msg.from !== undefined) changedFrom = Math.min(changedFrom, msg.from);
    dirty = true;
    if (!running) void index();
    return;
  }
  if (msg.type === "query") void search(msg);
});
await index();
