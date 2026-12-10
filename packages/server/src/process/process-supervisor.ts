import { execFile, spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const isWindows = process.platform === "win32";
const outputLimit = 64 * 1024;
const watcher = fileURLToPath(new URL("./watch-child.mjs", import.meta.url));

type ProcessExit = { code: number | null; signal: NodeJS.Signals | null };
type WatchReport = ({ type: "exit" } & ProcessExit) | { type: "error"; code?: string; message: string };
type SupervisorOptions = Omit<SpawnOptionsWithoutStdio, "detached" | "shell"> & {
  watchParent?: boolean;
  onProcessStart?: (pid: number, supervisor: ProcessSupervisor) => void;
};

export class ProcessExitUnconfirmedError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "ProcessExitUnconfirmedError";
  }
}

function signalProcess(pid: number, signal: 0 | NodeJS.Signals): boolean {
  try {
    return process.kill(pid, signal);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ESRCH") return false;
    // A group can disappear while it is being signalled. Treat EPERM as
    // still present and require a later liveness check to observe ESRCH.
    if (code === "EPERM") return true;
    throw error;
  }
}

export function processTreeIsAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new TypeError("Invalid supervised process ID");
  return signalProcess(isWindows ? pid : -pid, 0);
}

// A persisted PID has no ownership proof. Check the number and, on POSIX,
// the process group: its leader can already be gone while members remain.
export function processIdMayBeActive(pid: number): boolean {
  try {
    return processTreeIsAlive(pid) || (!isWindows && signalProcess(pid, 0));
  } catch {
    return true;
  }
}

async function waitForExit(isRunning: () => boolean, timeout: number): Promise<boolean> {
  const deadline = performance.now() + timeout;
  while (isRunning()) {
    if (performance.now() >= deadline) return false;
    await delay(25);
  }
  return true;
}

export class ProcessSupervisor {
  readonly child: ChildProcessWithoutNullStreams;
  readonly closed: Promise<ProcessExit>;
  // The target can finish before its watcher has cleaned up the group and closed stdio.
  readonly exited: Promise<ProcessExit>;
  private stdioClosed = false;
  private windowsTreeTerminated = false;
  private windowsKill?: Promise<void>;
  private windowsRetry?: ReturnType<typeof setTimeout>;

  constructor(command: string, args: string[], { watchParent, onProcessStart, windowsVerbatimArguments, ...options }: SupervisorOptions = {}) {
    if (isWindows && /\.(cmd|bat)$/i.test(command)) {
      throw new Error("Use a native executable or pass the JavaScript entry point to Node on Windows");
    }
    const watched = watchParent || onProcessStart !== undefined;
    const spawnOptions = { ...options, detached: !isWindows, windowsHide: true, shell: false };
    this.child = watched
      ? spawn(process.execPath, [watcher, command, ...args], { ...spawnOptions, stdio: ["pipe", "pipe", "pipe", "ipc"] }) as ChildProcessWithoutNullStreams
      : spawn(command, args, { ...spawnOptions, stdio: "pipe", windowsVerbatimArguments });

    let reportedExit: ProcessExit | undefined;
    let reportedError: Error | undefined;
    let rejectClose!: (error: unknown) => void;
    this.closed = new Promise((resolve, reject) => {
      rejectClose = reject;
      this.child.once("error", reject);
      this.child.once("close", (code, signal) => {
        this.stdioClosed = true;
        clearTimeout(this.windowsRetry);
        if (reportedError) reject(reportedError);
        else resolve(reportedExit ?? { code, signal });
      });
    });
    // Spawn can fail before the caller starts awaiting the process.
    void this.closed.catch(() => {});

    this.exited = watched ? new Promise((resolve, reject) => {
      this.child.once("message", (message) => {
        const report = message as WatchReport;
        if (report.type === "error") {
          reportedError = Object.assign(new Error(report.message), { code: report.code });
          reject(reportedError);
        } else {
          reportedExit = { code: report.code, signal: report.signal };
          resolve(reportedExit);
        }
        if (isWindows) void this.terminate().catch(rejectClose);
      });
      void this.closed.then(resolve, reject);
    }) : this.closed;
    void this.exited.catch(() => {});

    if (watched && this.child.pid !== undefined) {
      try {
        onProcessStart?.(this.child.pid, this);
        this.child.send({ type: "start", windowsVerbatimArguments }, (error) => {
          if (error && this.child.connected) this.child.disconnect();
        });
      } catch (error) {
        this.child.disconnect();
        throw error;
      }
    }
  }

  hasExited(): boolean {
    const pid = this.child.pid;
    if (pid === undefined) return true;
    if (!this.stdioClosed) return false;
    return isWindows ? this.windowsTreeTerminated : !processTreeIsAlive(pid);
  }

  private async terminateWindowsTree(pid: number): Promise<void> {
    if (this.windowsTreeTerminated) return;
    if (this.windowsKill) return this.windowsKill;
    // Only retry against the live child owned by this supervisor. A persisted
    // PID or a root that already exited cannot identify the tree to taskkill.
    if (this.child.exitCode !== null || this.child.signalCode !== null || this.stdioClosed) {
      throw new ProcessExitUnconfirmedError(`Could not confirm process tree ${pid} exited`);
    }
    this.windowsKill = run("taskkill", ["/PID", String(pid), "/T", "/F"], { timeout: 5000, windowsHide: true })
      .then(() => { this.windowsTreeTerminated = true; })
      .catch((error: unknown) => {
        if (!this.windowsRetry && !this.stdioClosed) {
          this.windowsRetry = setTimeout(() => {
            this.windowsRetry = undefined;
            void this.terminateWindowsTree(pid).catch(() => {});
          }, 2000).unref();
        }
        throw error;
      }).finally(() => { this.windowsKill = undefined; });
    return this.windowsKill;
  }

  async terminate(knownPids: number[] = []): Promise<void> {
    const pid = this.child.pid;
    if (pid === undefined) return;

    const target = isWindows ? pid : -pid;
    const isRunning = () => processTreeIsAlive(pid) || knownPids.some((childPid) => signalProcess(childPid, 0));
    try {
      if (isWindows) {
        await this.terminateWindowsTree(pid);
      } else {
        signalProcess(target, "SIGTERM");
        if (!(await waitForExit(isRunning, 250))) signalProcess(target, "SIGKILL");
      }
    } catch (error) {
      if ((isWindows && !this.windowsTreeTerminated) || !(await waitForExit(isRunning, 3000))) {
        throw new ProcessExitUnconfirmedError(`Could not confirm process tree ${pid} exited`, error);
      }
      return;
    }

    if ((isWindows && !this.windowsTreeTerminated) || !(await waitForExit(isRunning, 3000))) {
      throw new ProcessExitUnconfirmedError(`Could not confirm process tree ${pid} exited`);
    }
  }
}

export async function runCommand(
  command: string,
  args: string[],
  { cwd, env, signal, timeoutMs = 60_000, onProcessStart }: {
    cwd: string;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    timeoutMs?: number;
    onProcessStart?: (pid: number, supervisor: ProcessSupervisor) => void;
  },
): Promise<{ code: number | null; signal: NodeJS.Signals | null; output: string; truncated: boolean; timedOut: boolean }> {
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(timeoutMs);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const supervisor = new ProcessSupervisor(command, args, { cwd, env, watchParent: true, onProcessStart });
  const { child } = supervisor;
  const chunks: Buffer[] = [];
  let captured = 0;
  let truncated = false;
  function capture(chunk: Buffer): void {
    const length = Math.min(chunk.length, outputLimit - captured);
    if (length > 0) {
      chunks.push(chunk.subarray(0, length));
      captured += length;
    }
    truncated ||= length < chunk.length;
  }
  child.stdin.end();
  child.stdout.on("data", capture);
  child.stderr.on("data", capture);

  let onStop!: () => void;
  const stopped = new Promise<null>((resolve) => {
    onStop = () => resolve(null);
  });
  stop.addEventListener("abort", onStop, { once: true });
  if (stop.aborted) onStop();

  try {
    let exit: ProcessExit | null;
    try {
      exit = await Promise.race([supervisor.exited, stopped]);
    } finally {
      await supervisor.terminate();
      const closed = await Promise.race([supervisor.closed.then(() => true, () => true), delay(3_000, false, { ref: false })]);
      if (!closed) throw new ProcessExitUnconfirmedError("Supervised command stdio did not close after termination");
    }
    signal?.throwIfAborted();
    return {
      code: exit?.code ?? null,
      signal: exit?.signal ?? null,
      output: Buffer.concat(chunks, captured).toString("utf8"),
      truncated,
      timedOut: exit === null,
    };
  } finally {
    stop.removeEventListener("abort", onStop);
    child.stdout.destroy();
    child.stderr.destroy();
  }
}
