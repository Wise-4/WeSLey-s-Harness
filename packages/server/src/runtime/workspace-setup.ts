import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { CommandSpec } from "@myharness/shared";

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
