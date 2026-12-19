import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DecisionCard, ExecutionNode, InboxGroup, OperatorState, OrganizationState, RoleProfile, TeamConfig } from "../../packages/shared/src/index.js";
import { HttpError, roleInput } from "../../packages/server/src/runtime/inputs.js";
import { buildAcceptanceView } from "../../packages/server/src/runtime/acceptance.js";
import { composeRolePrompt, RoomRuntime } from "../../packages/server/src/runtime/room-runtime.js";
import { startDaemon } from "../../packages/server/src/index.js";
import { Store } from "../../packages/server/src/storage/store.js";
import { McpBridge } from "../../packages/server/src/transport/mcp-bridge.js";
import type { RoomEvent } from "../../packages/server/src/storage/store.js";

interface TestStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

interface ProfileModule {
  readOperatorProfile(): { name: string; avatar?: string };
  saveOperatorProfile(profile: { name: string; avatar?: string }): { name: string; avatar?: string };
  readSidebarCollapsed(): boolean;
  saveSidebarCollapsed(collapsed: boolean): void;
}

const webRequire = createRequire(new URL("../../packages/web/package.json", import.meta.url));
const { createServer } = await import(webRequire.resolve("vite"));
const { createElement } = await import(webRequire.resolve("react"));
const { renderToStaticMarkup } = await import(webRequire.resolve("react-dom/server"));

const values = new Map<string, string>();
(globalThis as { localStorage?: TestStorage }).localStorage = {
  getItem: (key) => values.get(key) ?? null,
  setItem: (key, value) => { values.set(key, value); },
};

const role: RoleProfile = {
  id: "astra", handle: "astra", displayName: "Astra", avatar: "prism",
  acpCommand: "fixture", acpArgs: [], rolePrompt: "Fixture", profileVersion: 1, defaultAccess: "discuss",
};
const roles = [role, ...["neon", "worker"].map((id) => ({ ...role, id, handle: id, displayName: id }))];
const team: TeamConfig = { neonRoleId: "neon", astraRoleId: "astra", subagentRoleIds: ["worker"], maxConcurrency: 20 };
const workspace = { id: "ws", name: "Repo", repoRoot: "/tmp/repo", defaultBranch: "main", createdAt: 0 };
const room = {
  id: "room", workspaceId: "ws", title: "演示房间", status: "idle" as const, taskState: { roomId: "room", mandateEpoch: 1, inboxGroup: "idle" as InboxGroup }, createdAt: 0, updatedAt: 0,
};

const server = await createServer({
  root: fileURLToPath(new URL("../../packages/web", import.meta.url)),
  server: { middlewareMode: true, hmr: false, ws: false, watch: null, preTransformRequests: false },
});
let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
let data = "";
try {
  const { Composer } = await server.ssrLoadModule("/src/chat/Composer.tsx");
  const { ChatTimeline } = await server.ssrLoadModule("/src/chat/ChatTimeline.tsx");
  const { Dialogs } = await server.ssrLoadModule("/src/settings/Dialogs.tsx");
  const { Sidebar } = await server.ssrLoadModule("/src/app/Sidebar.tsx");
  const { ProfileDialog } = await server.ssrLoadModule("/src/settings/Profile.tsx");
  const { RoleAvatar } = await server.ssrLoadModule("/src/shared/Avatar.tsx");
  const { ExecutionTree, NodeDetails, Verification } = await server.ssrLoadModule("/src/stage/LiveStage.tsx");
  const { RoomProgress } = await server.ssrLoadModule("/src/stage/RoomProgress.tsx");
  const { FileBrowser } = await server.ssrLoadModule("/src/stage/FileBrowser.tsx");
  const { readTheme, themes } = await server.ssrLoadModule("/src/shared/themes.ts");
  const preferences = await server.ssrLoadModule("/src/shared/preferences.ts") as ProfileModule;

  assert.deepEqual(preferences.readOperatorProfile(), { name: "你" });
  assert.deepEqual(preferences.saveOperatorProfile({ name: " 小林 ", avatar: "prism" }), { name: "小林", avatar: "prism" });
  assert.deepEqual(preferences.readOperatorProfile(), { name: "小林", avatar: "prism" });
  preferences.saveOperatorProfile({ name: "   " });
  assert.equal(preferences.readOperatorProfile().name, "你");
  preferences.saveSidebarCollapsed(true);
  assert.equal(preferences.readSidebarCollapsed(), true);
  preferences.saveSidebarCollapsed(false);
  assert.equal(preferences.readSidebarCollapsed(), false);
  assert.equal(themes.length, 2);
  for (const [key, theme] of [["obsidian", "dark"], ["warm", "dark"], ["crystal", "light"], ["alabaster", "light"], ["unknown", "dark"]] as const) {
    values.set("myharness.theme", key);
    assert.equal(readTheme(), theme);
  }

  const composer = renderToStaticMarkup(createElement(Composer, {
    room: { ...room, taskState: { ...room.taskState, team: { ...team, neonRoleId: undefined } }, sessions: [], events: [], liveTurns: [], streamSeq: 0 },
    roles: [role], sending: false, onSend: async () => {},
  }));
  assert(!composer.includes("mh-composer-highlight"));
  assert(!composer.includes("本聊天模型"));
  assert(!composer.includes("测试命令"));
  assert(!composer.includes("mh-room-role"));
  assert(composer.includes("mh-composer-route") && composer.includes("@astra"));
  assert(composer.includes("mh-composer-input"));
  assert(composer.includes("mh-composer-bar"));
  assert(composer.includes('aria-label="Markdown 源码"'));
  assert(composer.includes('aria-label="添加图片"'));
  assert(composer.includes('aria-label="点名角色"'));
  assert(!composer.includes('aria-label="消息模式"'));

  const configuredRoom = { ...room, taskState: { ...room.taskState, team } };
  const settings = renderToStaticMarkup(createElement(Dialogs, {
    dialog: { kind: "team", room: configuredRoom }, roles,
    room: configuredRoom, onClose: () => {},
  }));
  assert(settings.includes("解说与复检 Neon（可选）") && settings.includes("负责人 Astra") && settings.includes("执行池"));
  assert(settings.includes('value="20"') && settings.includes("保存团队") && settings.includes("新房间默认"));
  assert(settings.includes("留空 = 由 astra 从全部角色中自主选择"));
  const renderDefaults = (defaultTeam: TeamConfig | null = null, teamRevision = 0) => renderToStaticMarkup(createElement(Dialogs, {
    dialog: { kind: "team" }, roles, onClose: () => {}, operatorStateReady: true, defaultTeam, teamRevision,
  }));
  assert(renderDefaults().includes('value="10"'));
  assert(!renderDefaults().includes('type="checkbox" checked'));
  assert.match(renderDefaults(), /<button class="button primary" type="submit">保存默认团队<\/button>/u);
  assert(renderDefaults(team, 1).includes('value="20"'));
  const pendingDefaults = renderToStaticMarkup(createElement(Dialogs, { dialog: { kind: "team" }, roles, onClose: () => {}, operatorStateReady: false }));
  assert(pendingDefaults.includes("正在加载默认团队") && !pendingDefaults.includes("保存默认团队"));

  const humanEvent: RoomEvent = {
    id: 1, roomId: "room", workspaceId: "ws", seq: 1, kind: "human_message", actorType: "human",
    actorId: "operator", mandateEpoch: 1, contentText: "@astra 看一下", createdAt: Date.now(),
  };
  const agentEvent: RoomEvent = {
    id: 2, roomId: "room", workspaceId: "ws", seq: 2, kind: "agent_message", actorType: "agent",
    actorId: role.id, mandateEpoch: 1, contentText: "好的", createdAt: Date.now(),
  };
  const decision: DecisionCard = { id: "choice", kind: "functional", question: "继续使用现有接口？",
    options: [{ id: "keep", label: "沿用接口" }, { id: "switch", label: "切换接口" }] };
  const now = Date.now();
  const nodes: ExecutionNode[] = [
    { id: "n", tier: "astra", roleId: "astra", status: "waiting", summary: "等待拍板", startedAt: now - 4000 },
    { id: "a", tier: "astra", parentId: "n", roleId: "astra", status: "completed",
      summary: "### 验证通过\n\n- [验证报告](https://example.com/report)\n- **接口兼容**\n\n第五行\n第六行只在展开后可见",
      startedAt: now - 3500, endedAt: now - 1000 },
    ...["child-a", "child-b"].map((id): ExecutionNode => ({ id, tier: "subagent", parentId: "a", roleId: "worker", status: "completed",
      goal: "**迁移导出字段**", summary: id, startedAt: now - 2000, endedAt: now - 1000, changes: " 1 file changed, 2 insertions(+)" })),
  ];
  const organization: OrganizationState = { phase: "decision", request: "修复导出", revisionCount: 2, nodes, decision,
    assignment: { background: "### 旧接口仍在使用", goal: "```ts\nconst result = true;\n```", constraints: ["保留旧接口"], preferences: "" },
    evidence: { head: "head", tree: "tree", indexTree: "tree", files: [], stat: "", verification: "pnpm test exit=0\npassed",
      exitCode: 0, test: { command: "pnpm", args: ["test"] } } };
  const decisionEvent: RoomEvent = { ...agentEvent, kind: "decision_requested", id: 4, seq: 4, actorType: "system", payload: decision };
  const completedChoice: RoomEvent = { ...humanEvent, id: 5, seq: 5, contentText: decision.options[0]?.label,
    payload: { cardId: decision.id, optionId: "keep" } };
  const timelineProps = {
    room: { ...configuredRoom, taskState: { ...configuredRoom.taskState, organization },
      events: [humanEvent, { ...agentEvent, payload: { requestEventId: humanEvent.id } },
        { ...agentEvent, id: 3, seq: 3, actorId: "worker", contentText: "子任务内部输出", payload: { instanceId: "child-a" } }, decisionEvent],
      sessions: [], streamSeq: 4, liveTurns: [] },
    roles, operator: { name: "小林", avatar: "prism" },
    onOpenSource: () => {}, onStopTurn: () => {}, busy: false, onDecide: async () => {},
  };
  const timeline = renderToStaticMarkup(createElement(ChatTimeline, timelineProps));
  const longHistory = Array.from({ length: 10_000 }, (_, index) => ({
    ...humanEvent, id: index + 1, seq: index + 1, contentText: "历史消息 " + (index + 1),
  }));
  // 已结束的任务在换版后仍可回看历史，但新清单尚未通过。
  const acceptance = buildAcceptanceView({ acceptance: [{ item: "核实导出文件", stage: "local" }], acceptanceRevision: 2 });
  assert(acceptance.summary.blocked);
  const progressRoom = {
    ...configuredRoom, events: [], liveTurns: [], mainlineView: { stage: "done", goal: "核对导出", constraints: [], acceptance },
    taskState: { ...configuredRoom.taskState, taskSourceEventId: humanEvent.id, organization: {
      phase: "done", nodes: [], request: "核对导出", engineering: { stage: "accept", acceptanceRevision: 2,
        acceptance: acceptance.rows, result: { kind: "change", summary: "上版已完成", limitations: [], evidenceEventIds: [] } },
    } },
  };
  for (const [verdict, label] of [["adopt", "采纳"], ["reject", "驳回"], ["insufficient", "证据不足"]] as const) {
    const item = { id: 7, createdAt: now, kind: "work_audit", stage: "review_resolution", verdict, taskSourceEventId: humanEvent.id };
    const html = renderToStaticMarkup(createElement(RoomProgress, {
      room: progressRoom, roles, plan: {}, timeline: true, milestones: { ready: true, items: [item] },
    }));
    assert(!html.includes("改动已验收") && !html.includes('data-tone="done"'), "失效清单不能显示验收通过");
    assert(html.includes(label) && !html.includes("审查要求修订"), "时间线应区分定向复核结论 " + verdict);
  }
  // 只加载尾页时，材料可能不在前端窗口内。服务端作出的补证判断应保持有效。
  const proposal = { eventId: 3, version: 1, title: "核对导出", status: "open" };
  const opinion = { eventId: 4, proposalEventId: 3, roleId: "neon", verdict: "disagree", status: "open",
    differences: ["核实文件列"], evidenceEventIds: [], resolution: { verdict: "insufficient", eventId: 5,
      summary: "缺少样本", evidenceEventIds: [], roleId: "astra" } };
  function renderReview(canRecheck: boolean, checking = false) {
    return renderToStaticMarkup(createElement(RoomProgress, {
      room: { ...configuredRoom, events: longHistory.slice(-60), hasMoreEvents: true, liveTurns: [],
        taskState: { ...configuredRoom.taskState, mainline: { proposal, reviews: [opinion] } },
        mainlineView: { constraints: [], openReviewCount: 1, reviews: [{ eventId: opinion.eventId, checking, canRecheck }] } },
      plan: { preview: proposal }, timeline: false, roles,
    }));
  }
  assert(renderReview(true).includes("再次让 Astra 核实"));
  assert(!renderReview(false).includes("再次让 Astra 核实"));
  assert.match(renderReview(true, true), /正在核实|排队中|已排队/u);
  const staleNotice = { ...agentEvent, kind: "work_progress", actorType: "system",
    contentText: "本次核实的方案已换版", payload: { stage: "review_stale", audience: "progress" } };
  const stale = renderToStaticMarkup(createElement(ChatTimeline, { ...timelineProps,
    room: { ...timelineProps.room, events: [humanEvent, staleNotice] } }));
  assert(stale.includes("复核未写回") && stale.includes(staleNotice.contentText),
    "主线变化导致核实失效时，用户应在消息里看到原因");
  const started = performance.now();
  const longTimeline = renderToStaticMarkup(createElement(ChatTimeline, {
    ...timelineProps, display: "timeline", room: { ...timelineProps.room, events: longHistory },
  }));
  const rendered = longTimeline.match(/mh-message--human/gu)?.length ?? 0;
  assert(rendered > 0 && rendered <= 48, `Expected at most 48 initial history rows, rendered ${rendered}`);
  assert(longTimeline.includes("历史消息 10000"));
  assert(longTimeline.includes("待我拍板"));
  console.log(`Timeline SSR: ${rendered}/${longHistory.length} rows, ${(performance.now() - started).toFixed(1)} ms`);
  assert(timeline.includes("mh-message--human") && timeline.includes("mh-message--agent"));
  assert(timeline.includes("mh-human-text") && timeline.includes("小林") && timeline.includes("Astra"));
  assert(timeline.includes("待我拍板") && timeline.includes("沿用接口") && timeline.includes("切换接口"));
  assert(timeline.includes("mh-process") && !timeline.includes("子任务内部输出"));
  assert(timeline.includes('aria-label="收起消息"'));
  assert(timeline.includes('aria-label="复制 Markdown"'));
  assert(renderToStaticMarkup(createElement(ChatTimeline, { ...timelineProps, display: "full" })).includes("子任务内部输出"));
  const dupNeon = { ...agentEvent, id: 10, seq: 10, actorId: "neon", mandateEpoch: 7, contentText: "已完成直接答复" };
  const dupBrief = { id: 11, seq: 11, roomId: room.id, mandateEpoch: 7, kind: "briefing", actorType: "system", actorId: "system",
    contentText: "已完成直接答复", payload: { summary: "已完成直接答复", files: [], verification: "" }, createdAt: now };
  const timelineDedup = renderToStaticMarkup(createElement(ChatTimeline, { ...timelineProps, display: "timeline",
    room: { ...timelineProps.room, events: [humanEvent, dupNeon, dupBrief] } }));
  assert.equal(timelineDedup.match(/已完成直接答复/gu)?.length, 1);

  const resolved = renderToStaticMarkup(createElement(ChatTimeline, { ...timelineProps, room: { ...timelineProps.room,
    events: [...timelineProps.room.events, completedChoice], taskState: { ...configuredRoom.taskState, organization: { ...organization, decision: undefined } } } }));
  assert(resolved.includes("已拍板") && resolved.includes('aria-pressed="true"'));
  const snapshotCard = renderToStaticMarkup(createElement(ChatTimeline, { ...timelineProps, room: { ...timelineProps.room, events: [] } }));
  assert(snapshotCard.includes(decision.question));

  const tree = renderToStaticMarkup(createElement(ExecutionTree, { nodes, roles, updatedAt: now, selectedId: "child-b", onSelect: () => {} }));
  assert(tree.indexOf("neon · @neon") < tree.indexOf("astra · @astra"));
  assert.equal(tree.match(/class="mh-stage-node"/gu)?.length, 4);
  assert(tree.includes('aria-pressed="true"') && tree.includes("1 file changed"));
  const { retainHistory, roomUpdate } = await server.ssrLoadModule("/src/shared/use-room.ts");
  const runningWorker = { ...nodes[2]!, status: "running", summary: "running display summary" };
  const observed = retainHistory(undefined, { ...timelineProps.room,
    taskState: { ...configuredRoom.taskState, organization: { ...organization, nodes: [runningWorker] } } });
  const completed = roomUpdate(observed, { type: "room.state_changed", seq: 5, ts: now,
    payload: { status: "idle", taskState: { ...configuredRoom.taskState, organization } } });
  assert.equal(completed.taskState.organization.nodes.find(({ id }: ExecutionNode) => id === "child-a").goal, runningWorker.goal);
  const child = renderToStaticMarkup(createElement(NodeDetails, { node: nodes[2], role: roles[2], organization, updatedAt: now, onModel: () => {} }));
  assert(child.includes("子任务目标") && child.includes("<strong>迁移导出字段</strong>"));

  const details = renderToStaticMarkup(createElement(NodeDetails, { node: nodes[1], role, organization, updatedAt: now, onModel: () => {} }));
  assert(details.includes("返工 2 轮") && details.includes("保留旧接口") && details.includes("回归验证通过") && details.includes("pnpm test exit=0"));
  assert(details.includes("<h3>旧接口仍在使用</h3>") && details.includes("<h3>验证通过</h3>") && details.includes("language-ts"));
  assert(details.includes('<a href="https://example.com/report"') && details.includes("<strong>接口兼容</strong>"));
  assert(details.includes("展开全部") && !details.includes("第六行只在展开后可见"));
  assert(renderToStaticMarkup(createElement(Verification, { evidence: { ...organization.evidence, exitCode: 7 } })).includes("回归验证失败"));
  assert.equal(renderToStaticMarkup(createElement(Verification, {})), "");
  assert.equal(renderToStaticMarkup(createElement(ExecutionTree, { nodes: [], roles, updatedAt: now, onSelect: () => {} })), "");
  const { roomParticipants, ParticipantDetails } = await server.ssrLoadModule("/src/stage/LiveStage.tsx");
  const participants = roomParticipants({
    agentParticipants: [{ roleId: "worker", turns: 1, lastAt: now }],
    liveTurns: [{ roleId: "neon", turnId: "live", startedAt: now, lastSeq: 0, text: "回复中", thought: "", tool: [], configOptions: [] }],
  }, roles);
  assert.deepEqual(participants.map(({ roleId }: { roleId: string }) => roleId).sort(), ["neon", "worker"]);
  const participantTree = renderToStaticMarkup(createElement(ExecutionTree, {
    nodes: [], roles, updatedAt: now, onSelect: () => {}, participants, onSelectParticipant: () => {},
  }));
  assert(participantTree.includes("房间参与角色") && participantTree.includes("mh-participant-node"));
  assert(participantTree.includes("@worker") && participantTree.includes("直聊回复") === false);
  const participantDetails = renderToStaticMarkup(createElement(ParticipantDetails, {
    participant: participants.find(({ roleId }: { roleId: string }) => roleId === "worker"), updatedAt: now, onModel: () => {},
  }));
  assert(participantDetails.includes("会话设置") && participantDetails.includes("1 轮发言"));
  const files = renderToStaticMarkup(createElement(FileBrowser, { room: timelineProps.room }));
  assert(files.includes("主仓库") && files.includes("任务工作区") && files.includes('aria-label="搜索文件名"'));
  assert(files.includes('aria-label="刷新文件树"') && !files.includes("<select"));
  assert.match(files, /<button type="button" aria-pressed="true">主仓库<\/button>/u);
  const taskFiles = renderToStaticMarkup(createElement(FileBrowser, { room: {
    ...timelineProps.room, taskState: { ...timelineProps.room.taskState, worktreePath: "/tmp/fixture worktree" },
  } }));
  assert(taskFiles.includes("/tmp/fixture worktree") && taskFiles.includes('aria-label="复制路径"'));
  assert.match(taskFiles, /<button type="button" aria-pressed="true">任务工作区<\/button>/u);

  const sidebar = renderToStaticMarkup(createElement(Sidebar, {
    workspaces: [workspace], rooms: [{ ...room, taskState: { ...room.taskState, inboxGroup: "merge" } },
      { ...room, id: "running", title: "后台任务", lastActivityId: 10, taskState: { ...room.taskState, inboxGroup: "running" } },
      { ...room, id: "choice", title: "设计确认", taskState: { ...room.taskState, inboxGroup: "decision" } }],
    readActivity: {}, theme: "dark", profile: { name: "小林", avatar: "prism" }, workspaceId: "ws", roomId: "room",
    onWorkspaceChange: () => {}, onRoomChange: () => {}, onAddWorkspace: () => {}, onWorkspaceSettings: () => {},
    onAddRoom: () => {}, onManageRoles: () => {}, onRenameRoom: () => {}, onDeleteRoom: () => {},
    onConfigureTeam: () => {}, onOpenProfile: () => {}, onThemeChange: () => {}, onCollapseSidebar: () => {},
  }));
  assert.equal(sidebar.match(/class="mh-section-count"/gu)?.length, 3);
  assert(sidebar.indexOf("待我拍板") < sidebar.indexOf("执行中") && sidebar.indexOf("执行中") < sidebar.indexOf("待合入"));
  assert(!sidebar.includes('data-group="idle"') && !sidebar.includes("mh-team-list"));
  assert(sidebar.includes("演示房间") && sidebar.includes("个人资料") && sidebar.includes("小林"));
  assert(sidebar.includes("有未读消息") && sidebar.includes("团队配置"));
  assert(sidebar.includes("Straw") && sidebar.includes('aria-label="收起侧栏"') && sidebar.includes("mh-brand-mark"));

  const profileDialog = renderToStaticMarkup(createElement(ProfileDialog, {
    profile: { name: "小林", avatar: "prism" }, onSave: () => {}, onClose: () => {},
  }));
  assert(profileDialog.includes("个人资料") && profileDialog.includes("我的显示名称") && profileDialog.includes("选择本地图片头像"));

  const imageAvatar = renderToStaticMarkup(createElement(RoleAvatar, {
    role: { handle: "operator", displayName: "我", avatar: "data:image/png;base64,iVBORw0KGgo=" },
  }));
  assert(imageAvatar.includes("mh-role-avatar-image"));

  assert.equal(roleInput({ handle: "empty", displayName: "Empty", acpCommand: "fixture", acpArgs: [], rolePrompt: "" }).rolePrompt, "");
  assert.throws(() => roleInput({ handle: "empty", displayName: "Empty", acpCommand: "fixture", acpArgs: [], rolePrompt: "a\0b" }),
    (error: unknown) => error instanceof HttpError && error.status === 400);
  const emptyPrompt = composeRolePrompt("", "astra", "readonly");
  assert(emptyPrompt.startsWith("You are @astra"));
  assert(!emptyPrompt.startsWith("\n"));
  assert(composeRolePrompt("  \n", "astra", "readonly").startsWith("You are @astra"));
  assert(composeRolePrompt("Custom", "astra", "edit").startsWith("Custom\n\nYou are @astra"));
  assert(composeRolePrompt("Custom", "astra", "edit").includes("authorized to edit"));

  console.log("Workbench UI (SSR): themes, inbox, optional team pool, composer, briefing, decisions, execution tree, Markdown and file panel passed.");

  data = await mkdtemp(join(tmpdir(), "myharness-v4-prism-"));
  daemon = await startDaemon(data, 0);
  async function request(path: string, body: unknown, method: "POST" | "PATCH" = "POST") {
    const response = await fetch(daemon!.url + "/api" + path, {
      method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
    });
    return { status: response.status, body: await response.json() as { id?: string; rolePrompt?: string; defaultTeam?: TeamConfig | null; teamRevision?: number } };
  }
  async function readOperatorState() {
    const response = await fetch(daemon!.url + "/api/operator-state", { signal: AbortSignal.timeout(10_000) });
    assert.equal(response.status, 200);
    return await response.json() as OperatorState;
  }
  const created = await request("/roles", { handle: "空提示", displayName: "空提示", acpCommand: process.execPath, acpArgs: [], rolePrompt: "" });
  assert.equal(created.status, 201);
  assert.equal(created.body.rolePrompt, "");
  const rejected = await request("/roles", { handle: "坏提示", displayName: "坏提示", acpCommand: process.execPath, acpArgs: [], rolePrompt: "a\0b" });
  assert.equal(rejected.status, 400);
  const dismissMissing = await request("/rooms/missing-room/dismiss-notice", {});
  assert.equal(dismissMissing.status, 404);
  const teamRoles = await Promise.all(["astra", "neon", "worker"].map(handle => request("/roles", {
    handle, displayName: handle, acpCommand: process.execPath, acpArgs: [], rolePrompt: "",
  })));
  assert(teamRoles.every(({ status }) => status === 201));
  const persistedTeam: TeamConfig = { neonRoleId: teamRoles[1]!.body.id!, astraRoleId: teamRoles[0]!.body.id!,
    subagentRoleIds: [teamRoles[2]!.body.id!], maxConcurrency: 20 };
  const savedTeam = await request("/operator-state", { defaultTeam: persistedTeam, expectedTeamRevision: 0 }, "PATCH");
  assert.equal(savedTeam.status, 200);
  assert.deepEqual(savedTeam.body.defaultTeam, persistedTeam);
  assert.equal(savedTeam.body.teamRevision, 1);
  assert.deepEqual((await readOperatorState()).defaultTeam, persistedTeam);
  await daemon!.close();
  daemon = await startDaemon(data, 0);
  const restartedTeam = await readOperatorState();
  assert.deepEqual(restartedTeam.defaultTeam, persistedTeam);
  assert.equal(restartedTeam.teamRevision, 1);

  // Direct conversations have no resumable organization: a daemon restart must
  // return them to idle instead of pinning a permanent interrupted banner.
  const recoveryDir = await mkdtemp(join(tmpdir(), "myharness-v4-recovery-"));
  const recoveryStore = new Store(join(recoveryDir, "data.sqlite"));
  const runtime = new RoomRuntime(recoveryStore, recoveryDir, new McpBridge());
  const at = Date.now();
  try {
    recoveryStore.workspaces.putWorkspace({ id: "recover-ws", name: "Recovery", repoRoot: recoveryDir, defaultBranch: "main", createdAt: at });
    recoveryStore.rooms.createRoom({
      id: "recover-room", workspaceId: "recover-ws", title: "直聊恢复", status: "discussing", createdAt: at, updatedAt: at,
      taskState: { roomId: "recover-room", mandateEpoch: 1, inboxGroup: "running" },
    });
    await runtime.recover();
    const recovered = recoveryStore.rooms.getRoom("recover-room")!;
    assert.equal(recovered.status, "idle");
    assert.equal(recovered.taskState.pauseReason, undefined);
    assert.equal(recoveryStore.roomEvents.roomEventPage("recover-room", undefined, 10).events.filter(({ kind }) => kind === "restart_detected").length, 1);
    recoveryStore.rooms.updateRoom({ ...recovered, status: "paused", taskState: { ...recovered.taskState, pauseReason: "boom" }, updatedAt: Date.now() });
    const dismissed = await runtime.dismissNotice("recover-room");
    assert.equal(dismissed.status, "idle");
    assert.equal(dismissed.taskState.pauseReason, undefined);
  } finally {
    await runtime.close();
    recoveryStore.close();
    await rm(recoveryDir, { recursive: true, force: true });
  }

  console.log("V4 Prism (SSR + API): empty role prompt creation, prompt assembly without leading blank lines, operator profile and sidebar persistence passed.");
} finally {
  await server.close();
  await daemon?.close();
  if (data) await rm(data, { recursive: true, force: true });
}
