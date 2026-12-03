import { X } from "lucide-react";
import { useLayoutEffect, useRef, useState, type FormEvent } from "react";
import type { RoleProfile, RoomUpdateInput } from "@myharness/shared";
import { errorText } from "./api.js";
import type { RoomDetail } from "./types.js";

type LeaderSettings = Pick<RoomUpdateInput, "leaderRoleId" | "leaderAutoApprove">;

export default function LeaderSettingsDialog({ room, roles, onSave, onClose }: {
  room: RoomDetail;
  roles: RoleProfile[];
  onSave(input: LeaderSettings): Promise<void>;
  onClose(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const roleSelect = useRef<HTMLSelectElement>(null);
  const [leaderRoleId, selectLeader] = useState(room.taskState.leaderRoleId ?? "");
  const [autoApprove, setAutoApprove] = useState(!!room.taskState.leaderAutoApprove);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    roleSelect.current?.focus();
    return () => element.close();
  }, []);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setError("");
    try {
      await onSave({ leaderRoleId: leaderRoleId || null, leaderAutoApprove: !!leaderRoleId && autoApprove });
      onClose();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setPending(false);
    }
  }

  return <dialog ref={dialog} className="harness-dialog" aria-labelledby="leader-settings-title"
    onCancel={(event) => { event.preventDefault(); if (!pending) onClose(); }}>
    <header className="harness-dialog-head">
      <div><h2 id="leader-settings-title">房间 Leader</h2><p>自动模式下，未点名其他角色的消息由 Leader 接单。</p></div>
      <button type="button" className="icon-button" aria-label="关闭 Leader 设置" onClick={onClose} disabled={pending}>
        <X size={18} aria-hidden="true" />
      </button>
    </header>
    <form className="harness-dialog-body" onSubmit={(event) => { void save(event); }}>
      <section className="harness-form-section">
        <h3>接单方式</h3>
        <label className="harness-field">Leader 角色
          <select ref={roleSelect} className="field" value={leaderRoleId} disabled={pending} onChange={(event) => {
            selectLeader(event.currentTarget.value);
            if (!event.currentTarget.value) setAutoApprove(false);
          }}>
            <option value="">未设置</option>
            {roles.map(({ id, handle, displayName }) => <option key={id} value={id}>@{handle} · {displayName}</option>)}
          </select>
        </label>
        <label className="mh-leader-approve">
          <input type="checkbox" checked={autoApprove && !!leaderRoleId} disabled={!leaderRoleId || pending}
            onChange={(event) => setAutoApprove(event.currentTarget.checked)} />自动采纳 Leader 的开工方案
        </label>
        <p className="harness-dialog-hint">关闭时先审阅方案。消息中的只读和人工确认要求优先。</p>
      </section>
      {error && <p className="harness-dialog-error" role="alert">{error}</p>}
      <div className="harness-dialog-actions">
        <button type="button" className="button secondary" disabled={pending} onClick={onClose}>取消</button>
        <button type="submit" className="button primary" disabled={pending}>{pending ? "保存中…" : "保存 Leader 设置"}</button>
      </div>
    </form>
  </dialog>;
}
