import { existsSync } from "node:fs";
import { chromium } from "playwright";

export function launchTestBrowser() {
  const executablePath = process.env.MYHARNESS_CHROMIUM_EXECUTABLE ?? chromium.executablePath();
  return chromium.launch(existsSync(executablePath) || process.env.MYHARNESS_CHROMIUM_EXECUTABLE
    ? { executablePath } : { channel: "chrome" });
}
