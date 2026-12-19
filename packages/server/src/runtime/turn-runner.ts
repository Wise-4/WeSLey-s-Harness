import { join } from "node:path";
import type { CommandSpec, RoleProfile } from "@myharness/shared";
import { AcpClient } from "../acp/acp-client.js";
import { AcpSessionPool, type AcpPoolKey } from "../acp/acp-session-pool.js";
import { ProcessExitUnconfirmedError, runCommand, type ProcessSupervisor } from "../process/process-supervisor.js";
import type { AttachmentStore } from "../storage/attachments.js";
import type { MemoryProfiles } from "../storage/memory-profiles.js";
import type { Store } from "../storage/store.js";
import type { McpBridgeContract } from "./mcp-actions.js";
import { prohibitedCommand } from "./permission-policy.js";
import { runRoleAttempt, type TurnAttemptDeps } from "./turn-execution.js";
import { acpConfig, acpConfigKeys, composeRolePrompt, turnTimeout, TurnCancelledError,
  type SetupRetry, type TurnContext, type TurnOptions, type TurnResult } from "./turn-session.js";
import type { Job, LiveAgent } from "./turn-types.js";
import { workspaceSetupCommand } from "./workspace-setup.js";

export { acpConfig, acpConfigKeys, composeRolePrompt, TurnCancelledError };
export type { TurnOptions } from "./turn-session.js";

export class TurnRunner {
  private readonly totalTimeoutMs = turnTimeout("MYHARNESS_ACP_TURN_TIMEOUT_MS", 4 * 60 * 60_000);
  private readonly idleTimeoutMs = turnTimeout("MYHARNESS_ACP_TURN_IDLE_TIMEOUT_MS", 10 * 60_000);
  private readonly pool = new AcpSessionPool((key, pid, outcome) => this.processRetired(key, pid, outcome.verifiedExited));
  private readonly commands = new Map<number, { roomId: string; supervisor: ProcessSupervisor }>();
  private readonly attemptDeps: TurnAttemptDeps;

  constructor(private readonly store: Store, private readonly dataDir: string, mcp: McpBridgeContract,
    attachments: AttachmentStore, memoryProfiles: MemoryProfiles, private readonly room: TurnContext) {
    this.attemptDeps = {
      store, dataDir, mcp, attachments, memoryProfiles, room,
      pool: this.pool, totalTimeoutMs: this.totalTimeoutMs, idleTimeoutMs: this.idleTimeoutMs,
      ownProcess: (job, pid) => this.ownProcess(job, pid),
      cancelAgent: agent => this.cancelAgent(agent),
    };
  }

  owns(roomId: string, pid: number): boolean {
    return this.commands.get(pid)?.roomId === roomId || this.pool.owns(roomId, pid);
  }

  hasUnverifiedProcess(roomId: string): boolean {
    const acp = this.pool.hasUnverifiedProcess(roomId);
    let command = false;
    for (const [pid, entry] of this.commands) {
      if (entry.roomId === roomId && !this.recheckCommand(pid)) command = true;
    }
    return acp || command;
  }

  private recheckCommand(pid: number): boolean {
    const { roomId, supervisor } = this.commands.get(pid)!;
    if (!supervisor.hasExited()) return false;
    this.commands.delete(pid);
    this.disownProcess(roomId, pid);
    return true;
  }

  async close(): Promise<void> {
    if (!await this.pool.close()) throw new ProcessExitUnconfirmedError("Could not verify all ACP processes exited during daemon close");
  }

  signalRevocation(job: Job, operatorStop = false): void {
    job.controller.abort(operatorStop ? new TurnCancelledError() : undefined);
  }

  cancelAgent(agent: LiveAgent): ReturnType<AcpClient["forceKillTree"]> {
    return agent.cancellation ??= (async () => {
      if (agent.sessionId) await agent.client.cancel(agent.sessionId).catch(() => {});
      return agent.lease.retire();
    })();
  }

  async execute(job: Job, cwd: string, command: CommandSpec, env?: NodeJS.ProcessEnv) {
    this.room.current(job);
    if (prohibitedCommand([command.command, ...command.args].join(" "), join(this.dataDir, "memory"))) throw new Error("Prohibited verification or setup command");
    const executable = await workspaceSetupCommand(command);
    const signal = job.controller.signal;
    let pid: number | undefined;
    try {
      return await runCommand(executable.command, executable.args, {
        cwd, env, signal, timeoutMs: command.timeoutMs ?? 120_000,
        onProcessStart: (id, supervisor) => {
          this.ownProcess(job, id);
          this.commands.set(id, { roomId: job.roomId, supervisor });
          pid = id;
        },
      });
    } catch (error) {
      if (error instanceof ProcessExitUnconfirmedError) job.unverified = true;
      throw error;
    } finally {
      if (pid !== undefined) this.recheckCommand(pid);
    }
  }

  private ownProcess(job: Job, pid: number): void {
    const room = this.room.current(job);
    const processes = room.taskState.ownedProcessIds ?? [];
    this.store.rooms.updateRoom({ ...room, taskState: { ...room.taskState, ownedProcessIds: [...processes, pid] } });
  }

  private disownProcess(roomId: string, pid: number): void {
    const room = this.store.rooms.getRoom(roomId);
    const processes = room?.taskState.ownedProcessIds;
    if (!room || !processes?.includes(pid)) return;
    const remaining = processes.filter((id) => id !== pid);
    this.store.rooms.updateRoom({ ...room, taskState: { ...room.taskState, ownedProcessIds: remaining.length ? remaining : undefined } });
  }

  async retirePool(match: (key: AcpPoolKey, configurable: boolean) => boolean): Promise<void> {
    if (!await this.pool.invalidate(match)) throw new ProcessExitUnconfirmedError("Could not verify ACP process tree exited");
  }

  private processRetired({ roomId }: AcpPoolKey, pid: number | undefined, verifiedExited: boolean): void {
    if (verifiedExited) {
      if (pid !== undefined) this.disownProcess(roomId, pid);
      return;
    }
    const room = this.store.rooms.getRoom(roomId);
    if (!room) return;
    const job = (pid === undefined ? undefined : this.room.jobForProcess(roomId, pid)) ?? this.room.job(roomId);
    if (job) job.unverified = true;
    if (job?.side) return;
    if (room.status !== "stopping" && !room.taskState.processCheck) {
      this.room.backgroundFailure(roomId, new ProcessExitUnconfirmedError("Could not verify ACP process tree exited"));
      if (job) {
        this.signalRevocation(job);
        void job.finished.catch(() => {});
        for (const agent of job.agents.values()) void this.cancelAgent(agent);
      }
    }
  }

  async runRole(
    job: Job,
    role: RoleProfile,
    cwd: string,
    mode: "readonly" | "edit",
    text: string,
    options: TurnOptions = {},
  ): Promise<TurnResult> {
    let retry: SetupRetry | undefined;
    for (;;) {
      this.room.current(job);
      const result = await runRoleAttempt(this.attemptDeps, job, role, cwd, mode, text, options, retry);
      if ("text" in result) return result;
      // 旧进程退出且原令牌失效后，才允许重连提交前失败的会话。
      if (job.unverified) throw new ProcessExitUnconfirmedError("Could not verify ACP process tree exited");
      retry = result;
    }
  }
}
