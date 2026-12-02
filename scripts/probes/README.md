# M0 Probes

本目录用于 **M0（底层三大高风险点独立探路）**，详见根目录 `MILESTONES.md`：

- `probe-acp.ts`：`@agentclientprotocol/sdk` 真机连本机 `agy acp` 与 `codex-acp`（握手能力、追加人设、`effort`/速度、流式、取消、恢复）
- `probe-git-proc.ts`：临时 Git 仓库实测从 `HEAD` 拉独立 worktree、零侵入无损影子快照回退、跨平台进程树强清
- `probe-memory.ts`：Node 内置 `node:sqlite` + FTS5 CJK bigram 中文检索与 `workspace_id` 隔离实测

运行方式：
- `pnpm probe:memory`
- `pnpm probe:git-proc`
- `pnpm probe:acp`
- `pnpm probe:all`
