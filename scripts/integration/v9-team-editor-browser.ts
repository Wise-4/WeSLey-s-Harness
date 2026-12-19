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
import type { OperatorState, TeamConfig, WorkerExecutionSnapshot } from "../../packages/shared/src/index.js";
import { launchTestBrowser } from "./fixtures/test-browser.js";

const web = new URL("../../packages/web/", import.meta.url);
const { preview } = await import(createRequire(new URL("package.json", web)).resolve("vite"));

async function verifyWorkerHistory(page: Page, roomId: string, roleId: string) {
  // Controlled historical snapshots in this test's isolated SQLite database.
  const store = new Store(join(root, "v9", "data.sqlite"));
  const model = "observed-" + "v".repeat(54);
  try {
    const room = store.rooms.getRoom(roomId)!;
    const execution: WorkerExecutionSnapshot = { host: "codex", executable: "node", adapter: "@agentclientprotocol/codex-acp",
      adapterVersion: "2.13.0", model, effort: "high", speed: false, profileVersion: 2, taskKind: "implementation", sessionMode: "new" };
    store.workers.startWorkerAttempt(room, roleId, { nodeId: "legacy", turnId: "legacy", startedAt: 1 });
    store.workers.finishWorkerAttempt("legacy", "completed", 10);
    store.workers.startWorkerAttempt(room, roleId, { nodeId: "fix", turnId: "first", startedAt: 2 });
    store.workers.recordWorkerExecution("first", execution);
    store.workers.finishWorkerAttempt("first", "timeout", 20);
    store.workers.startWorkerAttempt(room, roleId, { nodeId: "fix", turnId: "retry", startedAt: 3, reworkOf: "legacy" });
    store.workers.recordWorkerExecution("retry", execution);
    store.workers.finishWorkerAttempt("retry", "completed", 30);
    store.workers.recordWorkerConflict(roomId, "fix");
    store.workers.recordWorkerTest("retry", { tree: "verified", command: { command: "test", args: [] }, exitCode: 0, timedOut: false });
    store.workers.startWorkerAttempt(room, roleId, { nodeId: "review", turnId: "review", startedAt: 4 });
    store.workers.recordWorkerExecution("review", { ...execution, model: "review-model", profileVersion: 3, taskKind: "review", speed: null });
    store.workers.finishWorkerAttempt("review", "completed", 40);
    store.workers.recordWorkerTest("review", { tree: "unverified", command: { command: "test", args: [] }, exitCode: 1, timedOut: true });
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
  const history = dialog.locator(".mh-worker-groups");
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

async function verify(page: Page, repoRoot: string, url: string, origin: string): Promise<TeamConfig> {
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
  const neonRoleId = await role("neon");
  const solo = { astraRoleId, maxConcurrency: 7, subagentRoleIds: [] };
  const errors: string[] = [];
  page.setDefaultTimeout(10_000);
  page.on("pageerror", error => errors.push(error.message));
  page.on("response", response => {
    if (response.status() >= 400 && response.url().includes("/api/")) errors.push(response.url() + " " + response.status());
  });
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
  assert.equal(await reception.evaluate(element => (element as HTMLSelectElement).required), false);
  assert.equal(await button("保存默认团队").isDisabled(), false);
  await team.getByRole("spinbutton").fill("7");
  await button("保存默认团队").click();
  await team.waitFor({ state: "hidden" });
  const operatorState = async () => {
    const response = await fetch(url + "/api/operator-state");
    assert.equal(response.status, 200);
    return await response.json() as OperatorState;
  };
  const savedDefault = await operatorState();
  assert.deepEqual(savedDefault.defaultTeam, solo);
  assert.equal(savedDefault.teamRevision, 1);
  assert.equal(await page.evaluate(() => localStorage.getItem("myharness.team.default")), null);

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
  assert.deepEqual(await saved(), solo);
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
  assert.deepEqual(errors, []);
  return solo;
}

async function verifyDefaultTeamConflict(first: Page, second: Page, url: string, origin: string) {
  const response = await fetch(url + "/api/workspaces");
  assert.equal(response.status, 200);
  const workspaceId = ((await response.json()) as Array<{ id: string }>)[0]!.id;
  const assertState = async (revision: number, maxConcurrency: number) => {
    const stateResponse = await fetch(url + "/api/operator-state");
    assert.equal(stateResponse.status, 200);
    const state = await stateResponse.json() as OperatorState;
    assert.equal(state.teamRevision, revision);
    assert.equal(state.defaultTeam?.maxConcurrency, maxConcurrency);
  };
  const open = async (page: Page) => {
    await page.goto(origin + "?workspace=" + workspaceId);
    await page.getByText("Team fixture", { exact: true }).first().waitFor();
    await page.getByRole("button", { name: "团队配置", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "团队配置" });
    await dialog.waitFor();
    await dialog.getByRole("button", { name: "新房间默认", exact: true }).click();
    await dialog.getByRole("spinbutton").waitFor();
    return dialog;
  };
  await assertState(1, 7);
  const firstTeam = await open(first);
  const firstInput = firstTeam.getByRole("spinbutton");
  assert.equal(await firstInput.inputValue(), "7");
  await firstInput.fill("5");
  const secondTeam = await open(second);
  await secondTeam.getByRole("spinbutton").fill("9");
  await second.getByRole("button", { name: "保存默认团队", exact: true }).click();
  await secondTeam.waitFor({ state: "hidden" });
  await assertState(2, 9);
  const conflict = firstTeam.getByRole("alert").filter({ hasText: "远端团队配置已更新" });
  await conflict.waitFor();
  assert.equal(await firstInput.inputValue(), "5");
  assert(await first.getByRole("button", { name: "保存默认团队", exact: true }).isDisabled());
  await firstTeam.getByRole("button", { name: "重新载入远端", exact: true }).click();
  await first.waitForFunction(() => document.querySelector<HTMLInputElement>('dialog[open] input[name="maxConcurrency"]')?.value === "9");
  assert.equal(await conflict.count(), 0);
  assert.equal(await first.getByRole("button", { name: "保存默认团队", exact: true }).isDisabled(), false);

  const cleanSecond = await open(second);
  await cleanSecond.getByRole("spinbutton").fill("7");
  await second.getByRole("button", { name: "保存默认团队", exact: true }).click();
  await cleanSecond.waitFor({ state: "hidden" });
  await assertState(3, 7);
  await first.waitForFunction(() => document.querySelector<HTMLInputElement>('dialog[open] input[name="maxConcurrency"]')?.value === "7");
  await firstTeam.waitFor();
  assert.equal(await firstTeam.getByRole("alert").count(), 0);

  await firstInput.fill("5");
  const overwriteSecond = await open(second);
  await overwriteSecond.getByRole("spinbutton").fill("8");
  await second.getByRole("button", { name: "保存默认团队", exact: true }).click();
  await overwriteSecond.waitFor({ state: "hidden" });
  await assertState(4, 8);
  await conflict.waitFor();
  assert.equal(await firstInput.inputValue(), "5");
  await firstTeam.getByRole("button", { name: "确认覆盖并保存", exact: true }).click();
  await firstTeam.waitFor({ state: "hidden" });
  await assertState(5, 5);
}

const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-team-editor-")));
const repo = join(root, "project");
let browser: Awaited<ReturnType<typeof launchTestBrowser>> | undefined;
try {
  browser = await launchTestBrowser();
  const run = promisify(execFile);
  await run("git", ["init", "--initial-branch=main", "--template=", repo]);
  await run("git", ["-C", repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "initial"]);
  const dataDir = join(root, "v9");
  let solo: TeamConfig | undefined;
  const daemon = await startDaemon(dataDir, 0);
  try {
    const proxy = { target: daemon.url, changeOrigin: true, headers: { origin: daemon.url } };
    const server = await preview({ root: fileURLToPath(web), configFile: false,
      preview: { host: "127.0.0.1", port: 0, proxy: { "/api": proxy, "/ws": { ...proxy, ws: true } } } });
    try {
      const page = await browser.newPage();
      solo = await verify(page, repo, daemon.url, server.resolvedUrls.local[0]);
      await page.close();
    } finally { await server.close(); }
  } finally { await daemon.close(); }
  const reopened = await startDaemon(dataDir, 0);
  try {
    const response = await fetch(reopened.url + "/api/operator-state");
    assert.equal(response.status, 200);
    const state = await response.json() as OperatorState;
    assert.deepEqual(state.defaultTeam, solo);
    assert.equal(state.teamRevision, 1);
    const proxy = { target: reopened.url, changeOrigin: true, headers: { origin: reopened.url } };
    const server = await preview({ root: fileURLToPath(web), configFile: false,
      preview: { host: "127.0.0.1", port: 0, proxy: { "/api": proxy, "/ws": { ...proxy, ws: true } } } });
    try {
      const context = await browser.newContext();
      try {
        const first = await context.newPage();
        const second = await context.newPage();
        await verifyDefaultTeamConflict(first, second, reopened.url, server.resolvedUrls.local[0]);
      } finally { await context.close(); }
    } finally { await server.close(); }
  } finally { await reopened.close(); }
  console.log("PASS V9 Astra-only defaults, dual leads and back, Unicode name, versioned worker history");
} finally {
  await browser?.close();
  await rm(root, { recursive: true, force: true });
}
