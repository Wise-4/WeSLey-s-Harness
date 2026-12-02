import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);

function npmPreset(id: "codex-acp" | "claude-agent-acp", label: string) {
  const manifestPath = require.resolve(`@agentclientprotocol/${id}/package.json`);
  const { bin } = require(manifestPath) as { bin: Record<string, string> };
  const entry = bin[id];
  if (!entry) throw new Error(`ACP package ${id} does not declare a Node entry`);
  return { id, label, acpCommand: process.execPath, acpArgs: [join(dirname(manifestPath), entry)] };
}

export function rolePresets() {
  return [
    {
      id: "agy" as const,
      label: "Antigravity",
      acpCommand: process.env.MYHARNESS_AGY_EXECUTABLE ?? (process.platform === "win32" ? "agy.exe" : "agy"),
      acpArgs: ["acp", "--stdio"],
    },
    npmPreset("codex-acp", "Codex"),
    npmPreset("claude-agent-acp", "Claude Code"),
  ];
}
