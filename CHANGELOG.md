# 变更记录（CHANGELOG）

按演进阶段倒序记录核心功能、架构重构与关键修复。最新实测状态见 [MILESTONES.md](MILESTONES.md)，M0–V7 完整历史验收见 [docs/history/MILESTONES-v1-v7.md](docs/history/MILESTONES-v1-v7.md)。

---

## V8 · 三层组织工作台与大减法（2026-12-09）

- **架构大减法与三层引擎（`6e1347b`）**：全仓净减 5,313 行，移除旧 4 套混杂路由、Plan 采纳口令、工具信任表与沙箱实验工具；统一为 `neon → astra → subagents`，支持小任务短路、可配置并发上限（默认 `10`）、同角色多实例独立子 Worktree 合并/冲突回收、验证树绑定终审、2 轮非功能打回熔断、功能决策卡上报以及 `preference.md` 收口 `neon` 维护。
- **融合版三栏工作台 UI（`fcc663b`）**：收敛为深/浅 2 套中性表面 + 绿焦点主题；上线左侧状态收件箱、中栏极简简报流与拍板卡、右侧可点击 3 层执行树与子任务独立 Diff 钻取。
- **V8 体验打磨与文档收敛**：
  - 解除 `neon` 与 `@单聊` 只读牢笼，默认主仓库可写，本轮明确指示时开放 `git push` / 包发布（未授权仍拦截）；
  - `subagentRoleIds` 留空即向 `astra` 开放全量已注册角色与完整模型/专长花名册；
  - 右侧节点详情接入 Markdown 渲染与长文折叠，执行树仅驻留「Diff & 交付」页，彻底重写文件面板（分段胶囊、实时搜索、复制路径、全高预览）；
  - 全局文档收敛为 3 层渐进式披露结构，旧蓝图与早期历史归档至 `docs/history/`。
- **Strata 品牌与桌面级体验打磨**：前端品牌更名为 `Strata`（自定义三层 SVG 徽标与 Favicon，包名与 `~/.myharness` 数据目录不变）；重启后无未完成任务的房间直接回到 `idle`，新增 `POST /rooms/:id/dismiss-notice` 与紧凑可关闭提示条；顶栏改为分段胶囊展示模式，新增「一键收起/展开全部 Agent 对话」、每条消息 Markdown 复制、侧栏品牌栏收起与 `⌘\` / `Ctrl+\` 快捷键；执行树汇总历史/直聊参与角色并可查看摘要与快捷切模；深/浅主题、三栏骨架、对话流与工作舞台统一到更克制的现代表面层次。

## V7 · 并行群聊、消息队列与工作台工具（`b5a9fa9`）

- 写手运行期间支持并行 `@` 旁聊与 FIFO 消息队列（支持单条取消与清空）；房间历史游标分页（默认最近 60 条）与工作区推送未读红点；ACP 冷启动 45s / 180s 静默提醒。
- 新增 `Cmd+J` 跨平台 Worktree 终端抽屉（零 `node-pty`，200 KiB 环形缓冲）、Turn 级 Checkpoint 回滚、闲置 Worktree 批量清理与 4 并发集成测试运行器；修复并发实验 Worktree 目录名竞态。

## V6.5 · 个人权限瘦身与时序消息流（`31626ef`）

- 大幅精简权限策略并移除 `pnpm-workspace-policy.ts`；新增按发生顺序交错的 `blocks`（思考/正文/工具）、取消 30 条工具硬截断并细化分类统计、字体抗锯齿重调、ACP `stderr` 诊断透出与稳定适配器入口预设。

## V6 · 自主长期记忆与 Prism UI 质感重塑（`d5a5577`）

- 新增人类可读真源 `preference.md` 与 `facts.md`（同步 SQLite FTS5、`upsert_memory_entry` MCP、一键撤销与有界注入）；新增 `ActivityRail`、`CodeBlock` 语法高亮、Diff Split 视图与 `Cmd+K` 全局命令面板。

## V5 · 多源 Diff、任务解绑与运行时拆分（`851d0a5`）

- 检视台支持任务 Worktree / 主仓库未提交改动 / 本地分支三点对比与手动刷新；支持任务重置解绑；从 `RoomRuntime` 拆出 `DeliveryService` 与 `TurnRunner`，前端懒加载低频面板。

## V4 · 界面减负与三层知识记忆（`4fe5d91`）

- 精简自动增高输入框、`@` 光标联想、`ArrowUp` 草稿回填、个人资料、侧栏折叠与空 `rolePrompt`；SQLite 记忆升级为 `global` / `workspace` / `room` 三层 Markdown 标题切片与渐进式 MCP 检索。

## P0–P2 · 信任、多模态、进程池与本地交付（`051a523` – `a03e8d8`）

- 落地工作区批量注册、图片附件与 `@` 文件引用、ACP 热进程池、只读 `.env` 映射与初始化命令、本地 `merge-tree` 预检合并、脏工作树归档、Diff 行级批注与桌面通知。
