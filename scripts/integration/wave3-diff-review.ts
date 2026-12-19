import { auditResult, roster, taskRequest, turnTools } from "./fixtures/engineering.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk/unstable";
import { checkProtectedCommitRange } from "../../packages/server/src/git/git-guard.js";
import type { DeliveryPreview, DiffReviewNote, DiffSourceResult } from "../../packages/shared/src/index.js";
import type { RoomDetail } from "../../packages/web/src/shared/types.js";

const flag = "--wave3-diff-review-fixture";
const run = promisify(execFile);
const filename = "answer.ts";
const original = "export const answer = 1;\nexport const limit = 1;\n";
const first = "export const answer = 2;\nexport const limit = 2;\n";
const fixed = "export const answer = 3;\nexport const limit = 2;\n";
const fixNote = "请把 answer 改为 3";
const clarification = "保留 limit，验证已修改的 answer。";
const limitNote = "请检查 limit 上限";
const noChangeNote = "复核 limit 后保留原值";
const secondTask = "Prepare another review from the delivered revision";
const rewrittenNote = "核对原交办提交的归属";
const legacyNote = "先前保留的批注草稿";

async function peer(role: string) {
  const sessionId = randomUUID();
  let cwd: string;
  let endpoint: string;
  let mode = "readonly";
  await agent().onRequest(methods.agent.initialize, ({ params }) => ({
    protocolVersion: params.protocolVersion, agentCapabilities: { mcpCapabilities: { http: true } },
  })).onRequest(methods.agent.session.new, ({ params }) => {
    cwd = params.cwd;
    const server = params.mcpServers[0];
    assert(server && "url" in server);
    endpoint = server.url;
    return { sessionId, modes: { currentModeId: mode, availableModes: [{ id: "readonly", name: "Read only" }, { id: "edit", name: "Edit" }] } };
  }).onRequest(methods.agent.session.setMode, ({ params }) => {
    mode = params.modeId;
    return {};
  }).onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const { tools, call } = await turnTools(endpoint);
    const target = join(cwd, filename);
    const content = await readFile(target, "utf8");
    const prompt = params.prompt.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
    const request = taskRequest(prompt);
    const baseline = request.includes(secondTask) ? fixed : original;
    if (tools.includes("begin_engineering")) {
      assert.equal(role, "astra");
      const remediation = request.includes(fixNote) || request.includes(rewrittenNote) || request.includes(noChangeNote);
      if (remediation) {
        assert.equal(content, request.includes(noChangeNote) ? fixed : first);
      } else {
        assert.equal(content, baseline);
        assert(!request.includes(fixNote));
      }
      const { neonRoleId } = roster(prompt);
      await call("begin_engineering", { acceptance: [request], reviewerRoleId: neonRoleId });
    } else if (tools.includes("assign_workers")) {
      assert.equal(role, "astra");
      assert.equal(mode, "edit");
      if (request.includes(rewrittenNote)) {
        await run("git", ["-c", "commit.gpgsign=false", "commit", "--amend", "-m", "Rewrite reviewed parent"], { cwd });
      } else if (request.includes(noChangeNote)) {
        assert.equal(content, fixed);
        await run("git", ["-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Document review without changing content"], { cwd });
      } else if (request.includes(fixNote)) {
        assert(prompt.includes(limitNote) && prompt.includes(filename) && prompt.includes("变更后第 1 行") && prompt.includes("变更前第 2 行"));
        if (!prompt.includes(clarification)) {
          assert.equal(content, first);
          await writeFile(target, fixed);
          await new Promise<void>(() => {}); // Steering interrupts this edit after the working file changes.
        }
        assert.equal(content, fixed);
        await run("git", ["-c", "commit.gpgsign=false", "commit", "-m", "Apply requested line change", "--", filename], { cwd });
      } else {
        assert.equal(content, baseline);
        await writeFile(target, first);
      }
      await call("report", { summary: "Fixture validation", test: { command: "git", args: ["diff", "--check"] } });
    } else if (tools.includes("submit_audit")) {
      assert.equal(role, "neon");
      assert(content === first || content === fixed);
      await call("submit_audit", auditResult(prompt, "Verified the fixture"));
    } else if (tools.includes("accept_result")) {
      assert.equal(role, "astra");
      await call("accept_result", { summary: "Verified the fixture" });
    } else assert.fail("Unexpected fixture stage");
    await client.notify(methods.client.session.update, { sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Finished fixture stage" } } });
    return { stopReason: "end_turn" };
  }).connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)).closed;
}

async function verify() {
  const { startDaemon } = await import("../../packages/server/src/index.js");
  const { launchTestBrowser } = await import("./fixtures/test-browser.js");
  const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-wave3-diff-review-")));
  const data = join(root, "state");
  const repo = join(root, "repo");
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  const git = async (cwd: string, ...args: string[]) => (await run("git", args, { cwd, windowsHide: true })).stdout.trimEnd();
  function request(path: string, method: string, body?: unknown) {
    return fetch(daemon!.url + "/api" + path, { method, signal: AbortSignal.timeout(10_000),
      headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  }
  async function api<T>(path: string, status = 200, method = "GET", body?: unknown): Promise<T> {
    const response = await request(path, method, body);
    const output = await response.text();
    assert.equal(response.status, status, `${method} ${path}: ${output}`);
    return JSON.parse(output) as T;
  }
  const notes = async (path: string) => (await api<{ notes: DiffReviewNote[] }>(path + "/diff-review")).notes;
  const taskDiff = async (path: string) => {
    const diff = await api<DiffSourceResult>(path + "/diffs?source=task");
    assert(diff.review);
    return diff.review;
  };
  async function complete(path: string, except?: string) {
    const deadline = Date.now() + 60_000;
    for (;;) {
      const room = await api<RoomDetail>(path);
      const head = room.taskState.finalCommitSha;
      if (room.status === "idle" && !room.hasActiveJob && head && head !== except) return room;
      assert(Date.now() < deadline && !["paused", "awaiting_approval", "needs_check"].includes(room.status), JSON.stringify(room.taskState));
      await delay(150);
    }
  }

  try {
    await mkdir(repo);
    await git(repo, "init", "--initial-branch=main", "--template=");
    await git(repo, "config", "user.name", "Diff review fixture");
    await git(repo, "config", "user.email", "fixture@example.invalid");
    await writeFile(join(repo, filename), original);
    await git(repo, "add", filename);
    await git(repo, "-c", "commit.gpgsign=false", "commit", "-m", "Base");
    const initialHead = await git(repo, "rev-parse", "HEAD");
    const localName = "retired-local-config.txt";
    await writeFile(join(repo, localName), "old fixture version");
    await git(repo, "add", localName);
    await git(repo, "-c", "commit.gpgsign=false", "commit", "-m", "Historical fixture file");
    await git(repo, "rm", localName);
    await git(repo, "-c", "commit.gpgsign=false", "commit", "-m", "Retire fixture file");
    const main = await git(repo, "rev-parse", "HEAD");
    daemon = await startDaemon(data, 0);
    const { id: workspace } = await api<{ id: string }>("/workspaces", 201, "POST", { name: "Diff review fixture", repoRoot: repo });
    await api("/workspaces/" + workspace, 200, "PATCH", { symlinkFiles: [localName] });
    const roles: Record<string, string> = {};
    for (const handle of ["neon", "astra"]) {
      roles[handle] = (await api<{ id: string }>("/roles", 201, "POST", { handle, displayName: handle, rolePrompt: "", acpCommand: process.execPath,
        acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), flag, handle] })).id;
    }
    async function makeRoom(title: string) {
      const room = await api<{ id: string }>(`/workspaces/${workspace}/rooms`, 201, "POST", { title });
      await api("/rooms/" + room.id, 200, "PATCH", { team: {
        neonRoleId: roles.neon, astraRoleId: roles.astra, subagentRoleIds: [], maxConcurrency: 2,
      } });
      return room;
    }
    const { id: roomId } = await makeRoom("Review fixture");
    const { id: otherId } = await makeRoom("Other room");
    const path = `/rooms/${roomId}`;
    const other = `/rooms/${otherId}`;
    const endpoint = path + "/diff-review";
    const dispatch = endpoint + "/dispatch";
    await api(path + "/messages", 202, "POST", { text: "Prepare first revision", mode: "work" });
    const opening = (await complete(path)).taskState;
    const { finalCommitSha: firstHead, taskBranch, worktreePath: cwd } = opening;
    assert(firstHead && taskBranch && cwd);
    // Both endpoints lack the now-protected file. The intervening history still contains it.
    await assert.rejects(checkProtectedCommitRange(cwd, initialHead, main), /protected workspace file/u);
    const firstVersion = await taskDiff(path);
    assert.equal(firstVersion.head, firstHead);
    assert.equal(firstVersion.dispatchable, true);
    const { review } = await api<DiffSourceResult>(path + "/diffs?source=working_tree");
    assert.equal(review, undefined);

    const target = { path: filename, side: "before", line: 2, code: "client payload is ignored" };
    const input = { version: firstVersion.id, anchor: target, body: limitNote };
    await api(endpoint, 400, "POST", { ...input, anchor: { ...target, line: 999 } });
    await api(endpoint, 400, "POST", { ...input, anchor: { ...target, path: "../answer.ts" } });
    await api(other + "/diff-review", 409, "POST", input);
    const created = await Promise.all([request(endpoint, "POST", input), request(endpoint, "POST", input)]);
    assert.deepEqual(created.map(({ status }) => status).sort(), [201, 409]);
    const pending = await created.find(({ status }) => status === 201)!.json() as DiffReviewNote;
    assert.equal(pending.anchor.code, "export const limit = 1;");
    await api(other + "/diff-review/" + pending.id, 404, "PATCH", { revision: pending.revision, body: "irrelevant" });
    const deletable = await api<DiffReviewNote>(endpoint, 201, "POST", { ...input, anchor: { ...target, side: "after" } });
    const deletion = endpoint + "/" + deletable.id;
    await api(deletion, 409, "DELETE", { revision: deletable.revision + 1 });
    await api(deletion, 200, "DELETE", { revision: deletable.revision });
    await api(deletion, 404, "DELETE", { revision: deletable.revision });
    const edit = await api<DiffReviewNote>(endpoint + "/" + pending.id, 200, "PATCH", { revision: pending.revision, body: limitNote + "。" });
    await api(endpoint + "/" + pending.id, 409, "PATCH", { revision: pending.revision, body: "stale edit" });
    const obsolete = { version: firstVersion.id, notes: [{ id: edit.id, revision: pending.revision }] };
    await api(dispatch, 409, "POST", obsolete);
    await api(endpoint + "/" + edit.id + "/resolve", 409, "POST", { version: firstVersion.id, revision: edit.revision });

    const selection = { version: firstVersion.id, notes: [{ id: edit.id, revision: edit.revision }] };
    await api(dispatch, 404, "POST", { ...selection, notes: [...selection.notes, { id: deletable.id, revision: deletable.revision }] });
    assert.deepEqual(await notes(path), [edit]);
    await writeFile(join(cwd, filename), first + "// concurrent edit\n");
    assert.notEqual((await taskDiff(path)).id, firstVersion.id);
    await api(dispatch, 409, "POST", selection);
    await api(endpoint, 409, "POST", { ...input, anchor: { ...target, side: "after" } });
    await api(path + "/messages", 409, "POST", { text: "Retry old review draft", reviewTaskHead: firstHead });
    await git(cwd, "add", filename);
    await writeFile(join(cwd, filename), first);
    const stagedVersion = await taskDiff(path);
    assert.notEqual(stagedVersion.id, firstVersion.id);
    assert.equal(stagedVersion.tree, firstVersion.tree);
    assert.equal(stagedVersion.dispatchable, false);
    await api(dispatch, 409, "POST", { ...selection, version: stagedVersion.id });
    await git(cwd, "add", filename);
    assert.equal((await taskDiff(path)).id, firstVersion.id);

    await daemon.close();
    daemon = await startDaemon(data, 0);
    assert.deepEqual(await notes(path), [edit]);
    assert.deepEqual(await notes(other), []);
    const web = new URL("../../packages/web/", import.meta.url);
    const { preview } = await import(createRequire(new URL("package.json", web)).resolve("vite"));
    const daemonUrl = daemon.url;
    const server = await preview({ root: fileURLToPath(web), configFile: false, preview: {
      host: "127.0.0.1", port: 0, proxy: {
        "/api": { target: daemonUrl, changeOrigin: true, bypass: (request: import("node:http").IncomingMessage) => {
          if (request.headers.origin) request.headers.origin = new URL(daemonUrl).origin;
        } },
        "/ws": { target: daemonUrl, changeOrigin: true, ws: true, rewriteWsOrigin: true },
      },
    } });
    let remediationHead: string;
    let fix: DiffReviewNote;
    try {
      const browser = await launchTestBrowser();
      try {
        const page = await browser.newPage({ viewport: { width: 1380, height: 850 } });
        page.setDefaultTimeout(10_000);
        const legacyDraftKey = `myharness.diff-comments.${roomId}`;
        await page.addInitScript(({ key, comment }) => {
          if (!sessionStorage.getItem(key)) sessionStorage.setItem(key, JSON.stringify([comment]));
        }, { key: legacyDraftKey, comment: {
          anchor: { path: filename, side: "after", line: 1, code: "export const answer = 2;" }, body: legacyNote,
        } });
        const errors: Error[] = [];
        page.on("pageerror", (error) => errors.push(error));
        const openRoom = async (id: string) => {
          const url = new URL(server.resolvedUrls.local[0]);
          url.searchParams.set("workspace", workspace);
          url.searchParams.set("room", id);
          await page.goto(url.href);
          const panel = page.getByRole("complementary", { name: "活体工作舞台" });
          const open = page.getByRole("button", { name: "打开工作舞台" });
          await panel.or(open).waitFor().catch(async (cause: unknown) => {
            throw new Error(`Room browser did not load at ${page.url()}\n${await page.locator("body").innerText()}\n${errors.map(error => error.message).join("\n")}`, { cause });
          });
          if (await open.isVisible()) await open.click();
          await panel.getByRole("tab", { name: "变更" }).click();
        };
        await openRoom(roomId);
        const stage = page.getByRole("region", { name: "Diff 审查", exact: true });
        await stage.getByText(limitNote + "。", { exact: true }).waitFor();
        const legacyDrafts = page.getByRole("region", { name: "Diff 批注草稿" });
        assert.equal(await legacyDrafts.count(), 0, "Legacy sessionStorage drafts must not render");
        assert.equal(await page.getByText(legacyNote, { exact: true }).count(), 0);
        await page.evaluate((key) => sessionStorage.removeItem(key), legacyDraftKey);
        const refresh = page.getByRole("button", { name: "刷新 Diff" });
        await writeFile(join(cwd, filename), first + "// edited outside the browser\n");
        await refresh.click();
        await stage.getByText("旧版未交办", { exact: true }).waitFor();
        await writeFile(join(cwd, filename), first);
        await refresh.click();
        await stage.getByRole("button", { name: "交办整改（1）" }).waitFor();
        const gitHeaders = page.getByRole("button", { name: "Git 文件头" });
        const rawPath = page.locator(".mh-inspector-patch").getByText(/^diff --git /u);
        await gitHeaders.waitFor();
        assert.equal(await rawPath.count(), 0);
        await gitHeaders.click();
        await rawPath.first().waitFor();
        await page.getByRole("button", { name: "Split", exact: true }).click();
        await rawPath.first().waitFor();
        await gitHeaders.click();
        assert.equal(await rawPath.count(), 0);
        await page.getByRole("button", { name: "Unified", exact: true }).click();
        await page.getByRole("button", { name: `添加批注 ${filename} 变更后第 1 行` }).click();
        await page.getByRole("textbox", { name: /行内批注/ }).fill(fixNote);
        const saved = page.waitForResponse((response) => response.url().endsWith(endpoint) && response.request().method() === "POST");
        await page.getByRole("button", { name: "保存批注" }).click();
        assert.equal((await saved).status(), 201);
        await stage.getByText(fixNote, { exact: true }).waitFor();
        assert.equal(await page.evaluate((key) => sessionStorage.getItem(key), legacyDraftKey), null,
          "Diff notes must persist only in SQLite");
        const delegate = page.getByRole("button", { name: "交办整改（2）" });
        await delegate.waitFor();
        const before = await notes(path);
        const requestBody = { version: firstVersion.id, notes: before.map(({ id, revision }) => ({ id, revision })) };
        const initialDelivery = await api<DeliveryPreview>(path + "/delivery/preflight");
        assert.equal(initialDelivery.defaultHead, main);
        await api(path + "/delivery/merge", 200, "POST", { expectedDefaultHead: main, expectedTaskHead: firstHead });
        await api(path + "/archive", 200, "POST", {});
        const denied = await api<{ error: string }>(dispatch, 409, "POST", requestBody);
        assert.match(denied.error, /恢复房间/u);
        for (const [method, url, body] of [
          ["POST", endpoint, input],
          ["PATCH", endpoint + "/" + edit.id, { revision: edit.revision, body: "归档后编辑" }],
          ["DELETE", endpoint + "/" + edit.id, { revision: edit.revision }],
          ["POST", endpoint + "/" + edit.id + "/resolve", { version: firstVersion.id, revision: edit.revision }],
        ] as const) {
          assert.match((await api<{ error: string }>(url, 409, method, body)).error, /恢复房间/u);
        }
        assert.deepEqual(await notes(path), before);
        assert.equal((await taskDiff(path)).dispatchable, false);
        const archivedUrl = new URL(page.url());
        archivedUrl.searchParams.set("room", roomId);
        archivedUrl.searchParams.set("archive", "1");
        await page.goto(archivedUrl.href);
        await page.getByRole("tab", { name: "变更" }).click();
        await delegate.waitFor();
        assert(await delegate.isDisabled());
        await stage.getByText("请先点击「恢复房间」后交办整改。").waitFor();
        assert(await page.getByRole("textbox", { name: "发消息" }).isDisabled());
        await page.getByRole("button", { name: "恢复房间", exact: true }).click();
        await api(other + "/diff-review/" + edit.id + "/resolve", 404, "POST", { version: firstVersion.id, revision: edit.revision });
        const sent = page.waitForResponse((response) => response.url().endsWith(dispatch));
        await delegate.click();
        const sentResponse = await sent;
        assert.equal(sentResponse.status(), 202, await sentResponse.text());
        const receipt = await sentResponse.json() as { id: number; payload: { diffReview: { noteIds: string[] } } };
        assert.deepEqual(receipt.payload.diffReview.noteIds, before.map(({ id }) => id));
        await api(dispatch, 409, "POST", requestBody);
        const deadline = Date.now() + 30_000;
        while (await readFile(join(cwd, filename), "utf8") !== fixed) {
          assert(Date.now() < deadline, "Astra did not make the first remediation edit");
          await delay(100);
        }
        const activeRoom = await api<RoomDetail>(path);
        const correction = await api<{ id: number }>(path + "/messages", 202, "POST",
          { mode: "steer", expectedEpoch: activeRoom.taskState.mandateEpoch, text: clarification });
        const done = await complete(path, firstHead);
        remediationHead = done.taskState.finalCommitSha!;
        assert.deepEqual(done.taskState.organization?.diffReview, { eventId: receipt.id });
        assert.equal(done.taskState.taskBranch, taskBranch);
        assert.equal(done.taskState.worktreePath, cwd);
        assert.equal(await git(cwd, "rev-parse", "HEAD^^"), firstHead);
        assert.equal(await git(cwd, "log", "-1", "--format=%s", "HEAD^"), "Apply requested line change");
        assert.equal(await readFile(join(cwd, filename), "utf8"), fixed);
        assert.equal(await readFile(join(repo, filename), "utf8"), first);
        assert.equal(await git(repo, "rev-parse", "HEAD"), firstHead);
        assert.deepEqual(done.events.filter(({ kind, id }) => kind === "human_message" && id >= receipt.id).map(e => e.id), [receipt.id, correction.id]);
        assert.equal(done.taskState.lastTestExitCode, 0);
        const after = await notes(path);
        assert(after.every((note) => note.dispatchEventId === receipt.id && note.remediationHead === remediationHead && !note.resolvedHead));
        fix = after.find(({ body }) => body === fixNote)!;
        const fixPath = endpoint + "/" + fix.id;
        await api(fixPath, 409, "DELETE", { revision: fix.revision });
        await api(fixPath, 409, "PATCH", { revision: fix.revision, body: "修改已交办批注" });
        const resolve = fixPath + "/resolve";
        await api(resolve, 409, "POST", { version: firstVersion.id, revision: fix.revision });
        const row = stage.getByRole("article").filter({ hasText: fixNote });
        await row.getByText("待核销", { exact: true }).waitFor();
        await row.locator("summary").click();
        await row.getByText("export const answer = 2;", { exact: true }).waitFor();
        await row.getByText("export const answer = 3;", { exact: true }).waitFor();
        assert.equal(await legacyDrafts.count(), 0);
        assert.equal(await page.getByText(legacyNote, { exact: true }).count(), 0);
        const resolved = page.waitForResponse((response) => response.url().endsWith(resolve));
        await row.getByRole("button", { name: "核销批注" }).click();
        assert.equal((await resolved).status(), 200);
        const currentVersion = await taskDiff(path);
        await api(resolve, 409, "POST", { version: currentVersion.id, revision: fix.revision });
        await stage.getByText("1 条未处理", { exact: true }).waitFor();
        await page.reload();
        await page.getByRole("tab", { name: "变更" }).click();
        await stage.getByText("1 条已核销", { exact: true }).waitFor();
        await stage.getByText("1 条未处理", { exact: true }).waitFor();
        assert.equal(await legacyDrafts.count(), 0);
        assert.equal(await page.getByText(legacyNote, { exact: true }).count(), 0);
        await openRoom(otherId);
        assert.equal(await stage.count(), 0);
        assert.equal(await legacyDrafts.count(), 0);
        assert.deepEqual(errors, []);
      } finally { await browser.close(); }
    } finally { await server.close(); }

    const currentVersion = await taskDiff(path);
    const unchanged = await api<DiffReviewNote>(endpoint, 201, "POST", {
      version: currentVersion.id, anchor: { path: filename, side: "after", line: 2 }, body: noChangeNote,
    });
    const sameRequest = { version: currentVersion.id, notes: [{ id: unchanged.id, revision: unchanged.revision }] };
    const concurrent = await Promise.all([request(dispatch, "POST", sameRequest), request(dispatch, "POST", sameRequest)]);
    assert.deepEqual(concurrent.map(({ status }) => status).sort(), [202, 409]);
    const noop = (await complete(path, remediationHead)).taskState.finalCommitSha;
    assert.equal(await git(cwd, "rev-parse", `${noop}^{tree}`), await git(cwd, "rev-parse", `${remediationHead}^{tree}`));
    const unverified = (await notes(path)).find(({ id }) => id === unchanged.id)!;
    assert(unverified.dispatchEventId && unverified.unchanged && !unverified.remediationHead);
    await api(endpoint + "/" + unchanged.id + "/resolve", 409, "POST", { version: (await taskDiff(path)).id, revision: unverified.revision });
    await daemon.close();
    daemon = await startDaemon(data, 0);
    const restored = await notes(path);
    assert.equal(restored.find(({ id }) => id === fix.id)?.resolvedHead, remediationHead);
    assert.equal(restored.filter(({ resolvedHead }) => !resolvedHead).length, 2);
    const db = new DatabaseSync(join(data, "data.sqlite"), { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT COUNT(*) AS count FROM diff_review_notes WHERE room_id = ?").get(roomId)?.count, 3);
      assert.equal(db.prepare("SELECT COUNT(*) AS count FROM diff_review_notes WHERE room_id = ?").get(otherId)?.count, 0);
    } finally { db.close(); }
    await api(path + "/task/reset", 409, "POST", {});
    const delivery = await api<DeliveryPreview>(path + "/delivery/preflight");
    assert.equal(delivery.taskHead, noop);
    await api(path + "/delivery/merge", 200, "POST", { expectedDefaultHead: delivery.defaultHead, expectedTaskHead: delivery.taskHead });
    await api(path + "/task/reset", 200, "POST", {});
    assert.equal((await notes(path)).length, 3);
    await api(dispatch, 409, "POST", selection);
    await api(other + "/messages", 202, "POST", { text: secondTask, mode: "work" });
    await complete(other);
    const secondVersion = await taskDiff(other);
    const rewritten = await api<DiffReviewNote>(other + "/diff-review", 201, "POST", {
      version: secondVersion.id, anchor: { path: filename, side: "after", line: 1 }, body: rewrittenNote,
    });
    const rewriteOrder = await api<{ id: number }>(other + "/diff-review/dispatch", 202, "POST",
      { version: secondVersion.id, notes: [{ id: rewritten.id, revision: rewritten.revision }] });
    const deadline = Date.now() + 30_000;
    for (;;) {
      const room = await api<RoomDetail>(other);
      if (!room.hasActiveJob) {
        assert.equal(room.status, "paused");
        assert.match(room.taskState.pauseReason!, /沿原任务分支/u);
        assert(!room.events.some(event => event.id > rewriteOrder.id && event.kind === "commit_created"));
        break;
      }
      assert(Date.now() < deadline, "Rewritten history did not settle");
      await delay(100);
    }
    const [rejected] = await notes(other);
    assert.equal(rejected?.dispatchEventId, rewriteOrder.id);
    assert.equal(rejected?.remediationHead, undefined);
    console.log("PASS Git/SQLite/API/ACP + Chromium: exact anchors, CAS, stale worktree/index, original-branch dispatch, manual resolution, archived read-only and restore, intermediate writer commits, rewritten ancestry, no-op protection, restart and room isolation");
  } finally {
    await daemon?.close();
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[2] === flag) await peer(process.argv[3]!);
else await verify();
