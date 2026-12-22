import { randomUUID } from "node:crypto";
import { isAbsolute, join, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import type { RoomFileSource, TerminalState } from "@myharness/shared";
import { inspectRepository } from "../git/git-guard.js";
import { checkFolderRoot } from "./workspace-root.js";
import { ProcessExitUnconfirmedError, ProcessSupervisor } from "../process/process-supervisor.js";
import { HttpError } from "../errors.js";
import { prohibitedCommand } from "./permission-policy.js";
import { conflict, errorMessage, type RoomStateOperations } from "./room-state.js";

const outputLimit = 200 * 1024;
const chunkLimit = 512;

type TerminalContext = Pick<RoomStateOperations, "getRoom" | "project" | "job" | "available" | "emit" | "releaseMaintenance"> & {
  fileRoot(roomId: string, source: RoomFileSource): Promise<string>;
};

interface Activity {
  cancelled: boolean;
  ready?: Promise<TerminalState>;
  supervisor?: ProcessSupervisor;
  finished?: Promise<void>;
  closing?: Promise<void>;
}

function shell(command: string): { executable: string; args: string[]; windowsVerbatimArguments?: boolean } {
  if (process.platform === "win32") {
    const configured = process.env.ComSpec;
    const executable = configured && isAbsolute(configured) ? configured : join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe");
    // cmd consumes one platform command line and /s removes the surrounding quotes.
    return { executable, args: ["/d", "/s", "/c", '"' + command + '"'], windowsVerbatimArguments: true };
  }
  const configured = process.env.SHELL;
  const fallback = join(sep, "bin", process.platform === "darwin" ? "zsh" : "sh");
  return { executable: configured && isAbsolute(configured) ? configured : fallback, args: ["-lc", command] };
}

export class TerminalService {
  private readonly active = new Map<string, Activity>();
  private readonly states = new Map<string, TerminalState>();

  constructor(private readonly room: TerminalContext, private readonly maintenance: Pick<Set<string>, "add" | "has">, private readonly dataDir: string) {}

  state(roomId: string): TerminalState | undefined {
    this.room.getRoom(roomId);
    return this.states.get(roomId);
  }

  async run(roomId: string, command: string): Promise<TerminalState> {
    const room = this.room.getRoom(roomId);
    this.room.available(room);
    if (this.room.job(roomId) || this.active.has(roomId)) conflict("Stop the active room operation before starting a terminal command");
    if (!command.trim() || /[\0\r\n]/u.test(command) || Buffer.byteLength(command) > 8 * 1024) {
      throw new HttpError(400, "Provide a terminal command of at most 8 KiB on a single line");
    }
    if (prohibitedCommand(command, join(this.dataDir, "memory"))) throw new HttpError(403, "Command would modify a protected local resource or remote state");
    this.maintenance.add(roomId);
    const activity: Activity = { cancelled: false };
    this.active.set(roomId, activity);
    activity.ready = this.start(roomId, command, activity, room.taskState.worktreePath && room.taskState.taskBranch ? "task" : "repo");
    try {
      return await activity.ready;
    } catch (error) {
      this.release(roomId, activity);
      throw error;
    }
  }

  private async start(roomId: string, command: string, activity: Activity, requested: RoomFileSource): Promise<TerminalState> {
    let source = requested;
    let cwd: string;
    try {
      cwd = await this.room.fileRoot(roomId, source);
    } catch (error) {
      if (source !== "task" || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      source = "repo";
      cwd = await this.room.fileRoot(roomId, source);
    }
    if (source === "repo") {
      if (!this.room.project(this.room.getRoom(roomId)).defaultBranch) await checkFolderRoot(cwd);
      else if ((await inspectRepository(cwd)).repoRoot !== cwd) conflict("Registered repository root changed");
    }
    if (activity.cancelled) conflict("Terminal command was stopped before starting");
    const { executable, args, windowsVerbatimArguments } = shell(command);
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith("GIT_")));
    const supervisor = new ProcessSupervisor(executable, args, { cwd, env, watchParent: true, windowsVerbatimArguments });
    activity.supervisor = supervisor;
    const running: TerminalState = {
      id: randomUUID(), command, cwd, source, status: "running", chunks: [], chunkOffset: 0, truncated: false, exitCode: null, startedAt: Date.now(),
    };
    this.publish(roomId, running);
    activity.finished = this.watch(roomId, activity, running, supervisor);
    return running;
  }

  private publish(roomId: string, state: TerminalState): void {
    this.states.set(roomId, state);
    this.room.emit(roomId, "terminal.updated", state);
  }

  private release(roomId: string, activity: Activity): void {
    if (this.active.get(roomId) !== activity) return;
    this.active.delete(roomId);
    this.room.releaseMaintenance(roomId);
  }

  private async terminate(activity: Activity, supervisor: ProcessSupervisor): Promise<void> {
    activity.closing ??= (async () => {
      await supervisor.terminate();
      const closed = await Promise.race([supervisor.closed.then(() => true, () => true), delay(3000, false, { ref: false })]);
      if (!closed) throw new ProcessExitUnconfirmedError("Terminal streams did not close after stopping the process tree");
    })();
    try {
      await activity.closing;
    } catch (error) {
      activity.closing = undefined;
      throw error;
    }
  }

  private async watch(roomId: string, activity: Activity, initial: TerminalState, supervisor: ProcessSupervisor): Promise<void> {
    const { child } = supervisor;
    const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
    const chunks: Array<TerminalState["chunks"][number] & { bytes: number }> = [];
    let captured = 0;
    let chunkOffset = 0;
    let truncated = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const output = () => chunks.map(({ stream, text }) => ({ stream, text }));
    const capture = (stream: "stdout" | "stderr", text: string) => {
      if (!text) return;
      const bytes = Buffer.byteLength(text);
      chunks.push({ stream, text, bytes });
      captured += bytes;
      while (captured > outputLimit || chunks.length > chunkLimit) {
        captured -= chunks.shift()!.bytes;
        chunkOffset++;
        truncated = true;
      }
      timer ??= setTimeout(() => {
        timer = undefined;
        this.publish(roomId, { ...initial, chunks: output(), chunkOffset, truncated });
      }, 75).unref();
    };
    for (const stream of ["stdout", "stderr"] as const) {
      child[stream].on("data", (chunk: Buffer) => capture(stream, decoders[stream].write(chunk)));
    }
    child.stdin.on("error", () => undefined);
    child.stdin.end();

    let exitCode: number | null = null;
    let error: unknown;
    try {
      exitCode = (await supervisor.exited).code;
    } catch (cause) {
      error = cause;
    }
    try {
      await this.terminate(activity, supervisor);
      this.release(roomId, activity);
    } catch (cause) {
      error = cause;
    }
    for (const stream of ["stdout", "stderr"] as const) {
      capture(stream, decoders[stream].end());
      child[stream].destroy();
    }
    clearTimeout(timer);
    const status = error !== undefined ? "failed" : activity.cancelled ? "stopped" : "exited";
    this.publish(roomId, { ...initial, chunks: output(), chunkOffset, truncated, status, exitCode, endedAt: Date.now(),
      ...(error !== undefined ? { error: errorMessage(error) } : {}) });
  }

  async stop(roomId: string): Promise<TerminalState | undefined> {
    this.room.getRoom(roomId);
    const activity = this.active.get(roomId);
    if (!activity) return this.states.get(roomId);
    activity.cancelled = true;
    await activity.ready?.catch(() => undefined);
    if (activity.supervisor) {
      try {
        await this.terminate(activity, activity.supervisor);
      } catch (error) {
        conflict(errorMessage(error));
      }
      await activity.finished;
      this.release(roomId, activity);
      const state = this.states.get(roomId);
      if (state?.status === "failed") this.publish(roomId, { ...state, status: "stopped", error: undefined, endedAt: Date.now() });
    }
    return this.states.get(roomId);
  }

  forget(roomId: string): void {
    this.states.delete(roomId);
  }

  async close(): Promise<void> {
    await Promise.all([...this.active.keys()].map((roomId) => this.stop(roomId)));
  }
}
