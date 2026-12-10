import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { toolCategory } from "@myharness/shared";
import type { AcpPermissionRequest } from "../acp/acp-client.js";
import { builtInMcpTools } from "../transport/mcp-bridge.js";

type ToolCall = AcpPermissionRequest["toolCall"];

const allow = { decision: "allow" } as const;
const deny = { decision: "deny" } as const;
const mcpTools = new Set<string>(Object.values(builtInMcpTools));
const pathFields = ["path", "file", "filePath", "file_path", "paths", "filePaths", "file_paths",
  "source", "destination", "sourcePath", "destinationPath", "oldPath", "newPath", "AbsolutePath", "TargetFile", "DirectoryPath", "FilePath"];
const metadata = /(?:^|[\\/])\.git(?:[\\/]|$)/iu;
const commandMetadata = /(?:^|[\\/\s"'=>])\.git(?:[\\/]|[\s"';]|$)/iu;
const destructive = /(?:^|[_. -])(?:delete|remove|unlink|move|rename|truncate|destroy)(?:$|[_. -])/iu;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function commandOf(input: Record<string, unknown>): string {
  const { command, cmd, argv, args, CommandLine } = input;
  if (typeof cmd === "string") return cmd;
  if (Array.isArray(argv)) return argv.join(" ");
  if (Array.isArray(command)) return command.join(" ");
  if (typeof command === "string") return Array.isArray(args) ? [command, ...args].join(" ") : command;
  if (typeof CommandLine === "string") return CommandLine;
  return command && typeof command === "object" ? commandOf(record(command)) : "";
}

function commandParts(command: string): string[] {
  return (command.match(/"[^"]*"|'[^']*'|[^\s]+/gu) ?? []).map((arg) => arg.replace(/^(['"])(.*)\1$/u, "$2"));
}

function writesGitMetadata(command: string): boolean {
  if (!commandMetadata.test(command)) return false;
  const redirects = [...command.matchAll(/>\s*(?:"([^"]*)"|'([^']*)'|([^\s;&|]+))/gu)];
  return redirects.some((match) => metadata.test(match[1] ?? match[2] ?? match[3]!)) ||
    /(?:^|[\s;&|])(?:tee|rm|rmdir|mv|touch|chmod|truncate|del|remove-item|set-content|add-content|out-file|sed\s+-i)\b|(?:write|append)File(?:Sync)?\s*\(/iu.test(command) ||
    /(?:^|[\s;&|])(?:cp|copy|copy-item)\s+[^;&|]+/iu.test(command) && metadata.test(commandParts(command).at(-1) ?? "");
}

export function prohibitedCommand(command: string, managedMemoryDir?: string): boolean {
  if (managedMemoryDir && !readCommand(command) &&
      command.replaceAll("\\", "/").toLowerCase().includes(managedMemoryDir.replaceAll("\\", "/").toLowerCase() + "/")) return true;
  return writesGitMetadata(command);
}

function readCommand(command: string): boolean {
  if (/[;&|<>\r\n`$]/u.test(command)) return false;
  const [program, action] = commandParts(command);
  if (program === "git") return /^(?:status|diff|log|show|ls-files|rev-parse)$/u.test(action ?? "") &&
    !/--(?:ext-diff|textconv|output|exec)\b/u.test(command);
  if (program === "rg") return !/--(?:pre|hostname-bin)\b/u.test(command);
  return /^(?:ls|pwd|cat|head|tail|wc)$/u.test(program ?? "");
}

async function canonicalTarget(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // A dangling symlink can become a write to a protected target.
    if (await lstat(path).then(entry => entry.isSymbolicLink(), () => false)) throw new Error("Cannot verify a dangling symbolic link");
    const parent = dirname(path);
    return parent === path ? path : join(await canonicalTarget(parent), basename(path));
  }
}

export async function inspectToolPermission(
  call: ToolCall, cwd: string, mode: "readonly" | "edit", mcpServer: string, actions: readonly string[] = [],
  managedMemoryDir?: string,
) {
  const name = call.name ?? "";
  if (/^(?:exit_?plan_?mode|approve_?plan)$/iu.test(name) ||
      /^(?:Approve Plan|Ready to code\?)$/iu.test(call.title?.trim() ?? "")) return deny;

  const raw = record(call.rawInput);
  const args = record(raw.arguments);
  const flat = /^mcp__(.+?)__(.+)$/u.exec(name) ?? /^mcp_(myharness-mcp(?:-[a-z0-9-]+)?|agy-fast_fast)_(.+)$/u.exec(name);
  const server = call.mcp?.server ?? flat?.[1];
  const tool = call.mcp?.tool ?? flat?.[2] ?? name;
  if (server === mcpServer || server === "myharness-mcp" || server?.startsWith("myharness-mcp-")) {
    const exact = server === mcpServer && (!flat || flat[1] === server && flat[2] === tool);
    return exact && (mcpTools.has(tool) || actions.includes(tool)) ? allow : deny;
  }

  const category = toolCategory({ ...call, name: tool });
  const mutation = category === "edit" || destructive.test(tool) || !!call.fileChanges?.length;
  const commands = [commandOf(raw), commandOf(args)].filter(Boolean);
  if (!commands.length && category === "command" && typeof call.rawInput === "string") commands.push(call.rawInput);
  const patch = typeof call.rawInput === "string" ? call.rawInput : raw.patch ?? raw.input ?? args.patch;

  const paths = [
    ...(mutation && typeof patch === "string" ? Array.from(patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gmu), line => line[1]) : []),
    ...call.locations?.map(({ path }) => path) ?? [],
    ...call.fileChanges?.map(({ path }) => path) ?? [],
    ...[raw, args].flatMap((input) => pathFields.flatMap((field) => input[field] ?? [])),
  ].filter((path): path is string => typeof path === "string");
  if (commands.some(command => prohibitedCommand(command, managedMemoryDir)) ||
      mutation && paths.some((path) => metadata.test(path) || metadata.test(resolve(cwd, path)))) return deny;

  if (mutation) {
    const base = resolve(cwd, String(raw.cwd ?? args.cwd ?? "."));
    for (const path of paths) {
      const target = await canonicalTarget(resolve(base, path));
      if (metadata.test(target)) return deny;
      if (managedMemoryDir) {
        const local = relative(managedMemoryDir, target);
        if (!isAbsolute(local) && local.split(sep)[0] !== "..") return deny;
      }
    }
  }
  if (mode === "readonly") {
    if (mutation || commands.some(command => !readCommand(command))) return deny;
    if (!commands.length && category !== "read" && !(server === "agy-fast_fast" && ["batch_search", "quick_outline", "read_slices"].includes(tool))) return deny;
  }
  return allow;
}
