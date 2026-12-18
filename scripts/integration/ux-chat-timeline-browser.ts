import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { launchTestBrowser } from "./fixtures/test-browser.js";

const webPackage = new URL("../../packages/web/", import.meta.url);
const webRequire = createRequire(new URL("package.json", webPackage));
const { createServer } = await import(webRequire.resolve("vite"));
const fixture = await readFile(new URL("./fixtures/chat-timeline-browser.mjs", import.meta.url), "utf8");
const moduleId = join(fileURLToPath(webPackage), "timeline-fixture.mjs");
const server = await createServer({
  root: fileURLToPath(webPackage),
  configFile: false,
  cacheDir: join("node_modules", ".vite-timeline"),
  esbuild: { jsx: "automatic" },
  optimizeDeps: { include: ["react", "react-dom/client", "react/jsx-dev-runtime"] },
  server: { host: "127.0.0.1", port: 0, hmr: false, ws: false, watch: null },
  plugins: [{
    name: "timeline-fixture",
    resolveId: (id: string) => id === "/timeline-fixture.mjs" ? moduleId : undefined,
    load: (id: string) => id === moduleId ? fixture : undefined,
    configureServer({ middlewares }: { middlewares: { use(path: string, handler: (req: IncomingMessage, res: ServerResponse) => void): void } }) {
      middlewares.use("/timeline-check", (_req, res) => {
        res.setHeader("content-type", "text/html");
        res.end(`<!doctype html><meta charset="utf-8"><div id="root" style="height: 100vh; display: flex"></div>
          <script type="module" src="/timeline-fixture.mjs"></script>`);
      });
    },
  }],
});
try {
  await server.listen();
  const executablePath = process.argv[2];
  const browser = executablePath ? await chromium.launch({ executablePath }) : await launchTestBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(server.resolvedUrls.local[0] + "timeline-check");
    const report = await page.waitForFunction(() => (window as Window & { timelineReport?: { result?: string; error?: string } }).timelineReport!);
    const { result, error } = await report.jsonValue();
    assert.deepEqual(errors, []);
    assert(!error, error);
    console.log(result);
  } finally { await browser.close(); }
} finally { await server.close(); }
