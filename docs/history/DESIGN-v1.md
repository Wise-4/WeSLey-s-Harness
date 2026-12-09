# myHarness 产品与架构设计方案（v1.0 初始蓝图）

> **归档说明**：本文档为 v1.0 初始设计蓝图的历史存档，其中旧版 Plan 采纳、自然牵头与实验沙箱设计已在 V8 移除。当前有效设计与规范请直接查阅 [README.md](../../README.md)、[ARCHITECTURE.md](../ARCHITECTURE.md) 与 [CONTRACTS.md](../../CONTRACTS.md)。

> **一句话定位**：基于本地订阅 CLI 与标准 **ACP（Agent Client Protocol）** 的跨平台多 Agent 协作工作台。核心目标是**干掉你在多个终端窗口间当“人肉剪贴板”（搬运方案、贴 Diff、传审计意见）的负担**——在同一个聊天房间（Room）里自由 `@点名` 拥有独立人设的多个 Agent，随时插话、拍板、接管，也能一句话授权指挥官牵头完成开发与审计闭环。

---

## 1. 核心设计原则（已对齐）

1. **体验优先于炫技**：围绕一次真实研发交付闭环（查因/出方案 → 拍板或直接开工 → 编码实现 → 独立审计 → 本地提交与简洁汇总）消灭重复解释与复制粘贴，不堆砌僵化流程。
2. **自然说话即编排**：不设死板的“Battle 按钮”或固定阶段开关；谁干活、怎么配合、直接开工还是先出方案，全部顺着你当次 `@点名` 的话术发生。
3. **全量统一 ACP + 跨平台就绪**：底层统一通过官方 `@agentclientprotocol/sdk` 对接各家 CLI 的 ACP 服务（不写多套私有 CLI 解析器，也不依赖 `tmux`/`pty`/Bash 脚本），从第一天兼容 **macOS 与 Windows**，后续新 Agent 即插即用。
4. **控制面持有真相**：聊天历史只是讨论过程；**当前批准的方案版本、有效授权边界、真实代码改动（Git Diff）与测试结果**由本地服务端状态机集中持有，任何角色中途换模型、压缩上下文或重启都不会跑偏。

---

## 2. 核心使用场景与交互契约（人话版）

### 2.1 自由点名与两种开工入口
在同一个项目房间内，你可以像在团队群里说话一样调度不同人设的 Agent（例如 `@neon` 负责理解与统筹，`@astra` 负责后端实现，`@claude` 负责挑刺与代码审计）：
- **单点调查**：`"@AA 查一下这个接口为什么变慢"` → 只有 `AA` 去读代码找原因。
- **点名复核**：`"@BB 看看 AA 的证据靠不靠谱，有没有漏掉边界"` → `BB` 直接对着 `AA` 的结论挑漏洞。
- **盲评双开**：`"@AA @BB 各自先独立看一遍原因"` → 两人首轮互不可见、各自查完摆出证据，避免后发言者顺从附和。
- **授权牵头**：`"@AA 你拉着 BB 把方案定清楚，能验证的自己验证，最后把建议和需要我拿主意的事汇总给我"` → `AA` 作为本轮牵头人组织讨论并收敛结论。
- **小需求直接开工（免强走方案审批）**：如果你直接说 *"@CC 把导出空表报错修掉，补个测试"*，**这句话本身就是开工授权**，`CC` 直接在任务分支上动手改并跑测试；只有查到必须改动既有外部接口行为时才回来问你。

### 2.2 讨论期“临时副本做实验”（不动正式代码）
- 讨论阶段绝不碰你手头正在改的文件，也不污染项目目录。
- 当讨论角色（如 `BB`）怀疑“项目里某个现成函数就能直接用”或想复现报错时，**无需干猜也不用每步请示你**：系统自动为它分配一个用完即焚的临时 `git worktree` 副本跑小测试，带着真实运行结果回来向你汇报；正式修改任务分支代码必须等你的开工授权。

### 2.3 一键拍板与版本化方案卡（零剪贴板）
- 复杂任务讨论出满意方案后，直接点气泡下方的 **`[采纳为当前方案]`**，或顺口发一句：`"按 @AA 的方案做，但保留旧接口兼容，@CC 去改，改完 @DD 检查"`。
- 系统自动把你的决定与补充硬约束合成为带版本号的置顶方案卡（如 **`Plan v1`**；中途改主意则生成 **`Plan v2`** 并使旧版失效）。后续 `CC` 开发、`DD` 审计全部由系统自动注入最新方案卡，无需复制粘贴。

### 2.4 写代码期间的并行对话与精准暂停
- 写手正在编码时，可以点名其他空闲角色发起只读讨论。旁聊使用独立只读场景，并行输出，写手保留工作树和授权。
- 发给忙碌角色的后续消息进入队列，角色可用后按顺序派发。操作者可取消单条或清空队列。
- 只有点击 Stop、明确说「停止写手」或发起显式复核中断，才暂停写手并保留现场。显式复核默认等待操作者说「继续」。明确授权自动续写时按复核结果继续。

### 2.5 开发、审计返工、本地交付与自治边界
- **干净的默认起点**：每个正式开发任务默认从你发起任务时所在分支的**最新一次提交（HEAD commit）**创建独立任务分支（如 `feat/<task>`）与独立 `git worktree` 工作目录，**绝不混入你主目录里手头还没提交的修改与新建文件**；只有你明确交代 *“接着我手上的改动做”* 时，才把你已保存的未提交改动一并带入。
- **内部漏项自动闭环**：你同意方案或下达开工指令后，`CC` 改完交由 `DD` 检查。如果 `DD` 发现 `CC` 漏掉了既定要求（例如漏了某种旧输入兼容测试），**`DD` 直接叫 `CC` 补好并重查通过后再向你汇报**。
- **默认本地交付**：`DD` 检查通过后，由 `CC` 顺手将验过的版本在任务分支上**做一次本地 `git commit`**；最后向你简洁汇报**改了什么、跑了哪些测试、分支名和本地 commit 号**。默认**不开 MR、不自动合并**，等你明确交代再操作。
- **方案确认、暂停与工具权限**：
  1. **方案**：牵头交付默认先确认方案。同一条任务指令中说「可放权」，或在待确认方案时回复「可放权」，可让本次方案自动采纳。明确的禁止事项仍是硬约束。直接开工继续走原有入口。
  2. **原地打转熔断**：超过单次任务最大轮数上限（默认 5 轮），或**连续 2 轮卡在同一个审计/测试报错拿不出新进展**时暂停并汇报现场。
  3. **工具权限**：有授权的任务内常规编辑和验证由控制面放行。跨出任务目录、重型依赖安装、大块删除、Git 推送或向外提交 MR 等请求直接拦截，并把结果记入房间。符合边界的未知工具默认首次确认，可保存工作区信任，也可将房间设为自动拒绝未知工具。

### 2.6 全局角色复用、手动切模型与断线/重启行为
- **角色全局配一次，记忆按项目隔离**：常用角色（名字、绑定 Agent、模型、`effort` 思考深度、`速度档位`、固定人设 Prompt）全局配置一次，换任何新项目都能直接 `@同一个名字` 干活；但翻查历史记忆时严格限定在当前项目内，绝不串台。
- **额度用完不自作主张**：某模型订阅额度用满或故障时，**不自动偷偷切模型**，先停下告诉你做到哪一步，**等你手动点选切换模型**；聊天中途临时换的模型**仅对当前这条聊天生效**，下次新开聊天仍沿用角色设置里的默认值。
- **关网页 vs 电脑意外重启**：
  - **只关掉浏览器网页**：本地守护进程**继续在后台把你交代的事干完**，下次打开网页直接续接进度（遇到需要拍板的事就留在群里等你）。
  - **电脑意外重启 / 进程异常中断**：再次打开应用时**不自动续跑**，先核对现场并汇报*“上次停在哪一步（改了哪几个文件、测试是否拿到结果）”*，**等你说一句“继续”再往下跑**。

---

## 3. 总体架构

采用 **`Node.js/TypeScript 本地守护服务 + 本地 Web UI`** 分离架构（前后端通过 HTTP + WebSocket 通信，浏览器关闭后台不中断；Mac / Windows 直接运行，后续可随时套一层轻量 Tauri 或 Electron 桌面壳）：

```mermaid
flowchart TB
    UI["本地 Web UI (群聊流 / @点名 / 一键采纳 / 实时 Diff / 全局 Stop / 本聊天临时切模)"]

    subgraph Server["myHarness Local Daemon (TypeScript / Node.js, macOS & Windows)"]
        Scheduler["Room Scheduler & Baton State Machine (单写者锁 / mandate_epoch / 精准暂停 / 重启恢复待确认)"]
        RoleReg["Global Role Registry (Agent / Model / Effort / Speed / Prompt / profile_version)"]
        MemEngine["Memory Engine (SQLite 事件流 + Pinned TaskState + FTS5 trigram 中文检索)"]
        GitGuard["Workspace & Git Guard (HEAD 干净任务 Worktree / 临时实验 Worktree / 无损影子快照 / 验完 Commit)"]
        ProcSup["Cross-Platform Process Supervisor (POSIX -pid / Windows taskkill & Job Object)"]
        LocalMCP["Built-in MCP Server (非阻塞交棒 propose_handoff / 项目记忆检索 / 隔离实验)"]
    end

    subgraph ACPLayer["统一标准协议层 (@agentclientprotocol/sdk)"]
        ACPClient["ACP Stdio Client + Capability Normalizer (握手能力归一化与降级兜底)"]
    end

    subgraph Agents["本机订阅 CLI 的 ACP 进程池"]
        AGY["Antigravity CLI (原生 agy acp)"]
        Claude["Claude Code (@agentclientprotocol/claude-agent-acp)"]
        Codex["Codex CLI (@agentclientprotocol/codex-acp)"]
        Future["其他 ACP Registry Agent (OpenCode / Gemini CLI / Goose 等)"]
    end

    UI <-->|WebSocket / HTTP| Scheduler
    Scheduler --> RoleReg
    Scheduler --> MemEngine
    Scheduler --> GitGuard
    Scheduler --> ProcSup
    LocalMCP <--> Scheduler
    Scheduler --> ACPClient
    ACPClient <-->|stdio JSON-RPC 2.0| AGY
    ACPClient <-->|stdio JSON-RPC 2.0| Claude
    ACPClient <-->|stdio JSON-RPC 2.0| Codex
    ACPClient <-->|stdio JSON-RPC 2.0| Future
    AGY -.->|按需调用内置工具| LocalMCP
    Claude -.->|按需调用内置工具| LocalMCP
    Codex -.->|按需调用内置工具| LocalMCP
```

---

## 4. 三大核心技术模块设计

### 4.1 统一 ACP 接入、完整角色配置与非阻塞交棒

#### 角色配置结构（`RoleProfile`）
```ts
interface RoleProfile {
  id: string;                       // 全局唯一标识，如 "astra-backend", "neon-commander"
  handle: string;                   // 聊天中 @ 的名字，如 "astra", "neon", "dd"
  acpCommand: string;               // 可执行入口（跨平台解析，避免 Windows .cmd 直接 spawn 报错）
  acpArgs: string[];                // 启动参数，如 ["acp", "--stdio", "--process-per-session"]
  model?: string;                   // 默认底层模型（单条聊天内可临时覆盖，不回写全局默认）
  effort?: "low" | "medium" | "high" | "xhigh" | "max"; // 思考深度（按所选 Agent/模型能力透传）
  speedTier?: "standard" | "fast";  // 速度档位（如 Codex Fast Mode，按 Agent 能力动态展示）
  rolePrompt: string;               // 独立角色定位、行事习惯与输出风格
  profileVersion: number;           // 修改 rolePrompt 时自增，触发新开会话以刷新快照
  defaultAccess: "discuss" | "code" | "audit";
}
```

#### ACP 握手能力归一化（Capability Normalizer）
不套壳第三方 `acpx` CLI，直接在 Node.js 进程内通过 `@agentclientprotocol/sdk` 管理 `stdio` 会话，并在 `initialize` 握手后自动适配各家扩展字段：
1. **人设追加（`append` 模式，保留各 CLI 原生工具能力）**：
   - 若握手返回 `sessionCapabilities.systemPrompt`（如 `claude-agent-acp` / `codex-acp`），通过标准 `systemPrompt: { mode: "append", content: [...] }` 注入；
   - 若握手返回 `_meta.antigravity.systemPrompt.append: true`（本机 `agy acp v1.5.21` 实测结构），走对应 `_meta` 字段注入；
   - 若新接入的第三方 ACP Agent 未声明上述能力，自动降级为新建/重建会话首轮注入 `<role_profile>` 指令块。
2. **模型、`effort` 与速度档位透传**：
   - 按各 ACP Adapter 在 `initialize` / `session/new` / `session/set_config_option` 中声明的可选配置项透传 `model`、`effort` 与 `speedTier`；前端配置页按真实支持项渲染，避免传出不支持的参数报错。
3. **权限双保险（不只依赖弹窗拦截）**：
   - 讨论/审计角色默认绑定**只读模式 + 隔离路径**（需要验证猜想时仅授予用完即焚的临时实验 `git worktree` 路径），从运行环境层面避免误改正式目录；
   - 控制面接管 `session/request_permission`。越界、删除大块文件、`git push` 等高危请求直接拒绝并记录到房间。

#### 非阻塞交棒 MCP（根除同步长阻塞超时与取消竞态）
通过 ACP `session/new` 的 `mcpServers` 参数向角色挂载内置 `myharness-mcp`，提供最小工具集：
- `propose_handoff(target_role, task_summary, check_requirements?)`：**非阻塞提交下一步派单**（<10ms 落盘并返回确认，当前角色随即结束本轮发言）。由控制面校验授权有效后在顶层拉起 `target_role` 的 ACP 会话流式执行；跑完采集真实 `git diff` 与测试退出码，再按需唤醒指挥官或审计角色。**手动 `@CC` 与自动委派 `@CC` 共用同一套单层状态机。**
- `search_project_memory(query, limit?)` & `get_memory_source(event_id)`：主动检索当前项目的历史讨论、踩坑记录与实验结果，返回可点击跳转的原话出处。
- `run_experiment_in_sandbox(description, command)`：在隔离的临时 `git worktree` 中执行验证命令并返回输出，保证主目录与正式任务分支零污染。

---

### 4.2 三层对话记忆管理（防压缩失忆 + 中文主动翻旧账）

| 层级 | 存储介质 | 存什么 & 怎么用 |
| --- | --- | --- |
| **L1 项目静态规范** | 仓库内 `AGENTS.md` / `CLAUDE.md` | 各 CLI 原生自动加载的项目级构建与代码规范，不重复造轮子。 |
| **L2 当前任务权威状态包（`Pinned TaskState`）** | SQLite 任务状态表 + 事件流（Append-only） | 存当前生效的方案版本号（`Plan v1/v2`）、你的补充硬约束、任务分支与基准/当前代码树哈希、最近一次测试命令结果与审计状态。**每次唤醒任意角色时固定拼在输入最前面（约 300~500 tokens）**，再附上自上次发言后的增量群聊 `<room_delta>`。即使底层 CLI 压缩上下文或你临时切换模型，也能一秒对齐最新决定。 |
| **L3 同项目跨聊天可检索记忆（中文友好）** | 项目级 SQLite **FTS5（CJK 字符二元组 bigram + 英文词元预处理）** + 外部历史导入表 | ① 本项目所有任务的定稿方案、报错根因、临时实验结论自动入库（按 `workspace_id` 严格隔离）。**实测避坑**：本机 Node 24 原生内置 `node:sqlite`（Mac/Windows 零 C++ 编译依赖），但 FTS5 默认空格分词与 `trigram` 均会漏掉 2 字中文词（如搜 `"空表"` 命中 0 条）；入库时对正文做轻量 CJK 1-gram/2-gram + 英文标识符切分写入 FTS5（`tokenize='unicode61'`），可稳定命中任意 1/2/3 字中文与英文符号。<br>② 提供**“导入外部旧对话”**入口，支持手动挑选此前在 Codex / Gemini / Claude 里的相关讨论导入当前项目供全员翻查，每条命中结果都能点回原话。 |

> **审计防忽悠机制**：唤醒审计角色 `@DD` 时，控制面强制注入真实 `git diff --stat`、变更文件列表与验证命令真实退出码；若 `@DD` 审计通过后代码又发生任何改动，汇总界面自动提示“存在未复审变更”，未复审前不自动打最终 commit。

---

### 4.3 运行时状态机、“随时停止”与重启恢复（Mac & Windows 一致）

#### 核心门禁：`mandate_epoch`（授权纪元）+ 单写者持棒锁
- 每个 Room 维护单调递增整数 `mandate_epoch`。
- 当你点击 **`Stop`（停止）**、明确停止写手或发起显式复核中断、或修改已批方案版本时，服务端在 **0ms 内立刻将 `mandate_epoch + 1`**，立即作废旧自治授权与挂起审批、归还输入框；任何迟到的旧 `epoch` 回报仅归档进历史，绝不触发下一轮自动派单。
- 服务启动时扫描所有未到达终态的运行中任务：将其状态统一转为 **`interrupted_on_restart（重启中断，待确认）`**，核对当前任务分支改动与测试产物后向你汇报停在哪一步，**绝不自动偷跑**，等你点击或回复“继续”后再推进。

#### 跨平台三段式停止与无损代码兜底
1. **第 1 段：ACP 协议软取消（< 1s）**：向当前活跃的 ACP 会话发送 `session/cancel` 通知，拒绝挂起权限请求，等待会话返回中断终态。
2. **第 2 段：跨平台进程树强清（3~5s 超时兜底，`ProcessSupervisor`）**：
   - **macOS / Linux**：启动时独立进程组（`detached: true`），超时发送 `process.kill(-pid, "SIGTERM")` → `"SIGKILL"`；
   - **Windows**：调用 `taskkill /PID <pid> /T /F`（或绑定 Windows Job Object），连同卡死的测试子进程一并清理；
   - 无法确认子进程是否退出时，界面标为“后台进程待核对”并继续锁住写权限。
3. **第 3 段：零侵入无损影子快照（保护已有修改）**：
   - 每轮可写编码开始前，Node.js 通过 `execFile("git", ...)` 配合 `os.tmpdir()` 临时索引文件（`GIT_INDEX_FILE`）将任务目录开工前的完整状态写成只读 Git Tree 快照（零 Bash 依赖、对目录零闪烁）。
   - 按下停止后**默认保留已写出的半成品代码并展示本轮 Diff**；同时提供 **`[退回本轮修改前]`** 按钮（恢复前核查用户是否中途手改过同一文件防误覆写）。

---

## 5. 首个最小原型（POC）终极验收场景

不先堆重界面，第一版最小原型只拿 **1 个真实连贯场景**做端到端验收：

> **验收剧本**：在测试仓库的主目录里**故意留两处未提交修改** → 直接在聊天里喊 **`@CC` 修一个小 bug 并补测试** → `CC` 写到一半时插话 **暂停写手并安排 `@BB` 复核**（`CC` 保留半成品，`BB` 在临时副本跑小测试拿结果汇报）→ 你说“继续”，`CC` 修完交 **`@DD` 审计并补齐漏项** → 最终收到 **`@DD` 验过的本地任务分支与 1 个干净的 `git commit`**。

**肉眼核对这 5 条全过即算原型成功**：
1. 打开主目录：你原本留下的两处未提交修改原封不动；打开任务分支的新 commit，里面**只有**这次 bug 修复。
2. 写代码时先点名 `@BB` 验证旁聊可并发，再显式暂停并复核。写手保留半成品，收到「继续」后恢复。
3. 测试运行中点一次 Stop：后台测试子进程确实退出，旧授权归零不继续派活；若模拟杀掉服务进程再重启，界面先报告“上次停在哪”，等你说继续才动。
4. 额度耗尽/手动切模型测试：切给另一个模型后仅影响当前聊天，且顺着刚才的代码和约束继续写完。
5. 另开第 2 条新聊天只叫 `@CC`：输入中文短词（如“空表”），能自己翻出上一条聊天里 `@BB` 做过的实验结论并点回原话。
