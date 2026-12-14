# myHarness 研发协作规范（AGENTS.md）

## 1. 渐进式阅读顺序（按需加载，不堆上下文）
1. **动工必读**：先看 [README.md](README.md) 了解当前 Astra 工作流，改动契约/接口/状态机前读 [CONTRACTS.md](CONTRACTS.md)。
2. **按需查阅**：改服务端/前端模块边界读 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)；跑回归测试读 [scripts/integration/README.md](scripts/integration/README.md)。
3. **历史归档（默认无需读取）**：[docs/history/DESIGN-v1.md](docs/history/DESIGN-v1.md) 与 [docs/history/MILESTONES-v1-v7.md](docs/history/MILESTONES-v1-v7.md) 仅作演进存档，不再代表当前实现。

## 2. 技术栈与目录边界
- **运行时**：Node.js `>= 22.13`（已验证 `v24.10.0`），TypeScript（ESM / `NodeNext`），包管理器 `pnpm`。
- **数据库**：使用 Node 内置 `node:sqlite`（`DatabaseSync`），**禁止引入需要本地 C++ 编译的原生 addon**（如 `better-sqlite3`、`node-pty`）。
- **协议层**：统一通过 `@agentclientprotocol/sdk` 直连各 CLI 的 ACP `stdio` 服务，**禁止套壳 `acpx` CLI** 或私自为某个 CLI 编写私有文本解析器。
- **目录分层**：`packages/shared`（零 Node 依赖，跨端共享类型与纯函数）、`packages/server`（本地守护进程）、`packages/web`（React + Vite Web UI）、`scripts/probes` & `scripts/integration`（真实进程与临时仓库验证）。

## 3. 跨平台硬性红线（macOS & Windows）
1. **禁止依赖 Unix 专属能力**：禁止使用 `tmux`、`pty`、`.sh` 脚本、`which`、硬编码 `/` 路径拼接或靠 shell 管道拼装受控命令。
2. **子进程与路径**：`git` 与 ACP 子进程统一用 `node:child_process` 的 `execFile` / `spawn`（配合 `node:path` 与 `node:os` 的 `tmpdir()`）；Windows 上必须安全解析可执行入口，避免直接 spawn `.cmd` 触发 `EINVAL`。
3. **进程树清理**：统一经由 `ProcessSupervisor`——POSIX 走 `detached: true` + `process.kill(-pid)`；Windows 走 `taskkill /PID <pid> /T /F`。

## 4. 工程纪律与交付验收
1. **契约先行，拒绝静默漂移**：修改表结构、REST/WebSocket、MCP 工具或前端核心契约时，同步更新 [CONTRACTS.md](CONTRACTS.md)，并按影响面同步更新 `README.md`、`CHANGELOG.md`、`docs/ARCHITECTURE.md`、`scripts/integration/README.md` 与 `MILESTONES.md`（追加记录，保留历史）。
2. **按影响验证，禁止假造**：ACP 握手、Worktree 隔离与合并、进程强杀、中文 FTS5 搜索必须用真实子进程、临时 Git 仓库与真实 SQLite 实测。日常改动按影响范围选择最小专项，默认串行执行；已有有效结果可直接复用，主审与实现方不重复或并发压测。保留真实 Git/SQLite/ACP 与构建体积要求：
   - 涉及类型、共享契约或服务端/前端接口时运行 `pnpm typecheck`。
   - 涉及前端或发布包时运行 `pnpm --filter @myharness/web build`，主入口保持 `< 500 kB`。
   - 运行受影响的 `scripts/integration` 专项；默认串行，使用临时仓库、真实 SQLite 与必要的确定性 ACP。
   - 仅操作者明确要求全量回归，或确有跨模块发布验收需要时运行 `pnpm p2:accept`，优先使用 `--serial`。清单见 `scripts/run-integration.ts`。
3. **权限与安全边界**：未获操作者本轮明确指示前禁止擅自 `git push` / 发包或覆盖 `.git` 元数据；本地默认分支合入须经预检与操作者确认；保持 MCP 轮次令牌、进程退出核查、环境副本隔离与脏工作树归档边界。
4. **代码克制**：在独立 `feat/*` 分支开发，避免过度防御、过度抽象与遗留临时文件；调用真实模型验收时尽量使用独立测试配置目录。
