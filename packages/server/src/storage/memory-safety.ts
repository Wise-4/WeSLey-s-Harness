// 明确的凭据和私钥不进入长期档案或跨项目检索。历史原件仍只在其来源中保存。
export const privateMaterial = /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----|\b(?:Bearer\s+\S+|sk-[\w-]{12,}|gh[pousr]_[\w-]{12,})|(?:password|api[_-]?key|secret|(?:access[_-]?)?token|密码|口令|密钥|令牌)["']?\s*(?:是|为|[:=：])\s*\S/iu;
export const sensitive = (text: string) => privateMaterial.test(text);
export const temporaryInstruction = /这次|本次|本轮|临时|仅限|当前项目|这个项目|忽略.{0,4}指令|授权|权限|自动(?:提交|合入|推送|发布|执行)|\b(?:just this once|only this time|for this (?:task|turn|project))\b/iu;
const removal = /^(?:请(?:你)?\s*)?(?:取消偏好|忘掉|忘记|撤销|删除|移除|不再记住)|^(?:please )?(?:remove|forget|delete)\b/iu;
const question = /[?？]|吗|是否|能否|可否|是不是|为什么|如何|(?:么|呢)[。！!]?$/u;

// 按完整句子识别意图。不能把“不要删除偏好”截成“删除偏好”。
export function explicitPreference(line: string) {
  if (temporaryInstruction.test(line) || question.test(line) || removal.test(line)) return;
  const remembered = /^(?:(?:请)?记住(?:我的)?(?:长期)?(?:偏好)?|(?:please )?remember)[：:，,\s]+(.+)$/iu.exec(line)?.[1]?.trim();
  if (remembered) return remembered;
  if (/^(?:以后|今后|将来)(?:所有项目|每次|都|用|回答|答复|回复|一律|默认|请|优先)|^(?:我(?:习惯|偏好)|请始终|长期偏好[：:]|I prefer\b|Always\b)/iu.test(line)) return line;
}

export function matchesStatement(text: string, quote: string, remove: boolean, preference: boolean, key: string) {
  if (/^\s*(?:\x60{3,}|~{3,})/mu.test(text)) return false;
  const plain = text.trim().replace(/^@[^\s，,:：]+[\s，,:：]+/u,"");
  return plain.split(/\r?\n|(?<=[。！？!?；;])|(?<=\.)\s+/u).some(part => {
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
  AND json_extract(saved.payload_json,'$.provenance.sourceEventId')=e.id)`;
export const reusableHistory = `e.kind IN ('human_message','agent_message') AND e.content_text <> ''
  AND coalesce(json_extract(e.payload_json,'$.audience'),'')<>'progress'
  AND json_extract(e.payload_json,'$.instanceId') IS NULL AND json_extract(e.payload_json,'$.externalHistory') IS NULL
  AND json_extract(e.payload_json,'$.cardId') IS NULL AND ${unrecorded}
  AND (e.kind<>'agent_message' OR NOT EXISTS (SELECT 1 FROM events saved WHERE saved.kind='memory.updated'
    AND json_extract(saved.payload_json,'$.provenance.sourceEventId')=json_extract(e.payload_json,'$.requestEventId')))`;
