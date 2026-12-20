# Straw 文档总目录（docs/README）

> **Agent 阅读原则（按需加载、现状与目标分离）**：  
> 1. **禁止一次性全读所有文档**，按下方场景只打开对应的 1–2 份文件。  
> 2. **严格区分现状与目标**：`architecture/`、`contracts/`、`guides/` 描述**当前代码的实际行为（As-Is）**；`vision/` 与 `plans/` 描述**长期目标与待施工计划（Target）**；`history/` 默认不读。

| 分类 | 文档 | 定位与何时阅读 |
| --- | --- | --- |
| **根目录入口** | [README.md](../README.md) | 30 秒了解 Straw 与本地启动 |
| | [AGENTS.md](../AGENTS.md) | **所有 Agent 动工必读**：阅读路由、技术红线、架构护栏与验证纪律 |
| | [TASKS.md](../TASKS.md) | **人类与 Agent 共用的当前任务单**：当前阶段目标、勾选项与详情跳转 |
| | [CHANGELOG.md](../CHANGELOG.md) | 按时间倒序的功能与修复变更日志 |
| **产品与规划（Target）** | [vision/PRODUCT-BLUEPRINT.md](vision/PRODUCT-BLUEPRINT.md) | 长期产品理念、UV 协作复盘、12 个演进方向与度量标准（日常优先读开头「一页读懂」与「附录 B」） |
| | [plans/phase-1-foundation.md](plans/phase-1-foundation.md) | 已完成的 Phase 1：地基瘦身、去环拆分、手机同步 5 条边界与验收标准 |
| | [plans/phase-2-review-and-acceptance.md](plans/phase-2-review-and-acceptance.md) | Phase 2 定向复核、四字段清单与 Codex 只读关联 |
| | [plans/phase-3-workbench.md](plans/phase-3-workbench.md) | **当前施工图** · 对话和交付视图、接续摘要与低打扰通知 |
| **架构与记忆（As-Is + 红线）** | [architecture/OVERVIEW.md](architecture/OVERVIEW.md) | 模块源码定位表、现行数据流与已定型的 6 条目标架构红线 |
| | [architecture/MEMORY-RETRIEVAL.md](architecture/MEMORY-RETRIEVAL.md) | 现行记忆沉淀、跨会话接手与 FTS5/本地语义检索机制 |
| **现行契约（As-Is）** | [contracts/README.md](contracts/README.md) | **契约索引**：按域指引只读下列 4 个契约之一 |
| | [contracts/api-and-ws.md](contracts/api-and-ws.md) | REST API、WS 协议、房间快照与 Web 客户端契约 |
| | [contracts/workflow-and-mcp.md](contracts/workflow-and-mcp.md) | 消息路由、房间主线、无感开工、条件核对与当轮 MCP 契约 |
| | [contracts/acp-git-recovery.md](contracts/acp-git-recovery.md) | ACP 会话池、Git 交付、权限边界、进程恢复与重试契约 |
| | [contracts/storage-and-memory.md](contracts/storage-and-memory.md) | SQLite 表结构、消息队列、工作经验与记忆存储契约 |
| **使用与验收** | [guides/OPERATIONS.md](guides/OPERATIONS.md) | 日常操作、委派交付、阅读布局、故障排查与环境变量 |
| | [MILESTONES.md](MILESTONES.md) | 里程碑与真实环境验收记录（追加记录，保留历史） |
| | [scripts/integration/README.md](../scripts/integration/README.md) | 确定性集成回归入口与浏览器专项说明 |
| | [scripts/probes/README.md](../scripts/probes/README.md) | 真实 ACP 适配器与实机探针说明 |
| **历史归档** | [history/README.md](history/README.md) | 旧版设计蓝图、早期调研与历史实验记录（**Agent 默认不读**） |
