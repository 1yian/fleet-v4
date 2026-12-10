import { fauxAssistantMessage, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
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
const quietThinking = "Checking the refreshed project index before deciding whether to notify the captain.";
const quietCommand = "printf 'Project index is current'";
const home = mkdtempSync(join(tmpdir(), "fleet-chat-wakes-"));
const start = async () => {
  const runtime = await createFleetInstance({
    fleetHome: home, peerDiscovery: () => [], pollIntervalMs: 30, wakeCoalesceMs: 10, minWakeGapMs: 10,
    beforeStart: (inst) => installFauxE2eProviders(inst.router.models, {
      scenario: (text, toolResults) => text.includes("Routine housekeeping") && toolResults === 0
        ? fauxAssistantMessage([fauxThinking(quietThinking), fauxToolCall("bash", { command: quietCommand })], { stopReason: "toolUse" })
        : undefined,
    }),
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
  await page.waitFor(`!document.querySelector('button[aria-label="Stop"]')`, "captain turn settled");

  const card = cards.create({ mate: "firstmate", title: delivered, body: "Verify the release checks", state: "running", holder: "worker:release" });
  cards.hold(card.id, "firstmate", { by: "worker:release", reason: "All checks passed. Ready for First Mate review." });
  await page.waitForText(replies);
  cards.enqueueSystemWake("firstmate", "routine.progress", skipped, {}, { terminal: false });
  await page.waitForText("Skipped");
  cards.enqueueSystemWake("firstmate", "project.refresh", quiet, {}, { terminal: true });

  const activityButton = '[data-fleet-wake] + div > button';
  const verifyCollapsed = async () => {
    await page!.waitForSelector(`${activityButton}[aria-expanded="false"]`);
    const activity = await page!.eval<string>(`${rows}.at(-1).nextElementSibling.querySelector('button').textContent`);
    assert.match(activity, /^Thought for \S+ · \$ printf/u);
    assert.deepEqual(await page!.eval(`${rows}.map(el => [el.querySelector('summary span:nth-of-type(2)').innerText, el.open])`), [
      ["Delivered to First Mate", false], ["Skipped", false], ["Delivered to First Mate", false],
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
  const verifyActivity = async () => {
    await page!.clickText(activityButton, "$ " + quietCommand);
    await page!.waitForText(quietThinking);
    await page!.clickText('[data-fleet-wake] + div > div button', "$ " + quietCommand);
    await page!.waitFor(`Array.from(document.querySelectorAll('main pre')).some(el => !el.closest('[inert]') && el.innerText.trim() === 'Project index is current')`, "quiet command output");
    await page!.clickText(activityButton, "Thought for");
  };
  const expandSkip = async () => {
    await page!.clickText("[data-fleet-wake] summary", "Skipped");
    await page!.waitForText(skipReason);
    await page!.waitForText(skipped);
  };

  await verifyCollapsed();
  await expandSkip();
  await page.clickText("[data-fleet-wake] summary", "Skipped");
  await verifyActivity();
  await page.reload();
  await page.waitFor(`document.querySelectorAll('[data-fleet-wake]:not([open])').length === 3`, "collapsed wakes after reload");
  await verifyCollapsed();
  await verifyActivity();
  await fixture.close();
  fixture = undefined;
  fixture = await start();
  await page.goto(fixture.url);
  await verifyCollapsed();
  await verifyActivity();
  if (shots) await screenshot(fixture.url, join(shots, "fleet-wakes-desktop.png"), activityButton);
  await page.setViewport(390, 844, shots ? 2 : 1);
  await verifyCollapsed();
  await expandSkip();
  assert.equal(await page.eval("innerWidth === 390 && document.documentElement.scrollWidth === innerWidth"), true, "Phone chat fits viewport");
  if (shots) {
    await page.clickText(activityButton, "Thought for");
    await page.waitForText(quietThinking);
    await page.eval(`${rows}.at(-1).scrollIntoView({ block: 'center' })`);
    await page.waitFor(`getComputedStyle(document.querySelector('button[aria-label="Jump to latest"]')).opacity === '0'`, "phone chat scrolled to latest");
    await page.screenshot(join(shots, "fleet-wakes-phone.png"));
  }
  assert.deepEqual(page.errors, []);
  console.log("PASS: Chrome shows delivered and skipped wakes and a quiet turn's expandable activity after reload and server restart.");
} finally {
  await page?.close();
  await fixture?.close();
  rmSync(home, { recursive: true, force: true });
}
