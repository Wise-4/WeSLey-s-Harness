import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { findRoleMentions, toolCategory } from "@myharness/shared";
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
const remoteTool = /(?:^|[_. -])(?:git[_ .-]push|push[_ .-](?:files|commit)|publish[_ .-](?:package|release)|create[_ .-](?:release|pull[_ .-]request)|merge[_ .-]pull[_ .-]request)(?:$|[_. -])/iu;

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

const executable = String.raw`(?:^|[\s;&|("'\x60])(?:[^\s"';&|]*[\\/])?`;
const suffix = String.raw`(?:\.(?:exe|cmd|bat))?["']?[ \t]+`;
const gitOptions = String.raw`(?:(?:-C|-c|--git-dir|--work-tree|--namespace|--config-env|--super-prefix|--attr-source)\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s+|(?:-[pP]|--[^\s;&|]+)\s+)*`;
const gitPush = new RegExp(executable + "git" + suffix + gitOptions + String.raw`push\b`, "iu");
const packageCommand = executable + "(?:npm|pnpm|yarn|bun|cargo)" + suffix +
  String.raw`(?:(?:-w|-C|--workspace|--filter|--dir|--prefix|--cwd)\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s+|(?:--[^\s;&|]+|npm)\s+)*`;
const packagePublish = new RegExp(packageCommand + String.raw`publish\b`, "iu");
export type RemoteAuthorization = "git push" | "package publish";

export function remoteAuthorization(text: string): RemoteAuthorization | undefined {
  let request = text.trim();
  if (request.startsWith("@")) {
    const [mention] = findRoleMentions(request);
    if (mention?.start === 0) request = request.slice(mention.end).trimStart();
  }
  request = request.replace(/[。！!]+$/u, "").trimEnd().replace(/^`([^`]+)`$/u, "$1");
  // Recognize standalone instructions. Questions, examples and multi-step requests
  // can be followed by an explicit command from the operator.
  if (/[`\r\n;&|<>?？，,]/u.test(request) || /(?:^|\s)(?:--dry-run|-n)(?:\s|$)/u.test(request) ||
      /(?:不要|别|禁止|先不|暂不|不必|不用|无需|如果|是否|怎么|如何|能否|才|再|只|列出|示例|\b(?:not|never|don't|if|unless|whether|how|example|should|would|after|then|without|only)\b)/iu.test(request)) return;
  if (/^(?:(?:请\s*)?(?:执行\s*)?|please\s+)(?:git\s+push)(?:[ \t]+[-\w./:@=]+)*$/iu.test(request) ||
      /^(?:请\s*)?(?:帮我\s*)?(?:(?:把|将)\s*(?:当前|本次|这个|这些)?(?:内容|代码|改动|修改|提交|分支)\s*)?(?:推送|push)\s*(?:到|至|to)\s*[\w./:-]+$/iu.test(request) ||
      /^(?:please\s+)?push\s+(?:(?:the\s+)?(?:current\s+)?(?:branch|changes|commits)\s+)?to\s+[\w./:-]+$/iu.test(request)) return "git push";
  if (/^(?:请\s*(?:执行\s*)?|please\s+)?(?:npm|pnpm|yarn|bun|cargo)\s+(?:npm\s+)?publish(?:[ \t]+[-\w./:@=]+)*$/iu.test(request) ||
      /^(?:请\s*)?(?:帮我\s*)?发布(?:当前|这个|该)?(?:npm\s*)?(?:包|软件包)$/iu.test(request)) return "package publish";
}

const prohibitedCommands = [
  new RegExp(executable + "git" + suffix + gitOptions + String.raw`(?:update-ref|pack-refs)\b`, "iu"),
  new RegExp(packageCommand + String.raw`unpublish\b`, "iu"),
  new RegExp(executable + "(?:docker|podman)" + suffix + String.raw`(?:[^;&|\r\n]*\s)?push\b`, "iu"),
  new RegExp(executable + "curl" + suffix + String.raw`[^;&|\r\n]*(?:-X\s*(?:POST|PUT|PATCH|DELETE)|--request(?:=|\s+)(?:POST|PUT|PATCH|DELETE)|--(?:data(?:-\w+)?|upload-file|form|json)\b|(?:^|\s)-(?:d|F|T)\s)`, "iu"),
  new RegExp(executable + "(?:gh|glab)" + suffix +
      String.raw`(?:[^;&|\r\n]*\s)?(?:release\s+(?:create|upload|edit|delete|publish)|(?:pr|mr|issue|gist)\s+(?:create|merge|close|edit|reopen|ready|comment|delete)|repo\s+(?:create|delete|edit|sync)|api\s[^;&|\r\n]*(?:--method\s*=?\s*(?:POST|PUT|PATCH|DELETE)|-X\s*(?:POST|PUT|PATCH|DELETE)|--(?:raw-)?field\b|-f\b|--input\b))\b`, "iu"),
];

function writesGitMetadata(command: string): boolean {
  if (!commandMetadata.test(command)) return false;
  const redirects = [...command.matchAll(/>\s*(?:"([^"]*)"|'([^']*)'|([^\s;&|]+))/gu)];
  return redirects.some((match) => metadata.test(match[1] ?? match[2] ?? match[3]!)) ||
    /(?:^|[\s;&|])(?:tee|rm|rmdir|mv|touch|chmod|truncate|del|remove-item|set-content|add-content|out-file|sed\s+-i)\b|(?:write|append)File(?:Sync)?\s*\(/iu.test(command) ||
    /(?:^|[\s;&|])(?:cp|copy|copy-item)\s+[^;&|]+/iu.test(command) && metadata.test(commandParts(command).at(-1) ?? "");
}

export function prohibitedCommand(command: string, managedMemoryDir?: string, authorization?: RemoteAuthorization): boolean {
  if (managedMemoryDir && !readCommand(command) &&
      command.replaceAll("\\", "/").toLowerCase().includes(managedMemoryDir.replaceAll("\\", "/").toLowerCase() + "/")) return true;
  const unquoted = commandParts(command).join(" ");
  const matches = (pattern: RegExp) => pattern.test(command) || pattern.test(unquoted);
  return prohibitedCommands.some(matches) || writesGitMetadata(command) ||
    authorization !== "git push" && matches(gitPush) ||
    authorization !== "package publish" && matches(packagePublish);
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
  managedMemoryDir?: string, authorization?: RemoteAuthorization,
) {
  const name = call.name ?? "";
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
  const method = String(raw.method ?? args.method ?? "").toUpperCase();
  if (["POST", "PUT", "PATCH", "DELETE"].includes(method) && (raw.url || args.url)) return deny;
  if (server && /(?:github|gitlab|bitbucket)/iu.test(server) &&
      /(?:^|[_. -])(?:create|update|add|delete|merge|push|upload|edit|submit|fork)(?:$|[_. -])/iu.test(tool)) return deny;
  if (commands.some(command => prohibitedCommand(command, managedMemoryDir, authorization)) || remoteTool.test(server ? server + "_" + tool : tool) ||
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
