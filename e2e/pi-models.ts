import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createFleetInstance } from "../src/cli.ts";
import { ConfigStore } from "../src/config/store.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { findChromeBinary } from "./cdp.ts";

const live = process.argv.includes("--live"), shots = process.argv.find((arg) => arg.startsWith("--shots="))?.slice(8);
const home = mkdtempSync(join(tmpdir(), "fleet-pi-models-"));
const id = "gpt-6.3-astra", name = "GPT-6.3 Astra", spec = `openai-codex/${id}:low`;
const config = new ConfigStore(home);
try {
  const auth = join(home, "auth.json"), models = join(home, "models.json");
  config.update({ piAuthPath: auth, piTiersPath: join(home, "tiers.json"), tiers: { default: { chain: ["openai-codex/gpt-6.2-sol:low"] } } });
  if (live) {
    const agentDir = join(homedir(), ".pi", "agent");
    copyFileSync(join(agentDir, "auth.json"), auth);
    copyFileSync(join(agentDir, "models.json"), models);
  } else {
    writeFileSync(auth, JSON.stringify({ "openai-codex-2": { type: "oauth", access: "fixture-access", refresh: "fixture-refresh", expires: Date.now() + 3600000 } }));
    writeFileSync(models, `{
      "providers": { "openai-codex": { "models": [
        { "id": "${id}", "name": "${name}", "reasoning": true, "thinkingLevelMap": { "off": null } },
        { "id": "gpt-6.2-sol", "name": "Should not replace the bundled model" },
        { "id": "broken-model", "maxTokens": "not a number" },
      ] } }
    }`);
  }
  const runtime = await createFleetInstance({ fleetHome: home, startScheduler: false, peerDiscovery: () => [] });
  const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
  const browser = await chromium.launch({ executablePath: findChromeBinary(), args: ["--no-sandbox"] });
  try {
    const url = `http://127.0.0.1:${server.port}`;
    const openPicker = async (width: number) => {
      const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 1000 }, reducedMotion: "reduce" });
      await page.goto(url);
      await page.getByRole("button", { name: "configure in Settings" }).click();
      await page.getByRole("button", { name: "Models", exact: true }).click();
      const tier = page.getByLabel("Standard", { exact: true });
      await tier.getByRole("button", { name: "Edit", exact: true }).click();
      await tier.getByRole("button", { name: "Add model" }).click();
      const search = tier.getByRole("textbox", { name: "Search models" });
      const available = tier.getByRole("group", { name: "Available models" });
      if (!live) {
        await search.fill("gpt-6.2-sol");
        await available.getByRole("button", { name: /GPT-6\.2 Sol/ }).waitFor();
        assert.equal(await tier.getByText("Should not replace the bundled model").count(), 0);
        await search.fill("broken-model");
        await tier.getByText(/No connected models match/).waitFor();
      }
      await search.fill("astra");
      const option = tier.getByRole("button", { name: new RegExp(name.replace(".", "\\.")) });
      await option.waitFor({ state: "visible" });
      await option.scrollIntoViewIfNeeded();
      if (shots) {
        if (width === 1440) await tier.evaluate((el) => el.scrollIntoView({ block: "center" }));
        mkdirSync(shots, { recursive: true });
        await page.screenshot({ path: join(shots, `astra-picker-${width}.png`) });
      }
      return { page, tier, option };
    };
    const desktop = await openPicker(1440);
    if (shots) await (await openPicker(390)).page.close();
    await desktop.option.click();
    await desktop.tier.getByRole("button", { name: "Remove step 1" }).click();
    await desktop.tier.getByRole("button", { name: "Save chain" }).click();
    await desktop.tier.getByRole("list", { name: "Standard model chain" }).getByText(name, { exact: true }).waitFor();
    assert.deepEqual(new ConfigStore(home).get().tiers.default?.chain, [spec]);
    const selection = await runtime.router.resolve("default");
    assert.equal(selection?.modelId, id);
    if (live) {
      const result = await runtime.router.completeText("default", { prompt: "Reply with only the word ASTRA_OK", timeoutMs: 90_000 });
      assert.equal(result?.selection.modelId, id);
      assert.equal(result?.text, "ASTRA_OK");
      console.log(`PASS: live Fleet completion from ${id}: ${result.text}`);
    } else assert.equal(selection?.provider, "openai-codex-2");
    console.log("PASS: Pi model appears in Settings, saves to a tier, and resolves to the connected account.");
  } finally { await browser.close(); server.stop(true); await runtime.stop(); runtime.cards.close(); }
} finally { rmSync(home, { recursive: true, force: true }); }
