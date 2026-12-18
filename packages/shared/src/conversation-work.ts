import { maskRoleMentionCode, normalizeRoleHandle, roleHandlePattern } from "./mentions.js";
import { resolveProposalOption, type WorkIntent, type WorkIntentContext } from "./mainline.js";

const address = new RegExp(`^@(${roleHandlePattern})(?:[\\s,，:：]+|$)`, "u");

export function dialogueText(text: string, handle: string): string {
  const trimmed = text.trim();
  const prefix = address.exec(trimmed);
  return prefix && normalizeRoleHandle(prefix[1]!) === normalizeRoleHandle(handle) ? trimmed.slice(prefix[0].length) : trimmed;
}

// 限定在指令开头，避免把“给只读用户加权限”等开发请求识别成只读。
const readOnlyRequest = new RegExp(
  String.raw`(?:^|[\s，,。；;：:！!?？])(?:本次|本轮|这次)?(?:请你?|你)?(?:帮我)?(?:务必)?先?(?:暂时?)?` +
  String.raw`(?:(?:仅做?)?只读(?!用户|模式|权限)|(?:别|不要|不许|禁止|不允许|不能|不准|不)(?:做|进行)?(?:任何)?(?:改动?|改写|修改|编辑|写入|动)\s*` +
  String.raw`(?:任何)?(?:源?代码|文件|项目|仓库)?(?=$|[\s，,。；;：:！!?？、]|和|或|与|及))`, "u");

export function requestsReadOnly(text: string): boolean {
  return readOnlyRequest.test(text) ||
    /(?:^|[.;，,。；:：!！?？\n])\s*(?:please\s+)?(?:read[ -]only(?:\s+(?:review|analysis|audit|check|investigation)\b|[,:.!]|$)|(?:do not|don't|never)\s+(?:modify|edit|write|change)\b)/iu
      .test(text.trimStart().replace(address,""));
}

// 只把完整的指令当作开工许可。目标与限制分别提取，不能把“别改接口”读成“别动代码”。
const question = /[?？]|吗[。！!\s]*$|呢[。！!\s]*$|假设|要不要|能否|怎么|如何|能不能|为什么|有没有|多久|会不会|举例|示例|引用|讨论|解释|看看|分析|评估|询问|等我|\b(?:if|would|could|should|example|how to)\b/iu;
const targetSuffix = /[，,；;]\s*(?:目标(?:工作树|分支)(?:\s*[:：])?\s*|在工作树\s+)(?:\x60([^\x60]+)\x60|((?![:：])[^\s\x60，,；;。!！?？]+))$/u;
const optionCommand = /^按(?:照)?\s*(?:(?:neon|astra)\s*的?\s*)?(?:方案|选项)?\s*([A-Z])\s*(?:方案|选项)?\s*(?:去)?(?:做|执行|实施|改|干|来|处理|搞一下|推进|开工)$/iu;
const planPrefix = /^按(?:照)?(?:(?:这(?:个|份|一版)?|该|本|修订|当前|刚才|上面|前面|上轮|上一轮)(?:定|说|确认|讨论)?的?)?(?:思路|方案|计划|路线图?|版)[，,\s]*/u;
const planAction = /^(?:(?:选(?:择)?|派)(?:个|合适的)?\s*(?:subagents?|子代理|子任务|人)(?:\s*去)?(?:完成)?\s*)?(?:去|开始|继续|持续)?(?:推进|执行|实施|实现|继续|开工|做|干|改|来|办|处理|搞一下)$/iu;

function approvalCommand(text: string) {
  const command = text.replace(/^(?:(?:ok|行|好的?|没问题)[，,\s]+)?(?:请你?|你)?\s*(?:就|直接|现在)?\s*/iu, "")
    .replace(/[。.!！]$/u, "").trim();
  if (/^(?:go|去吧|干吧|开始吧|(?:去改|去干|动手|去做|开始实施|开工|开始执行|继续执行|继续实施|执行|就这么办|这么办|按你说的做)吧?)$/iu.test(command)) return true;
  const core = command.replace(/(?:吧|了)$/u, "");
  const option = optionCommand.exec(core)?.[1];
  if (option) return option;
  const prefix = planPrefix.exec(core);
  return !!prefix && planAction.test(core.slice(prefix[0].length));
}

function constraintsOf(text: string) {
  const constraints: string[] = [], remaining: string[] = [];
  for (const item of text.split(/[，,；;]/u)) {
    const part = item.trim();
    if (!part) continue;
    const exclude = /^(?:先|暂时|暂)?(?:不|别|不要|禁止|不用|不允许|不能)(?:自动)?\s*(?:推送|push|合入|合并|merge|提\s*MR|发包|部署|发布|动|改|修改|碰|删除|移除)/iu.test(part)
      || /^(?:[A-Z]|.{0,24}升级)\s*(?:后面|以后|后续|另行|单独|下次)/iu.test(part);
    if (exclude || /^(?:(?:仅|只)(?:在)?本地|(?:只|仅)(?:改|修改|动|做)|保留|保持)/u.test(part)) constraints.push(part);
    else remaining.push(part);
  }
  return { body: remaining.join("，"), constraints };
}

function checkPremise(body: string) {
  // “先确认是否支持，没问题就改”中的“是否”是检查内容。明确问句在调用前排除。
  const verify = /^(?:去吧[，\s]*)?先(?:帮我)?(?:确认|查|核对|检查|验证|看)(.+?)(?:没问题就|都支持再|通过后|再|然后|才)(?:改|修改|实施|开工|执行|做|推进|动手)(?:了|吧)?[。！!]?$/u;
  const ifThen = /^如果(.+?)(?:就|才|则)(?:改|修改|实施|开工|执行|做|推进|动手)(?:了|吧)?[。！!]?$/u;
  return verify.test(body) || ifThen.test(body) || /^没问题就(?:改|做|执行|开工)(?:了|吧)?[。！!]?$/u.test(body);
}

// 只认可独立的撤回指令，不能从“不要撤回”或“取消测试”截取动词。
const stop = /^(?:请|你)?\s*先?(?:停止|停下|停一下|暂停|停|stop)(?:[，,。.!！\s]+|$)/iu;
const withdraw = /^(?:请)?(?:撤回|取消|放弃)(?:原来|之前|刚才)?的?(?:这|那|原)?(?:版|个)?(?:方案|提案)(?:吧|了)?(?:$|[，,。；;！!\s])|^(?:原来|之前|刚才)?的?(?:这|那|原)?(?:版|个)?(?:方案|提案)不用了/u;

export function parseWorkIntent(raw: string, context: WorkIntentContext = {}): WorkIntent {
  const text = context.roleHandle ? dialogueText(raw, context.roleHandle) : raw.trim();
  const consult: WorkIntent = { kind: "consult", constraints: [], readOnly: false };

  const target = targetSuffix.exec(text);
  const command = text.slice(0, target?.index).trim();
  const own = maskRoleMentionCode(command).replace(/^\s*>.*$/gmu, "").trim();
  if (!own || /^[“「『"'‘].*[”」』"'’]$/su.test(own)) return { ...consult, kind: "none", quoteOnly: true };
  const worktree = (target?.[1] ?? target?.[2])?.trim();
  if (target && !worktree) return consult;
  const stopping = stop.exec(own);
  if (stopping) return { ...consult, kind: "stop", cancelProposal: withdraw.test(own.slice(stopping[0].length)) };
  if (requestsReadOnly(text)) return { ...consult, kind: "readonly", readOnly: true };
  if (question.test(own) || /(?:先别|不要|禁止|不许)(?:开工|做|执行|派|动手)|暂不实施/u.test(own)) return consult;
  if (/^(?:回到?|回归|看|继续)(?:当前)?主线[。.!！]?$/u.test(own)) return { ...consult, kind: "switch_mainline" };

  const { body, constraints } = constraintsOf(own);
  if (checkPremise(body)) {
    return { ...consult, kind: "conditional", constraints, worktree, conditional: { premises: [body] } };
  }
  if (/如果|是否|先不做|先不改|暂缓/u.test(own)) return consult;
  if (context.hasActiveWork) {
    if (/^(?:这里还有|补充|追加|给他看|给(?:刚才的|当前的|这个|原)?任务(?:再)?补(?:上|充|齐)?).{0,48}(?:材料|日志|证据|信息|附件|数据|链接)/u.test(own))
      return { ...consult, kind: "supplement" };
    if (/^(?:哦对了[，,\s]*)?(?:顺手|顺便|另外)?\s*(?:把.{0,80}(?:改|修|加入|加上|去掉|删|调整|覆盖到)|(?:目标)?(?:改成|改为|换成|调整为)|补上|加上|去掉|删除|按新范围|不按原|换一版)/u.test(own))
      return { ...consult, kind: "revise", constraints };
  }

  const approval = approvalCommand(body);
  if (!approval || approval === true && context.newerConversation && !/方案|计划|路线|版|选项/u.test(body)) return consult;
  const proposal = context.proposal;
  const reference = approval === true ? undefined : approval;
  const {option, ambiguous} = resolveProposalOption(proposal?.options, reference);
  return { ...consult, kind: "authorize", constraints, worktree,
    optionId: option?.id, optionUnresolved: ambiguous || (!option && (proposal?.options?.length ?? 0) > 1) };
}

export function conversationApproval(text: string): boolean {
  return parseWorkIntent(text).kind === "authorize";
}

export function explicitWorktree(text: string): string | undefined {
  const intent = parseWorkIntent(text.trim().replace(address, ""));
  return intent.kind === "authorize" ? intent.worktree : undefined;
}
