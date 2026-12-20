import { Square } from "lucide-react";
import { Component, lazy, Suspense, useCallback, useEffect, useRef, type KeyboardEvent, type ReactNode } from "react";
import type { RoleProfile } from "@myharness/shared";
import type { MessageDraft, RoomDetail } from "../shared/types.js";

const DeliveryView = lazy(() => import("../stage/DeliveryView.js"));

const focusableSelector = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "summary",
  '[contenteditable="true"]',
  '[tabindex]:not([tabindex="-1"])',
].join(",");

function focusableElements(dialog: HTMLDialogElement) {
  return Array.from(dialog.querySelectorAll<HTMLElement>(focusableSelector))
    .filter((element) => !element.hasAttribute("hidden") && element.getClientRects().length > 0);
}

class DeliveryErrorBoundary extends Component<{ children: ReactNode; onBack(): void }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return <div className="mh-delivery-state" role="alert">
      <strong>交付验收暂时无法打开</strong>
      <p>当前对话、草稿和阅读位置都已保留。</p>
      <button type="button" className="button secondary" onClick={this.props.onBack}>返回对话</button>
    </div>;
  }
}

function DeliveryLoading({ onBack }: { onBack(): void }) {
  return <div className="mh-delivery-state" role="status" aria-live="polite">
    <p>正在打开交付验收…</p>
    <button type="button" className="button secondary" onClick={onBack}>返回对话</button>
  </div>;
}

export interface DeliveryHostProps {
  room: RoomDetail;
  roles: RoleProfile[];
  archived: boolean;
  busy: boolean;
  stopPending: boolean;
  error?: string;
  connected: boolean;
  onBack(): void;
  onChat(): void;
  onProgress(): void;
  onDiff(): void;
  onLocateEvent(id: number): void;
  onStop(): void;
  onSend(draft: MessageDraft): Promise<void>;
}

export function DeliveryHost(props: DeliveryHostProps) {
  const { room, roles, archived, busy, connected, onChat, onProgress, onDiff, onLocateEvent, onStop, onSend } = props;
  const dialog = useRef<HTMLDialogElement>(null);
  const closing = useRef(false);
  const unmounting = useRef(false);
  const onBack = useRef(props.onBack);
  onBack.current = props.onBack;
  const requestClose = useCallback(() => {
    if (closing.current) return;
    closing.current = true;
    onBack.current();
  }, []);

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    unmounting.current = false;
    if (!element.open) element.showModal();
    element.focus({ preventScroll: true });
    const onRoute = () => requestClose();
    window.addEventListener("popstate", onRoute);
    window.addEventListener("hashchange", onRoute);
    return () => {
      unmounting.current = true;
      window.removeEventListener("popstate", onRoute);
      window.removeEventListener("hashchange", onRoute);
      if (element.open) element.close();
    };
  }, [requestClose]);

  function handleKeyDown(event: KeyboardEvent<HTMLDialogElement>) {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      requestClose();
      return;
    }
    if (event.key !== "Tab") return;
    const element = event.currentTarget;
    const items = focusableElements(element);
    if (!items.length) {
      event.preventDefault();
      element.focus({ preventScroll: true });
      return;
    }
    const first = items[0]!;
    const last = items[items.length - 1]!;
    const active = document.activeElement;
    if (!element.contains(active)) {
      event.preventDefault();
      first.focus();
    } else if (event.shiftKey && (active === first || active === element)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  }

  const stopping = props.stopPending || room.status === "stopping";
  const running = !!room.hasActiveJob || stopping;

  return <dialog ref={dialog} className="mh-delivery-dialog" aria-label="交付验收" tabIndex={-1}
    onCancel={(event) => { event.preventDefault(); requestClose(); }}
    onClose={() => { if (!unmounting.current) requestClose(); }}
    onKeyDown={handleKeyDown}>
    <header className="mh-delivery-bar">
      <div className="mh-delivery-room">
        <strong title={room.title}>{room.title}</strong>
        {archived && <span className="mh-delivery-archived">已归档</span>}
      </div>
      <div className="mh-mode-switch" role="group" aria-label="工作台视图">
        <button type="button" aria-pressed="false" onClick={requestClose}>对话</button>
        <button type="button" aria-pressed="true">交付</button>
      </div>
      <div className="mh-delivery-actions">
        {!connected && <span className="mh-delivery-connection" role="status">连接未就绪</span>}
        {running && <button type="button" className="button stop-button" aria-label="全部停止" title="全部停止"
          disabled={stopping} onClick={onStop}>
          <Square size={12} fill="currentColor" aria-hidden="true" />
          <span>{stopping ? "停止中" : "全部停止"}</span>
        </button>}
      </div>
    </header>
    {props.error && <div role="alert" className="mh-delivery-notice">{props.error}</div>}
    <div className="mh-delivery-body">
      <DeliveryErrorBoundary onBack={requestClose}>
        <Suspense fallback={<DeliveryLoading onBack={requestClose} />}>
          <DeliveryView room={room} roles={roles} archived={archived} busy={busy} connected={connected}
            onBack={requestClose} onChat={onChat} onProgress={onProgress} onDiff={onDiff}
            onLocateEvent={onLocateEvent} onStop={onStop} onSend={onSend} />
        </Suspense>
      </DeliveryErrorBoundary>
    </div>
  </dialog>;
}
