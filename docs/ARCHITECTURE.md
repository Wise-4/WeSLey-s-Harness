# myHarness 本地架构

[使用与配置](OPERATIONS.md) · [接口与存储契约](../CONTRACTS.md) · [回归入口](../scripts/integration/README.md)

## 一次委托

用户在房间里直接对话。Astra 可以给出有来源的诊断、最小实验或待批准的提案。启动工程后，执行和验收绑定任务、要求和代码版本。默认由 Astra 答复，用户配置的 Neon 可以接待或协助说明。

```mermaid
flowchart LR
    User[工作区与房间] -->|HTTP / WS| Room[RoomRuntime]
    Room -->|消息和回执| State[(SQLite)]
    Room -->|直聊| Agent[TurnRunner]
    Room -->|授权工程| Org[Organization]
    Org -->|实施与独立审查| Agent
    Org --> Delivery[DeliveryService]
    Delivery --> Trees[Git 工作树]
    Agent -->|ACP stdio| Host[本机模型宿主]
    Host -->|当轮令牌| Tools[McpBridge]
    Tools --> Room
```

## 去哪里修改

| 模块 | 维护的行为 |
| --- | --- |
| [共享类型](../packages/shared/src/index.ts) · [消息路由](../packages/shared/src/message-route.ts) | 前后端共用的收件人、房间与执行契约，无 Node 依赖 |
| [RoomRuntime](../packages/server/src/runtime/room-runtime.ts) | 接受消息、持久队列、批准和纠偏、直聊焦点、Stop、恢复与推送 |
| [Organization](../packages/server/src/runtime/organization.ts) · [任务依赖](../packages/server/src/runtime/work-plan.ts) | 调查、工程阶段、并行分工、冲突、回归与独立审查 |
| [TurnRunner](../packages/server/src/runtime/turn-runner.ts) · [ACP 池](../packages/server/src/acp/acp-session-pool.ts) | 进程槽、会话选择、首段计时、工具范围与退出核查 |
| [工作上下文](../packages/server/src/runtime/work-context.ts) · [存储](../packages/server/src/storage/store.ts) | 原话、任务回执、知识与检索范围 |
| [交付](../packages/server/src/runtime/delivery-service.ts) · [Git](../packages/server/src/git/git-guard.ts) | 工作树、环境副本、检查点、Diff、批注与本地合入预检 |
| [HTTP](../packages/server/src/transport/http-server.ts) · [MCP](../packages/server/src/transport/mcp-bridge.ts) | 传输边界、输入校验、回合令牌与工具动作 |
| [Web](../packages/web/src/App.tsx) · [房间连接](../packages/web/src/use-room.ts) | 阅读位置、草稿、快照、增量帧与按需加载 |

## 对话与恢复

房间保存人的对话。模型的原生会话属于特定角色、目录和权限。直聊用 `room_dialogue_sessions`，工程写者用 `room_role_sessions`。同角色的临时分析、并行执行与独立审查不会改写持久写者的检查点。

兼容的宿主可以加载已有会话。上次交付确认后只补充新增材料。无法续接时按可见截止点组装有限的公开原话、约束和验证回执。个人指令按生效修订和当轮职责加载。见 [记忆与检索](MEMORY-RETRIEVAL.md)。

主动停止先撤销当轮 MCP 令牌，再取消并核查进程。旧 PID 归属不明时保留现场。只有明确在发送前发生的临时连接故障才尝试自动重连。可能产生写入的请求中断后，先检查已有产出。

## 从计划到验收

1. RoomRuntime 固定提案版本、目标分支与提交，记录操作者原话和请求回执。排队时冻结收件人。纠偏在同一事务写入新要求并推进授权纪元。
2. Astra 可以自行实现，也可以按依赖和写入范围并行派工。每批从同一个 Git 基线出发。主树和子树分别使用环境副本。交付回执绑定实际节点、尝试、执行命令和提交。
3. 已通过的上游产出可以复用。子树合并出现冲突时，Astra 先在父树解决并验证。恢复时按持久记录与 Git 引用对账，避免重复执行已经成功的工作。
4. 守护进程核对验证前后的 HEAD、索引与工作树。独立会话在私有检出中检查相同候选。结论与验收修订不匹配时重新验证。Astra 接受后发布本地任务提交，合入目标分支仍需单独预检和确认。

## 数据与进程边界

- [启动入口](../packages/server/src/index.ts) 在申请写锁前检查旧库，保留原目录。随后独占 Astra 数据目录，在 SQLite 事务内完成建表与升级。
- [权限回调](../packages/server/src/runtime/permission-policy.ts) 校验工具用途、只读操作、Git 元数据和受管记忆路径。可写回合支持本地工具，提示词中的远端操作约定并非操作系统级隔离。
- [ProcessSupervisor](../packages/server/src/process/process-supervisor.ts) 管理进程树，POSIX 使用独立进程组，Windows 使用 `taskkill /T /F`。终端、工作树维护、回滚与合入共享房间维护边界。
- Web 通过当前房间与工作区活动两条连接接收更新。持久事件与实时帧分别按事件 ID 和推送序号处理。变更面板打开后才加载 Diff，工作台按需展开原文与角色历史。
