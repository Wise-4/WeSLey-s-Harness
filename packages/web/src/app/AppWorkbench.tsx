import { FolderOpen, GitBranch, GitMerge, RotateCcw } from "lucide-react";
import { lazy, Suspense, type ComponentProps, type ReactNode } from "react";
import type { RoomDetail, Workspace } from "../shared/types.js";
import type { TerminalUpdate } from "../shared/use-room.js";

const ChatTimeline = lazy(() => import("../chat/ChatTimeline.js").then(({ ChatTimeline }) => ({ default: ChatTimeline })));
const Composer = lazy(() => import("../chat/Composer.js").then(({ Composer }) => ({ default: Composer })));
const Inspector = lazy(() => import("../stage/Inspector.js").then(({ Inspector }) => ({ default: Inspector })));
const TerminalDrawer = lazy(() => import("../stage/TerminalDrawer.js"));

type ChatTimelineComponentProps = ComponentProps<typeof ChatTimeline>;
type TimelineWorkbenchProps = Omit<ChatTimelineComponentProps, "room" | "recordsOpen" | "renderLayout">;
type LayoutSlots = Parameters<NonNullable<ChatTimelineComponentProps["renderLayout"]>>[0];

interface InspectorWorkbenchExtras {
  open: boolean;
  connection: "connecting" | "online" | "reconnecting";
  terminalOpen: boolean;
  terminalUpdate?: TerminalUpdate;
  onCloseTerminal(): void;
  onOpenDelivery(): void;
  onOpenDirectory(workspaceId: string, worktreeId?: string): void;
  onOpenWorktrees(workspace: Workspace): void;
  onResetTask(id: string): void;
}

type InspectorWorkbenchProps = Omit<ComponentProps<typeof Inspector>,
  "room" | "archived" | "busy" | "roles" | "workTop" | "workRecords" | "onRecordsVisible" |
  "terminal" | "onDelivery" | "deliveryActions"> & InspectorWorkbenchExtras;

type ComposerWorkbenchProps = Omit<ComponentProps<typeof Composer>, "room" | "roles" | "sending"> & {
  busy: boolean;
  onRestore(): void;
};

interface RoomWorkbenchProps {
  room: RoomDetail;
  workspace?: Workspace;
  selectedArchived: boolean;
  recordsOpen: boolean;
  onRecordsVisible(open: boolean): void;
  panelChrome: ReactNode;
  timeline: TimelineWorkbenchProps;
  inspector: InspectorWorkbenchProps;
  composer: ComposerWorkbenchProps;
}

function ArchivedComposer({ busy, onRestore }: { busy: boolean; onRestore(): void }) {
  return <div className="mh-composer-wrap">
    <div className="mh-composer">
      <textarea className="mh-composer-input" rows={1} aria-label="发消息" disabled placeholder="房间已归档，请先点击「恢复房间」。" />
      <div className="mh-composer-bar"><button type="button" className="button secondary" disabled={busy}
        onClick={onRestore}>恢复房间</button></div>
    </div>
  </div>;
}

function StageDeliveryActions({ room, workspace, busy, onOpenDelivery, onOpenDirectory, onOpenWorktrees, onResetTask }: {
  room: RoomDetail;
  workspace: Workspace;
  busy: boolean;
  onOpenDelivery(): void;
  onOpenDirectory(workspaceId: string, worktreeId?: string): void;
  onOpenWorktrees(workspace: Workspace): void;
  onResetTask(id: string): void;
}) {
  return <div className="mh-stage-toolbar-actions">
    {room.taskState.inboxGroup === "merge" && <button type="button" className="button primary mh-stage-merge-btn" disabled={busy || room.hasActiveJob}
      onClick={onOpenDelivery}><GitMerge size={14} aria-hidden="true" />
      {room.taskState.deliveryTarget || room.taskState.organization?.target ? "预检合入目标分支" : "合入默认分支"}</button>}
    <button type="button" className="mh-stage-ghost-btn" title="在本地打开目录" onClick={() => {
      const id = room.taskState.worktreePath && room.taskState.taskBranch?.slice("feat/myharness-".length);
      onOpenDirectory(workspace.id, id);
    }}><FolderOpen size={13} aria-hidden="true" />打开目录</button>
    <button type="button" className="mh-stage-ghost-btn" title="管理任务 Worktree"
      onClick={() => onOpenWorktrees(workspace)}><GitBranch size={13} aria-hidden="true" />Worktree</button>
    {(!room.taskState.organization || room.taskState.organization.phase === "done") && (room.taskState.taskBranch || room.taskState.organization) &&
      <button type="button" className="mh-stage-ghost-btn" title="清空当前任务状态" disabled={busy || room.hasActiveJob ||
        (room.status !== "idle" && room.status !== "paused" && room.status !== "awaiting_approval" && room.status !== "interrupted_on_restart")}
        onClick={() => onResetTask(room.id)}><RotateCcw size={13} aria-hidden="true" />清空任务</button>}
  </div>;
}

export function RoomWorkbench({ room, workspace, selectedArchived, recordsOpen, onRecordsVisible, panelChrome, timeline, inspector, composer }: RoomWorkbenchProps) {
  const { ref: composerRef, busy: composerBusy, onRestore, ...composerProps } = composer;
  const { open: inspectorOpen, connection, terminalOpen, terminalUpdate, onCloseTerminal, onOpenDelivery,
    onOpenDirectory, onOpenWorktrees, onResetTask, ...inspectorProps } = inspector;
  const renderLayout = ({ timeline: timelineNode, workTop, workRecords }: LayoutSlots) => (
    <>
      <main className="room-panel mh-room-panel">
        {panelChrome}
        {timelineNode}
        {selectedArchived ? <ArchivedComposer busy={composerBusy} onRestore={onRestore} /> : (
          <Composer {...composerProps} ref={composerRef} key={"composer-" + room.id} room={room} roles={timeline.roles} sending={composerBusy} />
        )}
      </main>
      {inspectorOpen && <Suspense fallback={null}>
        <Inspector {...inspectorProps} room={room} archived={selectedArchived} busy={composerBusy} roles={timeline.roles}
          workTop={workTop} workRecords={workRecords} onRecordsVisible={onRecordsVisible}
          terminal={terminalOpen && <Suspense fallback={null}><TerminalDrawer key={room.id} roomId={room.id} connected={connection === "online"} update={terminalUpdate}
            repoPath={room.projectRoot ?? workspace?.repoRoot} worktreePath={room.taskState.worktreePath} onClose={onCloseTerminal} /></Suspense>}
          onDelivery={!selectedArchived && room.taskState.inboxGroup === "merge" ? onOpenDelivery : undefined}
          deliveryActions={workspace && <StageDeliveryActions room={room} workspace={workspace} busy={composerBusy} onOpenDelivery={onOpenDelivery}
            onOpenDirectory={onOpenDirectory} onOpenWorktrees={onOpenWorktrees} onResetTask={onResetTask} />} />
      </Suspense>}
    </>
  );

  return <Suspense fallback={<main className="room-panel mh-room-panel">{panelChrome}<div className="workspace-empty" role="status"><p>正在加载房间消息…</p></div></main>}>
    <ChatTimeline {...timeline} key={"timeline-" + room.id} room={room} recordsOpen={recordsOpen} inspectorOpen={inspectorOpen}
      onSend={selectedArchived ? undefined : timeline.onSend} onQuote={selectedArchived ? undefined : timeline.onQuote}
      renderLayout={renderLayout} />
  </Suspense>;
}
