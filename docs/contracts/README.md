# 现行系统契约索引（docs/contracts）

> **Agent 阅读规则**：修改表结构、HTTP/WS 接口、MCP 工具、ACP 会话或状态机前，**按影响域只读下面对应的 1 个契约文件**，严禁盲猜或私自漂移。改动落地后同步更新对应文件。  
> 跨端类型真相位于 [packages/shared/src/index.ts](../../packages/shared/src/index.ts)；运行时入口校验位于 [inputs.ts](../../packages/server/src/runtime/inputs.ts) 与 [mcp-bridge.ts](../../packages/server/src/transport/mcp-bridge.ts)。

| 要修改什么 | 只读这份契约 | 涵盖内容 |
| --- | --- | --- |
| HTTP 路由、WS 推送、前端快照与交互契约 | [api-and-ws.md](api-and-ws.md) | 房间快照与分页、外部会话、`inboxGroup`、WS 事件帧、Web 客户端偏好、工作区/文件/Diff/批注/交付/终端/维护接口 |
| 消息路由、主线授权、MCP 工具与工程编排 | [workflow-and-mcp.md](workflow-and-mcp.md) | 团队配置、当轮 MCP 工具表、定向核查与验收清单、房间主线 `RoomMainline`、直接开工与条件核对、派工依赖、独立审查与结案、结束与撤回 |
| ACP 会话池、Git 工作树与进程恢复 | [acp-git-recovery.md](acp-git-recovery.md) | ACP 协议与会话复用、空闲与总超时、Git 工作树与权限边界、`ProcessSupervisor` 恢复、连接重试、模型清单与工具失败补答 |
| SQLite 表结构、消息队列、经验与记忆 | [storage-and-memory.md](storage-and-memory.md) | 核心表结构、FIFO 队列、工作经验 `task_memories`、长期偏好与项目事实、只读接手、个人指令与记忆检索范围 |

相关入口：[文档总目录](../README.md) · [架构总览](../architecture/OVERVIEW.md) · [当前任务列表](../../TASKS.md)
