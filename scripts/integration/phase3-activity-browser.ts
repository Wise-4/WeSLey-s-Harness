import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { RoomDetail } from "../../packages/web/src/shared/types.js";
import { openWorkbench } from "./fixtures/workbench.js";
import { installShortTaskTeam, configureTestRoom } from "./short-task-peer.js";

const { root, server, ws, api, page, base, errors, mutation, close } = await openWorkbench();
try {
  const create = (title: string) => api<{ id: string }>("/workspaces/" + ws.id + "/rooms", { title });
  const front = await create("当前工作");
  const pending = await create("下载范围待确认");
  const quiet = await create("旁聊与进度");
  const roles = async (handle: string, args: string[]) => api<{id:string}>("/roles", {
    handle, displayName: handle, rolePrompt: "Phase 3 test peer", acpCommand: process.execPath,
    acpArgs: ["--import", import.meta.resolve("tsx"), ...args],
  });
  const lead = await roles("dispatcher", [fileURLToPath(new URL("ux-room-notifications.ts", import.meta.url)),
    "--room-notifications-acp", "dispatcher"]);
  const side = await roles("side", [fileURLToPath(new URL("v7-durable-message-queue.ts", import.meta.url)),
    "--peer", root]);
  const team = await installShortTaskTeam(server.url, lead.id);
  for (const r of [pending, front, quiet]) await configureTestRoom(server.url,r.id,{...team, subagentRoleIds:[...team.subagentRoleIds, side.id]});
  const read = (id: string) => api<RoomDetail>("/rooms/" + id + "?includeDiff=false");
  const send = (id: string, text: string) => api("/rooms/" + id + "/messages",
    { text, ...(!text.startsWith("@") && { mode:"work" }) }, 202);
  const waitState = async (id: string, check: (room: RoomDetail) => boolean) => {
    const deadline = Date.now() + 20_000;
    for (;;) {
      const room = await read(id);
      if (check(room)) return room;
      assert(Date.now() < deadline, JSON.stringify([room.status,room.taskState.pauseReason]));
      await delay(90);
    }
  };
  await page.goto(base + front.id);
  const nav = (text: string) => page.locator(".mh-room-link").filter({ hasText: text });
  await nav("当前工作").waitFor();
  const prompt = page.getByRole("textbox",{name:"发消息"});
  await prompt.waitFor();
  const notifications = page.locator(".mh-toast");
  await send(quiet.id,"@dispatcher 查看当前进展");
  await waitState(quiet.id,room => !room.hasActiveJob && room.events.some(e=>e.kind==="agent_message"));
  await nav("旁聊与进度").locator(".mh-room-unread").waitFor();
  assert.equal(await notifications.count(),0,"a normal background reply must stay quiet");
  // Enter once so the server records an actual read checkpoint, then let work advance off-screen.
  await send(pending.id, "@dispatcher 先读一遍需求");
  const initial = await waitState(pending.id, r => !r.hasActiveJob && !!r.events.find(e => e.kind === "agent_message"));
  const last = initial.events.findLast(e => e.kind === "agent_message")!.id;
  await nav("下载范围待确认").click();
  const waitRead = async (id: number) => {
    const until = Date.now() + 5_000;
    while (((await api<{readActivity:Record<string, number>}>("/operator-state")).readActivity[pending.id] ?? 0) < id) {
      assert(Date.now() < until, "operator checkpoint did not advance to " + id);
      await delay(80);
    }
  };
  await waitRead(last);
  await nav("当前工作").click();
  await nav("当前工作").and(page.locator('[aria-current="page"]')).waitFor();
  await send(pending.id,"NOTIFICATION_DECISION");
  const decision = await waitState(pending.id,room => !!room.taskState.organization?.decision);
  await notifications.filter({hasText:"下载范围待确认"}).waitFor();
  await send(quiet.id,"@dispatcher 再说明一下");
  await waitState(quiet.id,room => !room.hasActiveJob && room.events.filter(e=>e.kind==="agent_message").length>=2);
  assert.match(await notifications.innerText(),/下载范围待确认/u);
  await nav("下载范围待确认").click();
  await page.getByText("Which option?",{exact:false}).first().waitFor();
  const summary = page.locator(".mh-return-summary");
  await summary.getByText("上次之后", { exact: true }).waitFor().catch(async error => {
    console.log({ last, entry: await summary.allTextContents(), cursor: await api("/operator-state"),
      events: decision.events.map(({id, seq, kind}) => [id, seq, kind]) });
    throw error;
  });
  await waitRead(decision.events.find(e => e.kind === "decision_requested")!.id);
  assert.match(await summary.innerText(), /Which option\?/u);
  await nav("下载范围待确认").locator(".mh-room-attention").waitFor();
  await page.getByRole("button", { name: "打开交付验收" }).click();
  const panel = page.getByRole("dialog", { name: "交付验收" });
  await panel.getByText(/Which option\?/u).waitFor();
  await panel.getByRole("button", { name: "处理决定", exact: true }).first().click();
  await panel.waitFor({ state: "hidden" });
  assert.equal((await read(pending.id)).taskState.organization?.decision?.id,decision.taskState.organization?.decision?.id);
  await nav("当前工作").click();
  await prompt.waitFor();
  await nav("旁聊与进度").click();
  const verify = page.getByRole("button", { name: "带入核实草稿" }).last();
  await verify.click();
  await page.locator(".mh-draft-quote").waitFor();
  assert.match(await prompt.innerText(), /请只读核实/u);
  assert.deepEqual(mutation, [], "quoting or viewing a decision should not dispatch");
  await nav("当前工作").click();
  await nav("当前工作").and(page.locator('[aria-current="page"]')).waitFor();
  // Delay only the real acknowledgement. Even while the submit action is busy, Stop must reach the daemon.
  let firstStop = true;
  await page.route("**/api/rooms/" + front.id + "/stop", async route => {
    if (!firstStop) return route.continue();
    firstStop = false;
    await route.abort();
  });
  let release!: () => void;
  const receipt = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/rooms/" + front.id + "/messages", async route => {
    const response = await route.fetch();
    await receipt;
    await route.fulfill({ response });
  });
  await prompt.fill("@side HOLD_NORMAL");
  await prompt.press("Enter");
  await waitState(front.id,room => !!room.hasActiveJob && room.liveTurns.length>0);
  const open = page.getByRole("button",{name:"打开交付验收",exact:true});
  const dialog = page.getByRole("dialog",{name:"交付验收"});
  const chatStop = page.locator(".room-header").getByRole("button", {name: "全部停止"});
  await chatStop.waitFor();
  assert(await chatStop.isEnabled(), "the pending message must not block Stop in conversation");
  await open.click();
  const stop = dialog.getByRole("button",{name:/停止/u}).first();
  await stop.waitFor();
  // Abort a real network request and check its error inside the modal before retrying.
  await stop.click();
  await dialog.getByRole("alert").filter({ hasText: "停止失败" }).waitFor();
  assert((await read(front.id)).hasActiveJob);
  await stop.focus();
  await page.keyboard.press("Enter");
  await waitState(front.id,room => !room.hasActiveJob && room.events.some(e=>e.kind==="stopped"));
  const acknowledged = page.waitForResponse(response => response.url().endsWith(front.id + "/messages"));
  release();
  assert.equal((await acknowledged).status(), 202);
  await page.keyboard.press("Escape");
  await dialog.waitFor({state:"hidden"});
  await page.reload();
  await nav("下载范围待确认").waitFor();
  assert((await read(pending.id)).taskState.organization?.decision);
  const filter = page.getByRole("button", { name: /待处理，1 个房间/u });
  await filter.click();
  await nav("下载范围待确认").waitFor();
  assert.equal(await nav("旁聊与进度").count(), 0);
  const latest = await read(pending.id);
  await api("/rooms/" + pending.id + "/task/end", {
    expectedEpoch: latest.taskState.mandateEpoch, taskSourceEventId: latest.taskState.taskSourceEventId,
  }, 200);
  await page.getByRole("button", { name: /待处理，0 个房间/u }).waitFor();
  assert.equal(await nav("下载范围待确认").count(), 0);
  await page.getByRole("button", { name: "全部", exact: true }).click();
  await send(quiet.id, "@dispatcher NOTIFICATION_CHOICES");
  const proposed = await waitState(quiet.id, r => !r.hasActiveJob && r.taskState.mainline?.proposal?.status === "open");
  await notifications.filter({hasText:"旁聊与进度"}).filter({hasText:"等待你拍板"}).waitFor();
  await page.getByRole("button", { name: "关闭房间通知" }).click();
  await send(quiet.id, "@dispatcher 保留选择，先解释一下");
  await waitState(quiet.id, r => !r.hasActiveJob && r.events.length > proposed.events.length);
  await nav("旁聊与进度").locator(".mh-room-attention").waitFor();
  assert.equal(await notifications.count(), 0, "an ordinary follow-up cannot reopen the same decision notice");

  const formal = await create("结构化提案");
  await configureTestRoom(server.url, formal.id, team);
  await nav("结构化提案").waitFor();
  await send(formal.id, "@dispatcher NOTIFICATION_PROPOSAL");
  await waitState(formal.id, r => !r.hasActiveJob && r.taskState.mainline?.proposal?.status === "open");
  await notifications.filter({hasText:"结构化提案"}).filter({hasText:"等待你拍板"}).waitFor();
  await page.getByRole("button", { name: "关闭房间通知" }).click();

  await send(pending.id, "@dispatcher NOTIFICATION_FAILURE");
  await waitState(pending.id, r => !r.hasActiveJob && r.displayState?.status === "paused");
  await nav("下载范围待确认").locator(".mh-room-attention").waitFor();
  await notifications.filter({hasText:"直聊回合异常结束"}).waitFor();
  assert.deepEqual(errors,[]);
  console.log("PASS Phase 3 quiet reply, actionable notice, unresolved decision and keyboard Stop");
} finally {
  await close();
}
