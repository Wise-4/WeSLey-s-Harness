import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AcpClient, AcpConfigurationError, AcpProviderError } from "../acp/acp-client.js";
import { HttpError } from "../runtime/inputs.js";

const require = createRequire(import.meta.url);
const presetIds = ["agy", "codex-acp", "claude-agent-acp"] as const;
type PresetId = typeof presetIds[number];
type PresetOptions = Awaited<ReturnType<typeof discoverRolePresetOptions>>;

const optionsTtlMs = 60_000;
const maxCachedOptions = 48;
const maxActiveProbes = 8;
const cachedOptions = new Map<string, { value: PresetOptions; expiresAt: number }>();
const pendingOptions = new Map<string, { refresh: boolean; promise: Promise<PresetOptions> }>();
let activeProbes = 0;

const projectRoot = fileURLToPath(new URL("../../../../", import.meta.url));

function mainRepositoryRoot(): string {
  try {
    const marker = /^gitdir: (.+)$/u.exec(readFileSync(join(projectRoot, ".git"), "utf8").trim());
    if (!marker) return projectRoot;
    const gitDir = resolve(projectRoot, marker[1]!);
    const common = readFileSync(join(gitDir, "commondir"), "utf8").trim();
    return dirname(resolve(gitDir, common));
  } catch {
    return projectRoot;
  }
}

function npmPreset(id: "codex-acp" | "claude-agent-acp", label: string) {
  const moduleName = "@agentclientprotocol/" + id;
  const locations = [join(mainRepositoryRoot(), "node_modules"), ...(require.resolve.paths(moduleName) ?? [])];
  const stable = locations.map((directory) => join(directory, moduleName, "package.json")).find(existsSync);
  const manifestPath = stable ?? require.resolve(moduleName + "/package.json");
  const { bin } = require(manifestPath) as { bin: Record<string, string> };
  const entry = bin[id];
  if (!entry) throw new Error(`ACP package ${id} does not declare a Node entry`);
  return { id, label, acpCommand: process.execPath, acpArgs: [join(dirname(manifestPath), entry)] };
}

function rolePreset(id: PresetId) {
  if (id === "agy") {
    return {
      id,
      label: "Antigravity",
      acpCommand: process.env.MYHARNESS_AGY_EXECUTABLE ?? (process.platform === "win32" ? "agy.exe" : "agy"),
      acpArgs: ["acp", "--stdio"],
    };
  }
  return npmPreset(id, id === "codex-acp" ? "Codex" : "Claude Code");
}

export function rolePresets() {
  return presetIds.map(rolePreset);
}

async function discoverRolePresetOptions(id: PresetId, requestedModel: string | null) {
  let preset: ReturnType<typeof rolePreset>;
  try {
    preset = rolePreset(id);
  } catch {
    throw new HttpError(503, `ACP preset ${id} is unavailable. Run pnpm install and retry.`);
  }

  const cwd = await mkdtemp(join(tmpdir(), "myharness-acp-options-"));
  const client = new AcpClient({ command: preset.acpCommand, args: preset.acpArgs, cwd, model: requestedModel ?? undefined });
  try {
    const configOptions = await client.discoverOptions(cwd, requestedModel ?? undefined);
    return { configOptions: configOptions.filter(({ key }) => key === "model" || key === "effort" || key === "speed") };
  } catch (error) {
    if (error instanceof AcpConfigurationError) {
      throw new HttpError(422, `${preset.label} does not offer the requested model. Reload its model choices and retry.`);
    }
    if (error instanceof AcpProviderError && error.kind === "auth_required") {
      throw new HttpError(401, `${preset.label} requires authentication. Sign in with its local CLI and retry.`);
    }
    if (error instanceof AcpProviderError && error.kind === "quota_exhausted") {
      throw new HttpError(429, `${preset.label} reached a usage limit. Retry when the limit resets.`);
    }
    throw new HttpError(503, `Could not load ${preset.label} options. Check the local CLI installation and login, then retry.`);
  } finally {
    if (!(await client.forceKillTree()).verifiedExited) {
      throw new HttpError(503, `Could not confirm ${preset.label} discovery exited. Restart myHarness before retrying.`);
    }
    await rm(cwd, { recursive: true, force: true });
  }
}

export async function rolePresetOptions(presetId: string, requestedModel: string | null, refresh = false): Promise<PresetOptions> {
  const id = presetIds.find((candidate) => candidate === presetId);
  if (!id) throw new HttpError(404, "ACP preset not found");
  if (requestedModel !== null && (!requestedModel.trim() || requestedModel.includes("\0"))) {
    throw new HttpError(400, "Model must be a nonempty ACP model ID");
  }

  const key = JSON.stringify([id, requestedModel]);
  const pending = pendingOptions.get(key);
  if (pending && (!refresh || pending.refresh)) return pending.promise;

  const cached = cachedOptions.get(key);
  if (!refresh && cached && cached.expiresAt > performance.now()) {
    cachedOptions.delete(key);
    cachedOptions.set(key, cached);
    return cached.value;
  }
  if (activeProbes >= maxActiveProbes) throw new HttpError(503, "Too many ACP option probes are in progress. Retry shortly.");

  cachedOptions.delete(key);
  activeProbes++;
  const promise = discoverRolePresetOptions(id, requestedModel).then((value) => {
    // A refresh can supersede an older request for the same key.
    if (pendingOptions.get(key)?.promise === promise) {
      const now = performance.now();
      const record = { value, expiresAt: now + optionsTtlMs };
      cachedOptions.set(key, record);
      // 默认目录和其中当前型号的档位来自同一份 ACP 回执。其他型号仍需实际切换后核对。
      const model = value.configOptions.find(item => item.key === "model");
      if (!requestedModel && model?.options.some(item => item.value === model.currentValue)) {
        const alias = JSON.stringify([id, model.currentValue]);
        if (!pendingOptions.has(alias) && (cachedOptions.get(alias)?.expiresAt ?? 0) <= now) cachedOptions.set(alias, record);
      }
      while (cachedOptions.size > maxCachedOptions) cachedOptions.delete(cachedOptions.keys().next().value!);
    }
    return value;
  }).finally(() => {
    activeProbes--;
    if (pendingOptions.get(key)?.promise === promise) pendingOptions.delete(key);
  });
  pendingOptions.set(key, { refresh, promise });
  return promise;
}
