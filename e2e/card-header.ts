import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFleetInstance } from "../src/cli.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { CdpPage } from "./cdp.ts";

const shot = process.argv[2];
const home = mkdtempSync(join(tmpdir(), "fleet-card-header-"));
try {
  const runtime = await createFleetInstance({ fleetHome: home, startScheduler: false, peerDiscovery: () => [] });
  const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
  let page: CdpPage | undefined;
  try {
    const card = runtime.cards.create({
      mate: "firstmate", project: "demo-app", title: "Add a CSV export",
      body: "Let captains export the current report as a CSV file.",
    });
    runtime.cards.updateExecution(card.id, { branchName: `fleet/${card.id}` });
    assert(runtime.cards.claimCard(card.id), "Fixture card should start Running");

    page = await CdpPage.launch({ userDataDir: join(home, "chrome"), captureShots: Boolean(shot) });
    await page.send("Network.enable");
    await page.send("Network.setBlockedURLs", { urls: ["https://fonts.googleapis.com/*", "https://fonts.gstatic.com/*"] });
    await page.goto(`http://127.0.0.1:${server.port}`);
    await page.clickText(`aside [data-card-id="${card.id}"] button[title]`, card.title);
    const headerText = 'document.querySelector("main header:has(h1)")?.innerText';
    const headerActions = 'Array.from(document.querySelectorAll("main header:has(h1) button"), button => button.getAttribute("aria-label") || button.innerText.trim()).filter(Boolean)';
    await page.waitFor(`${headerText}?.includes("Running") && ${headerText}?.includes(${JSON.stringify(card.title)})`, "Running card detail");
    if (shot) await page.screenshot(shot);
    assert.deepEqual(await page.eval(headerActions), ["Back to Home", "Card actions"], "Running card header actions");

    await page.clickSelector('main header:has(h1) button[aria-label="Card actions"]');
    await page.clickText('main header:has(h1) [role="menu"] button', /^\s*Cancel card\s*$/u);
    await page.waitFor(`${headerText}?.includes("Canceled")`, "Canceled card detail");
    assert.deepEqual(await page.eval(headerActions), ["Back to Home"], "Canceled card header actions");
    assert.deepEqual(page.errors, [], "Browser errors");
    console.log("PASS: Captain opens a Running card with a minimal top bar and Cancel inside the ... menu, then cancels it.");
  } finally {
    await page?.close();
    server.stop(true);
    await runtime.stop();
    runtime.cards.close();
  }
} finally {
  rmSync(home, { recursive: true, force: true });
}
