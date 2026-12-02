import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { devNull } from "node:os";
import { delimiter, isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import type { CommandSpec } from "@myharness/shared";

const exec = promisify(execFile);
const gitFlags = ["--no-pager", "-c", "core.fsmonitor=false"];
const diffFlags = ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-color", "--ignore-submodules=all"];

function restrictedEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "SystemRoot", "WINDIR", "TMP", "TEMP", "TMPDIR"]) env[key] = process.env[key];
  return {
    ...env,
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "",
    GIT_NO_LAZY_FETCH: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_LITERAL_PATHSPECS: "1",
  };
}

async function gitExecutable(cwd: string): Promise<string> {
  const root = await realpath(cwd);
  const file = process.platform === "win32" ? "git.exe" : "git";
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(directory)) continue;
    try {
      const executable = await realpath(join(directory, file));
      const fromWorktree = relative(root, executable);
      if (fromWorktree !== ".." && !fromWorktree.startsWith(`..${sep}`) && !isAbsolute(fromWorktree)) continue;
      if (!(await stat(executable)).isFile()) continue;
      await access(executable, constants.X_OK);
      return executable;
    } catch {
      // Try the next absolute host PATH entry.
    }
  }
  throw new Error("Git is unavailable for autonomous experiments");
}

export async function prepareAutonomousExperiment(cwd: string, command: CommandSpec): Promise<CommandSpec & { env: NodeJS.ProcessEnv }> {
  const [operation, operand] = command.args;
  let args: string[];
  let blobPath: string | undefined;
  if (command.command === "git" && operation === "ls-files" && command.args.length === 1) {
    args = ["ls-files", "--cached", "--"];
  } else if (command.command === "git" && operation === "diff" && operand === "--stat" && command.args.length === 2) {
    // The experiment's index represents the room snapshot and requires no working-tree filters.
    args = [...diffFlags, "--stat", "HEAD", "--"];
  } else if (command.command === "git" && operation === "show" && operand?.startsWith("HEAD:") && command.args.length === 2) {
    blobPath = operand.slice(5);
    if (blobPath.split("/").some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git" || /[\\:\x00-\x1f\x7f]/.test(part))) {
      throw new Error("Autonomous Git show requires a repository-relative regular file path");
    }
    args = ["cat-file", "blob", operand];
  } else {
    throw new Error("Autonomous experiments allow only git ls-files, git diff --stat, or git show HEAD:<relative-file>");
  }

  const executable = await gitExecutable(cwd);
  const env = restrictedEnvironment();
  if (blobPath !== undefined) {
    const { stdout } = await exec(executable, [...gitFlags, "ls-tree", "-z", "--full-tree", "HEAD", "--", blobPath], {
      cwd, env, windowsHide: true, timeout: 5_000, maxBuffer: 16 * 1024,
    });
    if (!/^100(?:644|755) blob [a-f0-9]+\t[^\0]+\0$/.test(stdout)) {
      throw new Error("Autonomous Git show requires a regular file committed at HEAD");
    }
  }

  return { command: executable, args: [...gitFlags, ...args], env, timeoutMs: 10_000 };
}
