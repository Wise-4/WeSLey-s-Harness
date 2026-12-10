import { createHash } from "node:crypto";
import { constants, type BigIntStats, type Stats } from "node:fs";
import { lstat, mkdir, open, realpath, rm, rmdir, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";

const manifest = "myharness-local-files.json";
const copyManifest = "myharness-local-copies.jsonl";
const noFollow = constants.O_NOFOLLOW ?? 0;
const readFlags = constants.O_RDONLY | noFollow | (constants.O_NONBLOCK ?? 0);

interface WorkspaceCopy {
  path: string;
  dev: string;
  ino: string;
  birthtime: string;
  mode: string;
  sha256: string;
}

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

async function readManifest(directory: string, name: string): Promise<string | undefined> {
  const file = join(directory, name);
  const info = await lstat(file).catch(missing);
  if (!info) return;
  if (!info.isFile() || info.nlink !== 1) throw new WorktreeProtectionError("Cannot verify protected workspace files");
  const input = await open(file, readFlags);
  try {
    if (!sameFile(info, await input.stat())) throw new WorktreeProtectionError("Cannot verify protected workspace files");
    return await input.readFile("utf8");
  } finally {
    await input.close();
  }
}

export async function readProtectedManifest(directory: string): Promise<string[]> {
  const text = await readManifest(directory, manifest);
  if (text === undefined) return [];
  let paths: unknown;
  try { paths = JSON.parse(text); } catch { throw new WorktreeProtectionError("Cannot verify protected workspace files"); }
  if (!Array.isArray(paths) || paths.some((path: unknown) => typeof path !== "string" || !validMappedPath(path))) {
    throw new WorktreeProtectionError("Cannot verify protected workspace files");
  }
  return paths as string[];
}

async function recordedCopies(directory: string, paths: readonly string[]): Promise<WorkspaceCopy[]> {
  const text = await readManifest(directory, copyManifest);
  if (!text) return [];
  const copies: WorkspaceCopy[] = [];
  const names = new Set(paths);
  try {
    for (const line of text.trimEnd().split("\n")) {
      const copy = JSON.parse(line) as Partial<WorkspaceCopy>;
      if (typeof copy?.path !== "string" || !names.delete(copy.path) ||
          ![copy.dev, copy.ino, copy.birthtime, copy.mode].every((number) => typeof number === "string" && /^\d+$/u.test(number)) ||
          typeof copy.sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(copy.sha256)) throw new Error();
      copies.push(copy as WorkspaceCopy);
    }
  } catch {
    throw new WorktreeProtectionError("Cannot verify workspace copy identities");
  }
  return copies;
}

export async function writeProtectedManifest(directory: string, paths: string[]): Promise<void> {
  if (!paths.length) return;
  const output = await open(join(directory, manifest), "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  if (!output) {
    const previous = new Set(await readProtectedManifest(directory));
    if (previous.size !== paths.length || paths.some((path) => !previous.has(path))) {
      throw new WorktreeProtectionError("Protected workspace file mappings changed since checkout");
    }
    return;
  }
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

async function fileDigest(source: FileHandle, target?: FileHandle, signal?: AbortSignal): Promise<string> {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const digest = createHash("sha256");
  for (;;) {
    signal?.throwIfAborted();
    const { bytesRead } = await source.read(buffer);
    if (!bytesRead) return digest.digest("hex");
    digest.update(buffer.subarray(0, bytesRead));
    if (!target) continue;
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

function matchesCopy(info: BigIntStats, copy: WorkspaceCopy): boolean {
  return info.isFile() && info.nlink === 1n && String(info.dev) === copy.dev && String(info.ino) === copy.ino &&
    String(info.birthtimeNs) === copy.birthtime;
}

function hasCopyMode(info: BigIntStats, copy: WorkspaceCopy): boolean {
  return (info.mode & 0o222n) === 0n && String(info.mode & 0o777n) === copy.mode;
}

export async function verifyWorkspaceCopies(cwd: string, directory: string, paths: readonly string[], remove = false): Promise<Set<string>> {
  if (!paths.length) return new Set();
  return verifyCopies(cwd, await recordedCopies(directory, paths), remove);
}

async function verifyCopies(cwd: string, copies: WorkspaceCopy[], remove: boolean, signal?: AbortSignal): Promise<Set<string>> {
  if (await realpath(cwd) !== cwd) throw new WorktreeProtectionError("Cannot verify workspace file roots");
  const verified = new Set<string>();
  for (const copy of copies) {
    signal?.throwIfAborted();
    const target = await mappedFile(cwd, copy.path, false).catch((error: unknown) => {
      if (!(error instanceof WorktreeProtectionError)) throw error;
    });
    if (!target?.info) continue;
    const current = await lstat(target.file, { bigint: true }).catch(missing);
    if (!current || !matchesCopy(current, copy) || !hasCopyMode(current, copy)) continue;
    const file = await open(target.file, readFlags).catch((error: NodeJS.ErrnoException) => {
      if (!["ENOENT", "EACCES", "EPERM", "ELOOP"].includes(error.code ?? "")) throw error;
    });
    if (!file) continue;
    try {
      const before = await file.stat({ bigint: true });
      if (!matchesCopy(before, copy) || !hasCopyMode(before, copy) || await fileDigest(file, undefined, signal) !== copy.sha256) continue;
      const after = await lstat(target.file, { bigint: true }).catch(missing);
      if (!after || !matchesCopy(after, copy) || before.ctimeNs !== after.ctimeNs || await realpath(target.file) !== target.file) continue;
      if (remove) await file.chmod(0o600);
    } finally {
      await file.close();
    }
    verified.add(copy.path);
    if (!remove) continue;
    const ready = await lstat(target.file, { bigint: true }).catch(missing);
    if (!ready || !matchesCopy(ready, copy) || ready.mtimeNs !== current.mtimeNs) {
      throw new WorktreeProtectionError("A protected copy changed during cleanup");
    }
    await rm(target.file);
    for (let dir = dirname(target.file); dir !== cwd; dir = dirname(dir)) {
      const removed = await rmdir(dir).then(() => true, (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ENOTEMPTY" || error.code === "EEXIST") return false;
        throw error;
      });
      if (!removed) break;
    }
  }
  return verified;
}

export async function copyLocalWorkspaceFiles(sourceRoot: string, cwd: string, directory: string, paths: readonly string[], signal?: AbortSignal, refresh = false): Promise<void> {
  if (!paths.length) return;
  if (await realpath(sourceRoot) !== sourceRoot || await realpath(cwd) !== cwd) {
    throw new WorktreeProtectionError("Cannot verify workspace file roots");
  }
  const copies = await recordedCopies(directory, paths);
  const verified = copies.length ? await verifyCopies(cwd, copies, refresh, signal) : new Set<string>();
  if (verified.size !== copies.length) {
    for (const copy of copies) {
      if (!verified.has(copy.path) && (!refresh || (await mappedFile(cwd, copy.path, false))?.info)) {
        throw new WorktreeProtectionError("A previously copied workspace file changed or disappeared");
      }
    }
  }
  signal?.throwIfAborted();
  const ledger = join(directory, copyManifest);
  const previous = await lstat(ledger).catch(missing);
  if (previous && (!previous.isFile() || previous.nlink !== 1)) throw new WorktreeProtectionError("Cannot verify workspace copy identities");
  const identities = previous
    ? await open(ledger, constants.O_WRONLY | constants.O_APPEND | noFollow)
    : await open(ledger, "wx", 0o600);
  try {
    if (previous && !sameFile(previous, await identities.stat())) throw new WorktreeProtectionError("Cannot verify workspace copy identities");
    // A new wave renews daemon-owned copies. An interrupted wave may already have removed some of them.
    if (refresh) await identities.truncate(0);
    for (const path of paths) {
      if (refresh || !verified.has(path)) await copyOneWorkspaceFile(sourceRoot, cwd, path, identities, signal);
    }
  } finally {
    await identities.close();
  }
}

async function copyOneWorkspaceFile(repoRoot: string, cwd: string, path: string, identities: FileHandle, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const source = await mappedFile(repoRoot, path, false);
  if (!source?.info) {
    if ((await mappedFile(cwd, path, false))?.info) throw new WorktreeProtectionError("An unverified protected workspace file already exists");
    return;
  }
  const { file } = (await mappedFile(cwd, path, true))!;
  const opened = await open(source.file, readFlags);
  try {
    if (!sameFile(source.info, await opened.stat()) || await realpath(source.file) !== source.file || await realpath(dirname(file)) !== dirname(file)) {
      throw new WorktreeProtectionError("A mapped workspace file changed while opening");
    }
    signal?.throwIfAborted();
    const target = await open(file, "wx", 0o600);
    try {
      try {
        const sha256 = await fileDigest(opened, target, signal);
        await target.chmod(0o400);
        const { dev, ino, birthtimeNs, mode } = await target.stat({ bigint: true });
        const record = { path, dev: String(dev), ino: String(ino), birthtime: String(birthtimeNs), mode: String(mode & 0o777n), sha256 } satisfies WorkspaceCopy;
        await identities.writeFile(JSON.stringify(record) + "\n");
        await identities.sync();
      } catch (error) {
        await target.chmod(0o600);
        throw error;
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
