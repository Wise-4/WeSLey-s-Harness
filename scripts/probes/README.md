# 本地探针与真实适配器

[集成回归](../integration/README.md) 默认使用确定性测试进程。此处的真实适配器探针会访问已登录的模型服务并使用额度。在 Node.js ≥ 22.13、pnpm 和 Git 环境中运行 `pnpm install`，然后依次执行 `pnpm typecheck` 和 `pnpm probe:all`。

- `pnpm probe:memory` 验证 `node:sqlite` FTS5 的中文短词、英文函数名与工作区隔离。
- `pnpm probe:git-proc` 在临时 Git 仓库验证干净的 `HEAD` worktree、临时索引快照回退和三代进程树强清。
- `pnpm probe:acp` 通过 SDK 真连 `agy acp` 与锁定版本的 Codex ACP。有已认证的 `claude` 时也测 Claude Agent ACP。探针使用临时工作目录和合成消息，需要本机登录和可用的模型配额。

`agy` 和可选的 `claude` 默认从 `PATH` 启动。可用 `MYHARNESS_AGY_EXECUTABLE` 和 `MYHARNESS_CLAUDE_EXECUTABLE` 指定路径，Windows 上请指向原生 `.exe`。npm ACP 适配器由 Node.js 直接运行各自的 JavaScript 入口。

Claude 模型请求收到 ACP `Authentication required` 时，输出会标出认证阻塞。必测适配器的断言失败和 Claude 的其他错误会使探针退出非零。

## 离线检索质量

`node --import tsx scripts/probes/probe-recall.ts` 使用脱敏文本和临时 SQLite，要求 `MYHARNESS_EMBEDDING_DIR` 指向[本地模型](../../docs/OPERATIONS.md#本地语义检索)。不访问模型服务。输出 JSON 含语料、逐题预期与候选、触发次数、编码后材料大小、耗时、进程内存、删除和更新断言。候选检索与最终答案采信分开验收。

## 真实对话交接

`node --import tsx scripts/probes/probe-astra-live.ts` 读取现有角色设置并隔离工作目录和测试资料。配置 `MYHARNESS_LIVE_ROLES_DB` 可指定角色来源，缺省沿用 Astra 默认数据库。角色默认句柄为 `astra` 和 `agy`。如果登记时使用了其他句柄，设置 `MYHARNESS_LIVE_ASTRA_HANDLE` 与 `MYHARNESS_LIVE_NEON_HANDLE`，例如后者设为 `neon`。该探针连接真实宿主，单独运行并核对各宿主登录状态。
