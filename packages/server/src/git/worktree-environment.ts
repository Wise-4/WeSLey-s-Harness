import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, realpath, rm, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";

const manifest = "myharness-local-files.json";
const noFollow = constants.O_NOFOLLOW ?? 0;

export class WorktreeProtectionError extends Error {}

export function mappedPathKey(path: string): string {
  return path.normalize("NFC").toLowerCase();
}

export function validMappedPath(path: string): boolean {
  return !/[\\:*?"<>|\p{Cc}]/u.test(path) && path.split("/").every((part) => !!part && !/[. ]$/u.test(part) &&
    !/^\.git$/iu.test(part) && !/^(?:con|prn|aux|nul|(?:com|lpt)[0-9¹²³])(?:\.|$)/iu.test(part));
}

export function isProtectedPath(path: string, paths: readonly string[]): boolean {
  const key = mappedPathKey(path);
  return paths.some((value) => {
    const protectedKey = mappedPathKey(value);
    return key === protectedKey || key.startsWith(protectedKey + "/");
  });
}

function missing(error: NodeJS.ErrnoException) {
  if (error.code !== "ENOENT") throw error;
}

export async function readProtectedManifest(directory: string): Promise<string[]> {
  const file = join(directory, manifest);
  const info = await lstat(file).catch(missing);
  if (!info) return [];
  if (!info.isFile() || info.nlink !== 1) throw new WorktreeProtectionError("Cannot verify protected workspace files");
  const input = await open(file, constants.O_RDONLY | noFollow);
  try {
    if (!sameFile(info, await input.stat())) throw new WorktreeProtectionError("Cannot verify protected workspace files");
    const text = await input.readFile("utf8");
    let paths: unknown;
    try { paths = JSON.parse(text); } catch { throw new WorktreeProtectionError("Cannot verify protected workspace files"); }
    if (!Array.isArray(paths) || paths.some((path: unknown) => typeof path !== "string" || !validMappedPath(path))) {
      throw new WorktreeProtectionError("Cannot verify protected workspace files");
    }
    return paths as string[];
  } finally {
    await input.close();
  }
}

export async function writeProtectedManifest(directory: string, paths: string[]): Promise<void> {
  if (!paths.length) return;
  const output = await open(join(directory, manifest), "wx", 0o600);
  try {
    await output.writeFile(JSON.stringify(paths));
    await output.sync();
  } finally {
    await output.close();
  }
}

function sameFile(expected: Stats, actual: Stats): boolean {
  return actual.isFile() && actual.nlink === 1 && expected.dev === actual.dev && expected.ino === actual.ino;
}

async function copyFileContents(source: FileHandle, target: FileHandle, signal?: AbortSignal): Promise<void> {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  for (;;) {
    signal?.throwIfAborted();
    const { bytesRead } = await source.read(buffer);
    if (!bytesRead) return;
    let offset = 0;
    while (offset < bytesRead) {
      signal?.throwIfAborted();
      offset += (await target.write(buffer, offset, bytesRead - offset)).bytesWritten;
    }
  }
}

async function mappedFile(root: string, path: string, destination: boolean) {
  const parts = path.split("/");
  let directory = root;
  for (const part of parts.slice(0, -1)) {
    directory = join(directory, part);
    let info = await lstat(directory).catch(missing);
    if (!info && destination) {
      await mkdir(directory);
      info = await lstat(directory);
    }
    if (!info) return;
    if (!info.isDirectory() || await realpath(directory) !== directory || await lstat(join(directory, ".git")).catch(missing)) {
      throw new WorktreeProtectionError("A mapped workspace path passes through a link or Git repository");
    }
  }
  const file = join(directory, parts.at(-1)!);
  const info = await lstat(file).catch(missing);
  if (destination ? !!info : info && (!info.isFile() || info.nlink !== 1 || await realpath(file) !== file)) {
    throw new WorktreeProtectionError("A mapped workspace file is linked, tracked or already exists");
  }
  return { file, info };
}

export async function copyLocalWorkspaceFiles(repoRoot: string, cwd: string, paths: readonly string[], signal?: AbortSignal): Promise<void> {
  if (!paths.length) return;
  if (await realpath(repoRoot) !== repoRoot || await realpath(cwd) !== cwd) {
    throw new WorktreeProtectionError("Cannot verify workspace file roots");
  }
  for (const path of paths) {
    signal?.throwIfAborted();
    const source = await mappedFile(repoRoot, path, false);
    if (!source?.info) continue;
    const { file } = (await mappedFile(cwd, path, true))!;
    const opened = await open(source.file, constants.O_RDONLY | noFollow | (constants.O_NONBLOCK ?? 0));
    try {
      if (!sameFile(source.info, await opened.stat()) || await realpath(source.file) !== source.file || await realpath(dirname(file)) !== dirname(file)) {
        throw new WorktreeProtectionError("A mapped workspace file changed while opening");
      }
      signal?.throwIfAborted();
      const target = await open(file, "wx", 0o600);
      try {
        try {
          await copyFileContents(opened, target, signal);
          await target.chmod(0o400);
        } finally {
          await target.close();
        }
      } catch (error) {
        await rm(file, { force: true });
        throw error;
      }
    } finally {
      await opened.close();
    }
  }
}
