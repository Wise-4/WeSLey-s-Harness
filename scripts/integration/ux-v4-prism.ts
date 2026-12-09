import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { RoleProfile } from "../../packages/shared/src/index.js";
import { HttpError, roleInput } from "../../packages/server/src/runtime/inputs.js";
import { composeRolePrompt } from "../../packages/server/src/runtime/room-runtime.js";
import { startDaemon } from "../../packages/server/src/index.js";
import type { RoomEvent } from "../../packages/server/src/storage/store.js";

interface TestStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

interface ProfileModule {
  readOperatorProfile(): { name: string; avatar?: string };
  saveOperatorProfile(profile: { name: string; avatar?: string }): { name: string; avatar?: string };
  readSidebarSections(): { workspaces: boolean; rooms: boolean; team: boolean };
  saveSidebarSections(sections: { workspaces: boolean; rooms: boolean; team: boolean }): void;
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
const workspace = { id: "ws", name: "Repo", repoRoot: "/tmp/repo", defaultBranch: "main", createdAt: 0 };
const room = {
  id: "room", workspaceId: "ws", title: "演示房间", status: "idle" as const, taskState: {}, createdAt: 0, updatedAt: 0,
};

const server = await createServer({
  root: fileURLToPath(new URL("../../packages/web", import.meta.url)),
  server: { middlewareMode: true, hmr: false, ws: false, watch: null, preTransformRequests: false },
});
let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
let data = "";
try {
  const { Composer, ChatTimeline } = await server.ssrLoadModule("/src/Chat.tsx");
  const { Dialogs } = await server.ssrLoadModule("/src/Dialogs.tsx");
  const { Sidebar } = await server.ssrLoadModule("/src/Sidebar.tsx");
  const { ProfileDialog } = await server.ssrLoadModule("/src/Profile.tsx");
  const { RoleAvatar } = await server.ssrLoadModule("/src/Avatar.tsx");
  const preferences = await server.ssrLoadModule("/src/preferences.ts") as ProfileModule;

  assert.deepEqual(preferences.readOperatorProfile(), { name: "你" });
  assert.deepEqual(preferences.saveOperatorProfile({ name: " 小林 ", avatar: "prism" }), { name: "小林", avatar: "prism" });
  assert.deepEqual(preferences.readOperatorProfile(), { name: "小林", avatar: "prism" });
  preferences.saveOperatorProfile({ name: "   " });
  assert.equal(preferences.readOperatorProfile().name, "你");
  preferences.saveSidebarCollapsed(true);
  assert.equal(preferences.readSidebarCollapsed(), true);
  preferences.saveSidebarCollapsed(false);
  assert.equal(preferences.readSidebarCollapsed(), false);
  preferences.saveSidebarSections({ workspaces: false, rooms: true, team: false });
  assert.deepEqual(preferences.readSidebarSections(), { workspaces: false, rooms: true, team: false });

  const composer = renderToStaticMarkup(createElement(Composer, {
    room: { ...room, sessions: [], events: [], liveTurns: [], streamSeq: 0 },
    roles: [role], sending: false, onSend: async () => {},
  }));
  assert(!composer.includes("mh-composer-highlight"));
  assert(!composer.includes("本聊天模型"));
  assert(!composer.includes("测试命令"));
  assert(!composer.includes("mh-room-role"));
  assert(!composer.includes("mh-composer-hint"));
  assert(composer.includes('rows="2"'));
  assert(composer.includes("mh-composer-bar"));
  assert(composer.includes('aria-label="发消息"'));
  assert(composer.includes('aria-label="Markdown 预览"'));
  assert(composer.includes('aria-label="添加图片"'));
  assert(composer.includes('aria-label="点名角色"'));
  assert(!composer.includes('aria-label="消息模式"'));

  const team = { neonRoleId: "neon", astraRoleId: "astra", subagentRoleIds: ["worker"], maxConcurrency: 20 };
  const configuredRoom = { ...room, taskState: { team } };
  const settings = renderToStaticMarkup(createElement(Dialogs, {
    dialog: { kind: "team", room: configuredRoom }, roles: [role, ...["neon", "worker"].map((id) => ({ ...role, id, handle: id }))],
    room: configuredRoom, onClose: () => {},
  }));
  assert(settings.includes("交互主脑 neon") && settings.includes("工程主脑 astra") && settings.includes("执行池"));
  assert(settings.includes('value="20"') && settings.includes("保存团队"));

  const humanEvent: RoomEvent = {
    id: 1, roomId: "room", workspaceId: "ws", seq: 1, kind: "human_message", actorType: "human",
    actorId: "operator", mandateEpoch: 1, contentText: "@astra 看一下", createdAt: Date.now(),
  };
  const agentEvent: RoomEvent = {
    id: 2, roomId: "room", workspaceId: "ws", seq: 2, kind: "agent_message", actorType: "agent",
    actorId: role.id, mandateEpoch: 1, contentText: "好的", createdAt: Date.now(),
  };
  const timeline = renderToStaticMarkup(createElement(ChatTimeline, {
    room: { ...room, events: [humanEvent, agentEvent], sessions: [], streamSeq: 2, liveTurns: [] },
    roles: [role], operator: { name: "小林", avatar: "prism" },
    onOpenSource: () => {}, onStopTurn: () => {}, onRetry: () => {}, retryBusy: false,
  }));
  assert(timeline.includes("mh-message--human") && timeline.includes("mh-message--agent"));
  assert(timeline.includes("mh-human-text") && timeline.includes("小林") && timeline.includes("Astra"));

  const sidebar = renderToStaticMarkup(createElement(Sidebar, {
    workspaces: [workspace], rooms: [room], roles: [role], activeRoleIds: [], theme: "obsidian",
    profile: { name: "小林", avatar: "prism" }, room: { ...room, sessions: [], events: [], liveTurns: [], streamSeq: 0 },
    workspaceId: "ws", roomId: "room",
    onWorkspaceChange: () => {}, onRoomChange: () => {}, onAddWorkspace: () => {}, onWorkspaceSettings: () => {},
    onAddRoom: () => {}, onManageRoles: () => {}, onRenameRoom: () => {}, onDeleteRoom: () => {}, onMention: () => {},
    onConfigureRole: () => {}, onOverrideRole: () => {}, onOpenProfile: () => {}, onThemeChange: () => {},
  }));
  assert(sidebar.includes("harness-section-count"));
  assert(sidebar.includes('aria-expanded="false"'));
  assert(!sidebar.includes("演示房间"));
  assert(sidebar.includes("个人资料") && sidebar.includes("小林"));
  assert(sidebar.includes('aria-label="临时切换 @astra 的模型"'));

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

  data = await mkdtemp(join(tmpdir(), "myharness-v4-prism-"));
  daemon = await startDaemon(data, 0);
  async function request(path: string, body: unknown) {
    const response = await fetch(daemon!.url + "/api" + path, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
    });
    return { status: response.status, body: await response.json() as { rolePrompt?: string } };
  }
  const created = await request("/roles", { handle: "空提示", displayName: "空提示", acpCommand: process.execPath, acpArgs: [], rolePrompt: "" });
  assert.equal(created.status, 201);
  assert.equal(created.body.rolePrompt, "");
  const rejected = await request("/roles", { handle: "坏提示", displayName: "坏提示", acpCommand: process.execPath, acpArgs: [], rolePrompt: "a\0b" });
  assert.equal(rejected.status, 400);

  console.log("V4 Prism (SSR + API): empty role prompt creation, prompt assembly without leading blank lines, compact composer, human/agent alignment, profile persistence and sidebar collapse passed.");
} finally {
  await server.close();
  await daemon?.close();
  if (data) await rm(data, { recursive: true, force: true });
}
