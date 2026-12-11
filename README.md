# WeSLey's Harness (myHarness)

本地优先、跨平台（macOS & Windows）的多 Agent 协同编程工作台。基于标准 **ACP（Agent Client Protocol）** 直连本机订阅 CLI（Antigravity、Codex、Claude Code 等），以极简的三层组织模型（`你 ↔ neon → astra → subagents`）完成讨论、并行开发、独立 Worktree 验证与本地交付。

---

## 快速开始

- **环境要求**：Node.js `>= 22.13`（内置 `node:sqlite`，零 C++ 编译依赖）、`pnpm`、`Git`（支持 `merge-tree --write-tree` / `update-ref --stdin`），以及至少一个已登录的本机 ACP 适配器。

```bash
pnpm install --frozen-lockfile
pnpm dev
```

打开终端输出的地址（默认 `http://127.0.0.1:5173`，守护进程监听 `127.0.0.1:3210`；单启后端用 `pnpm dev:server`）。关闭浏览器后守护进程继续在后台运行；服务重启后保留待拍板卡，运行中任务等待显式恢复。

| 环境变量 | 默认值 | 用途 |
| --- | --- | --- |
| `MYHARNESS_DATA_DIR` | `~/.myharness` | SQLite、记忆档案、图片附件、Worktree 与归档 |
| `MYHARNESS_PORT` | `3210` | 守护进程端口（`0` 由系统分配） |
| `MYHARNESS_WEB_PORT` | `5173` | Vite 前端端口 |
| `MYHARNESS_ACP_POOL_MAX` | `6` | 显式设置时限制全局 ACP 活跃数；缺省随房间并发上限扩容 |
| `MYHARNESS_ACP_POOL_IDLE_MS` | `600000` | 空闲 ACP 进程回收时长（毫秒） |
| `MYHARNESS_ACP_QUIET_NOTICE_MS` | `180000` | ACP 静默无输出提醒阈值（毫秒） |
| `MYHARNESS_ACP_TURN_IDLE_TIMEOUT_MS` | `600000` | 取得槽位后的空闲时限（10 分钟）。有效输出与工具进度续期，工具执行中暂停空闲计时 |
| `MYHARNESS_ACP_TURN_TIMEOUT_MS` | `14400000` | 握手、配置与生成共用的总上限（4 小时）。已有显式配置继续生效 |
| `MYHARNESS_AGY_EXECUTABLE` / `MYHARNESS_CLAUDE_EXECUTABLE` | 按平台查找 | 覆盖本机 CLI 启动入口 |

---

## 试用 Astra 主控（V9）

在本分支运行 `pnpm dev:v9`，打开 http://127.0.0.1:5189 。默认使用独立目录 `~/.myharness-v9-dev`、daemon 端口 3219；首次启动需在设置里注册角色、工作区和团队。端口或目录可用 `MYHARNESS_WEB_PORT`、`MYHARNESS_PORT`、`MYHARNESS_DATA_DIR` 指定。角色或历史不会从 stable 自动复制。

照常在工作区的会话里交代背景。Neon 接待并转交原件，Astra 可直接交付有依据的诊断或实验，也可先记提案。对当前提案说 `go` 后，Astra 接手派工和工程接受；点名 `@astra` 会在注册项目目录开启独立对话，不打断工程主回合。你要求修改时，改动直接留在这个项目；只要求分析或先给方案时，角色按该范围工作。已有的进度舞台和完整时间线仍可查过程；简报显示结论及证据。独立审查者可标记未测项；Neon 暂时不可用时仍可读 Astra 已接受的结果。

V9 输入框显示当前消息会发给谁。把 `@astra` 放在开头、单独一行，或第一行背景的末尾再换行提问，都可进入 Astra 直聊。此后直接输入即可；要改收件人可重新点名，或在输入框切回团队。顶栏和侧栏显示这条对话的实际状态：角色正在回复、可继续对话、或对话中断。旧的组织任务若已暂停，可展开「后台主任务」单独恢复。若写入中断且结果不明，「核对 @astra 的中断现场」检查当前目录，不自动把上一条写操作再执行一次。新的直聊指令仍可直接编辑。

需要 Astra 派工并组织独立审查时，在空闲房间填好要求，点「交给 Astra 执行」。如果要延续已有分支，先将该分支检出的 Git worktree 目录添加为工作区，再在该工作区建房。委托以这个目录的提交为起点，产出保存在 myHarness 的任务树，验收后可预检是否合入该工作区登记的分支。

只读工具被拒并不等于整项任务必须暂停。符合条件时，系统会让原角色在同一 ACP 会话基于已有材料补答一次，并标明未验证之处。主动停止、登录失败以及可能已产生写入或派工的回合不会自动重放。

普通 `pnpm dev` 保留 V8 默认值。环境开关只影响新波次，切回 V8 后由同一兼容 daemon 恢复已开始的 V9 工作。不要用旧二进制打开尚有未结 V9 工作的试用目录。[消息、恢复和存储契约](CONTRACTS.md#v9-增量契约) · [设计与验收案例](docs/ASTRA-CORE-REFACTOR.md)。

## 核心工作流（V8 三层组织 + 三栏工作台）

1. **团队零负担配置**：在侧栏配置交互主脑 `neon`、工程主脑 `astra` 与并发上限（默认 `10`）。执行池留空时自动向 `astra`（与 `neon` 小任务）开放全量已注册角色。Astra 根据模型、能力和成本标签、当前工程偏好、近期实绩及经验笔记选人；也可勾选子集限定范围，并为本浏览器新房间保存默认团队。
2. **自然入口与授权边界**：直接发消息默认找 `neon`，以 `@角色` 开头进入单角色直聊；两者均在主仓库拥有完整本地命令与编辑能力。当本轮消息明确要求推送/发布（如「把当前内容 push 到 GitHub」）时，仅向该回合开放对应外发操作；未获授权仍拦截擅自推送与直接篡改 `.git` 元数据。
3. **三层执行与双关质量治理**：
   - **小任务短路**：`neon` 可直接派单给单个执行者并终审；
   - **复杂工程任务**：`neon` 只给 `astra` 传递背景、目标、约束与工程偏好；`astra` 自主决定亲自实现或派多个实例（支持同角色并发）在独立子 Worktree 并行修改，负责合并冲突与真实回归验证；
   - **分歧裁决**：`neon` 依据真实 Diff 与验证退出码终审——非功能问题（Clean Code / 性能 / 最小修复）直接打回 `astra`（最多 2 轮熔断），功能性取舍生成带选项的拍板卡交由你决策。
4. **三栏工作台**：
   - **左栏**：Linear 风格状态收件箱（`待我拍板` / `执行中` / `待合入` / `空闲`）与未读水位；
   - **中栏**：默认极简简报流（突出你的消息、`neon` 回复、拍板卡与偏好撤销），顶栏可切 **简报 / 时间线 / 完整**；
   - **右栏**：活体工作舞台——在「Diff & 交付」点击 纵向执行树的节点查看派单目标、完整回复和分页历史、验证输出、独立子任务 Diff、多源 Diff、Checkpoint 回滚与安全本地合入；「文件」支持主仓库/任务工作区切换、实时搜索、复制路径与全高预览；「记忆」内置全局 `preference.md`（由 `neon` 沉淀、可撤销）与项目 `facts.md`（SQLite FTS5 中文检索）。

切换房间会恢复草稿和阅读位置。完成、异常或待拍板的后台房间可从提醒直接打开。顶栏可分别控制桌面通知和声音。忙碌时排队的消息保存在 SQLite，重启后可从原房间查看、取消和继续处理。角色会话无法加载时，可在该角色的房间设置中选择「重置」。重启后若房间提示旧 PID 仍存活，可重新核对进程。确认号码已被其他进程占用时，点「人工核对并解绑」并在弹窗确认；操作会记入房间时间线。

在执行树点选实例，再切换「当前任务 / 本房间全部」，可回看该角色的回复、公开工具记录和验证结果。在对话右侧打开「对话目录」，点选提问、拍板或异常可跨页定位。输入框中键入 `1. `、`- ` 或 `* ` 开始列表，回车续项、Tab / Shift+Tab 改变层级、空项回车退出。普通段落回车发送，Cmd/Ctrl+Enter 可在列表中直接发送。工具栏的「Markdown 源码」可直接编辑标记。

同一数据目录换端口后，重新打开原房间即可查看各子任务的状态。点击继续，守护进程核对已有 Git 产出，沿用中断实例的工作树。在「角色管理」中可以设置能力与成本标签，查看该工作区的实绩、编辑或清空经验。

### 长任务和历史房间

- 执行中选择「立即纠偏」，可带上新要求、图片和文件引用，在原任务树继续。选择「排在当前轮后」会保留当前执行。空闲或总时限触发后，可先查看已保留的改动，再点继续。
- 拍板时可以直接点选项，也可以填写补充说明后点选项，或提交纯自定义答复。达到返工上限时，授权继续修改有单独的选项。
- 在任务 Diff 的行上保存批注。当前版本通过验收后可一键交办，整改在同一任务分支完成，代理可在终审前提交局部改动。重新打开批注可对照代码，逐条核销。
- 新波次按主仓配置准备环境文件。子工作树从主任务树复制这些文件并执行工作区初始化，每个实例使用自己的依赖文件。工作区和暂存区有待处理的修改时，恢复会保留现场。
- 侧栏房间菜单提供归档和恢复。搜索覆盖同工作区的房名和历史消息，也能定位到归档房间中的原文。在归档房间可查看历史消息和 Diff 批注，点击「恢复房间」后即可继续发消息或交办整改。
- V8 同房间跨波次复用 Astra 的工作目录。支持 ACP `loadSession` 的适配器可续接 Astra 和 Neon 各自的主对话。终审使用独立的只读快照会话。想开新对话时，在角色的「会话设置」中重置。

| 快捷键 | 功能 |
| --- | --- |
| `Cmd+K` / `Ctrl+K` | 全局命令面板 |
| `Cmd+J` / `Ctrl+J` | 当前 Worktree 底部终端抽屉 |
| `Cmd+B` / `Ctrl+B` | 展开/收起左侧栏 |
| `Cmd+.` / `Cmd+I` | 展开/收起右侧工作舞台 |
| `@` / `ArrowUp` | 补全角色或文件路径 / 空输入框回填上一条草稿 |

---

## 仓库结构与验证

```text
packages/shared   # 跨端纯 TypeScript 类型、路由、点名与补丁解析（零 Node 依赖）
packages/server   # 本地守护进程：ACP 进程池、三层组织状态机、Git Guard、SQLite/FTS5、内置 MCP、终端
packages/web      # React + Vite 三栏工作台（HTTP + WebSocket）
scripts/          # M0 底层探针（probes/）与 38 套 4 并发集成测试（integration/ + run-integration.ts）
docs/             # 系统架构说明（ARCHITECTURE.md）与历史归档（history/）
```

```bash
pnpm typecheck
pnpm --filter @myharness/web build
pnpm p2:accept        # 需本机 Chrome 或 pnpm exec playwright install chromium。 默认 4 并发运行 38 套全量回归；支持 --serial / --concurrency=N
pnpm v8:accept        # 定向运行 V8 三层组织全场景闭环
```

---

## 文档导航（渐进式阅读）

| 层级 | 文档 | 什么时候读 |
| --- | --- | --- |
| **L0 入口** | [AGENTS.md](AGENTS.md) | 进仓开发前必读：技术栈、跨平台红线与开发纪律 |
| **L0 契约** | [CONTRACTS.md](CONTRACTS.md) | 改动接口、MCP 动作、状态机或表结构时必读（唯一事实契约） |
| **L1 专题** | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 理解分层架构、模块所有权与进程/数据生命周期时读 |
| **L1 验收** | [scripts/integration/README.md](scripts/integration/README.md) · [scripts/probes/README.md](scripts/probes/README.md) | 跑定向回归、真机 ACP 探针或排查环境边界时读 |
| **L2 演进** | [MILESTONES.md](MILESTONES.md) · [CHANGELOG.md](CHANGELOG.md) | 查看当前 V8 验收状态与版本变更摘要时读 |
| **L2 归档** | [docs/history/DESIGN-v1.md](docs/history/DESIGN-v1.md) · [docs/history/MILESTONES-v1-v7.md](docs/history/MILESTONES-v1-v7.md) | 仅追溯 v1.0 初始蓝图与 M0–V7 历史验收记录时翻阅 |
