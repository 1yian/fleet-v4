import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CdpPage } from "./cdp.ts";

export async function screenshot(url: string, output: string, selector?: string): Promise<void> {
  const profile = mkdtempSync(join(tmpdir(), "fleet-screenshot-"));
  try {
    const page = await CdpPage.launch({ userDataDir: profile, captureShots: true });
    try {
      await page.goto(url);
      await page.waitFor(`location.href !== 'about:blank' && document.readyState === 'complete'`, "page load");
      if (selector) await page.waitForSelector(selector);
      await page.screenshot(output);
      console.info(`Screenshot: ${output}`);
    } finally { await page.close(); }
  } finally { rmSync(profile, { recursive: true, force: true }); }
}

if (import.meta.main) {
  const [, , url, output, selector] = process.argv;
  if (!url || !output) throw new Error("Usage: bun e2e/screenshot.ts URL OUTPUT.png [READY_SELECTOR]");
  await screenshot(url, output, selector);
}
