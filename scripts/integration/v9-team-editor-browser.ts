import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Page } from "playwright";
import { startDaemon } from "../../packages/server/src/index.js";
import { Store } from "../../packages/server/src/storage/store.js";
import type { WorkerExecutionSnapshot } from "../../packages/shared/src/index.js";
import { launchTestBrowser } from "./fixtures/test-browser.js";

const web = new URL("../../packages/web/", import.meta.url);
const { preview } = await import(createRequire(new URL("package.json", web)).resolve("vite"));

async function verifyWorkerHistory(page: Page, roomId: string, roleId: string) {
  // Controlled historical snapshots in this test's isolated SQLite database.
  const store = new Store(join(root, "v9", "data.sqlite"));
  const model = "observed-" + "v".repeat(54);
  try {
    const room = store.getRoom(roomId)!;
    const execution: WorkerExecutionSnapshot = { host: "codex", executable: "node", adapter: "@agentclientprotocol/codex-acp",
      adapterVersion: "2.13.0", model, effort: "high", speed: false, profileVersion: 2, taskKind: "implementation", sessionMode: "new" };
    store.startWorkerAttempt(room, roleId, { nodeId: "legacy", turnId: "legacy", startedAt: 1 });
    store.finishWorkerAttempt("legacy", "completed", 10);
    store.startWorkerAttempt(room, roleId, { nodeId: "fix", turnId: "first", startedAt: 2 });
    store.recordWorkerExecution("first", execution);
    store.finishWorkerAttempt("first", "timeout", 20);
    store.startWorkerAttempt(room, roleId, { nodeId: "fix", turnId: "retry", startedAt: 3, reworkOf: "legacy" });
    store.recordWorkerExecution("retry", execution);
    store.finishWorkerAttempt("retry", "completed", 30);
    store.recordWorkerConflict(roomId, "fix");
    store.recordWorkerTest("retry", { tree: "verified", command: { command: "test", args: [] }, exitCode: 0, timedOut: false });
    store.startWorkerAttempt(room, roleId, { nodeId: "review", turnId: "review", startedAt: 4 });
    store.recordWorkerExecution("review", { ...execution, model: "review-model", profileVersion: 3, taskKind: "review", speed: null });
    store.finishWorkerAttempt("review", "completed", 40);
    store.recordWorkerTest("review", { tree: "unverified", command: { command: "test", args: [] }, exitCode: 1, timedOut: true });
  } finally { store.close(); }

  await page.getByRole("button", { name: "角色管理", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "角色管理" });
  await dialog.getByRole("button", { name: /@neon$/ }).click();
  await dialog.getByText("当前工作区暂无派单记录。").waitFor();
  assert.equal(await dialog.getByText("执行证据").count(), 0);
  assert(await dialog.getByRole("textbox", { name: /Astra 经验/ }).isEditable());
  await dialog.getByRole("button", { name: /@astra$/ }).click();
  const summary = dialog.getByText("按运行配置和任务查看（3 组）");
  await summary.waitFor();
  assert.match(await dialog.innerText(), /最近 3 个子任务，共 4 回合。独立测试通过 1，失败 1，未知 1/);
  assert(!(await dialog.innerText()).includes(model));
  await page.setViewportSize({ width: 390, height: 844 });
  await summary.press("Enter");
  const history = dialog.locator(".harness-worker-groups");
  await history.waitFor();
  const fix = await history.getByRole("listitem").filter({ hasText: model }).innerText();
  assert.match(fix, /实现 · codex[\s\S]*角色配置 v2 · 思考 high · 速度 标准[\s\S]*codex-acp 2.13.0/);
  assert.match(fix, /1 个子任务，2 回合。返工 1，冲突 1。[\s\S]*回合超时 1，测试超时 0/);
  assert.match(await history.innerText(), /审查 · codex · review-model[\s\S]*速度 未知[\s\S]*测试超时 1/);
  assert.match(await history.innerText(), /历史配置未知，无法比较/);
  assert(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1));
  await summary.press("Space");
  assert(await history.isHidden());
}

async function verify(page: Page, flow: 8 | 9, repoRoot: string, url: string, origin: string) {
  async function register(path: string, body: object): Promise<string> {
    const response = await fetch(url + "/api/" + path, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const text = await response.text();
    assert.equal(response.status, 201, text);
    return JSON.parse(text).id;
  }
  const role = (handle: string) => register("roles", { handle, displayName: handle, acpCommand: process.execPath, acpArgs: [], rolePrompt: "" });
  const workspaceId = await register("workspaces", { name: "Team fixture", repoRoot });
  const astraRoleId = await role("astra");
  const solo = { astraRoleId, maxConcurrency: 7, subagentRoleIds: [] };
  const errors: string[] = [];
  page.setDefaultTimeout(10_000);
  page.on("pageerror", error => errors.push(error.message));
  page.on("response", response => {
    if (response.status() >= 400 && response.url().includes("/api/")) errors.push(response.url() + " " + response.status());
  });
  if (flow === 8) await page.addInitScript(team => localStorage.setItem("myharness.team.default", JSON.stringify(team)), solo);
  await page.goto(origin + "?workspace=" + workspaceId);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const team = page.getByRole("dialog", { name: "团队配置" });
  const owner = team.getByRole("combobox", { name: /Astra/i });
  const reception = team.getByRole("combobox", { name: /Neon/i });
  const editor = page.getByRole("textbox", { name: "发消息" });
  await page.getByText("Team fixture", { exact: true }).first().waitFor();
  await button("团队配置").click();
  assert.equal(await owner.inputValue(), astraRoleId);
  assert.equal(await reception.inputValue(), "");
  assert.equal(await reception.evaluate(element => (element as HTMLSelectElement).required), flow === 8);
  assert.equal(await button("保存默认团队").isDisabled(), flow === 8);
  if (flow === 9) {
    await team.getByRole("spinbutton").fill("7");
    await button("保存默认团队").click();
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem("myharness.team.default")!)), solo);
  } else await button("取消").click();

  await page.getByTitle("新建房间").click();
  await page.getByRole("textbox", { name: "房间名称" }).fill("Team test");
  await button("创建房间").click();
  await editor.waitFor();
  await page.waitForURL(url => url.searchParams.has("room"));
  const roomId = new URL(page.url()).searchParams.get("room");
  const saved = async () => {
    const snapshot = await fetch(url + "/api/rooms/" + roomId + "?includeDiff=false");
    assert.equal(snapshot.status, 200);
    return (await snapshot.json()).taskState.team;
  };
  assert.deepEqual(await saved(), flow === 9 ? solo : undefined);
  if (flow === 9) {
    const neonRoleId = await role("neon");
    await page.reload();
    await editor.waitFor();
    await button("团队配置").click();
    assert.equal(await reception.inputValue(), "");
    assert(await reception.locator(`option[value="${astraRoleId}"]`).evaluate(option => (option as HTMLOptionElement).disabled));
    await reception.selectOption(neonRoleId);
    await button("保存团队").click();
    await team.waitFor({ state: "hidden" });
    assert.deepEqual(await saved(), { ...solo, neonRoleId });
    await page.reload();
    await editor.waitFor();
    await button("团队配置").click();
    assert.equal(await reception.inputValue(), neonRoleId);
    await reception.selectOption("");
    await button("保存团队").click();
    await team.waitFor({ state: "hidden" });
    assert.deepEqual(await saved(), solo);

    const name = "A".repeat(31) + "😀";
    const input = page.getByRole("textbox", { name: "我的显示名称" });
    await button("个人资料").click();
    await input.fill(name + "x");
    assert.equal(await input.inputValue(), name);
    await button("保存资料").click();
    await page.reload();
    await button("个人资料").click();
    assert.equal(await input.inputValue(), name);
    await button("取消").click();
    await verifyWorkerHistory(page, roomId!, astraRoleId);
  }
  assert.deepEqual(errors, []);
}

const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-team-editor-")));
const repo = join(root, "project");
const previous = process.env.MYHARNESS_FLOW_VERSION;
let browser: Awaited<ReturnType<typeof launchTestBrowser>> | undefined;
try {
  browser = await launchTestBrowser();
  const run = promisify(execFile);
  await run("git", ["init", "--initial-branch=main", "--template=", repo]);
  await run("git", ["-C", repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "initial"]);
  for (const flow of [9, 8] as const) {
    process.env.MYHARNESS_FLOW_VERSION = String(flow);
    const daemon = await startDaemon(join(root, "v" + flow), 0);
    try {
      const proxy = { target: daemon.url, changeOrigin: true, headers: { origin: daemon.url } };
      const server = await preview({ root: fileURLToPath(web), configFile: false,
        preview: { host: "127.0.0.1", port: 0, proxy: { "/api": proxy, "/ws": { ...proxy, ws: true } } } });
      try {
        const page = await browser.newPage();
        await verify(page, flow, repo, daemon.url, server.resolvedUrls.local[0]);
        await page.close();
      } finally { await server.close(); }
    } finally { await daemon.close(); }
  }
  console.log("PASS V9 Astra-only defaults, dual leads and back, Unicode name, versioned worker history, V8 Neon requirement");
} finally {
  await browser?.close();
  if (previous === undefined) delete process.env.MYHARNESS_FLOW_VERSION;
  else process.env.MYHARNESS_FLOW_VERSION = previous;
  await rm(root, { recursive: true, force: true });
}
