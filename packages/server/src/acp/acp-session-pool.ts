import type { AcpCapabilitiesNormalized, AcpClient, AcpSessionSettings } from "./acp-client.js";

export interface AcpPoolKey extends AcpSessionSettings {
  roomId: string;
  roleId: string;
  instanceId?: string;
  tier?: string;
  cwd: string;
  profileVersion: number;
  routingContext?: string;
  /** Alternative identity for direct sessions that support verified configuration changes. */
  dialogueContext?: string;
  mode: "readonly" | "edit";
}

type Exit = Awaited<ReturnType<AcpClient["forceKillTree"]>>;

interface Entry {
  key: AcpPoolKey;
  id: string;
  dialogueId?: string;
  client: AcpClient;
  ready: Promise<AcpCapabilitiesNormalized>;
  busy: boolean;
  idleSince?: number;
  timer?: ReturnType<typeof setTimeout>;
  usable: boolean;
  retirement?: Promise<Exit>;
}

export interface AcpLease {
  client: AcpClient;
  ready: Promise<AcpCapabilitiesNormalized>;
  hot: boolean;
  release(reuse: boolean): Promise<Exit | undefined>;
  retire(): Promise<Exit>;
}

const poolId = ({ roomId, roleId, instanceId, tier, cwd, profileVersion, mode, model, effort, speedTier, routingContext }: AcpPoolKey) =>
  JSON.stringify([roomId, roleId, instanceId, tier, cwd, profileVersion, mode, model, effort, speedTier, routingContext]);
const exitRecheckMs = 250;

function poolLimit(name: string, fallback: number, maximum = Number.MAX_SAFE_INTEGER): number {
  const configured = process.env[name];
  if (configured === undefined) return fallback;
  const value = Number(configured);
  if (!/^[0-9]+$/u.test(configured) || !Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new Error(`${name} must be an integer between 1 and ${maximum}`);
  }
  return value;
}

export class AcpSessionPool {
  private readonly entries = new Set<Entry>();
  private readonly waiters = new Set<() => void>();
  private closing = false;

  constructor(
    private readonly onRetired: (key: AcpPoolKey, pid: number | undefined, outcome: Exit) => void,
    private readonly limits = {
      maximum: poolLimit("MYHARNESS_ACP_POOL_MAX", 6),
      idleMs: poolLimit("MYHARNESS_ACP_POOL_IDLE_MS", 10 * 60_000, 2_147_483_647),
    },
  ) {}

  async acquire(key: AcpPoolKey, launch: () => AcpClient, signal: AbortSignal, roomCapacity = 0, foreground = false): Promise<AcpLease> {
    const id = poolId(key);
    const dialogueId = key.dialogueContext && poolId({ ...key, routingContext: key.dialogueContext,
      model: undefined, effort: undefined, speedTier: undefined });
    const maximum = process.env.MYHARNESS_ACP_POOL_MAX ? this.limits.maximum :
      Math.max(this.limits.maximum, roomCapacity) + Number(foreground);
    for (;;) {
      signal.throwIfAborted();
      if (this.closing) throw new Error("ACP session pool is closing");
      const entries = [...this.entries];
      const existing = entries.find(entry => entry.id === id || dialogueId !== undefined && entry.dialogueId === dialogueId);
      if (existing) {
        if (existing.usable && !existing.busy) return this.lease(existing, true);
      } else if (entries.length < maximum) {
        const client = launch();
        const ready = client.start();
        const entry: Entry = { key, id, client, ready, busy: true, usable: true };
        this.entries.add(entry);
        const exited = () => { if (entry.usable) void this.retire(entry); };
        void client.processExited?.then(exited, exited);
        void ready.then(capabilities => {
          if (capabilities.closeBeforeLoad && capabilities.supportsLoadSession) entry.dialogueId = dialogueId;
        }, exited);
        return this.lease(entry, false);
      } else {
        const oldest = entries.filter((entry) => entry.usable && !entry.busy)
          .sort((first, second) => first.idleSince! - second.idleSince!)[0];
        if (oldest) void this.retire(oldest);
      }
      await this.wait(signal);
    }
  }

  async invalidate(match: (key: AcpPoolKey, configurable: boolean) => boolean): Promise<boolean> {
    const outcomes = await Promise.all([...this.entries].filter(entry => match(entry.key, !!entry.dialogueId)).map(entry => this.retire(entry)));
    return outcomes.every(({ verifiedExited }) => verifiedExited);
  }

  owns(roomId: string, pid: number): boolean {
    return [...this.entries].some(({ key, client }) => key.roomId === roomId && client.pid === pid);
  }

  hasUnverifiedProcess(roomId: string): boolean {
    let unverified = false;
    for (const entry of this.entries) {
      if (entry.key.roomId === roomId && !entry.usable && (entry.retirement || !this.recheck(entry))) unverified = true;
    }
    return unverified;
  }

  close(): Promise<boolean> {
    this.closing = true;
    this.notify();
    return this.invalidate(() => true);
  }

  private lease(entry: Entry, hot: boolean): AcpLease {
    clearTimeout(entry.timer);
    entry.busy = true;
    return {
      client: entry.client, ready: entry.ready, hot,
      release: async (reuse) => {
        if (!reuse || !entry.usable) return this.retire(entry);
        entry.busy = false;
        entry.idleSince = performance.now();
        entry.timer = setTimeout(() => { void this.retire(entry); }, this.limits.idleMs).unref();
        this.notify();
      },
      retire: () => this.retire(entry),
    };
  }

  private retire(entry: Entry): Promise<Exit> {
    if (!this.entries.has(entry)) return Promise.resolve({ verifiedExited: true });
    clearTimeout(entry.timer);
    if (entry.retirement) return entry.retirement;
    if (!entry.usable) {
      const verifiedExited = this.recheck(entry);
      if (!verifiedExited) this.scheduleRecheck(entry);
      return Promise.resolve({ verifiedExited });
    }
    entry.usable = false;
    return entry.retirement = Promise.resolve().then(async () => {
      let outcome: Exit;
      try {
        outcome = await entry.client.forceKillTree();
      } catch {
        outcome = { verifiedExited: false };
      }
      entry.retirement = undefined;
      if (outcome.verifiedExited) this.finishRetirement(entry);
      else {
        this.scheduleRecheck(entry);
        this.onRetired(entry.key, entry.client.pid, outcome);
      }
      return outcome;
    });
  }

  private finishRetirement(entry: Entry): void {
    clearTimeout(entry.timer);
    this.entries.delete(entry);
    try {
      this.onRetired(entry.key, entry.client.pid, { verifiedExited: true });
    } finally {
      this.notify();
    }
  }

  private recheck(entry: Entry): boolean {
    if (!entry.client.hasProcessTreeExited()) return false;
    this.finishRetirement(entry);
    return true;
  }

  private scheduleRecheck(entry: Entry): void {
    if (this.closing) return;
    entry.timer = setTimeout(() => {
      if (!this.recheck(entry)) this.scheduleRecheck(entry);
    }, exitRecheckMs);
  }

  private wait(signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const abort = () => {
        this.waiters.delete(wake);
        reject(signal.reason);
      };
      const wake = () => {
        signal.removeEventListener("abort", abort);
        resolve();
      };
      this.waiters.add(wake);
      signal.addEventListener("abort", abort, { once: true });
    });
  }

  private notify(): void {
    for (const wake of this.waiters) wake();
    this.waiters.clear();
  }
}
