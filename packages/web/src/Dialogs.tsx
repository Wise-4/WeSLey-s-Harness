import { useState } from "react";
import { RotateCcw } from "lucide-react";
import type { DeliveryPreview, PreviousProcessAcknowledgement, RoleProfile, TeamConfig } from "@myharness/shared";
import { applyReading, readingKeys, readingOptions, readingPreferences, type Reading } from "./themes.js";
import { roleOptions, type OverrideInput, type RoleInput, type RolePreset, type RoomDetail, type RoomSummary,
  type Workspace } from "./types.js";
import "./navigation.css";
import "./delivery.css";
import { settings, type FormActions, Modal, Footer, field } from "./DialogFrame.js";
import { type WorkspaceUpdateInput, WorkspacePicker, WorkspaceSettingsForm } from "./WorkspaceSettings.js";
import { TeamSettings, RoleManager, matchingPreset, ModelFields } from "./RoleSettings.js";
import { WorktreeManager, DeliveryForm } from "./WorktreeDelivery.js";

export type DialogRequest =
  | { kind: "workspace" | "room" | "reading" }
  | { kind: "detachProcesses"; roomId: string; title: string; acknowledgement: PreviousProcessAcknowledgement }
  | { kind: "workspaceSettings" | "worktrees"; workspace: Workspace }
  | { kind: "deleteWorkspace"; workspace: Workspace }
  | { kind: "removedWorkspaces" }
  | { kind: "delivery"; room: RoomSummary }
  | { kind: "endTask"; room: RoomSummary; input: import("@myharness/shared").EndTaskInput }
  | { kind: "roles"; roleId?: string }
  | { kind: "renameRoom" | "deleteRoom"; room: RoomSummary }
  | { kind: "team"; room?: RoomSummary; takeoverProposalId?: number }
  | { kind: "override" | "deleteRole"; roleId: string };

export interface DialogsProps {
  dialog: DialogRequest;
  roles: RoleProfile[];
  presets: RolePreset[];
  workspaces: Workspace[];
  workspace?: Workspace;
  room?: RoomDetail;
  onClose(): void;
  onRegisterWorkspace(input: { name: string; projectRoots: string[]; primaryProjectRoot: string }): Promise<void>;
  onCreateRoom(title: string, projectRoot?: string): Promise<void>;
  onRenameRoom(roomId: string, title: string): Promise<void>;
  onDeleteRoom(roomId: string): Promise<void>;
  onDetachProcesses(roomId: string, acknowledgement: PreviousProcessAcknowledgement): Promise<void>;
  onSaveTeam(roomId: string, team: TeamConfig, takeoverProposalId?: number): Promise<void>;
  onSaveWorkspace(workspaceId: string, input: WorkspaceUpdateInput): Promise<void>;
  onHistoryArchived(): void;
  onDeleteWorkspace(workspace: Workspace): Promise<void>;
  onRestoreWorkspace(workspaceId: string): Promise<void>;
  onLoadRemovedWorkspaces(): Promise<void>;
  removedWorkspaces: Workspace[];
  onOpenDirectory(workspaceId: string, worktreeId?: string): Promise<void>;
  onWorktreeRemoved(): void;
  onManageWorktrees(workspace: Workspace): void;
  onConfirmDelivery(roomId: string, preview: DeliveryPreview): Promise<void>;
  onEndTask(roomId: string, input: import("@myharness/shared").EndTaskInput): Promise<void>;
  onSaveRole(input: RoleInput, id?: string): Promise<void>;
  onDeleteRole(roleId: string): Promise<void>;
  onRequestDeleteRole(roleId: string): void;
  onOverrideRole(roleId: string, input: OverrideInput, resumeEpoch?: number): Promise<void>;
  onResetRoleSession(roleId: string): Promise<void>;
}

function ReadingSettings({ close }: { close(): void }) {
  const [settings, setSettings] = useState(() => readingPreferences());
  function choose(next: Reading) {
    setSettings(next);
    applyReading(next, true);
  }
  return <div className="harness-dialog-body harness-reading">
    <div className="harness-type-sample">
      <strong>从上次的进度继续</strong>
      <p>已核对 60 条记录。时间相同时，按 <code>record_id</code> 排序。</p>
    </div>
    {readingKeys.map(key => {
      const { label, choices } = readingOptions[key];
      return <div className="harness-type-choice" role="group" aria-label={label} key={key}>
        <span aria-hidden="true">{label}</span>
        <div className="mh-display-switch">
          {Object.entries(choices).map(([id, text]) => <button key={id} type="button" aria-pressed={settings[key] === id}
            data-dialog-focus={key === "face" && settings[key] === id || undefined}
            onClick={() => choose({ ...settings, [key]: id })}>{text}</button>)}
        </div>
      </div>;
    })}
    <footer>
      <button className="button secondary" type="button" onClick={() => choose(readingPreferences({}))}>恢复默认</button>
      <button className="button primary" type="button" onClick={close}>完成</button>
    </footer>
  </div>;
}

function DialogView({ dialog, roles, presets, workspaces, workspace, room, onClose, onRegisterWorkspace, onCreateRoom, onRenameRoom, onDeleteRoom, onDetachProcesses, onSaveTeam,
  onSaveWorkspace, onOpenDirectory, onWorktreeRemoved, onManageWorktrees, onConfirmDelivery, onEndTask,
  onSaveRole, onDeleteRole, onRequestDeleteRole, onOverrideRole, onResetRoleSession, onHistoryArchived,
  onDeleteWorkspace, onRestoreWorkspace, onLoadRemovedWorkspaces, removedWorkspaces }: DialogsProps) {
  const [modelLoading, setModelLoading] = useState(false);
  const [retryEpoch, setRetryEpoch] = useState<number>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function execute(action: () => Promise<void>, keepOpen = false) {
    if (pending) return;
    setPending(true);
    setError("");
    try {
      await action();
      if (!keepOpen) onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
    }
  }

  const actions: FormActions = {
    pending, error, close: onClose,
    clearError: () => setError(""),
    execute: (action, keepOpen) => { void execute(action, keepOpen); },
    submit: (action) => (event) => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      void execute(() => action(data));
    },
  };

  if (dialog.kind === "endTask") {
    const withdraw = dialog.input.proposalEventId !== undefined;
    const title = withdraw ? "撤回方案" : "结束任务";
    const task = dialog.room.taskState;
    return <Modal title={title} context={dialog.room.title} actions={actions}>
      <form className="harness-dialog-body" onSubmit={actions.submit(()=>onEndTask(dialog.room.id,dialog.input))}>
        <p>{withdraw ? "保留方案原文，撤回后回复 go 不会执行这份方案。" :
          "结束主任务和它的子任务，保留当前对话、分支和所有文件改动。原任务不能再继续，需要重新委托。"}</p>
        {!withdraw && task.organization?.target && <p className="harness-dialog-hint">
          保留分支 · <code>{task.organization.target.defaultBranch}</code></p>}
        {!withdraw && task.worktreePath && <p className="harness-dialog-hint">保留的工作树可从「变更 → Worktree」打开。</p>}
        {!withdraw && task.finalCommitSha && task.finalCommitSha !== task.deliveredTaskSha &&
          <p className="harness-dialog-hint">已验收的待合入提交会继续保留。</p>}
        <Footer actions={actions} label={withdraw ? "确认撤回" : "确认结束"} destructive />
      </form>
    </Modal>;
  }

  if (dialog.kind === "reading") return <Modal title="字体与阅读" context="即时预览，仅保存在当前浏览器。" actions={actions}>
    <ReadingSettings close={actions.close} />
  </Modal>;

  if (dialog.kind === "workspace") {
    return (
      <Modal title="添加工作区" actions={actions} wide>
        <WorkspacePicker actions={actions} onSave={onRegisterWorkspace} workspaces={workspaces} />
      </Modal>
    );
  }

  if (dialog.kind === "room") {
    const projects = workspace?.projects ?? [];
    return (
      <Modal title="新建房间" actions={actions}>
        <form className="harness-dialog-body" onSubmit={actions.submit((data) => onCreateRoom(field(data, "title").trim(),
          field(data, "projectRoot") || undefined))}>
          <label className="harness-field">房间名称<input name="title" placeholder="例如 导出空表修复" required data-dialog-focus /></label>
          {projects.length > 1 && <label className="harness-field">主项目<select className="field" name="projectRoot" defaultValue={projects[0]!.repoRoot}>
            {projects.map((project) => <option key={project.repoRoot} value={project.repoRoot}>{project.name} · {project.repoRoot}</option>)}
          </select><small>主项目负责任务工作树与 Git 交付；其他成员项目可在同一会话中检索、引用和编辑。</small></label>}
          <Footer actions={actions} label="创建房间" />
        </form>
      </Modal>
    );
  }

  if (dialog.kind === "deleteWorkspace") {
    return <Modal title="移除工作区" context={dialog.workspace.name} actions={actions}>
      <div className="harness-dialog-body">
        <p>从侧栏移除「{dialog.workspace.name}」。不会删除本地项目目录、Git 数据、未提交文件、会话或记忆。</p>
        <ul className="harness-folder-selected" aria-label="工作区成员">
          {(dialog.workspace.projects ?? []).map((project) => <li key={project.repoRoot}>
            <span><strong>{project.name}</strong><small>{project.repoRoot}</small></span>
          </li>)}
        </ul>
        <p className="harness-dialog-hint">执行、队列或终端仍在运行时会被阻止。移除后可从「恢复已移除工作区」找回。</p>
        <div className="p2-inline-actions">
          <button type="button" className="button secondary" disabled={actions.pending} onClick={actions.close}>取消</button>
          <button type="button" className="button danger" disabled={actions.pending}
            onClick={() => actions.execute(() => onDeleteWorkspace(dialog.workspace))}>移除工作区</button>
        </div>
      </div>
    </Modal>;
  }

  if (dialog.kind === "removedWorkspaces") {
    return <Modal title="恢复已移除工作区" actions={actions}>
      <div className="harness-dialog-body">
        {removedWorkspaces.length ? <ul className="harness-folder-selected" aria-label="已移除工作区">
          {removedWorkspaces.map((item) => <li key={item.id}>
            <span title={item.repoRoot}><strong>{item.name}</strong><small>{item.repoRoot} · {item.projects?.length ?? 1} 个项目</small></span>
            <button type="button" className="button secondary" disabled={actions.pending}
              onClick={() => actions.execute(() => onRestoreWorkspace(item.id))}>恢复</button>
          </li>)}
        </ul> : <p className="harness-dialog-hint">没有已移除的工作区。</p>}
        <div className="p2-inline-actions">
          <button type="button" className="button secondary" disabled={actions.pending}
            onClick={() => actions.execute(onLoadRemovedWorkspaces, true)}>刷新列表</button>
          <button type="button" className="button secondary" disabled={actions.pending} onClick={actions.close}>关闭</button>
        </div>
      </div>
    </Modal>;
  }

  if (dialog.kind === "workspaceSettings") return <Modal title="工作区设置" context={dialog.workspace.name} actions={actions}>
    <WorkspaceSettingsForm workspace={dialog.workspace} actions={actions} onSave={onSaveWorkspace}
      onOpen={onOpenDirectory} onManage={onManageWorktrees} onHistoryArchived={onHistoryArchived} />
  </Modal>;

  if (dialog.kind === "worktrees") return <Modal title="Worktree 管理" context={dialog.workspace.name} actions={actions} wide>
    <WorktreeManager workspace={dialog.workspace} actions={actions} onOpen={onOpenDirectory} onRemoved={onWorktreeRemoved} />
  </Modal>;

  if (dialog.kind === "detachProcesses") return <Modal title="解除旧进程关联？" context={dialog.title} actions={actions}>
    <form className="harness-dialog-body" onSubmit={actions.submit(() => onDetachProcesses(dialog.roomId, dialog.acknowledgement))}>
      <p>请核对 PID <code>{dialog.acknowledgement.pids.join(", ")}</code> 的归属。解绑后这些进程会继续运行，房间将恢复原状态。</p>
      <p className="harness-dialog-hint">如果旧任务仍在写文件，继续执行或消费排队消息可能造成并发写入。</p>
      <Footer actions={actions} label="已核对，确认解绑" destructive />
    </form>
  </Modal>;

  if (dialog.kind === "delivery") return <Modal title="本地合入预检" context={dialog.room.title} actions={actions}>
    <DeliveryForm roomId={dialog.room.id} actions={actions} onConfirm={onConfirmDelivery} />
  </Modal>;

  if (dialog.kind === "renameRoom") {
    return (
      <Modal title="重命名房间" actions={actions}>
        <form className="harness-dialog-body" onSubmit={actions.submit((data) => onRenameRoom(dialog.room.id, field(data, "title").trim()))}>
          <label className="harness-field">房间名称<input name="title" defaultValue={dialog.room.title} required data-dialog-focus /></label>
          <Footer actions={actions} label="保存名称" />
        </form>
      </Modal>
    );
  }

  if (dialog.kind === "deleteRoom") {
    return (
      <Modal title="删除房间" context={dialog.room.title} actions={actions}>
        <form className="harness-dialog-body" onSubmit={actions.submit(() => onDeleteRoom(dialog.room.id))}>
          <p className="harness-dialog-hint">此房间的消息、方案、记忆和检查点将永久删除。已合入的任务分支会一并清理，未合入的提交会保留在本地分支上。</p>
          <Footer actions={actions} label="删除房间" destructive />
        </form>
      </Modal>
    );
  }

  if (dialog.kind === "team") return <Modal title="团队配置" context={dialog.room?.title} actions={actions}>
    <TeamSettings room={room?.id === dialog.room?.id ? room : dialog.room} roles={roles} actions={actions} onSave={onSaveTeam}
      takeoverProposalId={dialog.takeoverProposalId} />
  </Modal>;

  if (dialog.kind === "roles") {
    return (
      <Modal title="角色管理" context="角色配置在所有工作区共用。" actions={actions} wide={!!roles.length}>
        <RoleManager roles={roles} presets={presets} roleId={dialog.roleId} workspace={workspace} room={room}
          actions={actions} onSave={onSaveRole} onRequestDelete={onRequestDeleteRole} />
      </Modal>
    );
  }

  if (dialog.kind === "deleteRole") {
    const role = roles.find(({ id }) => id === dialog.roleId);
    return (
      <Modal title="删除角色" context={role && `${role.displayName} · @${role.handle}`} actions={actions}>
        <form className="harness-dialog-body" onSubmit={actions.submit(() => onDeleteRole(dialog.roleId))}>
          <p className="harness-dialog-hint">将移除角色配置及关联会话。</p>
          <Footer actions={actions} label="删除角色" destructive />
        </form>
      </Modal>
    );
  }

  if (dialog.kind === "override") {
    const role = roles.find(({ id }) => id === dialog.roleId);
    const override = room?.sessions.find(({ roleId }) => roleId === dialog.roleId)?.override;
    const failed = room && !room.hasActiveJob && (room.status === "paused" || room.status === "awaiting_approval") &&
      room.taskState.organization?.nodes.some(node=>node.roleId === dialog.roleId && (node.workerStage === "failed" || node.status === "failed"));
    const preset = role && matchingPreset(role, presets);
    return (
      <Modal title={role ? `@${role.handle} 的会话设置` : "角色会话设置"} context={room ? `仅应用于当前房间 · ${room.title}` : "仅应用于当前房间"}
        actions={actions}>
        {role && room ? (
          <form className="harness-dialog-body" onSubmit={actions.submit((data) => onOverrideRole(role.id, settings(data), failed ? retryEpoch : undefined))}>
            <ModelFields key={role.id} preset={preset} roles={roles} initial={override} inherit={role}
              history={model => roleOptions(room, role, preset, model)} onLoading={setModelLoading} />
            <details className="harness-command-panel">
              <summary>重置角色会话</summary>
              <p className="harness-dialog-hint">此角色下次使用持久会话时会新建会话。房间聊天记录、模型设置和任务都会保留。</p>
              <button type="button" className="button secondary" disabled={actions.pending || room.hasActiveJob || room.status === "needs_check" || room.status === "stopping"}
                onClick={() => actions.execute(() => onResetRoleSession(role.id))}><RotateCcw size={14} aria-hidden="true" />确认重置会话</button>
            </details>
            {failed && <label className="mh-target-warning">
              <input type="checkbox" checked={retryEpoch!==undefined} onChange={e=>setRetryEpoch(e.target.checked ? room.taskState.mandateEpoch : undefined)}/>
              保存后恢复原任务，保留已完成的分工和交付目标
            </label>}
            <Footer actions={actions} label={failed && retryEpoch!==undefined ? "保存并恢复原任务" : "保存覆盖"} disabled={modelLoading} reset={override ? () => onOverrideRole(role.id, {}) : undefined} />
          </form>
        ) : <p className="harness-dialog-body harness-dialog-hint">当前房间或角色不可用。</p>}
      </Modal>
    );
  }

}

export function Dialogs(props: DialogsProps) {
  const { dialog } = props;
  const key = "roleId" in dialog ? dialog.roleId : "room" in dialog ? dialog.room?.id : "workspace" in dialog ? dialog.workspace.id : undefined;
  return <DialogView key={`${dialog.kind}:${key ?? ""}`} {...props} />;
}
