import { AlertTriangle, ArrowLeft, Check, CircleAlert, FolderGit2, MessageSquare, Network, Play, RefreshCw, RotateCcw, X } from "lucide-react";
import type { PreviousProcessAcknowledgement, RoleProfile, RoomResumeInput, RoomStatus } from "@myharness/shared";
import type { AppAlert, SourceReturn } from "./app-model.js";
import { RoomNotificationToast, useRoomNotifications } from "./RoomNotifications.js";
import { statusLabels, type RoomDetail, type RoomEvent, type Workspace } from "../shared/types.js";

export interface NoticesProps {
  room: RoomDetail;
  roles: RoleProfile[];
  busy: boolean;
  onResume(input?: RoomResumeInput): void;
  onEndTask(): void;
  onAsk(): void;
  onTeam(): void;
  onModel(roleId: string): void;
  onDismiss(): void;
  onRecheck(): void;
  onDetach(acknowledgement: PreviousProcessAcknowledgement): void;
}

export function Notices({ room, roles, busy, onResume, onEndTask, onAsk, onTeam, onModel, onDismiss, onRecheck, onDetach }: NoticesProps) {
  const { taskState, status } = room;
  const recoveryId = taskState.processCheck?.recoveryId;
  const pids = taskState.ownedProcessIds;
  const taskPaused = status === "paused" || status === "interrupted_on_restart" || status === "awaiting_approval";
  const resumeTarget = room.resumeTarget;
  const direct = resumeTarget?.kind === "conversation" && !room.hasActiveJob && !taskState.processCheck && status !== "stopping" && !room.archivedAt
    ? resumeTarget : undefined;
  if (taskState.organization?.decision && !taskState.processCheck && !direct) return null;
  if (taskPaused || status === "needs_check" || direct) {
    const quotaRole = status === "awaiting_approval" ? taskState.organization?.nodes.findLast(({ status }) => status === "failed")?.roleId : undefined;
    const restart = status === "interrupted_on_restart" ? room.events.findLast(({ kind }) => kind === "restart_detected")?.payload as {
      previousStatus?: RoomStatus; diff?: { files?: string[] }; testCommand?: string; testExitCode?: number;
    } | undefined : undefined;
    const canResume = taskPaused && !room.archivedAt && !taskState.processCheck && !taskState.organization?.decision &&
      taskState.organization && taskState.organization.phase !== "done";
    const directHandle = direct && roles.find((role) => role.id === direct.roleId)?.handle;
    const owner = room.organizationResumeRoleId ?? (resumeTarget?.kind === "organization" ? resumeTarget.roleId : undefined);
    const ownerHandle = owner && roles.find((role) => role.id === owner)?.handle;
    const partner = canResume && !direct && !room.hasActiveJob && room.conversationRoleId
      ? roles.find((role) => role.id === room.conversationRoleId)?.handle : undefined;
    const taskTitle = status === "awaiting_approval" ? "任务等待处理" : statusLabels[status];
    const separateTitle = status === "awaiting_approval" ? "主任务等待处理" : "主任务已暂停";
    const mainLabel = ownerHandle ? `恢复 @${ownerHandle} 的主任务` : "恢复主任务";
    const reason = taskState.pauseReason === "Stopped by operator" ? "你已停止任务。"
      : taskState.pauseReason === "Turn stopped by operator" ? "你已停止上一回合。" : taskState.pauseReason?.split("\nACP stderr:")[0];
    const restartDetails = restart && <dl className="restart-summary">
      {restart.previousStatus && <div><dt>中断前阶段</dt><dd>{statusLabels[restart.previousStatus]}</dd></div>}
      {restart.diff?.files && <div><dt>已改文件</dt><dd>{restart.diff.files.length}</dd></div>}
      {restart.testCommand && <div><dt>测试</dt><dd>{restart.testExitCode === undefined ? "暂无结果" : `退出 ${restart.testExitCode}`}</dd></div>}
    </dl>;
    const continueDialogue = direct && <button type="button" className="button secondary" disabled={busy}
      onClick={() => onResume({ target: "conversation", requestEventId: direct.requestEventId })}><Play size={15} />
      {direct.reconcile ? `核对 ${directHandle ? "@" + directHandle + " 的" : ""}中断现场` : directHandle ? `继续与 @${directHandle} 对话` : "继续上次直聊"}</button>;
    const resumeMain = canResume && !room.hasActiveJob && <button type="button" className="button secondary" disabled={busy}
      onClick={() => onResume({ target: "organization" })}><Play size={15} />{mainLabel}</button>;
    const askAgain = partner && <button type="button" className="button secondary" disabled={busy} onClick={onAsk}>接着问 @{partner}</button>;
    const switchModel = quotaRole && <button type="button" className="button secondary" onClick={() => onModel(quotaRole)}>本聊天切模</button>;
    if (room.displayState) {
      if (!continueDialogue && !canResume) return null;
      return <section className="room-task-context" aria-label="对话与主任务">
        {continueDialogue}{askAgain}
        {canResume && <details>
          <summary>后台主任务{ownerHandle && ` · @${ownerHandle}`}</summary>
          <div><span>{separateTitle}{reason && `：${reason}`}</span>{restartDetails}{switchModel}{resumeMain}
            {taskState.taskSourceEventId && <button type="button" className="button secondary" disabled={busy}
              onClick={onEndTask}>结束后台任务</button>}</div>
        </details>}
      </section>;
    }
    return <section className="room-notices" aria-label="任务状态"><div className="notice">
      <AlertTriangle size={16} aria-hidden="true" /><div className="notice-content">
        <strong>{direct ? "上次直聊未完成" : partner && ownerHandle ? `@${ownerHandle} 的${separateTitle}` : taskTitle}</strong>
        {partner && <p>当前与 @{partner} 对话，直接输入即可。</p>}
        {(taskPaused || taskState.processCheck) && reason && <p>{direct ? "主任务：" : ""}{reason}</p>}
        {restartDetails}
      </div>
      {switchModel}{askAgain}{continueDialogue}{resumeMain}
      {taskState.processCheck && <button type="button" className="button secondary"
        disabled={busy || room.hasActiveJob} onClick={onRecheck}><RotateCcw size={14} aria-hidden="true" />重新核对进程</button>}
      {recoveryId && pids?.length ? <button type="button" className="button secondary"
        disabled={busy || room.hasActiveJob} onClick={() => onDetach({ recoveryId, pids })}>人工核对并解绑…</button> : null}
      {!direct && !room.hasActiveJob && !taskState.processCheck && (!canResume || taskState.pauseReason) && <button type="button" className="icon-button notice-dismiss" aria-label="忽略提示" title="忽略提示"
        disabled={busy} onClick={onDismiss}><X size={14} aria-hidden="true" /></button>}
    </div></section>;
  }
  if (!taskState.team) return <section className="room-notices" aria-label="团队配置">
    <div className="notice"><Network size={18} aria-hidden="true" />
      <div className="notice-content"><strong>为房间指定主脑与执行池</strong></div>
      <button type="button" className="button secondary" onClick={onTeam}>配置团队</button>
    </div>
  </section>;
  return null;
}

interface RoomPanelStatusProps {
  sourceReturn?: SourceReturn;
  workspaceId?: string;
  source?: RoomEvent;
  onReturnFromSource(): void;
  loadError: string;
  onRetryLoad(): void;
  alert?: AppAlert;
  notifications: ReturnType<typeof useRoomNotifications>;
  busy: boolean;
  onDismissAlert(): void;
}

export function RoomPanelStatus({ sourceReturn, workspaceId, source, onReturnFromSource, loadError, onRetryLoad, alert, notifications, busy, onDismissAlert }: RoomPanelStatusProps) {
  return <>
    {sourceReturn && <div className="mh-source-return">
      <button type="button" onClick={onReturnFromSource}><ArrowLeft size={14} /><span>返回 {sourceReturn.label}</span></button>
      <small>{workspaceId === sourceReturn.workspaceId ? "原话" : "跨工作区引用"}{source && " · #" + source.id}</small>
    </div>}
    {loadError && <div className="flash-error" role="alert">
      <CircleAlert size={17} /><span>{loadError}</span>
      <button type="button" className="button secondary" onClick={onRetryLoad}><RefreshCw size={14} />重试</button>
    </div>}
    {(alert || notifications.latest) && <div className="mh-toast-region">
      <RoomNotificationToast controls={notifications} />
      {alert && <div className="mh-toast" data-tone={alert.tone} role={alert.tone === "error" ? "alert" : "status"}>
        {alert.tone === "error" ? <CircleAlert size={16} aria-hidden="true" /> : <Check size={16} aria-hidden="true" />}
        <span>{alert.text}</span>
        {alert.action && <button type="button" className="button secondary" disabled={busy} onClick={() => {
          const action = alert.action;
          onDismissAlert();
          action?.run();
        }}>{alert.action.label}</button>}
        <button type="button" className="icon-button" aria-label="关闭提示" onClick={onDismissAlert}><X size={14} /></button>
      </div>}
    </div>}
  </>;
}

interface WorkspaceEmptyProps {
  roomId?: string;
  missingWorkspace: boolean;
  workspace?: Workspace;
  workspaces: Workspace[];
  onOpenWorkspace(id: string): void;
  onLoadRemovedWorkspaces(): void;
  onCreate(kind: "room" | "workspace"): void;
}

export function WorkspaceEmpty({ roomId, missingWorkspace, workspace, workspaces, onOpenWorkspace, onLoadRemovedWorkspaces, onCreate }: WorkspaceEmptyProps) {
  return <div className="workspace-empty">
    <div className="empty-icon">{workspace ? <MessageSquare size={29} /> : <FolderGit2 size={29} />}</div>
    <h2>{roomId ? "正在加载房间" : missingWorkspace ? "工作区不可用" : workspace ? "新建协作房间" : "添加本地工作区"}</h2>
    {!roomId && <p>{missingWorkspace ? "这个链接指向的工作区已被移除或不存在。请选择现有工作区，或恢复已移除的工作区。"
      : workspace ? "一个房间讨论一件事，方案、执行和验证都会留在这里。" : "选择一个本地 Git 仓库，为任务建立独立的工作树。"}</p>}
    {!roomId && (missingWorkspace ? <div className="mh-inline-actions">
      {workspaces[0] && <button type="button" className="button primary" onClick={() => onOpenWorkspace(workspaces[0]!.id)}>打开 {workspaces[0]!.name}</button>}
      <button type="button" className="button secondary" onClick={onLoadRemovedWorkspaces}>恢复已移除工作区</button>
    </div> : <button type="button" className="button primary" onClick={() => onCreate(workspace ? "room" : "workspace")}>
      {workspace ? "新建房间" : "添加工作区"}
    </button>)}
  </div>;
}
