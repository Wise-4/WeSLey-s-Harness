export interface KnowledgeSectionDraft {
  title: string;
  sectionPath: string;
  text: string;
  summary: string;
}

const sectionBytes = 6 * 1024;
const sectionChars = 4000;
const summaryLength = 240;
const bodyHeading = "正文";
const atxHeading = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|[ \t]*)$/u;
const setextHeading = /^ {0,3}(=+|-+)[ \t]*$/u;
const fenceMarker = /^ {0,3}(`{3,}|~{3,})(.*)$/u;

export function knowledgeSummary(text: string, markdown = true): string {
  let body = text;
  if (markdown) {
    const prose: string[] = [];
    let inside: string | undefined;
    const lines = text.split(/\r?\n/u);
    for (const [index, line] of lines.entries()) {
      const marker = fenceMarker.exec(line);
      if (inside !== undefined) {
        if (marker && marker[1]!.startsWith(inside) && !marker[2]!.trim()) inside = undefined;
        continue;
      }
      if (marker) { inside = marker[1]!; continue; }
      if (atxHeading.test(line) || setextHeading.test(line) || setextHeading.test(lines[index + 1] ?? "") || /^(?: {4}|\t)/u.test(line)) continue;
      prose.push(line.replace(/^ {0,3}(?:[>+*\-]|\d+[.)])[ \t]+/u, ""));
    }
    body = prose.join(" ").trim() || text.replace(/^ {0,3}#{1,6}[ \t]+/gmu, "");
  }
  const clean = body.replace(/\s+/gu, " ").trim();
  let count = 0;
  for (const punctuation of clean.matchAll(/[。！？]+|[.!?]+(?=\s|$)/gu)) {
    if (++count === 2) return clip(clean.slice(0, punctuation.index + punctuation[0].length), summaryLength);
  }
  return clip(clean, summaryLength);
}

function clip(text: string, limit: number): string {
  let result = "";
  for (const char of text) {
    if (limit-- === 0) return result + "…";
    result += char;
  }
  return result;
}

function splitSection(text: string): string[] {
  const chunks: string[] = [];
  for (let start = 0; start < text.length;) {
    let end = start;
    let size = 0;
    let line = start;
    let paragraph = start;
    while (end < text.length) {
      const point = text.codePointAt(end)!;
      const units = point > 0xffff ? 2 : 1;
      const bytes = point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
      if (size + bytes > sectionBytes || end - start + units > sectionChars) break;
      size += bytes;
      if (text[end++] === "\n") {
        if (text[end - 2] === "\n") paragraph = end;
        line = end;
      } else if (units === 2) end++;
    }
    if (end < text.length) {
      const midpoint = start + (end - start) / 2;
      end = paragraph >= midpoint ? paragraph : line >= midpoint ? line : end;
    }
    const chunk = text.slice(start, end).replace(/^\n+|\n+$/gu, "");
    if (chunk.trim()) chunks.push(chunk);
    start = end;
  }
  return chunks;
}

export function chunkKnowledge(text: string, markdown: boolean): { firstHeading?: string; sections: KnowledgeSectionDraft[] } {
  const sections: KnowledgeSectionDraft[] = [];
  const headings: Array<{ depth: number; title: string }> = [];
  let firstHeading: string | undefined;
  let current: string[] = [];
  let fence: { char: string; length: number } | undefined;
  let previousText = false;
  function flush() {
    const title = headings.at(-1)?.title ?? bodyHeading;
    const sectionPath = headings.map((heading) => heading.title).join(" > ") || bodyHeading;
    for (const chunk of splitSection(current.join("\n"))) {
      sections.push({ title, sectionPath, text: chunk, summary: knowledgeSummary(chunk, markdown) });
    }
    current = [];
  }
  function heading(depth: number, title: string, lines: string[]) {
    flush();
    while (headings.length && headings.at(-1)!.depth >= depth) headings.pop();
    const label = clip(title, 120);
    headings.push({ depth, title: label });
    firstHeading ??= label;
    current.push(...lines);
  }

  const normalized = text.replace(/\r\n?/gu, "\n");
  if (!markdown) current = [normalized];
  for (const line of markdown ? normalized.split("\n") : []) {
    const marker = fenceMarker.exec(line);
    if (fence) {
      current.push(line);
      if (marker && marker[1]![0] === fence.char && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = undefined;
      previousText = false;
      continue;
    }
    if (marker && (marker[1]![0] === "~" || !marker[2]!.includes("`"))) {
      fence = { char: marker[1]![0]!, length: marker[1]!.length };
      current.push(line);
      previousText = false;
      continue;
    }
    const atx = atxHeading.exec(line);
    const title = atx?.[2]?.replace(/[ \t]+#+[ \t]*$/u, "").trim();
    const setext = setextHeading.exec(line);
    if (atx && title) {
      heading(atx[1]!.length, title, [line]);
      previousText = false;
    } else if (setext && previousText) {
      const previous = current.pop()!;
      heading(setext[1]![0] === "=" ? 1 : 2, previous.trim(), [previous, line]);
      previousText = false;
    } else {
      current.push(line);
      previousText = /^ {0,3}[^ \t#>+*`~\-]/u.test(line);
    }
  }
  flush();
  return { firstHeading, sections };
}
