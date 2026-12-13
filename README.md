# Strata · myHarness

个人使用的本地多 Agent 工作台。把背景交给 Astra，它可以查明原因、做小实验、提出方案，也可以在授权后安排实现、验证和独立审查。Neon 按需参与解释。

## 启动

准备 Node.js 22.13 或更高版本、pnpm、支持 `merge-tree --write-tree` 的 Git，以及已登录的本机 ACP 适配器。

```bash
pnpm install --frozen-lockfile
pnpm dev
```

打开 [工作台](http://127.0.0.1:5189)。本地服务监听 `127.0.0.1:3219`，默认数据目录沿用 `~/.myharness-v9-dev`。升级前退出使用同一目录的旧进程。旧版 `~/.myharness` 独立保留，新服务不会接手其中的任务。

## 第一次委托

1. 在「角色管理」添加角色，使用句柄 `astra`。添加一个本地 Git 工作区并新建会话。已有角色或默认团队可以继续使用。
2. 发送「只读调查导出报表为什么少两条，给我复现依据和最小方案」。需要换人时用 `@角色`，追问沿用当前收件人。
3. 如果只需要判断，到这里就可以结束。要实施时核对方案、目标分支和基线提交，再选「按方案执行」或回复 `go`。
4. 普通追问不会打断任务。「补充给任务」增加材料，「立即纠偏」停止当前执行并带着新要求继续。需要中止时使用停止按钮。
5. 从「进展」核对分工和验收。打开「变更」看 Diff 或交办批注。确认合入前，先检查目标和预检结果。

直聊在注册目录中进行。明确要求「只读」会限制该回合的工具。可写回合具有真实本地权限，远端操作还取决于宿主与凭据。请只注册可信的项目和适配器。

## 按需阅读

| 我想了解 | 入口 |
| --- | --- |
| 切换模型、设置个人指令、恢复中断或排查等待 | [使用与配置](docs/OPERATIONS.md) |
| 修改服务端、共享类型或界面 | [工程约定](AGENTS.md) · [架构与数据流](docs/ARCHITECTURE.md) · [接口契约](CONTRACTS.md) |
| 查找记忆的依据与检索方式 | [记忆与检索](docs/MEMORY-RETRIEVAL.md) |
| 运行测试、定位失败或连接真实宿主 | [集成回归](scripts/integration/README.md) · [真实探针](scripts/probes/README.md) |
| 核实版本变化、实测范围与历史决策 | [变更](CHANGELOG.md) · [验收记录](MILESTONES.md) · [设计档案](docs/history/ASTRA-CORE-REFACTOR.md) |

开发完成后运行 `pnpm typecheck`、`pnpm --filter @myharness/web build` 和 `pnpm p2:accept`。
