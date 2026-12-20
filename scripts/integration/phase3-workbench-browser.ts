import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { RoomDetail } from "../../packages/web/src/shared/types.js";
import { openWorkbench } from "./fixtures/workbench.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const { root, git, initial, ws, api, page, base, errors, mutation, reads, close } = await openWorkbench();
try {
  // Use the existing ACP peer to create a real failed artifact and an independently rechecked candidate.
  const peer = fileURLToPath(new URL("acceptance-checklist.ts", import.meta.url));
  const register = (handle: string, displayName: string, mode: string) => api<{id:string}>("/roles", {
    handle, displayName, rolePrompt: "Acceptance test peer", acpCommand: process.execPath,
    acpArgs: ["--import", import.meta.resolve("tsx"), peer, "--acceptance-fixture", mode, root],
  });
  const astra = await register("astra", "Astra", "astra");
  const reviewer = await register("neon", "Neon", "reviewer");
  const room = await api<{id:string}>("/workspaces/" + ws.id + "/rooms", { title: "离线下载文件缺列" });
  const path = "/rooms/" + room.id;
  await api(path, { team: { astraRoleId: astra.id, neonRoleId: reviewer.id,
    subagentRoleIds: [reviewer.id], maxConcurrency: 3 } }, 200, "PATCH");
  const read = () => api<RoomDetail>(path + "?includeDiff=false");
  // A real scroll offset needs enough history. Direct questions don't create any acceptance evidence.
  for (const field of ["id", "name", "status", "列顺序", "空值", "编码", "文件名", "分隔符"]) {
    await api(path + "/messages", { text: "@astra 确认导出的" + field + "，只读讨论。" }, 202);
    const deadline = Date.now() + 15_000;
    while ((await read()).hasActiveJob) {
      assert(Date.now() < deadline, "direct history timed out");
      await delay(80);
    }
  }
  await api(path + "/messages", { text: "修复导出，核实 CSV 里有 id、name 和 status 三列，暂不推送。", mode: "work" }, 202);
  const until = Date.now() + 65_000;
  let done = await read();
  while (!done.taskState.finalCommitSha || done.hasActiveJob || done.taskState.organization?.phase !== "done") {
    assert(Date.now() < until && !["paused","needs_check"].includes(done.status), done.taskState.pauseReason ?? done.status);
    await delay(150);
    done = await read();
  }
  const checks = done.events.filter(e => e.kind === "test_result");
  assert.equal(checks.length, 2);
  const trees = checks.map(e => (e.payload as { tree: string }).tree);
  assert.notEqual(trees[0], trees[1]);
  const before = await git("show", trees[0] + ":export.csv");
  const after = await git("show", trees[1] + ":export.csv");
  assert.equal(before.split("\n")[0], "id,name");
  assert.equal(after.split("\n")[0], "id,name,status");
  const view = done.mainlineView?.acceptance;
  assert(view && view.candidate && view.candidate === trees[1] && view.summary.localPassed === 2 && view.summary.localTotal === 2);
  assert.equal(view.rows.find(item => item.stage === "prod")?.status, "pending");
  assert.equal(view.rows.find(item => item.stage === "staging")?.status, "shelved");
  const source = done.taskState.taskSourceEventId!;
  const csv = path + "/acceptance-file?" + new URLSearchParams({
    taskSourceEventId: String(source), revision: String(view.revision), candidate: view.candidate, path: "export.csv",
  });
  console.log("real candidates", checks.map((e,i)=>[e.id, trees[i], (e.payload as { code:number }).code]), "files", done.taskState.organization?.evidence?.files);
  type Sample = { current: { eventId: number; text: string; tree: string }; previous?: { eventId: number; text: string; tree: string } };
  await api(csv.replace("export.csv", "check.mjs"), undefined, 403);
  const bounded = await api<Sample>(csv);
  assert.equal(bounded.current.tree, trees[1]);
  assert.equal(bounded.current.eventId, checks[1]!.id);
  assert.equal(bounded.current.text, after + "\n");
  assert(bounded.previous, "previous verification should be available");
  assert.equal(bounded.previous.tree, trees[0]);
  assert.equal(bounded.previous.eventId, checks[0]!.id);
  assert.equal(bounded.previous.text, before + "\n");
  await api(csv.replace(view.candidate, trees[0]!), undefined, 409);
  assert(done.taskState.worktreePath);
  const file = join(done.taskState.worktreePath, "export.csv");
  const present = await readFile(file, "utf8");
  try {
    await writeFile(file, "unverified,bytes\n");
    const drift = await api<Sample>(csv);
    assert.deepEqual(drift, bounded, "preview must read the verified bytes, not the edited checkout");
  } finally {
    await writeFile(file, present);
  }
  const url = base + room.id;
  const capture = async (name: string) => {
    const output = process.env.MYHARNESS_WORKBENCH_PREVIEW;
    if (!output) return;
    await mkdir(output, { recursive: true });
    await page.screenshot({ path: join(output, name + ".png"), animations: "disabled" });
  };
  await page.goto(url);
  const editor = page.getByRole("textbox", { name: "发消息" });
  await editor.waitFor();
  const toggle = page.getByRole("button", { name: "打开交付验收", exact: true });
  const delivery = page.getByRole("dialog", { name: "交付验收" });
  const scroll = page.locator(".mh-timeline-scroll");
  await toggle.waitFor();
  assert.equal(await delivery.count(), 0);
  assert.deepEqual(reads, [], "conversation must not read file data");
  const inlineFile = page.getByRole("button", { name: /export\.csv.*核对交付/u });
  await inlineFile.waitFor();
  await capture("conversation");
  const draft = "这轮只在本地，保留这条未发送的草稿。";
  await editor.fill(draft);
  const saved = await editor.elementHandle();
  await scroll.evaluate(node => { node.scrollTop = Math.round(node.scrollHeight / 3); });
  await page.waitForTimeout(180);
  const offset = await scroll.evaluate(node => node.scrollTop);
  assert(offset > 50 && (await scroll.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)) > 50);
  await toggle.click();
  await delivery.waitFor();
  await delivery.getByText("alpha", { exact: true }).first().waitFor();
  const body = await delivery.innerText();
  assert.match(body, /预发布/);
  assert.match(body, /生产/);
  assert.match(body, /待验/);
  assert.match(body, /搁置/);
  assert.match(body, /status/);
  assert.match(body, /export\.csv/);
  assert(!body.includes("全部通过"), "local verification cannot stand in for remote verification");
  assert.deepEqual([...new Set(reads)], ["export.csv"]);
  await capture("delivery");
  const versions = delivery.getByRole("group", { name: "文件版本" });
  const grid = delivery.getByRole("table");
  const downloadCsv = async (label: string, expected: string) => {
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      delivery.getByRole("button", { name: label }).click(),
    ]);
    assert.match(download.suggestedFilename(), /\.csv$/iu);
    assert.equal(await readFile(await download.path(), "utf8"), expected);
  };
  assert.match(await grid.innerText(), /\bok\b/u);
  assert.match(body, /新增列\s*status/u);
  await downloadCsv("下载本次版本 export.csv", bounded.current.text);
  await versions.getByRole("button", { name: /上次/u }).click();
  await delivery.getByText(/历史版本，仅用于对照/u).waitFor();
  assert.doesNotMatch(await grid.innerText(), /\bok\b/u);
  assert.match(await grid.innerText(), /alpha/u);
  await downloadCsv("下载历史版本 export.csv", bounded.previous.text);
  await capture("delivery-previous");
  await versions.getByRole("button", { name: /本次/u }).click();
  assert.match(await grid.innerText(), /\bok\b/u);
  assert.equal(reads.length, 1, "switching between the two known versions does not re-read them");
  const within = () => delivery.evaluate(el => el.contains(document.activeElement));
  await page.keyboard.press("Tab");
  assert(await within(), "keyboard focus must stay inside the open dialog");
  await page.keyboard.press("Escape");
  await delivery.waitFor({ state: "hidden" });
  assert(await toggle.evaluate(el => document.activeElement === el), "return focus to the entry control");
  assert(await saved?.evaluate(el => el.isConnected), "view switching cannot remount the draft editor");
  assert((await editor.innerText()).includes(draft));
  assert(Math.abs((await scroll.evaluate(node => node.scrollTop)) - offset) <= 2, "view switching shifted the reading position");
  await inlineFile.click();
  await delivery.getByText("alpha", { exact: true }).first().waitFor();
  await delivery.getByRole("button", { name: "追问本轮" }).click();
  await delivery.waitFor({ state: "hidden" });
  assert((await editor.innerText()).includes(draft));
  assert(await editor.evaluate(el => el.contains(document.activeElement)));
  await page.evaluate(() => localStorage.setItem("myharness.theme", "dark"));
  await page.reload();
  await editor.waitFor();
  assert.equal(await delivery.count(), 0);
  await page.setViewportSize({ width: 1280, height: 800 });
  await toggle.click();
  await delivery.getByText("alpha", { exact: true }).first().waitFor();
  const currentGrid = await grid.boundingBox();
  assert(currentGrid && currentGrid.y > 0 && currentGrid.y + currentGrid.height <= 800,
    "the entire sample table must be visible without scrolling at 1280x800");
  await capture("delivery-dark");
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.waitForTimeout(100);
    assert(await delivery.evaluate(el => el.scrollWidth <= el.clientWidth + 1), "overflow: " + width);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  }
  await capture("delivery-narrow");
  await page.keyboard.press("Escape");
  await delivery.waitFor({ state: "hidden" });
  assert(await toggle.isVisible());
  assert.deepEqual(errors, []);
  assert.deepEqual(mutation, [], "a view switch or preview should not start work");
  assert.equal((await read()).taskState.finalCommitSha, done.taskState.finalCommitSha);
  console.log("PASS Phase 3 conversation, immutable delivery and actual CSV under dark, light, narrow views");
  assert.equal(await git("rev-parse", "HEAD"), initial);
  assert.equal(await git("status", "--porcelain"), "");

  // A historical source is a reading position, not a receipt for a future reply.
  await page.setViewportSize({width: 1440, height: 900});
  const readCursor = async () => (await api<{readActivity: Record<string, number>}>("/operator-state")).readActivity[room.id] ?? 0;
  const checkpoint = await readCursor();
  assert(checkpoint > 0);
  await toggle.click();
  await delivery.getByRole("button", { name: "上次来源 #" + bounded.previous.eventId }).click();
  const latest = page.getByRole("button", { name: "滚动到底部", exact: true });
  await latest.waitFor();
  await api(path + "/messages", { text: "@astra 只读说明本地检查的范围。" }, 202);
  const afterJump = Date.now() + 15_000;
  let replyId = 0;
  while (!replyId) {
    const state = await read();
    const answer = state.events.findLast(e => e.kind === "agent_message" && e.id > done.events.at(-1)!.id);
    if (answer && !state.hasActiveJob) replyId = answer.id;
    assert(Date.now() < afterJump, "missing follow-up reply");
    await delay(80);
  }
  await page.waitForTimeout(300);
  assert.equal(await readCursor(), checkpoint, "viewing an old verification cannot mark new replies read");
  await latest.click();
  while ((await readCursor()) < replyId) {
    assert(Date.now() < afterJump, "jumping to latest did not resume read receipts");
    await delay(80);
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(mutation, []);

  // Only now explicitly merge and prune inside the disposable fixture repository.
  const preview = await api<{defaultHead: string; taskHead: string; targetVersion?: number}>(path + "/delivery/preflight");
  assert.equal(preview.defaultHead, initial);
  assert.equal(preview.taskHead, done.taskState.finalCommitSha);
  await api(path + "/delivery/merge", { expectedDefaultHead: initial, expectedTaskHead: preview.taskHead,
    expectedTargetVersion: preview.targetVersion }, 200);
  await api("/workspaces/" + ws.id + "/worktrees/prune", {}, 200);
  const cleaned = await read();
  assert.equal(cleaned.taskState.worktreePath, undefined, "the task checkout was pruned");
  assert.equal(cleaned.taskState.deliveredTaskSha, preview.taskHead);
  assert.deepEqual(await api(csv), bounded, "merged Git evidence survives managed cleanup");
} finally {
  await close();
}
