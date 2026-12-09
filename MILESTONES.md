# myHarness 垂直里程碑施工清单（MILESTONES.md）

原则：**先拆雷（M0）→ 再跑通无 UI 内核剧本（M1）→ 再出能自用的极简界面（M2）→ 再补自治与跨会话记忆闭环（M3）→ 最后打磨导入与 Windows 实机回归（M4）**。上一关未跑通验收命令前，不进入下一关。

---

## M0：底层三大高风险点独立探路（不写业务代码）
目标：用独立脚本把最容易卡死的底层机制在本机真机跑通，避免后续大面积返工。
- [x] **Probe 1（ACP 真机直连）**：在 `scripts/probes/probe-acp.ts` 用 `@agentclientprotocol/sdk` 真连本机 `agy acp` 与 `@agentclientprotocol/codex-acp`（如已登录亦测 `claude-agent-acp`），跑通：`initialize` 能力识别 → `session/new` 追加角色 Prompt（含 `model` / `effort` / `speed` 透传探测）→ `session/prompt` 流式输出 → 运行中 `session/cancel` 取消 → `session/load` 恢复续聊。
- [x] **Probe 2（Git Worktree + 零侵入无损快照 + 进程树清理）**：在 `scripts/probes/probe-git-proc.ts` 用临时 Git 仓库实测：① 主目录留 2 处未提交修改 + 1 个未跟踪文件时，从 `HEAD` 拉独立 `feat/test` worktree，确认主目录零污染、任务目录干净；② 任务目录内做临时 `GIT_INDEX_FILE` + `git write-tree` 影子快照，改完再还原，确认开工前文件完好；③ 拉起带孙子进程的 sleep/测试命令，实测跨平台 `ProcessSupervisor` 强清后孙子进程确实消失。
- [x] **Probe 3（中文记忆检索）**：在 `scripts/probes/probe-memory.ts` 用 Node 内置 `node:sqlite` 建 `memory_items` + `memory_fts`，写入中文测试句（如 `"导出空表时会报错，函数 exportEmptySheet 返回 null"`），实测搜 `"空表"`、`"导出"`、`"exportEmptySheet"` 全部命中且支持 `workspace_id` 隔离。

**M0 验收命令**：`pnpm probe:all` 全部退出码为 0，且实测结果记录回填至 `CONTRACTS.md`（如有实际 ACP 字段微调）。

macOS arm64 上 `pnpm typecheck && pnpm probe:all` 退出 0。`agy` 与 Codex 完成全流程，可选 Claude 完成握手与配置验证，模型请求受 OAuth 认证阻塞。Windows 实机回归见 M4。

---

## M1：无 UI 守护内核跑通“一镜到底”核心剧本
目标：实现 `packages/shared` + `packages/server` 核心内核（SQLite 持久化、ACP 会话池、房间状态机、`mandate_epoch`、Git Guard、非阻塞交棒基础、重启状态恢复），通过 CLI/HTTP 剧本端到端跑通。
- [x] 实现全局角色存储、房间状态机、单写者互斥锁与 `mandate_epoch` 门禁。
- [x] 实现 `Pinned TaskState` 权威状态头拼装 + `<room_delta>` 增量同步 + 审计真实 Diff 注入。
- [x] 实现两种开工入口（一键采纳方案 `Plan vN` + 直接口头修 bug 开工）与质疑插话精准暂停。
- [x] 实现讨论期隔离临时实验 worktree（`run_experiment_in_sandbox`）与 `DD` 验完后 `CC` 本地 `git commit`。
- [x] 实现 0ms 撤权停止、进程树强清、无损影子快照回退、本聊天临时切模、以及进程重启后停留在 `interrupted_on_restart` 等“继续”。
- [x] **M1 验收**：编写自动化集成脚本跑通 `DESIGN.md` 第 5 节的 5 条验收项（真实临时仓库 + 真实 ACP 进程）。

**M1 验收命令**：`pnpm typecheck && pnpm m1:accept`。macOS arm64 真机退出 0，实际连接 `agy` 与 Codex ACP。覆盖自然语言开工和流式暂停、房间内切模、真实测试与独立审计提交、Stop 和带暂存区的安全回退、跨房间检索与 Plan v1、强杀重启后等待继续。

---

## M2：能日常自用的极简本地 Web UI
目标：实现 `packages/web`（React + Vite）并接入 `packages/server` HTTP + WebSocket，达到“可关闭网页后台继续跑、重开自动续接”的日常主力可用态。
- [x] 左侧栏：本地工作区选择、房间列表（带运行/暂停/待确认状态点）、全局角色管理弹窗（Agent / 模型 / effort / 速度 / Prompt）。
- [x] 中间主区域：群聊时间线、`@handle` 自动补全、流式思考与正文展示、气泡一键 `[采纳为方案]`、高危权限/额度耗尽确认条、本聊天临时切模入口、全局 `Stop` 与 `继续` 按钮。
- [x] 右侧抽屉：置顶当前生效方案卡（`Plan vN` + 硬约束）、任务分支与实时 `git diff` 视图、本轮 `[退回修改前]` 按钮。
- [x] **M2 验收**：在真实项目上完整走完一次从讨论到生成本地 commit 的闭环；中途关掉浏览器标签页 10 秒后重开，后台任务持续推进无丢失。

**M2 启动与验收**：`pnpm dev` 同时启动本地 daemon 和 Vite，页面地址见终端的 Local。macOS 上 `pnpm typecheck` 和 `pnpm --filter @myharness/web build` 均退出 0。Chromium 已用真实 Git 仓库、agy 和 Codex ACP 验证选目录、角色预设、流式推送、采纳方案、测试与审计提交、停止和回退冲突保护。关闭标签页 10 秒时后台完成测试并进入审计，重开后进度和结论完整。

---

## M3：同项目中文翻旧账 + 指挥官多轮自动接力闭环
目标：把内置 `myharness-mcp` 全套工具接进日常闭环，消灭人肉翻旧账与手动催返工。
- [x] 聊天讨论结论、临时实验结果、审计记录自动提炼写入项目 `memory_items` + `memory_fts`。
- [x] 接入 `search_project_memory` 与 `get_memory_source` MCP 工具，前端支持点击引用跳转原聊天对应消息。
- [x] 打通 `propose_handoff` 非阻塞多轮编排：`DD` 查出既定要求漏项自动交回 `CC` 补齐复查；超过最大轮数或连续 2 轮同一问题无新进展自动熔断汇报人类。
- [x] **M3 验收**：新开第 2 条聊天只叫 `@CC`，能主动翻出第 1 条聊天 `@BB` 的中文实验结论并点回原话；故意制造一处漏测，验证 `DD -> CC -> DD` 自动补齐后打出干净 commit。

**M3 验收命令**：`pnpm typecheck && pnpm --filter @myharness/web build && pnpm m3:accept`。macOS 上全绿，使用真实 agy、Codex ACP、临时 Git 仓库与 SQLite。验证了指挥官顺序交棒、隔离实验、缺测返工和复审提交、同项目中文检索、两轮同一缺项熔断，以及 Stop 撤销已入队交棒。Chromium 另验证了跨房间原话定位和跨项目拒绝。

---

## M4：历史对话导入、并行 Worktree 与 Windows 实机验证
- [ ] 实现“挑选外部 Codex / Gemini / Claude 历史对话片段导入当前项目记忆库”界面与解析器。
- [ ] 支持同一工作区多 Room 并行各自绑定独立任务 Worktree，互不干扰。
- [ ] Windows 实机回归测试：验证 ACP 子进程启动（无 `.cmd` `EINVAL`）、`taskkill /T /F` 进程树清理、Git 影子快照回退与中文 FTS5 检索全绿。
- [ ] （可选）套一层轻量 Tauri / Electron 壳提供桌面图标与托盘管理。

---

## P0：工具信任与聊天路由清晰度

- [x] 红线硬拒落盘，常规项目操作和受控多语言测试自动放行。未知工具支持工作区信任与撤销。
- [x] AGY 角色插件隔离。空回复工具失败可原地重试，Stop 作废待重试回合。
- [x] 挂起编码任务与只读讨论分别恢复。输入框显示与控制面共用规则的路由预览。

macOS 验收使用 `pnpm typecheck`、`pnpm --filter @myharness/web build` 和 `pnpm p0:accept`。真实 AGY ACP 完成首次工具确认、同工作区免确认复用和宿主插件隔离。Chromium 验证路由切换、明确角色的继续操作、工具信任与空回复重试。Windows 实机回归见 M4。

---

## P1：文件上下文、多模态输入与 ACP 进程池

- [x] 收编 V3 文件检视台与 Markdown 编辑预览。仓库和任务工作树分别浏览，拒绝越界文件。
- [x] 支持粘贴、拖放和选择图片，原件落盘并通过 ACP 图片块发送。输入框 `@` 联想同时支持角色和受控的文件路径引用。
- [x] ACP 热续轮、全局容量与 LRU 淘汰、空闲回收、Stop 和配置变更时核查进程树退出。

macOS 验收使用 `pnpm typecheck`、`pnpm --filter @myharness/web build` 和 `pnpm p1:accept`。本机 AGY 在同一 PID 的两轮中分别识别两张不同的图片，Stop 后确认退出。Chromium 验证粘贴、拖放、缩略图、中文文件路径联想与文字降级提示。Windows 实机回归见 M4。

---

## P2：审阅与本地交付

- [x] 工作区可配置受保护的只读文件复制和一次性初始化命令，显示执行、失败与中断状态。
- [x] 安全打开本地目录、确认后合并已审计提交、管理和归档受管工作树。
- [x] Diff 行级批注生成待发送草稿，已审计任务可在原工作树继续修改并重新审计。
- [x] 房间后台通知、静音设置与 Agent 实际回合时长。

macOS 验收使用 `pnpm typecheck`、`pnpm --filter @myharness/web build` 和 `pnpm p2:accept`。真实 Git 验证快进、双父合并、冲突与未提交改动护栏，真实进程验证初始化 Stop 和硬杀恢复。Chromium 验证合并确认、脏工作树归档、批注和后台通知触发。通知测试捕获浏览器调用，系统横幅与 Windows 实机待验证。

---

## UX V1–V3 历史与 P0–P2 收口

- UX V1 提供独立停回合、角色与房间管理、中文点名及命令权限回归。UX V2 将主题、结构化 Agent 消息、输入框和 Diff 检视台接入 Web。
- UX V3 文件浏览和 Markdown 能力进入 P1。收口补入跨目录批量注册和保守的自然牵头规则，迁移 `ux-v3-coordination.ts` 至共享解析器的 P2 集成验收。
- 收口回归覆盖 `agy-fast` 三项只读 MCP、精确的 pnpm 工作区包构建、环境副本清理、批注清空及沿用已审阅提交的校验提示。运行 `pnpm typecheck`、`pnpm --filter @myharness/web build` 和 `pnpm p2:accept`。

---

## UX V4：界面减负与交互顺滑

- [x] 输入框收敛为自动增高 textarea 与单行工具栏，移除透明文字镜像层、工具命令表单和常驻角色药丸。路由预览改为输入框顶边单行胶囊，`@` 联想按光标列定位，空输入 `ArrowUp` 回填上一条人类草稿。
- [x] 左下角个人入口支持本机昵称与头像（预设、短字符或压缩到 128×128 的本地图片），仅保存于浏览器 `localStorage`。人类消息右对齐、Agent 消息左对齐，窄屏不溢出。
- [x] 团队角色行的模型标签可直接打开当前房间临时切模；未选房间时进入全局角色配置。
- [x] 左侧栏支持整栏收起，以及工作区、房间、团队角色三个区块分别折叠；折叠状态保存在浏览器。
- [x] 角色 Prompt 允许为空，`rolePrompt` 仅校验字符串且不含 `\0`；系统提示词拼接在空 Prompt 时不再产生前导空行。

macOS 验收使用 `pnpm typecheck`、`pnpm --filter @myharness/web build` 和 `pnpm p2:accept`。`ux-v4-prism.ts` 覆盖空 Prompt 角色创建、提示词拼接、精简输入框、左右气泡、个人资料持久化与侧栏折叠。真实浏览器中的中文输入法、光标联想与图片压缩仍待人工走查。

---

## V4 Track 1B：三层知识与记忆

- [x] 旧 SQLite 记忆原位迁移，房间、工作区和全局记忆作用域隔离，保留旧搜索与原话接口。
- [x] Markdown 标题切片和摘要、粘贴及受限路径导入、幂等重同步、文档与切片删除。
- [x] MCP 目录、搜索、章节逐级读取。真实 HTTP 与 stdio MCP 回合覆盖跨工作区和跨房间拒绝。
- [x] 项目记忆页提供作用域切换、目录选择、章节阅读、重同步、删除和原话定位。

验收使用 `pnpm typecheck`、`pnpm --filter @myharness/web build` 和 `pnpm p2:accept`。新增的 `v4:memory:accept` 使用真实旧版 SQLite、临时 Markdown 目录和本地 ACP 测试进程。Chromium 验证三层界面与文档管理。Windows 实机待验证。

---

## V5 Track 2A：多源 Diff 与房间/分支解耦

- [x] 检视台收敛为「改动 Diff」「文件 Files」「状态与方案」三栏，方案并入状态页并按需折叠。
- [x] 新增任务工作树、主仓库未提交改动、本地分支三点对比三种只读 Diff 源；分支 ref 经 `check-ref-format --branch` 与 `--end-of-options` 校验，非任务源不绑定行内批注。
- [x] 新增 `GET /api/workspaces/:wsId/branches`、`GET /api/rooms/:roomId/diffs` 与 `POST /api/rooms/:roomId/task/reset`。
- [x] 纯讨论房间不再显示默认分支徽章；合并成功提示和状态面板提供「开始新任务 / 解绑分支」，解绑保留聊天历史与记忆。

验收使用 `pnpm typecheck`、`pnpm --filter @myharness/web build` 和 `pnpm p2:accept`。`v5-diff-decouple.ts` 使用真实临时 Git 仓库、本地 ACP 测试进程和真实合并，覆盖工作区 Diff、多分支对比、恶意 ref 拦截、任务 Diff、合并后解绑及新任务分支。浏览器中的对比源切换视觉与 Windows 实机待验证。

---

## V5 Track 2B：房间 Leader 自主编排

- [x] 房间 Leader、自动采纳选项与共享预览。现有显式路由和恢复入口保留。
- [x] Leader 花名册、每轮一次非阻塞委派、并发只读调查与有界报告回收。
- [x] 方案确认或放权、单写者编码、独立审计返工、真实本地提交及 Leader 汇总。
- [x] 既有权限和 epoch 门禁、独立 Stop、全局 Stop 及六波熔断回归。

`pnpm v5:leader:accept` 使用真实本地 ACP stdio 进程、临时 Git 和 SQLite，已挂入 `pnpm p2:accept`。Chromium 验证设置、路由预览和真实分派。Windows 实机待验证。

---

## Wave 2 合入与工程瘦身（2026-12-03）

- [x] 合入多源 Diff 和 Leader 编排。三种 MCP 标识统一执行 Leader 门禁，新房间默认 `full_auto`，工具审批保留单次和工作区作用域。
- [x] 统一任务重置。拒绝现存工作树的未交付改动，忽略的构建产物保留在原目录。外部删除工作树后仍可讨论、记录一次提示并重置，WebSocket 推送空 Diff。
- [x] 同场景的 Leader 并发调查共用只读副本，单份汇报最多 4000 字并保留 Markdown。复用补丁解析器生成 Diff 统计，工作区预览直接读取 Git Diff 和状态。
- [x] `RoomRuntime` 从 2217 行减至 1103 行，交付和工作树逻辑由 `DeliveryService` 管理，ACP 与工具审批由 `TurnRunner` 管理。前台使用 WebSocket 与轻量 Diff 轮询，后台暂停轮询，低频界面按需加载。

macOS arm64、Node.js v24.10.0 上，`pnpm typecheck`、`pnpm --filter @myharness/web build`、`pnpm p2:accept` 均退出 0。Vite 主入口为 304.69 kB（gzip 96.48 kB），无 chunk 体积警告。两条 V5 套件使用真实本地 ACP stdio 进程、临时 Git 仓库、HTTP/WebSocket 与 SQLite。Chromium 生产构建冒烟覆盖多源 Diff 手动刷新、按需加载、模拟页面可见性切换和审计提交。Windows 实机与外部模型请求未在本轮验证。

---

## 个人工作台与消息时间线（2026-12-03）

- [x] 默认 `full_auto` 开放本机路径、命令和宿主 MCP，保留显式远端发布与 Git 元数据红线。严格策略及受控只读回合保留权限边界。
- [x] 支持角色正文点名、非阻塞交棒和并发只读调查。写接力复用房间任务工作树，最多连续自动执行 8 轮。用户 Stop 撤销剩余队列。
- [x] 消息交错记录思考、正文和工具，累计统计保留全部工具数量，明细保留最近 500 条。聊天支持时间线、精简和完整三种模式。
- [x] ACP 退出诊断携带最近 2 KiB 标准错误。内置适配器预设优先使用主仓库稳定入口。

macOS arm64、Node.js v24.10.0 实测 `pnpm typecheck`、`pnpm --filter @myharness/web build`、`pnpm p2:accept` 均退出 0。主入口 311.07 kB（gzip 98.54 kB），无 chunk 体积警告。新增本地 ACP 测试覆盖交错的 39 次工具调用与 505 次累计计数、工作树外实际读写、顺序和并发接力、Stop 和子进程 stderr。Chromium 覆盖三档展示、刷新持久化、Rust 字符高亮和纯文本耗时。Windows 实机与真实订阅模型未在本轮验证。

---

## V7 并行群聊与工作台工具（2026-12-03）

- [x] 写手运行期间并行只读旁聊，支持消息排队、单条取消、清空、历史分页与旧来源定位。工作区推送驱动侧栏活动和未读状态，ACP 静默提示保留回合。
- [x] 终端绑定已验证目录并保留最近 200 KiB 输出。Checkpoint 恢复文件与暂存区，安全批量清理保留脏工作树、未合入提交和分支。
- [x] 31 个集成脚本默认四并发执行，独立临时目录与子进程监管，支持串行模式和完整失败日志。

macOS arm64 上 `pnpm typecheck`、Web 构建、两条 V7 集成脚本和 `pnpm p2:accept` 通过。旧版串行基线 28 个脚本用时 301.53 秒，V7 四并发 30/30 通过，用时 110.38 秒。Chromium 验证并行对话、滚动锚定、未读、终端、回滚和批量清理。Windows 实机待验证。

---

## V6–V7 总合入与并发收口（2026-12-03）

- [x] 将 V6 自主活记忆（`preference.md` / `facts.md`）、Prism UI 重塑、个人直通权限与时序三档消息流、以及 V7 并行旁聊/队列/终端/Checkpoint/批量清理统一合入 `main`（`b5a9fa9`）。
- [x] 修复 `git-guard.ts` `createExperimentWorktree` 并发清理同名 `worktree` 触发 `.git/worktrees/worktree/commondir` 竞态与临时目录残留问题，改为唯一目录名并加 prune 兜底。
- [x] 全局文档（`README.md`、`CHANGELOG.md`、`docs/ARCHITECTURE.md`、`CONTRACTS.md`、`scripts/integration/README.md`、`AGENTS.md`）完成对齐整理。

macOS arm64、Node.js v24.10.0 上 `pnpm typecheck`、`pnpm --filter @myharness/web build`（主入口 313.60 kB）与 31 套并发集成测试通过（修复竞态后复测 `coordination-routing.ts` 与 `git-process.ts` 全绿）。Windows 实机与原生系统通知横幅待验证。

## V8 Stage 1 · 三层组织与后端交付

- [x] 按房间保存 neon、astra、执行池和并发上限。共享入口支持默认主脑和单角色直聊。
- [x] 小任务短路和三层工程派单。并行子树、冲突回收、真实命令验证、终审、两轮返工熔断、功能卡与重启恢复均有 ACP 集成断言。
- [x] 快照、WS、简报、决策卡和现有 Web 工作台适配。保留个人偏好撤销、工程偏好透传、终端、Checkpoint、Diff、分页/未读与本地交付。
- [ ] 在允许 TCP 回环监听的环境运行完整原生 `pnpm p2:accept`。

2026-12-09，macOS / Node.js v24.10.0。`pnpm typecheck` 和 Web 构建退出 0，主入口 298.15 kB（gzip 93.07 kB）。原生 `pnpm p2:accept` 为 10/24；14 套均因宿主拒绝监听 127.0.0.1（EPERM）停止。相同的 24 套脚本以进程内 HTTP/WS 流和跨子进程测试信箱替换 TCP 传输后，24/24 通过，用时 105.46 秒。Git、SQLite、验证命令、受监管 ACP 子进程和生产 HTTP/MCP/WS 处理器均实际运行。V8 八个场景包括同角色实例重叠、合并冲突、回归退出 7 后修复至退出 0、卡片重启与重复选择拒绝，以及 Stop 时保全子工作树。尚待 Windows 实机验证。

本机 headless Chromium 与 Chrome 均在加载空白页时因宿主沙箱启动失败。Web 已通过构建、SSR 与状态更新回归；真实浏览器点击仍待验收。

## V8 Stage 2 · 三栏工作台

- [x] 深浅旗舰主题、状态收件箱、房间与新房间默认团队配置。
- [x] 简报、拍板卡、角色直聊提示、历史时间线与偏好撤销。
- [x] 执行节点详情、独立子任务 Diff、多源 Diff、回归证据、Checkpoint、合入入口和记忆档案。

macOS / Node.js v24.10.0。类型检查和生产构建通过，主入口 295.61 kB（gzip 92.51 kB），无体积警告。UX Prism SSR 与角色创建接口回归通过。借助 Stage 1 的无端口测试传输执行 `pnpm p2:accept`，24/24 通过，用时 113.88 秒。Chrome 用隔离页面和固定接口响应验证深浅主题、拍板、子任务 Diff、Split、记忆、快捷键和窄屏抽屉。宿主机回环端口与 Windows 实机待验。
