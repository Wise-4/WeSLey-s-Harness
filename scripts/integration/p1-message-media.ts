import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk/unstable";
import { messageMediaLimits, type MessageMedia, type RoleProfile } from "../../packages/shared/src/index.js";
import { startDaemon } from "../../packages/server/src/index.js";
import type { RoomEvent, RoomRecord, WorkspaceRecord } from "../../packages/server/src/storage/store.js";

const run = promisify(execFile);
const flag = "--p1-media-fixture";
const image = { name: "测试截图.png", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jrs0AAAAASUVORK5CYII=" };
const bytes = Buffer.from(image.data, "base64");
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");

async function fixture(supportsImages: boolean) {
  const sessionId = randomUUID();
  const peer = agent()
    .onRequest(methods.agent.initialize, ({ params }) => ({ protocolVersion: params.protocolVersion,
      agentCapabilities: { promptCapabilities: { image: supportsImages } } }))
    .onRequest(methods.agent.session.new, () => ({ sessionId,
      modes: { currentModeId: "edit", availableModes: [{ id: "edit", name: "Edit" }] } }))
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      assert.equal(params.sessionId, sessionId);
      const images = params.prompt.flatMap((part) => part.type === "image"
        ? [{ mimeType: part.mimeType, digest: digest(Buffer.from(part.data, "base64")) }] : []);
      const text = params.prompt.map((part) => part.type === "text" ? part.text : "").join("\n");
      await client.notify(methods.client.session.update, { sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify({ images, text }) } } });
      return { stopReason: "end_turn" };
    })
    .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));
  await peer.closed;
}

type View = RoomRecord & { events: RoomEvent[]; hasActiveJob: boolean };
type Receipt = { images: Array<{ mimeType: string; digest: string }>; text: string };

async function verify() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-p1-media-")));
  const repo = join(root, "fixture repo");
  const state = join(root, "daemon");
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  async function api<T>(path: string, body?: object, status = 200, method = body ? "POST" : "GET"): Promise<T> {
    const response = await fetch(daemon!.url + path, { method, signal: AbortSignal.timeout(4000),
      ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
    const result = await response.text();
    assert.equal(response.status, status, `${path}: ${result.slice(0, 600)}`);
    return JSON.parse(result) as T;
  }
  async function finish(path: string, afterId = 0) {
    const deadline = Date.now() + 12_000;
    for (;;) {
      const room = await api<View>(path);
      const reply = room.events.findLast(({ id, kind }) => id > afterId && kind === "agent_message");
      if (!room.hasActiveJob && room.status === "idle" && reply?.contentText) {
        return { events: room.events, actorId: reply.actorId, receipt: JSON.parse(reply.contentText) as Receipt };
      }
      assert(!["paused", "needs_check"].includes(room.status) && Date.now() < deadline, JSON.stringify(room.events.slice(-3)));
      await delay(30);
    }
  }
  try {
    await mkdir(repo);
    const git = (...args: string[]) => run("git", args, { cwd: repo, windowsHide: true });
    await git("init", "--initial-branch=main", "--template=");
    await writeFile(join(repo, "源码.ts"), "export const sample = true;\n");
    await writeFile(join(repo, ".gitignore"), "hidden.txt\n");
    await writeFile(join(repo, "hidden.txt"), "not visible\n");
    await git("add", "--all");
    await git("-c", "user.name=Integration", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "Fixture");
    daemon = await startDaemon(state, 0);
    const workspace = await api<WorkspaceRecord>("/api/workspaces", { name: "Media fixture", repoRoot: repo }, 201);
    const createRoom = (title: string) => api<RoomRecord>(`/api/workspaces/${workspace.id}/rooms`, { title }, 201);
    const room = await createRoom("Image ACP");
    const secondRoom = await createRoom("Text-only ACP");
    const fallbackRoom = await createRoom("Text-only team fallback");
    const path = `/api/rooms/${room.id}`;
    const secondPath = `/api/rooms/${secondRoom.id}`;
    const fallbackPath = `/api/rooms/${fallbackRoom.id}`;
    const register = (handle: string, enabled: boolean) => api<RoleProfile>("/api/roles", {
      handle, rolePrompt: "Real ACP media fixture", displayName: handle, acpCommand: process.execPath,
      acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), flag, String(enabled)],
    }, 201);
    const neon = await register("image", true);
    const textOnly = await register("text", false);
    const astra = await register("astra", true);
    const worker = await register("worker", true);
    await api(path, { team: { neonRoleId: neon.id, astraRoleId: astra.id, subagentRoleIds: [worker.id] } }, 200, "PATCH");
    await api(fallbackPath, { team: { neonRoleId: neon.id, astraRoleId: textOnly.id, subagentRoleIds: [worker.id] } }, 200, "PATCH");

    await api(path + "/messages", { text: "@image 检查截图", attachments: [{ ...image, mimeType: "image/svg+xml" }] }, 415);
    await api(path + "/messages", { text: "@image 检查截图", attachments: [{ ...image, mimeType: "image/jpeg" }] }, 415);
    await api(path + "/messages", { text: "@image 检查截图", attachments: [{ ...image, data: "////???=" }] }, 400);
    await api(path + "/messages", { text: "@image 检查截图", attachments: Array(4).fill(image) }, 413);
    await api(path + "/messages", { text: "@image 检查截图", attachments: [{ ...image,
      data: Buffer.alloc(messageMediaLimits.imageBytes + 1).toString("base64") }] }, 413);
    await api(path + "/messages", { text: "@image 查文件", fileReferences: [{ source: "repo", path: "hidden.txt" }] }, 403);
    await api(path + "/messages", { text: "@image 查文件", fileReferences: [{ source: "repo", path: "../other.txt" }] }, 400);
    await api(path + "/messages", { text: "@image 查文件", fileReferences: [{ source: "task", path: "源码.ts" }] }, 404);
    assert.equal((await api<View>(path)).events.length, 0);

    const note = await api<RoomEvent>(path + "/messages", { text: "", attachments: [image] }, 202);
    const onlyImage = await finish(path, note.id);
    assert.equal(onlyImage.actorId, astra.id);
    assert.deepEqual(onlyImage.receipt.images, [{ mimeType: image.mimeType, digest: digest(bytes) }]);
    assert(!onlyImage.events.some(({ kind }) => kind === "attachment_notice"));
    assert.equal((note.payload as MessageMedia).attachments?.length, 1);
    await api(path + "/messages", { text: "@missing 拒绝后清理", attachments: [image] }, 400);
    assert.equal((await readdir(join(state, "attachments", room.id))).length, 1);
    const event = await api<RoomEvent>(path + "/messages", { text: "@image 查截图和代码", attachments: [image],
      fileReferences: [{ source: "repo", path: "源码.ts" }] }, 202);
    const [attachment] = (event.payload as MessageMedia).attachments!;
    assert(attachment);
    assert.deepEqual(Object.keys(attachment).sort(), ["id", "mimeType", "name", "size"].sort());
    assert.equal(JSON.stringify(event).includes(image.data), false);
    assert.deepEqual(await readFile(join(state, "attachments", room.id, attachment.id + ".png")), bytes);
    const imageUrl = `${path}/attachments/${attachment.id}`;
    const response = await fetch(daemon.url + imageUrl);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), image.mimeType);
    assert.equal(response.headers.get("cross-origin-resource-policy"), "same-origin");
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    assert.equal((await fetch(daemon.url + imageUrl, { headers: { Origin: "http://example.invalid" } })).status, 403);
    await api(`${secondPath}/attachments/${attachment.id}`, undefined, 404);
    await api(`${path}/attachments/${randomUUID()}`, undefined, 404);

    const multimodal = await finish(path, event.id);
    assert.equal(multimodal.actorId, neon.id);
    assert.deepEqual(multimodal.receipt.images, [{ mimeType: image.mimeType, digest: digest(bytes) }]);
    assert.match(multimodal.receipt.text, /<message_context>[\s\S]+"path":"源码\.ts"/u);
    assert(!multimodal.events.some(({ kind }) => kind === "attachment_notice"));

    await api(secondPath + "/messages", { text: "@text 查截图", attachments: [image] }, 202);
    const unsupported = await finish(secondPath);
    assert.equal(unsupported.actorId, textOnly.id);
    assert.deepEqual(unsupported.receipt.images, []);
    assert(unsupported.receipt.text.includes(image.name) && unsupported.receipt.text.includes("cannot receive image blocks"));
    const notice = unsupported.events.find(({ kind }) => kind === "attachment_notice")!;
    assert(notice?.contentText?.includes("@text"));
    assert.equal((notice.payload as { roleId?: string }).roleId, textOnly.id);
    assert(notice.seq < unsupported.events.find(({ kind }) => kind === "agent_message")!.seq);

    const fallbackMessage = await api<RoomEvent>(fallbackPath + "/messages", { text: "", attachments: [image] }, 202);
    assert.equal((fallbackMessage.payload as MessageMedia).attachments?.length, 1);
    const degraded = await finish(fallbackPath, fallbackMessage.id);
    assert.equal(degraded.actorId, textOnly.id);
    assert.notEqual(degraded.actorId, neon.id);
    assert.deepEqual(degraded.receipt.images, []);
    assert(degraded.receipt.text.includes(image.name) && degraded.receipt.text.includes("cannot receive image blocks"));
    const degradedNotice = degraded.events.find(({ kind }) => kind === "attachment_notice")!;
    assert(degradedNotice?.contentText?.includes("@text"));
    assert.equal((degradedNotice.payload as { roleId?: string }).roleId, textOnly.id);
    assert(degradedNotice.seq < degraded.events.find(({ kind }) => kind === "agent_message")!.seq);
    assert.deepEqual(degraded.events.filter(({ kind }) => kind === "agent_message").map(({ actorId }) => actorId), [textOnly.id]);
    assert(!degraded.events.some(({ actorId }) => actorId === neon.id));

    await daemon.close();
    daemon = await startDaemon(state, 0);
    assert.equal((await fetch(daemon.url + imageUrl)).status, 200);
    await api(path, undefined, 200, "DELETE");
    await assert.rejects(access(join(state, "attachments", room.id)), { code: "ENOENT" });
    await api(imageUrl, undefined, 404);
    console.log("P1 media: disk bytes, same-origin and room isolation, validated refs, real ACP main-brain/Neon image blocks and explicit/default text-only fallbacks passed.");
  } finally {
    await daemon?.close();
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[2] === flag) await fixture(process.argv[3] === "true");
else await verify();
