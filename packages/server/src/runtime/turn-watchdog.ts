import { AcpTurnTimeoutError, TurnCancelledError } from "./turn-session.js";
import type { LiveAgent } from "./turn-types.js";

export class TurnWatchdog {
  private readonly totalDeadline: number;
  private readonly idleTimeoutMs: number;
  private readonly totalTimeoutMs: number;
  private idleDeadline: number;
  private scheduledDeadline = Infinity;
  private deadline: NodeJS.Timeout | undefined;
  private waitingForWorker = false;

  constructor(private readonly signal: AbortSignal, private readonly active: LiveAgent,
    startedAt: number, totalTimeoutMs: number, idleTimeoutMs: number) {
    this.totalTimeoutMs = totalTimeoutMs;
    this.idleTimeoutMs = idleTimeoutMs;
    this.totalDeadline = startedAt + totalTimeoutMs;
    this.idleDeadline = startedAt + idleTimeoutMs;
  }

  interruption(): Error {
    return this.signal.reason instanceof AcpTurnTimeoutError ? this.signal.reason : new TurnCancelledError();
  }

  check(): void {
    if (this.signal.aborted || performance.now() < Math.min(this.totalDeadline, this.idleDeadline)) return;
    const error = this.totalDeadline <= this.idleDeadline
      ? new AcpTurnTimeoutError("total", this.totalTimeoutMs)
      : new AcpTurnTimeoutError("idle", this.idleTimeoutMs);
    this.active.controller.abort(error);
  }

  assertActive(): void {
    this.check();
    if (this.signal.aborted) throw this.interruption();
  }

  start(): void {
    this.schedule();
  }

  setWaitingForWorker(value: boolean): void {
    this.waitingForWorker = value;
  }

  isWaitingForWorker(): boolean {
    return this.waitingForWorker;
  }

  recordActivity(toolInProgress: boolean): void {
    this.check();
    if (this.signal.aborted) return;
    this.idleDeadline = toolInProgress || this.waitingForWorker ? Infinity : performance.now() + this.idleTimeoutMs;
    this.schedule();
  }

  dispose(): void {
    clearTimeout(this.deadline);
  }

  private schedule(): void {
    const next = Math.min(this.totalDeadline, this.idleDeadline);
    // An earlier timer can recheck the new deadline without rearming on every chunk.
    if (this.signal.aborted || next >= this.scheduledDeadline) return;
    clearTimeout(this.deadline);
    this.scheduledDeadline = next;
    this.deadline = setTimeout(() => {
      this.scheduledDeadline = Infinity;
      this.check();
      this.schedule();
    }, Math.ceil(next - performance.now())).unref();
  }
}
