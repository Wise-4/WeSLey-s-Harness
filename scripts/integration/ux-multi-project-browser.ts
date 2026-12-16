import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { launchTestBrowser } from "./fixtures/test-browser.js";

const webRequire = createRequire(new URL("../../packages/web/package.json", import.meta.url));
const { preview } = await import(webRequire.resolve("vite"));

const firstRoot = "/tmp/work/parent-a/console";
const secondRoot = "/tmp/work/parent-b/console";
const projects = [
  { repoRoot: firstRoot, name: "console", defaultBranch: "main", createdAt: 1, position: 0 },
  { repoRoot: secondRoot, name: "api", defaultBranch: "main", createdAt: 2, position: 1 },
];
const workspaces = [
  { id: "ws-a", name: "console", repoRoot: firstRoot, defaultBranch: "main", createdAt: 1, projects },
  { id: "ws-b", name: "console", repoRoot: secondRoot, defaultBranch: "main", createdAt: 2,
    projects: [{ repoRoot: secondRoot, name: "console", defaultBranch: "main", createdAt: 2, position: 0 }] },
];
const room = { id: "room-a", workspaceId: "ws-a", projectRoot: secondRoot, title: "跨项目会话", status: "idle",
  createdAt: 1, updatedAt: 1, archivedAt: null,
  taskState: { roomId: "room-a", mandateEpoch: 0, inboxGroup: "idle", team: { astraRoleId: "astra", subagentRoleIds: [], maxConcurrency: 4 } } };

const server = await preview({
  root: fileURLToPath(new URL("../../packages/web", import.meta.url)),
  configFile: false, preview: { host: "127.0.0.1", port: 0 },
});
const browser = await launchTestBrowser();
try {
  const page = await browser.newPage();
  await page.route("**/api/**", async (route: any) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (path === "/api/workspaces") return route.fulfill({ json: workspaces });
    if (path === "/api/roles") return route.fulfill({ json: [{ id: "astra", handle: "astra", displayName: "Astra", defaultAccess: "code" }] });
    if (path === "/api/roles/presets") return route.fulfill({ json: [] });
    if (path === "/api/workspaces/ws-a/rooms") return route.fulfill({ json: [room] });
    if (path === "/api/workspaces/ws-a/room-search") return route.fulfill({ json: { hits: [] } });
    if (path === "/api/rooms/room-a") return route.fulfill({ json: { ...room, events: [], sessions: [], liveTurns: [], queue: [],
      projects, projectRoot: secondRoot, streamSeq: 1 } });
    if (path === "/api/memory/candidates") return route.fulfill({ json: { candidates: [], semantic: "off" } });
    return route.fulfill({ status: 404, json: { error: "fixture" } });
  });
  await page.goto(server.resolvedUrls!.local[0], { waitUntil: "domcontentloaded" });
  const picker = page.getByRole("button", { name: "选择工作区" });
  await picker.waitFor();
  await picker.click();
  const menu = page.getByRole("menu", { name: "工作区选择" });
  await menu.waitFor();
  const entries = await menu.locator(".harness-navigation-item").allTextContents();
  assert.equal(entries.filter((text) => text.includes("console")).length, 2);
  assert.equal(entries.some((text) => text.includes(firstRoot)), true, "same-name workspace shows first canonical path");
  assert.equal(entries.some((text) => text.includes(secondRoot)), true, "same-name workspace shows second canonical path");
  await menu.locator(".harness-navigation-item", { hasText: firstRoot }).click();
  const roomRow = page.locator(".harness-room-link").filter({ hasText: "跨项目会话" });
  await roomRow.waitFor();
  assert.match(await roomRow.getAttribute("aria-label") ?? "", /api/u, "room row names its bound project");
  await roomRow.click();
  const projectLabel = page.locator("code[aria-label='项目 api']");
  await projectLabel.waitFor();
  assert.match(await projectLabel.textContent() ?? "", /api/u);

  await picker.click();
  await menu.getByRole("searchbox").fill("parent-a");
  assert.equal(await menu.getByRole("menuitemradio").count(),1);
  await menu.getByRole("menuitem",{name:"管理",exact:true}).click();
  await menu.getByRole("menuitem", { name: "移除工作区 console", exact: true }).click();
  const deleteDialog = page.getByRole("dialog");
  await deleteDialog.waitFor();
  assert.match(await deleteDialog.textContent() ?? "", /不会删除本地项目目录/u);
  await deleteDialog.getByRole("button", { name: "取消" }).click();

  await picker.click();
  await page.getByRole("menuitem", { name: "添加工作区", exact: true }).click();
  const createDialog = page.getByRole("dialog");
  await createDialog.waitFor();
  assert.match(await createDialog.textContent() ?? "", /复用已注册项目/u);
  assert.match(await createDialog.textContent() ?? "", new RegExp(firstRoot.replaceAll("/", "\\/"), "u"));
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    const fits = await createDialog.evaluate((element) => element.scrollWidth <= element.clientWidth + 1);
    assert.equal(fits, true, `workspace dialog fits ${width}px without horizontal overflow`);
  }
  const checkbox = createDialog.getByRole("checkbox").first();
  await checkbox.check();
  assert.equal(await createDialog.getByRole("radio", { name: "设为主项目 console" }).isChecked(), true,
    "first selected project becomes primary");
  await page.goto(server.resolvedUrls!.local[0] + "?workspace=missing-workspace", { waitUntil: "domcontentloaded" });
  await page.getByRole("heading", { name: "工作区不可用" }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("workspace"), "missing-workspace");
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByRole("heading", { name: "工作区不可用" }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("workspace"), "missing-workspace", "missing workspace URL survives reload");
  console.log("Multi-project browser: same-name workspace paths, room project source, delete confirmation and primary selector passed.");
} finally {
  await browser.close();
  await server.close();
}
