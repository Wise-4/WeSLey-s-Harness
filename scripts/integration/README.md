# 集成验收

从仓库根目录运行。

```bash
pnpm typecheck
pnpm --filter @myharness/web build
pnpm p2:accept
```

完整清单在 [run-integration.ts](../run-integration.ts)。默认四并发，每个脚本分配独立临时目录并由 ProcessSupervisor 监管。`pnpm p2:accept --serial` 可逐套排查。HTTP 和 WebSocket 验收需要允许绑定本机回环端口。

| 入口 | 验证内容 |
| --- | --- |
| `pnpm v8:accept` | 真实 ACP stdio 测试适配器、当轮 MCP、短路交付、同角色多实例并行、子树合入与冲突、真实回归、终审返工和熔断、用户拍板、偏好授权与并发配置 |
| `pnpm exec tsx scripts/integration/ux-v4-prism.ts` | 主题迁移、状态收件箱、团队默认值、简报与历史拍板、执行树与回归证据的 SSR，以及角色创建 HTTP 回归 |
| `pnpm v4:memory:accept`、`pnpm v6:memory:accept` | 旧库迁移、FTS5、目录切片、作用域、上下文注入与撤销 |
| `node --import tsx scripts/integration/p2-git-delivery.ts` | 默认分支预检、双端 SHA、快进与合并、脏工作树保护 |
| `node --import tsx scripts/integration/v7-workbench-tools.ts` | 真实终端进程树、Checkpoint 工作树与暂存区还原、批量清理 |
| `node --import tsx scripts/integration/v7-parallel-chat-queue.ts` | 独立旁聊与 Stop、FIFO、历史分页和工作区未读推送 |
| `pnpm probe:acp` | 连接本机已认证订阅 CLI，验证实际适配器能力 |

普通集成测试使用本地确定性 ACP 子进程、隔离的 Git 仓库和 SQLite。商业模型探针与 Windows 桌面实机验收单独记录。
