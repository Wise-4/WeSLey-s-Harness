import { launchTestBrowser } from "./fixtures/test-browser.js";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

interface BrowserFixture {
  daemonUrl: string;
  workspaceId: string;
  roomId: string;
  smallRoomId: string;
  smallWorkerId: string;
  leftId: string;
  rightId: string;
  astraId: string;
}

export async function checkAgentHistoryBrowser(fixture: BrowserFixture, phase: "current" | "archived") {
  const { preview } = await import(createRequire(new URL("../../packages/web/package.json", import.meta.url)).resolve("vite"));
  const server = await preview({
    root: fileURLToPath(new URL("../../packages/web", import.meta.url)), configFile: false,
    preview: { host: "127.0.0.1", port: 0, proxy: {
      "/api": { target: fixture.daemonUrl, changeOrigin: true },
      "/ws": { target: fixture.daemonUrl, changeOrigin: true, ws: true, rewriteWsOrigin: true },
    } },
  });
  try {
    const browser = await launchTestBrowser();
    try {
      const page = await browser.newPage({ viewport: { width: 1150, height: 800 } });
      page.setDefaultTimeout(8000);
      const errors: Error[] = [];
      page.on("pageerror", (error: Error) => errors.push(error));
      const diffs: string[] = [];
      page.on("request", (request: { url(): string }) => {
        if (new URL(request.url()).pathname.endsWith("/diff")) diffs.push(request.url());
      });
      const url = new URL(server.resolvedUrls.local[0]);
      url.searchParams.set("workspace", fixture.workspaceId);
      url.searchParams.set("room", fixture.roomId);
      await page.goto(url.href);
      const panel = page.getByRole("complementary", { name: "活体工作舞台" });
      const open = page.getByRole("button", { name: "打开工作舞台" });
      await panel.or(open).waitFor();
      if (await open.isVisible()) await open.click();
      const showTree = () => panel.locator("summary").filter({ hasText: "执行树与历史" }).click();
      await showTree();
      const tree = panel.getByRole("region", { name: "活体执行树" });
      await tree.waitFor();
      const history = panel.getByRole("region", { name: "Agent 历史" });
      const node = (id: string) => tree.locator(`[data-node-id="${id}"]`);
      const row = (text: string | RegExp) => history.locator(".mh-history-entry").filter({ hasText: text });
      const participant = (handle: string) => tree.locator(".mh-participant-node").filter({ hasText: `@${handle}` });
      const expandParticipants = async () => {
        const toggle = tree.getByRole("button", { name: /房间参与角色/ });
        if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.click();
      };
      const expandDiff = async (label: string) => {
        const summary = history.locator("summary").getByText(label, { exact: true }).or(
          history.locator("summary").filter({ hasText: new RegExp(`^${label}$`) }));
        await summary.click();
      };

      if (phase === "current") {
        const left = node(fixture.leftId);
        const right = node(fixture.rightId);
        const lead = node(fixture.astraId);
        const positions = await Promise.all([lead.boundingBox(), left.boundingBox(), right.boundingBox()]);
        const [parent, childA, childB] = positions;
        assert(parent && childA && childB && childA.x > parent.x && childB.x === childA.x && childA.y !== childB.y);
        const collapse = tree.getByRole("button", { name: "收起 astra · @astra", exact: true });
        await collapse.click();
        assert.equal(await left.count(), 0);
        await tree.getByRole("button", { name: "展开 astra · @astra", exact: true }).click();
        await left.click();
        await row("Left worker begins.").waitFor();
        assert.equal(await row("right worker response").count(), 0);
        assert.equal(diffs.length, 0);

        // Let the real stale response arrive after the operator has selected the other instance.
        let observed!: () => void;
        const requested = new Promise<void>((resolve) => { observed = resolve; });
        let release!: () => void;
        const held = new Promise<void>((resolve) => { release = resolve; });
        let staleReturned!: () => void;
        const returned = new Promise<void>((resolve) => { staleReturned = resolve; });
        await page.route((requestUrl: URL) => requestUrl.searchParams.get("nodeId") === fixture.rightId, async (route: any) => {
          observed();
          try {
            const response = await route.fetch();
            await held;
            await route.fulfill({ response });
          } catch {
            // Switching the selected node aborts this request in the browser.
          } finally { staleReturned(); }
        });
        await right.click();
        await requested;
        await left.click();
        await row("Left worker begins.").waitFor();
        release();
        await returned;
        assert.equal(await row("right worker response").count(), 0);
        await right.click();
        await row("right worker response").waitFor();
        assert.equal(await row("Left worker begins.").count(), 0);

        await history.getByRole("button", { name: "本房间全部", exact: true }).click();
        await row("Later direct reply 13").waitFor();
        assert.equal(await history.locator(".mh-history-entry").count(), 12);
        assert.equal(await row("Left worker begins.").count(), 0);
        await history.getByRole("button", { name: "较早", exact: true }).click();
        await row("Left worker begins.").click();
        await history.locator(".mh-history-text").waitFor();
        const long = await history.locator(".mh-history-text").textContent();
        assert(long?.startsWith("Left worker begins.") && long.endsWith("Left worker tail.") && long.length > 128_000);
        await history.locator("summary").filter({ hasText: "工具活动" }).click();
        await history.getByText("Write left.txt tool", { exact: true }).waitFor();
        assert.equal(await history.getByText("Internal reasoning fixture", { exact: true }).count(), 0);
        await row("Legacy worker without a node").waitFor();

        await expandParticipants();
        await participant("archivist").click();
        await row("archivist public reply").click();
        await history.locator(".mh-history-detail").getByText("archivist public reply", { exact: true }).waitFor();
        await history.getByRole("button", { name: "当前任务", exact: true }).click();
        await history.getByText("此范围暂无历史。", { exact: true }).waitFor();
        await page.getByRole("button", { name: /^Small history，/ }).click();
        await showTree();
        await node(fixture.smallWorkerId).click();
        await row("small worker response").click();
        await history.getByRole("button", { name: "定位到对话" }).click();
        await page.locator('[data-memory-target="true"]').filter({ hasText: "small worker response" }).waitFor();
        assert.equal(await row("archivist public reply").count(), 0);
        console.log("PASS Chromium: vertical collapse, same-role selection, stale response, old participant, room switch, two scopes and long reply on the next page");
      } else {
        await tree.locator(".mh-stage-node").filter({ hasText: "astra · @astra" }).click();
        await history.getByRole("button", { name: "本房间全部", exact: true }).click();
        await row(/任务验证.*退出 0/u).click();
        await history.locator(".mh-history-detail").getByText(/fixture verification output/u).waitFor();
        assert.equal(diffs.length, 0);
        await expandDiff("验证 Diff");
        await history.locator(".mh-history-detail").getByRole("button", { name: /left\.txt/ }).waitFor();
        await history.locator(".mh-history-detail").getByRole("button", { name: /right\.txt/ }).waitFor();
        assert.equal(diffs.length, 1);
        await expandParticipants();
        await participant("worker").click();
        await history.getByRole("button", { name: "较早", exact: true }).click();
        const leftArtifact = row(/子任务产出/u).filter({ has: page.locator(`[title="${fixture.leftId}"]`) });
        await leftArtifact.click();
        await expandDiff("子任务 Diff");
        await history.locator(".mh-history-detail").getByRole("button", { name: /left\.txt/ }).waitFor();
        assert.equal(await history.locator(".mh-history-detail").getByRole("button", { name: /right\.txt/ }).count(), 0);
        console.log("PASS Chromium: archived ancestor verification output and lazy Diff, archived isolated child Diff");
      }
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
  } finally {
    await server.close();
  }
}
