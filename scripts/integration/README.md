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
| `pnpm v8:accept` | 真实 ACP stdio 测试适配器、主对话和直聊写入、推送权限回调、全量花名册与限选执行池、短路交付、同角色多实例、子树合入与冲突、终审返工、用户拍板 |
| `node --import tsx scripts/integration/ux-command-policy.ts` | 明确指令与否定/条件句、推送和发布授权作用域、Git 元数据与只读门禁。测试仅请求权限 |
| `pnpm exec tsx scripts/integration/ux-v4-prism.ts` | 主题迁移、状态收件箱、空执行池可保存、简报与历史拍板、执行树与历史/直聊参与角色、Markdown 折叠、文件页的 SSR，以及角色创建、重启恢复与忽略提示的 HTTP 回归 |
| `node --import tsx scripts/integration/ux-v3-files.ts` | 真实 Git 目录、文件搜索与预览接口，覆盖主仓库和任务工作区、过期根目录、路径隔离和搜索限额 |
| `pnpm v4:memory:accept`、`pnpm v6:memory:accept` | 旧库迁移、FTS5、目录切片、作用域、上下文注入与撤销 |
| `node --import tsx scripts/integration/p2-git-delivery.ts` | 默认分支预检、双端 SHA、快进与合并、脏工作树保护 |
| `node --import tsx scripts/integration/v7-workbench-tools.ts` | 真实终端进程树、Checkpoint 工作树与暂存区还原、批量清理 |
| `node --import tsx scripts/integration/v7-parallel-chat-queue.ts` | 独立旁聊与 Stop、FIFO、历史分页和工作区未读推送 |
| `pnpm probe:acp` | 连接本机已认证订阅 CLI，验证实际适配器能力 |

普通集成测试使用本地确定性 ACP 子进程、隔离的 Git 仓库和 SQLite。商业模型探针与 Windows 桌面实机验收单独记录。
