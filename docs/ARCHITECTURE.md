# myHarness 架构

## 分层

```mermaid
flowchart LR
    Web[React Web UI] -->|同源 HTTP 和 WebSocket| HTTP[回环守护进程]
    HTTP --> Runtime[RoomRuntime]
    Runtime --> Store[SQLite / FTS5 与附件]
    Runtime --> Profiles[MemoryProfiles: preference.md / facts.md]
    Runtime --> Delivery[DeliveryService]
    Runtime --> Turns[TurnRunner]
    Runtime --> Terminal[TerminalService]
    Delivery --> Git[Git Worktree / Checkpoint / 本地交付]
    Turns --> Pool[ACP 进程池]
    Pool --> ACP[本机 ACP 适配器]
    ACP -->|回合独立令牌| MCP[myHarness MCP]
    MCP --> Runtime
```

- `packages/shared` 提供房间、任务、附件、权限和交付类型。`message-route.ts` 与 `mentions.ts` 由 Web 预览和控制面共同引用。
- `packages/server` 负责 Host/Origin 校验、房间状态机、Git 与 SQLite。运行中的唯一写者和当前 `mandate_epoch` 是行动权依据。
- `packages/web` 通过 `/api` 和 `/ws` 工作。事件流保存消息和操作证据，实时推送临时流片段与状态。浏览器刷新时先取快照，再接游标之后的推送。个人昵称、头像、侧栏折叠与聊天展示模式只存于浏览器 `localStorage`，不进入 SQLite 或房间事件。

## 从消息到交付

1. 消息经过共享解析器，确定是讨论、牵头、直接写入、暂停插话或继续。普通回合结束后解析正文点名或内置工具交棒。只读批次可并发，写权限在同一房间工作树逐轮授予。牵头交付可选方案确认与独立审计。
2. 守护进程为编辑建立基于 `HEAD` 的任务工作树。讨论与审计使用独立只读场景。状态头注入当前方案、纪元、快照与测试结果，房间增量补齐上下文。
3. 适配器经 SDK stdio 握手。`acp-session-pool.ts` 在房间、角色、`cwd`、配置与模式一致时复用进程。热载轮换 MCP 绑定，AGY 使用每轮独立服务名。Stop 撤销授权，确认退出后保留现场。进程异常、配置变化、`cwd` 变化和关闭服务时同样核查进程树。ACP 连接错误附最近 2 KiB 标准错误。内置适配器优先从主仓库的稳定入口启动。
4. 独立审计交付在写手结束后运行显式验证，将实际 Diff 和退出码交给审计角色。返工在同一状态机串行执行。同一问题停滞或轮数到顶会等待操作者。通过的代码树必须与审计树一致才能生成本地提交。
5. 本地合入由操作者发起。`delivery.ts` 用 `merge-tree` 检查冲突，确认时核对两端 SHA、默认分支和真实索引。线性历史可快进，分叉可写双父提交。有写入冲突的未提交文件保持原样。

## 状态、记忆与恢复

- SQLite `events` 保存消息、方案、权限决定、工具证据和提交结果。消息活动按时间保存正文、思考和工具块，同一工具 ID 合并状态，累计计数保留全部工具，明细保留最近 500 条。`task_state_json` 保存当前权威任务头，`room_role_sessions` 保存 ACP 会话、角色版本和房间内覆盖。
- `memory_items` 和 FTS5 按 `workspace_id` 隔离。方案、实验、审计与结论可通过 MCP 检索，并带回原房间与原事件。中文索引使用单字和相邻双字词元，英文标识符按名称处理。
- 重启时检查遗留进程标识，未终态房间等待操作者继续。浏览器断开只影响显示，守护进程仍负责执行、审批与 Stop。

## P0 · 权限与会话恢复

- `permission-policy.ts` 默认开放本机文件、命令和宿主 MCP，硬拒显式外发与 Git 元数据覆盖。严格模式处理工作区范围、未知工具和 `workspace_tool_grants`。显式只读、隔离调查和审计保持各自权限。
- ACP 空回复伴随工具失败时，保存失败原因与可用的重试入口。暂停讨论和挂起写任务分别复用自己的角色入口。

## P1 · 文件与多模态

- `attachments.ts` 管理图片签名、房间作用域与文件写入。SQLite 事件仅保存附件元数据。`MessageMedia.tsx` 显示发送前缩略图和历史原图。
- `room-files.ts` 解析仓库与任务文件范围，拒绝越界、Git 元数据与链接。受控路径搜索与消息文件引用走相同校验。`FileBrowser.tsx` 展示源码、Markdown 和目录浏览。
- ACP `promptCapabilities.image` 决定是否发送图片内容块。缺少该能力会先向房间报告降级，再发送文字。

## P2 · 环境、审阅与运维

- `worktree-environment.ts` 验证并只读复制操作员选定的文件。局部保护清单阻止它们进入快照、审核、文件预览或提交。清理时区分可验证的环境副本和用户改动，归档脏工作树保留 Git 暂存区。
- 初始化命令通过 `workspace-setup.ts` 和 `ProcessSupervisor` 准备任务。任务状态仅记录安全摘要和退出信息。Stop 或异常重启会显示中断，继续不会自动重复初始化。
- `DiffReview.tsx` 保存按房间区分的批注草稿，`diff-review.ts` 按文件、变更侧和行号生成修订请求。已审阅提交发生变化时，控制面拒绝使用旧锚点。
- `RoomNotifications.tsx` 监听已打开的当前房间，基于后台可见性和授权调用浏览器通知。完成消息的 `durationMs` 记录 ACP 回合耗时。

## V5 · 多源 Diff 与任务解绑

- `git/diff-sources.ts` 提供三种只读对比源：房间任务 Worktree、主仓库工作目录和本地分支三点 Diff。本地分支名先经 `check-ref-format --branch` 与 `--end-of-options` 校验，Git 调用使用隔离环境变量，不经过 shell。
- 检视台收敛为「改动 Diff」「文件 Files」「状态与方案」三栏。Diff 顶部切换对比源；非任务源只读渲染，不绑定行内批注和 `reviewTaskHead`。方案卡片仅在存在草稿、已采纳方案或任务摘要时出现。
- `delivery-service.ts` 管理工作树、审计交付、Diff 源和任务解绑。`turn-runner.ts` 负责 ACP 借用、MCP 回合绑定、审批、prompt 和空回复重试。`room-runtime.ts` 保留状态机、消息路由和编排。
- 任务重置在无活跃回合时退休空闲 ACP 会话，保留房间设置、事件和记忆，并清空 Diff。现存工作树含未交付改动时拒绝解绑。任务目录缺失时，只读讨论使用主仓库 HEAD 并记录系统提示。
- 工作区 Diff 用 `git diff` 和 porcelain 状态读取未提交现场，按需追加未跟踪文件的补丁。统计和文件列表共同从补丁解析。任务审计继续使用精确 Git tree 快照。
- 房间内同一场景的并发调查共享一份只读副本。普通自动接力最多 8 轮，Stop 撤销剩余队列。文件预览只解析一次根目录，路径校验保留链接、忽略规则和 Git 元数据边界。
- Web 优先使用 `diff.updated`。写入期间前台以轻量任务 Diff 补充刷新，后台暂停 Diff 和房间列表轮询。记忆页、文件浏览器、个人资料、Leader 设置、命令面板与终端抽屉按需加载。

## V4 & V6 · 三层知识库与自主长期记忆

- `knowledge.ts` 与 `knowledge-import.ts` 维护 `global` / `workspace` / `room` 三层知识文档，按 Markdown 标题切节入库 FTS5，提供 `list_knowledge_index`、`search_memory` 与 `read_memory_section` 渐进式读取。
- `memory-profiles.ts` 将全局偏好（`<dataDir>/memory/preference.md`）与工作区事实（`<dataDir>/memory/workspaces/<workspaceId>/facts.md`）以结构化 Markdown 落盘为单一真源，每次保存或 Agent 经 `upsert_memory_entry` 写入后自动同步 FTS5，并通过 `memory.updated` / `POST /api/memory/undo` 支持一键回滚。
- `memory-context.ts` 在每轮上下文组装时有界注入个人偏好（≤ 2 KiB）与项目事实 Pinned/标题目录（≤ 2 KiB）。

## V7 · 并行群聊与工作台工具

- 房间主任务持有单写者授权。旁聊使用独立的 ACP 回合和只读场景。房间有界队列在回合结束后按序派发，消息历史按事件 ID 游标分页读取。
- 工作区 WebSocket 推送房间状态和回复活动，浏览器持有已读水位。ACP 断流静默提醒写入 `agent_silent` 事件且不中断回合。
- 终端抽屉（`terminal-service.ts`）、Checkpoint 恢复与批量清理复用房间维护门禁。终端由 `ProcessSupervisor` 监管，Checkpoint 保存双 Git tree 快照，恢复时保留分支 HEAD。

安装、启动和验收入口见 [README.md](../README.md)。协议与持久化字段以 [CONTRACTS.md](../CONTRACTS.md) 为准。
