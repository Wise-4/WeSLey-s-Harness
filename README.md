# WeSLey's Harness (myHarness)

本地优先、跨平台（macOS & Windows）的多 Agent 协同编程工作台。基于标准 **ACP（Agent Client Protocol）** 直连本机订阅 CLI（Antigravity、Codex、Claude Code 等），在同一个房间内完成自由 `@` 点名讨论、并行旁聊、自主接力、独立 Git Worktree 编码、审计交付、长期活记忆与本地终端验证。

---

## 核心特性

- **统一 ACP 协议直连，零私有解析器**
  - 通过 `@agentclientprotocol/sdk` 直连 `agy acp`、`@agentclientprotocol/codex-acp`、`@agentclientprotocol/claude-agent-acp` 等 stdio 适配器。
  - 内置 ACP 进程池（热续轮、LRU 淘汰、空闲回收、每轮独立 MCP 令牌轮换、退出核查与 stderr 诊断透出）。
- **个人优先的自由多 Agent 协同**
  - 新房间默认 `full_auto` 个人直通模式：开放本机路径、命令与宿主 MCP，仅守住远端推送/发布（`git push` / 发包 / 远端写操作）与 `.git` 元数据保护底线；亦支持严格确认模式（`ask_unknown` / `auto_deny`）。
  - **写代码期间并行旁聊**：写手在任务 Worktree 编码时，同房间可随时 `@其他角色` 并发只读讨论、查代码或调研，互不打断；发给忙碌角色的消息自动进入排队队列。
  - 支持自由正文 `@` 接力、并发只读调查、房间 Leader 自主编排，以及带方案确认与独立审计的完整交付闭环。
- **独立 Git Worktree 隔离与本地交付**
  - 任务默认从 `HEAD` 拉出独立分支与 Worktree，零污染主仓库未提交改动；支持只读 `.env` 映射与一次性初始化命令。
  - 右侧检视台支持三种只读 Diff 源切换（**任务 Worktree** / **主仓库未提交改动** / **本地分支三点对比**），支持 Unified/Split 切换、行级批注续写、**Turn 级 Checkpoint 回滚**与一键清理闲置 Worktree。
  - 本地合入前执行 `git merge-tree` 预检，人工确认后执行快进或双父合并，默认绝不自动 `git push`。
- **Claude 风格时序消息流与桌面级交互**
  - 消息按真实发生顺序交错记录 `思考 → 正文 → 工具`，顶部支持 **时间线 / 精简 / 完整** 三档显示模式；实时分类统计查阅/修改/命令数量。
  - 支持 `Cmd+K` / `Ctrl+K` 全局命令面板、`Cmd+J` / `Ctrl+J` Worktree 终端抽屉（零 `node-pty` 依赖）、代码块语法高亮与一键复制、图片粘贴/拖放与 `@` 文件路径联想、后台未读红点与桌面通知。
- **三层知识库 + Agent 自主维护活记忆**
  - 基于 Node 内置 `node:sqlite` + CJK bigram FTS5（macOS / Windows 零 C++ 编译依赖），提供 `global` / `workspace` / `room` 三层作用域与 Markdown 切片导入检索。
  - Agent 可通过内置 MCP 工具自主维护 `<dataDir>/memory/preference.md`（全局个人偏好）与 `workspaces/<id>/facts.md`（项目事实），支持人类直接编辑 Markdown 与聊天流一键撤销。

---

## 快速开始

### 环境要求

- **Node.js `>= 22.13`**（已验证 `v24.10.0`，使用内置 `node:sqlite`，无需编译原生 SQLite addon）
- **pnpm**
- **Git**（需支持 `git merge-tree --write-tree` 与 `git update-ref --stdin`）
- 至少一个已认证的本机 ACP 适配器（如 `agy`、Codex 或 Claude Code）

### 安装与启动

```bash
pnpm install --frozen-lockfile
pnpm dev
```

启动后在浏览器打开终端输出的地址（默认 `http://127.0.0.1:5173`）：
- `pnpm dev` 同时启动本地守护进程（默认 `127.0.0.1:3210`）与 Vite 前端代理。
- 单独启动守护进程：`pnpm dev:server`。
- 关闭浏览器页面后，后台守护进程继续运行；服务异常重启后进入待确认恢复态，等你发「继续」再推进。

### 环境变量

| 环境变量 | 默认值 | 用途 |
| --- | --- | --- |
| `MYHARNESS_DATA_DIR` | `~/.myharness` | SQLite 数据库、记忆档案、图片附件、任务 Worktree 与归档目录 |
| `MYHARNESS_PORT` | `3210` | 守护进程回环监听端口（`0` 由系统分配） |
| `MYHARNESS_WEB_PORT` | `5173` | Vite 开发服务端口 |
| `MYHARNESS_ACP_POOL_MAX` | `6` | ACP 进程池最大常驻进程数 |
| `MYHARNESS_ACP_POOL_IDLE_MS` | `600000` | 空闲 ACP 进程回收时长（毫秒） |
| `MYHARNESS_ACP_QUIET_NOTICE_MS` | `180000` | ACP 提示期间静默无输出提醒阈值（毫秒） |
| `MYHARNESS_AGY_EXECUTABLE` | 按平台查找 `agy` / `agy.exe` | Antigravity ACP 可执行入口 |
| `MYHARNESS_CLAUDE_EXECUTABLE` | 按平台查找 `claude` / `claude.exe` | Claude CLI 可执行入口（探针用） |

---

## 常用交互与快捷键

| 快捷键 / 入口 | 功能 |
| --- | --- |
| `Cmd+K` / `Ctrl+K` | 打开全局命令面板（切房间/工作区、新建房间、开关检视台、切主题等） |
| `Cmd+J` / `Ctrl+J` | 打开/收起当前 Worktree 底部终端抽屉 |
| `Cmd+B` / `Ctrl+B` | 展开/收起左侧栏 |
| `Cmd+.` / `Cmd+I` | 展开/收起右侧检视台（Diff / Files / 状态与方案） |
| `@`（输入框） | 自动补全团队角色、仓库文件或任务 Worktree 文件路径 |
| `ArrowUp`（空输入框） | 回填上一条人类消息草稿 |
| 顶栏三档切换 | 切换聊天消息显示格式：**时间线** / **精简** / **完整** |

---

## 仓库结构

```text
.
├── packages/
│   ├── shared/   # 跨端纯 TypeScript 契约、共享路由解析器、补丁解析与 @ 识别（零 Node 依赖）
│   ├── server/   # 本地守护进程：ACP 客户端与进程池、房间状态机、SQLite/FTS5 记忆、Git Guard、内置 MCP、终端服务
│   └── web/      # React + Vite 本地 Web UI（HTTP + WebSocket）
├── scripts/
│   ├── probes/       # M0 底层探针（ACP、Git Worktree + 进程树、中文 FTS5）
│   ├── integration/  # 31 套独立集成回归测试（临时 Git 仓库 + 独立 SQLite + 本地 ACP 子进程）
│   └── run-integration.ts  # 跨平台并发集成测试运行器
└── docs/
    └── ARCHITECTURE.md     # 系统分层与核心数据流说明
```

---

## 验证与回归

```bash
pnpm typecheck
pnpm --filter @myharness/web build
pnpm p2:accept
```

- `pnpm p2:accept` 默认以 **4 并发**运行全部 31 套集成回归（覆盖 P0–P2、多源 Diff、Leader 编排、三层与自主记忆、个人模式权限与时序消息流、V7 并行旁聊/消息队列/终端/Checkpoint/批量清理）。支持 `--serial` 或 `--concurrency=N`。
- `pnpm m1:accept`、`pnpm m3:accept` 与 `pnpm probe:acp` 使用本机真实模型适配器，需先完成登录并具备可用配额。
- 当前完整实机回归在 macOS（Node.js `v24.10.0`）通过；Windows 实机回归与原生系统通知横幅仍待验证。

---

## 文档导航

| 文档 | 内容说明 |
| --- | --- |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 架构分层、消息到交付数据流、记忆与运行时隔离设计 |
| [CONTRACTS.md](CONTRACTS.md) | 领域类型、SQLite 表结构、REST/WebSocket/MCP 协议硬契约 |
| [DESIGN.md](DESIGN.md) | 产品初始定位与 v1.0 核心架构设计蓝图 |
| [MILESTONES.md](MILESTONES.md) | M0–M4、P0–P2、UX V1–V4 与 V5–V7 完整里程碑与实测记录 |
| [CHANGELOG.md](CHANGELOG.md) | 按版本整理的功能演进与变更摘要 |
| [AGENTS.md](AGENTS.md) | 进入本仓库开发的工程纪律、技术栈与跨平台红线 |
| [scripts/integration/README.md](scripts/integration/README.md) | 集成测试体系、定向回归命令与真机验收指南 |
| [scripts/probes/README.md](scripts/probes/README.md) | M0 底层探针使用说明 |
