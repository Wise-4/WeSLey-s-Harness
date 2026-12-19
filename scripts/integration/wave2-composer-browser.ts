import { launchTestBrowser } from "./fixtures/test-browser.js";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Route } from "playwright";
import type { DiffReviewNote, DiffReviewVersion } from "../../packages/shared/src/index.js";
import type { MessageDraft, RoomDetail } from "../../packages/web/src/shared/types.js";

const webRequire = createRequire(new URL("../../packages/web/package.json", import.meta.url));
const { createServer, preview } = await import(webRequire.resolve("vite"));

const workspaceId = "composer-fixture";
const webRoot = fileURLToPath(new URL("../../packages/web", import.meta.url));
const taskHead = "112233445566".repeat(4);
const firstMarkdown = "1. 历史 **需求**\n2. `path`";
const image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jE/0AAAAASUVORK5CYII=";

function room(id: string, title: string): RoomDetail {
  return {
    id, title, workspaceId, status: "idle", createdAt: 1, updatedAt: 1, streamSeq: 1,
    taskState: { roomId: id, mandateEpoch: 1, inboxGroup: "idle",
      team: { neonRoleId: "neon", astraRoleId: "astra", subagentRoleIds: [], maxConcurrency: 10 } },
    events: [{ id: 1, roomId: id, workspaceId, actorId: "operator", actorType: "human", kind: "human_message",
      seq: 1, mandateEpoch: 1, createdAt: 1, contentText: firstMarkdown }],
    sessions: [], liveTurns: [],
  };
}

const alpha = room("alpha", "Alpha");
const beta = room("beta", "Beta");
alpha.taskState = { ...alpha.taskState, worktreePath: join(webRoot, "fixture", "alpha"), baseCommitSha: "a".repeat(40), finalCommitSha: taskHead };
const reviewVersion: DiffReviewVersion = { id: "fixture-review", head: taskHead, tree: "b".repeat(40), dispatchable: true };
alpha.diff = { files: ["README.md"], stat: "1 file changed", review: reviewVersion, patch: [
  "diff --git a/README.md b/README.md", "--- a/README.md", "+++ b/README.md", "@@ -1 +1 @@", "-Before", "+After", "",
].join("\n") };

const dev = process.argv.includes("--dev");
const server = dev ? await createServer({
  root: webRoot,
  cacheDir: join("node_modules", ".vite-composer"),
  optimizeDeps: { force: true },
  server: { host: "127.0.0.1", port: 0, strictPort: false, watch: null },
}) : await preview({
  root: webRoot,
  configFile: false,
  preview: { host: "127.0.0.1", port: 0 },
});

try {
  if (dev) await server.listen();
  const browser = await launchTestBrowser();
  try {
    const url = new URL(server.resolvedUrls.local[0]);
    url.search = `?workspace=${workspaceId}&room=alpha`;
    const context = await browser.newContext({ viewport: { width: 1340, height: 820 } });
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: url.origin });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const posts: MessageDraft[] = [];
    const reviewNotes: DiffReviewNote[] = [];
    const errors: Error[] = [];
    page.on("pageerror", (error: Error) => errors.push(error));
    await page.routeWebSocket("**/ws?*", () => {});
    await page.route("**/api/**", async (route: Route) => {
      const request = route.request();
      const { pathname, searchParams } = new URL(request.url());
      let json: unknown = [];
      let status = 200;
      if (pathname === "/api/workspaces") {
        json = [{ id: workspaceId, name: "Fixture", defaultBranch: "main", repoRoot: server.config.root, createdAt: 1 }];
      } else if (pathname === `/api/workspaces/${workspaceId}/rooms`) {
        json = [alpha, beta];
      } else if (pathname === "/api/roles") {
        json = ["neon", "astra", "测试角色"].map((id) => ({ id, handle: id, displayName: id, defaultAccess: "discuss" }));
      } else if (pathname === "/api/rooms/alpha" || pathname === "/api/rooms/beta") {
        json = pathname.endsWith("/alpha") ? alpha : beta;
      } else if (pathname.endsWith("/diffs")) {
        json = pathname.includes("/alpha/") ? alpha.diff : { files: [], stat: "", patch: "" };
      } else if (pathname.endsWith("/diff-review") && request.method() === "GET") {
        json = { notes: reviewNotes };
      } else if (pathname.endsWith("/diff-review") && request.method() === "POST") {
        const body = request.postDataJSON() as { version: string; anchor: DiffReviewNote["anchor"]; body: string };
        const note: DiffReviewNote = { id: "fixture-review-note", version: body.version, head: taskHead,
          taskBranch: "feat/fixture", revision: 1, anchor: body.anchor, body: body.body };
        reviewNotes.push(note);
        json = note;
        status = 201;
      } else if (pathname.endsWith("/milestones")) {
        json = { milestones: [], throughId: 1 };
      } else if (pathname.endsWith("/files")) {
        json = { source: searchParams.get("source"), paths: ["README.md"], truncated: false };
      } else if (pathname.endsWith("/messages") && request.method() === "POST") {
        posts.push(request.postDataJSON());
        json = { queued: true };
        status = 202;
      }
      await route.fulfill({ json, status });
    });

    const editor = page.getByRole("textbox", { name: "发消息" });
    const markers = editor.locator(".mh-md-list-marker");
    const send = page.getByRole("button", { name: "发送", exact: true });
    const chooseRoom = (name: string) => page.getByRole("button", { name: new RegExp(`^${name}，`) }).click();
    const key = "myharness.room-draft.alpha";
    const draft = () => page.evaluate((storageKey: string) =>
      JSON.parse(localStorage.getItem(storageKey) ?? '{"text":""}'), key);
    const textIs = async (value: string) => assert.equal((await draft()).text, value);
    const type = (value: string) => editor.pressSequentially(value);
    const lastLine = () => editor.locator(".cm-line").last();
    const submitted = async (action: () => Promise<unknown>) => {
      const response = page.waitForResponse((item) => item.url().endsWith("/messages") && item.request().method() === "POST");
      await action();
      assert.equal((await response).status(), 202);
      await editor.locator(".cm-placeholder").waitFor();
      return posts.at(-1)!;
    };

    await page.goto(url.href);
    await editor.waitFor().catch(async (cause: unknown) => {
      throw new Error(`Composer did not mount. Page errors: ${errors.map((error) => error.message).join("\n")}\n${await page.locator("body").innerText()}`, { cause });
    });
    if (dev) {
      const versions = await page.evaluate(() => performance.getEntriesByType("resource")
        .filter(entry => entry.name.includes("/deps/@codemirror_"))
        .map(entry => new URL(entry.name).searchParams.get("v")));
      assert.equal(new Set(versions).size, 1, "CodeMirror 入口应共享同一轮 Vite 预构建");
      await page.reload();
      await editor.waitFor();
    }
    await editor.press("ArrowUp");
    await textIs(firstMarkdown);
    assert.deepEqual(await markers.allTextContents(), ["1.", "2."]);
    await editor.fill("");
    await type("1. First");
    assert.deepEqual(await markers.allTextContents(), ["1."]);
    await editor.press("Enter");
    await textIs("1. First\n2. ");
    await type("Second");
    const outer = await markers.first().boundingBox();
    await editor.press("Tab");
    await textIs("1. First\n   1. Second");
    assert.deepEqual(await markers.allTextContents(), ["1.", "1."]);
    const nested = await markers.last().boundingBox();
    assert(outer && nested && nested.x > outer.x);
    await editor.press("Shift+Tab");
    await textIs("1. First\n2. Second");
    await editor.press("Enter");
    await textIs("1. First\n2. Second\n3. ");
    await editor.press("Backspace");
    await textIs("1. First\n2. Second\n");
    await editor.press("ControlOrMeta+z");
    await textIs("1. First\n2. Second\n3. ");
    await editor.press("Enter");
    await textIs("1. First\n2. Second\n");
    assert.equal(posts.length, 0);

    for (const marker of ["-", "*"]) {
      await editor.fill("");
      await type(`${marker} First`);
      await editor.press("Enter");
      await textIs(`${marker} First\n${marker} `);
      assert.deepEqual(await markers.allTextContents(), ["•", "•"]);
      await editor.press("Enter");
      await textIs(`${marker} First\n`);
    }
    await editor.fill("");
    await type("plain");
    await editor.press("Shift+Enter");
    await type("second line");
    assert.equal((await submitted(() => editor.press("Enter"))).text, "plain\nsecond line");
    console.log("Composer: first-line lists, nested list keys, exit, undo, history recall and plain Enter passed.");

    await type("**bold** with `code`");
    assert.equal(await editor.locator("strong").textContent(), "bold");
    assert.equal(await editor.locator("code").textContent(), "code");
    await editor.press("Shift+Enter");
    await type("> quote");
    assert.equal(await editor.locator(".mh-md-quote").textContent(), "quote");
    await editor.fill("");
    await type("```ts");
    await editor.press("Enter");
    await type("const count = 1");
    await editor.press("Enter");
    await type("```");
    const fenced = "```ts\nconst count = 1\n```";
    await textIs(fenced);
    assert.equal(await editor.locator(".mh-md-code").count(), 3);
    assert.equal(await editor.locator(".mh-md-fence").count(), 2);
    await editor.press("ControlOrMeta+a");
    await editor.press("ControlOrMeta+c");
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), fenced);
    const raw = "1. **要点** 和 `path`\n   - 子项\n\n> 引用\n\n" + fenced;
    await page.evaluate((value: string) => navigator.clipboard.writeText(value), raw);
    await editor.press("ControlOrMeta+v");
    await textIs(raw);
    await editor.press("ControlOrMeta+z");
    await textIs(fenced);
    await editor.press("ControlOrMeta+Shift+z");
    await textIs(raw);
    await page.getByRole("button", { name: "Markdown 源码", exact: true }).click();
    assert.equal(await markers.count(), 0);
    assert.match(await editor.locator(".cm-line").first().innerText(), /^1\. \*\*要点\*\*/);
    await page.getByRole("button", { name: "返回 Markdown 排版" }).click();
    assert.equal(await markers.count(), 2);
    await editor.press("ControlOrMeta+a");
    await editor.press("ControlOrMeta+c");
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), raw);
    assert.equal((await submitted(() => editor.press("ControlOrMeta+Enter"))).text, raw);
    console.log("Composer: in-place strong/code/quote/fence, source toggle, Markdown clipboard and shortcut send passed.");

    await type("- @");
    const cdp = await context.newCDPSession(page);
    await cdp.send("Input.imeSetComposition", { text: "测", selectionStart: 1, selectionEnd: 1 });
    await page.locator(".mh-composer-field[data-composing='true']").waitFor();
    assert(await send.isDisabled());
    assert.equal(await page.getByRole("listbox", { name: "角色与文件" }).count(), 0);
    await cdp.send("Input.insertText", { text: "测试" });
    await page.getByRole("listbox", { name: "角色与文件" }).getByRole("option", { name: /@测试角色/ }).waitFor();
    await editor.press("Tab");
    await textIs("- @测试角色 ");
    await type("@README");
    await page.getByRole("option", { name: /README\.md.*注册仓库/u }).click();
    await textIs("- @测试角色 ");
    await editor.evaluate((input: HTMLElement, base64: string) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))], "pasted.png", { type: "image/png" }));
      input.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: transfer }));
    }, image);
    await page.getByRole("button", { name: "预览图片 pasted.png" }).waitFor();
    await editor.evaluate((input: HTMLElement, base64: string) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))], "dropped.png", { type: "image/png" }));
      input.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }));
    }, image);
    await page.getByRole("button", { name: "预览图片 dropped.png" }).waitFor();
    await chooseRoom("Beta");
    await editor.fill("Beta **draft**");
    assert.equal(await editor.locator("strong").textContent(), "draft");
    await chooseRoom("Alpha");
    await page.getByRole("button", { name: /移除文件引用 README\.md/ }).waitFor();
    assert.match(await lastLine().innerText(), /@测试角色/);
    assert.equal(await page.getByRole("button", { name: /^预览图片/ }).count(), 2);

    const openStage = page.getByRole("button", { name: "打开工作舞台" });
    if (await openStage.isVisible()) await openStage.click();
    await page.getByRole("tab", { name: "变更" }).click();
    await page.getByRole("button", { name: "添加批注 README.md 变更后第 1 行" }).click();
    await page.getByRole("textbox", { name: /行内批注/ }).fill("请保留 **原文**");
    const savedNote = page.waitForResponse((response) => response.url().endsWith("/diff-review") && response.request().method() === "POST");
    await page.getByRole("button", { name: "保存批注" }).click();
    assert.equal((await savedNote).status(), 201);
    await page.getByRole("region", { name: "Diff 审查", exact: true }).getByText("请保留 **原文**", { exact: true }).waitFor();
    assert.equal(await page.getByRole("button", { name: "填入消息" }).count(), 0);
    const reviewDraft = await draft();
    assert.equal(reviewDraft.reviewTaskHead, undefined);
    assert.match(reviewDraft.text, /- @测试角色 $/u);
    const final = await submitted(() => send.click());
    assert.equal(final.text, reviewDraft.text);
    assert.equal(final.reviewTaskHead, undefined);
    assert.deepEqual(final.fileReferences, [{ source: "repo", path: "README.md" }]);
    assert.deepEqual(final.attachments?.map(({ name, data }) => ({ name, data })), [
      { name: "pasted.png", data: image }, { name: "dropped.png", data: image },
    ]);
    assert.deepEqual(errors, []);
    console.log("Composer: Chromium composition + role/file completion, image paste/drop, room draft and persistent Diff notes passed.");
  } finally {
    await browser.close();
  }
} finally {
  if (dev) await server.close();
  else await new Promise<void>((resolve, reject) => server.httpServer.close((error?: Error) => error ? reject(error) : resolve()));
}
