import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { RoleProfile, RoomEvent, TeamConfig } from "../../packages/shared/src/index.js";
import { hasExplicitRecipient, parseWorkIntent, requestsReadOnly, resolveMessageRoutePreview } from "../../packages/shared/src/index.js";
import { applyQuoteReply, verificationDraftQuote } from "../../packages/web/src/chat/room-drafts.js";

interface TestStorage { getItem(key: string): string | null; setItem(key: string, value: string): void }

const values = new Map<string, string>();
(globalThis as { localStorage?: TestStorage }).localStorage = {
  getItem: (key) => values.get(key) ?? null,
  setItem: (key, value) => { values.set(key, value); },
};

const webRequire = createRequire(new URL("../../packages/web/package.json", import.meta.url));
const { createServer } = await import(webRequire.resolve("vite"));
const { createElement } = await import(webRequire.resolve("react"));
const { renderToStaticMarkup } = await import(webRequire.resolve("react-dom/server"));

const role: RoleProfile = {
  id: "astra", handle: "astra", displayName: "Astra", avatar: "prism",
  acpCommand: "fixture", acpArgs: [], rolePrompt: "Fixture", profileVersion: 1, defaultAccess: "discuss",
};
const neon: RoleProfile = { ...role, id: "neon", handle: "neon", displayName: "Neon" };
const roles = [role, neon];
const team: TeamConfig = { astraRoleId: "astra", neonRoleId: "neon", subagentRoleIds: [], maxConcurrency: 5 };

// 普通意见只带入一份可编辑的只读核实草稿，保留原话 ID 与精确选区，不触发开工。
const selection = "旧入口可能也缺 status 列。\n3.14 不是列表项。";
const draft = verificationDraftQuote({
  eventId: 42, label: "Neon · 旧入口可能漏列", authorName: "@Neon", astraId: "astra", selection,
});
const prefill = draft.prefill;
assert.ok(prefill, "verify draft should carry a one-time prefill");
assert.equal(draft.id, 42);
assert.equal(prefill.roleId, "astra");
assert.ok(prefill.text.startsWith("请只读核实「Neon」的这条意见（原话 #42）中的选中片段"));
assert.ok(prefill.text.includes("> 旧入口可能也缺 status 列。\n> 3.14 不是列表项。"));
assert.equal(requestsReadOnly(prefill.text), true);
assert.equal(parseWorkIntent(prefill.text, { roleHandle: "astra" }).readOnly, true);
assert.equal(hasExplicitRecipient(prefill.text), false);
assert.deepEqual(resolveMessageRoutePreview({ text: prefill.text, recipientRoleId: prefill.roleId }, roles, { taskState: { team } }),
  { kind: "direct", roleId: "astra" });

const whole = verificationDraftQuote({ eventId: 43, label: "Neon · 整条", authorName: "Neon", astraId: "astra" });
const wholePrefill = whole.prefill;
assert.ok(wholePrefill);
assert.ok(wholePrefill.text.includes("原话 #43") && !wholePrefill.text.includes("\n> "));
assert.equal(requestsReadOnly(wholePrefill.text), true);

const empty = applyQuoteReply({ content: { text: "" }, hasMedia: false }, draft);
assert.equal(empty.error, undefined);
const emptyContent = empty.content;
assert.ok(emptyContent);
const emptyQuote = emptyContent.quote;
assert.ok(emptyQuote);
assert.deepEqual(emptyContent, { text: prefill.text, quote: { id: 42, label: draft.label }, recipientRoleId: "astra" });
assert.equal("prefill" in emptyQuote, false);

const existingText = applyQuoteReply({ content: { text: "我还没写完", recipientRoleId: "neon" }, hasMedia: false }, draft);
assert.equal(existingText.content?.text, "我还没写完");
assert.equal(existingText.content?.recipientRoleId, "neon");
assert.deepEqual(existingText.content?.quote, { id: 42, label: draft.label });
assert.match(existingText.error ?? "", /已挂上引用/);

const existingQuote = applyQuoteReply({ content: { text: "我还没写完", quote: { id: 7, label: "已有引用" } }, hasMedia: false }, draft);
assert.equal(existingQuote.content, undefined);
assert.match(existingQuote.error ?? "", /未覆盖/);

const explain = applyQuoteReply({ content: { text: "已有草稿" }, hasMedia: false }, { id: 9, label: "Astra · 说明" }, { explainWith: "neon" });
assert.equal(explain.content?.recipientRoleId, "neon");
assert.equal(explain.content?.text, "已有草稿");
const explicit = applyQuoteReply({ content: { text: "@astra 请解释" }, hasMedia: false }, { id: 9, label: "Astra · 说明" },
  { explainWith: "neon", explicitRecipient: true });
assert.equal(explicit.content, undefined);
assert.match(explicit.error ?? "", /已指定收件人/);

const server = await createServer({
  root: fileURLToPath(new URL("../../packages/web", import.meta.url)),
  server: { middlewareMode: true, hmr: false, ws: false, watch: null, preTransformRequests: false },
});
try {
  const { MessageMarkdown } = await server.ssrLoadModule("/src/chat/MessageMarkdown.tsx");
  const { ChatTimeline } = await server.ssrLoadModule("/src/chat/ChatTimeline.tsx");
  const renderMarkdown = (text: string, compact = false, withRoles = true) => renderToStaticMarkup(createElement(MessageMarkdown,
    { text, compact, ...(withRoles ? { roles: new Map(roles.map(item => [item.handle, item])) } : {}) }));

  const summary = [
    "## 结论",
    "这里是结论段，包含 3.14、e.g.、v1.2.3 与中文标点，不能从中间截断。" + "补充说明，".repeat(80) + "结尾标记。",
    "| 指标 | 值 |\n| --- | --- |\n" + Array.from({ length: 10 }, (_, index) => `| 行 ${index + 1} | 值 ${index + 1} |`).join("\n"),
    "### 依据",
    "```ts\nconst complete = true;\n```",
    "### 过程原文",
    "这段过程原文不应进入简报摘要。",
    "### 下一步",
    "先复核再决定。",
  ].join("\n\n");

  const compact = renderMarkdown(summary, true);
  assert.ok(compact.includes("这里是结论段") && compact.includes("结尾标记。"), "compact must not cut a paragraph at punctuation");
  assert.ok(compact.includes("行 10") && compact.includes("值 10"), "compact must keep the table complete");
  assert.ok(compact.includes("const complete = true;"), "compact must keep the code block complete");
  assert.ok(compact.includes("先复核再决定。"), "compact must keep the next step");
  assert.ok(!compact.includes("这段过程原文不应进入简报摘要。"), "compact should omit the verbose middle section");
  const compactWithoutRoles = renderMarkdown(summary, true, false);
  assert.ok(compactWithoutRoles.includes("结尾标记。") && !compactWithoutRoles.includes("这段过程原文不应进入简报摘要。"));
  const full = renderMarkdown(summary, false);
  assert.ok(full.includes("这段过程原文不应进入简报摘要。") && full.includes("行 10") && full.includes("const complete = true;"));

  const now = Date.now();
  const commit = "a".repeat(40), tree = "b".repeat(40);
  const event = (id: number, kind: RoomEvent["kind"], actorType: RoomEvent["actorType"], actorId: string,
    contentText: string, payload?: unknown): RoomEvent => ({
    id, roomId: "reading", workspaceId: "ws", seq: id, kind, actorType, actorId, mandateEpoch: 1, contentText, payload, createdAt: now,
  });
  const human = event(1, "human_message", "human", "operator", "修好导出并说明未验证范围。");
  const technical = event(2, "technical_result", "system", "daemon", summary, {
    kind: "change", summary, commit, acceptedAt: now, snapshot: { head: "c".repeat(40), indexTree: tree, worktreeTree: tree },
    evidenceEventIds: [4], limitations: ["导出期间有新数据写入的情况。"], taskSourceEventId: 1, acceptanceRevision: 2,
  });
  const brief = event(3, "briefing", "system", "system", "已经修好，固定数据回归通过。", {
    taskSourceEventId: 1, technicalResultEventId: 2, authorRoleId: "astra", summary: "已经修好，固定数据回归通过。",
    verification: "固定数据回归通过。", files: ["src/export.ts"], commit, tree, evidenceEventIds: [4],
    limitations: ["导出期间有新数据写入的情况。"],
  });
  const test = event(4, "test_result", "system", "daemon", "固定数据回归", { code: 0, output: "固定数据回归通过。", audience: "progress" });
  const neonReply = event(5, "agent_message", "agent", "neon", "旧入口可能也缺 status 列，建议用同一份导出标准再核对一次。",
    { sideDiscussion: true, stopReason: "end_turn" });
  const audit = event(6, "work_audit", "system", "daemon", "旧入口可能漏列",
    { stage: "proposal_review", roleId: "neon", verdict: "disagree", differences: ["旧入口可能漏列"], taskSourceEventId: 1 });
  const room = {
    id: "reading", workspaceId: "ws", title: "阅读", status: "idle", createdAt: now, updatedAt: now,
    sessions: [], liveTurns: [], streamSeq: 0,
    taskState: { roomId: "reading", mandateEpoch: 1, inboxGroup: "idle", team },
  };
  const props = {
    room: { ...room, events: [human, technical, brief, test, neonReply, audit] },
    roles, onOpenSource: () => {}, onStopTurn: () => {}, busy: false, onQuote: () => {},
  };
  const timelineOnly = renderToStaticMarkup(createElement(ChatTimeline, { ...props,
    renderLayout: ({ timeline }: { timeline: unknown }) => timeline }));
  // The compact timeline hides unfocused audit events. Verify the original and its controls in full records.
  const workOnly = renderToStaticMarkup(createElement(ChatTimeline, { ...props, display: "full", recordsOpen: true,
    renderLayout: ({ workTop, workRecords }: { workTop: unknown; workRecords: unknown }) =>
      createElement("div", null, workTop, workRecords) }));

  assert.match(timelineOnly, /class="mh-answer"[^>]*><div class="mh-message-markdown">/u);
  assert.ok(timelineOnly.includes('aria-label="复制 Markdown"') && timelineOnly.includes('aria-label="收起消息"'));
  assert.ok(timelineOnly.includes("完整答复") && !timelineOnly.includes("收起原文"));
  assert.ok(timelineOnly.includes("引用追问") && timelineOnly.includes("让 Neon 解释") && timelineOnly.includes("查看记录"));
  assert.ok(timelineOnly.includes("mh-answer-facts") && timelineOnly.includes("mh-answer-limits"));
  assert.ok(timelineOnly.includes("未验证 · 导出期间有新数据写入的情况。"));
  assert.ok(timelineOnly.includes("回归结果 #4"));
  assert.ok(!timelineOnly.includes('class="mh-result-limit"'), "conversation keeps the panel-only class intact");
  assert.ok(!timelineOnly.includes("这段过程原文不应进入简报摘要。"));
  assert.equal(timelineOnly.match(/带入核实草稿/gu)?.length, 1);

  assert.ok(workOnly.includes('class="mh-result-limit"') && workOnly.includes("查看依据"));
  assert.ok(workOnly.includes("方案复核"));
  assert.ok(workOnly.includes("旧入口可能漏列"));
  assert.equal(timelineOnly.includes("方案复核"), false);
  assert.equal(workOnly.includes("带入核实草稿"), false, "formal review keeps only its registered entry");

  const archived = renderToStaticMarkup(createElement(ChatTimeline, {
    ...props, room: { ...room, archivedAt: now, events: [human, neonReply] }, onQuote: undefined,
    renderLayout: ({ timeline }: { timeline: unknown }) => timeline,
  }));
  assert.equal(archived.includes("带入核实草稿"), false);
  const archivedWithCallback = renderToStaticMarkup(createElement(ChatTimeline, {
    ...props, room: { ...room, archivedAt: now, events: [human, neonReply] },
    renderLayout: ({ timeline }: { timeline: unknown }) => timeline,
  }));
  assert.equal(archivedWithCallback.includes("带入核实草稿"), false);

  console.log("PASS phase3 reading: layered compact answers, complete tables/code, default limits + primary source, ordinary read-only draft prefill, no overwrite, archived/formal boundaries.");
} finally {
  await server.close();
}
