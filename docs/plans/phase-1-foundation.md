# Phase 1 施工图 · 地基瘦身与边界立稳

返回 [当前任务列表](../../TASKS.md) · [架构总览](../architecture/OVERVIEW.md) · [现行契约](../contracts/README.md) · [产品蓝图](../vision/PRODUCT-BLUEPRINT.md)

---

## 1. 背景：为什么要先停下来打地基？

截至 2026-12-18，Straw 已能跑通真实的本地多 Agent 协作，并且**四块底层基础设施非常稳固**（无需重写）：
- 跨平台进程树监管：[packages/server/src/process/](../../packages/server/src/process)（302 行）
- ACP stdio 连接池：[packages/server/src/acp/](../../packages/server/src/acp)（1,100 行）
- Git Worktree 隔离与防脏树保护：[packages/server/src/git/](../../packages/server/src/git)（1,490 行）
- 前端虚拟滚动时间线：[packages/web/src/use-timeline-window.ts](../../packages/web/src/use-timeline-window.ts)（251 行）

但上层业务代码在快速迭代中积累了 **5 个会拖垮后续迭代的结构性问题**：
1. **旧逻辑未退场**：产品已确定改为“单主脑 Astra + 独立解说/复检 Neon”，且不再需要 V8 归档，但旧的 `phase: "neon"` 接单转交链路与 V8 归档索引仍横跨十几个文件。
2. **核心模块过度膨胀**：[room-runtime.ts](../../packages/server/src/runtime/room-runtime.ts)（2,357 行）、[store.ts](../../packages/server/src/storage/store.ts)（1,583 行，127 个方法）、[organization.ts](../../packages/server/src/runtime/organization.ts)（1,471 行）、[App.tsx](../../packages/web/src/App.tsx)（1,141 行，38 个状态/引用 Hook）、[turn-runner.ts](../../packages/server/src/runtime/turn-runner.ts)（单函数 676 行）把 8–10 种职责混在一起。
3. **依赖反向与环路**：全仓存在 **21 处循环依赖**（`shared` 14 处、`server` 4 处、`web` 3 处）及 3 处越界相对导入（`../../../shared/src/...`），修改底层极易引发连锁副作用。
4. **并发与多端隐患**：房间状态变更依赖手写乐观重读，缺少统一串行队列；业务态（已读游标、默认团队）锁在桌面浏览器 `localStorage`，前端仍存在 5.7s/4.5s 定时轮询；`semantic-worker.mjs` 在子进程直接打开第二条可写 SQLite 连接。
5. **前端平铺失序**：`packages/web/src/` 下 67 个文件 0 个子目录，18 个全局 CSS 文件混杂 `mh-` / `harness-` / `p2-` 与无前缀类名；且 `main` 分支当前挂着 76 个未提交改动。

**如果不先清理这 5 个问题**，后续叠加“自主复核、验收矩阵、极简右栏、三层记忆、外部线程、手机同步”时，每一个新需求都会继续往巨无霸文件里塞补丁，修改成本和回归风险会成倍放大。

---

## 2. 阶段目标与退出标准（Definition of Done）

完成 Phase 1 后，仓库必须同时满足以下可验证指标：
1. **代码瘦身**：V8 归档、Neon 前台接单态及死代码彻底移除，生产代码净缩减且无遗留过渡开关。
2. **结构清晰**：全仓循环依赖 **0 处**、跨包越界相对导入 **0 处**；服务端核心单文件 `< 600` 行；`packages/web/src/` 按功能域完成分目录。
3. **并发与多端就绪**：每房间变更经由串行命令队列；SQLite 恢复单写者；已读游标与默认团队迁入 SQLite；前端拔除房间/Diff 定时轮询；`transport/` 访问鉴权与 `AttentionRouter` 通知出口边界独立清晰。
4. **验证全绿**：`pnpm typecheck` 通过、`pnpm --filter @myharness/web build` 通过且主入口 `< 500 kB`、受影响的 `scripts/integration/` 专项串行全绿，且同步更新 [docs/contracts/](../contracts/README.md) 与 [docs/MILESTONES.md](../MILESTONES.md)。

### 明确不做（Phase 1 边界，防止范围蔓延）
- **不动底层稳固设施**：不重写 `process/`、`acp/`、`git/` 与 `use-timeline-window.ts`。
- **不顺手加 Phase 2+ 新功能**：本阶段不做外部 Codex 同步、不做手机端 PWA 界面、不做新记忆召回算法、不做大模型自动路由。
- **不破坏本地数据兼容性**：沿用现有数据目录、SQLite 原位迁移与内部 `@myharness/*` 包名，确保重启后旧房间与历史记录正常可读。

---

## 3. 详细子任务清单（按推荐顺序串行推进，每步独立提交）

<a id="p1-1-branch-baseline"></a>
### P1-1 · 分支收口与基线存档

- **目标**：消除 `main` 分支上的 76 个脏文件风险，建立可随时回滚的干净起点。
- **执行动作**：
  1. 从当前工作区切出独立分支（如 `feat/phase1-foundation` 或沿用并收口当前未提交改动），保持 `main` 干净。
  2. 跑通基线验证并记录结果：
     ```bash
     pnpm typecheck
     pnpm --filter @myharness/web build
     ```
- **验收**：`git status` 干净，基线提交可正常启动 `pnpm dev` 并通过类型检查与构建。

---

<a id="p1-2-pruning"></a>
### P1-2 · 大减法：删除 V8 归档、Neon 前台接单态与死代码

- **目标**：把产品已经明确放弃的旧包袱一次性卸掉，让状态机回到“单主脑 Astra + 独立解说/复检 Neon”。
- **精确删除清单**：
  1. **V8 归档链路**：
     - [http-server.ts](../../packages/server/src/transport/http-server.ts) 中 `/maintenance/archive-query` 路由（约 L340–368）及顶部裸 `DatabaseSync` 导入；`room-runtime.ts` 中的 `archiveIndexPath` 辅助方法。
     - [Memory.tsx](../../packages/web/src/Memory.tsx) 中的 `ArchiveIndexSearch` 组件（约 L463–504）。
     - [scripts/ops/import-v8-archive.ts](../../scripts/ops/import-v8-archive.ts) 及其在 `package.json` 中的 `ops:index-v8` 入口与对应测试断言。
  2. **Neon 前台接待与转交 Astra 补丁**（**重要**：保留 Neon 作为只读解说、提案复核 `MainlineReview`、独立工程复检及显式点名任务角色）：
     - [room.ts](../../packages/shared/src/room.ts)：状态机 `phase` 移除 `"neon"`；移除 `takeoverProposalId`。
     - [organization.ts](../../packages/server/src/runtime/organization.ts)：移除 `planWithNeon`、`org.phase === "neon"` 分支（约 L418、L670–695）及交付后强制切回 `phase: "neon"` 转述路径（`communicate(job, neon)`）。
     - [mcp-bridge.ts](../../packages/server/src/transport/mcp-bridge.ts) 与 [turn-runner.ts](../../packages/server/src/runtime/turn-runner.ts)：移除 `assign_astra` 工具与处理分支。
     - 清理 `canSwitchToAstra` / `takeoverProposalId` 全链路（涉及 `room-runtime.ts`、`inputs.ts`、`messages.ts`、`App.tsx`、`Dialogs.tsx`、`RoleSettings.tsx`、`RoomProgress.tsx`、`use-proposal.ts`）。
     - 旧库兼容：遇到旧房间记录中残留 `phase: "neon"` 时，仅在读取/迁移时安全归一或标记不可续跑，不再保留运行时分支。
  3. **已核实的死代码与个人硬编码**：
     - [store.ts](../../packages/server/src/storage/store.ts)：移除 0 调用方的 `knowledgeArchiveCandidates` 与仅脚本用的旧 `listEvents`（如有测试引用先切到标准查询）。
     - [http-server.ts](../../packages/server/src/transport/http-server.ts) / `room-runtime.ts` / `store.ts`：移除 0 Web 调用方的遗留 `/workspaces/:id/memory*` 路由。
     - [conversation-work.ts](../../packages/shared/src/conversation-work.ts)：移除脚本独占死分支 `explicitWorktree`。
     - [permission-policy.ts](../../packages/server/src/runtime/permission-policy.ts)：移除硬编码的个人插件名 `agy-fast_fast`（L132、L171）。
     - [DiffReview.tsx](../../packages/web/src/DiffReview.tsx) 与 [Inspector.tsx](../../packages/web/src/Inspector.tsx)：移除 `sessionStorage` 旧草稿双轨（`useDiffComments` / `legacyReview`），统一走 SQLite `diff_review_notes`。
     - [use-history-loader.ts](../../packages/web/src/use-history-loader.ts) 与 [history-worker.ts](../../packages/web/src/history-worker.ts)：移除为 5 条本地请求开 Web Worker + BroadcastChannel 的过度封装，改为直接 `AbortController` 请求。
- **验收**：`pnpm typecheck` + Web 构建 + 串行运行受影响的集成测试（`v9-collaboration`、`v9-work-plan`、`v9-single-lead`、`v9-engineering-ownership`、`astra-delegation`、`ux-multi-project-workspace`、`wave3-diff-review`、`wave3-room-search`）；同步删掉 `docs/contracts/` 和 `docs/guides/OPERATIONS.md` 中对应旧条款。

---

<a id="p1-3-break-cycles"></a>
### P1-3 · 破除 21 处循环依赖与 3 处越界导入

- **目标**：建立严格单向的模块依赖图，任何底层修改不再反咬上层。
- **具体改动**：
  1. **消除 3 处跨包越界相对导入**：
     - [store.ts](../../packages/server/src/storage/store.ts)（L6、7、22）、[organization.ts](../../packages/server/src/runtime/organization.ts)（L21）、[work-context.ts](../../packages/server/src/runtime/work-context.ts)（L1）全部改为从 `@myharness/shared` 导入（缺导出则在 `packages/shared/src/index.ts` 补齐）。
  2. **清理 `packages/shared` 内 14 处循环依赖**：
     - 严禁子模块导入 `./index.js`（`index.ts` 只做汇总导出，永远不被内部反向引用）。
     - 抽出基础 ID / 通用小类型文件（如 `primitives.ts`），切断 `roles ↔ workspace ↔ room` 与 `conversation-work ↔ mainline ↔ delegation` 环路。
  3. **清理 `packages/server` 内反向依赖**：
     - 将 `HttpError` 及公共基础错误类下沉至 `packages/server/src/errors.ts`，切断 `storage → runtime`（`attachments.ts`、`knowledge-import.ts`、`memory-profiles.ts`）。
     - 将 `worker-attribution.ts` 对 `acp/` 的类型依赖改为共享类型或由调用方注入，切断 `storage → acp`。
     - 抽出 MCP 动作类型至独立接口模块（或 `runtime/mcp-actions.ts`），切断 `runtime → transport`（`room-runtime ↔ mcp-bridge ↔ http-server`）。
     - 切断 `turn-runner ↔ workspace-setup` 与 `room-state ↔ turn-runner`。
  4. **清理 `packages/web` 内 3 处循环依赖**：
     - 切断 `ChatTimeline ↔ TimelineMessages`、`Dialogs ↔ RoleSettings`、`Dialogs ↔ WorkspaceSettings`（共享 props/helper 抽到同域小文件）。
- **验收**：用依赖分析脚本验证 `packages/{shared,server,web}/src` 循环依赖数为 **0**；`pnpm typecheck` 通过。

---

<a id="p1-4-server-split"></a>
### P1-4 · 服务端大文件按域拆分 + 每房间串行命令队列

- **目标**：拆开 5 个上帝类，并用统一的“每房间串行命令队列”替代脆弱的手动乐观重读检查。
- **拆分蓝图（目标单文件 `< 600` 行）**：
  1. **引入 `RoomCommandQueue`（`runtime/room-queue.ts`）**：
     - 按 `roomId` 串行化状态变更命令（消息入队、授权开工、条件核对收尾、补充/纠偏、停止、恢复、结束任务、团队变更），将竞态拦截收口到单点。
  2. **拆解 [room-runtime.ts](../../packages/server/src/runtime/room-runtime.ts)（2,357 行 → 4–5 个专注模块）**：
     - `room-runtime.ts`：对外薄门面 + 命令队列调度与生命周期管理。
     - `message-dispatcher.ts`：消息路由、直聊/委托/条件核对/停止/排队分发。
     - `room-lifecycle.ts`：重启恢复、进程复检、任务结束、房间归档与工作树清理。
     - `room-projection.ts`：快照组装、房间列表与 `displayState` 投影（承接服务端 ViewModel 职责）。
  3. **拆解 [store.ts](../../packages/server/src/storage/store.ts)（1,583 行 → 按域 Repository）**：
     - `store.ts`：数据库连接、事务封装与迁移入口。
     - 拆出 `workspace-store.ts`、`room-event-store.ts`、`queue-store.ts`、`memory-store.ts`、`diff-review-store.ts`（沿用现有 `task-index.ts` 拆法）。
  4. **拆解 [organization.ts](../../packages/server/src/runtime/organization.ts)（1,471 行 → 3 个清晰模块）**：
     - `direct-turn.ts`：直聊、只读调查、提案与条件核对。
     - `engineering-loop.ts`：Astra 工程主循环、验证、独立审查与发布结算。
     - `worker-orchestrator.ts`：并行子任务批次、合并冲突回收与恢复对账。
  5. **拆解 [turn-runner.ts](../../packages/server/src/runtime/turn-runner.ts)（676 行单函数 `runRoleAttempt`）**：
     - 拆清会话准备/续接、提示提交与超时看门狗、工具失败补答与退出核验 3 段。
  6. **拆解 [http-server.ts](../../packages/server/src/transport/http-server.ts)（783 行）**：
     - 按资源分路由表（`rooms / workspaces / roles / memory / delivery / maintenance`），提取统一错误与响应包装。
- **验收**：核心文件均 `< 600` 行；`pnpm typecheck` + 串行跑受影响的核心集成套件（`v9-operator-messages`、`v9-work-plan`、`v9-publication-recovery`、`wave2-worker-recovery`、`wave3-steering`、`wave3-decision`、`v7-durable-message-queue`）。

---

<a id="p1-5-mobile-ready-and-memory-groundwork"></a>
### P1-5 · 面向手机同步的 5 条地基约束 + 记忆单真相准备

- **目标**：现在只花少量改动立好边界，以后接手机端（PWA + Tailscale）无需推倒重来，同时消除 SQLite 并发写风险。
- **具体改动**：
  1. **业务状态迁出浏览器 `localStorage` → SQLite**：
     - 将房间已读游标（原 `App.tsx` 中 `myharness.rooms.read-activity`）、操作者默认团队配置（原 [preferences.ts](../../packages/web/src/preferences.ts) `myharness.team.default`）迁入 SQLite 并提供读写接口；`localStorage` 仅保留纯视口态（侧栏折叠、分栏宽度、字体阅读偏好、未发送草稿）。
  2. **服务端 ViewModel 下发**：
     - 在 `room-projection.ts` 中直接组装“主线卡片摘要（目标、阶段、有效约束、是否需要操作者决定、未决复核计数）”下发前端，逐步减少 `App.tsx` / `RoomProgress.tsx` 里的重复状态推导。
  3. **拔除定时轮询，统一为游标 WS 增量流**：
     - 移除 `App.tsx` 中 5.7s 房间列表定时轮询（复用工作区 WS 推送）与 `Inspector.tsx` 4.5s Diff 定时轮询（依赖 `diff.updated` 事件与按需刷新）。
     - WS 连接补齐基于 `afterEventId` / `stateRevision` 的断线增量补拉能力。
  4. **隔离 `transport/` 访问与鉴权薄层**：
     - 将 [http-server.ts](../../packages/server/src/transport/http-server.ts) 中硬编码的 `127.0.0.1` / `loopbackHosts` 校验抽成独立访问策略中间件（`transport/access-guard.ts`），默认维持本地零配置免登，为未来 LAN/Tailscale 配对 Token 预留标准插槽。
  5. **独立分级通知出口（`AttentionRouter`）**：
     - 将散落在 `http-server.ts:31-46` 的 `activityNotice` 抽成独立通知分类器，统一输出 `P0（需决策/阻断）`、`P1（阶段交付）`、`P2（静默进展）`。
  6. **修复记忆子进程双连接直写 SQLite 隐患**：
     - 重构 [semantic-worker.mjs](../../packages/server/src/runtime/semantic-worker.mjs)，Worker 进程不再自行打开可写 `DatabaseSync`，改为只做向量计算并返回结果，由主进程统一落库（单写者原则），同时为 Phase 4 收口三层 SQLite 记忆铺平道路。
- **验收**：刷新/多标签页同步验证已读游标与默认团队；抓包确认常态下无 5.7s/4.5s 轮询请求；跑通 `ux-room-notifications`、`ux-room-switch-browser`、`astra-recall`、`v9-team-editor-browser`。

---

<a id="p1-6-web-structure"></a>
### P1-6 · 前端 67 文件按功能分目录与样式收口

- **目标**：终结 `packages/web/src/` 67 个文件平铺与 4 套 CSS 命名混杂，让后续改 UI 和交互能精准定位。
- **目标目录树**：
  ```text
  packages/web/src/
  ├── app/          # App 壳层、全局布局与顶部/左侧导航（App.tsx、Sidebar、CommandPalette、RoomNotifications）
  ├── chat/         # 对话时间线、消息呈现、输入框与草稿（ChatTimeline、TimelineMessages、Composer、Answer、use-timeline-window、room-drafts）
  ├── stage/        # 右侧工作舞台：进展卡片、Diff 审阅、文件浏览、终端、交接卡（Inspector、RoomProgress、LiveStage、DiffReview、FileBrowser、Handoff、WorktreeDelivery）
  ├── memory/       # 记忆面板与工作经验视图（Memory、TaskNote）
  ├── settings/     # 弹窗、角色/团队配置、工作区管理（Dialogs、DialogFrame、RoleSettings、WorkspaceSettings）
  ├── shared/       # API 客户端、WS 房间 Hook、主题、本地视口偏好、通用类型（api、use-room、use-proposal、themes、preferences、types）
  └── styles/       # 主题 Token 与各模块样式（统一命名约束，逐步替换遗留 harness-/p2- 前缀）
  ```
- **结构清理**：
  - 拆解 `App.tsx`（1,141 行 → 路由/布局壳 `< 350` 行 + 独立房间工作区状态 Hook），消除 `ChatTimeline` 与 `Inspector` 之间绕道 `App.tsx` 的 React Portal 反向耦合。
- **验收**：`pnpm typecheck` 通过；`pnpm --filter @myharness/web build` 通过且主入口 `< 500 kB`；串行跑通 `v9-conversation-browser`、`astra-workbench-browser`、`astra-reading-browser`、`wave2-composer-browser`（含 `--dev` 模式）。

---

## 4. 执行纪律与文档同步

1. **小步提交**：每完成一个子任务（`P1-1` 至 `P1-6`）独立提交一次，并在 [TASKS.md](../../TASKS.md) 勾选对应进度。
2. **契约同步**：任何接口、字段、事件或目录变更落地时，同步更新 [docs/contracts/](../contracts/README.md) 对应文件与 [docs/architecture/OVERVIEW.md](../architecture/OVERVIEW.md)。
3. **阶段收尾验收**：6 项全部完成后，执行一次完整收口验收（`pnpm typecheck`、`pnpm --filter @myharness/web build` 与 `pnpm p2:accept --serial`），结果追加记录至 [docs/MILESTONES.md](../MILESTONES.md)，再开启 Phase 2 施工图编写。
