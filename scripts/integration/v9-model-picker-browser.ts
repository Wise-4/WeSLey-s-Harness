import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { Route } from "playwright";
import { launchTestBrowser } from "./fixtures/test-browser.js";

const web = new URL("../../packages/web/", import.meta.url);
const { preview } = await import(createRequire(new URL("package.json", web)).resolve("vite"));
const server = await preview({ root: fileURLToPath(web), configFile: false, preview: { host: "127.0.0.1", port: 0 } });

async function verify() {
  const browser = await launchTestBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1360, height: 880 } });
    page.setDefaultTimeout(8000);
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    const codex = { id:"codex-acp", label:"Codex", acpCommand:"fixture", acpArgs:["codex"] };
    const claude = { id:"claude-agent-acp", label:"Claude", acpCommand:"fixture", acpArgs:["claude"] };
    const role = (preset: typeof codex, id: string, model: string, profileVersion = 1) => ({
      ...preset, id, model, profileVersion, handle:id, displayName:id, defaultAccess:"discuss", rolePrompt:"",
    });
    const roles = [role(codex, "astra", "a"),role(claude, "other", "c", 2),role(claude, "worker", "d")];
    const options = (model: string, names: string[], efforts: string[], speeds: boolean[]) => {
      const choice = (key: string, currentValue: string | boolean, values: (string | boolean)[]) =>
        ({ key, id:key, name:key, currentValue, options:values.map(value => ({value,name:String(value)})) });
      return { configOptions:[choice("model",model,names),choice("effort","high",efforts),choice("speed",false,speeds)] };
    };
    const a = options("a",["a","b","remembered"],["high","xhigh"],[false,true]);
    const b = options("b",["a","b"],["high","low"],[false]);
    const history = (actorId: string, id: number, config = a) => ({ id, seq:id, roomId:"room", workspaceId:"ws", kind:"agent_message",
      actorId, actorType:"agent", createdAt:id, mandateEpoch:0, contentText:"Previous reply", payload:{ ...config, stopReason:"end_turn" } });
    const room = { id:"room",title:"Slow adapter",workspaceId:"ws",status:"idle",createdAt:1,updatedAt:2,
      taskState:{ roomId:"room",mandateEpoch:0,inboxGroup:"idle",team:{astraRoleId:"astra",subagentRoleIds:[],maxConcurrency:2} },
      events:[history("astra", 1,options("remembered",["remembered"],["low"],[true])),history("astra", 2),history("other", 3)],
      liveTurns:[],queue:[],streamSeq:0,sessions:[] };

    // Deliberately hold the discovery requests. Interacting before they resolve is the performance contract.
    const pending: Route[] = [];
    const writeRequests: Array<{ method: string; path: string; body: unknown }> = [];
    let emptyRoom = false;
    page.on("request", request => {
      if (request.method() === "GET") return;
      const url = new URL(request.url());
      const raw = request.postData();
      let body: unknown = raw;
      if (raw) {
        try { body = JSON.parse(raw); } catch { body = raw; }
      }
      writeRequests.push({ method: request.method(), path: url.pathname + url.search, body });
    });
    await page.routeWebSocket("**/ws?*", () => {});
    await page.route("**/api/**", async route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path.endsWith("/options")) { pending.push(route); return; }
      const json = path === "/api/roles" ? roles
        : path === "/api/roles/presets" ? [{...codex,recent:[
          {roleId:"astra",profileVersion:1,...options("a",["a","recovered"],["high","low"],[false])},
        ]},claude]
        : path === "/api/workspaces" ? [{ id:"ws",name:"Fixture",repoRoot:"test",defaultBranch:"main" }]
        : path === "/api/workspaces/ws/rooms" ? [room] : path === "/api/rooms/room" ? emptyRoom ? {...room,events:[]} : room
        : path.endsWith("/milestones") ? {milestones:[],throughId:0}
        : path.includes("/worker-feedback/") ? {attempts:[],experience:{note:"",revision:0}} : {};
      await route.fulfill({json});
    });
    const request = async (model: string, action: () => Promise<unknown>) => {
      const started = page.waitForRequest(r => new URL(r.url()).pathname.endsWith("/options"));
      await action();
      const url = new URL((await started).url());
      assert.equal(url.searchParams.get("model"), model);
      return url;
    };
    const reply = async (json: unknown, status = 200) => {
      const until = Date.now()+5000;
      while (!pending.length) {
        assert(Date.now()<until,"Expected an ACP catalog request");
        await new Promise(resolve=>setTimeout(resolve,10));
      }
      await pending.shift()!.fulfill({status,json});
    };
    const button = (name: string) => page.getByRole("button",{name,exact:true});
    const field = (name: string) => page.getByRole("combobox",{name,exact:true});
    const model = field("模型"), effort = field("思考深度（effort）"), speed = field("速度");
    const refresh = button("刷新模型"), save = button("保存覆盖");
    await page.goto(server.resolvedUrls.local[0] + "?workspace=ws&room=room");
    const open = button("设置 @astra 的房间模型");
    await open.waitFor();
    const start = performance.now();
    await request("a", () => open.click());
    assert(await model.isEnabled() && await effort.isEnabled() && await speed.isEnabled());
    assert(await save.isEnabled());
    const elapsed = Math.round(performance.now() - start);
    await request("remembered",()=>model.selectOption("remembered"));
    assert.equal(await effort.locator('option[value="low"]').count(),1);
    assert.equal(await effort.locator('option[value="xhigh"]').count(),0);
    assert.equal(await speed.locator('option[value="fast"]').count(),1);
    await request("a",()=>model.selectOption("a"));
    await reply(a);
    await reply({error:"Cancelled request"},503);
    await effort.selectOption("xhigh");
    await speed.selectOption("fast");
    await request("b", () => model.selectOption("b"));
    assert(await model.isEnabled());
    assert(await save.isDisabled(), "Old explicit settings are not confirmed on the new model");
    assert.equal(await effort.locator('option[value="high"]').count(),0);
    await reply(options("a",["a"],["xhigh"],[true]));
    await reply(b);
    await refresh.waitFor();
    assert.equal(await model.inputValue(),"b");
    assert.equal(await effort.inputValue(),"");
    assert.equal(await speed.inputValue(),"");
    await page.getByText(/已恢复为默认设置/).waitFor();
    await button("取消").click();

    await request("a", () => button("角色管理").click());
    await request("b", () => model.selectOption("b"));
    await effort.selectOption("low");
    assert(await button("保存角色").isEnabled());
    await reply(a);
    await reply(b);
    await refresh.waitFor();
    assert.equal(await effort.inputValue(),"low", "A late probe must not overwrite a manual choice");
    const reload = await request("b", () => refresh.click());
    assert.equal(reload.searchParams.get("refresh"),"1");
    await reply({error:"Model catalog temporarily unavailable"},503);
    await page.getByText("Model catalog temporarily unavailable").waitFor();
    assert(await model.isEnabled());
    assert.equal(await effort.inputValue(),"low");

    const next = await request("c", () => page.getByRole("button",{name:/@other$/}).click());
    assert(next.pathname.includes(claude.id));
    assert.equal(await model.locator('option[value="a"]').count(),0, "Ignore history from a prior adapter version");
    assert.equal(await model.locator('option[value="d"]').count(),1, "Known models from matching registered roles remain selectable");
    assert(await button("保存角色").isDisabled());
    await reply(options("c",["c","d"],["low"],[false]));
    await refresh.waitFor();
    await button("取消").click();

    await request("a", () => open.click());
    await reply(options("a",["a"],["high"],[false]));
    await refresh.waitFor();
    assert.equal(await model.locator('option[value="b"]').count(),1, "A partial catalog must not hide known candidates");
    await request("a",()=>refresh.click());
    await reply(a);
    await refresh.waitFor();
    await request("b", () => model.selectOption("b"));
    assert(await save.isEnabled());
    const recovery = page.waitForRequest(r=>new URL(r.url()).pathname.endsWith("/options") && !new URL(r.url()).searchParams.has("model"));
    await reply({error:"Unsupported model b"},422);
    await recovery;
    await page.getByText(/正在核对所选型号/).waitFor();
    assert(await save.isDisabled());
    await reply({error:"Offline"},503);
    await page.getByText("Unsupported model b").waitFor();
    assert(await save.isDisabled());
    await request("b",()=>refresh.click());
    await reply(b);
    await refresh.waitFor();
    assert(await save.isEnabled());
    await button("取消").click();
    await request("a", () => open.click());
    await request("b", () => model.selectOption("b"));
    await effort.selectOption("low");
    const saved = page.waitForRequest(r => r.url().endsWith("/override"));
    await save.click();
    await saved;
    await page.getByRole("dialog").waitFor({state:"hidden"});
    const readWrite = {
      method: "PATCH",
      path: "/api/operator-state",
      body: { readActivity: { room: room.events.findLast(({ kind }) => kind === "agent_message")!.id } },
    };
    const readWrites = writeRequests.filter(request => isDeepStrictEqual(request, readWrite));
    assert.deepEqual(readWrites, [readWrite]);
    const writes = writeRequests.filter(request => !isDeepStrictEqual(request, readWrite)).map(request => request.body);
    assert.deepEqual(writes,[{model:"b",effort:"low"}]);
    emptyRoom = true;
    await page.reload({ waitUntil:"networkidle" });
    await request("a",()=>open.click());
    assert(await model.isEnabled() && await effort.isEnabled());
    assert.equal(await model.locator('option[value="recovered"]').count(),1);
    assert.equal(await effort.locator('option[value="low"]').count(),1);
    assert.equal(await model.locator('option[value="remembered"]').count(),0);
    assert.deepEqual(errors,[]);
    console.log("PASS model picker with stalled probes, model/host isolation, late replies and exact saved values. First interactive check", elapsed, "ms");
  } finally { await browser.close(); }
}
try { await verify(); } finally { await server.close(); }
