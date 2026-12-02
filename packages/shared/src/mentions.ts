export const roleHandlePattern = String.raw`[\p{Script=Han}A-Za-z0-9][\p{Script=Han}A-Za-z0-9_-]*`;
const handlePattern = new RegExp("^(?:" + roleHandlePattern + ")$", "u");
const mentionsPattern = new RegExp(String.raw`(?<![A-Za-z0-9._%+@-])@(` + roleHandlePattern + String.raw`)(?![\p{L}\p{N}_-]|\.[\p{L}\p{N}])`, "gu");

export interface RoleMention {
  handle: string;
  start: number;
  end: number;
}

export function normalizeRoleHandle(handle: string): string {
  return handle.normalize("NFC").toLowerCase();
}

export function isRoleHandle(handle: string): boolean {
  return handlePattern.test(handle);
}

export function maskRoleMentionCode(text: string): string {
  let fence: string | undefined;
  const withoutFences = text.replace(/^.*$/gm, (line) => {
    const marker = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && !marker[2]?.trim()) fence = undefined;
      return " ".repeat(line.length);
    }
    if (!marker) return line;
    fence = marker[1]!;
    return " ".repeat(line.length);
  });

  const runs = [...withoutFences.matchAll(/\x60+/g)];
  const closing = new Map<number, number>();
  const nextByLength = new Map<number, number>();
  for (let i = runs.length - 1; i >= 0; i--) {
    const length = runs[i]![0].length;
    const next = nextByLength.get(length);
    if (next !== undefined) closing.set(i, next);
    nextByLength.set(length, i);
  }
  const parts: string[] = [];
  let offset = 0;
  for (let i = 0; i < runs.length; i++) {
    const next = closing.get(i);
    if (next === undefined) continue;
    const start = runs[i]!.index;
    const end = runs[next]!.index + runs[next]![0].length;
    parts.push(withoutFences.slice(offset, start), " ".repeat(end - start));
    offset = end;
    i = next;
  }
  return parts.join("") + withoutFences.slice(offset);
}

export function findRoleMentions(text: string): RoleMention[] {
  return [...maskRoleMentionCode(text).matchAll(mentionsPattern)].map((match) => ({
    handle: normalizeRoleHandle(match[1]!),
    start: match.index,
    end: match.index + match[0].length,
  }));
}
