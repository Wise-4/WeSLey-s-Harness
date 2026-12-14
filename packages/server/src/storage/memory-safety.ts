import { createHash } from "node:crypto";
import { requestsReadOnly } from "@myharness/shared";

// 明确的凭据和私钥不进入长期档案或跨项目检索。历史原件仍只在其来源中保存。
export const privateMaterial = /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----|\b(?:Bearer\s+\S+|sk-[\w-]{12,}|gh[pousr]_[\w-]{12,})|(?:password|api[ _-]?key|secret|(?:access[ _-]?)?token|密码|口令|密钥|令牌)["']?\s*(?:is\b|是|为|[:=：])\s*\S/iu;
export const sensitive = (text: string) => privateMaterial.test(text);
export const temporaryInstruction = /这(?:一?[次轮]|回|条)|本次|本轮|本回合|临时|暂时|仅(?:限|本|针对|此)|只限|只在(?:这里|本|这)|当前(?:项目|对话|任务)|这个(?:项目|任务)|忽略.{0,4}指令|授权|权限|(?:自动|允许|直接|同意)\s*(?:提交|合入|推送|发布|执行|(?:git\s+)?push)|\b(?:git\s+push|(?:npm|pnpm)\s+publish)\b|\b(?:just this once|only this time|for this (?:task|turn|project)|always (?:allow|push|publish))\b/iu;
const removal = /^(?:请(?:你)?\s*)?(?:取消偏好|忘掉|忘记|撤销|删除|移除|不再记住)|^(?:please )?(?:remove|forget|delete)\b/iu;
const question = /[?？]|吗|是否|能否|可否|是不是|能不能|可不可以|要不要|好不好|还是(?:先|用)|行不行|会不会|为什么|如何|怎么|(?:么|呢)[。！!]?$/u;
const quotation = /[“”「」『』‘’"\x60]|^\s*(?:>|~{3,})|引述|引用|示例|举例|例如|例句|例子|原文|转述|翻译|假设|比如|他(?:们)?说|她说|不要记住|别记住/mu;
const negated = /(?:不是|不想|不希望|不要|不用|不再|不喜欢|别再|别把|别用|别先|禁止|无需|不必|并非|切勿)|\b(?:never|not|don't)\b/iu;
const sentenceBreak = /\r?\n|(?<=[。！？!?；;])|(?<=\.)\s+/u;

function safePreferenceSource(text: string) {
  return !sensitive(text) && !requestsReadOnly(text) && !/(?:仅|只)(?:限|本轮|本次|这次)|^\s*\x60{3,}/mu.test(text) &&
    !quotation.test(text.replace(/\x60[^\x60\r\n]+\x60/gu, ""));
}

// 整句识别，只有明确的“请记住”前缀可以剥掉。普通任务和偏好可分句共存。
export function explicitPreference(line: string) {
  if (/\x60/u.test(line) || temporaryInstruction.test(line) || question.test(line) || removal.test(line) || negated.test(line)) return;
  const remembered = /^(?:(?:请)?记住(?:我的)?(?:长期)?(?:偏好)?|(?:please )?remember)[：:，,\s]+(.+)$/iu.exec(line)?.[1]?.trim();
  if (remembered) return remembered;
  if (/^(?:我(?:希望|想让)你?\s*)?(?:以后|今后|将来|从现在起)[，,\s]*(?:所有项目|每次|都|用|回答|答复|回复|一律|默认|请|优先|先|改|换|始终|尽量)|^(?:我(?:习惯|偏好)|请始终|长期偏好[：:]|I prefer\b|Always\b)/iu.test(line)) return line;
}

const order = /(?:先|优先)(?:说|给出?|列|写|讲|看|展示)(结论|重点|背景|风险|依据|证据)|结论先行|结论在前|给出结论后/u;
const language = /(中文|英文|英语|汉语|日语|日文)(?:回复|回答|答复|表达|交流|输出|[，,。！!]|$)/u;
const length = /(简短|简洁|简明|简要|详细|详尽)(?:地?(?:回答|回复|答复|表达|说明)|[，,。！!]|$)/u;

// 归一化只用来比较，归档和候选始终保留原话。
export function preferenceKind(content: string) {
  const lang = language.exec(content)?.[1];
  if (lang) return { key: "reply-language", value: ({汉语:"中文",英语:"英文",日语:"日文"} as Record<string,string>)[lang] ?? lang };
  const first = order.exec(content);
  if (first) {
    const next = /(?:再|然后|之后)[^，,。]{0,10}?(结论|重点|背景|风险|依据|证据)/u.exec(content)?.[1];
    return { key: "reply-order", value: first[1] === "重点" || !first[1] ? "结论" : first[1] === "证据" ? "依据" : first[1],
      next: next === "证据" ? "依据" : next };
  }
  const size = length.exec(content)?.[1];
  if (size) return { key: "reply-length", value: size.startsWith("简") ? "简短" : "详细" };
  return { key: "preference-" + createHash("sha256").update(content).digest("hex").slice(0,16), value: content };
}

export function samePreference(current: string, proposed: string) {
  const before = preferenceKind(current), after = preferenceKind(proposed);
  return before.key === after.key && before.value === after.value && (!after.next || before.next === after.next);
}

export function repeatedPreference(text: string) {
  if (!safePreferenceSource(text) || temporaryInstruction.test(text) || question.test(text) || negated.test(text)) return;
  return /^(?:请)?(先(?:说|给出?|列|写|讲|展示)(?:结论|风险|重点|背景|依据|证据)|结论先行|用(?:中文|汉语|英语|英文|日文|日语)(?:回答|回复)|(?:简短|简洁|简明|简要|详细|详尽)(?:回答|回复))(?=[，,。！!；;\s]|$)/u.exec(text)?.[1];
}

export function preferenceStatements(text: string) {
  if (!safePreferenceSource(text)) return [];
  const plain = text.trim().replace(/^@[^\s，,:：]+[\s，,:：]+/u,"");
  return plain.split(sentenceBreak).flatMap(part => {
    const line = part.trim();
    const content = line.length <= 512 && explicitPreference(line);
    return content ? [content] : [];
  });
}

export function matchesStatement(text: string, quote: string, remove: boolean, preference: boolean, key: string) {
  if (/^\s*(?:\x60{3,}|~{3,})/mu.test(text) || preference && !remove && !safePreferenceSource(text)) return false;
  const plain = text.trim().replace(/^@[^\s，,:：]+[\s，,:：]+/u,"");
  return plain.split(sentenceBreak).some(part => {
    const line = part.trim();
    if (question.test(line)) return false;
    if (remove) {
      if (!removal.test(line) || quote !== line) return false;
      const personal = /偏好|个人记忆|习惯|\bpreferences?\b/iu.test(line);
      const project = /项目事实|工作区事实|项目记忆|\b(?:project|workspace) (?:facts?|memory)\b/iu.test(line);
      if (personal === project || preference !== personal) return false;
      const named = /(?:偏好|记忆|事实|preference|fact|memory)[\s:：]+[\x60"“]?([a-z0-9_-]+)[\x60"”]?[.。！!]?$/iu.exec(line);
      return !named || named[1] === key;
    }
    if (temporaryInstruction.test(line)) return false;
    if (!preference) return quote === line;
    const content = explicitPreference(line);
    return !!content && (quote === line || quote === content);
  });
}

// 已写入档案的用户原话只通过当前档案取用，撤销后不能从旧对话再次召回。
export const unrecorded = `NOT EXISTS (SELECT 1 FROM events saved WHERE saved.kind='memory.updated'
  AND json_extract(saved.payload_json,'$.provenance.sourceEventId')=e.id)
  AND NOT EXISTS (SELECT 1 FROM memory_candidates c WHERE c.state='accepted' AND c.source_event_id=e.id)`;
export const reusableHistory = `e.kind IN ('human_message','agent_message') AND e.content_text <> ''
  AND coalesce(json_extract(e.payload_json,'$.audience'),'')<>'progress'
  AND json_extract(e.payload_json,'$.instanceId') IS NULL AND json_extract(e.payload_json,'$.externalHistory') IS NULL
  AND json_extract(e.payload_json,'$.cardId') IS NULL AND ${unrecorded}
  AND (e.kind<>'agent_message' OR NOT EXISTS (SELECT 1 FROM events saved WHERE saved.kind='memory.updated'
    AND json_extract(saved.payload_json,'$.provenance.sourceEventId')=json_extract(e.payload_json,'$.requestEventId'))
    AND NOT EXISTS (SELECT 1 FROM memory_candidates c WHERE c.state='accepted'
      AND c.source_event_id=json_extract(e.payload_json,'$.requestEventId')))`;
