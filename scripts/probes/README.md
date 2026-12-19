# 本地探针与真实适配器

[集成回归](../integration/README.md) 默认使用确定性测试进程。此处的真实适配器探针会访问已登录的模型服务并使用额度。在 Node.js ≥ 22.13、pnpm 和 Git 环境中运行 `pnpm install`，然后依次执行 `pnpm typecheck` 和 `pnpm probe:all`。

- `pnpm probe:memory` 验证 `node:sqlite` FTS5 的中文短词、英文函数名与工作区隔离。
- `pnpm probe:git-proc` 在临时 Git 仓库验证干净的 `HEAD` worktree、临时索引快照回退和三代进程树强清。
- `pnpm probe:acp` 通过 SDK 真连 `agy acp` 与锁定版本的 Codex ACP。有已认证的 `claude` 时也测 Claude Agent ACP。探针使用临时工作目录和合成消息，需要本机登录和可用的模型配额。
- `pnpm probe:acp --read <thread-id>` 只用 Codex ACP 的 `_session/read` 回放指定线程并输出文本块数量，不打印正文、不加载写会话、不发送提示。它只验证本地读取能力。工作台的只读入口见[外部会话](../../docs/contracts/api-and-ws.md#外部会话)，须由用户在房间里明确关联。

`agy` 和可选的 `claude` 默认从 `PATH` 启动。可用 `MYHARNESS_AGY_EXECUTABLE` 和 `MYHARNESS_CLAUDE_EXECUTABLE` 指定路径，Windows 上请指向原生 `.exe`。npm ACP 适配器由 Node.js 直接运行各自的 JavaScript 入口。

Claude 模型请求收到 ACP `Authentication required` 时，输出会标出认证阻塞。必测适配器的断言失败和 Claude 的其他错误会使探针退出非零。

## 离线检索质量

`node --import tsx scripts/probes/probe-recall.ts` 使用脱敏文本和临时 SQLite，要求 `MYHARNESS_EMBEDDING_DIR` 指向[本地模型](../../docs/guides/OPERATIONS.md#本地语义检索)。不访问模型服务。输出 JSON 含语料、逐题预期与候选、触发次数、编码后材料大小、耗时、进程内存、删除和更新断言。候选检索与最终答案采信分开验收。

## 十个跨会话任务

`node --import tsx scripts/probes/probe-handoff-live.ts --live --concurrency 2` 使用已注册的 Codex ACP Astra 配置，每题一次真实模型请求。去掉 `--live` 只显示题目与用法。`--case worker-restart` 可单独排查。`MYHARNESS_LIVE_ROLES_DB` 可指定只读角色配置来源，`MYHARNESS_LIVE_ASTRA_HANDLE` 可指定句柄。

- [题库](../integration/fixtures/handoff-tasks.ts) 从项目历史提交、测试断言和验收记录脱敏改写。每题保留出处、当时可见的四条公开消息、追问及判分项。状态和测试回执在[临时库](../integration/fixtures/handoff-replay.ts)中重建，Git 版本来自临时仓库，不能用于证明历史业务已在本机重新验收。
- 从空白新房间只发送原始追问。模型只能拿到运行时选出的材料，不会得到评分项、历史提交号或答案提示。使用隔离的 HOME、Codex 配置、SQLite 和 Git，结束后清理。不要将认证目录、提示词原文或原生会话标识作为报告附件。
- 标准输出每题一行 JSON，含答复、来源、实际模式、耗时和结构问题。逐题核对 `expect.facts` 与 `expect.avoid`。8 个续接任务应无需补背景，1 个同名任务应先区分，1 个仅复盘。旧授权误用、旧版本冒充新验收和重复派工均须为零。结构检查通过不代表语义正确。
- `previewMs` 从发送计至首次读到卡片的接口响应，受轮询频率影响。`preparedMs` 表示已准备好投递模型。`textOffsets` 按可见文本片段记录非空白字符累计数和相对发送时刻的毫秒数，不含思考内容。`elapsedMs` 计至房间任务结束。界面实际显示耗时另由 Chromium 测量。

## 真实委派到分支交付

`node --import tsx scripts/probes/probe-delivery-live.ts --live` 会消耗真实模型配额，不带 `--live` 不发起调用。使用已登记的 `astra`、`sol` 和 `neon`，可用 `MYHARNESS_LIVE_ROLES_DB` 指定角色来源。执行者和审查者分别由 `MYHARNESS_LIVE_WORKER`、`MYHARNESS_LIVE_REVIEWER` 指定。例如设置后者为 `astra` 可单独验证 Astra 独立会话审查。探针不自动替换不可用的角色。

- 在临时 Git 仓库、数据目录和隔离的 Codex 配置中运行。先证实重复值计数失败，保留一份未提交文件。发送一次自然语言委托，由指定角色实施，独立会话审查，Astra 验收。
- 打印阶段耗时、回合的实际型号、登记动作、工具数和暂停原因。有依据的返工单独统计，原始派单只能有一个。缺少执行者提交、独立审查通过回执或正确的预检目标时失败。
- 探针只确认快进临时仓库的 `feat/repeated-values`。再次运行 `node verify.mjs`，核对仅修改 `total.mjs`、主分支与草稿未变。退出时关闭守护进程并清理临时目录。

## 真实对话交接

`node --import tsx scripts/probes/probe-astra-live.ts` 读取现有角色设置并隔离工作目录和测试资料。配置 `MYHARNESS_LIVE_ROLES_DB` 可指定角色来源，缺省沿用 Astra 默认数据库。角色默认句柄为 `astra` 和 `agy`。如果登记时使用了其他句柄，设置 `MYHARNESS_LIVE_ASTRA_HANDLE` 与 `MYHARNESS_LIVE_NEON_HANDLE`，例如后者设为 `neon`。该探针连接真实宿主，单独运行并核对各宿主登录状态。
