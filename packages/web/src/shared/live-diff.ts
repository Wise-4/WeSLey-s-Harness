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
  private watchedEpoch: number | undefined;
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
    this.watchedEpoch = undefined;
    this.stopFallback();
    this.unavailable = false;
    this.running?.abort();
    this.running = undefined;
  }

  detach(socket: WebSocket): void {
    if (this.socket !== socket) return;
    this.socket = undefined;
    this.watchSent = false;
    this.watchedEpoch = undefined;
    this.stopFallback();
    this.unavailable = false;
    this.running?.abort();
    this.running = undefined;
  }

  invalidated(payload: DiffInvalidatedPayload = {}): void {
    if (this.disposed || !this.options.isEligible()) return;
    if (typeof payload.mandateEpoch === "number" && this.options.currentMandateEpoch() !== payload.mandateEpoch) return;
    this.applyInvalidation(payload);
  }

  private applyInvalidation(payload: DiffInvalidatedPayload): void {
    if (typeof payload.mandateEpoch === "number" && this.watchSent) this.watchedEpoch = payload.mandateEpoch;
    if (payload.unavailable) {
      this.unavailable = true;
      if (this.isVisible()) this.startFallback();
    } else if (this.unavailable) {
      this.unavailable = false;
      this.stopFallback();
    }
    this.requestRefresh();
  }

  sync(resubscribeIfStale = false): void {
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
    this.syncWatch(want, resubscribeIfStale);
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

  private syncWatch(enabled: boolean, resubscribeIfStale = false): void {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      this.watchSent = false;
      this.watchedEpoch = undefined;
      return;
    }
    if (!enabled) {
      if (!this.watchSent) return;
      this.sendWatch(socket, false);
      this.watchSent = false;
      this.watchedEpoch = undefined;
      return;
    }
    const epoch = this.options.currentMandateEpoch();
    if (!this.watchSent) {
      if (!this.sendWatch(socket, true)) return;
      this.watchSent = true;
      this.watchedEpoch = epoch;
      return;
    }
    if (resubscribeIfStale && epoch !== undefined && this.watchedEpoch !== epoch) {
      if (!this.sendWatch(socket, false)) return;
      if (!this.sendWatch(socket, true)) return;
      this.watchedEpoch = epoch;
    } else if (this.watchedEpoch === undefined && epoch !== undefined) {
      this.watchedEpoch = epoch;
    }
  }

  private sendWatch(socket: WebSocket, enabled: boolean): boolean {
    try {
      socket.send(JSON.stringify({ type: "diff.watch", enabled }));
      return true;
    } catch {
      this.watchSent = false;
      this.watchedEpoch = undefined;
      return false;
    }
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
