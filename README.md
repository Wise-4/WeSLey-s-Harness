# Straw

个人使用的本地多 Agent 工程工作台。核心目标是**最大程度降低完成一项工程任务的额外注意力成本**——由 **Astra** 担任工程主脑负责规划、派工、整合与技术验收，**Neon** 负责技术解说、方案独立补充与工程质量复检；两个角色保留独立会话，在同一个房间共享需求主线、方案版本与可追溯证据。

> 查看当前开发进度与下一步施工计划：[TASKS.md](TASKS.md) · 完整文档索引：[docs/README.md](docs/README.md)

## 快速启动

准备 Node.js `>= 22.13`、`pnpm` 和已登录的本机 ACP 适配器。普通文件夹可直接使用。Git 工程交付另需支持 `merge-tree --write-tree` 的 Git。

```bash
pnpm install --frozen-lockfile
pnpm dev
```

打开 [工作台](http://127.0.0.1:5189)。本地守护进程监听 `127.0.0.1:3219`，默认数据目录沿用 `~/.myharness-v9-dev`（同时沿用 `MYHARNESS_*` 环境变量与内部 `@myharness/*` 包名，已有数据无需迁移）。升级前请先退出占用同一数据目录的旧进程。

## 基本工作流

1. **配置团队与工作区**：在左侧「角色」注册 `astra`，按需添加 `neon` 与执行者；在「添加工作区」进入任意普通文件夹，点「打开当前文件夹」后新建房间。可以直接对话、引用文件、按授权编辑或运行终端，无需初始化 Git。需要分支、隔离委托和交付时，选择实际 Git 仓库作为主项目。
2. **先理解、再出方案**：可 `@neon` 只读解释复杂链路，让 `@astra` 调研并给出可执行方案与验收条件；可让 Neon 对该版方案做独立补充与反例复核。有已登记的异议时，在「进展」点「让 Astra 核实」，可看结论与原始证据。
3. **一句话开工与随时纠偏**：方案与目标唯一时，发「`@astra` 就按这版做，暂不推送」或「`@astra` 按 A 做」即可在隔离工作树中实施；执行期间普通追问不打断后台任务，新材料走「补充给任务」，改方向走「立即纠偏」，随时可「停止」或「结束任务」。
4. **核对交付**　默认进入对话，点「交付」看本轮验收文件、上一版与证据，Esc 返回。左栏「待处理」保留未解决的决定。详见[使用指南](docs/guides/OPERATIONS.md#在对话和交付之间切换)。在「进展」查看目标、进度和待拍板项，展开清单核对本地实测和逐项审查，预发布与生产只记录待验或搁置，在「变更」查看 Diff 与按行批注；本地合入目标分支必须经 `git merge-tree` 预检并由操作者确认。
5. **只读关联外部会话**　在「进展 → 外部会话」贴一次 Codex 线程链接或 ID，按需刷新。仅保留最近 12 条公开摘录，不能触发执行或向原线程发送消息。

> **安全边界**：直聊在注册项目目录运行，明确要求「只读」会限制工具权限；可写回合具备真实本地权限，远端操作受宿主与凭据约束，请只注册可信项目与适配器。更多操作细节见 [使用与配置指南](docs/guides/OPERATIONS.md)。

## 文档导航

| 我想了解 | 入口 |
| --- | --- |
| 当前在做什么、下一步施工清单 | [当前任务列表](TASKS.md) · [Phase 1 地基施工图](docs/plans/phase-1-foundation.md) · [Phase 2 施工图](docs/plans/phase-2-review-and-acceptance.md) · [Phase 3 施工图](docs/plans/phase-3-workbench.md) |
| 产品为什么存在、长期演进蓝图 | [产品理念与架构蓝图](docs/vision/PRODUCT-BLUEPRINT.md) |
| Agent 研发规范、架构红线与契约 | [研发规范](AGENTS.md) · [架构总览](docs/architecture/OVERVIEW.md) · [现行契约](docs/contracts/README.md) |
| 日常操作、配置与记忆检索机制 | [使用与配置](docs/guides/OPERATIONS.md) · [记忆与检索](docs/architecture/MEMORY-RETRIEVAL.md) |
| 运行集成回归与真实适配器探针 | [集成回归](scripts/integration/README.md) · [真实探针](scripts/probes/README.md) |
| 版本变更、验收记录与历史归档 | [变更记录](CHANGELOG.md) · [里程碑验收](docs/MILESTONES.md) · [历史归档](docs/history/README.md) |

开发时按影响范围运行 `pnpm typecheck`、前端构建与受影响专项；全量验收按需运行 `pnpm p2:accept --serial`。
