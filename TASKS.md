# Straw 当前任务列表（TASKS）

> **核心目标**：用多个 Agent 替你干活，最大程度降低完成一件工程任务的额外注意力成本（详见 [产品蓝图](docs/vision/PRODUCT-BLUEPRINT.md) · [文档总目录](docs/README.md)）。

---

## 已完成 · Astra 对话连续性

- [x] 同房间同 Astra 的 Codex 直聊沿用一个原生线程，提到上次处理人不自动接手历史。加载失败保留绑定，只有用户主动重置才更换。见[使用说明](docs/guides/OPERATIONS.md#astra-对话)。

## 已完成 · 普通文件夹工作区

- 工作区可直接打开本地目录。对话和终端使用所选目录，文件搜索、预览与引用支持其下的 Git 子仓。已有 Git 工作区的隔离开发与交付方式保留。

## 已完成 · Phase 3

[施工图](docs/plans/phase-3-workbench.md) · [界面与通知](docs/vision/PRODUCT-BLUEPRINT.md#d9)

采用对话 A 为日常入口，同房间一键进入交付 B。切换视图不影响正在运行的任务。

- [x] **P3-1 · 版本证据**　按验收版本读取真实 CSV，隔离任务、修订和候选。
- [x] **P3-2 · 对话与交付**　默认 A，一键进入 B 检查文件、证据和决定。保留草稿、阅读位置与停止能力。
- [x] **P3-3 · 回到工作与低打扰**　有依据的变化摘要、长答复分层、只读追问草稿和待处理事项。
- [x] **审查与验收**　两轮差异复核后，浏览器与全量串行验收通过。[83/83 与实测边界](docs/MILESTONES.md#phase-3-acceptance)

## 已完成 · Phase 2

[施工图](docs/plans/phase-2-review-and-acceptance.md) · [产品依据](docs/vision/PRODUCT-BLUEPRINT.md#roadmap) · [串行验收 77/77 与未测范围](docs/MILESTONES.md#phase-2-acceptance)

- [x] **[2A · 定向复核](docs/plans/phase-2-review-and-acceptance.md#2a)**　你主动引用，Astra 只读核查并写回原意见。缺证、停止或换版不得开工。
- [x] **[2B · 极简验收](docs/plans/phase-2-review-and-acceptance.md#2b)**　Astra 拟定四字段清单，你决定范围和例外。右栏三行先看目标、进展、待决定事项。
- [x] **[2C · 外部会话](docs/plans/phase-2-review-and-acceptance.md#2c)**　按需只读关联一个 Codex 线程，保留 DSH 兼容边界。首版只交付 Codex。

### P2-fix · 审后修复

[EGM 复核与最终串行验收 77/77](docs/MILESTONES.md#p2-fix)

- [x] **定向复核**（B2、B5、M1、M2、M6） 按有效新材料开放复核，优先投递关键证据，区分主线实质变化和其他意见更新。
- [x] **验收与进展**（B1、M3、M4） 区分独立验证和审查观测，拒绝无本地检查的开工请求，修正时间线和验收状态。
- [x] **只读关联**（B3、B4、M5） 归档和删除时取消在途读取，长线程保留最新摘录，正确区分窗口、错误和刷新状态。
- [x] **验收范围**（B6） 明确结构化意见、本地验收和蓝图回放范围，记录 Codex EGM 独立评审与串行回归结果。

## 后续阶段

- **Phase 4 · 极简三层记忆与异常自恢复**　以 SQLite 为唯一真相，收口活主线、经验证经验、偏好与项目规则，处理可恢复异常。[蓝图](docs/vision/PRODUCT-BLUEPRINT.md#d1)
- **Phase 5 · 手机端延伸（按需）**　通过局域网或 Tailscale 看进度、收提醒与一键拍板。外部会话只读关联提前到 2C。

## 已完成 · Phase 1

审后基线 `2c9e13c`，全量串行 74/74。相对 `5481b19` 生产源码净增 4,157 行，操作者已接受该增量。[实测记录](docs/MILESTONES.md#phase-1-review)

- [x] **P1-1 · 分支收口与基线存档**：已将工作区 96 个路径（展开未跟踪目录）存入 `feat/phase1-foundation`，通过基线专项 → [查看详情](docs/plans/phase-1-foundation.md#p1-1-branch-baseline)
- [x] **P1-2 · 大减法（删旧逻辑与死代码）**：移除 V8 归档全链路、Neon 前台接单/转交态（保留 Neon 独立解说与复检角色）及确认无用的死代码 → [查看详情](docs/plans/phase-1-foundation.md#p1-2-pruning)
- [x] **P1-3 · 破除循环依赖与越界导入**：清零 `shared / server / web` 共 21 处循环依赖和 3 处跨包相对导入，立住单向分层 → [查看详情](docs/plans/phase-1-foundation.md#p1-3-break-cycles)
- [x] **P1-4 · 服务端大文件按域拆分 + 每房间串行队列**：拆解 `room-runtime` / `store` / `organization` / `turn-runner` / `http-server`，同房间短命令顺序提交，耗时准备后复核授权 → [查看详情](docs/plans/phase-1-foundation.md#p1-4-server-split)
- [x] **P1-5 · 手机同步地基约束与记忆单真相准备**：已读游标/默认团队迁入 SQLite、列表和 Diff 常态用订阅，监听不可用时保留可见编码页的 Diff 降级刷新、隔离传输层鉴权薄层、抽出通知分级出口、移除向量子进程直写 DB → [查看详情](docs/plans/phase-1-foundation.md#p1-5-mobile-ready-and-memory-groundwork)
- [x] **P1-6 · 前端 67 文件分目录与样式收口**：`packages/web/src/` 按功能分目录，拆解 `App.tsx`，清理冗余 Web Worker 与旧 CSS 前缀 → [查看详情](docs/plans/phase-1-foundation.md#p1-6-web-structure)

- [x] **Phase 1 审后复核**　核对 10 项意见，修复并发、服务端广播、复核工具、前端同步和历史归属断言，补充浏览器回归。[复现与验收](docs/MILESTONES.md#phase-1-review)
