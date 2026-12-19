import { useLayoutEffect, useRef, type FormEvent, type ReactNode } from "react";
import { X } from "lucide-react";
import type { SpeedTier } from "@myharness/shared";
import type { OverrideInput } from "../shared/types.js";

export interface FormActions {
  pending: boolean;
  error: string;
  close(): void;
  clearError(): void;
  execute(action: () => Promise<void>, keepOpen?: boolean): void;
  submit(action: (data: FormData) => Promise<void>): (event: FormEvent<HTMLFormElement>) => void;
}

export function field(data: FormData, name: string): string {
  const value = data.get(name);
  return typeof value === "string" ? value : "";
}

export function argv(value: string): string[] {
  return value ? value.split(/\r?\n/u) : [];
}

export function settings(data: FormData): OverrideInput {
  return {
    model: field(data, "model").trim() || undefined,
    effort: field(data, "effort").trim() || undefined,
    speedTier: (field(data, "speedTier") as SpeedTier) || undefined,
  };
}

export function Modal({ title, context, actions, wide, children }: {
  title: string; context?: string; actions: FormActions; wide?: boolean; children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    dialog.querySelector<HTMLElement>("[data-dialog-focus]:not(:disabled)")?.focus();
    return () => dialog.close();
  }, []);

  return (
    <dialog
      ref={ref}
      className={wide ? "mh-dialog mh-dialog-wide" : "mh-dialog"}
      aria-labelledby="mh-dialog-title"
      aria-describedby={context ? "mh-dialog-context" : undefined}
      onCancel={(event) => { event.preventDefault(); if (!actions.pending) actions.close(); }}
    >
      <header className="mh-dialog-head">
        <div>
          <h2 id="mh-dialog-title">{title}</h2>
          {context && <p id="mh-dialog-context">{context}</p>}
        </div>
        <button className="icon-button" type="button" aria-label="关闭弹窗" title="关闭弹窗" disabled={actions.pending} onClick={actions.close}>
          <X size={18} aria-hidden="true" />
        </button>
      </header>
      {children}
    </dialog>
  );
}

export function Footer({ actions, label, disabled, reset, destructive, onDelete }: {
  actions: FormActions; label: string; disabled?: boolean; reset?: () => Promise<void>; destructive?: boolean; onDelete?: () => void;
}) {
  return (
    <>
      {actions.error && <p role="alert" className="mh-dialog-error">{actions.error}</p>}
      <div className="mh-dialog-actions">
        {reset && (
          <button className="button secondary mh-reset" type="button" disabled={actions.pending} onClick={() => actions.execute(reset)}>
            清除覆盖
          </button>
        )}
        {onDelete && <button className="button danger mh-reset" type="button" disabled={actions.pending} onClick={onDelete}>删除角色</button>}
        <button className="button secondary" type="button" disabled={actions.pending} onClick={actions.close}>取消</button>
        <button className={`button ${destructive ? "danger" : "primary"}`} type="submit" disabled={actions.pending || disabled}>
          {actions.pending ? "提交中…" : label}
        </button>
      </div>
    </>
  );
}

export function Section({ title, children }: { title: string; children: ReactNode }) {
  return <section className="mh-form-section"><h3>{title}</h3>{children}</section>;
}
