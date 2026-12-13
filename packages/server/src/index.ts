export type {
  RoleProfile,
  RoomRoleOverride,
  RoomStatus,
  TaskState,
  RoomEventKind,
  WsEnvelope,
} from "@myharness/shared";

import { mkdir, realpath } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { RoomRuntime } from "./runtime/room-runtime.js";
import { Store } from "./storage/store.js";
import { startHttpServer } from "./transport/http-server.js";
import { McpBridge } from "./transport/mcp-bridge.js";

export function serverOptions() {
  const dataDir = resolve(process.env.MYHARNESS_DATA_DIR ?? join(homedir(), ".myharness-v9-dev"));
  const port = Number(process.env.MYHARNESS_PORT ?? 3219);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid MYHARNESS_PORT");
  return { dataDir, port };
}

// 在启动锁、WAL 和任何迁移之前识别旧库。只读存档不能进入任务恢复或消费队列。
async function checkDataDirectory(dataDir: string) {
  const legacy = join(homedir(), ".myharness");
  const error = "旧版数据仅供独立查阅。请使用 Astra 数据目录。";
  if (resolve(dataDir) === legacy || (existsSync(legacy) && existsSync(dataDir) &&
      await realpath(legacy) === await realpath(dataDir))) throw new Error(error);
  const path = join(dataDir, "data.sqlite");
  if (!existsSync(path)) return;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='rooms'").get()) return;
    // 双流程时期的旧任务也可能已建直聊表，未绑定收件人的队列不能按新规则重放。
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='room_dialogue_sessions'").get() ||
      db.prepare("SELECT 1 FROM room_message_queue WHERE json_type(input_json,'$.queuedRoute') IS NOT 'object' LIMIT 1").get() ||
      db.prepare(`SELECT 1 FROM rooms WHERE json_type(task_state_json,'$.organization') = 'object'
        AND json_extract(task_state_json,'$.organization.flowVersion') IS NOT 9 LIMIT 1`).get()) throw new Error(error);
  } finally {
    db.close();
  }
}

async function claimDirectory(dataDir: string): Promise<() => void> {
  await mkdir(dataDir, { recursive: true });
  // This separate SQLite file holds the ownership lock without locking the
  // application database. The OS releases it when the daemon exits.
  const lock = new DatabaseSync(join(dataDir, "daemon.lock.sqlite"));
  try {
    lock.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    lock.close();
    throw new Error("Could not claim the daemon data directory", { cause: error });
  }
  return () => { lock.close(); };
}

export async function startDaemon(dataDir: string, port: number) {
  await checkDataDirectory(dataDir);
  const release = await claimDirectory(dataDir);
  let store: Store | undefined;
  let started: RoomRuntime | undefined;
  try {
    store = new Store(join(dataDir, "data.sqlite"));
    const mcp = new McpBridge();
    const runtime = started = new RoomRuntime(store, dataDir, mcp);
    await runtime.recover();
    const server = await startHttpServer(runtime, (token, request, response) => mcp.handle(token, request, response), { port });
    mcp.setBaseUrl(server.url);
    runtime.startQueuedMessages();
    return {
      url: server.url,
      async close() {
        try {
          await runtime.close();
        } finally {
          try {
            await server.close();
          } finally {
            store?.close();
            release();
          }
        }
      },
    };
  } catch (error) {
    try { await started?.close(); } finally {
      store?.close();
      release();
    }
    throw error;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const { dataDir, port } = serverOptions();
  const daemon = await startDaemon(dataDir, port);
  console.log("myHarness listening " + daemon.url);
  let shuttingDown = false;
  function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    void daemon.close().catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    });
  }
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
