// Run after bun run build:web. All browser requests are intercepted; no daemon or OAuth provider needed.
import { join } from "node:path";
import { readdirSync } from "node:fs";
import { chromium } from "playwright";

const dir = join(import.meta.dirname, "../web/dist/assets");
const css = await Bun.file(
  join(
    dir,
    readdirSync(dir).find((f) => f.endsWith(".css"))!,
  ),
).text();
const bundle = await Bun.build({
  entrypoints: [join(import.meta.dirname, "accountsFixture.tsx")],
  target: "browser",
  format: "iife",
  define: { "process.env.NODE_ENV": '"production"' },
});
if (!bundle.success) throw new Error("Could not bundle proof UI");
const js = await bundle.outputs[0]!.text();
const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  const page = await browser.newPage({
    viewport: { width: 1280, height: 1140 },
    deviceScaleFactor: 1,
  });
  await page.route("**/*", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/")
      return route.fulfill({
        contentType: "text/html",
        body: '<!doctype html><meta charset="utf-8"><title>Accounts fixture</title><div id="root" style="height:100vh"></div><script src="/fixture.js"></script>',
      });
    if (path === "/fixture.js")
      return route.fulfill({ contentType: "application/javascript", body: js });
    if (path === "/api/accounts")
      return route.fulfill({
        json: {
          agy: false,
          accounts: [
            {
              id: "openai-codex-work",
              name: "Work subscription",
              authType: "oauth",
              preferred: true,
              requests: 16,
              status: "Connected",
              healthy: true,
              allowance: { plan: "Pro" },
              remainingPercent: 72,
            },
            {
              id: "anthropic-2",
              name: "Secondary Claude",
              authType: "oauth",
              requests: 0,
              status: "Refreshes on use",
              healthy: true,
            },
          ],
        },
      });
    if (path === "/api/accounts/login")
      return route.fulfill({ json: { id: "sample" } });
    if (path === "/api/accounts/login/sample")
      return route.fulfill({
        json: {
          id: "sample",
          state: "authorize",
          url: "https://auth.x.ai/",
          userCode: "DEMO-CODE",
        },
      });
    return route.abort();
  });
  await page.goto("http://fixture.invalid/");
  await page.addStyleTag({ content: css });
  await page.getByText("Work subscription", { exact: true }).waitFor();
  await page.screenshot({
    animations: "disabled",
    path: join(import.meta.dirname, "screenshots/accounts.png"),
  });
  await page.getByRole("button", { name: "Sign in with xAI" }).click();
  await page.getByText("DEMO-CODE").waitFor();
  await page.screenshot({
    animations: "disabled",
    path: join(import.meta.dirname, "screenshots/accounts-device.png"),
  });
} finally {
  await browser.close();
}
