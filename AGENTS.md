# myHarness 研发协作规范（AGENTS.md）

所有进入本仓库开发的 Agent 必须先阅读 `DESIGN.md`、`CONTRACTS.md` 与 `MILESTONES.md`，并严格遵守以下铁律。

## 1. 技术栈与目录边界
- **运行时**：Node.js `>= 22.13`（本机已验证 `v24.10.0`），TypeScript（ESM / `NodeNext`），包管理器 `pnpm`。
- **数据库**：优先使用 Node 内置 `node:sqlite`（`DatabaseSync`），**禁止引入需要本地 C++ 编译的原生 addon**（如 `better-sqlite3`），保证 macOS 与 Windows 零编译依赖直跑。
- **协议层**：统一通过 `@agentclientprotocol/sdk` 直连各 CLI 的 ACP `stdio` 服务，**禁止套壳 `acpx` CLI**，禁止私自为某个 CLI 另写私有文本解析器。
- **目录分层**：
  - `packages/shared`：纯类型定义与跨端共享工具（零 Node 专属依赖，浏览器可安全引用）。
  - `packages/server`：本地守护服务（ACP Client、房间状态机、SQLite 记忆引擎、Git Guard、跨平台进程清理、内置 MCP）。
  - `packages/web`：本地 Web UI（React + Vite，仅通过 HTTP/WebSocket 与 `server` 通信）。
  - `scripts/probes`：M0 底层能力探路脚本。
  - `scripts/integration`：使用本地 ACP 子进程、临时仓库与独立 SQLite 的集成测试。真实适配器验收入口见该目录的 `README.md`。

## 2. 跨平台硬性红线（macOS & Windows）
1. **禁止依赖 Unix 专属能力**：禁止使用 `tmux`、`pty`、`.sh` 脚本、`which`、硬编码 `/` 路径拼接或 shell 管道拼装命令。
2. **子进程与路径**：所有 `git` 与 ACP 子进程统一用 `node:child_process` 的 `execFile` / `spawn`（配合 `node:path` 与 `node:os` 的 `tmpdir()`）；Windows 上必须安全解析可执行文件入口，避免直接 spawn `.cmd` 批处理触发 `EINVAL`。
3. **进程树清理**：必须通过 `ProcessSupervisor` 分流实现——POSIX 走 `detached: true` + `process.kill(-pid)`；Windows 走 `taskkill /PID <pid> /T /F`（或 Job Object）。

## 3. 工程纪律与防返工原则
1. **一次只打一个 Milestone**：严格按 `MILESTONES.md` 顺序推进，当前 Milestone 验收命令未全绿之前，**禁止提前编写后续 Milestone 的功能或 UI**。
2. **契约优先**：若实现中发现必须修改表结构、WebSocket 事件或 ACP 适配接口，必须先同步更新 `CONTRACTS.md` 并说明变更原因，禁止静默漂移。
3. **禁止假造验证**：涉及 ACP 握手、Git worktree 隔离、进程强杀、中文 FTS5 搜索的逻辑，必须用本机真实进程/临时 Git 仓库/真实 SQLite 实测验证，禁止仅靠 Mock 通过就宣称完成。
4. **分支与提交纪律**：每个 Milestone 在独立 `feat/<milestone>` 分支开发；改动保持简洁克制，无死代码、无过度抽象、无遗留临时文件。
5. **验收后更新进度**：完成验收后在 `MILESTONES.md` 勾选对应条目，汇报时固定给出：改动文件清单、实测命令与输出、已知未覆盖边界（例如尚待 Windows 实机验证项）。

## 4. 回归与文档同步

- 收口验收运行 `pnpm typecheck`、`pnpm --filter @myharness/web build` 与 `pnpm p2:accept`。`p2:accept` 默认 4 并发运行 `scripts/run-integration.ts` 中的全部保留能力和 V8 三层组织回归。
- 日常开发用独立数据目录和本地 ACP 测试进程。真实适配器验收尽量复用符合用例的会话或使用独立的测试配置目录，减少日常 Codex Recents 中的测试会话。
- 复用现有权限门禁与共享消息解析器。Git 交付须经操作者确认。保持 MCP 轮次令牌、进程退出核查、环境文件隔离、默认分支 SHA 复核和脏工作树归档边界。
- 改动功能或契约时同步维护 `README.md`、`CHANGELOG.md`、`CONTRACTS.md`、`docs/ARCHITECTURE.md` 与 `scripts/integration/README.md`。更新 `MILESTONES.md` 时保留已有验收记录并追加结果。
