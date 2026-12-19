import { useEffect, useState } from "react";
import type { DeliveryPreview, ManagedWorktree, WorktreePruneResult } from "@myharness/shared";
import { api, errorText, roomPath, workspacePath } from "./api.js";
import { statusLabels, type Workspace } from "./types.js";
import type { DialogsProps } from "./dialog-types.js";
import { type FormActions, Footer } from "./DialogFrame.js";

const worktreeGroups = [
  { id: "active", title: "活跃" },
  { id: "merged", title: "已合入" },
  { id: "idle", title: "可回收" },
  { id: "undelivered", title: "未交付" },
] as const;

function worktreeGroup(tree: ManagedWorktree) {
  switch (tree.category) {
    case "active": case "merged": case "idle": return tree.category;
    default: return "undelivered";
  }
}

export function WorktreeManager({ workspace, actions, onOpen, onRemoved }: {
  workspace: Workspace; actions: FormActions; onOpen: DialogsProps["onOpenDirectory"]; onRemoved: DialogsProps["onWorktreeRemoved"];
}) {
  const path = workspacePath(workspace.id) + "/worktrees";
  const [trees, setTrees] = useState<ManagedWorktree[]>();
  const [confirmation, setConfirmation] = useState<string>();
  const [archive, setArchive] = useState<string>();
  const [confirmPrune, setConfirmPrune] = useState(false);
  const [pruned, setPruned] = useState<WorktreePruneResult>();
  const eligible = trees?.filter(({ canPrune }) => canPrune).length ?? 0;
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void api<ManagedWorktree[]>(path, { signal: controller.signal }).then(setTrees).catch((error: unknown) => {
      if (!controller.signal.aborted) setError(errorText(error));
    });
    return () => controller.abort();
  }, [path, revision]);

  function clean(tree: ManagedWorktree) {
    actions.execute(async () => {
      setConfirmation(undefined);
      try {
        const result = await api<{ archivePath?: string }>(path + "/" + encodeURIComponent(tree.id), {
          method: "DELETE", body: { expectedHead: tree.head, confirmDirty: tree.dirty },
        });
        setArchive(result.archivePath);
        setTrees((current) => current?.filter(({ id }) => id !== tree.id));
        onRemoved();
      } finally {
        setRevision((value) => value + 1);
      }
    }, true);
  }

  function prune() {
    actions.execute(async () => {
      setConfirmPrune(false);
      setPruned(undefined);
      try {
        const result = await api<WorktreePruneResult>(path + "/prune", { body: {} });
        setPruned(result);
        setTrees((current) => current?.filter(({ id }) => !result.removed.includes(id)));
        if (result.removed.length) onRemoved();
      } finally {
        setRevision((value) => value + 1);
      }
    }, true);
  }

  return <div className="harness-dialog-body">
    {error && <p className="harness-dialog-error" role="alert">{error}</p>}
    {actions.error && <p className="harness-dialog-error" role="alert">{actions.error}</p>}
    {archive && <p className="harness-dialog-hint" role="status">未提交改动已归档至 <code>{archive}</code></p>}
    {!trees ? !error && <p role="status">正在读取 Worktree…</p> : !trees.length && <p>当前工作区没有受管 Worktree。</p>}
    {pruned && <div role="status" className="harness-dialog-hint">
      已清理 {pruned.removed.length} 项{pruned.skipped.length > 0 ? `，跳过 ${pruned.skipped.length} 项。` : "。"}
      {pruned.skipped.map(({ id, reason }) => <p key={id}>{reason}</p>)}
    </div>}
    {worktreeGroups.map(({ id, title }) => {
      const group = trees?.filter((tree) => worktreeGroup(tree) === id);
      if (!group?.length) return null;
      return <section className="p2-worktree-group" key={id} aria-label={title}>
        <h3>{title} <span>{group.length}</span></h3>
        <ul className="p2-worktree-list">
          {group.map((tree) => <li key={tree.id}>
            <div className="p2-worktree-meta">
              <strong>{tree.branch}</strong>
              <span>{tree.roomTitle ?? "未关联当前任务"} · {tree.roomStatus ? statusLabels[tree.roomStatus] : "废弃"} · {tree.dirty ? "有未提交改动" : "干净"}</span>
              <code title={tree.path}>{tree.path}</code>
            </div>
            <div className="p2-inline-actions">
              <button type="button" className="button secondary" disabled={actions.pending}
                onClick={() => actions.execute(() => onOpen(workspace.id, tree.id), true)}>打开</button>
              <button type="button" className="button secondary" disabled={actions.pending || !tree.canClean}
                title={tree.canClean ? undefined : "任务尚未完成或工作树正在使用"}
                onClick={() => tree.dirty ? setConfirmation(tree.id) : clean(tree)}>清理</button>
            </div>
            {confirmation === tree.id && <div className="p2-worktree-confirm">
              <p>该 Worktree 含未提交改动。确认后会把完整现场移到本地归档。</p>
              <button type="button" className="button secondary" onClick={() => setConfirmation(undefined)}>取消</button>
              <button type="button" className="button danger" disabled={actions.pending} onClick={() => clean(tree)}>确认归档并清理</button>
            </div>}
          </li>)}
        </ul>
      </section>;
    })}
    {confirmPrune && <div className="p2-worktree-confirm">
      <p>清理已合入或闲置的干净工作树。保留本地分支与未交付改动。</p>
      <button type="button" className="button secondary" disabled={actions.pending} onClick={() => setConfirmPrune(false)}>取消</button>
      <button type="button" className="button danger" disabled={actions.pending} onClick={prune}>确认清理</button>
    </div>}
    <div className="harness-dialog-actions">
      <button type="button" className="button secondary" disabled={actions.pending || !eligible}
        onClick={() => { actions.clearError(); setConfirmPrune(true); }}>清理闲置工作树</button>
      <button type="button" className="button secondary" disabled={actions.pending} onClick={() => { setError(""); setRevision((value) => value + 1); }}>刷新列表</button>
      <button type="button" className="button secondary" disabled={actions.pending} onClick={actions.close}>关闭</button>
    </div>
  </div>;
}

const mergeLabels: Record<DeliveryPreview["mode"], string> = {
  fast_forward: "快进合并", merge_commit: "创建合并提交", already_merged: "已包含该提交", conflict: "有合并冲突",
};

export function DeliveryForm({ roomId, actions, onConfirm }: {
  roomId: string; actions: FormActions; onConfirm: DialogsProps["onConfirmDelivery"];
}) {
  const [preview, setPreview] = useState<DeliveryPreview>();
  const [other, setOther] = useState("");
  const [changing, setChanging] = useState(false);
  const staleBase = !!preview?.targetVersion && preview.mode!=="already_merged" && preview.baseHead!==preview.defaultHead;
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void api<DeliveryPreview>(roomPath(roomId) + "/delivery/preflight", { signal: controller.signal }).then(setPreview)
      .catch((error: unknown) => { if (!controller.signal.aborted) setError(errorText(error)); });
    return () => controller.abort();
  }, [roomId, revision]);
  return <form className="harness-dialog-body" onSubmit={(event) => {
    event.preventDefault();
    if (preview && !staleBase && !changing && !other && preview.mode !== "conflict" && preview.mode !== "already_merged") actions.execute(() => onConfirm(roomId, preview));
  }}>
    {preview ? <>
      <dl className="p2-merge-summary">
        {preview.baseHead && <div><dt>任务起点</dt><dd><code>{preview.baseBranch ?? preview.originalBranch} · {preview.baseHead.slice(0,12)}</code></dd></div>}
        {preview.originalBranch && preview.originalBranch!==preview.defaultBranch && <div><dt>原交付目标</dt><dd><code>{preview.originalBranch}</code></dd></div>}
        {preview.proposedBranch && preview.proposedBranch!==preview.defaultBranch && <div><dt>方案中的分支</dt><dd><code>{preview.proposedBranch}</code></dd></div>}
        <div><dt>目标分支</dt><dd><code>{preview.defaultBranch} · {preview.defaultHead.slice(0, 12)}</code></dd></div>
        <div><dt>验收提交</dt><dd><code title={preview.taskBranch + " · " + preview.taskHead}>{preview.taskHead.slice(0, 12)}</code></dd></div>
        <div><dt>预检结果</dt><dd>{mergeLabels[preview.mode]}</dd></div>
      </dl>
      {preview.proposedBranch && preview.proposedBranch!==preview.defaultBranch &&
        <p className="harness-dialog-error" role="status">当前交付目标与方案中的分支不同，请核对实际要更新的分支。</p>}
      {!!preview.alternatives?.length && <div className="mh-delivery-choice">
        <label className="harness-field">调整交付目标
          <select value={other} disabled={actions.pending || changing} onChange={e=>{setOther(e.target.value);actions.clearError()}}>
            <option value="">保留 {preview.defaultBranch}</option>
            {preview.alternatives.map(b=><option key={b.branch} value={b.branch}>{b.branch}{b.checkedOut ? "" : " · 创建独立检出"}</option>)}
          </select>
        </label>
        {other && <>
          <p className="harness-dialog-hint">将交给 <code>{other}</code>。这一步只调整目标，保留原目录和分支。</p>
          <button type="button" className="button secondary" disabled={changing || actions.pending} onClick={async()=>{
            setChanging(true);
            try {
              const next = await api<DeliveryPreview>(roomPath(roomId)+"/delivery/target",{body:{
                branch:other,expectedBranch:preview.defaultBranch,expectedTargetVersion:preview.targetVersion,
                expectedDefaultHead:preview.defaultHead,expectedTaskHead:preview.taskHead,
              }});
              setPreview(next); setOther(""); setError(""); actions.clearError();
            } catch(cause) { setError(errorText(cause));setPreview(undefined);setOther(""); }
            finally {setChanging(false)}
          }}>{changing ? "正在核对…" : "更改目标并重新预检"}</button>
        </>}
      </div>}
      {staleBase ? <p role="alert" className="harness-dialog-error">目标分支已偏离任务起点，请重新验证，不会直接合入。</p> : preview.targetVersion && <p role="status" className="harness-dialog-hint">目标已调整并完成预检，确认合并仅更新 {preview.defaultBranch}。</p>}
      {preview.conflicts.length > 0 && <ul className="p2-conflict-list" aria-label="冲突文件">
        {preview.conflicts.map((path) => <li key={path}><code>{path}</code></li>)}
      </ul>}
      <p className="harness-dialog-hint">确认时会重新检查提交和目标工作树，只执行本地合并。</p>
    </> : error ? <p className="harness-dialog-error" role="alert">{error}</p> : <p role="status">正在预检合并…</p>}
    {(actions.error || error || staleBase || preview?.mode === "conflict") && <button type="button" className="button secondary" disabled={actions.pending} onClick={() => {
      setPreview(undefined); setOther(""); setError(""); actions.clearError(); setRevision((value) => value + 1);
    }}>重新预检</button>}
    <Footer actions={actions} disabled={staleBase || changing || !!other || !preview || preview.mode === "conflict" || preview.mode === "already_merged"} label="确认合并" />
  </form>;
}
