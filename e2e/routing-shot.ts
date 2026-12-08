// Run after build:web. Uses a private temporary Fleet home; no inference or sign-in.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createFleetInstance } from "../src/cli.ts";
import { startFleetHttpServer } from "../src/server/http.ts";

const home = mkdtempSync(join(tmpdir(), "fleet-routing-proof-"));
process.env.HOME = home;
const piAuthPath = join(home, "auth.json"),
  piTiersPath = join(home, "tiers.json");
writeFileSync(piAuthPath, JSON.stringify({ "anthropic-2": { type: "api_key", key: "fixture" } }));
writeFileSync(piTiersPath, JSON.stringify({ tiers: { default: { chain: ["anthropic/claude-sonnet-5-5:medium"] } } }));
writeFileSync(join(home, "fleet.yaml"), JSON.stringify({ dataDir: home, piAuthPath, piTiersPath }));
const runtime = await createFleetInstance({ fleetHome: home });
const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
const browser = await chromium.launch({ channel: "chrome" });
try {
  const page = await browser.newPage({ viewport: { width: 1500, height: 1150 } });
  await page.goto(server.url.href);
  await page.getByRole("button", { name: "Open project settings" }).click();
  await page.getByRole("button", { name: "Models", exact: true }).click();
  const row = page.locator("article").filter({ hasText: "Workers — standard" });
  await row.getByText("Pi tiers.json", { exact: true }).waitFor();
  await page.screenshot({ path: join(import.meta.dirname, "screenshots/routing.png") });
  await row.getByText("Edit", { exact: true }).click();
  await row.getByLabel("Account 1").selectOption("anthropic-2");
  await row.getByLabel("Reasoning 1").selectOption("high");
  await page.screenshot({ path: join(import.meta.dirname, "screenshots/routing-editor.png") });
  await row.getByLabel("Captain operator token").fill(runtime.getOperatorToken());
  await row.getByText("Save chain").click();
  await row.getByText("fleet.yaml", { exact: true }).waitFor();
  assert.match(runtime.configStore.get().tiers.default!.chain[0]!, /@anthropic-2\/.*:high$/u);
  await row.getByText("Edit", { exact: true }).click();
  await row.getByLabel("Captain operator token").fill(runtime.getOperatorToken());
  await row.getByText("Reset to default").click();
  await row.getByText("Pi tiers.json", { exact: true }).waitFor();
} finally {
  await browser.close();
  await server.stop(true);
  await runtime.stop();
  rmSync(home, { recursive: true, force: true });
}
