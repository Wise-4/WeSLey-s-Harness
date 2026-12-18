# 记忆系统调研与首次本地试验

2026-12-13 · 实施前记录。旧试验的 20 条材料和 24 道有答案问题用于探索。现行行为和独立验证见[记忆与检索](../architecture/MEMORY-RETRIEVAL.md)。

## 借鉴不同产品的哪一部分

| 公开资料 | 已能核实的机制 | 对 myHarness 的启发 |
| --- | --- | --- |
| [DeepSeek Harness 的 MCP 记忆指南](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/guide/mcp-memory.md) 和 [SuperAgent 研究原型](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/001-domain.md) | DSH 可以连接第三方记忆服务，具体存储由该服务决定。SuperAgent 把 Ticket 状态与执行 Session 分开。 | 保持工作区和房间。任务的授权、进度和验收结论跟着任务走，换执行者仍能继续。 |
| [Codex 官方记忆说明](https://developers.openai.com/codex/memories/)、[开源两阶段流程](https://github.com/openai/codex/blob/main/codex-rs/memories/README.md) 和 [读取指引](https://github.com/openai/codex/blob/main/codex-rs/ext/memories/templates/memories/read_path.md) | 公开实现从符合条件的历史会话并发提取记忆，写入状态库，再串行整合选中的内容。读入摘要后，按需查索引和单次记录。官方说明涉及新旧目录迁移。 | 耗时的提取与合并放到空闲时。给新代理先发当前决定、证据与未决问题，细节按需展开。 |
| [Claude Code 项目记忆](https://code.claude.com/docs/en/memory#how-it-works) 和 [子代理记忆范围](https://code.claude.com/docs/en/sub-agents#enable-persistent-memory) | 人维护的 CLAUDE.md 与自动记忆分开。开启后，启动时读 MEMORY.md 前 200 行或 25 KB 中先达到的部分，详细主题按需读。子代理可选择 user、project 或 local。 | 个人硬规则与经验分开。调查者可以留下候选证据，只有明确来源支持的结论才能升级成长期事实。 |
| [第三方 dsh-engram 0.7.15 检索实现](https://github.com/kenz1117/dsh-engram/blob/757c6c738f56935d224031478ff6f221e852fc3a/src/store/sqlite.ts#L731-L790) | SQLite 保存文本和向量。先分范围，再用 FTS5 和余弦相似度各自排名，以倒数排名融合，并可加入时效、证据或一跳关系。 | 小规模本地数据先测全量扫描，保留适合代码标识符的词法路径。 |

这些资料分别说明公开机制、研究原型和第三方插件。仅凭它们无法断言某个商业客户端内部是否还使用其他检索后端。

## 旧版离线对照

本机离线试验用 `Xenova/bge-small-zh-v1.5` 的 q8 模型权重，平均池化并归一化。每个输出是 512 个 Float32 数，存成一段 BLOB，占 512 × 4 = 2,048 字节。20 条资料的原始向量共 40 KiB。量化权重和向量输出的字节宽度是两件事。

```sql
-- 仅供独立实验，用于解释当时的样例表，现行服务使用 memory_vectors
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
