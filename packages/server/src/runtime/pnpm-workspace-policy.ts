import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { git } from "../git/git-guard.js";

type Manifest = Record<string, unknown>;
type Project = { directory: string; current: Manifest; trusted: Manifest };
type WorkspacePattern = { directory: string; children: boolean };

const packageName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u;
const dependencyFields = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const ignoredWorkspaceKeys = new Set(["allowBuilds", "onlyBuiltDependencies", "ignoredBuiltDependencies", "minimumReleaseAgeExclude"]);

export function exactPackageFilter(value: string): boolean {
  return packageName.test(value) && !value.includes("...");
}

function record(value: unknown): Manifest | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Manifest : undefined;
}

function workspacePatterns(text: string): WorkspacePattern[] | undefined {
  const patterns: WorkspacePattern[] = [];
  let packagesSeen = false;
  let inPackages = false;
  for (const line of text.split(/\r?\n/u)) {
    const value = line.trim();
    if (!value || value.startsWith("#")) continue;
    if (!/^\s/u.test(line)) {
      const key = /^([a-zA-Z][a-zA-Z0-9]*):(?:\s+.*)?$/u.exec(line)?.[1];
      if (!key) return;
      inPackages = key === "packages";
      if (!inPackages) {
        if (!ignoredWorkspaceKeys.has(key)) return;
        continue;
      }
      if (packagesSeen || !/^packages:[ ]*(?:#.*)?$/u.test(line)) return;
      packagesSeen = true;
      continue;
    }
    if (!inPackages) continue;
    const item = /^[ ]+-[ ]+(?:"([^"]+)"|'([^']+)'|([^\s#]+))(?:[ ]+#.*)?[ ]*$/u.exec(line);
    if (!item) return;
    const pattern = (item[1] ?? item[2] ?? item[3]!).replace(/^\.\//u, "");
    const children = pattern.endsWith("/*") || pattern === "*";
    const directory = pattern === "*" ? "" : children ? pattern.slice(0, -2) : pattern;
    if (directory && !directory.split("/").every((part) => /^[\p{L}\p{N}_-][\p{L}\p{N}_ .-]*$/u.test(part) &&
      !/[. ]$/u.test(part) && !["node_modules", "bower_components"].includes(part.toLowerCase()))) return;
    if (!directory && !children) return;
    patterns.push({ children, directory });
  }
  if (patterns.length) return patterns;
}

async function exists(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
}

async function workspaceEntry(root: string, path: string) {
  let target = root;
  let info = await lstat(root);
  const parts = path ? path.split("/") : [];
  for (let index = 0; index < parts.length; index++) {
    target = join(target, parts[index]!);
    const next = await exists(target);
    if (!next) return;
    if (next.isSymbolicLink() || index < parts.length - 1 && !next.isDirectory()) throw new Error("Linked workspace path");
    info = next;
  }
  return { target, info };
}

function matchedDirectory(directory: string, patterns: WorkspacePattern[]): boolean {
  if (!directory) return true;
  const slash = directory.lastIndexOf("/");
  const parent = slash === -1 ? "" : directory.slice(0, slash);
  const name = directory.slice(slash + 1);
  return patterns.some((pattern) => pattern.children
    ? pattern.directory === parent && !name.startsWith(".") && !["node_modules", "bower_components"].includes(name)
    : pattern.directory === directory);
}

async function liveProjectPaths(root: string, patterns: WorkspacePattern[]): Promise<string[]> {
  const candidates = new Set([""]);
  for (const { directory, children } of patterns) {
    const entry = await workspaceEntry(root, directory);
    if (!entry) continue;
    if (!entry.info.isDirectory()) throw new Error("Workspace pattern does not address a directory");
    if (!children) candidates.add(directory);
    else for (const child of await readdir(entry.target, { withFileTypes: true })) {
      const path = directory ? directory + "/" + child.name : child.name;
      if (matchedDirectory(path, patterns) && (child.isDirectory() || child.isSymbolicLink())) candidates.add(path);
    }
  }
  const manifests: string[] = [];
  for (const directory of candidates) {
    const path = directory ? directory + "/package.json" : "package.json";
    const entry = await workspaceEntry(root, path);
    if (!entry) continue;
    if (!entry.info.isFile()) throw new Error("Workspace manifest is not a file");
    manifests.push(path);
  }
  return manifests.sort();
}

function headProjectPaths(tree: string, patterns: WorkspacePattern[]): string[] {
  const manifests: string[] = [];
  for (const entry of tree.split("\0").filter(Boolean)) {
    const tab = entry.indexOf("\t");
    const path = entry.slice(tab + 1);
    const slash = path.lastIndexOf("/");
    const directory = slash === -1 ? "" : path.slice(0, slash);
    const mode = entry.slice(0, 6);
    if ((mode === "120000" || mode === "160000") &&
      (matchedDirectory(path, patterns) || patterns.some((pattern) => pattern.directory.startsWith(path + "/")))) {
      throw new Error("Linked workspace directory in HEAD");
    }
    if (path.slice(slash + 1) === "package.json" && matchedDirectory(directory, patterns)) {
      if (mode !== "100644" && mode !== "100755") throw new Error("Linked workspace manifest in HEAD");
      manifests.push(path);
    }
  }
  return manifests.sort();
}

function inRoot(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return !isAbsolute(suffix) && !suffix.split(sep).some((part) => part === ".." || part.toLowerCase() === ".git");
}

function dependencyTarget(spec: string, name: string, project: Project, root: string, byName: Map<string, Project>,
  byDirectory: Map<string, Project>): boolean | string {
  if (!spec || spec !== spec.trim()) return false;
  const local = /^(file|link|workspace):(.*)$/u.exec(spec);
  if (!local) {
    const alias = /^npm:(.+)@([^@]+)$/u.exec(spec);
    return !!alias && exactPackageFilter(alias[1]!) && /^[a-z0-9*^~<>=][a-z0-9*^~<>= |.+-]*$/iu.test(alias[2]!) ||
      /^[a-z0-9*^~<>=][a-z0-9*^~<>= |.+-]*$/iu.test(spec);
  }
  const [, protocol, path] = local;
  if (!path) return false;
  if (protocol === "workspace" && !path.startsWith(".")) {
    const separator = path.lastIndexOf("@");
    const target = separator > 0 ? path.slice(0, separator) : name;
    const range = separator > 0 ? path.slice(separator + 1) : path;
    const dependency = byName.get(target);
    if (!/^[~^*0-9][0-9a-z.+ *^~<>|=-]*$/iu.test(range) || !dependency) return false;
    return resolve(root, dependency.directory);
  }
  if (/[\\:%\p{Cc}]/u.test(path) || isAbsolute(path) || path.startsWith("~")) return false;
  const target = resolve(root, project.directory, path);
  return inRoot(root, target) && byDirectory.has(target) && target;
}

async function installedPathsInRoot(root: string, directories: string[], name?: string, expected?: string): Promise<boolean> {
  for (const directory of directories) {
    const modules = join(root, directory, "node_modules");
    const modulePath = name ? join(modules, name) : modules;
    const info = await exists(modulePath);
    if (!info) continue;
    const actual = await realpath(modulePath);
    if (!inRoot(root, actual) || expected && actual !== expected) return false;
  }
  return true;
}

async function safeDependencies(root: string, projects: Project[], byName: Map<string, Project>): Promise<boolean> {
  const byDirectory = new Map(projects.map((project) => [resolve(root, project.directory), project]));
  for (const project of projects) {
    const directories = project.directory ? [project.directory, ""] : [""];
    if (!await installedPathsInRoot(root, directories)) return false;
    for (const key of dependencyFields) {
      const present = record(project.current[key]);
      const expected = record(project.trusted[key]);
      if (project.current[key] !== undefined && !present || project.trusted[key] !== undefined && !expected) return false;
      const dependencies = Object.entries(present ?? {});
      if (dependencies.length !== Object.keys(expected ?? {}).length) return false;
      for (const [name, spec] of dependencies) {
        if (!exactPackageFilter(name) || typeof spec !== "string" || spec !== expected?.[name]) return false;
        const target = dependencyTarget(spec, name, project, root, byName, byDirectory);
        if (!target || !await installedPathsInRoot(root, directories, name, typeof target === "string" ? target : undefined)) return false;
      }
    }
  }
  return true;
}

export async function filteredWorkspaceManifest(cwd: string, base: string, filter: string): Promise<Project | undefined> {
  const root = await realpath(cwd);
  if (resolve(base) !== root && resolve(base) !== resolve(cwd)) return;
  if (await realpath((await git(root, ["rev-parse", "--show-toplevel"], { isolated: true })).trimEnd()) !== root) return;
  const map = await workspaceEntry(root, "pnpm-workspace.yaml");
  if (!map?.info.isFile()) return;
  const readHead = (path: string) => git(root, ["--no-pager", "show", "HEAD:" + path], { isolated: true });
  const [working, trusted] = await Promise.all([readFile(map.target, "utf8"), readHead("pnpm-workspace.yaml")]);
  if (working !== trusted) return;
  const patterns = workspacePatterns(working);
  if (!patterns) return;
  const [live, tree] = await Promise.all([liveProjectPaths(root, patterns), git(root, ["ls-tree", "-r", "-z", "HEAD"], { isolated: true })]);
  const head = headProjectPaths(tree, patterns);
  if (live.length !== head.length || live.some((path, index) => path !== head[index])) return;
  const projects: Project[] = [];
  const byName = new Map<string, Project>();
  for (const path of live) {
    const [currentText, trustedText] = await Promise.all([readFile(join(root, path), "utf8"), readHead(path)]);
    const current = record(JSON.parse(currentText));
    const trusted = record(JSON.parse(trustedText));
    if (!current || !trusted || current.name !== trusted.name) return;
    const slash = path.lastIndexOf("/");
    const project = { directory: slash === -1 ? "" : path.slice(0, slash), current, trusted };
    const name = current.name;
    if (name !== undefined) {
      if (typeof name !== "string" || !exactPackageFilter(name) || byName.has(name)) return;
      byName.set(name, project);
    }
    projects.push(project);
  }
  const selected = byName.get(filter);
  if (!selected || !filter.startsWith("@") && [...byName.keys()].some((name) => name.endsWith("/" + filter)) ||
    !await safeDependencies(root, projects, byName)) return;
  return selected;
}
