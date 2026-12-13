# myHarness 的记忆怎样帮助 Astra 继续工作

2026-12-13 · V9 · 对照实现、离线实验和下一步

## 先回答三个使用问题

**昨天说的偏好，今天换一个模型还在吗？** 写入「个人指令」的规则会按范围注入。偏好文件、项目事实和房间原件保存在宿主进程外，切换模型后仍可读取。只在某个 CLI 会话里说过的内容，还要看有没有续上该会话、有没有进入本轮公开材料，或有没有被明确写进档案。收到一条消息和形成长期记忆是两件事。

**为什么说“继续”后还会重新查？** 宿主可能没有续上，或上一轮的结果没有独立验证。前者会重建有限的历史，后者值得核查。看 `context_prepared` 和回复里的 `contextDelivery` 可以分清“原件有没有给到”“验证结果是否绑定同一份代码”和“模型是否用上了它”。最后一项需要检查行为，单看投递成功无法判断。

**向量在哪里？** 线上路径使用 Markdown、SQLite、FTS5 和 ACP 会话检查点。当前没有 embedding 列、向量索引或在线向量生成步骤。下面的向量数据来自单独的本机实验。把现有数据库迁到 DuckDB 不能解决切换模型重开会话、重复执行和缺少证据的问题。

## 一句话说完背景之后，信息分别落在哪里

| 想让下一轮知道的事 | 保存位置 | 读取或更新条件 |
| --- | --- | --- |
| 我一直希望你怎么做 | `operator_instructions` | 维护原文、修订和主脑或全体范围。随有效配置生效，修改后重新核对会话兼容性。 |
| 我的明确偏好 | `memory/preference.md` | V9 主脑按需写入，必须引用同房间的人类原话。个人档案可手改，代理写入有 2 KiB 限额。 |
| 这个项目里已知什么 | `memory/workspaces/<workspaceId>/facts.md` | 优先给出 `Pinned` 段，未设置时给出小标题。观察需成功测试或经验证的提交，推断带待验证标记。 |
| 原话、方案、纠偏和已经做过的事 | `events`、`rooms.task_state_json`、任务与验证回执 | 按房间、任务、尝试和可见事件上界提取。验证结论只适用于被测的命令和代码版本。 |
| 下次接哪段对话 | `room_dialogue_sessions` 和宿主的原生会话 | 直聊按房间、角色保存检查点。与工程执行的 `room_role_sessions` 分开。角色替换、目录或访问模式变更等可能要求重建。 |
| 到哪里找细节 | `knowledge_docs`、`memory_items`、`memory_fts`、`room_search_entries`、`room_search_fts` | 档案和导入资料可分段查，工作区结论保留来源。搜索命中只是找到原件的入口。 |
| 谁更适合某类工作 | `worker_attempts`、`worker_experience` | 按实际宿主、角色版本、型号、档位、任务种类区分尝试。空回、超时、冲突、回合完成和独立验证分别统计。 |

写入和撤销见 [memory-profiles.ts](../packages/server/src/storage/memory-profiles.ts)。相同键已被后续写入覆盖时，不能用旧撤销操作抹掉新内容。人工编辑其他键会保留。当前主脑有写入工具，仍需要选中值得长期保留的内容。单个宿主内部的自动记忆有自己的开关与作用域。

## 走一次“昨天讨论过，今天继续”

1. 先确定接收人、当前问题、工作目录和读写范围。匹配时使用原生 `session/load`。同一房间的 Astra 和 Neon 有各自的连续对话，需要交接时依赖公共记录。调查、实现、审查各有独立实例。
2. 如果上轮成功且原会话可续，优先交付上次水位之后的新材料，偏好和事实预览按摘要去重。切换兼容的 Codex 直聊型号时重新绑定当轮 MCP，核对最终生效的型号、深度、速度和模式。宿主还会保有自己的上下文。
3. 需要重建时，优先放入原始委托、明确纠偏、当前请求、方案等指定来源。再结合最近 16 条人类消息、12 条相关更新、历史原话召回与派工记录，去重后按事件顺序组织。只交接公开材料，排除其他角色的思考过程。
4. `work_context` 内数据的预算约 24 KiB，单条正文摘录上限 2 KiB，回执最多占用约一半。偏好、项目预览各有约 2 KiB 的独立预算。角色规则、当前输入、工具说明和媒体另计，24 KiB 不能解释成模型输入总量或 token 数。
5. 如果试验已成功，判断回执属于哪次尝试、哪个 Git 树、哪条命令。原树与当前树不同，先找影响范围再决定是否重跑。准备阶段被用户停止的原话标为 `stoppedBeforePrompt`，后续只作为历史，不自动附送旧附件。
6. 有缺口时先查 `list_knowledge_index` 或 `search_memory`，再用 `read_memory_section`、`get_memory_source` 读原段或公开原件。交接遗漏可从 `eventIds`、`receiptReplyIds`、`expandedEventIds` 和 `inputBytes` 复查。

实现入口有 [回合运行器](../packages/server/src/runtime/turn-runner.ts)、[公开材料与回执选择](../packages/server/src/runtime/work-context.ts)、[记忆预览](../packages/server/src/runtime/memory-context.ts) 和 [存储与召回](../packages/server/src/storage/store.ts)。

**边界。** 事件引用可以按截止点筛选。导入资料、当前档案和磁盘文件并没有随每一个历史回合保留完整快照。复盘过去的决策时，不能把后来修改的文件说成当时已知的事实。

## 当前两条文本检索路径

知识库由 [分词器](../packages/server/src/storage/memory-tokenizer.ts) 把“房间恢复”转为单字和相邻双字。索引中的文本含 `房 间 恢 复 房间 间恢 恢复`，查询连续短语 `"房间 间恢 恢复"`。英文与代码标识符先转小写再提取片段，多个片段用 AND 连接。SQLite FTS5 使用 `unicode61`，按 BM25 升序排列，分数相同时较新的记录靠前。

房间原话召回使用单独的全文索引。它从当前材料取最多 48 个不重复的词或双字，用 OR 召回同房间、未晚于当前水位的人类原话，默认取 8 条。普通工作区搜索还可以找房名和代理正文。两者的检索对象与目的不同。

可以在数据库的只读连接中用下面的查询核对结构和一条关键词检索。将参数绑定为目标工作区 ID 与可见事件上界，示例只查工作区级资料。

```sql
SELECT scope, source_kind, count(*) AS items
FROM memory_items GROUP BY scope, source_kind;

SELECT m.id, m.source_event_id, m.title, bm25(memory_fts) AS rank
FROM memory_fts JOIN memory_items AS m ON m.id = memory_fts.rowid
WHERE memory_fts MATCH '"房间 间恢 恢复"'
  AND m.workspace_id = :workspace AND m.scope = 'workspace'
  AND (m.source_event_id IS NULL OR m.source_event_id <= :through)
ORDER BY rank, m.id DESC LIMIT 3;
```

实际权限过滤在 [knowledge.ts](../packages/server/src/storage/knowledge.ts)，派生索引及触发器在 [schema.ts](../packages/server/src/storage/schema.ts)。DuckDB 可用于 [离线分析代理反馈](../scripts/analysis/worker-feedback.py)，运行时没有双写。

## 借鉴不同产品的哪一部分

| 公开资料 | 已能核实的机制 | 对 myHarness 的启发 |
| --- | --- | --- |
| [DeepSeek Harness 的 MCP 记忆指南](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/guide/mcp-memory.md) 和 [SuperAgent 研究原型](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/001-domain.md) | DSH 可以连接第三方记忆服务，具体存储由该服务决定。SuperAgent 把 Ticket 状态与执行 Session 分开。 | 保持工作区和房间。任务的授权、进度和验收结论跟着任务走，换执行者仍能继续。 |
| [Codex 官方记忆说明](https://developers.openai.com/codex/memories/)、[开源两阶段流程](https://github.com/openai/codex/blob/main/codex-rs/memories/README.md) 和 [读取指引](https://github.com/openai/codex/blob/main/codex-rs/ext/memories/templates/memories/read_path.md) | 公开实现从符合条件的历史会话并发提取记忆，写入状态库，再串行整合选中的内容。读入摘要后，按需查索引和单次记录。官方说明涉及新旧目录迁移。 | 耗时的提取与合并放到空闲时。给新代理先发当前决定、证据与未决问题，细节按需展开。 |
| [Claude Code 项目记忆](https://code.claude.com/docs/en/memory#how-it-works) 和 [子代理记忆范围](https://code.claude.com/docs/en/sub-agents#enable-persistent-memory) | 人维护的 CLAUDE.md 与自动记忆分开。开启后，启动时读 MEMORY.md 前 200 行或 25 KB 中先达到的部分，详细主题按需读。子代理可选择 user、project 或 local。 | 个人硬规则与经验分开。调查者可以留下候选证据，只有明确来源支持的结论才能升级成长期事实。 |
| [第三方 dsh-engram 0.7.15 检索实现](https://github.com/kenz1117/dsh-engram/blob/757c6c738f56935d224031478ff6f221e852fc3a/src/store/sqlite.ts#L731-L790) | SQLite 保存文本和向量。先分范围，再用 FTS5 和余弦相似度各自排名，以倒数排名融合，并可加入时效、证据或一跳关系。 | 小规模本地数据先测全量扫描，保留适合代码标识符的词法路径。 |

这些资料分别说明公开机制、研究原型和第三方插件。仅凭它们无法断言某个商业客户端内部是否还使用其他检索后端。

## 向量到底长什么样

本机离线试验用 `Xenova/bge-small-zh-v1.5` 的 q8 模型权重，平均池化并归一化。每个输出是 512 个 Float32 数，存成一段 BLOB，占 512 × 4 = 2,048 字节。20 条资料的原始向量共 40 KiB。量化权重和向量输出的字节宽度是两件事。

```sql
-- 仅供独立实验，应用没有这张表
CREATE TABLE lab_vectors (
  item_id INTEGER PRIMARY KEY REFERENCES memory_items(id) ON DELETE CASCADE,
  model TEXT, dims INTEGER, embedding BLOB
);
```

向量化问题后，SQL 先按工作区、可见域、模型和维度缩小范围。在这组实验中用 JS 逐条算余弦，保留相似度至少 0.2 的前 64 个候选。按资料 ID 合并词法和向量结果，每路贡献 `1 / (60 + 名次)`，两路都命中时相加。这种方法不需要把 BM25 和余弦分数强行换算到同一刻度。

### 这次实验发现了什么

- 20 条合成中文资料分别写入真实 `Store.indexMemory` 和人类消息事件。24 个有答案的问题包括标识符、中文关键词、中文改写、英文问中文各 6 个。另设 4 个无答案问题。每题一个预期资料 ID，记录前 1 和前 3 命中。房间召回只传入单条原始问题，和实际完整上下文不同。
- 在 24 个有答案的问题中，知识全文检索前 3 命中 12 个，纯向量 16 个，知识全文加向量 19 个。房间原话检索为 16 个，叠加向量后为 20 个。这是候选召回，未评估最终回答。
- 问“重开程序后机器人怎样接着以前的话题聊”时，两条词法路径均为空，向量首位找到了会话恢复记录。只输入 `sortRows`、`pageRows`、`requestId` 时，这个中文模型都编码成 `[CLS] [UNK] [SEP]`，前三名完全一样且都未命中正确资料。两条词法路径都将正确项排在首位。
- 4 个无答案问题里，知识全文返回 0 组候选，原话返回 2 组，向量及两种融合均返回 4 组。对全部 28 个问题，20 条资料全部超过 0.2。这个阈值没有起到筛选作用，不能把第一名直接写回偏好。
- 事后做一个反例检查。资料里没有“SQLite FTS5 最多允许几个并发连接”的答案，最近一条却得了 0.649。能正确找到会话恢复资料的改写题只有 0.552。如果只在最高余弦超过 0.65 时才采用向量结果，其余退回知识全文，这 4 道空题确实不再给候选，但有答案题的前三命中也会从 19 个降至 14 个。这组题参与了阈值选择，不能据此设定上线阈值。
- 三次独立运行排序一致。仅 20 条资料时，热查询的混合检索中位数约 0.8–1.2 毫秒，冷载模型约 217–276 毫秒。测试没有调用在线推理，也没有运行插件完整的图扩展与后处理流程。小样本结果不代表真实项目质量或大库延迟。

## 下一步按人的体验验证

1. **先评估接续质量。** 用真实任务做脱敏回放。分别测同角色续聊、跨角色接手、进程重启、方案被撤销、测试过期。逐题标注必须引用的原件、禁止重复的操作和需要问人的取舍。记录重复执行、要求重述背景的次数和操作者主动处理时间。
2. **提高有效写入。** 在工作结束后生成可核对的候选，包括结论、证据、有效范围、取代哪条老结论。能从测试或用户原话核对的才允许升级。无依据的推断留在项目内，不能写成全局偏好。旧结论过期时保留历史并从当前摘要撤下。
3. **给向量做旁路对照。** 嵌入计算在后台完成，按条目 ID、内容哈希、模型版本和维度识别过期数据。只对同一可见范围的问法改写补召回，模型号、文件路径和函数名优先精确匹配。原件不足时允许返回未知，索引失败仍可走现有检索。
4. **决定是否接入。** 用另一批未参与调参的题目验证。分别看标识符命中、改写命中、无证据却被采信、跨范围泄漏、平均送入上下文字节与首段时间。只有收益稳定且不会引入越界、误记或可感知的额外等待，再考虑在线启用。
