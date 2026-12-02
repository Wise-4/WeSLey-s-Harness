import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { AcpPermissionRequest } from "../acp/acp-client.js";
import { builtInMcpTools } from "../transport/mcp-bridge.js";

type ToolCall = AcpPermissionRequest["toolCall"];

const mcpTools = new Set<string>(Object.values(builtInMcpTools));
const mutationKinds = new Set(["edit", "delete", "move"]);
const pathFields = [
  "path", "file", "filePath", "file_path", "paths", "filePaths", "file_paths",
  "source", "destination", "sourcePath", "destinationPath", "oldPath", "newPath",
];

function inputOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function within(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return !isAbsolute(suffix) && !suffix.split(sep).some((part) => part === ".." || part.toLowerCase() === ".git");
}

// A new file is scoped by its nearest existing parent. A dangling symlink
// can't prove where a write will land.
async function existingPath(path: string): Promise<string | undefined> {
  for (let current = path; ; current = dirname(current)) {
    try {
      return await realpath(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(current) === current) return;
    }
    if (await lstat(current).then(() => true, (error: NodeJS.ErrnoException) => error.code !== "ENOENT")) return;
  }
}

async function scopedPaths(cwd: string, base: string, paths: unknown[], edit = false): Promise<boolean> {
  const root = await realpath(cwd);
  async function scoped(path: unknown, from: string, excludeRoot: boolean) {
    if (typeof path !== "string" || !path || /[\0*?]/u.test(path) || path.startsWith("~") || /^[a-z][a-z0-9+.-]*:\/\//i.test(path) ||
      path.split(/[\\/]/u).includes("..")) return false;
    const absolute = resolve(from, path);
    if ((!within(cwd, absolute) && !within(root, absolute)) ||
      (excludeRoot && (relative(cwd, absolute) === "" || relative(root, absolute) === ""))) return false;
    const actual = await existingPath(absolute);
    return actual !== undefined && within(root, actual) && (!excludeRoot || relative(root, actual) !== "");
  }
  return await scoped(base, cwd, false) && (await Promise.all(paths.map((path) => scoped(path, base, edit)))).every(Boolean);
}

function filePaths(call: ToolCall, raw: Record<string, unknown>, cwd: string): unknown[] {
  const locations = call.locations?.map(({ path }) => path) ?? [];
  const changes = call.fileChanges ?? [];
  if (changes.some(({ kind }) => kind === "delete")) return [];
  // Codex locations are source paths for a rename, and some diffs can be
  // omitted by the adapter. Require matching add/update evidence for its batch edits.
  if (call.kind === "edit" && (call.title === "Edit files" || call.title === "Editing files")) {
    const ids = new Set(changes.map(({ path }) => resolve(cwd, path)));
    if (!locations.length || changes.some(({ kind }) => kind !== "add" && kind !== "update") ||
      locations.some((path) => !ids.has(resolve(cwd, path))) ||
      ids.size !== new Set(locations.map((path) => resolve(cwd, path))).size) return [];
  }
  return [...locations, ...changes.map(({ path }) => path), ...pathFields.flatMap((key) => {
    const value = raw[key];
    return value === undefined ? [] : Array.isArray(value) ? value : [value];
  })];
}

function commandInput(call: ToolCall, raw: Record<string, unknown>): Record<string, unknown> {
  if (call.name === "run_command" && typeof raw.CommandLine === "string" &&
    Object.keys(raw).every((key) => ["CommandLine", "Cwd", "WaitMsBeforeAsync", "toolSummary"].includes(key))) {
    return { command: raw.CommandLine, cwd: raw.Cwd };
  }
  return raw;
}

function ordinaryTest(raw: Record<string, unknown>): string[] | undefined {
  if (Object.keys(raw).some((key) => !["command", "args", "argv", "cwd"].includes(key))) return;
  // Only recognize a narrow, literal command shape. No shell quoting,
  // expansion, redirection, extra flags or prerequisite commands.
  const { command, args, argv } = raw;
  const tokens = Array.isArray(argv) && command === undefined && args === undefined ? argv
    : Array.isArray(command) && args === undefined && argv === undefined ? command
    : typeof command === "string" && Array.isArray(args) && argv === undefined ? [command, ...args]
    : typeof command === "string" && args === undefined && argv === undefined && /^[A-Za-z0-9_./ -]+$/u.test(command)
      ? command.trim().split(/ +/u) : [];
  if (!tokens.every((value): value is string => typeof value === "string")) return;
  const [program, verb, ...files] = tokens;
  const node = program === process.execPath || program === "node" || (process.platform === "win32" && program === "node.exe");
  if (node && verb === "--test" && files.every((path) => path && !path.startsWith("-"))) return files;
  if (["npm", "pnpm", "yarn", "bun"].some((name) => name === program) && verb === "test" && !files.length) return [];
}

export async function automaticPermission(
  call: ToolCall, cwd: string, mode: "readonly" | "edit", mcpServer: string,
): Promise<"allow" | "deny" | undefined> {
  const prefix = "mcp_" + mcpServer + "_";
  if (call.mcp ? call.mcp.server === mcpServer && mcpTools.has(call.mcp.tool)
    : call.name?.startsWith(prefix) && mcpTools.has(call.name.slice(prefix.length))) return "allow";
  if (mode === "readonly" && ((call.kind && mutationKinds.has(call.kind)) || call.fileChanges?.length)) return "deny";

  const input = inputOf(call.rawInput);
  const raw = call.kind === "execute" ? commandInput(call, input) : input;
  if (raw.additionalPermissions || raw.url || raw.recursive || raw.force) return;
  const base = raw.cwd === undefined ? cwd : raw.cwd;
  if (typeof base !== "string" || !isAbsolute(base)) return;
  if (call.kind === "read" || call.kind === "edit") {
    if (call.rawInput != null && call.rawInput !== input) return;
    if (raw.command !== undefined || raw.argv !== undefined) return;
    const paths = filePaths(call, raw, base);
    if (paths.length && await scopedPaths(cwd, base, paths, call.kind === "edit")) return "allow";
  } else if (call.kind === "execute" && mode === "edit") {
    const files = ordinaryTest(raw);
    if (files && await scopedPaths(cwd, base, [...files, ...(call.locations?.map(({ path }) => path) ?? [])])) return "allow";
  }
}
