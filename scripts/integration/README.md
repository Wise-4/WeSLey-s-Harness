# 集成验收

从仓库根目录运行。常规集成用例创建临时 Git 仓库、独立 SQLite 数据目录及真实本地 ACP 子进程，验收 HTTP、Git 和进程生命周期。真实模型脚本另列。

```text
pnpm typecheck
pnpm --filter @myharness/web build
pnpm p2:accept
```

| 命令 | 覆盖 |
| --- | --- |
| `pnpm ux:v1:accept` | 中文记忆、Git 影子快照、进程树、单回合 Stop、权限、角色与房间管理 |
| `pnpm p0:accept` | 包含 UX V1，并覆盖 `task-tool-autonomy`、空回复重试、工作区信任、继续目标和 Diff 解析 |
| `pnpm p1:accept` | 包含 P0，并覆盖 V3 文件范围和 Markdown、图片存储与真实 ACP 传递、进程池 |
| `pnpm p2:accept` | 包含 P1，并覆盖 V3 指挥官路由、环境保护和清理、Git 交付、Diff 批注、同工作树审计修订、V4 记忆及 Wave 2 多源 Diff、任务解绑和 Leader 编排 |

## 定向回归

```text
pnpm exec tsx scripts/integration/ux-command-policy.ts
pnpm exec tsx scripts/integration/ux-v3-coordination.ts
pnpm exec tsx scripts/integration/p2-workspace-setup.ts
pnpm exec tsx scripts/integration/p2-git-delivery.ts
pnpm exec tsx scripts/integration/p2-diff-review.ts
pnpm exec tsx scripts/integration/p2-review-worktree.ts
pnpm exec tsx scripts/integration/v5-diff-decouple.ts
```

`ux-command-policy.ts` 检查工作区包过滤、命令作用域与只读工具。`ux-v3-coordination.ts --routing-only` 只执行共用路由规则的快速断言，省略参数时验证 HTTP、ACP、交棒、审计提交和 Stop。环境测试核对只读副本、越界、Git 对象隔离、初始化中断与 Worktree 清理。交付测试核对快进、双父提交、冲突、旧 SHA 和脏现场归档。`v5-diff-decouple.ts` 核对主仓工作区 Diff、本地分支对比、恶意 ref 拦截、任务 Diff、真实合并、解绑后历史保留与新任务分支。

## 真实适配器与浏览器

- `pnpm probe:acp` 检查真实适配器的握手、配置、流式输出、取消及恢复。`pnpm m1:accept` 和 `pnpm m3:accept` 验证真实模型参与的完整交付链路，需要本机 `agy` 与 Codex 支持并已认证。
- 普通 Web 验收使用临时数据目录、空闲端口和本地 ACP 测试进程。需要验证模型时使用独立的测试配置目录，避免在日常 Codex 会话列表生成测试记录。
- 浏览器检查覆盖工作区批量注册、Markdown、附件、合并确认、批注与后台通知。系统通知横幅和 Windows 实机边界见 [MILESTONES.md](../../MILESTONES.md)。
