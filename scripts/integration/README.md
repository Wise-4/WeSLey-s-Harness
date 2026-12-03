# 集成验收指南

从仓库根目录运行。常规集成用例创建临时 Git 仓库、独立 SQLite 数据目录及真实本地 ACP 子进程，验收 HTTP、WebSocket、Git 与进程生命周期；真实模型脚本另列。

## 标准全量验收

```bash
pnpm typecheck
pnpm --filter @myharness/web build
pnpm p2:accept
```

- `pnpm p2:accept` 调用 [scripts/run-integration.ts](../run-integration.ts)，默认以 **4 并发**运行全部 31 套独立脚本（每套分配独立临时目录并由 `ProcessSupervisor` 监管）。
- 串行排查：`pnpm p2:accept -- --serial`；自定义并发：`pnpm p2:accept -- --concurrency=6`。

| 命令 | 覆盖范围 |
| --- | --- |
| `pnpm ux:v1:accept` | 中文 FTS5 记忆、Git 影子快照、进程树、单回合 Stop、命令策略、角色与房间管理 |
| `pnpm p0:accept` | 包含 UX V1，加 `task-tool-autonomy`、空回复重试、工作区信任、继续目标与 Diff 解析 |
| `pnpm p1:accept` | 包含 P0，加 V3 文件范围/Markdown、图片附件与 ACP 传递、ACP 热进程池 |
| `pnpm p2:accept` | 全部 31 套回归：覆盖 P0–P2、UX V4、V4 三层记忆、V5 多源 Diff 与 Leader 编排、V6 自主记忆、个人模式权限与时序消息流、V7 并行旁聊/队列/终端/Checkpoint/批量清理 |

## 常用定向回归

```bash
pnpm exec tsx scripts/integration/personal-room.ts
pnpm exec tsx scripts/integration/v5-diff-decouple.ts
pnpm exec tsx scripts/integration/v5-leader-autonomy.ts
pnpm exec tsx scripts/integration/v6-auto-memory.ts
pnpm exec tsx scripts/integration/v7-parallel-chat-queue.ts
pnpm exec tsx scripts/integration/v7-workbench-tools.ts
pnpm exec tsx scripts/integration/ux-command-policy.ts
pnpm exec tsx scripts/integration/ux-v3-coordination.ts
```

- `personal-room.ts`：验证默认 `full_auto` 放行工作树外读写、顺序与并发接力、8 轮防死循环暂停、Stop 撤销、>30 工具不截断与交错 `blocks`、ACP `stderr` 透出与稳定预设入口。
- `v5-diff-decouple.ts` / `v5-leader-autonomy.ts`：验证多源只读 Diff、恶意 ref 拦截、任务解绑，以及房间 Leader 并发调查与审计提交。
- `v6-auto-memory.ts`：验证 `preference.md` / `facts.md` 写入、有界注入、跨工作区隔离、乐观锁保存与一键撤销。
- `v7-parallel-chat-queue.ts` / `v7-workbench-tools.ts`：验证写手期间并行旁聊、FIFO 排队与取消、分页游标、ACP 静默提醒，以及 Worktree 终端抽屉、Checkpoint 回滚与安全批量清理。

## 真实适配器与浏览器验收

- `pnpm probe:acp` 检查本机真实 ACP 适配器握手、配置、流式输出、取消及 `session/load` 恢复；`pnpm m1:accept` 与 `pnpm m3:accept` 验证真实模型完整交付链路（需本机认证与可用配额）。
- 普通 Web 验收使用临时数据目录、随机端口与本地 ACP 测试进程；调用真实模型时请使用独立测试配置目录，避免污染日常 CLI 会话记录。
- 系统原生通知横幅与 Windows 实机回归边界见 [MILESTONES.md](../../MILESTONES.md)。
