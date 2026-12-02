export interface PatchLine {
  text: string;
  kind: "metadata" | "hunk" | "context" | "add" | "remove";
  before?: number;
  after?: number;
}

export interface PatchFile {
  path: string;
  previousPath?: string;
  lines: PatchLine[];
  additions: number;
  deletions: number;
  binary: boolean;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const escapedBytes: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };

function gitPath(raw: string): string {
  const quoted = /^"((?:\\.|[^"\\])*)"/.exec(raw)?.[1];
  if (quoted === undefined) return raw.split("\t", 1)[0]!;
  const bytes: number[] = [];
  let cursor = 0;
  for (const match of quoted.matchAll(/\\([0-7]{1,3}|.)/g)) {
    bytes.push(...encoder.encode(quoted.slice(cursor, match.index)));
    const escape = match[1]!;
    bytes.push(/^[0-7]+$/.test(escape) ? parseInt(escape, 8) : escapedBytes[escape] ?? escape.charCodeAt(0));
    cursor = match.index + match[0].length;
  }
  bytes.push(...encoder.encode(quoted.slice(cursor)));
  return decoder.decode(Uint8Array.from(bytes));
}

function filePath(raw: string, prefix: string, files: ReadonlySet<string>): string | undefined {
  const path = gitPath(raw);
  if (path === "/dev/null") return;
  if (!path.startsWith(prefix)) return path;
  const stripped = path.slice(prefix.length);
  return files.has(path) && !files.has(stripped) ? path : stripped;
}

function parseFile(section: string, files: ReadonlySet<string>, fallback?: string): PatchFile | undefined {
  const rows = section.replace(/\n$/, "").split("\n");
  const lines: PatchLine[] = [];
  let beforePath: string | undefined;
  let afterPath: string | undefined;
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  let binary = false;
  let additions = 0;
  let deletions = 0;

  for (const raw of rows) {
    const text = raw.replace(/\r$/, "");
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      inHunk = true;
      lines.push({ text, kind: "hunk" });
    } else if (inHunk && text.startsWith("+")) {
      additions++;
      lines.push({ text, kind: "add", after: newLine++ });
    } else if (inHunk && text.startsWith("-")) {
      deletions++;
      lines.push({ text, kind: "remove", before: oldLine++ });
    } else if (inHunk && text.startsWith(" ")) {
      lines.push({ text, kind: "context", before: oldLine++, after: newLine++ });
    } else {
      if (!inHunk) {
        if (/^(?:rename|copy) from /.test(text)) beforePath = gitPath(text.slice(text.indexOf(" from ") + 6));
        else if (/^(?:rename|copy) to /.test(text)) afterPath = gitPath(text.slice(text.indexOf(" to ") + 4));
        else if (text.startsWith("--- ")) beforePath = filePath(text.slice(4), "a/", files);
        else if (text.startsWith("+++ ")) afterPath = filePath(text.slice(4), "b/", files);
        else if (text.startsWith("Binary files ") || text === "GIT binary patch") binary = true;
      }
      lines.push({ text, kind: "metadata" });
    }
  }

  const path = afterPath ?? beforePath ?? fallback;
  if (!path) return;
  return { path, previousPath: beforePath && beforePath !== path ? beforePath : undefined, lines, additions, deletions, binary };
}

export function parsePatch(patch: string, files: readonly string[]): PatchFile[] {
  const names = new Set(files);
  const byPath = new Map<string, PatchFile>();
  const sections = patch.split(/(?=^diff --git )/m).filter((section) => section.startsWith("diff --git "));
  sections.forEach((section, index) => {
    const file = parseFile(section, names, files[index]);
    if (file) byPath.set(file.path, file);
  });

  // Path headers are optional for binary and mode-only changes. Git's
  // NUL-delimited file list supplies their canonical names in patch order.
  return [...new Set([...files, ...byPath.keys()])].map((path) =>
    byPath.get(path) ?? { path, lines: [], additions: 0, deletions: 0, binary: false },
  );
}
