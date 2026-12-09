# WeSLey's Harness (myHarness)

myHarness 是本地 ACP 编程工作台。在房间里向 neon 说明目标，它可以回答、找角色只读调查，或组织一次独立工作树上的代码交付。

## 从消息到交付

1. 在侧栏的团队配置中选择交互主脑 neon、工程主脑 astra 和执行池。按房间设置并发上限，初始值为 10。也可为此浏览器创建的新房间保存默认团队。
2. 直接发送消息给 neon，以 `@角色` 开头可单独只读交谈。小任务由 neon 派一个执行者修改并终审。复杂任务由 astra 接收背景、目标、约束与工程偏好，自行实现或派多个实例并行修改。
3. astra 在主任务树整合子任务，运行验证命令。neon 根据真实 Diff 和退出码终审。非功能打回最多两轮，功能取舍生成带选项的决策卡。选择后沿原任务继续。
4. 在工作舞台点击执行节点，查看背景、验证输出或独立子任务 Diff。在「Diff & 交付」切换对比源、回滚 Checkpoint 或预检合入。合入默认分支需要操作者确认，行级批注绑定到审阅时的提交。

收件箱按待我拍板、执行中、待合入和空闲组织房间。默认简报流显示操作者消息、neon 回复、拍板卡与精简执行进度。房间保留图片附件、文件引用、历史分页、桌面通知和终端抽屉。neon 可根据操作者的明确偏好更新全局 `preference.md`，改动可在消息中撤销。项目事实保存在工作区对应的 `facts.md`，与知识文档一起支持中文 FTS5 检索。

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
- 关闭浏览器页面后，后台守护进程继续运行；服务异常重启后进入待确认恢复态，由操作者点击恢复后继续。

### 环境变量

| 环境变量 | 默认值 | 用途 |
| --- | --- | --- |
| `MYHARNESS_DATA_DIR` | `~/.myharness` | SQLite 数据库、记忆档案、图片附件、任务 Worktree 与归档目录 |
| `MYHARNESS_PORT` | `3210` | 守护进程回环监听端口（`0` 由系统分配） |
| `MYHARNESS_WEB_PORT` | `5173` | Vite 开发服务端口 |
| `MYHARNESS_ACP_POOL_MAX` | `6` | 显式设置时约束全局 ACP 活跃容量；缺省可按房间执行池并发数扩容 |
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
| `Cmd+.` / `Cmd+I` | 展开/收起右侧工作舞台（执行树、Diff 与交付、文件、记忆） |
| `@`（输入框） | 自动补全团队角色、仓库文件或任务 Worktree 文件路径 |
| `ArrowUp`（空输入框） | 回填上一条人类消息草稿 |
| 顶栏三档切换 | 切换聊天消息显示格式：**简报** / **时间线** / **完整** |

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
│   ├── integration/  # 独立集成回归测试（临时 Git 仓库 + 独立 SQLite + 本地 ACP 子进程）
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

- `pnpm p2:accept` 默认四并发运行完整回归，可传 `--serial` 或 `--concurrency=N`。
- `pnpm v8:accept` 定向运行三层组织闭环，`pnpm probe:acp` 对本机已认证的适配器运行探针。验收条件和环境边界见 [集成指南](scripts/integration/README.md)。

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
