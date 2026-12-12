import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream, type McpServer, type SystemPrompt } from "@agentclientprotocol/sdk/unstable";
import type { Page } from "playwright";
import { startDaemon } from "../../packages/server/src/index.js";
import { operatorInstructionsLimit, type OperatorInstructions, type RoomEvent } from "../../packages/shared/src/index.js";

interface Attempt {
  pid: number;
  sessionId: string;
  loaded: boolean;
  prompt: string;
  system: string;
  mode: string;
}

async function peer(root: string, handle: string) {
  let url = "", system = "", mode = "", loaded = false;
  function open(params: { mcpServers: McpServer[]; systemPrompt?: SystemPrompt | null }, load: boolean) {
    const server = params.mcpServers[0]!;
    assert("url" in server);
    url = server.url;
    loaded = load;
    if (handle === "neon") assert.equal(params.systemPrompt?.mode, "append");
    system = params.systemPrompt?.content.map(block => block.type === "text" ? block.text : "").join("") ?? "";
    mode = "readonly";
    return { currentModeId: mode, availableModes: [{ id: "readonly", name: "Read" }, { id: "edit", name: "Edit" }] };
  }
  await agent().onRequest(methods.agent.initialize, ({ params }) => ({
    protocolVersion: params.protocolVersion, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true },
      ...(handle === "neon" && { sessionCapabilities: { systemPrompt: {} } }) },
  })).onRequest(methods.agent.session.new, ({ params }) => ({ sessionId: randomUUID(), modes: open(params, false) }))
    .onRequest(methods.agent.session.load, ({ params }) => ({ modes: open(params, true) }))
    .onRequest(methods.agent.session.setMode, ({ params }) => { mode = params.modeId; return {}; })
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      const { sessionId } = params;
      const prompt = params.prompt.map(block => block.type === "text" ? block.text : "").join("");
      const record: Attempt = { sessionId, pid: process.pid, loaded, mode, prompt, system };
      await appendFile(join(root, "turns"), JSON.stringify(record) + "\n");
      if (prompt.endsWith("probe-readonly")) {
        const { outcome } = await client.request(methods.client.session.requestPermission, {
          sessionId, toolCall: { toolCallId: "edit", kind: "edit", title: "Edit a project file", rawInput: { path: "file.txt" } },
          options: [{ kind: "allow_once", optionId: "yes", name: "Allow" }, { kind: "reject_once", optionId: "no", name: "Reject" }],
        });
        assert.deepEqual(outcome, { outcome: "selected", optionId: "no" });
      }
      if (prompt.endsWith("probe-worker")) {
        const roleId = await readFile(join(root, "astra"), "utf8");
        const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "explore",
            arguments: { tasks: [{ roleId, task: "Inspect as a worker" }] } } }) });
        const reply = await response.json() as { result?: { isError?: boolean } };
        assert(response.ok && reply.result && !reply.result.isError, JSON.stringify(reply));
      }
      await client.notify(methods.client.session.update, { sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Checked." } } });
      return { stopReason: "end_turn" };
    }).connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)).closed;
}

async function browserCheck(url: string) {
  const web = new URL("../../packages/web/", import.meta.url);
  const { preview } = await import(createRequire(new URL("package.json", web)).resolve("vite"));
  const { launchTestBrowser } = await import("./fixtures/test-browser.js");
  const target = { target: url, changeOrigin: true, headers: { origin: url } };
  const server = await preview({ root: fileURLToPath(web), configFile: false,
    preview: { host: "127.0.0.1", port: 0, proxy: { "/api": target, "/ws": { ...target, ws: true } } } });
  try {
    const browser = await launchTestBrowser();
    try {
      const context = await browser.newContext();
      context.setDefaultTimeout(10000);
      const errors: string[] = [];
      async function open(page: Page) {
        page.on("pageerror", error => errors.push(error.message));
        await page.goto(server.resolvedUrls.local[0]);
        const entry = page.getByRole("button", { name: "个人指令", exact: true });
        await entry.click();
        const dialog = page.getByRole("dialog", { name: "个人指令" });
        const editor = dialog.getByRole("textbox", { name: "指令原文" });
        await editor.waitFor();
        const click = (name: string) => dialog.getByRole("button", { name, exact: true }).click();
        return { page, entry, dialog, editor, click };
      }
      // No workspace, role or room is required. Both tabs start at the same revision.
      const a = await open(await context.newPage());
      const b = await open(await context.newPage());
      const original = "  先给结论。\n保留原文。  ";
      const local = "另一窗口的草稿";
      assert.equal(await a.editor.getAttribute("maxlength"), String(operatorInstructionsLimit));
      await a.dialog.getByRole("radio", { name: "仅主脑" }).check();
      await a.editor.fill(original);
      await b.editor.fill(local);
      await a.click("保存指令");
      await a.dialog.waitFor({ state: "hidden" });
      await b.click("保存指令");
      await b.dialog.getByRole("alert").filter({ hasText: "草稿已保留" }).waitFor();
      assert.equal(await b.editor.inputValue(), local);
      await b.page.setViewportSize({ width: 360, height: 720 });
      await b.click("重新加载");
      const latest = b.dialog.getByRole("region", { name: "版本核对" });
      assert.equal(await latest.locator("pre").textContent(), original);
      assert.match(await latest.innerText(), /最新版本 1 · 仅主脑/u);
      assert.equal(await b.editor.inputValue(), local);
      assert(await b.dialog.evaluate(element => element.scrollWidth <= element.clientWidth));
      await b.click("保留草稿继续编辑");
      await b.click("保存指令");
      await b.dialog.waitFor({ state: "hidden" });
      await b.page.setViewportSize({ width: 1280, height: 800 });
      await b.entry.click();
      await b.editor.fill("待放弃的草稿");
      await a.entry.click();
      assert.equal(await a.editor.inputValue(), local);
      assert(await a.dialog.getByRole("radio", { name: "所有角色" }).isChecked());
      await a.click("清空");
      await a.page.keyboard.press("Escape");
      await a.dialog.waitFor({ state: "hidden" });
      await a.entry.click();
      assert.equal(await a.editor.inputValue(), local);
      await a.click("清空");
      await a.click("保存并清空");
      await a.dialog.waitFor({ state: "hidden" });
      await b.click("保存指令");
      await b.click("重新加载");
      await b.click("使用最新版本");
      assert.equal(await b.editor.inputValue(), "");
      assert(await b.dialog.getByRole("button", { name: "保存指令" }).isDisabled());
      assert.deepEqual(await (await fetch(url + "/api/instructions")).json(), { text: "", scope: "all", revision: 3 });
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  } finally { await server.close(); }
}

async function verify() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-instructions-")));
  const repo = join(root, "project"), data = join(root, "data");
  const git = (...args: string[]) => promisify(execFile)("git", args, { cwd: repo, windowsHide: true });
  const previous = process.env.MYHARNESS_FLOW_VERSION;
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  const request = (path: string, method = "GET", input?: unknown) => fetch(daemon!.url + "/api/" + path, {
    method, headers: { "Content-Type": "application/json" }, body: input === undefined ? undefined : JSON.stringify(input),
  });
  async function api<T>(path: string, method = "GET", input?: unknown, status = 200) {
    const response = await request(path, method, input);
    const text = await response.text();
    assert.equal(response.status, status, path + " " + text);
    return JSON.parse(text) as T;
  }
  const save = (text: string, scope: OperatorInstructions["scope"], expectedRevision: number) =>
    api<OperatorInstructions>("instructions", "PUT", { text, scope, expectedRevision });
  const role = (handle: string) => api<{ id: string }>("roles", "POST", { handle, displayName: handle, rolePrompt: "role-" + handle,
    acpCommand: process.execPath, acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), "--peer", root, handle] }, 201);
  const records = async (): Promise<Attempt[]> => (await readFile(join(root, "turns"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  let count = 0;
  async function send(id: string, text: string) {
    const path = "rooms/" + id;
    const event = await api<RoomEvent>(path + "/messages", "POST", { text }, 202);
    const deadline = Date.now() + 15000;
    for (;;) {
      const room = await api<{ hasActiveJob: boolean; events: RoomEvent[] }>(path + "?includeDiff=false");
      if (!room.hasActiveJob) {
        const events = room.events.filter(item => item.id > event.id);
        assert.equal(events.at(-1)?.contentText, "Checked.", JSON.stringify(events));
        assert.doesNotMatch(JSON.stringify(room), /PRIVATE-RULE/u);
        const turns = (await records()).slice(count);
        count += turns.length;
        const stamps = events.filter(item => item.kind === "context_prepared")
          .map(item => (item.payload as { operatorInstructions: object }).operatorInstructions);
        return { turns, first: turns[0]!, stamps };
      }
      assert(Date.now() < deadline, "ACP did not finish");
      await delay(25);
    }
  }

  try {
    await mkdir(repo);
    await git("init", "--initial-branch=main", "--template=");
    await writeFile(join(repo, "AGENTS.md"), "native-project-rule");
    await git("add", "AGENTS.md");
    await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "initial");
    process.env.MYHARNESS_FLOW_VERSION = "9";
    const empty = await startDaemon(join(root, "empty"), 0);
    try { await browserCheck(empty.url); } finally { await empty.close(); }
    daemon = await startDaemon(data, 0);
    assert.deepEqual(await api("instructions"), { text: "", scope: "all", revision: 0 });
    const valid = { text: "x".repeat(operatorInstructionsLimit), scope: "all", expectedRevision: 0 };
    for (const change of [{ text: valid.text + "!" }, { text: 1 }, { text: "\0" }, { scope: "unknown" }, { expectedRevision: -1 },
      { expectedRevision: 0.5 }, { expectedRevision: undefined }]) {
      await api("instructions", "PUT", { ...valid, ...change }, 400);
    }
    const race = await Promise.all([valid, { ...valid, text: "y".repeat(operatorInstructionsLimit) }].map(body => request("instructions", "PUT", body)));
    assert.deepEqual(race.map(r => r.status).sort(), [200, 409]);
    const saved = await race.find(r => r.ok)!.json() as OperatorInstructions;
    assert.deepEqual(await api("instructions"), saved);
    assert.equal(saved.revision, 1);
    assert.deepEqual(await save(saved.text, saved.scope, 1), saved);

    const leads = "  PRIVATE-RULE-LEAD\n优先编写代码。  \n";
    const all = "PRIVATE-RULE-ALL";
    assert.deepEqual(await save(leads, "leads", 1), { text: leads, scope: "leads", revision: 2 });
    const ws = await api<{ id: string }>("workspaces", "POST", { name: "personal", repoRoot: repo }, 201);
    const createRoom = async (title: string) => (await api<{ id: string }>("workspaces/" + ws.id + "/rooms", "POST", { title }, 201)).id;
    const astra = await role("astra");
    await writeFile(join(root, "astra"), astra.id);
    const solo = await createRoom("Only Astra");
    const initial = await send(solo, "@astra hello");
    assert(initial.first.prompt.includes(leads) && initial.first.prompt.includes("role-astra"));
    assert(!initial.first.prompt.includes("native-project-rule"));
    assert.deepEqual(initial.stamps, [{ revision: 2, scope: "leads", applied: true }]);
    const again = (await send(solo, "@astra continue here")).first;
    assert(again.loaded && again.sessionId === initial.first.sessionId && again.pid === initial.first.pid);
    assert(!again.prompt.includes(leads));
    const read = (await send(solo, "@astra 只读调查 probe-readonly")).first;
    assert.equal(read.mode, "readonly");
    assert(read.prompt.includes(leads) && read.prompt.includes("This turn is read-only."));

    const neonRole = await role("neon");
    const helperRole = await role("helper");
    const room = await createRoom("All roles");
    const neon = (await send(room, "@neon hello")).first;
    assert(neon.system.includes(leads) && neon.system.includes("role-neon") && !neon.prompt.includes(leads));
    const helper = await send(room, "@helper hello");
    assert(!helper.first.prompt.includes(leads));
    assert.deepEqual(helper.stamps, [{ revision: 2, scope: "leads", applied: false }]);
    const changeLead = (astraRoleId: string) => api("rooms/" + room, "PATCH", {
      team: { astraRoleId, neonRoleId: neonRole.id, subagentRoleIds: [] },
    });
    await changeLead(helperRole.id);
    const promoted = (await send(room, "@helper promoted")).first;
    assert(promoted.prompt.includes(leads) && !promoted.loaded && promoted.pid !== helper.first.pid);
    await changeLead(astra.id);
    const demoted = (await send(room, "@helper demoted")).first;
    assert(!demoted.prompt.includes(leads) && !demoted.loaded && demoted.pid !== promoted.pid);
    const scoped = await send(room, "@astra probe-worker");
    assert.equal(scoped.turns.length, 3);
    assert(scoped.first.prompt.includes(leads) && !scoped.turns[1]!.prompt.includes(leads));
    assert.deepEqual(scoped.stamps[1], { revision: 2, scope: "leads", applied: false });

    await save(all, "all", 2);
    const changed = await send(room, "@astra probe-worker");
    assert(!changed.first.loaded && changed.first.sessionId !== scoped.first.sessionId && changed.first.pid !== scoped.first.pid);
    assert(changed.first.prompt.includes(all) && !changed.first.prompt.includes("PRIVATE-RULE-LEAD"));
    assert(changed.turns[1]!.prompt.includes(all));
    assert.deepEqual(changed.stamps[1], { revision: 3, scope: "all", applied: true });
    await api("instructions", "PUT", { text: "stale", scope: "all", expectedRevision: 2 }, 409);
    assert.equal((await api<{ markdown: string }>("memory/profile?target=preference")).markdown, "");
    await daemon.close();
    daemon = await startDaemon(data, 0);
    assert.deepEqual(await api("instructions"), { text: all, scope: "all", revision: 3 });
    const cold = (await send(room, "@astra resume")).first;
    assert(cold.loaded && cold.sessionId === changed.first.sessionId);
    await save("", "all", 3);
    const cleared = await send(room, "@astra check");
    assert(!cleared.first.loaded && cleared.first.pid !== cold.pid && cleared.first.sessionId !== cold.sessionId);
    assert(!cleared.first.prompt.includes("PRIVATE-RULE") && cleared.first.prompt.includes("role-astra"));
    assert.deepEqual(cleared.stamps, [{ revision: 4, scope: "all", applied: false }]);
    await save(all, "all", 4);
    await daemon.close();
    process.env.MYHARNESS_FLOW_VERSION = "8";
    daemon = await startDaemon(data, 0);
    const legacy = await send(await createRoom("V8"), "@astra legacy");
    assert(!legacy.first.prompt.includes(all) && legacy.first.prompt.includes("role-astra"));
    assert.equal(legacy.stamps.length, 0);
    assert.equal(await readFile(join(repo, "AGENTS.md"), "utf8"), "native-project-rule");
    console.log("PASS user instructions: empty workspace, browser draft conflict, CAS, scopes, ACP prompts, session and pool isolation, restart, clear, readonly, V8");
  } finally {
    try { await daemon?.close(); } finally {
      if (previous === undefined) delete process.env.MYHARNESS_FLOW_VERSION;
      else process.env.MYHARNESS_FLOW_VERSION = previous;
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

if (process.argv[2] === "--peer") await peer(process.argv[3]!, process.argv[4]!);
else await verify();
