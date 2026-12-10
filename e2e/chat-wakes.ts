import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFleetInstance } from "../src/cli.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { CdpPage } from "./cdp.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";
import { screenshot } from "./screenshot.ts";

const shots = process.argv[2];
const home = mkdtempSync(join(tmpdir(), "fleet-chat-wakes-"));
const start = async () => {
  const runtime = await createFleetInstance({
    fleetHome: home, peerDiscovery: () => [], pollIntervalMs: 30, wakeCoalesceMs: 10, minWakeGapMs: 10,
    beforeStart: (inst) => installFauxE2eProviders(inst.router.models),
  });
  const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
  return { runtime, url: `http://127.0.0.1:${server.port}`, async close() {
    server.stop(true);
    await runtime.stopAtQuietPoint();
    runtime.cards.close();
  } };
};

let fixture: Awaited<ReturnType<typeof start>> | undefined, page: CdpPage | undefined;
const replies = "Acknowledged wake notification and reviewed open cards.";
const delivered = "Release checks ready for review", skipped = "Routine noise: check still running", quiet = "Routine housekeeping: refreshed project index";
const rows = `Array.from(document.querySelectorAll('[data-fleet-wake]'))`;
const skipReason = "Skip reason: Routine progress, redundant status note, or already handled/expected update that does not need an interruption.";
try {
  fixture = await start();
  const { cards } = fixture.runtime;
  page = await CdpPage.launch({ userDataDir: join(home, "chrome"), captureShots: Boolean(shots) });
  await page.setViewport(1440, 900, shots ? 2 : 1);
  await page.goto(fixture.url);
  const composer = 'textarea[placeholder*="Message First Mate"]', captain = "Show me what happened with the release checks.";
  await page.fill(composer, captain);
  await page.clickSelector('button[aria-label="Send message"]:not(:disabled)');
  await page.waitForText(captain);
  await page.waitFor(`!document.querySelector('button[aria-label="Stop response"]')`, "captain turn settled");

  const card = cards.create({ mate: "firstmate", title: delivered, body: "Verify the release checks", state: "running", holder: "worker:release" });
  cards.hold(card.id, "firstmate", { by: "worker:release", reason: "All checks passed. Ready for First Mate review." });
  await page.waitForText(replies);
  cards.enqueueSystemWake("firstmate", "routine.progress", skipped, {}, { terminal: false });
  await page.waitForText("Skipped by Jev");
  cards.enqueueSystemWake("firstmate", "project.refresh", quiet, {}, { terminal: true });

  const verifyCollapsed = async () => {
    await page!.waitFor(`document.body.innerText.includes('Handled quietly')`, "quiet wake status");
    assert.deepEqual(await page!.eval(`${rows}.map(el => [el.querySelector('summary span:nth-of-type(2)').innerText, el.open])`), [
      ["Delivered", false], ["Skipped by Jev", false], ["Handled quietly", false],
    ]);
    const lines = await page!.eval<string>("document.querySelector('main').innerText");
    let last = -1;
    for (const line of [captain, delivered, replies, skipped, quiet]) {
      const next = lines.indexOf(line);
      assert(next > last, `Expected ${line} in chronological order`);
      last = next;
    }
    assert(!lines.includes("FLEET_SILENT") && !lines.includes(skipReason));
    assert.equal(lines.split(replies).length, 2, "Only the delivered wake has a visible reply");
  };
  const expandSkip = async () => {
    await page!.clickText("[data-fleet-wake] summary", "Skipped by Jev");
    await page!.waitForText(skipReason);
    await page!.waitForText(skipped);
  };

  await verifyCollapsed();
  await expandSkip();
  await page.clickText("[data-fleet-wake] summary", "Skipped by Jev");
  await verifyCollapsed();
  await page.reload();
  await page.waitFor(`document.querySelectorAll('[data-fleet-wake]:not([open])').length === 3`, "collapsed wakes after reload");
  await verifyCollapsed();
  await fixture.close();
  fixture = undefined;
  fixture = await start();
  await page.goto(fixture.url);
  await verifyCollapsed();
  if (shots) await screenshot(fixture.url, join(shots, "fleet-wakes-desktop.png"), "[data-fleet-wake]");
  await page.setViewport(390, 844, shots ? 2 : 1);
  await verifyCollapsed();
  await expandSkip();
  assert.equal(await page.eval("innerWidth === 390 && document.documentElement.scrollWidth === innerWidth"), true, "Phone chat fits viewport");
  if (shots) {
    await page.eval(`${rows}.at(-1).scrollIntoView({ block: 'center' })`);
    await page.waitFor(`getComputedStyle(document.querySelector('button[aria-label="Jump to latest"]')).opacity === '0'`, "phone chat scrolled to latest");
    await page.screenshot(join(shots, "fleet-wakes-phone.png"));
  }
  assert.deepEqual(page.errors, []);
  console.log("PASS: Chrome shows delivered, Jev-skipped, and quietly handled wakes inline in chronological order after reload and server restart.");
} finally {
  await page?.close();
  await fixture?.close();
  rmSync(home, { recursive: true, force: true });
}
