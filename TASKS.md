# Straw 当前任务列表（TASKS）

> **核心目标**：用多个 Agent 替你干活，最大程度降低完成一件工程任务的额外注意力成本（详见 [产品蓝图](docs/vision/PRODUCT-BLUEPRINT.md) · [文档总目录](docs/README.md)）。

---

## 当前阶段：Phase 1 · 地基瘦身与边界立稳

六项实现已在本地分支 `feat/phase1-foundation` 提交。审后全量串行验收 **74/74** 通过。**生产源码净缩减未达标**，相对存档基线净增 4,157 行。清单记录实施进度，规模与终验见[里程碑](docs/MILESTONES.md#规模与未达项)。Phase 2 尚未开工。

原始问题包括旧的 Neon 接单与 V8 索引、循环依赖、大文件、房间并发和跨端同步。基线为 `5481b19`，保留了施工前的工作区。全阶段按三包 `src` 核算生产代码，单列施工图的净缩减指标。

详细施工图见 [docs/plans/phase-1-foundation.md](docs/plans/phase-1-foundation.md)（点击每项跳转具体文件清单与验收方式）：

- [x] **P1-1 · 分支收口与基线存档**：已将工作区 96 个路径（展开未跟踪目录）存入 `feat/phase1-foundation`，通过基线专项 → [查看详情](docs/plans/phase-1-foundation.md#p1-1-branch-baseline)
- [x] **P1-2 · 大减法（删旧逻辑与死代码）**：移除 V8 归档全链路、Neon 前台接单/转交态（保留 Neon 独立解说与复检角色）及确认无用的死代码 → [查看详情](docs/plans/phase-1-foundation.md#p1-2-pruning)
- [x] **P1-3 · 破除循环依赖与越界导入**：清零 `shared / server / web` 共 21 处循环依赖和 3 处跨包相对导入，立住单向分层 → [查看详情](docs/plans/phase-1-foundation.md#p1-3-break-cycles)
- [x] **P1-4 · 服务端大文件按域拆分 + 每房间串行队列**：拆解 `room-runtime` / `store` / `organization` / `turn-runner` / `http-server`，同房间短命令顺序提交，耗时准备后复核授权 → [查看详情](docs/plans/phase-1-foundation.md#p1-4-server-split)
- [x] **P1-5 · 手机同步地基约束与记忆单真相准备**：已读游标/默认团队迁入 SQLite、列表和 Diff 常态用订阅，监听不可用时保留可见编码页的 Diff 降级刷新、隔离传输层鉴权薄层、抽出通知分级出口、移除向量子进程直写 DB → [查看详情](docs/plans/phase-1-foundation.md#p1-5-mobile-ready-and-memory-groundwork)
- [x] **P1-6 · 前端 67 文件分目录与样式收口**：`packages/web/src/` 按功能分目录，拆解 `App.tsx`，清理冗余 Web Worker 与旧 CSS 前缀 → [查看详情](docs/plans/phase-1-foundation.md#p1-6-web-structure)

- [x] **Phase 1 审后复核**　核对 10 项意见，修复并发、服务端广播、复核工具、前端同步和历史归属断言，补充浏览器回归。[复现与验收](docs/MILESTONES.md#phase-1-review)

**本阶段退出标准**：生产代码净缩减；循环依赖归零；核心单文件 `< 600` 行；Neon 前台态与 V8 归档彻底清零；`pnpm typecheck`、Web 构建（主入口 `< 500 kB`）与受影响集成专项全绿。

---

## 后续阶段路线图（待 Phase 1 完成后依次展开）

> 原则：**远粗近细**——每完成一个阶段并经真实任务手感验收后，再编写下一阶段的 `docs/plans/phase-N-*.md` 详细施工图。

- **Phase 2 · 消灭传话人与验收漂移**
  - 同房间内打通“Neon 反例/复检 → Astra 查证裁决 → 写回主线”；立起分阶段/分环境的验收矩阵；用 UV 复盘 9 条真实原话建黄金回归集 → [施工图草案，待审](docs/plans/phase-2-review-and-acceptance.md) · [蓝图依据](docs/vision/PRODUCT-BLUEPRINT.md#roadmap)
- **Phase 3 · 清爽界面与低打扰通知**
  - 右栏默认只留 3 行主线卡片（在干嘛、做到哪了、要不要你拍板）；按意图分层展示答复；落地 P0/P1/P2 分级提醒 → [蓝图依据](docs/vision/PRODUCT-BLUEPRINT.md#d9)
- **Phase 4 · 极简三层记忆与异常自恢复**
  - 记忆收口为 SQLite 唯一真相的三层（活主线 / 经验证经验 / 偏好与项目规则），彻底移除磁盘 Markdown 双写；强化可恢复异常静默续跑 → [蓝图依据](docs/vision/PRODUCT-BLUEPRINT.md#d1)
- **Phase 5 · 外部 Codex 关联与手机端延伸（按需）**
  - 外部 Codex 线程单向只读关联（链接只给一次，不给写权限）；手机端 PWA（经 Tailscale/局域网）实现看进度、收提醒与一键拍板 → [蓝图依据](docs/vision/PRODUCT-BLUEPRINT.md#d3)
