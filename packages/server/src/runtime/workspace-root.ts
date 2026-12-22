import { lstat, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, sep } from "node:path";
import { HttpError } from "../errors.js";
import { inspectRepository } from "../git/git-guard.js";
import { errorMessage } from "./room-state.js";

export async function hasGitMarker(root: string): Promise<boolean> {
  try {
    const marker = await lstat(join(root, ".git"));
    if (!marker.isDirectory() && !marker.isFile()) throw new HttpError(403, "Invalid .git marker");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

// 只使用用户选中的目录。选择仓库内的子目录时，不能把工作区扩大到其父仓库。
export async function inspectWorkspaceRoot(input: string) {
  if (!isAbsolute(input)) throw new HttpError(400, "请选择文件夹的绝对路径");
  try {
    const repoRoot = await realpath(input);
    if (repoRoot.split(sep).some(part => part.toLowerCase() === ".git") || !(await stat(repoRoot)).isDirectory()) {
      throw new Error("请选择有效的工作目录");
    }
    if (!await hasGitMarker(repoRoot)) return { repoRoot, defaultBranch: "" };
    const project = await inspectRepository(repoRoot);
    if (project.repoRoot !== repoRoot) throw new Error("Git 项目根目录与选择不一致");
    return project;
  } catch (error) {
    throw new HttpError(400, input + " · " + errorMessage(error));
  }
}

export async function checkFolderRoot(root: string): Promise<void> {
  if (await realpath(root).catch(() => undefined) !== root || !(await stat(root)).isDirectory()) {
    throw new HttpError(409, "工作目录已移动或发生变化，请重新选择文件夹");
  }
}
