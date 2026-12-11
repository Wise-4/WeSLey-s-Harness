import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { toolCategory } from "@myharness/shared";
import type { AcpPermissionRequest } from "../acp/acp-client.js";
import { git } from "../git/git-guard.js";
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

type Command = string | string[];

function commandOf(input: Record<string, unknown>): Command | undefined {
  const { command, cmd, argv, args, CommandLine } = input;
  if (typeof cmd === "string") return cmd;
  if (Array.isArray(argv) && argv.every(part => typeof part === "string")) return argv;
  if (Array.isArray(command) && command.every(part => typeof part === "string")) return command;
  if (typeof command === "string") return Array.isArray(args) && args.every(part => typeof part === "string") ? [command, ...args] : command;
  if (typeof CommandLine === "string") return CommandLine;
  return command && typeof command === "object" ? commandOf(record(command)) : undefined;
}

const commandText = (cmd: Command) => typeof cmd === "string" ? cmd : cmd.join(" ");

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

// Only these executable identities gain the narrow remote-ref permission; a basename match is insufficient.
const gitIdentity = (path: string) => process.platform === "win32" ? path.replaceAll("/", "\\").toLowerCase() : path;
const systemGit = new Set((process.platform === "win32"
  ? ["git", "git.exe", ...[process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].flatMap(dir =>
    dir ? [join(dir, "Git", "cmd", "git.exe"), join(dir, "Git", "bin", "git.exe")] : [])]
  : ["git", join(sep, "usr", "bin", "git"), join(sep, "bin", "git"),
    ...(process.platform === "darwin" ? [join(sep, "Library", "Developer", "CommandLineTools", "usr", "bin", "git"),
      join(sep, "Applications", "Xcode.app", "Contents", "Developer", "usr", "bin", "git")] : [])]
).map(gitIdentity));

async function remoteRefRead(command: Command, cwd: string, raw: Record<string, unknown>, args: Record<string, unknown>) {
  const words = typeof command === "string" ? commandParts(command) : command;
  const [program = "", action, remote = "", ref = ""] = words;
  if (words.length !== 4 || !systemGit.has(gitIdentity(program)) || action !== "ls-remote" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(remote) || !/^refs\/(?:heads|tags)\/[\p{L}\p{N}._+/-]+$/u.test(ref) ||
    ref.includes("..") || ref.endsWith(".") || ref.split("/").some(part => !part || part.startsWith(".") || part.endsWith(".lock"))) return false;
  // Do not let shell syntax or an environment/launcher override change what this grant executes.
  if ((typeof command === "string" && /[;&|<>\r\n`$]/u.test(command)) ||
    [raw, args].some(input => input.env != null || input.environment != null || input.shell != null ||
      input.command && typeof input.command === "object" && !Array.isArray(input.command) ||
      Object.entries(record(input.additionalPermissions)).some(([key, value]) => key !== "network" && value != null))) return false;
  const requested = raw.cwd ?? args.cwd ?? cwd;
  if (typeof requested !== "string") return false;
  const directory = resolve(cwd, requested);
  try {
    if (directory !== cwd) {
      const commonDir = (root: string) => git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"], { isolated: true });
      const [ours, theirs] = await Promise.all([commonDir(cwd), commonDir(directory)]);
      if (ours !== theirs) return false;
    }
    // get-url checks the configured name and expands insteadOf without contacting the remote.
    const url = (await git(directory, ["remote", "get-url", remote])).trim();
    const ssh = !isAbsolute(url) && (/^ssh:\/\//iu.test(url) || /^(?:[\w.-]+@)?[\w.-]+:(?!:|\/\/)./u.test(url));
    if (!isAbsolute(url) && !ssh && !/^(?:https?|git|file):\/\//iu.test(url)) return false;
    if (ssh && (process.env.GIT_SSH_COMMAND || process.env.GIT_SSH)) return false;
    const transportKeys = "^(" + (ssh ? "core\\.sshcommand|" : "") + "remote\\." + remote.replaceAll(".", "\\.") + "\\.(vcs|uploadpack))$";
    const overrides = await git(directory, ["config", "--name-only", "--get-regexp", transportKeys]).catch((error: unknown) => {
      if ((error as { code?: number }).code === 1) return "";
      throw error;
    });
    return !overrides.trim();
  } catch {
    return false;
  }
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
  const commands = [commandOf(raw), commandOf(args)].filter((command): command is Command => !!command);
  if (!commands.length && category === "command" && typeof call.rawInput === "string") commands.push(call.rawInput);
  const patch = typeof call.rawInput === "string" ? call.rawInput : raw.patch ?? raw.input ?? args.patch;

  const paths = [
    ...(mutation && typeof patch === "string" ? Array.from(patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gmu), line => line[1]) : []),
    ...call.locations?.map(({ path }) => path) ?? [],
    ...call.fileChanges?.map(({ path }) => path) ?? [],
    ...[raw, args].flatMap((input) => pathFields.flatMap((field) => input[field] ?? [])),
  ].filter((path): path is string => typeof path === "string");
  if (commands.some(command => prohibitedCommand(commandText(command), managedMemoryDir)) ||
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
    if (mutation) return deny;
    for (const command of commands) {
      if (!readCommand(commandText(command)) && !await remoteRefRead(command, cwd, raw, args)) return deny;
    }
    if (!commands.length && category !== "read" && !(server === "agy-fast_fast" && ["batch_search", "quick_outline", "read_slices"].includes(tool))) return deny;
  }
  return allow;
}
