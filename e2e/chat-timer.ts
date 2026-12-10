import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { ConfigStore } from "../src/config/store.ts";
import { createFleetInstance } from "../src/cli.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { CdpPage } from "./cdp.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

const home = mkdtempSync(join(tmpdir(), "fleet-chat-timer-")), shots = process.argv[2];
let startedAt = 0;
try {
  new ConfigStore(home).update({ piAuthPath: join(home, "no-auth"), piTiersPath: join(home, "no-tiers") });
  const runtime = await createFleetInstance({ fleetHome: home, peerDiscovery: () => [], beforeStart: rt => installFauxE2eProviders(rt.router.models, { scenario: (text, round) => {
    if (!text.includes("Check the turn timer")) return;
    if (!round) startedAt = Date.now();
    return round < 2 ? fauxAssistantMessage([fauxToolCall("bash", { command: `sleep ${round ? 6 : 2}` })], { stopReason: "toolUse" }) : fauxAssistantMessage("Timer check complete.");
  } }) });
  const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
  let page: CdpPage | undefined;
  try {
    page = await CdpPage.launch({ userDataDir: join(home, "chrome"), captureShots: Boolean(shots) });
    await page.send("Network.enable");
    await page.send("Network.setBlockedURLs", { urls: ["https://fonts.googleapis.com/*", "https://fonts.gstatic.com/*"] });
    await page.send("Page.addScriptToEvaluateOnNewDocument", { source: "const wallNow = Date.now; Date.now = () => wallNow() + 90000" });
    await page.goto(`http://127.0.0.1:${server.port}`);
    await page.fill("main textarea", "Check the turn timer");
    await page.clickSelector('button[aria-label="Send message"]');
    for (const sample of ["live", "reloaded"]) {
      if (sample === "reloaded") await page.reload();
      const label = await page.waitFor<string>(`[...document.querySelectorAll('main button[aria-expanded]')].map(b => b.innerText).find(t => / · [\\d.]+s/.test(t))`, "visible turn duration");
      const displayed = Number(label.match(/ · ([\d.]+)s/u)?.[1]), expected = (Date.now() - startedAt) / 1000;
      assert(Math.abs(displayed - expected) <= 1, `${sample}: ${label}, expected ${expected}s`);
      console.log(`${sample}: displayed ${displayed}s, ${expected}s since first provider invocation`);
      if (shots) await page.screenshot(join(shots, `${sample}.png`));
      if (sample === "live") await page.waitForText("sleep 6");
    }
    await page.waitForText("Timer check complete.");
  } finally {
    await page?.close(); server.stop(true); await runtime.stop(); runtime.cards.close();
  }
} finally { rmSync(home, { recursive: true, force: true }); }
