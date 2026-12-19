import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { CommandSpec, WorktreeSetup } from "@myharness/shared";
import { ProcessExitUnconfirmedError, type runCommand } from "../process/process-supervisor.js";
import type { Job } from "./turn-types.js";

interface WorkspaceSetupTurns {
  execute(job: Job, cwd: string, command: CommandSpec, env?: NodeJS.ProcessEnv): ReturnType<typeof runCommand>;
}

export async function runWorkspaceSetup(
  turns: WorkspaceSetupTurns, job: Job, cwd: string, command?: CommandSpec,
): Promise<WorktreeSetup> {
  const signal = job.controller.signal;
  signal.throwIfAborted();
  if (!command) return { status: "passed" };
  // Allow pnpm to reuse its cache while giving each worktree its own writable package files.
  const isolation: NodeJS.ProcessEnv = {
    npm_config_package_import_method: "copy",
    pnpm_config_package_import_method: "copy",
    npm_config_enable_global_virtual_store: "false",
    pnpm_config_enable_global_virtual_store: "false",
  };
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !Object.hasOwn(isolation, key.toLowerCase())));
  try {
    const result = await turns.execute(job, cwd, command, { ...env, ...isolation });
    if (result.timedOut) return { status: "failed", detail: "Workspace initialization timed out" };
    if (result.code === 0) return { status: "passed", exitCode: 0 };
    return { status: "failed", exitCode: result.code ?? undefined, detail: "Workspace initialization command failed" };
  } catch (error) {
    if (signal.aborted || error instanceof ProcessExitUnconfirmedError) throw error;
    return { status: "failed", detail: "Workspace initialization command could not run" };
  }
}

export async function workspaceSetupCommand(spec: CommandSpec): Promise<CommandSpec> {
  if (process.platform !== "win32" || spec.command.toLowerCase() !== "pnpm") return spec;
  const entry = process.env.npm_execpath;
  if (entry && isAbsolute(entry)) {
    const resolved = await realpath(entry).catch(() => undefined);
    if (resolved && /^pnpm\.(?:cjs|mjs|js)$/iu.test(basename(resolved))) {
      let directory = dirname(resolved);
      for (let depth = 0; depth < 3; depth++) {
        const value = await readFile(join(directory, "package.json"), "utf8").then((text) => JSON.parse(text) as { name?: string })
          .catch(() => undefined);
        if (value?.name === "pnpm" || value?.name === "corepack") {
          return { ...spec, command: process.execPath, args: [resolved, ...spec.args] };
        }
        directory = dirname(directory);
      }
    }
  }
  return { ...spec, command: "pnpm.exe" };
}
