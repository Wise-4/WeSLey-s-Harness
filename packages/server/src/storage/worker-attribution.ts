import { readFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { implementationAdvice, matchingWorkerCombinations, type OverrideInput, type RoleProfile, type WorkerExecutionSnapshot,
  type AttributedWorkerFeedback, type WorkerHost } from "@myharness/shared";
import type { AcpConfigOptionView } from "../acp/options.js";

async function adapterPackage(path: string): Promise<{ name: string; version: string } | undefined> {
  let directory = dirname(path);
  for (;;) {
    try {
      const manifest = JSON.parse(await readFile(join(directory, "package.json"), "utf8")) as { name?: unknown; version?: unknown };
      if (typeof manifest.name === "string" && typeof manifest.version === "string") {
        return { name: manifest.name, version: manifest.version };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
    }
    const parent = dirname(directory);
    if (parent === directory) return;
    directory = parent;
  }
}

type WorkerLaunch = Pick<RoleProfile, "acpCommand" | "acpArgs" | "profileVersion">;

async function workerHost(role: WorkerLaunch): Promise<WorkerHost> {
  const executable = basename(role.acpCommand).replace(/\.exe$/iu, "");
  const entry = role.acpArgs.find((arg) => isAbsolute(arg) && /\.[cm]?js$/iu.test(arg));
  let adapter: { name: string; version: string } | undefined;
  if (entry) adapter = await adapterPackage(entry);
  const name = adapter?.name ?? "";
  const host = ["@agentclientprotocol/codex-acp", "@zed-industries/codex-acp"].includes(name) || executable === "codex" || executable === "codex-acp" ? "codex"
    : name === "@agentclientprotocol/claude-agent-acp" || executable === "claude" || executable === "claude-agent-acp" ? "claude-code"
    : executable === "agy" ? "antigravity" : "custom";
  return { executable, host, adapter: adapter?.name ?? null, adapterVersion: adapter?.version ?? null, profileVersion: role.profileVersion };
}

export async function workerSelectionEvidence(role: RoleProfile, settings: OverrideInput, feedback: AttributedWorkerFeedback) {
  const current = await workerHost(role);
  const combinations = matchingWorkerCombinations(current, settings, feedback.combinations ?? []);
  const implemented = combinations.filter(group => group.kind === "implementation");
  const setupFailures = feedback.attempts.filter(a => !a.execution && a.outcome === "failed" && a.failure).length;
  return {
    implementationAdvice: implemented.length === 1 ? implementationAdvice(implemented[0]!) : undefined,
    unconfiguredFailures: setupFailures || undefined,
    host: current.host, model: settings.model ?? null, effort: settings.effort ?? null, speedTier: settings.speedTier ?? null,
    profileVersion: current.profileVersion, cost: role.routing?.cost ?? null, combinations,
    excludedTurns: feedback.attempts.length - combinations.reduce((sum, group) => sum + group.turns, 0),
  };
}

export async function workerExecutionSnapshot(
  role: WorkerLaunch, options: readonly AcpConfigOptionView[],
  context: Pick<WorkerExecutionSnapshot, "sessionMode" | "taskKind">,
): Promise<WorkerExecutionSnapshot> {
  const configured = (key: string) => options.find((option) => option.key === key)?.currentValue;
  const model = configured("model");
  const effort = configured("effort");
  return {
    ...await workerHost(role),
    model: typeof model === "string" ? model : null, effort: typeof effort === "string" ? effort : null,
    speed: configured("speed") ?? null, ...context,
  };
}
