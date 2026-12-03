import type { PatchFile, PatchLine } from "./patch.js";

export interface DiffAnchor {
  path: string;
  side: "before" | "after";
  line: number;
  code: string;
}

export interface DiffComment {
  anchor: DiffAnchor;
  body: string;
}

export const diffSideLabel = (side: DiffAnchor["side"]) => side === "before" ? "变更前" : "变更后";

export function diffAnchor(file: PatchFile, row: PatchLine, side: DiffAnchor["side"]): DiffAnchor | undefined {
  const line = row[side];
  if (line === undefined) return;
  return { path: side === "before" ? file.previousPath ?? file.path : file.path, side, line, code: row.text.slice(1) };
}

export function diffAnchorKey({ path, side, line, code }: DiffAnchor): string {
  return JSON.stringify([path, side, line, code]);
}

export function formatDiffReview(handle: string, comments: readonly DiffComment[]): string {
  const notes = comments.map(({ anchor, body }, index) => {
    const details = `文件 ${JSON.stringify(anchor.path)}\n代码\n${anchor.code}\n批注\n${body.trim()}`;
    let width = 3;
    for (const [run] of details.matchAll(/~+/g)) width = Math.max(width, run.length + 1);
    const fence = "~".repeat(width);
    return `${index + 1}. ${diffSideLabel(anchor.side)}第 ${anchor.line} 行\n${fence}text\n${details}\n${fence}`;
  });
  return `@${handle} 修复以下 Diff 批注指出的问题。\n\n${notes.join("\n\n")}`;
}
