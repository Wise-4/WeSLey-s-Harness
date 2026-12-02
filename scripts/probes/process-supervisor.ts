import { execFile, spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
const isWindows = process.platform === "win32";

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
  readonly closed: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;

  constructor(command: string, args: string[], options?: Omit<SpawnOptionsWithoutStdio, "detached" | "shell">) {
    this.child = spawn(command, args, { ...options, detached: !isWindows, windowsHide: true });
    this.closed = new Promise((resolve, reject) => {
      this.child.once("error", reject);
      this.child.once("close", (code, signal) => resolve({ code, signal }));
    });
    // Spawn can fail before the caller starts awaiting the process.
    void this.closed.catch(() => {});
  }

  async terminate(knownPids: number[] = []): Promise<void> {
    const pid = this.child.pid;
    if (pid === undefined) return;

    const target = isWindows ? pid : -pid;
    const isRunning = () => signalProcess(target, 0) || knownPids.some((childPid) => signalProcess(childPid, 0));
    if (isWindows) {
      if (signalProcess(pid, 0)) {
        try {
          await run("taskkill", ["/PID", String(pid), "/T", "/F"], { timeout: 5000, windowsHide: true });
        } catch (error) {
          if (isRunning()) throw error;
        }
      }
    } else {
      signalProcess(target, "SIGTERM");
      if (!(await waitForExit(isRunning, 250))) signalProcess(target, "SIGKILL");
    }

    if (!(await waitForExit(isRunning, 3000))) {
      throw new Error(`Could not confirm process tree ${pid} exited`);
    }
  }
}
