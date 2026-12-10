import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

export async function detachInBrowser(daemonUrl: string, workspaceId: string, roomId: string, pid: number): Promise<void> {
  const require = createRequire(import.meta.url);
  const { chromium } = require(process.env.MYHARNESS_PLAYWRIGHT_MODULE ?? "playwright");
  const webPackage = new URL("../../../packages/web/", import.meta.url);
  const { preview } = await import(createRequire(new URL("package.json", webPackage)).resolve("vite"));
  const previousPort = process.env.MYHARNESS_PORT;
  process.env.MYHARNESS_PORT = new URL(daemonUrl).port;
  const web = await preview({ root: fileURLToPath(webPackage), preview: { host: "127.0.0.1", port: 0 } }).finally(() => {
    if (previousPort === undefined) delete process.env.MYHARNESS_PORT;
    else process.env.MYHARNESS_PORT = previousPort;
  });
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.MYHARNESS_CHROMIUM_EXECUTABLE });
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    await page.goto(web.resolvedUrls.local[0] + "?" + new URLSearchParams({ workspace: workspaceId, room: roomId }));
    const open = page.getByRole("button", { name: "人工核对并解绑…" });
    const dialog = page.getByRole("dialog", { name: "解除旧进程关联？" });
    await open.click();
    assert.equal(await dialog.locator("code").textContent(), String(pid));
    await dialog.getByText(/并发写入/u).waitFor();
    await dialog.getByRole("button", { name: "取消" }).click();
    await open.click();
    await dialog.getByRole("button", { name: "已核对，确认解绑" }).click();
    await page.getByText("操作者已核对并解除旧进程关联", { exact: true }).waitFor();
    assert.equal(await open.count(), 0);
    console.log("Chromium: actual PID shown, cancel preserved the check, confirmation restored the room and displayed its audit.");
  } finally {
    try { await browser?.close(); }
    finally { await web.httpServer[Symbol.asyncDispose](); }
  }
}
