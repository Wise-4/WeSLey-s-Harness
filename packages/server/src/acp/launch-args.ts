import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import type { RoleProfile } from "@myharness/shared";

// Use the same host for preset discovery and real sessions, including previously saved presets.
export function acpEnvironment(command: string, args: string[], overrides?: NodeJS.ProcessEnv, model?: string) {
  const env = { ...process.env, ...overrides };
  // Claude SDK 运行时切模会额外请求网关确认，繁忙时先于排队失败。新进程直接指定，握手后仍校验实际型号。
  if (model && /[\\/]@agentclientprotocol[\\/]claude-agent-acp[\\/]dist[\\/]index\.js$/iu.test(args[0] ?? "")) {
    env.ANTHROPIC_MODEL = model;
  }
  const codex = /(?:^|[\\/])codex-acp(?:\.exe)?$/iu.test(command) ||
    /[\\/]@agentclientprotocol[\\/]codex-acp[\\/]dist[\\/]index\.js$/iu.test(args[0] ?? "");
  if (!codex || env.CODEX_PATH) return env;
  if (env.MYHARNESS_CODEX_EXECUTABLE) {
    env.CODEX_PATH = env.MYHARNESS_CODEX_EXECUTABLE;
    return env;
  }
  // On Windows codex-acp resolves npm shims through cross-spawn. Our own child is the Node adapter.
  const names = process.platform === "win32" ? ["codex.exe", "codex.cmd"] : ["codex"];
  for (const dir of (env.PATH ?? env.Path ?? "").split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    for (const name of names) {
      const binary = join(dir, name);
      try {
        accessSync(binary, constants.X_OK);
        if (statSync(binary).isFile()) return { ...env, CODEX_PATH: binary };
      } catch { /* Skip missing and inaccessible entries. */ }
    }
  }
  return env;
}

export function roleLaunchArgs(
  role: Pick<RoleProfile, "acpCommand" | "acpArgs" | "isolateHostPlugins">,
  isolatedGeminiDir: string,
): string[] {
  const executable = role.acpCommand.split(/[\\/]/u).at(-1);
  const isAgy = /^(?:agy|agy\.exe)$/iu.test(executable ?? "") ||
    role.acpCommand === process.env.MYHARNESS_AGY_EXECUTABLE;
  if (!isAgy || role.acpArgs[0] !== "acp" || !role.isolateHostPlugins) return role.acpArgs;

  const isolation = ["--include-default-customizations=false", `--gemini-dir=${isolatedGeminiDir}`];
  const args: string[] = [];
  for (let i = 0; i < role.acpArgs.length; i++) {
    const arg = role.acpArgs[i]!;
    if (arg === "--") return [...args, ...isolation, ...role.acpArgs.slice(i)];
    if (arg.startsWith("--include-default-customizations=")) continue;
    if (arg === "--include-default-customizations") {
      if (role.acpArgs[i + 1] === "true" || role.acpArgs[i + 1] === "false") i++;
      continue;
    }
    if (/^--gemini[-_]dir(?:=|$)/u.test(arg)) {
      if (!arg.includes("=") && role.acpArgs[i + 1] && !role.acpArgs[i + 1]!.startsWith("-")) i++;
      continue;
    }
    args.push(arg);
  }
  return [...args, ...isolation];
}
