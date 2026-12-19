import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream, type McpServer } from "@agentclientprotocol/sdk/unstable";
import type { MemoryEntryInput, MemoryProfile, MemoryProfileTarget, MemoryUndonePayload, MemoryUpdatedPayload, RoleProfile,
  ScopedMemoryHit, WsEnvelope } from "../../packages/shared/src/index.js";
import { startDaemon } from "../../packages/server/src/index.js";
import type { RoomEvent, RoomRecord, WorkspaceRecord } from "../../packages/server/src/storage/store.js";

const run = promisify(execFile);
const fixtureFlag = "--v6-memory-acp";
const tool = "upsert_memory_entry";
const reply = "V6 memory fixture completed";
const preference = "长期偏好：按影响排序";
const initialFact = "VerifiedAlphaOriginal";
const replacementFact = "VerifiedAlphaRevised";
const parallelFact = "ParallelFactPreserved";
const manualFact = "ManualFactPreserved";
const privateContent = "WorkspaceDetailsNotPinned";
const heading = "Verified workspace commands";
const outsideBudget = "PreferenceOutsideBudget";

type ExpectedChange = { args: MemoryEntryInput & { workspaceId?: string }; changed: boolean | "error" };
type SearchProbe = { query: string; docId: string; visible: boolean };
type Scenario = { operation: string; changes: ExpectedChange[]; search?: SearchProbe };
type FixtureOutput = { prompt: string; mcpUrl: string; loaded: boolean };
type RoomView = RoomRecord & { events: RoomEvent[]; hasActiveJob: boolean };

const update = (target: MemoryProfileTarget, key: string, content: string): MemoryEntryInput =>
  ({ target, key, content, section: "Pinned", action: "upsert", reason: "Verified against the fixture or an explicit preference." });
const remove = (key: string): MemoryEntryInput =>
  ({ target: "facts", key, section: "Pinned", action: "remove", reason: "The fixture no longer uses this setting." });
const entry = (key: string, content: string) => `- **[${key}]** ${content}`;
const pinned = (...entries: string[]) => ["## Pinned", ...entries, ""].join("\n");

async function mcp(url: string, method: string, params: object) {
  return fetch(url, {
    method: "POST", signal: AbortSignal.timeout(5000),
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: randomUUID(), method, params }),
  });
}

async function fixture(scratch: string) {
  let sessionId: string = randomUUID();
  let mcpUrl: string;
  let loaded = false;
  const modes = { currentModeId: "edit", availableModes: [{ id: "edit", name: "Edit" }] };
  function attach(servers: McpServer[]) {
    const server = servers.find(({ name }) => name === "myharness-mcp");
    assert(server && "url" in server);
    mcpUrl = server.url;
  }
  const connection = agent()
    .onRequest(methods.agent.initialize, ({ params }) => ({
      protocolVersion: params.protocolVersion, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
    }))
    .onRequest(methods.agent.session.new, ({ params }) => {
      attach(params.mcpServers);
      loaded = false;
      return { sessionId, modes };
    })
    .onRequest(methods.agent.session.load, ({ params }) => {
      sessionId = params.sessionId;
      attach(params.mcpServers);
      loaded = true;
      return { modes };
    })
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      assert.equal(params.sessionId, sessionId);
      const { operation, changes, search } = JSON.parse(await readFile(join(scratch, "scenario.json"), "utf8")) as Scenario;
      const prompt = params.prompt.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n");
      const listing = await mcp(mcpUrl, "tools/list", {});
      assert.equal(listing.status, 200);
      const { result } = await listing.json() as { result: { tools: Array<{ name: string }> } };
      assert(result.tools.some(({ name }) => name === tool));
      const { outcome } = await client.request(methods.client.session.requestPermission, {
        sessionId, toolCall: { toolCallId: randomUUID(), kind: "other", name: "mcp__myharness-mcp__" + tool },
        options: [
          { optionId: "allow", name: "Allow once", kind: "allow_once" },
          { optionId: "deny", name: "Reject once", kind: "reject_once" },
        ],
      });
      assert.deepEqual(outcome, { outcome: "selected", optionId: "allow" });
      async function call(name: string, args: object) {
        const response = await mcp(mcpUrl, "tools/call", { name, arguments: args });
        assert.equal(response.status, 200);
        return await response.json() as {
          error?: unknown; result?: { isError?: boolean; content?: Array<{ text: string }> };
        };
      }
      const { requestEventId } = JSON.parse(prompt.split("\n").find(line => line.startsWith('{"version":1,"roomId":'))!);
      const runChange = async ({ args, changed }: ExpectedChange) => {
        const value = await call(tool, { ...args,
          provenance: { kind: "explicit", quote: args.action === "remove" ? "删除项目事实 " + args.key : args.content, sourceEventId: requestEventId },
        });
        if (changed === "error") {
          assert(value.result?.isError || value.error, JSON.stringify(value));
        } else {
          assert(value.result?.content?.[0] && !value.result.isError && !value.error, JSON.stringify(value));
          assert.deepEqual(JSON.parse(value.result.content[0].text), { changed });
        }
      };
      if (search) {
        const value = await call("search_memory", { query: search.query, scope: "workspace" });
        assert(value.result?.content?.[0] && !value.result.isError && !value.error, JSON.stringify(value));
        const hits = JSON.parse(value.result.content[0].text) as ScopedMemoryHit[];
        assert.equal(hits.some(({ docId }) => docId === search.docId), search.visible);
      }
      if (operation === "parallel updates") await Promise.all(changes.map(runChange));
      else for (const change of changes) await runChange(change);
      await writeFile(join(scratch, operation + ".json"), JSON.stringify({ prompt, mcpUrl, loaded } satisfies FixtureOutput));
      await client.notify(methods.client.session.update, { sessionId, update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply },
      } });
      return { stopReason: "end_turn" };
    })
    .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));
  await connection.closed;
}

async function waitFor<T>(description: string, find: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const result = await find();
    if (result !== undefined) return result;
    assert(Date.now() < deadline, "Timed out waiting for " + description);
    await delay(30);
  }
}

async function verify() {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "myharness-v6-memory-")));
  const state = join(scratch, "state");
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  const sockets: WebSocket[] = [];
  const receive = (path: string, method = "GET", body?: object) => fetch(daemon!.url + "/api" + path, {
    method, signal: AbortSignal.timeout(8000),
    ...(body !== undefined && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  async function request<T>(path: string, status = 200, method = "GET", body?: object): Promise<T> {
    const response = await receive(path, method, body);
    const output = await response.text();
    assert.equal(response.status, status, `${method} ${path}: ${output.slice(0, 500)}`);
    return JSON.parse(output) as T;
  }
  const profilePath = (target: MemoryProfileTarget, workspaceId?: string) =>
    "/memory/profile?" + new URLSearchParams({ target, ...(workspaceId !== undefined && { workspaceId }) });
  const get = (target: MemoryProfileTarget, workspaceId?: string) => request<MemoryProfile>(profilePath(target, workspaceId));
  const put = ({ target, workspaceId, revision }: MemoryProfile, markdown: string, status = 200) =>
    request<MemoryProfile>(profilePath(target, workspaceId), status, "PUT", { markdown, expectedRevision: revision });
  const undo = (roomId: string, eventId: number, status = 200) =>
    request<{ undone: true }>("/memory/undo", status, "POST", { roomId, eventId });
  const roomPath = (roomId: string) => "/rooms/" + roomId;
  const roomView = (roomId: string) => request<RoomView>(roomPath(roomId) + "?diff=0");
  const createRoom = (workspaceId: string, title: string) =>
    request<RoomRecord>(`/workspaces/${workspaceId}/rooms`, 201, "POST", { title });
  const findChanges = ({ events }: RoomView) => events.filter(({ kind }) => kind === "memory.updated");
  const keyOf = (event: RoomEvent) => (event.payload as MemoryUpdatedPayload).key;
  const search = async (room: RoomRecord, query: string) => (await request<{ hits: ScopedMemoryHit[] }>("/memory?" +
    new URLSearchParams({ workspaceId: room.workspaceId, roomId: room.id, query }))).hits;
  async function repo(name: string) {
    const cwd = join(scratch, name);
    await mkdir(cwd);
    const git = (...args: string[]) => run("git", args, { cwd, windowsHide: true });
    await git("init", "--initial-branch=main", "--template=");
    await writeFile(join(cwd, "README.md"), "# V6 memory fixture\n");
    await git("add", "--", "README.md");
    await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "Fixture");
    return request<WorkspaceRecord>("/workspaces", 201, "POST", { name, repoRoot: cwd });
  }
  async function listen(room: RoomRecord) {
    const url = new URL("/ws?roomId=" + room.id, daemon!.url);
    url.protocol = "ws:";
    const socket = new WebSocket(url);
    sockets.push(socket);
    const events: RoomEvent[] = [];
    socket.addEventListener("message", ({ data }) => {
      const envelope = JSON.parse(String(data)) as WsEnvelope;
      if (envelope.type === "event.appended") events.push(envelope.payload as RoomEvent);
    });
    await once(socket, "open", { signal: AbortSignal.timeout(5000) });
    return events;
  }

  try {
    daemon = await startDaemon(state, 0);
    const [repositoryA, repositoryB] = await Promise.all([repo("workspace-a"), repo("workspace-b")]);
    const [a, b] = await Promise.all([createRoom(repositoryA.id, "Research"), createRoom(repositoryB.id, "Other project")]);
    const register = (handle: string) => request<RoleProfile>("/roles", 201, "POST", {
      handle, displayName: handle, rolePrompt: "Memory acceptance test", acpCommand: process.execPath,
      acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), fixtureFlag, scratch],
    });
    const [role, astra, worker] = await Promise.all([register("neon"), register("astra"), register("worker")]);
    const team = { neonRoleId: role.id, astraRoleId: astra.id, subagentRoleIds: [worker.id], maxConcurrency: 10 };
    for (const room of [a, b]) await request(roomPath(room.id), 200, "PATCH", { team });
    const pushedA = await listen(a);

    async function turn(room: RoomRecord, operation: string, changes: ExpectedChange[] = [], search?: SearchProbe) {
      await writeFile(join(scratch, "scenario.json"), JSON.stringify({ operation, changes, search } satisfies Scenario));
      const message = await request<RoomEvent>(roomPath(room.id) + "/messages", 202, "POST", {
        text: ["Check the current project and reply", ...changes.map(({ args }) => args.action === "remove" ? "删除项目事实 " + args.key : args.content)].filter(Boolean).join("\n"),
      });
      const view = await waitFor(operation, async () => {
        const current = await roomView(room.id);
        if (current.hasActiveJob) return;
        const answer = current.events.find(({ id, kind }) => kind === "agent_message" && id > message.id);
        if (!answer) return;
        assert.equal(answer.contentText, reply, JSON.stringify(answer));
        return current;
      });
      const output = JSON.parse(await readFile(join(scratch, operation + ".json"), "utf8")) as FixtureOutput;
      assert.equal((await mcp(output.mcpUrl, "tools/call", { name: tool, arguments: update("facts", "stale", "Stale") })).status, 404);
      return { ...output, view };
    }

    await request(profilePath("facts"), 400);
    await request(profilePath("preference", repositoryA.id), 400);
    const bBefore = await get("facts", repositoryB.id);
    const initialMarkdown = ["first", "second"].map((value) => `## ${heading}\n${entry("private-not-pinned", privateContent + " " + value)}\n`);
    const race = await Promise.all(initialMarkdown.map((markdown) => receive(profilePath("facts", repositoryB.id), "PUT",
      { markdown, expectedRevision: bBefore.revision })));
    assert.deepEqual(race.map(({ status }) => status).sort(), [200, 409]);
    const winner = race.findIndex(({ status }) => status === 200);
    const results = await Promise.all(race.map((response) => response.json()));
    const storedB = results[winner] as MemoryProfile;
    assert.equal(storedB.markdown, initialMarkdown[winner]);
    assert.notEqual(storedB.revision, bBefore.revision);
    await put(bBefore, pinned(entry("stale", "Must not be written")), 409);
    assert.deepEqual(await get("facts", repositoryB.id), storedB);

    const seedEntry = update("facts", "build-mode", initialFact);
    const seeded = await turn(a, "initial writes", [
      { args: update("preference", "response-format", preference), changed: true },
      { args: seedEntry, changed: true }, { args: seedEntry, changed: false },
      { args: remove("does-not-exist"), changed: false },
      { args: { ...seedEntry, key: "../outside" }, changed: "error" },
      { args: { ...seedEntry, workspaceId: repositoryB.id }, changed: "error" },
      { args: { ...seedEntry, reason: "" }, changed: "error" },
    ]);
    assert.match(seeded.prompt, /facts verified against project evidence/u);
    assert.match(seeded.prompt, /preference explicitly stated or corrected by the operator/u);
    const seedEvents = findChanges(seeded.view);
    assert.deepEqual(seedEvents.map(keyOf), ["response-format", "build-mode"]);
    const firstFactEvent = seedEvents[1]!;
    for (const event of seedEvents) {
      assert.equal(event.actorId, astra.id);
      const payload = event.payload as MemoryUpdatedPayload;
      assert.equal(payload.workspaceId, payload.target === "facts" ? repositoryA.id : undefined);
      assert.equal(payload.section, "Pinned");
      assert(payload.entryId && payload.reason);
      assert.deepEqual(await waitFor("memory.updated push", async () => pushedA.find(({ id }) => id === event.id)), event);
    }
    const preferenceEdit = seedEvents[0]!;
    await undo(a.id, preferenceEdit.id);
    assert(!(await get("preference")).markdown.includes(preference));
    await turn(a, "record preference again", [{ args: update("preference", "response-format", preference), changed: true }]);
    const profileA = await get("facts", repositoryA.id);
    assert(profileA.docId && profileA.markdown.includes(entry("build-mode", initialFact)));
    assert((await get("preference")).markdown.includes(entry("response-format", preference)));
    const factsPath = join(state, "memory", "workspaces", repositoryA.id, "facts.md");
    assert.equal(await readFile(factsPath, "utf8"), profileA.markdown);
    const sibling = await createRoom(repositoryA.id, "Followup");
    await request(roomPath(sibling.id), 200, "PATCH", { team });
    const pushedSibling = await listen(sibling);
    assert((await search(sibling, initialFact)).some(({ docId }) => docId === profileA.docId));
    assert((await search(b, initialFact)).every(({ docId }) => docId !== profileA.docId));
    await undo(sibling.id, firstFactEvent.id, 404);
    await undo(b.id, firstFactEvent.id, 404);

    const parallel = await turn(sibling, "parallel updates", [
      { args: update("facts", "build-mode", replacementFact), changed: true },
      { args: update("facts", "parallel", parallelFact), changed: true },
    ], { query: initialFact, docId: profileA.docId, visible: true });
    assert(parallel.prompt.includes(preference) && parallel.prompt.includes(initialFact));
    assert(!parallel.prompt.includes(privateContent), "Other workspaces must not reach this prompt");
    const changes = findChanges(parallel.view);
    assert.deepEqual(changes.map(keyOf).sort(), ["build-mode", "parallel"]);
    const replacement = changes.find((event) => keyOf(event) === "build-mode")!;
    const concurrent = await get("facts", repositoryA.id);
    assert(concurrent.markdown.includes(replacementFact) && concurrent.markdown.includes(parallelFact));
    await undo(a.id, firstFactEvent.id, 409);
    const manual = await put(concurrent, concurrent.markdown.trimEnd() + "\n" + entry("manual", manualFact) + "\n");
    assert.deepEqual(await undo(sibling.id, replacement.id), { undone: true });
    const restored = await get("facts", repositoryA.id);
    assert.notEqual(restored.revision, manual.revision);
    for (const preserved of [initialFact, parallelFact, manualFact]) assert(restored.markdown.includes(preserved));
    assert(!restored.markdown.includes(replacementFact));
    const undone = await waitFor("memory.undone push", async () => pushedSibling.find(({ kind }) => kind === "memory.undone"));
    assert.equal((undone.payload as MemoryUndonePayload).eventId, replacement.id);
    assert((await roomView(sibling.id)).events.some(({ id }) => id === undone.id));
    assert((await search(sibling, initialFact)).some(({ docId }) => docId === profileA.docId));
    assert((await search(sibling, replacementFact)).every(({ docId }) => docId !== profileA.docId));
    await undo(sibling.id, replacement.id, 409);

    const beforeRemove = await get("facts", repositoryA.id);
    const removed = await turn(sibling, "remove fact", [{ args: remove("parallel"), changed: true }]);
    assert(!removed.loaded, "A revoked memory cannot survive inside a restored ACP session");
    // The original quote remains in the UI. The next ACP prompt uses the effective project knowledge.
    const retained = /<retained_memory>([\s\S]*?)<\/retained_memory>/u.exec(removed.prompt)![1]!;
    for (const current of [preference, initialFact, parallelFact, manualFact]) assert(retained.includes(current));
    assert(!retained.includes(replacementFact));
    const deleteEvent = findChanges(removed.view).at(-1)!;
    assert.equal(keyOf(deleteEvent), "parallel");
    assert(!(await get("facts", repositoryA.id)).markdown.includes(parallelFact));
    assert.deepEqual(await undo(sibling.id, deleteEvent.id), { undone: true });
    assert.deepEqual(await get("facts", repositoryA.id), beforeRemove);
    assert.equal(await readFile(factsPath, "utf8"), beforeRemove.markdown);
    assert(!(await turn(sibling,"after undo")).loaded);
    assert((await turn(sibling,"unchanged profile")).loaded, "Unchanged memory should preserve the active ACP session");

    const roundTrip = await turn(sibling, "same key round trip", ["AbaFirst", "AbaSecond", "AbaFirst"].map((content) =>
      ({ args: update("facts", "same-key", content), changed: true })));
    const sameKeyEvents = findChanges(roundTrip.view).filter((event) => keyOf(event) === "same-key");
    assert.equal(sameKeyEvents.length, 3);
    await undo(sibling.id, sameKeyEvents[0]!.id, 409);
    for (const event of sameKeyEvents.toReversed()) await undo(sibling.id, event.id);
    assert.deepEqual(await get("facts", repositoryA.id), beforeRemove);

    await writeFile(factsPath, Buffer.from([0xff]));
    await request(profilePath("facts", repositoryA.id), 400);
    assert(!(await search(sibling, initialFact)).some(({ docId }) => docId === profileA.docId));
    await writeFile(factsPath, beforeRemove.markdown);
    assert((await search(sibling, initialFact)).some(({ docId }) => docId === profileA.docId));

    const preferences = await get("preference");
    await put(preferences, "Direct preference writes are disabled", 403);
    assert.deepEqual(await get("preference"), preferences);
    // Existing files may predate the agent's 2 KiB write budget.
    await writeFile(join(state, "memory", "preference.md"), preferences.markdown.trimEnd() + "\n" + entry("long", "x".repeat(2600) + outsideBudget) + "\n");
    const edited = await get("preference");
    assert(edited.markdown.includes(outsideBudget));
    const verifiedB = await turn(b, "other workspace", [], { query: initialFact, docId: profileA.docId, visible: false });
    assert(verifiedB.prompt.includes(preference) && verifiedB.prompt.includes(heading));
    const preview = /<preference>\n([\s\S]+?)\n\[Preference preview truncated/u.exec(verifiedB.prompt)?.[1];
    assert(preview && Buffer.byteLength(preview) <= 2048);
    for (const excluded of [initialFact, replacementFact, privateContent, outsideBudget]) {
      assert(!verifiedB.prompt.includes(excluded), "Unexpected prompt content: " + excluded);
    }
    assert.equal(await readFile(join(state, "memory", "preference.md"), "utf8"), edited.markdown);
    assert.deepEqual(await get("facts", repositoryB.id), storedB);

    await daemon.close();
    daemon = await startDaemon(state, 0);
    assert.deepEqual(await get("preference"), edited);
    assert.equal((await get("facts", repositoryA.id)).docId, profileA.docId);
    assert((await search(sibling, initialFact)).some(({ docId }) => docId === profileA.docId));
    console.log("V6 memory: ACP writes and search, bounded prompt injection, two-workspace isolation, optimistic PUT, WebSocket events, byte-exact and per-key undo, invalid-file index repair and restart passed.");
  } finally {
    for (const socket of sockets) socket.close();
    try { await daemon?.close(); } finally { await rm(scratch, { recursive: true, force: true }); }
  }
}

if (process.argv[2] === fixtureFlag) await fixture(process.argv[3]!);
else await verify();
