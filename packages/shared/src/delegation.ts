import { dialogueText, requestsReadOnly } from "./conversation-work.js";
import { maskRoleMentionCode } from "./mentions.js";
import type { RoleProfile } from "./index.js";

export interface Delegation {
  fromRoleId: string;
  workerRoleIds: string[];
  reviewerRoleId?: string;
}

export function branchNameIssue(name: string) {
  if (!name) return "请输入新分支名称";
  if (/^feat\/myharness-/iu.test(name)) return "该前缀由工作台保留";
  if (name === "HEAD" || name === "@" || name.startsWith("-") || name.endsWith(".") ||
      name.includes("..") || name.includes("@{") || /[\s\p{Cc}~^:?*[\\\]]/u.test(name) ||
      name.split("/").some(part => !part || part.startsWith(".") || part.endsWith(".lock"))) return "请输入有效的 Git 分支名";
}

type Role = Pick<RoleProfile, "id" | "handle" | "displayName">;

// 只认本条用户原话中的执行指令。模糊表达仍由对话角色理解并提交可核对的提案。
export function delegationIntent(raw: string, roles: readonly Role[], recipient: Role) {
  const text = dialogueText(raw, recipient.handle);
  if (!text || text.length > 8192 || requestsReadOnly(raw)) return;
  const body = maskRoleMentionCode(text).trim();
  // “不要推送”限制交付范围，不否定本地委托。对引用、条件、讨论、否定句不自动开工。
  const instruction = body.replace(/(?:不要|禁止|不用|别|不允许)(?:自动)?\s*(?:推送|合入|合并|提\s*MR|发包|push|merge)/giu, "");
  const question = /[?？]|(?:^|\n)\s*>|["“”「」『』]|如果|假设|要不要|能否|是否|怎么样|如何|怎么|能不能|为什么|有没有|多久|多长时间|合适吗|会不会|举例|示例|引用|(?:吗|么|呢)[。！!\s]*$|\b(?:if|would|could|should|example|can you|how to)\b/iu;
  const withheld = /只读|先别|不要|别派|别让|不派|不准|不许|不想|不改|不做|未授权|暂不|禁止|不用|先不|不需要|取消|暂停|暂缓|等我|待确认|\b(?:don't|not|never|read.only)\b/iu;
  const discussion = /(?:仅|只|先)(?:做|要|需要|给我|请)?(?:讨论|确认|分析|调查|核实|检查|评估|看看|解释)|(?:给|设计|做|提供|出).{0,8}(?:方案|计划)(?!执行)|(?:实现|修改|开发)方案(?:给|看看|即可|$)/iu;
  if (question.test(instruction) || withheld.test(instruction) || discussion.test(instruction)) return;
  const reviewFirst = /^(?:请)?(?:你|由你)(?:来|负责)?\s*(?:独立|代码|code\s*)?(?:review|审查|审计|复核)[，,。；;\s]+/iu.exec(body);
  const order = /^(?:好[的啊]?[,，\s]*)?(?:我希望|麻烦|请)?(?:你|帮我)?(?:直接|现在|接着|继续|去|先)?\s*(?:按(?:照)?(?:这个|该|上面的)?(?:方案|计划)[，,\s]*)?(?:(?:把[^，。\n]{1,100})?(?:安排|分配给|派(?:给|遣)?|指派|指挥|让|叫|交给|委托|请|找|assign(?:\s+to)?|delegate(?:\s+to)?)\s*|(?=@))/iu.exec(body.slice(reviewFirst?.[0].length ?? 0));
  if (!order) return;
  const rest = order.input.slice(order[0].length);
  const named = roles.flatMap(role => [...new Set([role.handle, role.displayName])].map(name => ({ role, name:name.toLowerCase() })))
    .filter(x => x.name).sort((a,b) => b.name.length - a.name.length);
  function roleAt(value: string) {
    const name = value.trimStart().replace(/^@/u, "").toLowerCase();
    const found = named.filter(e => name.startsWith(e.name) &&
      /^(?:$|[\s，,、：:。；;]|去|来|负责|完成|把|实现|开发|更新|修改|做|写|修|独立|审|复|和|与|并|测试|检查|评|验证)/u.test(name.slice(e.name.length)));
    const first = found[0];
    if (first && !found.some(e => e.name === first.name && e.role.id !== first.role.id)) {
      return { id:first.role.id, rest:name.slice(first.name.length).trimStart() };
    }
  }
  const worker = roleAt(rest);
  if (!worker) return;
  const workers = new Set([worker.id]);
  let task = worker.rest;
  for (;;) {
    const sep = /^(?:[、，,]|和|与|and\b)\s*/iu.exec(task);
    if (!sep) break;
    const next = roleAt(task.slice(sep[0].length));
    if (!next || /^(?:负责)?(?:独立)?(?:review|审查|审核|复核|审计)/iu.test(next.rest)) break;
    workers.add(next.id);
    task = next.rest;
  }
  if (!/(?:实现|完成|动手|修复|修改|编码|写代码|落地|开发|更新|改造|迁移|重构|新建|开工|去做|做一下|去搞|去把|去改|执行|编写|implement|fix\b|build\b|update\b)/iu.test(task) ||
      /^(?:去|负责|来|先)?\s*(?:看看|看下|查|分析|调查|研究|评估|审查|解释|讨论|review|审计|检查|核实|复核|给出方案)/iu.test(task)) return;
  let reviewerRoleId = reviewFirst ? recipient.id : undefined;
  const review = /^(?:(?:来|负责|进行|做|独立|最终|严格|再|代码|去)\s*)*(?:review\b|审查|审核|复核|审计|评审|审阅|审(?:一下)?(?=$|[\s，,。；;]))/iu;
  for (const m of task.matchAll(/(?:交给?|由|给|让|请|再|完成后|做完后?|[，,；;。\n]|\bthen\s+)\s*/giu)) {
    const tail = task.slice(m.index + m[0].length);
    const candidate = tail.startsWith("你") ? {id:recipient.id,rest:tail.slice(1).trimStart()} : roleAt(tail);
    if (!candidate && /^@[\p{L}\p{N}_-]+\s+(?:负责|独立|来|做)*\s*(?:review|审查|审核|复核|审计|评审)/iu.test(tail)) return;
    if (candidate && review.test(candidate.rest)) {
      if (reviewerRoleId && candidate.id !== reviewerRoleId) return;
      reviewerRoleId = candidate.id;
    }
  }
  const delegation: Delegation = {fromRoleId:recipient.id, workerRoleIds:[...workers], reviewerRoleId};
  const create = /(?:新建|新开|创建|另开|拉出?|开)(?:一个|个|一条|条)?(?:独立|隔离)?(?:新)?\s*(?:branch|分支)|(?:独立|新)\s*(?:branch|分支)|\bnew branch\b/iu.exec(text);
  const name = create && /^\s*(?:命名为|名为|叫|[：:=])?\s*[\x60]?([A-Za-z0-9._-][A-Za-z0-9._/-]*)/u.exec(text.slice(create.index+create[0].length))?.[1];
  const base = /(?:从|基于|from\s+)\s*[\x60]?([A-Za-z0-9][\w./-]*)/iu.exec(text)?.[1];
  return {delegation, newBranch:create ? name ?? "" : undefined, baseBranch:base,
    continuePlan: /^做[，,。\s]/u.test(task) || /(?:这(?:个|份)?|该|上面|上次|之前|前面|刚才|上述|按|照)(?:的|原|独立)?(?:方案|任务|计划|分支|branch)/iu.test(body)};
}
