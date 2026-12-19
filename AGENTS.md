# Straw 研发协作规范（AGENTS.md）

> **给所有参与开发的 Agent**：先按第 1 节路由只读与当前任务直接相关的 1–2 份文档，严禁一次堆入全仓文档；严格区分「现行实现（As-Is）」与「待施工计划（Target）」。

## 1. 渐进式阅读路由（按需加载）

| 你当前要做的事 | 先读这 1–2 份文档 |
| --- | --- |
| 了解眼下在做什么、接手具体任务 | [TASKS.md](TASKS.md) → 对应施工图（当前为 [docs/plans/phase-1-foundation.md](docs/plans/phase-1-foundation.md)） |
| 判断某项设计是否符合产品理念与取舍边界 | [docs/vision/PRODUCT-BLUEPRINT.md](docs/vision/PRODUCT-BLUEPRINT.md)（优先只读顶部「一页读懂」与「附录 B」） |
| 查源码入口、分层边界与架构红线 | [docs/architecture/OVERVIEW.md](docs/architecture/OVERVIEW.md) |
| 修改 HTTP/WS、MCP、状态机、ACP/Git 或表结构 | [docs/contracts/README.md](docs/contracts/README.md)（按域只读对应的 1 份分册契约） |
| 查记忆与检索机制、运维配置或回归脚本 | [docs/architecture/MEMORY-RETRIEVAL.md](docs/architecture/MEMORY-RETRIEVAL.md) · [docs/guides/OPERATIONS.md](docs/guides/OPERATIONS.md) · [scripts/integration/README.md](scripts/integration/README.md) |
| 历史归档（**默认无需读取**） | [docs/history/README.md](docs/history/README.md) |

## 2. 技术栈与目录边界

- **运行时**：Node.js `>= 22.13`（已验证 `v24.10.0`），TypeScript（ESM / `NodeNext`），包管理器 `pnpm`。
- **数据库**：使用 Node 内置 `node:sqlite`（`DatabaseSync`），**禁止引入需要本地 C++ 编译的原生 addon**（如 `better-sqlite3`、`node-pty`）。
- **协议层**：统一通过 `@agentclientprotocol/sdk` 直连各 CLI 的 ACP `stdio` 服务，**禁止套壳 `acpx` CLI** 或私自为某个 CLI 编写私有文本解析器。
- **目录分层**：`packages/shared`（零 Node 依赖，跨端共享类型与纯函数）、`packages/server`（本地守护进程）、`packages/web`（React + Vite Web UI）、`scripts/probes` & `scripts/integration`（真实进程与临时仓库验证）。

## 3. 跨平台硬性红线（macOS & Windows）

1. **禁止依赖 Unix 专属能力**：禁止使用 `tmux`、`pty`、`.sh` 脚本、`which`、硬编码 `/` 路径拼接或靠 shell 管道拼装受控命令。
2. **子进程与路径**：`git` 与 ACP 子进程统一用 `node:child_process` 的 `execFile` / `spawn`（配合 `node:path` 与 `node:os` 的 `tmpdir()`）；Windows 上必须安全解析可执行入口，避免直接 spawn `.cmd` 触发 `EINVAL`。
3. **进程树清理**：统一经由 `ProcessSupervisor`——POSIX 走 `detached: true` + `process.kill(-pid)`；Windows 走 `taskkill /PID <pid> /T /F`。

## 4. 架构护栏（自 Phase 1 起硬性约束）

1. **单主脑职责分工**：**Astra** 是唯一工程主脑与方案/交付负责人；**Neon / Gemini 系列**只负责只读解说、方案独立补充/挑刺与工程质量复检（不再作为前台接待或任务主权方）。
2. **严格单向依赖，零循环依赖**：跨包只经 `@myharness/shared` 导入，禁止越界相对导入；服务端严格遵循 `transport → runtime → {storage, acp, git, process}`；`packages/shared` 子模块禁止反向导入 `index.ts`。核心业务单文件目标 `< 600` 行。
3. **单写者与串行命令队列**：守护进程主连接为 SQLite 唯一写者（禁止子进程/Worker 另开可写连接）；同房间状态变更经由每房间串行命令队列收敛。
4. **面向手机同步的 5 条边界**：业务态（已读游标、默认团队、待决状态）存服务端 SQLite 而非 `localStorage`；由服务端下发主线 ViewModel；用游标 WS 替代定时轮询；保持 `transport/` 访问鉴权中间件与通知分级出口独立。
5. **保护稳固地基**：`server/src/process/`、`server/src/acp/`、`server/src/git/` 与 `web/src/chat/use-timeline-window.ts` 已经过大量真实进程验证，非明确缺陷禁止推倒重写。

## 5. 工程纪律、验收与安全边界

1. **契约先行，拒绝静默漂移**：修改表结构、REST/WebSocket、MCP 工具或状态机契约时，同步更新 [docs/contracts/](docs/contracts/README.md) 对应分册，并按影响面同步更新 `TASKS.md`、`README.md`、`CHANGELOG.md`、`docs/architecture/OVERVIEW.md`、`docs/guides/OPERATIONS.md`、`scripts/integration/README.md` 与 `docs/MILESTONES.md`（追加记录，保留历史）。
2. **按影响验证，禁止假造**：ACP 握手、Worktree 隔离与合并、进程强杀、中文 FTS5 搜索必须用真实子进程、临时 Git 仓库与真实 SQLite 实测。日常改动按影响范围选择最小专项，默认串行执行；已有有效结果可直接复用，主审与实现方不重复或并发压测：
   - 涉及类型、共享契约或服务端/前端接口时运行 `pnpm typecheck`。
   - 涉及前端或发布包时运行 `pnpm --filter @myharness/web build`，主入口保持 `< 500 kB`。
   - 运行受影响的 `scripts/integration` 专项；默认串行，使用临时仓库、真实 SQLite 与必要的确定性 ACP。
   - 仅操作者明确要求全量回归，或确有跨模块发布验收需要时运行 `pnpm p2:accept`，优先使用 `--serial`。清单见 [scripts/run-integration.ts](scripts/run-integration.ts)。
3. **权限与安全边界**：未获操作者本轮明确指示前禁止擅自 `git push` / 发包或覆盖 `.git` 元数据；本地默认分支合入须经预检与操作者确认；保持 MCP 轮次令牌、进程退出核查、环境副本隔离与脏工作树归档边界。
4. **代码克制**：在独立 `feat/*` 分支开发，避免过度防御、过度抽象与遗留临时文件；调用真实模型验收时尽量使用独立测试配置目录。
