export type {
  RoleProfile,
  RoomRoleOverride,
  RoomStatus,
  TaskState,
  RoomEventKind,
  WsEnvelope,
} from "@myharness/shared";

import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { RoomRuntime } from "./runtime/room-runtime.js";
import { Store } from "./storage/store.js";
import { startHttpServer } from "./transport/http-server.js";
import { McpBridge } from "./transport/mcp-bridge.js";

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

export async function startDaemon(dataDir: string, port: number, { manualToolApproval = false }: { manualToolApproval?: boolean } = {}) {
  const release = await claimDirectory(dataDir);
  let store: Store | undefined;
  try {
    store = new Store(join(dataDir, "data.sqlite"));
    const mcp = new McpBridge();
    const runtime = new RoomRuntime(store, dataDir, mcp, manualToolApproval);
    await runtime.recover();
    const server = await startHttpServer(runtime, (token, request, response) => mcp.handle(token, request, response), { port });
    mcp.setBaseUrl(server.url);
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
    store?.close();
    release();
    throw error;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const dataDir = resolve(process.env.MYHARNESS_DATA_DIR ?? join(homedir(), ".myharness"));
  const port = Number(process.env.MYHARNESS_PORT ?? 3210);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid MYHARNESS_PORT");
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
