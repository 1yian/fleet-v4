import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createFleetInstance } from "../src/cli.ts";
import { ConfigStore } from "../src/config/store.ts";
import { AccountStore } from "../src/router/accountStore.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { CdpPage } from "./cdp.ts";

const home = mkdtempSync(join(tmpdir(), "fleet-pi-model-catalog-"));
const piAuthPath = join(home, "auth.json"), modelsPath = join(home, "models.json");
const astra = "gpt-6.3-astra", title = "GPT-6.3 Astra";
const live = process.argv.includes("--live"), shots = process.argv.includes("--shots");
const liveModels = process.argv[process.argv.indexOf("--live") + 1];
const quick = '[data-tier="quick"]', picker = `${quick} [aria-label="Available models"]`, search = `${quick} input[aria-label="Search models"]`;
let runtime: Awaited<ReturnType<typeof createFleetInstance>> | undefined;
let server: ReturnType<typeof startFleetHttpServer> | undefined;
let page: CdpPage | undefined;
try {
  if (live) {
    assert(liveModels && !liveModels.startsWith("--"), "Pass a Pi models.json path after --live");
    copyFileSync(liveModels, modelsPath);
  } else {
    await Bun.write(modelsPath, JSON.stringify({ providers: {
      "openai-codex": { models: [{ id: astra, name: title, reasoning: true }] },
      anthropic: { models: [{ id: "unsigned-catalog-probe", name: "Unsigned Catalog Probe" }] },
    } }));
  }
  new ConfigStore(home).update({ piAuthPath, piTiersPath: join(home, "tiers.json") });
  runtime = await createFleetInstance({ fleetHome: home, startScheduler: false, peerDiscovery: () => [] });
  const credential = live
    ? await new AccountStore(join(homedir(), ".pi", "agent", "auth.json"), home).read("openai-codex")
    : { type: "oauth" as const, access: "fixture", refresh: "fixture", expires: Date.now() + 600_000 };
  assert(credential?.type === "oauth" && credential.expires > Date.now(), "An active Codex sign-in is required");
  runtime.router.accounts.put("openai-codex", credential);
  server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
  page = await CdpPage.launch({ userDataDir: join(home, "browser"), captureShots: shots });
  await page.setViewport(1440, 900);
  await page.goto(server.url.href);
  await page.clickText("aside button", "Settings");
  await page.clickText('nav[aria-label="Settings sections"] button', "Models");
  await page.waitForSelector(quick);
  await page.clickText(`${quick} button`, "Edit");
  await page.clickText(`${quick} button`, "Add model");
  await page.fill(search, live ? "Claude" : "Unsigned Catalog Probe");
  await page.waitForText("No connected models match");
  await page.fill(search, "Astra");
  await page.waitForText(title);
  if (shots) {
    for (const [width, height] of [[1440, 900], [390, 844]] as const) {
      await page.setViewport(width, height);
      await page.eval(`document.querySelector(${JSON.stringify(picker)}).scrollIntoView({block:'center'})`);
      await page.screenshot(`artifacts/pi-model-picker-${width}.png`);
    }
  }
  await page.clickText(`${picker} button`, title);
  for (const step of [4, 3, 2]) await page.clickSelector(`${quick} button[aria-label="Move step ${step} earlier"]`);
  await page.clickText(`${quick} button`, "Save chain");
  await page.waitFor(`document.querySelector('${quick} ol li')?.textContent?.includes('${title}')`, "Astra saved as Quick primary");
  const config = new ConfigStore(home).get();
  assert.match(config.tiers.quick?.chain?.[0] ?? "", /^openai-codex\/gpt-6\.3-astra:/u);
  assert.equal(config.tiers.deep, undefined);
  assert.equal((await runtime.router.resolve("deep"))?.modelId, "gpt-6.2-astra");
  assert.equal((await runtime.router.resolve("quick"))?.modelId, astra);
  if (live) {
    const result = await runtime.router.completeText("quick", { prompt: "Reply with exactly: ASTRA_OK", timeoutMs: 40_000 });
    assert.equal(result?.selection.modelId, astra);
    assert.equal(result?.text, "ASTRA_OK");
    console.info("Live Fleet completion: GPT-6.3 Astra returned ASTRA_OK");
  }
  assert.deepEqual(page.errors, []);
  console.info("Pi catalog: Astra appears, unsigned providers stay hidden, Quick saves, Deep remains on 6.2");
} finally {
  await page?.close();
  server?.stop(true);
  await runtime?.stop();
  runtime?.cards.close();
  rmSync(home, { recursive: true, force: true });
}
