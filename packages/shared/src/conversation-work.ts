import { normalizeRoleHandle, roleHandlePattern } from "./mentions.js";

const address = new RegExp(`^@(${roleHandlePattern})(?:[\\s,，:：]+|$)`, "u");

export function dialogueText(text: string, handle: string): string {
  const trimmed = text.trim();
  const prefix = address.exec(trimmed);
  return prefix && normalizeRoleHandle(prefix[1]!) === normalizeRoleHandle(handle) ? trimmed.slice(prefix[0].length) : trimmed;
}

// 限定在指令开头，避免把“给只读用户加权限”等开发请求识别成只读。
const readOnlyRequest = new RegExp(
  String.raw`(?:^|[\s，,。；;：:！!?？])(?:本次|本轮|这次)?(?:请你?)?(?:帮我)?(?:务必)?先?(?:暂时?)?` +
  String.raw`(?:(?:仅做?)?只读|(?:别|不要|不许|不)(?:做|进行)?(?:任何)?(?:改动?|改写|修改|编辑|写入)` +
  String.raw`(?:[\s，,。；;：:！!?？]|(?:任何)?(?:代码|文件|项目|仓库)|$))`, "u");

export function requestsReadOnly(text: string): boolean {
  return readOnlyRequest.test(text) ||
    /(?:^|[.;，,。；:：!！?？\n])\s*(?:please\s+)?(?:read[ -]only(?:\s+(?:review|analysis|audit|check|investigation)\b|[,:.!]|$)|(?:do not|don't|never)\s+(?:modify|edit|write|change)\b)/iu
      .test(text.trimStart().replace(address,""));
}

// Only a complete instruction can authorize work. A malformed target stays part of the sentence.
function approval(text: string) {
  const line = text.trim();
  if (/[\r\n\u2028\u2029]/u.test(line) || requestsReadOnly(line)) return;
  const target = /[，,；;]\s*(?:目标(?:工作树|分支)(?:\s*[:：])?\s*|在工作树\s+)(?:`([^`]+)`|((?![:：])[^\s`，,；;。!！?？]+))$/u.exec(line);
  const worktree = (target?.[1] ?? target?.[2])?.trim();
  if (target && !worktree) return;
  const command = line.slice(0, target?.index).trim().replace(/^(?:(?:ok|好(?:的)?|行|没问题)[，,\s]+)?(?:请\s*)?(?:就|直接|现在)?\s*/iu, "")
    .replace(/吧?[。.!！]?$/u, "");
  if (/^(?:go|去改|动手|开始实施|开工|开始执行|继续执行|继续实施|执行)$/iu.test(command)) return { worktree };
  const plan = /^按(?:照)?(?:这(?:个|份)|该|刚才(?:的)?|上面(?:的)?|前面(?:的)?|上一轮(?:的)?|上轮(?:的)?)?(?:思路|方案|计划|路线图?)[，,\s]*/u.exec(command);
  if (plan && /^(?:(?:选(?:择)?|派)(?:个|合适的)?\s*(?:subagents?|子代理|子任务|人)(?:\s*去)?(?:完成)?\s*)?(?:(?:继续|持续|开始)?(?:推进|执行|实施)|继续|开工)$/iu
    .test(command.slice(plan[0].length))) return { worktree };
}

export function conversationApproval(text: string): boolean {
  return !!approval(text);
}

export function explicitWorktree(text: string): string | undefined {
  return approval(text.trim().replace(address, ""))?.worktree;
}
