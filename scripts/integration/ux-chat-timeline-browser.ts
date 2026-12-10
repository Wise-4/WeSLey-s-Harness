import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ProcessSupervisor } from "../../packages/server/src/process/process-supervisor.js";

const executable = process.argv[2];
assert(executable, "Pass the path to a Chrome or Chromium executable");
const webPackage = new URL("../../packages/web/", import.meta.url);
const webRequire = createRequire(new URL("package.json", webPackage));
const { createServer } = await import(webRequire.resolve("vite"));
const fixture = await readFile(new URL("./fixtures/chat-timeline-browser.mjs", import.meta.url), "utf8");
const moduleId = join(fileURLToPath(webPackage), "timeline-fixture.mjs");
type Report = { error?: string; result?: string };
let report!: (result: Report) => void;
const resultReceived = new Promise<Report>((resolve) => { report = resolve; });
const server = await createServer({
  root: fileURLToPath(webPackage),
  configFile: false,
  esbuild: { jsx: "automatic" },
  optimizeDeps: { include: ["react", "react-dom/client", "react/jsx-dev-runtime"] },
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  plugins: [{
    name: "timeline-fixture",
    resolveId: (id: string) => id === "/timeline-fixture.mjs" ? moduleId : undefined,
    load: (id: string) => id === moduleId ? fixture : undefined,
    configureServer({ middlewares }: { middlewares: { use(path: string, handler: (req: IncomingMessage, res: ServerResponse) => void): void } }) {
      middlewares.use("/timeline-check", (req, res) => {
        if (req.method === "POST") {
          req.setEncoding("utf8");
          let body = "";
          req.on("data", (chunk: string) => { body += chunk; });
          req.on("end", () => {
            report(JSON.parse(body));
            res.end("ok");
          });
          return;
        }
        res.setHeader("content-type", "text/html");
        res.end(`<!doctype html><meta charset="utf-8"><div id="root" style="height: 100vh; display: flex"></div>
          <script type="module" src="/timeline-fixture.mjs"></script>`);
      });
    },
  }],
});
const http = createHttpServer(server.middlewares);
const profile = await mkdtemp(join(tmpdir(), "myharness-timeline-browser-"));
const timeout = new AbortController();
let browser: ProcessSupervisor | undefined;
try {
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(0, "127.0.0.1", resolve);
  });
  const address = http.address();
  assert(address && typeof address !== "string");
  browser = new ProcessSupervisor(executable, [
    "--headless", "--window-size=1100,800", "--no-first-run", "--disable-background-networking",
    `--user-data-dir=${profile}`, `http://127.0.0.1:${address.port}/timeline-check`,
  ]);
  browser.child.stdin.end();
  browser.child.stdout.resume();
  let stderr = "";
  browser.child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-4000); });
  const { result, error } = await Promise.race([
    resultReceived,
    browser.closed.then(({ code, signal }) => { throw new Error(`Browser exited (${code ?? signal})\n${stderr}`); }),
    delay(30_000, undefined, { signal: timeout.signal }).then(() => { throw new Error(`Timeline test timed out\n${stderr}`); }),
  ]);
  assert(!error, error);
  console.log(result);
} finally {
  timeout.abort();
  try {
    await browser?.terminate();
    await browser?.closed;
  } finally {
    try {
      await server.close();
      if (http.listening) await new Promise<void>((resolve, reject) => http.close((error) => error ? reject(error) : resolve()));
    } finally {
      await rm(profile, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}
