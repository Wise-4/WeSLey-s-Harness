import { lstat, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { HttpError } from "../runtime/inputs.js";

async function hasGitMarker(path: string): Promise<boolean> {
  try {
    const entry = await lstat(join(path, ".git"));
    return entry.isDirectory() || entry.isFile();
  } catch {
    return false;
  }
}

function directoryError(error: unknown): never {
  switch ((error as NodeJS.ErrnoException).code) {
    case "ENOENT":
      throw new HttpError(404, "Directory not found");
    case "EACCES":
    case "EPERM":
      throw new HttpError(403, "Directory access is denied");
    case "ENOTDIR":
      throw new HttpError(400, "Path is not a directory");
    case "EINVAL":
    case "ENAMETOOLONG":
    case "ELOOP":
      throw new HttpError(400, "Invalid directory path");
    default:
      throw error;
  }
}

export async function workspaceDirectories(input: string | null) {
  const requested = input ?? homedir();
  if (!isAbsolute(requested) || requested.includes("\0")) throw new HttpError(400, "Path must be absolute");

  const path = await realpath(requested).catch(directoryError);
  const childDirectories = (await readdir(path, { withFileTypes: true }).catch(directoryError))
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .sort((left, right) => left.name.localeCompare(right.name));

  const entries: Array<{ name: string; path: string; isRepository: boolean }> = [];
  for (let offset = 0; offset < childDirectories.length; offset += 32) {
    const batch = childDirectories.slice(offset, offset + 32);
    entries.push(...await Promise.all(batch.map(async ({ name }) => {
      const child = join(path, name);
      return { name, path: child, isRepository: await hasGitMarker(child) };
    })));
  }

  const parent = dirname(path);
  const shortcuts = await Promise.all([
    { label: "主目录", path: homedir() },
    { label: "当前项目", path: process.cwd() },
  ].map(async (shortcut) => ({ ...shortcut, path: await realpath(shortcut.path).catch(() => shortcut.path) })));
  return { path, name: basename(path) || path, parent: parent === path ? undefined : parent, isRepository: await hasGitMarker(path), entries, shortcuts };
}
