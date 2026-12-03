import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { git } from "../git/git-guard.js";

type Manifest = Record<string, unknown>;
type Project = { directory: string; manifest: Manifest };

const packageName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u;
const dependencyFields = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];

export function exactPackageFilter(value: string): boolean {
  return packageName.test(value) && !value.includes("...");
}

function record(value: unknown): Manifest | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Manifest : undefined;
}

function inside(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return !isAbsolute(suffix) && !suffix.split(sep).some((part) => part === ".." || part.toLowerCase() === ".git");
}

async function scopedPath(root: string, path: string): Promise<string | undefined> {
  if (!inside(root, path)) throw new Error("Path outside pnpm workspace");
  const actual = await realpath(path).catch(async (error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    const entry = await lstat(path).catch((failure: NodeJS.ErrnoException) => {
      if (failure.code !== "ENOENT") throw failure;
    });
    if (entry) throw error;
    return undefined;
  });
  if (actual && !inside(root, actual)) throw new Error("Path outside pnpm workspace");
  return actual;
}

function workspacePatterns(yaml: string): string[] {
  const lines = yaml.split(/\r?\n/u);
  const packages = lines.findIndex((line) => /^packages:[ \t]*(?:#.*)?$/u.test(line));
  if (packages === -1) throw new Error("Expected a pnpm packages list");
  const patterns: string[] = [];
  for (const line of lines.slice(packages + 1)) {
    const value = line.trim();
    if (!value || value.startsWith("#")) continue;
    if (!/^\s/u.test(line)) break;
    const item = /^-\s+(?:"([^"]+)"|'([^']+)'|([^\s#]+))(?:\s+#.*)?$/u.exec(value);
    const pattern = item?.slice(1).find(Boolean)?.replace(/^\.\//u, "");
    if (!pattern || !/^(?:[\p{L}\p{N}_-][\p{L}\p{N}_. -]*\/)*(?:[\p{L}\p{N}_-][\p{L}\p{N}_. -]*|\*)$/u.test(pattern)) {
      throw new Error("Use workspace directories or a directory followed by /*");
    }
    patterns.push(pattern);
  }
  return patterns;
}

async function workspaceProjects(root: string, patterns: string[]): Promise<Project[]> {
  const directories = new Set([root]);
  for (const pattern of patterns) {
    if (!pattern.endsWith("*")) {
      directories.add(join(root, pattern));
      continue;
    }
    const directory = join(root, pattern.slice(0, -1));
    const path = await scopedPath(root, directory);
    if (!path) continue;
    for (const child of await readdir(path, { withFileTypes: true })) {
      if (!child.name.startsWith(".") && !["node_modules", "bower_components"].includes(child.name) &&
        (child.isDirectory() || child.isSymbolicLink())) directories.add(join(directory, child.name));
    }
  }
  const projects = await Promise.all([...directories].map(async (directory) => {
    if (!await scopedPath(root, directory)) return;
    const path = await scopedPath(root, join(directory, "package.json"));
    if (!path) return;
    const manifest = record(JSON.parse(await readFile(path, "utf8")));
    if (manifest) return { directory, manifest };
  }));
  return projects.filter((project) => project !== undefined);
}

async function scopedDependencies(root: string, project: Project, projects: Project[]): Promise<void> {
  const modules = [...new Set([join(root, "node_modules"), join(project.directory, "node_modules")])];
  const moduleRoots = (await Promise.all(modules.map((path) => scopedPath(root, path)))).filter((path) => path !== undefined);
  for (const field of dependencyFields) {
    for (const [name, spec] of Object.entries(record(project.manifest[field]) ?? {})) {
      if (!exactPackageFilter(name) || typeof spec !== "string") throw new Error("Invalid dependency declaration");
      const [local, protocol, target] = /^(file|link|workspace):(.*)$/u.exec(spec) ?? [];
      let expected: string | undefined;
      if (local && (protocol !== "workspace" || target!.startsWith("."))) {
        const path = target!;
        if (isAbsolute(path) || /[\\:\p{Cc}]/u.test(path)) throw new Error("Invalid local dependency path");
        expected = await scopedPath(root, resolve(project.directory, path));
        if (!expected) throw new Error("Local dependency not found");
      } else if (protocol === "workspace") {
        const alias = target!.lastIndexOf("@");
        const dependency = projects.find(({ manifest }) => manifest.name === (alias > 0 ? target!.slice(0, alias) : name));
        if (dependency) expected = await scopedPath(root, dependency.directory);
        if (!expected) throw new Error("Workspace dependency not found");
      }
      for (const modules of moduleRoots) {
        const installed = await scopedPath(root, join(modules, name));
        if (installed && protocol === "workspace" && expected && installed !== expected) throw new Error("Wrong workspace dependency link");
      }
    }
  }
}

export async function filteredWorkspaceManifest(root: string, base: string, filter: string) {
  if (resolve(base) !== root && await realpath(base) !== root) return;
  const map = await scopedPath(root, join(root, "pnpm-workspace.yaml"));
  if (!map) return;
  const projects = await workspaceProjects(root, workspacePatterns(await readFile(map, "utf8")));
  const matching = projects.filter(({ manifest: { name } }) => name === filter ||
    !filter.startsWith("@") && typeof name === "string" && name.endsWith("/" + filter));
  const selected = matching[0];
  if (matching.length !== 1 || selected?.manifest.name !== filter) return;
  await scopedDependencies(root, selected, projects);
  const path = relative(root, join(selected.directory, "package.json")).split(sep).join("/");
  const trusted = record(JSON.parse(await git(root, ["show", "HEAD:" + path], { isolated: true })));
  if (trusted?.name === filter) return { current: selected.manifest, trusted };
}
