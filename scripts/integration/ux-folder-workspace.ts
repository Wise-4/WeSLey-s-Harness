import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { RoomFileDirectory, RoomFileSearch, RoomRecord, TerminalState, WorkspaceRecord } from "../../packages/shared/src/index.js";
import { validateRoomFileReference } from "../../packages/server/src/runtime/room-files.js";
import { startDaemon } from "../../packages/server/src/index.js";
import { launchTestBrowser } from "./fixtures/test-browser.js";

const root = await realpath(await mkdtemp(join(tmpdir(), "straw-folder-")));
const data = join(root, "data");
const folder = join(root, "资料 和项目");
const repo = join(folder, "engine");
const linked = join(folder, "qe");
const run = promisify(execFile);
const git = (...args: string[]) => run("git", args, { cwd: repo, windowsHide: true });
let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;

async function request<T>(path: string, method = "GET", status = 200, body?: unknown): Promise<T> {
  const res = await fetch(daemon!.url + "/api" + path, {
    method, signal: AbortSignal.timeout(15_000),
    ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  assert.equal(res.status, status, method + " " + path + " " + text.slice(0, 240));
  return JSON.parse(text) as T;
}

async function browserFlow() {
  const web = createRequire(new URL("../../packages/web/package.json", import.meta.url));
  const { preview } = await import(web.resolve("vite"));
  const proxy = { target: daemon!.url, changeOrigin: true, headers: { origin: daemon!.url } };
  const server = await preview({ root: fileURLToPath(new URL("../../packages/web", import.meta.url)), configFile: false,
    preview: { host: "127.0.0.1", port: 0, proxy: { "/api": proxy, "/ws": { ...proxy, ws: true } } } });
  const browser = await launchTestBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    page.setDefaultTimeout(8000);
    const problems: string[] = [];
    page.on("pageerror", error => problems.push(error.message));
    page.on("request", req => { if (/\/(branches|diffs|worktrees)(\?|$)/u.test(req.url())) problems.push(req.url()); });
    await page.goto(server.resolvedUrls.local[0]);
    await page.getByRole("button", { name: "添加工作区", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByText("输入路径", { exact: true }).click();
    await dialog.getByLabel("目录绝对路径").fill(folder);
    await dialog.getByRole("button", { name: "前往" }).click();
    await dialog.getByRole("checkbox", { name: "选择文件夹 notes" }).waitFor();
    assert.equal(await dialog.getByLabel("工作区名称").inputValue(), "资料 和项目");
    await dialog.getByRole("button", { name: "打开当前文件夹" }).click();
    await page.getByRole("button", { name: "新建房间", exact: true }).last().click();
    await dialog.getByLabel("房间名称").fill("直接打开目录");
    await dialog.getByRole("button", { name: "创建房间", exact: true }).click();
    await page.locator(".room-heading h1").getByText("直接打开目录").waitFor();
    await page.reload();
    await page.getByRole("heading", { name: "直接打开目录", exact: true }).first().waitFor();
    assert.equal(await page.getByRole("button", { name: "打开交付验收" }).count(), 0);
    assert.equal(await page.getByRole("button", { name: "交给 Astra 执行" }).count(), 0);
    const open = page.getByRole("button", { name: "打开工作舞台" });
    if (await open.count()) await open.click();
    await page.getByRole("tab", { name: "文件", exact: true }).click();
    assert.equal(await page.getByRole("tab", { name: "变更", exact: true }).count(), 0);
    await page.getByLabel("搜索文件名").fill("target.md");
    await page.getByText("target.md", { exact: true }).first().click();
    await page.getByText("本地文件可见", { exact: true }).first().waitFor();
    assert.deepEqual(problems, []);
  } finally {
    await browser.close();
    await server.close();
  }
}

try {
  await mkdir(repo, { recursive: true });
  await mkdir(join(folder, "notes"));
  await writeFile(join(folder, "notes", "target.md"), "本地文件可见\n");
  await writeFile(join(folder, ".hidden.txt"), "hidden");
  await git("init", "--initial-branch=main", "--template=");
  await writeFile(join(repo, "visible.txt"), "checked out\n");
  await writeFile(join(repo, ".gitignore"), "ignore.txt\n");
  await git("add", ".");
  await git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "Baseline");
  await git("worktree", "add", "-b", "feat/linked", linked);
  await writeFile(join(linked, "ignore.txt"), "no preview");
  daemon = await startDaemon(data, 0);
  await browserFlow();
  const [workspace] = await request<WorkspaceRecord[]>("/workspaces");
  assert(workspace && workspace.repoRoot === folder && workspace.defaultBranch === "");
  assert.equal(workspace.projects?.length, 1);
  const ws = "/workspaces/" + workspace.id;
  const [room] = await request<RoomRecord[]>(ws + "/rooms");
  assert(room && room.projectRoot === folder);
  const route = "/rooms/" + room.id;
  await request("/workspaces", "POST", 400, { name: "invalid", repoRoot: join(folder, "notes", "target.md") });
  await request("/workspaces", "POST", 400, { name: "invalid", repoRoot: join(repo, ".git") });
  await request("/workspaces", "POST", 409, { name: "duplicate", repoRoot: folder });
  assert.deepEqual(await request(ws + "/branches"), { defaultBranch: "", branches: [] });
  assert.deepEqual(await request(ws + "/worktrees"), []);
  await request(route + "/diffs?source=working_tree", "GET", 409);
  await request(route + "/messages", "POST", 409, { text: "go", mode: "work" });
  const content = route + "/files/content?source=repo&path=";
  const listing = await request<RoomFileDirectory>(route + "/files?source=repo&path=qe");
  assert.equal(listing.root, folder);
  assert(listing.entries.some(item => item.path === "qe/visible.txt"));
  assert(!listing.entries.some(item => item.path === "qe/ignore.txt"));
  assert.equal((await request<{ text: string }>(content + "qe/visible.txt")).text, "checked out\n");
  for (const file of ["qe/.git", "qe/ignore.txt", ".hidden.txt"]) await request(content + file, "GET", 403);
  await validateRoomFileReference(folder, "qe/visible.txt", undefined, true);
  await assert.rejects(validateRoomFileReference(folder, "qe/ignore.txt", undefined, true), { status: 403 });
  const found = await request<RoomFileSearch>(route + "/files?source=repo&query=visible.txt");
  assert.deepEqual(found.paths.sort(), ["engine/visible.txt", "qe/visible.txt"]);
  const terminal = await request<TerminalState>(route + "/terminal/run", "POST", 202, { command: "echo STRAW_FOLDER" });
  assert.equal(terminal.cwd, folder);
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const state = await request<TerminalState>(route + "/terminal/state");
    if (state.status !== "running") {
      assert.equal(state.exitCode, 0);
      assert.match(state.chunks.map(c => c.text).join(""), /STRAW_FOLDER/u);
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert(Date.now() < deadline);
  const nested = await request<WorkspaceRecord>("/workspaces", "POST", 201, { name: "子目录", repoRoot: join(folder, "notes") });
  assert.equal(nested.repoRoot, join(folder, "notes"));
  await request(ws, "PATCH", 200, { name: "混合工作区", projectRoots: [repo, folder], primaryProjectRoot: repo });
  await daemon.close();
  daemon = await startDaemon(data, 0);
  assert.equal((await request<RoomRecord>(route)).projectRoot, folder);
  assert.equal((await request<RoomRecord>(ws + "/rooms", "POST", 201, { title: "Git" })).projectRoot, repo);
  assert.equal((await request<WorkspaceRecord[]>("/workspaces"))[0]!.defaultBranch, "main");
  await request(route, "DELETE");
  assert.equal(await readFile(join(folder, "notes", "target.md"), "utf8"), "本地文件可见\n");
  await assert.rejects(readFile(join(folder, ".git")), { code: "ENOENT" });
  console.log("Plain folders: browser creation, search, nested Git, terminal, restart, primary switch and room removal passed.");
} finally {
  await daemon?.close();
  await rm(root, { recursive: true, force: true });
}
