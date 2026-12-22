# Straw 系统架构总览

[文档总目录](../README.md) · [现行契约](../contracts/README.md) · [记忆与检索](MEMORY-RETRIEVAL.md) · [产品蓝图](../vision/PRODUCT-BLUEPRINT.md) · [当前任务](../../TASKS.md)

> **如何阅读本文件**：第 1–3 节描述**当前代码现状（As-Is）**，供定位模块与理解数据流；第 4 节写明**已定型的目标架构红线（Target Guardrails）**，所有重构与新功能必须向该边界收敛，落地进度见 [Phase 1 施工图](../plans/phase-1-foundation.md)。

---

[目录识别](../../packages/server/src/runtime/workspace-root.ts)按选中目录区分普通文件夹与 Git 项目。会话绑定的主目录决定是否提供隔离交付。普通目录复用既有对话和终端，文件预览、搜索和引用在子仓边界复用 Git 可见性判断，无需新增数据库表。

## 1. 系统总览与数据流（As-Is）

Straw 是本地运行的个人多 Agent 工程工作台（Node.js `>= 22.13` + TypeScript ESM + 内置 `node:sqlite` + `@agentclientprotocol/sdk` + React/Vite）。守护进程独占本地数据目录并作为控制面真相源。

```mermaid
flowchart LR
    UI["Web 工作台 (React/Vite)"] -->|HTTP / WS| Transport["Transport (HTTP/WS/MCP)"]
    Transport --> Runtime["RoomRuntime & Organization"]
    Runtime -->|事务与状态| Store[("SQLite Store")]
    Runtime -->|角色会话| Runner["TurnRunner & ACP Pool"]
    Runtime -->|隔离与交付| Delivery["DeliveryService & GitGuard"]
    Runner -->|ACP stdio| Host["本机模型宿主 (Codex/Claude/Agy)"]
    Host -->|当轮 MCP 令牌| Transport
    Delivery --> Trees["受管 Git 工作树"]
    Runner -->|受管进程树| Proc["ProcessSupervisor"]
```

---

## 2. 源码定位表（按改哪里找入口）

| 分层 | 核心模块 | 当前职责 | 备注（Phase 1 演进） |
| --- | --- | --- | --- |
| **共享层** `packages/shared/src/` | [index.ts](../../packages/shared/src/index.ts) · [mainline.ts](../../packages/shared/src/mainline.ts) · [room.ts](../../packages/shared/src/room.ts) · [conversation-work.ts](../../packages/shared/src/conversation-work.ts) · [delegation.ts](../../packages/shared/src/delegation.ts) | 跨端类型、主线契约、对话意图与委派纯函数（零 Node 依赖） | 包内直接依赖领域模块，跨包统一经 `@myharness/shared`，公共原语位于 `primitives.ts` |
| **传输层** `packages/server/src/transport/` | [http-server.ts](../../packages/server/src/transport/http-server.ts) · [mcp-bridge.ts](../../packages/server/src/transport/mcp-bridge.ts) · [role-presets.ts](../../packages/server/src/transport/role-presets.ts) · [room-files.ts](../../packages/server/src/transport/room-files.ts) | REST 路由、WS 推送、当轮 MCP 令牌桥接、安全文件浏览与角色预设探测 | [本机访问策略](../../packages/server/src/transport/access-guard.ts) 与 [通知分级](../../packages/server/src/transport/attention-router.ts) 独立 |
| **编排层** `packages/server/src/runtime/` | [room-runtime.ts](../../packages/server/src/runtime/room-runtime.ts) · [organization.ts](../../packages/server/src/runtime/organization.ts) · [mainline-state.ts](../../packages/server/src/runtime/mainline-state.ts) · [work-proposals.ts](../../packages/server/src/runtime/work-proposals.ts) · [work-plan.ts](../../packages/server/src/runtime/work-plan.ts) | 消息分发、主线维护、提案核对、多阶段工程调度、并行派工、独立审查与发布 | 按房间串行提交命令，耗时操作在队列外进行 |
| **执行与上下文** `packages/server/src/runtime/` | [turn-runner.ts](../../packages/server/src/runtime/turn-runner.ts) · [work-context.ts](../../packages/server/src/runtime/work-context.ts) · [permission-policy.ts](../../packages/server/src/runtime/permission-policy.ts) · [delivery-service.ts](../../packages/server/src/runtime/delivery-service.ts) | 单回合执行、上下文裁剪、工具权限门禁、Git 交付协调 | 回合按会话准备、MCP、超时、执行与退出核验拆分 |
| **记忆与检索** `packages/server/src/runtime/` & `storage/` | [retention.ts](../../packages/server/src/runtime/retention.ts) · [turn-memory.ts](../../packages/server/src/runtime/turn-memory.ts) · [recall.ts](../../packages/server/src/runtime/recall.ts) · [task-memory.ts](../../packages/server/src/runtime/task-memory.ts) · [handoff.ts](../../packages/server/src/runtime/handoff.ts) · [memory-profiles.ts](../../packages/server/src/storage/memory-profiles.ts) | 偏好/事实沉淀、本轮权限召回、工作经验聚合、跨会话只读接手 | 详见 [MEMORY-RETRIEVAL.md](MEMORY-RETRIEVAL.md)；待收口为 SQLite 单真相 |
| **持久化层** `packages/server/src/storage/` | [store.ts](../../packages/server/src/storage/store.ts) · [schema.ts](../../packages/server/src/storage/schema.ts) · [task-index.ts](../../packages/server/src/storage/task-index.ts) · [knowledge.ts](../../packages/server/src/storage/knowledge.ts) | SQLite 建表、原位迁移、事件/房间/队列/知识/工作经验读写 | 各领域使用同一个 StoreDatabase 和事务 |
| **底层基础设施（稳固，保持）** | [acp/](../../packages/server/src/acp/acp-session-pool.ts) · [git/](../../packages/server/src/git/git-guard.ts) · [process/](../../packages/server/src/process/process-supervisor.ts) | ACP stdio 会话池、Git Worktree 隔离与防脏树保护、跨平台进程树强杀 | **已验证稳固的核心地基，重构期严禁推倒重写** |
| **前端工作台** `packages/web/src/` | [App.tsx](../../packages/web/src/app/App.tsx) · [ChatTimeline.tsx](../../packages/web/src/chat/ChatTimeline.tsx) · [Composer.tsx](../../packages/web/src/chat/Composer.tsx) · [Inspector.tsx](../../packages/web/src/stage/Inspector.tsx) · [RoomProgress.tsx](../../packages/web/src/stage/RoomProgress.tsx) · [use-room.ts](../../packages/web/src/shared/use-room.ts) · [use-timeline-window.ts](../../packages/web/src/chat/use-timeline-window.ts) | 三栏工作台、虚拟时间线（稳固）、进展与 Diff 审阅、WS 状态同步 | 按 app、chat、stage、memory、settings、shared 与 styles 分目录 |

---

依赖规则覆盖静态值、类型和动态导入。共享状态、命令和 Git 快照定义在 [primitives.ts](../../packages/shared/src/primitives.ts)。服务端公共错误在 [errors.ts](../../packages/server/src/errors.ts)，[MCP 动作与绑定接口](../../packages/server/src/runtime/mcp-actions.ts) 和 [回合类型](../../packages/server/src/runtime/turn-types.ts) 由运行时持有。HTTP 桥接实现该接口。文件引用校验由 [runtime/room-files.ts](../../packages/server/src/runtime/room-files.ts) 提供，目录浏览和内容编码留在传输层。

### Web 工作台

[App](../../packages/web/src/app/App.tsx) 组装布局、工作区与房间操作。聊天模块提供时间线、当前活动和历史记录三块内容，由 [AppWorkbench](../../packages/web/src/app/AppWorkbench.tsx) 放入主区和工作台。检查器只上报记录区是否展开，聊天组件持有记录定位所需的本地引用。虚拟滚动、阅读锚点和分页仍由 [时间线窗口](../../packages/web/src/chat/use-timeline-window.ts) 维护。

### 从意见到验收

- [定向复核](../../packages/server/src/runtime/directed-review.ts)沿用房间消息和只读回合，复核角色只提交本轮对应的结论。[进展栏](../../packages/web/src/stage/RoomProgress.tsx)从房间主线读取原意见、结论和证据引用。排队、核实及补证状态由服务端计算，与浏览器当前加载的历史页无关。
- [验收清单](../../packages/server/src/runtime/acceptance.ts)用候选快照和验收修订核对验证记录与审查观测，投影到 `mainlineView.acceptance`。新旧版本和不同环境的结论不能混用。
- [外部会话](../../packages/server/src/runtime/external-session-service.ts)只在用户要求时调用 [Codex 读取器](../../packages/server/src/runtime/external-session-reader.ts)。读取过程与房间短命令分开。归档、移除工作区或解除关联时，旧读取失效。摘录与房间事件隔离，外部文字没有消息发送、授权或记忆写入能力。DSH 仅有读取接口的兼容边界。

### 房间的写入顺序

[RoomRuntime](../../packages/server/src/runtime/room-runtime.ts) 连接 [命令队列](../../packages/server/src/runtime/room-queue.ts)、[消息分发](../../packages/server/src/runtime/message-dispatcher.ts)、[委托授权](../../packages/server/src/runtime/work-authorization.ts)、[房间生命周期](../../packages/server/src/runtime/room-lifecycle.ts) 和 [状态投影](../../packages/server/src/runtime/room-projection.ts)。附件、Git 和进程等待放在短命令外，返回后再核对房间与授权。跨房间批量归档一次登记目标房间的顺序，事务开始前重新核对资格。

工程由 [直聊与提案](../../packages/server/src/runtime/direct-turn.ts)、[工程主循环](../../packages/server/src/runtime/engineering-loop.ts) 和 [子任务编排](../../packages/server/src/runtime/worker-orchestrator.ts) 分工。回合从 [会话准备](../../packages/server/src/runtime/turn-session.ts) 到 [执行和收尾](../../packages/server/src/runtime/turn-execution.ts)，与单独的 [超时控制](../../packages/server/src/runtime/turn-watchdog.ts) 和 [工具回执](../../packages/server/src/runtime/turn-mcp.ts) 协作。

## 3. 现行核心链路摘要（As-Is）

1. **房间主线与授权闭环**：[mainline-state.ts](../../packages/server/src/runtime/mainline-state.ts) 与来源事件在同一 SQLite 事务写入 `TaskState.mainline`（保存目标、有效约束、现行方案、未决复核、当轮授权和条件核对）。[work-proposals.ts](../../packages/server/src/runtime/work-proposals.ts) 校验候选版本与 Git 基线；正式执行由授权纪元（`mandateEpoch`）和验收版本（`acceptanceRevision`）双重保护，防止过期回执或旧操作越权写入。
2. **隔离执行与真实交付**：[delivery-service.ts](../../packages/server/src/runtime/delivery-service.ts) 与 [git-guard.ts](../../packages/server/src/git/git-guard.ts) 为任务创建受管 worktree，并行子任务从冻结基线独立执行后收回本地 Git 对象合并；守护进程核验验证前后的 HEAD、索引与工作树快照一致，独立审查在私有检出上进行，本地合入默认分支必须经 `git merge-tree` 预检与用户显式确认。
3. **会话与恢复**：直聊会话记在 `room_dialogue_sessions`，工程写者记在 `room_role_sessions`；独立审查与并行子实例使用隔离会话，不污染写者检查点。主动停止先撤销当轮 MCP 令牌，再通过 [process-supervisor.ts](../../packages/server/src/process/process-supervisor.ts) 核验进程树退出（POSIX 独立进程组 / Windows `taskkill /T /F`）。
4. **对话与验收**　[交付视图](../../packages/web/src/stage/DeliveryView.tsx)按需加载，保留同房间对话实例。[验收文件](../../packages/server/src/runtime/acceptance-file.ts)校验本轮审查与验证事件，从 Git 验证树取 CSV，保留当前和上一版来源。断线时隐藏原件，补拉后重读。[接续摘要](../../packages/web/src/app/ReturnSummary.tsx)使用房间补拉后的区间，待办和已读分开计算。
5. **前端渲染与状态同步**：[use-timeline-window.ts](../../packages/web/src/chat/use-timeline-window.ts) 维护虚拟滚动与像素锚点；房间与工作区各用独立 WS 接收增量帧。断线后使用事件 ID 和持久状态版本补拉；目录变化与可见任务 Diff 通过订阅通知。已读与默认团队由服务端存储。详见 [api-and-ws.md](../contracts/api-and-ws.md)。

---

## 4. 目标架构红线（Target Guardrails，自 Phase 1 起生效）

所有重构与后续迭代必须遵守以下 6 条硬约束，任何偏离需先获得操作者明确确认：

1. **单主脑职责模型（Single Brain）**
   - **Astra** 为唯一工程主脑与交付负责人，负责规划、派工、整合、技术正确性审计与分歧裁决。
   - **Neon / Gemini 系列**专注**只读技术解说、对 Astra 方案的独立补充与挑刺、交付前的独立工程质量复检**（以及用户显式点名的独立文档/单次任务）。
2. **严格单向依赖，零循环依赖**
   - `packages/shared`：零 Node 依赖，内部按领域分文件且严禁子模块反向导入 `index.ts`；其他包一律通过 `@myharness/shared` 引用，禁止越界相对路径导入。
   - `packages/server`：严格保持 `transport → runtime → {storage, acp, git, process}` 单向依赖；共享错误类型（如 `HttpError`）下沉至独立基础模块，禁止 `storage` 反向引用 `runtime` 或 `acp`，禁止 `runtime` 反向引用 `transport`。
   - 模块体积警戒线：重构后核心业务文件原则上控制在 **600 行以内**，单函数不超过 150 行。
3. **每房间串行命令队列与单写者存储**
   - 对同一房间的状态变更命令（消息入队、授权、纠偏、停止、恢复、交付）统一进入每房间串行队列，替代分散的手动乐观重读检查。
   - 守护进程主连接为 SQLite **唯一写者**；禁止子进程/Worker 直接打开第二条可写 `DatabaseSync` 连接。语义线程只读扫描与计算，主连接复核后落库。
4. **SQLite 唯一真相的极简三层记忆演进**
   - 记忆演进收敛为三层：**L1 活主线（目标/约束/验收矩阵/证据指针）**、**L2 经验证经验（仅在验收或分歧裁决后沉淀）**、**L3 偏好与项目规则（数据库表行历史替代磁盘字节偏移撤销）**。逐步淘汰磁盘 Markdown 双写真相。
5. **面向未来手机同步的 5 条低成本地基约束**
   - **业务态迁出 `localStorage`**：房间已读游标、默认团队与待决状态存服务端 SQLite。浏览器本地保留视口偏好、输入草稿与本设备静音选项。
   - **服务端 ViewModel（瘦客户端）**：主线摘要卡片、待决事项、验收矩阵由服务端统一投影下发，前端不重复推导状态机逻辑。
   - **事件游标流替代轮询**：移除前端定时轮询（房间列表/Diff），WS 补齐断线增量同步能力。
   - **隔离 `transport/` 访问与鉴权薄层**：把监听地址策略与 Token/Cookie 鉴权抽离为独立中间件（默认仍为本地 `127.0.0.1` 免登；未来开启 LAN/Tailscale 时零业务改动）。
   - **独立分级通知出口（AttentionRouter）**：把通知按 `P0 需决策/阻断`、`P1 阶段交付`、`P2 静默进展` 分级，桌面提醒与未来手机推送共用同一出口。
6. **克制与反过度设计**
   - 明确不做：原生 C++ addon、全量 Rust 重写、云端多租户同步服务、离线 CRDT、无人值守无限模型辩论。
