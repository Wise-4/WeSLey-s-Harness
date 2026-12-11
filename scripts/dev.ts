import { once } from "node:events";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startDaemon } from "../packages/server/src/index.js";
import { ProcessSupervisor } from "../packages/server/src/process/process-supervisor.js";

const preview = process.argv.includes("--v9");
if (preview) {
  process.env.MYHARNESS_FLOW_VERSION = "9";
  process.env.MYHARNESS_WEB_PORT ??= "5189";
}
const dataDir = resolve(process.env.MYHARNESS_DATA_DIR ?? join(homedir(), preview ? ".myharness-v9-dev" : ".myharness"));
const port = Number(process.env.MYHARNESS_PORT ?? (preview ? 3219 : 3210));
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid MYHARNESS_PORT");

const webManifest = new URL("../packages/web/package.json", import.meta.url);
const require = createRequire(webManifest);
const viteManifest = require.resolve("vite/package.json");
const { bin } = require(viteManifest) as { bin: { vite: string } };
const viteEntry = join(dirname(viteManifest), bin.vite);

const stopping = new AbortController();
const stop = () => stopping.abort();
process.once("SIGINT", stop);
process.once("SIGTERM", stop);

let web: ProcessSupervisor | undefined;
const daemon = await startDaemon(dataDir, port);
console.log(`myHarness daemon listening ${daemon.url}`);
try {
  if (!stopping.signal.aborted) {
    web = new ProcessSupervisor(process.execPath, [viteEntry], {
      cwd: dirname(fileURLToPath(webManifest)),
      env: { ...process.env, MYHARNESS_PORT: new URL(daemon.url).port },
      watchParent: true,
    });
    web.child.stdin.end();
    web.child.stdout.pipe(process.stdout, { end: false });
    web.child.stderr.pipe(process.stderr, { end: false });
    const exit = await Promise.race([web.exited, once(stopping.signal, "abort").then(() => undefined)]);
    if (exit) process.exitCode = exit.code ?? 1;
  }
} finally {
  try {
    await web?.terminate();
  } finally {
    await daemon.close();
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}
