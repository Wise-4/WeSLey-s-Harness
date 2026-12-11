import { readFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { RoleProfile } from "@myharness/shared";
import type { WorkerExecutionSnapshot } from "../../../shared/src/worker-evidence.js";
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

export async function workerExecutionSnapshot(
  role: Pick<RoleProfile, "acpCommand" | "acpArgs" | "profileVersion">,
  options: readonly AcpConfigOptionView[],
  context: Pick<WorkerExecutionSnapshot, "sessionMode" | "taskKind">,
): Promise<WorkerExecutionSnapshot> {
  const executable = basename(role.acpCommand).replace(/\.exe$/iu, "");
  const entry = role.acpArgs.find((arg) => isAbsolute(arg) && /\.[cm]?js$/iu.test(arg));
  let adapter: { name: string; version: string } | undefined;
  if (entry) adapter = await adapterPackage(entry);
  const name = adapter?.name ?? "";
  const host = ["@agentclientprotocol/codex-acp", "@zed-industries/codex-acp"].includes(name) || executable === "codex" ? "codex"
    : name === "@agentclientprotocol/claude-agent-acp" || executable === "claude" ? "claude-code"
    : executable === "agy" ? "antigravity" : "custom";
  const configured = (key: string) => options.find((option) => option.key === key)?.currentValue;
  const model = configured("model");
  const effort = configured("effort");
  return {
    executable, host, adapter: adapter?.name ?? null, adapterVersion: adapter?.version ?? null,
    model: typeof model === "string" ? model : null, effort: typeof effort === "string" ? effort : null,
    speed: configured("speed") ?? null, profileVersion: role.profileVersion, ...context,
  };
}
