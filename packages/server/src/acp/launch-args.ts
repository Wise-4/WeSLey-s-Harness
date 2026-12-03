import type { RoleProfile } from "@myharness/shared";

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
