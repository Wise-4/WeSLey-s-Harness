// 构建各版 Web 后执行 node --import tsx scripts/integration/history-jump-benchmark.ts --samples 5 <仓库目录>...
// 每行输出一个 JSON。生产包、SQLite、daemon、HTTP 和 WS 全部走该版本的真实实现。
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import type { Browser, Page } from "playwright";
import type { RoomRecord, Store } from "../../packages/server/src/storage/store.js";
import { launchTestBrowser } from "./fixtures/test-browser.js";

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  sizes: { type: "string", default: "200,1000,10000" },
  samples: { type: "string", default: "5" },
  warmup: { type: "string", default: "1" },
  primary: { type: "boolean" }, // 仅默认动效下的首次跨房
  engineering: { type: "boolean" }, // 增加可公开的合成工程记录
} });
const sizes = values.sizes.split(",").map(Number);
const samples = Number(values.samples);
const warmup = Number(values.warmup);
assert(sizes.every(size => Number.isSafeInteger(size) && size >= 100) && new Set(sizes).size === sizes.length);
assert(Number.isSafeInteger(samples) && samples > 0 && Number.isSafeInteger(warmup) && warmup >= 0);
const roots = positionals.length ? positionals.map(path => resolve(path)) : [fileURLToPath(new URL("../../", import.meta.url))];
assert.equal(new Set(roots.map(path => basename(path))).size, roots.length, "Use distinct directory names for each build");
const workspaceId = "history-benchmark";
const viewport = { width: 1366, height: 850 };
const output = (record: object) => console.log(JSON.stringify(record));
const git = promisify(execFile);

function engineeringReply(i: number) {
  const files = ["pagination.ts", "sort-rows.ts", "pagination.test.ts", "sample.json"];
  const toolActivity = Array.from({ length: 1 + i / 2 % 8 }, (_, j) => ({
    id: i + "-" + j, kind: "read", status: "completed", category: "read", updatedAt: i * 100 + j,
    title: "Read " + files[j % 4] + " lines " + (j * 40 + 1) + "-" + (j * 40 + 40), locations: [files[j % 4]],
  }));
  return { tool: toolActivity.map(t => t.title), toolActivity, toolCount: toolActivity.length,
    blocks: toolActivity.map(t => ({ type: "tool", toolId: t.id })) };
}

function populate(store: Store, repo: string) {
  store.workspaces.putWorkspace({ id: workspaceId, name: "跨房定位", repoRoot: repo, defaultBranch: "main", createdAt: 1 });
  for (const id of ["neon", "astra"]) {
    store.roles.putRole({ id, handle: id, displayName: id, rolePrompt: "", acpCommand: process.execPath,
      acpArgs: [], profileVersion: 1, defaultAccess: "discuss" });
  }
  function create(id: string, title: string) {
    const room: RoomRecord = { id, title, workspaceId, status: "idle", createdAt: 1, updatedAt: 1,
      taskState: { roomId: id, mandateEpoch: 1, inboxGroup: "idle",
        team: { neonRoleId: "neon", astraRoleId: "astra", subagentRoleIds: [], maxConcurrency: 10 } } };
    store.rooms.createRoom(room);
    return room;
  }
  const front = create("front", "当前房间");
  store.roomEvents.appendEvent(front, { kind: "human_message", actorType: "human", actorId: "operator", contentText: "从此处搜索历史" });
  return sizes.map(size => {
    const room = create("history-" + size, "复盘记录 " + size);
    const query = "jumpcase" + size;
    const previous = "上一条结论仍需核对版本";
    const next = "下一条回复已记录复验范围";
    const marker = "证据原件" + size;
    const message = query + " 在两个不同的环境里，分页接口给出了不同的结果。请先查阅查询条件、执行版本和当时的测试样本，" +
      "再比较上次复盘时保存的输入参数。需要判断的问题是，两组数据在排序、过滤和去重后是否还有差异。" +
      "如果缺少对照组，请标记未验证的部分，并列出最小复验步骤。保留原始请求和结果，后续调查可以直接引用。" +
      "在给出结论之前，请对照最后一次执行时保存的分页记录。" + marker;
    assert(message.indexOf(marker) >= 160);
    const hash = createHash("sha256");
    const bytes: number[] = [];
    let id = 0;
    store.transaction(() => {
      for (let i = 1; i <= size; i++) {
        const rich = values.engineering && i > 10;
        const event = store.roomEvents.appendEvent(room, i % 4 === 1
          ? { kind: "human_message", actorType: "human", actorId: "operator",
            contentText: i === 9 ? message : "请复核第 " + i + " 组查询的排序、返回条数和下一页游标。" }
          : i % 4 === 3
          ? { kind: "test_result", actorType: "system", actorId: "daemon", contentText: "测试通过",
            payload: { code: 0, output: rich ? Array.from({ length: 5 + i % 40 }, (_, j) =>
              "ok " + j + " - page " + i + " cursor " + (i + j) + " matches stable sort by time and row ID").join("\n")
              : "pagination: passed\norder: passed\nnext cursor: passed\ncase " + i } }
          : { kind: "agent_message", actorType: "agent", actorId: i % 4 ? "astra" : "neon",
            contentText: i === 8 ? previous : i === 10 ? next : "第 " + i +
              " 组验证完成。\n\n- **排序** 已按时间和唯一编号核对。\n- **游标** 可从上一页末条继续，未发现重复或缺漏。" +
              (rich ? "\n\n## 复验方法\n固定数据快照，连续读取三页。将各页的唯一编号与完整结果中同一位置的切片比较。" +
                "随机重排输入后再次读取，确认相同时间戳不会改变顺序。\n\n|检查项|预期|实测|\n|---|---|---|\n" +
                "|三页行数|150|150|\n|重复行|0|0|\n\n本次使用合成数据。线上写入期间的行为仍待独立验证。" : ""),
            payload: { sideDiscussion: true, stopReason: "end_turn", turnId: room.id + "-" + i,
              ...(rich && { activity: engineeringReply(i) }) } });
        if (i === 9) id = event.id;
        const { createdAt, ...stable } = event;
        const json = JSON.stringify(stable);
        hash.update(json);
        bytes.push(Buffer.byteLength(json));
      }
    });
    bytes.sort((a, b) => a - b);
    return { size, roomId: room.id, title: room.title, query, marker, previous, next, id, hash: hash.digest("hex"),
      medianBytes: bytes[Math.ceil(size / 2) - 1], p95Bytes: bytes[Math.ceil(size * 0.95) - 1] };
  });
}

type Target = ReturnType<typeof populate>[number];
async function openBuild(root: string, temp: string) {
  const label = basename(root);
  const data = join(temp, label);
  const repo = join(data, "repo");
  await mkdir(repo, { recursive: true });
  await git("git", ["init", "--initial-branch=main", "--template="], { cwd: repo });
  await git("git", ["-c", "user.email=test@example.invalid", "-c", "user.name=Test", "-c", "commit.gpgsign=false",
    "-c", "core.hooksPath=" + data, "commit", "--allow-empty", "-m", "Baseline"], { cwd: repo });
  const server = join(root, "packages", "server", "src");
  const web = join(root, "packages", "web");
  const { Store }: typeof import("../../packages/server/src/storage/store.js") =
    await import(pathToFileURL(join(server, "storage", "store.ts")).href);
  const { startDaemon }: typeof import("../../packages/server/src/index.js") =
    await import(pathToFileURL(join(server, "index.ts")).href);
  const { preview } = await import(pathToFileURL(createRequire(join(web, "package.json")).resolve("vite")).href);
  const index = await readFile(join(web, "dist", "index.html"), "utf8");
  const store = new Store(join(data, "data.sqlite"));
  let targets: Target[];
  try { targets = populate(store, repo); } finally { store.close(); }
  const daemon = await startDaemon(data, 0);
  try {
    const proxy = { target: daemon.url, changeOrigin: true, headers: { origin: daemon.url } };
    const vite = await preview({ root: web, configFile: false, logLevel: "error",
      preview: { host: "127.0.0.1", port: 0, proxy: { "/api": proxy, "/ws": { ...proxy, ws: true } } } });
    const url = new URL(vite.resolvedUrls.local[0]);
    url.search = new URLSearchParams({ workspace: workspaceId, room: "front" }).toString();
    output({ type: "build", label, entry: index.match(/src="([^"]+\.js)"/)?.[1], targets });
    return { label, targets, url: url.href, async close() {
      try { await vite.close(); } finally { await daemon.close(); }
    } };
  } catch (error) {
    await daemon.close();
    throw error;
  }
}

async function measure(page: Page, target: Target) {
  await page.getByText("从此处搜索历史", { exact: true }).waitFor();
  await page.getByRole("button", { name: "搜索房间与消息" }).click();
  const input = page.getByRole("searchbox", { name: "输入房名或消息关键词" });
  await input.evaluate(element => {
    performance.clearMarks();
    element.addEventListener("input", () => performance.mark("search"), { once: true });
  });
  await input.fill(target.query);
  await page.waitForFunction(() => {
    if (!document.querySelector(".harness-search-hit")?.getBoundingClientRect().height) return false;
    performance.mark("hit");
    return true;
  });
  const hit = page.locator(".harness-search-hit");
  const snippet = await hit.innerText();
  assert(snippet.includes(target.title) && !snippet.includes(target.marker));
  await hit.evaluate((element, { id, roomId, marker, previous, next }) => {
    // 在浏览器采样，避开 Playwright 等待按钮可点击和跨进程读数的开销。
    element.addEventListener("click", () => {
      performance.mark("pick");
      let stable = 0;
      let lastY = NaN;
      let lastHeight = NaN;
      const reader = {
        frame() {
          const article = document.getElementById("event-" + id);
          const view = article?.closest(".mh-timeline-scroll")?.getBoundingClientRect();
          const bounds = article?.getBoundingClientRect();
          if (view && bounds && article?.dataset.memoryTarget === "true" && article.innerText.includes(marker) &&
              new URL(location.href).searchParams.get("room") === roomId &&
              bounds.top >= view.top - 1 && bounds.bottom <= view.bottom + 1) {
            if (!performance.getEntriesByName("body").length) performance.mark("body");
            const before = document.querySelector<HTMLElement>("#event-" + (id - 1) + " .mh-message-markdown");
            const after = document.querySelector<HTMLElement>("#event-" + (id + 1) + " .mh-message-markdown");
            if (before?.innerText.includes(previous) && after?.innerText.includes(next) &&
                before.getBoundingClientRect().top >= view.top - 1 && after.getBoundingClientRect().bottom <= view.bottom + 1) {
              const y = bounds.top - view.top;
              if (!stable || Math.abs(y - lastY) > 0.5 || Math.abs(bounds.height - lastHeight) > 0.5) {
                performance.clearMarks("settled");
                performance.mark("settled");
                lastY = y;
                lastHeight = bounds.height;
                stable = 0;
              }
              // 首个连续四帧稳定的位置，观察耗时不计入该帧的时间。
              if (++stable === 4) { performance.mark("verified"); return; }
            } else stable = 0;
          } else stable = 0;
          requestAnimationFrame(() => reader.frame());
        },
      };
      requestAnimationFrame(() => reader.frame());
    }, { capture: true, once: true });
  }, target);
  await hit.click();
  await page.waitForFunction(() => performance.getEntriesByName("verified").length > 0);
  return page.evaluate(roomId => {
    const marks = Object.fromEntries(performance.getEntriesByType("mark").map(v => [v.name, v.startTime]));
    const { search, hit, pick, body, settled, verified } = marks;
    const all = (performance.getEntriesByType("resource") as PerformanceResourceTiming[])
      .filter(r => new URL(r.name).pathname.startsWith("/api/"));
    const calls = all.filter(r => r.startTime >= search!);
    const requests = all.filter(r => new URL(r.name).pathname.startsWith("/api/rooms/" + roomId));
    return {
      queryToHitMs: hit! - search!, hitToClickMs: pick! - hit!, clickToBodyMs: body! - pick!,
      clickToStableMs: settled! - pick!, totalMs: settled! - search!, checkMs: verified! - settled!,
      prefetch: requests.filter(r => r.startTime < pick!).length,
      roomRequests: requests.length, historyRequests: requests.filter(r => r.name.includes("/events")).length,
      apiBytes: calls.reduce((total, r) => total + r.encodedBodySize, 0),
      apiCount: calls.length, rows: document.querySelectorAll("[data-timeline-row]").length,
    };
  }, target.roomId);
}

type Build = Awaited<ReturnType<typeof openBuild>>;
async function trial(browser: Browser, build: Build, target: Target, round: number, motion: "reduce" | "no-preference") {
  const page = await browser.newPage({ viewport, reducedMotion: motion });
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(30_000);
  const meta = { type: "trial", label: build.label, size: target.size, round, motion };
  try {
    await page.addInitScript(() => performance.setResourceTimingBufferSize(5000));
    await page.goto(build.url);
    for (const visit of values.primary ? ["first"] : ["first", "return"]) {
      try {
        const result = await measure(page, target);
        assert.equal(result.prefetch, 0, "Destination data requested before the click");
        assert.deepEqual(errors, []);
        output({ ...meta, visit, ...result });
      } catch (error) {
        const detail = await page.evaluate(() => ({
          url: location.href, marks: performance.getEntriesByType("mark").map(mark => mark.name),
          text: document.querySelector("[data-memory-target]")?.textContent?.slice(-120),
        }));
        output({ ...meta, visit, error: String(error), errors, detail });
        process.exitCode = 1;
        break;
      }
      if (visit === "first" && !values.primary) {
        await page.evaluate(() => performance.clearResourceTimings());
        await page.getByRole("button", { name: /^当前房间，/ }).click();
      }
    }
  } finally { await page.close(); }
}

const temp = await realpath(await mkdtemp(join(tmpdir(), "myharness-history-bench-")));
const builds: Build[] = [];
process.env.MYHARNESS_FLOW_VERSION = "9";
try {
  for (const root of roots) {
    const build = await openBuild(root, temp);
    builds.push(build);
    assert.deepEqual(build.targets, builds[0]!.targets, "The fixtures must agree across versions");
  }
  const browser = await launchTestBrowser();
  try {
    output({ type: "bench", time: new Date().toISOString(), ...values, samples, warmup, sizes, viewport,
      node: process.version, platform: process.platform, arch: process.arch, chrome: browser.version() });
    for (let round = 1 - warmup; round <= samples; round++) {
      for (const [i, target] of builds[0]!.targets.entries()) {
        for (const [m, motion] of (["no-preference", "reduce"] as const).entries()) {
          if (values.primary && motion === "reduce") continue;
          for (let b = 0; b < builds.length; b++) {
            const offset = (b + round + warmup + i + m) % builds.length;
            await trial(browser, builds[offset]!, target, round, motion);
          }
        }
      }
    }
  } finally { await browser.close(); }
} finally {
  for (const build of builds) await build.close();
  await rm(temp, { recursive: true, force: true, maxRetries: 3 });
}
