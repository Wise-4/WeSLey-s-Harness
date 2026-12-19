export interface DiffInvalidatedPayload {
  mandateEpoch?: number;
  unavailable?: boolean;
}

export interface LiveDiffWatcherOptions {
  isEligible(): boolean;
  canRefresh(): boolean;
  currentMandateEpoch(): number | undefined;
  refresh(signal: AbortSignal): Promise<void>;
}

const fallbackIntervalMs = 4500;

export class LiveDiffWatcher {
  private socket: WebSocket | undefined;
  private watchSent = false;
  private running: AbortController | undefined;
  private pending = false;
  private unavailable = false;
  private fallbackTimer: number | undefined;
  private disposed = false;

  private readonly onVisibility = () => this.sync();

  constructor(private readonly options: LiveDiffWatcherOptions) {}

  start(): void {
    document.addEventListener("visibilitychange", this.onVisibility);
  }

  attach(socket: WebSocket): void {
    this.socket = socket;
    this.watchSent = false;
    this.stopFallback();
    this.unavailable = false;
  }

  detach(socket: WebSocket): void {
    if (this.socket !== socket) return;
    this.socket = undefined;
    this.watchSent = false;
    this.stopFallback();
    this.unavailable = false;
  }

  invalidated(payload: DiffInvalidatedPayload = {}): void {
    if (this.disposed || !this.options.isEligible()) return;
    if (typeof payload.mandateEpoch === "number" && this.options.currentMandateEpoch() !== payload.mandateEpoch) return;
    if (payload.unavailable) {
      this.unavailable = true;
      if (this.isVisible()) this.startFallback();
    } else if (this.unavailable) {
      this.unavailable = false;
      this.stopFallback();
    }
    this.requestRefresh();
  }

  sync(): void {
    if (this.disposed) return;
    const eligible = this.options.isEligible();
    const visible = this.isVisible();
    const want = eligible && visible;
    if (!eligible) {
      this.pending = false;
      this.unavailable = false;
      this.stopFallback();
      this.running?.abort();
    } else if (!visible) {
      this.unavailable = false;
      this.stopFallback();
      if (this.running) {
        this.pending = true;
        this.running.abort();
      }
    }
    this.syncWatch(want);
    if (want) {
      if (this.unavailable) this.startFallback();
      this.pump();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.syncWatch(false);
    this.disposed = true;
    this.stopFallback();
    this.running?.abort();
    this.pending = false;
    this.socket = undefined;
    document.removeEventListener("visibilitychange", this.onVisibility);
  }

  private isVisible(): boolean {
    return document.visibilityState !== "hidden";
  }

  private syncWatch(enabled: boolean): void {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      this.watchSent = false;
      return;
    }
    if (enabled === this.watchSent) return;
    socket.send(JSON.stringify({ type: "diff.watch", enabled }));
    this.watchSent = enabled;
  }

  private requestRefresh(): void {
    if (this.disposed || !this.options.isEligible()) return;
    this.pending = true;
    if (!this.isVisible()) return;
    this.pump();
  }

  private pump(): void {
    if (this.disposed || !this.pending || this.running || !this.isVisible() || !this.options.isEligible() ||
        !this.options.canRefresh()) return;
    const controller = new AbortController();
    this.running = controller;
    this.pending = false;
    void Promise.resolve(this.options.refresh(controller.signal)).catch(() => {}).finally(() => {
      if (this.running === controller) this.running = undefined;
      if (!this.disposed && this.pending) this.pump();
    });
  }

  private startFallback(): void {
    if (this.fallbackTimer !== undefined || this.disposed || !this.isVisible() || !this.options.isEligible()) return;
    this.fallbackTimer = window.setInterval(() => this.requestRefresh(), fallbackIntervalMs);
  }

  private stopFallback(): void {
    if (this.fallbackTimer === undefined) return;
    window.clearInterval(this.fallbackTimer);
    this.fallbackTimer = undefined;
  }
}
