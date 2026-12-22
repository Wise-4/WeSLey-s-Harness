import { execFile } from "node:child_process";
import type { Stats } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import type { RoomFileSource } from "@myharness/shared";
import { isProtectedPath, readProtectedManifest, WorktreeProtectionError } from "../git/worktree-environment.js";
import { HttpError } from "../errors.js";
import { checkFolderRoot, hasGitMarker } from "./workspace-root.js";

export const roomFileLimits = { bytes: 256 * 1024, pathBytes: 4096, depth: 64, entries: 512, scanned: 4096, matches: 128, queryBytes: 512 };
const run = promisify(execFile);

export function roomFileSource(input: string | null): RoomFileSource {
  if (input === null || input === "repo") return "repo";
  if (input === "task") return "task";
  throw new HttpError(400, "source must be repo or task");
}

export function roomFilePathParts(path: string, content = false): string[] {
  if (Buffer.byteLength(path) > roomFileLimits.pathBytes || /\p{Cc}/u.test(path) || /[\\:]/u.test(path) || isAbsolute(path)) {
    throw new HttpError(400, "Invalid relative file path");
  }
  if (!path && !content) return [];
  const parts = path.split("/");
  if (parts.length > roomFileLimits.depth || parts.some((part) => !part || part === "." || part === "..")) {
    throw new HttpError(400, "Invalid relative file path");
  }
  if (parts.some((part) => part.toLowerCase() === ".git")) throw new HttpError(403, "Git metadata is not available");
  return parts;
}

export function roomFileError(error: unknown): never {
  if (error instanceof HttpError) throw error;
  if (error instanceof WorktreeProtectionError) throw new HttpError(409, "Cannot verify protected workspace files");
  switch ((error as NodeJS.ErrnoException).code) {
    case "ENOENT": throw new HttpError(404, "File or directory not found");
    case "EACCES":
    case "EPERM": throw new HttpError(403, "File access is denied");
    case "ENOTDIR":
    case "ELOOP": throw new HttpError(409, "File path changed");
    case "EINVAL":
    case "ENAMETOOLONG": throw new HttpError(400, "Invalid file path");
    case "ABORT_ERR": throw new HttpError(409, "File request cancelled");
    default: throw error;
  }
}

export function sameFile(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.mode === right.mode && left.nlink === right.nlink;
}

export async function inspectPath(root: string, parts: string[], content = false) {
  let target = root;
  let info: Stats | undefined;
  for (const [index, part] of parts.entries()) {
    target = join(target, part);
    info = await lstat(target);
    const lastFile = content && index === parts.length - 1;
    if (lastFile ? !info.isFile() || info.nlink !== 1 : !info.isDirectory()) {
      throw new HttpError(403, "Only real directories and single-link regular files are available");
    }
    if (!lastFile && await lstat(join(target, ".git")).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    })) throw new HttpError(403, "Nested repositories are not available");
  }
  if (!info) {
    info = await lstat(root);
    if (!info.isDirectory()) throw new HttpError(403, "Root is not a real directory");
  }
  if (await realpath(target) !== target) throw new HttpError(403, "File path leaves its root");
  return { target, info };
}

export async function gitPaths(
  root: string, args: string[], signal?: AbortSignal, input?: string, onOutputLimit?: (partial: string) => string,
): Promise<string> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
  Object.assign(env, { GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" });
  const pending = run("git", ["-c", "core.fsmonitor=false", ...args], {
    cwd: root, env, windowsHide: true, maxBuffer: Math.max(1024 * 1024, Buffer.byteLength(input ?? "")), timeout: 5000, signal,
  });
  pending.child.stdin?.end(input);
  try {
    return (await pending).stdout;
  } catch (error) {
    if (args[0] === "check-ignore" && (error as { code?: number }).code === 1) return "";
    if ((error as { code?: string }).code === "ABORT_ERR") throw error;
    const limited = error as { code?: string; stdout?: string };
    if (onOutputLimit && limited.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" && typeof limited.stdout === "string") {
      return onOutputLimit(limited.stdout);
    }
    throw new HttpError(409, "Cannot verify Git file visibility");
  }
}

export async function metadataRoots(root: string, signal?: AbortSignal): Promise<string[]> {
  const output = await gitPaths(root, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"], signal);
  return Promise.all(output.trimEnd().split(/\r?\n/u).map((path) => realpath(path)));
}

export function inMetadata(metadata: string[], target: string): boolean {
  return metadata.some((root) => {
    const suffix = relative(root, target);
    return !isAbsolute(suffix) && !suffix.split(sep).includes("..");
  });
}

export async function ignoredPaths(root: string, paths: string[], signal?: AbortSignal): Promise<Set<string>> {
  if (!paths.length) return new Set();
  const output = await gitPaths(root, ["check-ignore", "--no-index", "-z", "--stdin"], signal, paths.join("\0") + "\0");
  return new Set(output.split("\0").filter(Boolean));
}

export function hiddenPath(path: string): boolean {
  return path.split("/").some((part) => part.startsWith("."));
}

export async function visiblePaths(root: string, paths: string[], protectedPaths: readonly string[], signal?: AbortSignal): Promise<Set<string>> {
  const candidates = paths.filter((path) => !isProtectedPath(path, protectedPaths));
  const ignored = await ignoredPaths(root, candidates, signal);
  const visible = new Set(candidates.filter((path) => !ignored.has(path) && !hiddenPath(path)));
  const hidden = candidates.filter((path) => !ignored.has(path) && hiddenPath(path));
  for (let start = 0; start < hidden.length;) {
    let end = start;
    let bytes = 0;
    while (end < hidden.length && bytes + Buffer.byteLength(hidden[end]!) + 32 <= 24 * 1024) {
      bytes += Buffer.byteLength(hidden[end]!) + 32;
      end++;
    }
    const batch = hidden.slice(start, end);
    const tracked = (await gitPaths(root, ["ls-files", "--cached", "-z", "--", ...batch.map((path) => ":(literal)" + path)], signal))
      .split("\0").filter(Boolean);
    for (const path of batch) {
      if (tracked.some((file) => file === path || file.startsWith(path + "/"))) visible.add(path);
    }
    start = end;
  }
  return visible;
}

// 普通文件夹下遇到 Git 仓库时，转入该仓库自己的忽略和保护规则。
export async function folderGitScope(root: string, dirs: string[]) {
  await checkFolderRoot(root);
  for (let parent = root; ; parent = dirname(parent)) {
    if (await hasGitMarker(parent)) return { directory: root, prefix: "" };
    if (parent === dirname(parent)) break;
  }
  let directory = root;
  for (const [i, part] of dirs.entries()) {
    if (part.startsWith(".")) throw new HttpError(403, "Hidden folder is not available");
    directory = join(directory, part);
    if (!(await lstat(directory)).isDirectory() || await realpath(directory) !== directory) {
      throw new HttpError(403, "Only real directories are available");
    }
    if (await hasGitMarker(directory)) return { directory, prefix: dirs.slice(0, i + 1).join("/") };
  }
  return undefined;
}

export async function visibleFile(root: string, path: string, signal?: AbortSignal, folder = false) {
  let parts = roomFilePathParts(path, true);
  signal?.throwIfAborted();
  if (folder) {
    const scope = await folderGitScope(root, parts.slice(0, -1));
    if (!scope) {
      if (hiddenPath(path)) throw new HttpError(403, "Hidden file is not available");
      return inspectPath(root, parts, true);
    }
    root = scope.directory;
    if (scope.prefix) {
      path = path.slice(scope.prefix.length + 1);
      parts = path.split("/");
    }
  }
  const file = await inspectPath(root, parts, true);
  const metadata = await metadataRoots(root, signal);
  if (inMetadata(metadata, file.target)) throw new HttpError(403, "Git metadata is not available");
  const protectedPaths = await readProtectedManifest(metadata[0]!);
  if (!(await visiblePaths(root, [path], protectedPaths, signal)).has(path)) throw new HttpError(403, "File is not visible");
  return file;
}

export async function validateRoomFileReference(root: string, path: string, signal?: AbortSignal, folder = false): Promise<void> {
  await visibleFile(root, path, signal, folder);
  signal?.throwIfAborted();
}
