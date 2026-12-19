import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { RoleProfile } from "../../packages/shared/src/index.js";

const webRequire = createRequire(new URL("../../packages/web/package.json", import.meta.url));
const { createServer } = await import(webRequire.resolve("vite"));
const { createElement } = await import(webRequire.resolve("react"));
const { renderToStaticMarkup } = await import(webRequire.resolve("react-dom/server"));
const server = await createServer({
  root: fileURLToPath(new URL("../../packages/web", import.meta.url)),
  server: { middlewareMode: true, hmr: false, ws: false, watch: null, preTransformRequests: false },
});
try {
  const { MessageMarkdown } = await server.ssrLoadModule("/src/chat/MessageMarkdown.tsx");
  const { Composer } = await server.ssrLoadModule("/src/chat/Composer.tsx");
  const { ChatTimeline } = await server.ssrLoadModule("/src/chat/ChatTimeline.tsx");
  const { RoleAvatar } = await server.ssrLoadModule("/src/shared/Avatar.tsx");
  const role: RoleProfile = { id: "astra", handle: "astra", displayName: "Astra", avatar: "prism",
    acpCommand: "fixture", acpArgs: [], rolePrompt: "Fixture", profileVersion: 1, defaultAccess: "discuss" };
  const roles = new Map([[role.handle, role]]);
  const render = (text: string) => renderToStaticMarkup(createElement(MessageMarkdown, { text, roles }));
  const streaming = render("```typescript\nconst answer = 42;\n");
  assert(streaming.includes('class="mh-code-frame"'));
  assert(streaming.includes('class="language-typescript"'));
  assert(streaming.includes("const answer = 42;"));
  const historical = render("```typescript\nconst answer = 42;\n```\n\n| Key | Value |\n| --- | --- |\n| code | done |\n");
  assert(historical.includes("<table>") && historical.includes("<thead>") && historical.includes("<tbody>"));
  assert(historical.includes('tabindex="0"'));
  const images = render("![outside alt](https://example.invalid/image.png)\n![local alt](./image.png)\n" +
    '<img src="https://example.invalid/raw.png">\n<script>alert(1)</script>\n\n[unsafe](javascript:alert(1))');
  assert(!images.includes("<img") && !images.includes("<script") && !images.includes('href="javascript:'));
  assert(images.includes("outside alt") && images.includes("local alt"));
  const mentions = render("@astra\n\n`@astra`\n\n```text\n@astra\n```");
  assert.equal(mentions.match(/mh-inline-mention/gu)?.length, 1);
  const largeCode = render("```text\n" + Array.from({ length: 40 }, (_, index) => "line " + index).join("\n") + "\n```");
  assert(largeCode.includes('data-collapsed="true"') && largeCode.includes("展开代码"));
  const avatar = renderToStaticMarkup(createElement(RoleAvatar, { role }));
  const changedAvatar = renderToStaticMarkup(createElement(RoleAvatar, { role: { ...role, avatar: "🧪" } }));
  assert.notEqual(avatar, changedAvatar);
  assert(changedAvatar.includes("🧪"));
  const room = { id: "fixture", sessions: [], events: [], liveTurns: [], taskState: { roomId: "fixture", mandateEpoch: 1, inboxGroup: "idle" } };
  const briefing = { summary: "已修复空表导出", verification: "node --test exit=0", files: ["src/export.ts"] };
  const feed = renderToStaticMarkup(createElement(ChatTimeline, {
    room: { ...room, events: [{ id: 1, kind: "briefing", actorId: "daemon", createdAt: 0, payload: briefing }] },
    roles: [role], onOpenSource: () => {}, onStopTurn: () => {}, busy: false,
  }));
  for (const value of [briefing.summary, briefing.verification, briefing.files[0]]) assert(feed.includes(value));
  const { roomUpdate, retainHistory } = await server.ssrLoadModule("/src/shared/use-room.ts");
  const chunk = (seq: number, turnId: string, delta: string) => ({
    type: "agent.chunk", roomId: room.id, ts: seq, seq, payload: { turnId, roleId: role.id, channel: "text", delta },
  });
  const first = roomUpdate({ ...room, streamSeq: 10 }, chunk(11, "instance-a", "A"));
  const parallel = roomUpdate(first, chunk(12, "instance-b", "B"));
  assert.deepEqual(parallel.liveTurns.map((turn: { text: string }) => turn.text), ["A", "B"]);
  assert.equal(roomUpdate(parallel, chunk(11, "instance-a", "duplicate")), parallel);
  const oneActive = roomUpdate(parallel, { type: "room.state_changed", seq: 13, payload: {
    status: "coding", taskState: room.taskState, activeRoleIds: [role.id], activeTurnIds: ["instance-b"],
  } });
  assert.deepEqual(oneActive.liveTurns.map((turn: { turnId: string }) => turn.turnId), ["instance-b"]);
  const final = roomUpdate(oneActive, { type: "event.appended", seq: 14, payload: {
    id: 50, kind: "agent_message", payload: { turnId: "instance-b" }, contentText: "B",
  } });
  assert.equal(final.liveTurns.length, 0);
  assert.equal(final.lastActivityId, 50);
  assert.equal(roomUpdate(final, chunk(12, "instance-b", "B")), final);
  const retained = retainHistory({ ...final, events: [{ id: 49 }, ...final.events], hasMoreEvents: true },
    { ...final, events: [...final.events, { id: 51 }] });
  assert.deepEqual(retained.events.map((event: { id: number }) => event.id), [49, 50, 51]);
  assert.equal(retained.hasMoreEvents, true);
  const composer = renderToStaticMarkup(createElement(Composer, {
    room,
    roles: [role], sending: false, onSend: async () => {},
  }));
  assert(composer.includes('aria-label="Markdown 源码"') && composer.includes('class="mh-composer-input" aria-busy="true"'));
  console.log("V3 Markdown (SSR): streaming/history code, GFM table, code keyboard focus/collapse, literal mentions, image/HTML/unsafe-link suppression, avatar prop refresh, structured delivery briefing, same-role turn streams, stale frame suppression, paged history and composer lazy editor and source toggle passed. Browser interactions still require live UI validation.");
} finally {
  await server.close();
}
