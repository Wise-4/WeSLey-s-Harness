import { lstat, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { toolCategory, type ToolPolicy } from "@myharness/shared";
import type { AcpPermissionRequest } from "../acp/acp-client.js";
import { builtInMcpTools } from "../transport/mcp-bridge.js";

type ToolCall = AcpPermissionRequest["toolCall"];

export interface ToolPermissionCheck {
  decision?: "allow" | "deny";
  grantKey?: string;
}

const allow = { decision: "allow" } as const;
const deny = { decision: "deny" } as const;
const mcpTools = new Set<string>(Object.values(builtInMcpTools));
const pathFields = ["path", "file", "filePath", "file_path", "paths", "filePaths", "file_paths",
  "source", "destination", "sourcePath", "destinationPath", "oldPath", "newPath", "AbsolutePath", "TargetFile", "DirectoryPath", "FilePath"];
const metadata = /(?:^|[\\/])\.git(?:[\\/]|$)/iu;
const commandMetadata = /(?:^|[\\/\s"'=>])\.git(?:[\\/]|[\s"';]|$)/iu;
const destructive = /(?:^|[_. -])(?:delete|remove|unlink|move|rename|truncate|destroy)(?:$|[_. -])/iu;
const remoteTool = /(?:^|[_. -])(?:git[_ .-]push|push[_ .-](?:files|commit)|publish[_ .-](?:package|release)|create[_ .-](?:release|pull[_ .-]request)|merge[_ .-]pull[_ .-]request)(?:$|[_. -])/iu;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function commandOf(input: Record<string, unknown>): string {
  const { command, argv, args, CommandLine } = input;
  if (Array.isArray(argv)) return argv.join(" ");
  if (Array.isArray(command)) return command.join(" ");
  if (typeof command === "string") return Array.isArray(args) ? [command, ...args].join(" ") : command;
  if (typeof CommandLine === "string") return CommandLine;
  return command && typeof command === "object" ? commandOf(record(command)) : "";
}

function commandParts(command: string): string[] {
  return (command.match(/"[^"]*"|'[^']*'|[^\s]+/gu) ?? []).map((arg) => arg.replace(/^(['"])(.*)\1$/u, "$2"));
}

function isRemoteCommand(command: string): boolean {
  const executable = String.raw`(?:^|[\s;&|("'\x60])(?:[^\s"';&|]*[\\/])?`;
  const suffix = String.raw`(?:\.(?:exe|cmd|bat))?["']?[ \t]+`;
  return new RegExp(executable + "git" + suffix + String.raw`(?:(?:-C|-c|--git-dir|--work-tree|--namespace|--config-env|--super-prefix|--attr-source)\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s+|(?:-[pP]|--[^\s;&|]+)\s+)*push\b`, "iu").test(command) ||
    new RegExp(executable + "(?:npm|pnpm|yarn|bun)" + suffix + String.raw`(?:(?:-w|-C|--workspace|--filter|--dir|--prefix|--cwd)\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s+|(?:--[^\s;&|]+|npm)\s+)*(?:publish|unpublish)\b`, "iu").test(command) ||
    new RegExp(executable + "(?:gh|glab)" + suffix +
      String.raw`(?:[^;&|\r\n]*\s)?(?:release\s+(?:create|upload|edit|delete|publish)|(?:pr|mr|issue|gist)\s+(?:create|merge|close|edit|reopen|ready|comment|delete)|repo\s+(?:create|delete|edit|sync)|api\s[^;&|\r\n]*(?:--method\s*=?\s*(?:POST|PUT|PATCH|DELETE)|-X\s*(?:POST|PUT|PATCH|DELETE)|--(?:raw-)?field\b|-f\b|--input\b))\b`, "iu").test(command);
}

function writesGitMetadata(command: string): boolean {
  if (!commandMetadata.test(command)) return false;
  const redirects = [...command.matchAll(/>\s*(?:"([^"]*)"|'([^']*)'|([^\s;&|]+))/gu)];
  return redirects.some((match) => metadata.test(match[1] ?? match[2] ?? match[3]!)) ||
    /(?:^|[\s;&|])(?:tee|rm|rmdir|mv|touch|chmod|truncate|del|remove-item|set-content|add-content|out-file|sed\s+-i)\b|(?:write|append)File(?:Sync)?\s*\(/iu.test(command) ||
    /(?:^|[\s;&|])(?:cp|copy|copy-item)\s+[^;&|]+/iu.test(command) && metadata.test(commandParts(command).at(-1) ?? "");
}

function readCommand(command: string): boolean {
  if (/[;&|<>\r\n`$]/u.test(command)) return false;
  const [program, action] = commandParts(command);
  if (program === "git") return /^(?:status|diff|log|show|ls-files|rev-parse)$/u.test(action ?? "") &&
    !/--(?:ext-diff|textconv|output|exec)\b/u.test(command);
  if (program === "rg") return !/--(?:pre|hostname-bin)\b/u.test(command);
  return /^(?:ls|pwd|cat|head|tail|wc)$/u.test(program ?? "");
}

function inside(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return !isAbsolute(suffix) && suffix.split(sep)[0] !== "..";
}

async function scoped(root: string, path: string): Promise<boolean> {
  if (!inside(root, path)) return false;
  for (let candidate = path; inside(root, candidate); candidate = dirname(candidate)) {
    try {
      return inside(root, await realpath(candidate));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || candidate === root) return false;
      if (await lstat(candidate).then(() => true, (failure: NodeJS.ErrnoException) => failure.code !== "ENOENT")) return false;
    }
  }
  return false;
}

export async function inspectToolPermission(
  call: ToolCall, cwd: string, mode: "readonly" | "edit", mcpServer: string, policy: ToolPolicy = "ask_unknown",
  leaderAuthorized = false, batchAuthorized = leaderAuthorized, protectedReadonly = false,
): Promise<ToolPermissionCheck> {
  const name = call.name ?? "";
  const raw = record(call.rawInput);
  const args = record(raw.arguments);
  const flat = /^mcp__(.+?)__(.+)$/u.exec(name) ?? /^mcp_(myharness-mcp(?:-[a-z0-9-]+)?|agy-fast_fast)_(.+)$/u.exec(name);
  const server = call.mcp?.server ?? flat?.[1];
  const tool = call.mcp?.tool ?? flat?.[2] ?? name;
  if (server === mcpServer && mcpTools.has(tool) && (!flat || flat[1] === server && flat[2] === tool)) {
    if (tool === builtInMcpTools.delegateExecution) return leaderAuthorized ? allow : deny;
    if (tool === builtInMcpTools.delegateReadonlyBatch) return batchAuthorized ? allow : deny;
    return allow;
  }
  if (server === "myharness-mcp" || server?.startsWith("myharness-mcp-") ||
      tool === builtInMcpTools.delegateExecution || tool === builtInMcpTools.delegateReadonlyBatch) return deny;

  const category = toolCategory({ ...call, name: tool });
  const mutation = category === "edit" || destructive.test(tool);
  const commands = [commandOf(raw), commandOf(args)].filter(Boolean);
  const paths = [
    ...call.locations?.map(({ path }) => path) ?? [],
    ...call.fileChanges?.map(({ path }) => path) ?? [],
    ...[raw, args].flatMap((input) => pathFields.flatMap((field) => input[field] ?? [])),
  ].filter((path): path is string => typeof path === "string");
  if (commands.some((command) => isRemoteCommand(command) || isRemoteCommand(commandParts(command).join(" "))) || remoteTool.test(server ? server + "_" + tool : tool) ||
      mutation && paths.some((path) => metadata.test(path) || metadata.test(resolve(cwd, path))) ||
      commands.some(writesGitMetadata)) return deny;

  const readonly = mode === "readonly" && (protectedReadonly || policy !== "full_auto");
  if (readonly && (mutation || category === "command" && !commands.length ||
      commands.some((command) => !readCommand(command)))) return deny;
  if (policy === "full_auto") return allow;

  if (destructive.test(tool) || call.kind === "delete" || call.kind === "move" ||
      call.fileChanges?.some(({ kind }) => kind === "delete" || kind === "move" || kind === "rename") ||
      [raw, args].some(({ recursive, force, additionalPermissions }) => recursive || force || additionalPermissions)) return deny;
  const root = await realpath(cwd);
  const bases = [raw.cwd, raw.Cwd, args.cwd, args.Cwd].filter((path): path is string => typeof path === "string");
  const base = resolve(root, bases[0] ?? ".");
  if (!(await Promise.all([...bases.map((path) => resolve(root, path)), ...paths.map((path) => resolve(base, path))]
    .map((path) => scoped(root, path)))).every(Boolean)) return deny;

  if (server) {
    const readLike = category === "read" || server === "agy-fast_fast" && ["batch_search", "quick_outline", "read_slices"].includes(tool);
    if (commands.length || readonly && !readLike) return deny;
    return readLike ? { grantKey: "mcp:" + server } : {};
  }
  if (commands.length) {
    if (commands.length !== 1) return deny;
    const command = commands[0]!;
    if (/[;&|<>\r\n`$]/u.test(command) || /^(?:rm|rmdir|del|remove-item)\b/iu.test(command)) return deny;
    const [program, file, ...operands] = commandParts(command);
    const pathArgs = [file, ...operands].filter((arg): arg is string => !!arg && /[\\/]/u.test(arg) && !arg.startsWith("-"));
    if (!(await Promise.all(pathArgs.map((path) => scoped(root, resolve(base, path))))).every(Boolean)) return deny;
    if (readCommand(command)) return allow;
    if (program === "pnpm" && !operands.length && /^(?:test|build|typecheck)$/u.test(file ?? "") ||
        program === "node" && file === "--test" && operands.every((arg) => !arg.startsWith("-"))) return allow;
    if (program === "node" && file && /\.[cm]?js$/iu.test(file) && !file.startsWith("-") &&
        operands.every((arg) => /[\\/]/u.test(arg) && !arg.startsWith("-")) && await scoped(root, resolve(base, file)) &&
        await stat(resolve(base, file)).then((entry) => entry.isFile(), () => false)) {
      const script = "./" + relative(root, resolve(base, file)).split(sep).join("/");
      const directory = relative(root, base).split(sep).join("/");
      return { grantKey: "command:node " + JSON.stringify(script) + (directory ? " (cwd " + JSON.stringify(directory) + ")" : "") };
    }
    return {};
  }
  if (category === "read" || mutation) return paths.length ? allow : deny;
  return {};
}
