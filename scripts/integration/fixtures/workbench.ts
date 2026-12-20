import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startDaemon } from "../../../packages/server/src/index.js";
import { launchTestBrowser } from "./test-browser.js";


const webPackage = new URL("../../../packages/web/", import.meta.url);
const { preview } = await import(createRequire(new URL("package.json", webPackage)).resolve("vite"));

export async function openWorkbench() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "straw-views-")));
  const repo = join(root, "repo");
  let server: Awaited<ReturnType<typeof startDaemon>> | undefined;
  let vite: Awaited<ReturnType<typeof preview>> | undefined;
  let browser: Awaited<ReturnType<typeof launchTestBrowser>> | undefined;
  async function close() {
    await browser?.close();
    await vite?.close();
    await server?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
  async function api<T>(path: string, body?: unknown, code = body ? 201 : 200, method = body ? "POST" : "GET") {
    const response = await fetch(server!.url + "/api" + path, { method, signal: AbortSignal.timeout(12_000),
      ...(body !== undefined && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
    const text = await response.text();
    assert.equal(response.status, code, path + ": " + text.slice(0, 200));
    return JSON.parse(text) as T;
  }
  try {
    await mkdir(repo);
    const git = async (...args: string[]) => (await promisify(execFile)("git", args, { cwd: repo, windowsHide: true })).stdout.trim();
    await git("init", "--initial-branch=main", "--template=");
    await git("config", "user.name", "Fixture");
    await git("config", "user.email", "fixture@example.invalid");
    await writeFile(join(repo, "README.md"), "export fixture\n");
    await git("add", "README.md");
    await git("-c", "commit.gpgsign=false", "commit", "-m", "initial");
    const initial = await git("rev-parse", "HEAD");
    server = await startDaemon(join(root, "data"), 0);
    const ws = await api<{ id: string }>("/workspaces", { name: "数据平台", repoRoot: repo });
    const proxy = { target: server.url, changeOrigin: true, headers: { origin: server.url } };
    vite = await preview({ root: fileURLToPath(webPackage), configFile: false, preview: {
      host: "127.0.0.1", port: 0, proxy: { "/api": proxy, "/ws": { ...proxy, ws: true } },
    } });
    browser = await launchTestBrowser();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(8_000);
    const errors: string[] = [];
    const mutation: string[] = [];
    const reads: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("request", request => {
      const url = new URL(request.url());
      if (url.pathname.endsWith("/acceptance-file")) reads.push(url.searchParams.get("path")!);
      if (url.pathname.startsWith("/api/rooms/") && request.method() !== "GET") mutation.push(request.method() + " " + url.pathname);
    });
    await page.addInitScript(() => {
      if (!localStorage.getItem("myharness.theme")) localStorage.setItem("myharness.theme", "light");
    });
    const base = vite.resolvedUrls.local[0] + "?workspace=" + ws.id + "&room=";
    return { root, git, initial, server, ws, api, page, base, errors, mutation, reads, close };
  } catch (error) {
    await close();
    throw error;
  }
}
