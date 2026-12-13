# 本地探针与真实适配器

[集成回归](../integration/README.md) 默认使用确定性测试进程。此处的真实适配器探针会访问已登录的模型服务并使用额度。在 Node.js ≥ 22.13、pnpm 和 Git 环境中运行 `pnpm install`，然后依次执行 `pnpm typecheck` 和 `pnpm probe:all`。

- `pnpm probe:memory` 验证 `node:sqlite` FTS5 的中文短词、英文函数名与工作区隔离。
- `pnpm probe:git-proc` 在临时 Git 仓库验证干净的 `HEAD` worktree、临时索引快照回退和三代进程树强清。
- `pnpm probe:acp` 通过 SDK 真连 `agy acp` 与锁定版本的 Codex ACP。有已认证的 `claude` 时也测 Claude Agent ACP。探针使用临时工作目录和合成消息，需要本机登录和可用的模型配额。

`agy` 和可选的 `claude` 默认从 `PATH` 启动。可用 `MYHARNESS_AGY_EXECUTABLE` 和 `MYHARNESS_CLAUDE_EXECUTABLE` 指定路径，Windows 上请指向原生 `.exe`。npm ACP 适配器由 Node.js 直接运行各自的 JavaScript 入口。

Claude 模型请求收到 ACP `Authentication required` 时，输出会标出认证阻塞。必测适配器的断言失败和 Claude 的其他错误会使探针退出非零。
