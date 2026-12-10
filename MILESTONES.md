# myHarness 里程碑与验收状态（MILESTONES.md）

> 本文档只记录**当前 V8 主线的最新里程碑与真实宿主机实测结果**。M0–M4、P0–P2、UX V1–V4 与 V5–V7 的完整历史验收原文已无损归档至 [docs/history/MILESTONES-v1-v7.md](docs/history/MILESTONES-v1-v7.md)。

---

## V8 · 三层组织工作台与大减法收口（2026-12-09）

### Stage 1：大减法与三层组织引擎（`6e1347b`）
- [x] 移除旧 4 套重叠路由/自然牵头、Plan v1/v2 采纳与 `可放权` 口令、旧 `ask_unknown` 工具信任表与 `run_experiment_in_sandbox`，全仓净删减 **5,313 行**（生产代码净减 **1,960 行**）。
- [x] 落地 `neon → astra → subagents` 三层引擎（`organization.ts`）：支持小任务短路、同角色多实例并行、可自定义并发上限（默认 `10`）、独立子 Worktree 合并与冲突回收、验证树绑定终审、2 轮非功能打回熔断与功能拍板卡上报恢复。
- [x] `preference.md` 写入权限收口至 `neon` 并向 `astra` 透传工程偏好，保留一键撤销；V7 SQLite 数据原位无损迁移。

### Stage 2：融合版三栏工作台 UI（`fcc663b`）
- [x] 收敛为深/浅 2 套中性表面 + 绿焦点旗舰主题（兼容旧主题 key）。
- [x] 落地左侧 Linear 状态收件箱（`待我拍板` / `执行中` / `待合入` / `空闲`）、中栏极简简报流与拍板卡、右侧活体工作舞台与可点击 3 层执行树（支持钻取独立子任务 Diff、验证证据、多源 Diff、Checkpoint 回滚与合入）。

### V8 收口打磨（真机体验修复 + 渐进式文档整理）
- [x] 解除 `neon` 主对话与 `@单聊` 只读牢笼（默认主仓库可写与执行命令；本轮明确指示时开放 `git push` 或包发布，未授权仍拦截擅自外发；`explore` / `review` 保持只读）。
- [x] 放开 `subagentRoleIds` 留空：自动向 `astra` 与 `neon` 开放全量已注册角色及完整花名册（含模型、effort 与专长）。
- [x] `LiveStage` 节点详情全量接入 Markdown 渲染与长文折叠；执行树仅在「Diff & 交付」显示；重写 `FileBrowser`（分段胶囊切换、实时搜索、完整路径复制与全高文件预览）。
- [x] 整理全局文档为 3 层渐进式披露结构，归档旧版 `DESIGN.md` 与 M0–V7 历史验收记录。

### Strata UI 打磨与重启提示修复（2026-12-09）
- [x] 前端品牌更名 `Strata`（三层 SVG 徽标、`favicon.svg` 与动态标签页标题；npm 包名、`~/.myharness` 数据目录与 API 路径不变）。
- [x] 守护进程重启后，无未完成 `organization` 的房间直接回到 `idle`，仅落盘 `restart_detected`；新增 `POST /rooms/:id/dismiss-notice` 与紧凑可关闭提示条，`@直聊` 可从 `interrupted_on_restart` / `paused` 自动恢复。
- [x] 顶栏分段胶囊展示模式、一键收起/展开全部 Agent 对话、每条消息复制 Markdown、侧栏品牌栏收起与 `⌘\` / `Ctrl+\` 快捷键（状态持久化）。
- [x] 执行树汇总历史/直聊参与角色，支持查看本房间参与摘要与快捷切模。
- [x] 深/浅主题、三栏骨架、对话流、Composer 与工作舞台统一到现代桌面级表面层次与投影体系。

### 宿主机实测结果（2026-12-09）
- **环境**：macOS arm64 · Node.js `v24.10.0`
- **`pnpm typecheck`**：PASS（shared / server / web / scripts 全绿）
- **`pnpm --filter @myharness/web build`**：PASS，主入口 **`298.03 kB`**（gzip `93.23 kB`，无大包警告）
- **原生 `pnpm p2:accept`（真实回环 `127.0.0.1` + ACP 子进程 + Git + SQLite）**：**24/24 全绿**（4 并发 `76.55s`，含 `v8-organization` `44.70s`、`ux-v4-prism` 重启恢复/忽略提示与参与角色断言）
- **已知未覆盖边界**：
  - [ ] Windows 实机全量回归（ACP 进程启动、`taskkill /T /F`、Git 快照与中文 FTS5）
  - [ ] 真实远端 `git push` 端到端演练（当前测试仅验证 ACP 权限回调放行/拦截逻辑）
  - [ ] 原生系统通知横幅跨平台实测

### 第一波整合验收（2026-12-10）

- macOS arm64、Node.js v24.10.0。整合工作树通过 `pnpm typecheck`、`pnpm --filter @myharness/web build` 和 `pnpm p2:accept`。入口 304.25 kB，gzip 95.19 kB。27/27 套通过，四并发 90.98 秒。
- 同一份 10,000 条消息的时间线 SSR，初次渲染由 10,000 行降到 48 行。单次耗时分别为 828.6 ms 和 25.9 ms。Chrome 中间视口挂载 20 行，连续 8 次流更新期间历史正文读取 0 次，切房锚点偏移在 2 px 内。
- 三套浏览器回归分别验证滚动与分页、热切首帧和发送期间编辑、跨房间通知与静音。另用临时 Git 仓库、真实 daemon、Vite 代理和 stdio ACP fixture 串通了后台直聊提醒、点击跳转与原房间草稿恢复。
- 已覆盖队列事务回滚、重启、维护结束后继续消费，及异常 ACP 退出、角色重置、房间进程复检。首次整合验证了旧 PID 仍存活时保留待核对状态。Windows 实机、商业适配器和原生桌面通知横幅留作单独验收。

### 第一波拍板后验收（2026-12-10）

- 人工核对旧 PID 后可二次确认解绑。真实 Chrome 通过 Vite 代理连接临时 daemon 验证了 PID 展示、取消、确认后恢复原拍板卡，以及时间线审计。测试进程在解绑后仍存活。
- HTTP 与 SQLite 验证了重启前的过期确认、变化的 PID 集合、重复提交和本 daemon 托管进程的拒绝路径。注入审计写入失败后，房间状态与 PID 绑定一起回滚；成功操作重启后仍只保留一条记录。
- 最终任务工作树通过类型检查、Web 构建与四项浏览器回归。主入口 304.71 kB，gzip 95.38 kB。`pnpm p2:accept` 四并发 27/27 通过，耗时 90.99 秒。
