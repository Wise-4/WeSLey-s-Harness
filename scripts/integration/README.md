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
| `node --import tsx scripts/integration/p1-acp-pool.ts` | 延迟退出、多个槽位等待者、冷加载失败后重置、重启后的 PID 复检、人工解绑、过期确认拒绝及持久审计 |
| `node --import tsx scripts/integration/acp-turn-deadline.ts` | 握手与配置卡住、活动跨空闲周期、重复工具输出、静默长工具、总上限、Stop 与令牌撤销、真实进程退出及原树恢复 |
| `node --import tsx scripts/integration/v7-durable-message-queue.ts` | 独立 daemon 正常与异常重启、事务回滚、原始附件、并发取消与 FIFO |
| `node --import tsx scripts/integration/ux-room-notifications.ts` | 真实跨工作区 WS、单次通知、重连、异常及手动 Stop |
| `wave2-agent-history.ts` | 真实 SQLite、HTTP、Git、ACP 和浏览器；同角色两个实例、旧参与者、跨恢复历史、旧验证与子任务 Diff |
| `wave2-navigator.ts` | 170 轮真实房间，跨页跳转、过期请求取消、焦点与窄屏目录 |
| `wave2-worker-recovery.ts` | 独立 daemon 在派单、子提交、父树应用窗口异常退出，换端口对账，核验调用次数、人工暂存和冲突工作树 |
| `wave2-worker-feedback.ts` | 真实 ACP 名册、按节点归因的测试、经验版本冲突、跨工作区隔离和浏览器编辑清空 |
| `wave2-composer-browser.ts` | Chromium 真实键盘、剪贴板和中文合成，验证列表、文件角色补全、附件、切房和 Diff 草稿 |
| `wave3-steering.ts` | Chromium 两种发送方式、纠偏正文与附件的实际 ACP prompt、已完成节点保留、验证与旧终审中断、FIFO、并发纪元门禁及重启 |
| `wave3-decision.ts` | HTTP / SQLite 单次消费、预设附补充与自定义答复，返工上限只读复审中纠偏和更新验证命令，Chromium 提交与刷新回显 |
| `wave3-diff-review.ts` | Git 行锚点和版本核验、生产包交办、归档访问和恢复、整改中纠偏与中间提交归因、人工核销、旧草稿、验收树无变化或改写提交历史的拒绝路径、受保护路径历史核验、换端口重启 |
| `wave3-worker-setup.ts` | 两个并行 worker 的真实 pnpm 离线安装和局部测试、主仓配置在派单期间变化时的副本一致性、失败重试、Stop 恢复与人工暂存保护 |
| `wave3-room-search.ts` | SQLite 旧库回填和增量索引、跨工作区隔离、归档后消息返回 409，恢复前后的输入状态，以及 Chromium 中英搜索与跨三页跳回归档消息 |
| `wave3-primary-sessions.ts` | 换端口跨波次的 ACP 会话 ID、只读终审隔离、稳定工作树切换、跨波次配置更新与旧目录保护、Chromium 手动重置 |
| `pnpm probe:acp` | 连接本机已认证订阅 CLI，验证实际适配器能力 |

普通集成测试使用本地确定性 ACP 子进程、隔离的 Git 仓库和 SQLite。商业模型探针与 Windows 桌面实机验收单独记录。

### 浏览器交互回归

`pnpm p2:accept` 先构建 Web，再默认运行 38 套回归。新增浏览器用例使用锁定的 Playwright，可用本机 Chrome，或先运行 `pnpm exec playwright install chromium` 安装匹配的 Chromium。`MYHARNESS_CHROMIUM_EXECUTABLE` 可指定其他安装位置。各专项可用 `node --import tsx scripts/integration/<文件名>` 单独执行。

下列第一波独立用例使用临时浏览器配置和回环端口。先执行 Web 构建；前两项读取已有的 Playwright 安装，可用 `MYHARNESS_PLAYWRIGHT_MODULE` 指定其模块路径，`MYHARNESS_CHROMIUM_EXECUTABLE` 可指定浏览器可执行文件。

```text
node --import tsx scripts/integration/ux-room-switch-browser.ts
node scripts/integration/ux-room-notifications-browser.mjs
node --import tsx scripts/integration/ux-chat-timeline-browser.ts "<Chrome 或 Chromium 的可执行文件>"
```

分别覆盖热切首帧与草稿、通知交互与权限、长时间线阅读锚点与流更新。以相同的 Playwright 配置运行 `node --import tsx scripts/integration/p1-acp-pool.ts --browser`，可经由真实 daemon 和 Vite 代理验证人工解绑的 PID 展示、取消、二次确认及时间线记录。系统桌面横幅及商业模型单独实机验收。
