import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isModelType } from "@earendil-works/pi-ai";
import { createFleetInstance } from "../src/cli.ts";
import { ConfigStore } from "../src/config/store.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { CdpPage } from "./cdp.ts";

const home = mkdtempSync(join(tmpdir(), "fleet-pi-model-catalog-"));
const piAuthPath = join(home, "auth.json"), modelsPath = join(home, "models.json");
const astra = "gpt-6.3-astra", title = "GPT-6.3 Astra";
const shots = process.argv.includes("--shots");
const quick = '[data-tier="quick"]', picker = `${quick} [aria-label="Available models"]`, search = `${quick} input[aria-label="Search models"]`;
let runtime: Awaited<ReturnType<typeof createFleetInstance>> | undefined;
let server: ReturnType<typeof startFleetHttpServer> | undefined;
let page: CdpPage | undefined;
try {
  const credential = { type: "oauth" as const, access: "fixture", refresh: "fixture", expires: Date.now() + 600_000 };
  await Bun.write(piAuthPath, JSON.stringify({ "openai-codex": credential }));
  const catalogEntry = {
    id: astra, name: title, provider: "openai-codex", api: "openai-codex-responses", baseUrl: "https://chatgpt.com/backend-api/",
    reasoning: true, input: ["text", "image"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 400_000, maxTokens: 32_768,
    headers: { "X-Catalog-Probe": "fixture" },
    compat: { supportsMidConvoSystemMessages: true, supportsToolSearch: true },
    promptCache: { short: 300 }, samplingParams: { store: true }, samplingParamsByThinkingLevel: { low: { model: "catalog-probe" } },
  };
  const gateway = "https://catalog.example.invalid";
  await Bun.write(join(home, "models-store.json"), JSON.stringify({ "openai-codex": {
    checkedAt: Date.now(), lastModified: Date.UTC(2100, 0, 1), models: [
      catalogEntry,
      { ...catalogEntry, id: "gateway-catalog-probe", name: "Gateway Catalog Probe", baseUrl: gateway },
      { ...catalogEntry, id: "unsupported-catalog-probe", name: "Unsupported Catalog Probe", api: "openai-responses" },
    ],
  } }));
  await Bun.write(modelsPath, JSON.stringify({ providers: {
    "openai-codex": { models: [
      { id: "gpt-6.2-astra", name: "Compatible Deep Override" },
      { id: "gpt-6.2-sol", name: "Incompatible Sol Override", api: "openai-responses", baseUrl: gateway },
    ] },
    anthropic: { models: [{ id: "unsigned-catalog-probe", name: "Unsigned Catalog Probe" }] },
  } }));
  for (const key of Object.keys(process.env)) if (key.startsWith("ANTHROPIC_")) delete process.env[key];
  new ConfigStore(home).update({ piAuthPath, piTiersPath: join(home, "tiers.json") });
  runtime = await createFleetInstance({ fleetHome: home, startScheduler: false, peerDiscovery: () => [] });
  server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
  page = await CdpPage.launch({ userDataDir: join(home, "browser"), captureShots: shots });
  const openPicker = async (browser: CdpPage, url: string) => {
    await browser.setViewport(1440, 900);
    await browser.goto(url);
    await browser.clickText("aside button", "Settings");
    await browser.clickText('nav[aria-label="Settings sections"] button', "Models");
    await browser.clickText(`${quick} button`, "Edit");
    await browser.clickText(`${quick} button`, "Add model");
  };
  await openPicker(page, server.url.href);
  for (const probe of ["Unsigned Catalog Probe", "Gateway Catalog Probe", "Unsupported Catalog Probe", "Compatible Deep Override", "Incompatible Sol Override"]) {
    await page.fill(search, probe);
    await page.waitForText("No connected models match");
    await page.fill(search, "Astra");
    await page.waitForText(title);
  }
  const capturePicker = async (browser: CdpPage, prefix: string) => {
    for (const [width, height] of [[1440, 900], [390, 844]] as const) {
      await browser.setViewport(width, height);
      await browser.eval(`document.querySelector(${JSON.stringify(picker)}).scrollIntoView({block:'center'})`);
      await browser.screenshot(`artifacts/${prefix}-model-picker-${width}.png`);
    }
  };
  if (shots) await capturePicker(page, "pi");
  await page.clickText(`${picker} button`, title);
  for (const step of [4, 3, 2]) await page.clickSelector(`${quick} button[aria-label="Move step ${step} earlier"]`);
  await page.clickText(`${quick} button`, "Save chain");
  await page.waitFor(`document.querySelector('${quick} ol li')?.textContent?.includes('${title}')`, "Astra saved as Quick primary");
  const config = new ConfigStore(home).get();
  assert.match(config.tiers.quick?.chain?.[0] ?? "", /^openai-codex\/gpt-6\.3-astra:/u);
  assert.equal(config.tiers.deep, undefined);
  assert.equal((await runtime.router.resolve("deep"))?.modelId, astra);
  assert.equal((await runtime.router.resolve("quick"))?.modelId, astra);
  runtime.router.accounts.put("openai-codex-2", credential);
  runtime.router.didSignIn("openai-codex-2");
  for (const account of ["openai-codex", "openai-codex-2"]) {
    for (const models of [runtime.router.models.getModels(account), runtime.router.models.getAllModels(account)]) {
      for (const id of [astra, "gpt-6.2-astra", "gpt-6.2-sol"]) {
        const model = models.find((entry) => entry.id === id);
        assert.equal(model?.provider, account);
        assert.equal(model?.api, "openai-codex-responses");
        assert.equal(model?.baseUrl, "https://chatgpt.com/backend-api");
        assert.ok(!Object.keys(model?.headers ?? {}).some((header) => header.toLowerCase() === "x-catalog-probe"));
      }
      assert.ok(!models.some((model) => model.id === "gateway-catalog-probe" || model.id === "unsupported-catalog-probe"));
      const native = models.find((model) => model.id === astra);
      assert.ok(native && isModelType(native, "chat"));
      assert.deepEqual(native.compat, { supportsMidConvoSystemMessages: true, supportsToolSearch: true });
      assert.deepEqual(native.promptCache, { short: 300 });
      assert.equal(native.samplingParams, undefined);
      assert.equal(native.samplingParamsByThinkingLevel, undefined);
      const deep = models.find((model) => model.id === "gpt-6.2-astra");
      assert.ok(deep && isModelType(deep, "chat"));
      assert.equal(deep.name, "GPT-6.2 Astra");
      assert.equal(deep.reasoning, true);
      assert.deepEqual(deep.input, ["text", "image"]);
      assert.equal(deep.cost.input, 8);
      assert.equal(deep.cost.output, 40);
    }
  }
  runtime.router.accounts.put("anthropic-2", { type: "api_key", key: "fixture" });
  runtime.router.didSignIn("anthropic-2");
  const routing = await runtime.routingStatus();
  const active = (id: string) => routing.tiers.find((tier) => tier.id === id)?.live;
  assert.equal(active("orchestrator")?.model, "claude-opus-5-6");
  assert.equal(active("orchestrator")?.effort, "low");
  for (const tier of ["deep", "visual"]) {
    assert.equal(active(tier)?.model, "claude-opus-5-6");
    assert.equal(active(tier)?.effort, "high");
  }
  assert.equal(active("reviewer")?.model, "claude-sonnet-5-6");
  assert.equal(active("reviewer")?.effort, "low");
  assert.equal(active("quick")?.model, astra);
  await openPicker(page, server.url.href);
  for (const name of ["Claude Opus 5.6", "Claude Sonnet 5.6", "Claude Opus 5.5", "Claude Sonnet 5.5"]) {
    await page.fill(search, name);
    await page.waitFor(`document.querySelector('${picker} button')?.textContent?.includes('${name}')`, name);
  }
  if (shots) {
    await page.fill(search, "5.6");
    await page.waitFor(`document.querySelector('${picker}').innerText.includes('Claude Sonnet 5.6')`, "Claude 5.6 model list");
    await capturePicker(page, "claude");
  }
  assert.deepEqual(page.errors, []);
  console.info("Pi catalog: Astra saves, incompatible models stay hidden, and a new Anthropic account exposes Claude 5.6 offline with 5.5 available for rollback.");
} finally {
  await page?.close();
  server?.stop(true);
  await runtime?.stop();
  runtime?.cards.close();
  rmSync(home, { recursive: true, force: true });
}
