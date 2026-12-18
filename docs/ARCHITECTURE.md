# myHarness 本地架构

[使用与配置](OPERATIONS.md) · [接口与存储契约](../CONTRACTS.md) · [回归入口](../scripts/integration/README.md)

## 一次委托

用户在房间里直接对话。Astra 可以给出有来源的诊断、最小实验或待批准的提案。启动工程后，执行和验收绑定任务、要求和代码版本。默认由 Astra 答复，用户配置的 Neon 可以接待或协助说明。

```mermaid
flowchart LR
    User[工作区与房间] -->|HTTP / WS| Room[RoomRuntime]
    Room -->|消息和回执| State[(SQLite)]
    Room -->|直聊| Agent[TurnRunner]
    Room -->|授权工程| Org[Organization]
    Org -->|实施与独立审查| Agent
    Org --> Delivery[DeliveryService]
    Delivery --> Trees[Git 工作树]
    Agent -->|ACP stdio| Host[本机模型宿主]
    Host -->|当轮令牌| Tools[McpBridge]
    Tools --> Room
    Tools --> Recall[本轮记忆权限]
    Recall --> State
    Recall -->|按需| Vector[本地 WASM Worker]
    Room -->|答复后| Keep[偏好、事实与候选]
    Keep --> State
```

## 去哪里修改

| 模块 | 维护的行为 |
| --- | --- |
| [共享类型](../packages/shared/src/index.ts) · [消息路由](../packages/shared/src/message-route.ts) | 前后端共用的收件人、房间与执行契约，无 Node 依赖 |
| [RoomRuntime](../packages/server/src/runtime/room-runtime.ts) | 接受消息、持久队列、批准和纠偏、直聊焦点、Stop、恢复与推送 |
| [Organization](../packages/server/src/runtime/organization.ts) · [任务依赖](../packages/server/src/runtime/work-plan.ts) | 调查、工程阶段、并行分工、冲突、回归与独立审查 |
| [TurnRunner](../packages/server/src/runtime/turn-runner.ts) · [ACP 池](../packages/server/src/acp/acp-session-pool.ts) | 进程槽、会话选择、首段计时、工具范围与退出核查 |
| [工作上下文](../packages/server/src/runtime/work-context.ts) · [存储](../packages/server/src/storage/store.ts) | 原话、任务回执、知识与检索范围 |
| [交付](../packages/server/src/runtime/delivery-service.ts) · [Git](../packages/server/src/git/git-guard.ts) | 工作树、环境副本、检查点、Diff、批注与本地合入预检 |
| [HTTP](../packages/server/src/transport/http-server.ts) · [MCP](../packages/server/src/transport/mcp-bridge.ts) | 传输边界、输入校验、回合令牌与工具动作 |
| [Web](../packages/web/src/App.tsx) · [房间连接](../packages/web/src/use-room.ts) | 阅读位置、草稿、快照、增量帧与按需加载 |
| [答复](../packages/web/src/Answer.tsx) · [进展](../packages/web/src/RoomProgress.tsx) · [目录](../packages/web/src/use-room-directory.ts) | 按技术结果 ID 对照简报与未测范围，目录和任务时间线复用增量查询 |
| [沉淀](../packages/server/src/runtime/retention.ts) · [本轮记忆](../packages/server/src/runtime/turn-memory.ts) · [召回](../packages/server/src/runtime/recall.ts) | 证据与候选、来源权限、词法和语义候选的合并 |
| [工作经验](../packages/server/src/runtime/task-memory.ts) · [索引](../packages/server/src/storage/task-index.ts) · [接手](../packages/server/src/runtime/handoff.ts) | 把原始委托和回执投影成可核查的任务。按意图发起只读查询，复核版本与权限 |
| [接手卡](../packages/web/src/Handoff.tsx) · [任务详情](../packages/web/src/TaskNote.tsx) | 工作面板按需加载当前与历史来源，记忆面板按项目分页，沿用历史定位和阅读锚点 |

## 对话和工作面板

[Chat.tsx](../packages/web/src/Chat.tsx) 从同一个事件窗口生成对话消息和工作记录。对话复用虚拟列表与原始消息 ID，直接呈现正文。当前接手、决策、处理过程和记录通过 React Portal 放入 [Inspector.tsx](../packages/web/src/Inspector.tsx)。同一答复的附属回执使用独立 DOM 标识，点击工作原件会定位到相邻对话。两个滚动区分别保留阅读位置。

[App.tsx](../packages/web/src/App.tsx) 通过网格换位，保持编辑器、未发送草稿和订阅身份。宽度不足时改用抽屉。[themes.ts](../packages/web/src/themes.ts) 在首次渲染前载入浏览器偏好。界面、正文、代码使用各自的字体设置，不请求远端字体。

[虚拟列表](../packages/web/src/use-timeline-window.ts) 在滚动容器和正文挂载时注册尺寸监听。行高更新时沿用同一监听器，使用最新的定位逻辑，避免重新注册触发的首测覆盖用户滚动。[进展](../packages/web/src/RoomProgress.tsx) 复用房间已有的版本证据和回合计时，文件和耗时的展示条件见 [Web 客户端约定](../CONTRACTS.md#web-客户端)。

## 从搜索到原文

搜索面板启动空闲的[历史读取线程](../packages/web/src/history-worker.ts)，选中目标后从房间内的复合索引读取邻近正文。Worker 未就绪时页面直接读取。旧阅读窗口和最新消息分别保存，房间内的 `seq` 相连时合并。WS 推送序号只用于对齐实时快照。断线跨过整页时，仅为仍缺失的拍板与撤销状态补查。拆分窗口可向前、向后翻页，也可直接回到最新。停留在旧窗口时，导航目录在首次交互时读取。房间快照只提供待确认记忆的数量与是否存在提案，核实分支和读取候选内容都按需进行。

[时间线](../packages/web/src/use-timeline-window.ts) 记录当前消息与像素偏移。虚拟行卸载时保留展开状态。流式长答从顶层正文空行划分稳定段落，围栏和跨段引用由 Markdown 解析器处理整篇。流式更新不重复解析历史正文。

## 对话与恢复

房间保存人的对话。模型的原生会话属于特定角色、目录和权限。直聊用 `room_dialogue_sessions`，工程写者用 `room_role_sessions`。同角色的临时分析、并行执行与独立审查不会改写持久写者的检查点。

兼容的宿主可以加载已有会话。上次交付确认后只补充新增材料。无法续接时按可见截止点组装有限的公开原话、约束和验证回执。个人指令按生效修订和当轮职责加载。见 [记忆与检索](MEMORY-RETRIEVAL.md)。

主动停止先撤销当轮 MCP 令牌，再取消并核查进程。旧 PID 归属不明时保留现场。只有明确在发送前发生的临时连接故障才尝试自动重连。可能产生写入的请求中断后，先检查已有产出。

#### 结束任务

RoomRuntime 按任务来源和授权纪元拒绝过期操作。活动主任务结束时复用进程退出核查和工作树检查点，保持直聊活动。结束记录与新状态同一事务提交，清除旧的提案和任务指针。仍有独立交付的保留验收信息。原主树保持原路径，新任务目录使用房间 ID 和授权纪元区分。记录保留在时间线上，结束项默认排除自动接手。

## 从历史委托到新会话

1. 相关事件与待整理的事件号在同一 SQLite 事务落库。服务每批最多处理 12 项，出错或重启保留未消费的引用。材料来自公开事件和对应的测试、独立审核回执。已验收后即使简报中断，仍保留验收结论。普通发送不等待整理或语义推理。
2. 用户要求接手时，由当前 Astra 在可见事件上界内查找其他会话。索引中的任务按主题、原始目标和证据匹配，时间只辅助排序。用户限定当前项目时在查询前限制范围。检索与原件撤销检查分离，详情只展示部分原件，撤销核验覆盖全部依赖。
3. 检索与 ACP 握手并行，界面按活动回合读取一次预览。正式投递前重新核对原件、Git 提交、树与未提交修改。只向临时只读会话交付有限摘要，不加载或保存原生检查点，不提供 MCP。回执只保存来源号。用户选择、继续追问、重新打开卡片时再查来源与版本。执行需在原房间恢复，或在本房间另行审阅并批准具体方案。

## 从日常对话到执行

[前后端共享判定](../packages/shared/src/delegation.ts)仅从本轮原话识别明确委派。对话本身仍有独立的收件人。用户明确要求实施时，RoomRuntime 记录原收件人与指定执行、审查角色，沿用同一工程任务和请求去重。其他表达可由前台角色调用 `propose_work`，把分工、新分支和基线交给用户核对。普通角色不因此获得跨项目历史、个人偏好写入或后台派工权。Organization 在启动实施、登记任务、接受结果和发布前核对分工。强制派工的首轮调度使用私有检出。

[分支设置](../packages/web/src/use-proposal.ts)同时服务于方案按钮和输入框。已检出的本地分支可作交付目标，其他本地分支可作起点。新目标先以路径、分支、基线 SHA 和待创建标记落库，创建后再核对 Git 注册，进程中断后只复用匹配的检出。命名交付树独立于受管任务树。初始化的环境副本仍从会话主项目读取。

Claude ACP 新进程只向该子进程传入所选型号，按标准 ACP 配置回执核实，失败保留 RPC 详情。排队不创建第二个同样的请求，停止与总时限保持生效。

## 从计划到验收

1. RoomRuntime 固定提案版本、目标分支与提交，记录操作者原话和请求回执。排队时冻结收件人。纠偏在同一事务写入新要求并推进授权纪元。
2. Astra 可以自行实现，也可以按依赖和写入范围并行派工。每批从同一个 Git 基线出发。主树和子树分别使用环境副本。交付回执绑定实际节点、尝试、执行命令和提交。
3. 已通过的上游产出可以复用。子树合并出现冲突时，Astra 先在父树解决并验证。恢复时按持久记录与 Git 引用对账，避免重复执行已经成功的工作。
4. 守护进程核对验证前后的 HEAD、索引与工作树。独立会话在私有检出中检查相同候选。结论与验收修订不匹配时重新验证。Astra 接受后发布本地任务提交，合入目标分支仍需单独预检和确认。

5. 发布时将来源事件、提案和起点保存到 `deliveryTarget`，后续对话可独立更新 `organization`。DeliveryService 从同库本地分支选出仍在起点的候选。调整目标沿用交付锁，检查新工作树并生成新的确认版本。此步骤不移动分支引用。

进展面板复用 `turn.progress`、`agent.chunk` 与本任务回执。宿主队列信号和首次工具活动由 TurnRunner 计时，前端按更新时间选最近的工具。独立审查遗漏回执时，只有工具全部成功、原候选与私有检出仍一致才允许原会话补交一次。恢复审查不会再次派发已整合的实施节点。

Astra 选人沿用工作区内的节点记录。配置一致且有至少三个独立测试结果的实现节点才提供建议。用户点名后不注入建议，服务端继续校验指定执行者和审查者。

## 数据与进程边界

- [启动入口](../packages/server/src/index.ts) 在申请写锁前检查旧库，保留原目录。随后独占 Astra 数据目录，在 SQLite 事务内完成建表与升级。
- [权限回调](../packages/server/src/runtime/permission-policy.ts) 校验工具用途、只读操作、Git 元数据和受管记忆路径。可写回合支持本地工具，提示词中的远端操作约定并非操作系统级隔离。
- [ProcessSupervisor](../packages/server/src/process/process-supervisor.ts) 管理进程树，POSIX 使用独立进程组，Windows 使用 `taskkill /T /F`。终端、工作树维护、回滚与合入共享房间维护边界。
- Web 通过当前房间与工作区活动两条连接接收更新。持久事件与实时帧分别按事件 ID 和推送序号处理。变更面板打开后才加载 Diff，工作台按需展开原文与角色历史。
