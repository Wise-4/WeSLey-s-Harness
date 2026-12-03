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
  const { MessageMarkdown, Composer } = await server.ssrLoadModule("/src/Chat.tsx");
  const { RoleAvatar } = await server.ssrLoadModule("/src/Avatar.tsx");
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
  const composer = renderToStaticMarkup(createElement(Composer, {
    room: { id: "fixture", sessions: [], events: [], liveTurns: [], taskState: {} },
    roles: [role], sending: false, onSend: async () => {}, onOverride: () => {},
  }));
  assert(composer.includes("Markdown 预览") && composer.includes('aria-label="发消息"'));
  console.log("V3 Markdown (SSR): streaming/history code, GFM table, code keyboard focus/collapse, literal mentions, image/HTML/unsafe-link suppression, avatar prop refresh and composer preview entry passed. Browser interactions still require live UI validation.");
} finally {
  await server.close();
}
