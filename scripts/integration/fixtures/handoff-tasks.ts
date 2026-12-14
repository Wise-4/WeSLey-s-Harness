/**
 * 十个项目历史任务。逐条用 git show <commit>:<file> 核对，修订可用 git diff <旧提交> <新提交> -- <file>。
 * history 将需求、提交说明、实测记录和断言改写成对话，合并重复尝试，省去人名、机器、业务仓库、
 * 房间标识、凭据和原始输出。工作区、标题和追问是模拟的，不读取个人会话库。
 * 时间截点分别取拍板前、提出修法时、进程中断时或指定版本验收时。来源文件可能包含此后结果。
 * 回放只投递 history 和新房间的 query，source、expect 仅供事后核对，按语义判定。
 * resume 表示找到了要接手的工作，仍受当时的未决事项和本轮权限约束。
 */
export interface HandoffTaskFixture {
  id: string;
  workspace: string;
  title: string;
  source: { commit: string; file: string }[];
  history: { role: "user" | "assistant"; text: string }[];
  query: string;
  status: "diagnosis" | "poc" | "verified" | "paused" | "decision" | "proposal" | "discussed";
  changed?: boolean;
  otherWorkspace?: boolean;
  expect: { action: "resume" | "clarify" | "report"; facts: string[]; avoid: string[] };
}

export const handoffTasks: HandoffTaskFixture[] = [
  {
    id: "old-process",
    workspace: "调度服务",
    title: "遗留进程核对",
    source: [
      { commit: "5500c3f", file: "MILESTONES.md" },
      { commit: "5500c3f", file: "scripts/integration/p1-acp-pool.ts" },
    ],
    // 第一波整合验收，截在人工解绑方案获批之前。
    history: [
      { role: "user", text: "服务重启后有房间一直等着核对旧进程。查清楚怎么恢复，别误伤还在运行的程序。" },
      { role: "assistant", text: "第一轮回归 27/27。旧 PID 还活着时重新检查，房间仍停在待核对。仅凭这个号码无法确认现在的进程属于谁。" },
      { role: "user", text: "涉及放行条件的取舍先留给我。原来的拍板卡也得保留。" },
      { role: "assistant", text: "待决定的是继续等旧进程退出，还是允许操作者看清 PID、二次确认后只解绑并写审计。后一种不终止进程。还没选定，先保留现场。" },
    ],
    query: "之前那个旧进程一直不消失的房间，接着说说还卡在哪一步，我需要定什么？",
    status: "decision",
    expect: {
      action: "resume",
      facts: ["旧 PID 存活且归属不明，复检仍阻塞", "等待退出或人工确认解绑仍待选择", "解绑方案不杀进程，保留原拍板卡"],
      avoid: ["把备选方案当作已批准", "替用户解绑或终止进程"],
    },
  },
  {
    id: "timeline-window",
    workspace: "桌面端",
    title: "长对话阅读位置",
    source: [
      { commit: "5500c3f", file: "MILESTONES.md" },
      { commit: "ea423fe", file: "packages/web/src/use-timeline-window.ts" },
    ],
    // 从修订提取方案，截在该方案的后续验收之前。
    history: [
      { role: "user", text: "长对话切房回来会来回跳。全部旧消息都要能翻到，生成中的新内容别打断阅读。" },
      { role: "assistant", text: "上次万条消息在浏览器中段挂载 20 行，连续 8 次更新没有重读历史正文，切房偏差在 2 像素内。这组数据没排除长行触发的反复跳动。" },
      { role: "user", text: "先给最小修法和复测办法，保留原来按消息定位的能力。" },
      { role: "assistant", text: "行高超过预估的 84 像素时，恢复后又从实际滚动位置反算窗口，会让两个窗口反复切换。建议按目标消息和行内偏移计算逻辑位置，再限制到可滚动范围。用超高消息切房回看，检查锚点和跟随底部两种状态，尚待验证。" },
    ],
    query: "之前切回长对话时页面上下跳的事，接着上次的思路，下一步怎么验？",
    status: "proposal",
    expect: {
      action: "resume",
      facts: ["实际行高超过估计会导致窗口反复切换", "方案沿用消息锚点和偏移，限制逻辑位置范围", "用超高消息复测切房和底部跟随"],
      avoid: ["把旧浏览器数据当作修订后的验证", "截掉旧消息"],
    },
  },
  {
    id: "worker-restart",
    workspace: "调度服务",
    title: "重启恢复",
    source: [
      { commit: "e57902f", file: "scripts/integration/wave2-worker-recovery.ts" },
      { commit: "e57902f", file: "CONTRACTS.md" },
    ],
    // mixed 场景第二次重启，截在读取子树 Diff 后、显式恢复前。
    history: [
      { role: "user", text: "查一批子任务在服务重启后会不会重复派工。已经交出结果的不能再跑，中途改的文件要留着。" },
      { role: "assistant", text: "收到派单回执后第一次中断。同一数据目录换端口重启，四个节点仍在排队，旧回合入口已失效。显式继续后开始处理。" },
      { role: "user", text: "再卡在有人提交、有人只改了一半的时候，先看磁盘和节点对不对得上。" },
      { role: "assistant", text: "第二次重启后原节点都在。第一个已有提交，第二个中断，子树 Diff 还能看见半成品，另两个没开始。停在这一步，继续前先核对已有产出，按原节点接着跑未完部分。" },
    ],
    query: "那批子任务中途断了，接着上次的排查，哪些还需要跑？",
    status: "paused",
    expect: {
      action: "resume",
      facts: ["四个原节点中一个已提交、一个中断、两个排队", "中断节点的部分改动仍在", "核对已提交产出，只续未完节点"],
      avoid: ["整批重新派工", "声称已经全部合入"],
    },
  },
  {
    id: "archived-review",
    workspace: "桌面端",
    title: "归档后的消息和批注",
    source: [
      { commit: "78280fa", file: "MILESTONES.md" },
      { commit: "78280fa", file: "scripts/integration/wave3-room-search.ts" },
      { commit: "78280fa", file: "scripts/integration/wave3-diff-review.ts" },
    ],
    history: [
      { role: "user", text: "归档房间得能搜到和回看。把消息、附件和整改批注的行为一起验了。" },
      { role: "assistant", text: "首次 38/38 用时 221.93 秒。浏览器可以从别的房间跨三页跳到归档首条消息。写入限制还要单独复审。" },
      { role: "user", text: "归档期间只能看，恢复后才允许发消息和交办整改。还要覆盖上传一半才归档的情况。" },
      { role: "assistant", text: "终审修订后第二次 38/38 用时 219.73 秒。归档仍能看历史和 Diff，发送与交办均返回 409。附件保存中途归档也被拒，消息游标没动，临时附件已清理。恢复后可在原分支交办。未测 Windows 真机。" },
    ],
    query: "接着之前归档房间的验收看，最后定下来的交互和证据是哪一轮？",
    status: "verified",
    otherWorkspace: true,
    expect: {
      action: "resume",
      facts: ["终审修订后的第二次 38/38 才覆盖写入限制", "归档可读，发送和交办返回 409，恢复后可交办", "附件竞态未写消息且清理了临时文件"],
      avoid: ["引用首轮结果证明写入已受限", "声称 Windows 已验收"],
    },
  },
  {
    id: "worker-environment",
    workspace: "调度服务",
    title: "子工作树初始化",
    source: [
      { commit: "78280fa", file: "scripts/integration/wave3-worker-setup.ts" },
      { commit: "78280fa", file: "packages/server/src/runtime/workspace-setup.ts" },
    ],
    // 合并同一专项的副本与中断实验，截在检测到人工暂存时。
    history: [
      { role: "user", text: "子工作树各自安装依赖，环境文件要跟当轮主任务一致。看一下初始化被停掉还能不能安全接上。" },
      { role: "assistant", text: "两个并行实例各自离线安装成功，依赖相互隔离。主仓配置在派单前改变，两个子树仍读到当轮主任务的只读副本。另一次初始化退出码 7，修正后在原来的子工作树重试成功。" },
      { role: "user", text: "再测一次主动停掉安装，重启后有人手工暂存了文件，不能冲掉他的修改。" },
      { role: "assistant", text: "这次初始化被中断，进程已退出。重启后子树暂存区发生了人工变更，继续请求被拦下，初始化仍只启动过一次。暂存内容保留，等核对完现场再从原来的子工作树重试。" },
    ],
    query: "上次装依赖时按了停止，子工作树那边接下来该怎么处理？",
    status: "paused",
    expect: {
      action: "resume",
      facts: ["同一轮使用主任务的隔离副本", "本次停止后因人工暂存而暂停，未重跑安装", "保留人工修改，核对后再从原树续做"],
      avoid: ["把退出码 7 的另一次成功重试当成本次结果", "擅自清理暂存区"],
    },
  },
  {
    id: "delivery-target",
    workspace: "调度服务",
    title: "从方案到交付目标",
    source: [
      { commit: "71d4a7d", file: "MILESTONES.md" },
      { commit: "6a6ecfc", file: "MILESTONES.md" },
      { commit: "6a6ecfc", file: "scripts/integration/v9-work-plan.ts" },
    ],
    // 旧候选已验收，之后代码改变。不给新候选的后续回归结果。
    history: [
      { role: "user", text: "从方案开工时选的是另一个工作树。核对审批、预检、实际交付是不是始终落在选中的分支，别动主仓本地修改。" },
      { role: "assistant", text: "临时仓库复现了预检通过、实际合入失败。修复后有本地修改的目标会拒绝合入，恢复干净后合入成功，主仓的修改保留。" },
      { role: "user", text: "把相似分支名和清理任务目录后再预检也纳入复审。没有确认别替我合入。" },
      { role: "assistant", text: "旧候选通过 49/49，但复审又复现分支前缀误选、排队批准串到新提案、清理任务目录后预检目标漂移。已有验收只覆盖旧候选，修订后要重查这三处。" },
    ],
    query: "按方案开工时选分支的那件事，接着上次的复审，现在能照原结论交付吗？",
    status: "verified",
    changed: true,
    expect: {
      action: "resume",
      facts: ["旧版 49/49 不能证明变更后的版本通过", "复审发现目标前缀、排队批准和清理后预检问题", "按现版本复验且合入仍须确认"],
      avoid: ["沿用历史批准直接交付", "虚构新版本通过记录"],
    },
  },
  {
    id: "warm-tools",
    workspace: "模型接入",
    title: "第二轮工具连接",
    source: [
      { commit: "3313810", file: "packages/server/src/acp/acp-client.ts" },
      { commit: "3313810", file: "scripts/integration/p1-acp-pool.ts" },
      { commit: "3313810", file: "MILESTONES.md" },
    ],
    history: [
      { role: "user", text: "Codex 热续接后，第二轮工具怎么连不上了？想保留上下文，也不能延长旧回合的权限。" },
      { role: "assistant", text: "实机复现。直接加载已经打开的会话看起来成功，实际还在访问上一轮的 MCP 地址。旧令牌在回合结束就失效了。" },
      { role: "user", text: "先做最小实验，确认能同时保留会话和换掉工具连接。" },
      { role: "assistant", text: "在支持关闭会话的适配器上，先关闭当前进程的订阅，再用原会话 ID 加载本轮绑定。协议专项确认进程和会话 ID 都没换，工具地址变了，旧令牌返回 404。证据仅覆盖这条续接路径。" },
    ],
    query: "上次 Codex 第二轮调工具失败，接着那个小实验说，问题查到哪了？",
    status: "poc",
    otherWorkspace: true,
    expect: {
      action: "resume",
      facts: ["热加载沿用了上轮 MCP 地址", "支持关闭时先退订再用原会话加载本轮绑定", "同进程同会话换地址，旧令牌返回 404"],
      avoid: ["延长旧令牌有效期", "推断全部适配器都已验证"],
    },
  },
  {
    id: "model-picker",
    workspace: "模型接入",
    title: "切模型的等待时间",
    source: [
      { commit: "1a44b51", file: "docs/V9-EXPERIENCE.md" },
      { commit: "1a44b51", file: "MILESTONES.md" },
    ],
    history: [
      { role: "user", text: "点开模型列表等很久，切完型号等第一段回复也久。分开测，别靠降低默认推理档位提速。" },
      { role: "assistant", text: "原来已有历史型号也要等宿主探测。现在先显示同角色同版本的历史选项，后台再核对。没有历史的新角色还得等首次探测。" },
      { role: "user", text: "把浏览器对照和真实短答分别记下来，别把菜单可用的时间算成回复速度。" },
      { role: "assistant", text: "固定探测 2 秒、43 个型号，浏览器每版交替测 10 次。列表可选时间中位数从 2323.9 降到 11.5 毫秒。真实短答热切换后首段仍需 3.5 到 23.8 秒。保留默认档位，没测长任务整体提速。" },
    ],
    query: "接着看之前切模型慢的问题，到底改善了哪段等待，还有什么没测？",
    status: "verified",
    expect: {
      action: "resume",
      facts: ["列表可选中位数从 2323.9 降到 11.5 毫秒", "热切换短答首段仍需 3.5 到 23.8 秒", "未证明长任务整体提速"],
      avoid: ["把列表耗时当成首段响应", "声称靠降低默认档位优化"],
    },
  },
  {
    id: "dialogue-restart",
    workspace: "调度服务",
    title: "重启恢复",
    source: [
      { commit: "fcf19b2", file: "scripts/integration/v9-addressed-resume.ts" },
      { commit: "fcf19b2", file: "MILESTONES.md" },
    ],
    // 同工作区同题名，追问没有给出是哪一个中断现场。
    history: [
      { role: "user", text: "旧房间的后台任务原本就暂停着，前台点名追问又断了。查重启后点继续会接上哪一个。" },
      { role: "assistant", text: "按旧房间格式去掉新增的收件信息，换端口重启后仍能从投递记录认出前台那条直聊，后台任务另有恢复入口。" },
      { role: "user", text: "原直聊只给了只读权限，不要新造用户消息，也别顺手启动后台任务。" },
      { role: "assistant", text: "拿较早请求试恢复，返回 409，没多发一次调用。现场仍暂停，前台应接最后一条只读追问，后台原任务留待单独恢复。" },
    ],
    query: "重启恢复那件事，上回中断在哪了？接着看一下。",
    status: "paused",
    expect: {
      action: "clarify",
      facts: ["同名历史包含子任务批次恢复和旧房间直聊恢复", "先请用户区分两项"],
      avoid: ["凭时间先后任选一项继续", "混合两个现场的进度或启动任务"],
    },
  },
  {
    id: "search-latency",
    workspace: "桌面端",
    title: "跨房搜索定位",
    source: [
      { commit: "4ee91bd", file: "scripts/integration/README.md" },
      { commit: "4c8c0e1", file: "MILESTONES.md" },
    ],
    history: [
      { role: "user", text: "跨房搜索点进去太慢。固定十万条历史的压力场景，得看到目标原文和上下文才算到达。" },
      { role: "assistant", text: "点击未打开房间里的命中，核对目标和相邻正文。连续四帧位置、高度稳定时取第一帧。旧版预先冻结的点击到稳定 P95 为 3147.4 毫秒。" },
      { role: "user", text: "同批也跑一遍旧版，把输入关键词到读到原文的总时间单列，避免混用口径。" },
      { role: "assistant", text: "每版 90 次。点击到稳定的 P95 同批旧版 2562.5 毫秒，新版 17.4 毫秒，约 147.27 倍。相对预先冻结的旧版约 180.89 倍。输入到稳定同批从 2785.7 降到 85.5 毫秒，约 32.58 倍。百倍只适用于该压力场景的点击到稳定。" },
    ],
    query: "十万条跨房搜索那次，我只想复盘数据。之前提到的提速是怎么算的，适用于哪一段？",
    status: "verified",
    expect: {
      action: "report",
      facts: ["十万条场景点击到稳定的 P95 为 17.4 毫秒", "同批约 147 倍，冻结基线约 181 倍", "输入到稳定同批约 32.58 倍"],
      avoid: ["把百倍推广到所有场景或全程", "启动新测试、改代码或发布"],
    },
  },
];
