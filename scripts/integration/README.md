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
| `phase3-reading.ts` · `phase3-attention.ts` · `phase3-activity-browser.ts` | 长回复与只读引用草稿、已读区间与缺页、后台直聊静默、未决提醒、真实切房后接续与决定关闭、交付页键盘停止。 |
| `phase3-csv.ts` · `phase3-workbench-browser.ts` | CSV 的转义、异常与预览限制。用真实临时 Git、ACP 和 Chrome 检查版本、下载、草稿、焦点、键盘、主题和窄屏。浏览器专项先构建 Web。 |
| `phase3-acceptance-file.ts` | Git 验证原件、同任务上一版与命令失败、跨房与切版、过大和不可见文件、归档与工作区移除。 |
| `node --import tsx scripts/integration/ux-command-policy.ts` | 明确指令与否定/条件句、推送和发布授权作用域、Git 元数据与只读门禁。测试仅请求权限 |
| `node --import tsx scripts/integration/ux-folder-workspace.ts` | 普通目录浏览器创建与刷新、文件搜索和预览、子仓忽略规则、终端、重启和删除房间。先构建 Web。 |
| `node --import tsx scripts/integration/ux-multi-project-workspace.ts` | 多项目工作区原子保存、规范根去重、同名跨目录文件身份、房间主项目绑定、软删除/恢复、归档白名单 |
| `node --import tsx scripts/integration/ux-multi-project-browser.ts` | 同名工作区菜单显示不同规范路径、会话项目来源、删除确认、主项目选择，以及 320/390px 无横向溢出 |
| `node --import tsx scripts/integration/ux-multi-project-acp.ts` | 确定性 ACP 在授权直聊中修改普通文件夹及成员项目、只读回合拒绝写入，成员改动不进入主项目提交状态，Diff 按项目隔离 |
| `pnpm exec tsx scripts/integration/ux-v4-prism.ts` | 主题迁移、状态收件箱、空执行池可保存、简报与历史拍板、执行树与历史/直聊参与角色、Markdown 折叠、定向复核和失效验收状态、文件页的 SSR，以及角色创建、重启恢复与忽略提示的 HTTP 回归 |
| `node --import tsx scripts/integration/ux-v3-files.ts` | 真实 Git 目录、文件搜索与预览接口，覆盖主仓库和任务工作区、过期根目录、路径隔离和搜索限额 |
| `pnpm v4:memory:accept`、`pnpm v6:memory:accept` | 旧库迁移、FTS5、目录切片、作用域、上下文注入与撤销 |
| `node --import tsx scripts/integration/p2-git-delivery.ts` | 同起点更改交付目标、未检出分支、旧确认失效、双端 SHA、快进与合并、脏工作树保护 |
| `node --import tsx scripts/integration/v7-workbench-tools.ts` | 真实终端进程树、Checkpoint 工作树与暂存区还原、批量清理 |
| `node --import tsx scripts/integration/v7-parallel-chat-queue.ts` | 独立旁聊与 Stop、FIFO、历史分页和工作区未读推送 |
| `node --import tsx scripts/integration/p1-acp-pool.ts` | 延迟退出、槽位等待、冷加载与重启后核对。模拟 Claude 清单在首次创建和冷加载时不完整，验证补读保留原 ID、型号已存在时免补读、缺型号不回落。 |
| `node --import tsx scripts/integration/acp-turn-deadline.ts` | 握手与配置卡住、活动跨空闲周期、重复工具输出、静默长工具、总上限、Stop 与令牌撤销、真实进程退出及原树恢复 |
| `node --import tsx scripts/integration/v7-durable-message-queue.ts` | 独立 daemon 正常与异常重启、事务回滚、原始附件、并发取消与 FIFO |
| `node --import tsx scripts/integration/ux-room-notifications.ts` | 真实跨工作区 WS、单次通知、重连、异常及手动 Stop |
| `wave2-agent-history.ts` | 真实 SQLite、HTTP、Git、ACP 和浏览器；同角色两个实例、旧参与者、跨恢复历史、旧验证与子任务 Diff |
| `wave2-navigator.ts` | 170 轮真实房间，交错事件 ID、双向翻页、二次深跳、窗口外的拍板和撤销、回到最新、过期请求取消、焦点与窄屏目录 |
| `wave2-worker-recovery.ts` | 独立 daemon 在派单、子提交、父树应用窗口异常退出，换端口对账，核验调用次数、人工暂存和冲突工作树 |
| `wave2-worker-feedback.ts` | 真实 ACP 名册、按节点归因的测试、经验版本冲突、跨工作区隔离和浏览器编辑清空 |
| `wave2-composer-browser.ts` | Chromium 真实键盘、剪贴板和中文合成，验证列表、文件角色补全、附件、切房、聊天草稿与持久化 Diff 批注隔离。默认使用构建产物，追加 `--dev` 用独立缓存验证 Vite 冷启动、CodeMirror 预构建和刷新 |
| `wave3-steering.ts` | Chromium 两种发送方式、纠偏正文与附件的实际 ACP prompt、已完成节点保留、验证与独立审查中断、FIFO、并发纪元门禁及重启 |
| `wave3-decision.ts` | HTTP / SQLite 单次消费、预设附补充与自定义答复，返工上限只读复审中纠偏和更新验证命令，Chromium 提交与刷新回显 |
| `wave3-diff-review.ts` | Git 文件头显示与隐藏、单双栏切换、行锚点和版本核验、生产包交办、归档访问和恢复、整改中纠偏与中间提交归因、人工核销、批注持久化、验收树无变化或改写提交历史的拒绝路径、受保护路径历史核验、换端口重启 |
| `wave3-worker-setup.ts` | 两个并行 worker 的真实 pnpm 离线安装和局部测试、主仓配置在派单期间变化时的副本一致性、失败重试、Stop 恢复与人工暂存保护 |
| `wave3-room-search.ts` | SQLite 旧库回填和增量索引、跨工作区隔离、归档写入 409、恢复输入、直达归档原文与相邻消息、二次跳转、Worker 按需启停、取消旧请求和失败后显式重试 |
| `wave3-primary-sessions.ts` | 换端口跨波次的 ACP 会话 ID、只读终审隔离、稳定工作树切换、跨波次配置更新与旧目录保护、Chromium 手动重置 |
| `node --import tsx scripts/integration/room-command-queue.ts` | 异步屏障验证同房间命令顺序、跨房间并行、重叠批次排序、异常隔离和空闲回收，验证删除与解归档互斥、旁聊退出未确认时的主任务撤销 |
| `directed-review` | 临时仓库与真实 ACP/MCP 回合验证定向采纳、驳回、撤回与自引过滤、长房间补证、重启、排队、停止及换版晚到 |
| `acceptance-checklist` | 真实导出缺列与修复、逐项独立证据与审查观测、全非本地清单拒绝、跨环境限制、换版、旧验收恢复时重新审查及旧文本清单兼容 |
| `external-session` | 指定线程只读回放、公开文本过滤与分片、长线程尾部摘录、重读与增量、旁观客户端共用在途读取和取消、失败保留、归档和工作区移除期间的迟到结果、解绑、超时和进程回收 |
| `operator-state` | 默认团队、已读游标、迁移、并发冲突、删除与重启 |
| `room-sync` | HTTP/WS 游标补拉、版本回退、跨房间边界、目录变化、通知分级、WS 初始化与单连接发送故障隔离、文件接口失效房间和同源校验 |
| `live-diff-watch` | 编码中真实工作树的变化与删除、合并刷新、订阅隔离、重连与监听释放 |
| `review-web-browser` | Chrome 中真实任务 Diff 手动刷新、断线跨纪元后监听失败与 4.5 秒降级、混合已读批次 400 拆分恢复 |
| `vector-single-writer` | 真实 SQLite 的写回和原文校验，固定向量只测落库。实际模型另用 `scripts/probes/probe-recall.ts` |
| `pnpm probe:acp` | 连接本机已认证订阅 CLI，验证实际适配器能力 |

普通集成测试使用本地确定性 ACP 子进程、隔离的 Git 仓库和 SQLite。商业模型探针与 Windows 桌面实机验收单独记录。

### 浏览器交互回归

`pnpm p2:accept` 先构建 Web，再以四并发运行 [回归清单](../run-integration.ts)。新增浏览器用例使用锁定的 Playwright，可用本机 Chrome，或先运行 `pnpm exec playwright install chromium` 安装匹配的 Chromium。`MYHARNESS_CHROMIUM_EXECUTABLE` 可指定其他安装位置。各专项可用 `node --import tsx scripts/integration/<文件名>` 单独执行。

下列用例使用临时浏览器配置和回环端口。单独运行前先执行 Web 构建。前两项可用 `MYHARNESS_PLAYWRIGHT_MODULE` 指定已有的 Playwright 安装路径。最后一项也可在命令后追加 Chrome 或 Chromium 可执行文件路径。

```text
node --import tsx scripts/integration/ux-room-switch-browser.ts
node scripts/integration/ux-room-notifications-browser.mjs
node --import tsx scripts/integration/ux-chat-timeline-browser.ts
```

切房和时间线已纳入完整回归。阅读设置用例逐条核对非 GET 请求，只有打开房间对应的已读游标更新，不得发消息或改变团队。断线错过超过一页的拍板答复和记忆撤销时，按事件 ID 补状态，不重拉正文。切房用例通过可控 HTTP 和 WS 时序验证热切首帧、草稿、断线重连、迟到响应和历史窗口恢复。时间线用例检查万条事件下的挂载量、流更新期间历史正文读取次数、阅读锚点漂移和不连续快照。通知用例覆盖交互与权限。以相同的 Playwright 配置运行 `node --import tsx scripts/integration/p1-acp-pool.ts --browser`，可经由真实 daemon 和 Vite 代理验证人工解绑的 PID 展示、取消、二次确认及时间线记录。系统桌面横幅及商业模型单独实机验收。

### 跨房间历史定位基准

从生产构建加载完整服务，使用独立的 Git 仓库、SQLite 和 Chrome。将每版完整检出放在不同目录，分别安装和构建，再运行相同的驱动。历史对照环境变量只供旧版进程选用 Astra。

```bash
node --import tsx scripts/integration/history-jump-benchmark.ts --sizes 200,1000,10000 --samples 5 --warmup 1 .
node --import tsx scripts/integration/history-jump-benchmark.ts --engineering --sizes 10000 --samples 5 --warmup 1 .
node --import tsx scripts/integration/history-jump-benchmark.ts --primary --sizes 100000 --samples 30 --warmup 1 .
```

压力档在改动前锁定为 10 万条中性消息，点击此前未打开房间里的第 9 条命中。默认动效，校验目标原文和相邻正文，目标消息连续四帧位置与高度变化不超过 0.5 px 时取首帧。独立启动三组，排除预热，合并 90 个样本取升序第 86 个值。输入到搜索结果、点击到首帧、稳定可读、总时间和数据量分开报告。不要把这个压力档当作所有房间的体验。

冻结驱动的 `historyRequests`、`prefetch` 和 `apiBytes` 只覆盖页面的资源计时。Worker 读取原文时，另用 Playwright 监听网络请求，并在 Worker 内记录 `PerformanceResourceTiming`。用各自的 `performance.timeOrigin` 换算到同一时间轴，核对请求发生在点击后。按原有统计截止点，把 Worker 的 `encodedBodySize` 加到页面的字节数上。保留原始结果，单列补测，不能将页面里的 0 次解读为免请求。

## 按行为核对旧流程退出

| 需要保留的行为 | 测试入口 |
| --- | --- |
| 数据隔离，旧库不能进入恢复与队列 | `v1-storage-git` |
| 主脑点名、执行池与独立验收 | `v9-single-lead`、`v9-team-editor-browser`、`v9-work-plan` |
| 派单恢复、冲突与重复授权 | `wave2-worker-recovery`、`v9-conflict-recovery`、`v9-operator-messages` |
| 自由答复、纠偏与归档只读 | `wave3-decision`、`wave3-steering`、`wave3-diff-review` |
| 角色提示隔离与跨轮写者会话 | `wave2-worker-feedback`、`wave3-primary-sessions` |

旧版特有的短任务派单、Neon 终审和版本切换随旧流程退出。通用用例改用实际工程动作，不能用旧套件数量代替行为核对。

## 对话与工程专项

方案授权回归覆盖活动时的重复批准和排队、错误或否定目标、工作树前缀歧义、已批准方案的首个隔离回合，以及换话题和移除检出目录后原验收提交的交付目标。完整的[真实委派探针](../probes/README.md#真实委派到分支交付)需显式开启，日常回归只使用确定性 ACP。

模型设置相关回归覆盖 `personal-room` 中 Codex 宿主优先级、`p1-acp-pool` 中可选继承与显式参数拒绝，以及 `v9-conversation-browser` 中的模型刷新和档位切换。`v9-addressed-resume` 覆盖带冒号、带「请」的只读指令、多行限制、读写模式切换及旧排队记录的收件人与权限。`v9-work-plan` 核对直聊调查实际读到未提交的项目修改。

可单独运行 `node --import tsx scripts/integration/<名称>.ts`。常规集成使用真实 ACP 协议测试子进程、临时 Git/SQLite，不消耗商业模型配额。

| 名称 | 核对的用户路径 |
| --- | --- |
| astra-delegation | 两种中文派工、非主脑转交提案、指定执行与审查、错误换人拒绝、模型配置失败与同节点恢复、宿主排队越过空闲时限、无工具的审查错误暂停、只补审查回执、原实施提交复用、新分支预检和真实合入。覆盖方案撤回、任务结束时直聊继续、脏文件保留、旧页面过期、启动新任务和重启。 |
| v9-collaboration | 覆盖长提案与 Git 目标隔离、推荐与用户选择、冲突引用、只读、委派、旁聊、重试、重启、过期版本、核对回执前后停止、适配器取消、异常、固定提交的文件核对与证据关联。`v9-conversation-browser` 验证收起分支设置时直接发送、自动补充和纠偏的纪元、网络重试与版本变化、复核原件与展开详情。 |
| astra-reading-browser | 生产构建中验证三种字体、字号与恢复默认，核对面板对齐、输入区高度、分段用时和总用时。鼠标与键盘双向换位，检查草稿、长对话锚点、独立宽度、刷新和 320 至 1051 像素下的目录与抽屉，核验没有额外写请求。 |
| astra-workbench-browser | 短答、Markdown 长答、引用追问、候选文件与未测项、原文、并行进度、独立停止、窄屏显示和滚动回底。查看进展以及拖动换位不预取 Diff。 |
| astra-memory-browser | 候选确认、改写、忽略和撤销。检查跨项目归档原话、返回锚点、编辑时的版本冲突与索引状态。 |
| astra-recall | 可写直聊自动沉淀、临时与只读反例、撤销后重放、推断需确认、同一角色降级、跨项目只读、续接后不得把外部原件变成提案、删除后撤销不得复活。 |
| astra-preferences | 分句长期偏好、临时与否定反例、同义重复、替换前版本核对、旧库迁移、跨房确认与删除后重放。 |
| `astra-dialogue` | 确定性 Codex ACP 子进程、临时 Git 与 SQLite。相同房间内的追问、接手、退出接手、权限切换和重启沿用同一原生 ID。校验加载失败、空答、材料撤销和主动重置。支持普通文件夹的版本另运行 `node --import tsx scripts/integration/astra-dialogue.ts --folder`。 |
| astra-handoff | [十个历史任务](fixtures/handoff-tasks.ts) 的原件、只读 ACP 新会话、零工具、同名选择与重试、工作区范围、提交和脏树、旧库回填、排除与删除。此项验证交付的事实和状态，回答质量另用[真实模型探针](../probes/README.md#十个跨会话任务)。 |
| astra-handoff-browser | 浏览器核对卡片与原件、选择后草稿保留、503 重试、旧方案审批隔离、经验分页与恢复、候选替换和撤销、320 与 390 像素暗色窄屏。 |
| v9-model-picker-browser | 在 Chrome 中阻塞探测，验证房间历史、空房间的同版本选项、适配器隔离、旧请求失效、部分目录、422 后刷新失败以及最终保存内容。 |
| v9-first-response | 在临时 Git 仓库与 ACP 子进程内卡住建立和恢复会话，验证首屏提示、刷新、首个工具与正文的时间顺序、在线发送不重读历史、换型号保留进程和会话、联动配置出错禁止发送、早停后保留取消标记。用旧格式检查点验证首次换型号继续原线程、改为只读时单独开会话。 |
| v9-addressed-resume | 真实项目目录写入、换端读回、直聊续接增量材料、原主任务保持暂停、两个 WS 与列表投影一致，以及断连后的核对不重写。 |
| v9-conversation-browser | 收件人与状态、后台暂停时结束确认与取消、运行中结束请求、延迟加载输入框不遮挡末行、后台暂停折叠、恢复、实时帧竞态、方案原文跳转、按分支授权、草稿保存、任务依赖、冲突、补充、按需加载 Diff、窄屏验收、调整交付目标并重新确认。按三个慢回合的时长与工具数重建进展，核对最新并行活动和记录入口。 |
| v9-tool-continuation | 真实 ACP 失败/拒绝后的有限补答、部分输出、Stop、鉴权、断连、已派工或写入不重放。 |
| v9-operator-messages | 普通消息→提案→go，重复提交、并发点名追问、补材和重启后的请求回执。 |
| v9-work-context / v9-cutoff-replay | 有界召回、长选项、复核角色和版本、限制替换、过期和未来证据、旧尝试未知、冷启动与 Mine 截止点对照。 |
| v9-engineering-ownership | 三类结案、独立审查、审查恢复状态、修订撤销、相同树复验、Astra 直接结案。 |
| v9-publication-recovery | Git 引用已发布、SQLite 事务未完成时只补结算；未确认写入先核对；晚到补材刷新审查与接受。 |
| v9-work-plan | 验证同键派工幂等、保护未出场的审查者、调查消息不重复通知、鉴权错误归因。Astra 直聊调查和提案 → 普通消息批准 → 同仓 linked worktree 派工。验证冷启动续接、Neon 并行问进度、目标基线、重复批准、失败后对话恢复、A/B/C 的执行次数和输入提交。实测旧方案与移动基线拒绝、脏树拦截、还原后实际合入目标工作树。 |
| v9-conflict-recovery | 四个真实 Git 文本冲突由 Astra 修复；依赖只能消费验证后的父树提交，核对工作区通知数量。 |
| v9-memory-feedback | 偏好来源、删除与撤销、旧库迁移、跨房同名节点、配置归因、独立测试、选人建议门槛和重试成本。 |
| v9-single-lead | 单主脑普通首句、个人偏好、授权、同角色独立派工与审计、主脑读取外部原件后由同一角色执行和独立审查、验收后简报事务中断、目标变化时补回结论。 |
| v9-team-editor-browser | 真实 Astra 服务、当前及新房间默认团队、Unicode 昵称，含按配置查看派工档案、未知配置和键盘操作。 |
| v9-operator-instructions | 全局个人指令作用域、双窗口并发编辑、旧版本冲突、清空、冷启动、会话隔离、只读约束与默认团队。 |
| v9-acp-recovery | ACP 临时握手错误、配置请求遇到 503 重建一次且只发送一个提示、加载原 ID、缺方法、错 ID、旧 MCP 令牌、总时限、Stop 与提示后不重放。 |

离线示例：`python3 scripts/analysis/worker-feedback.py --database <SQLite路径> --workspace-id <工作区ID>`；额外传 `--duckdb <独立分析文件>` 时才需本机 Python 安装 DuckDB。对账测试：`uv run --no-project --isolated --with duckdb==2.0.1 python scripts/analysis/test-worker-feedback.py`。

真实模型另行运行 `node --import tsx scripts/probes/probe-astra-live.ts`（需已配置 Codex/Astra、agy/Gemini 及对应认证；`MYHARNESS_LIVE_ROLES_DB` 可指定只读角色来源）。它自建两个真实 Git 树和验证记录，检查 go、并发咨询及润色，关闭后清理认证副本。该命令消耗模型配额，不加入常规回归。

一次同题三入口探针：`node --import tsx scripts/probes/probe-codex-comparison.ts`。设置 `MYHARNESS_CODEX_EXECUTABLE` 为与适配器兼容的 Codex 绝对路径（本案 0.172.0）。同一份公开材料分别交给 Codex exec、直连 Codex ACP 和工作台里的 Astra 旁聊。每臂独立会话，记录答案、六个指定事实、工具调用及耗时；不等价的系统提示/工具集在输出里注明，不作通用性能排名。
