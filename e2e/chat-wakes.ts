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
  const group = "[data-fleet-activity]", wake = "[data-fleet-wake]", activity = `${wake} + div button[aria-expanded]`;
  const quietAgain = "Routine housekeeping: verified the build cache";
  const published = "Release artifacts published", deployment = "Routine housekeeping: checked deployment status";
  const waitForWake = (note: string, withTrace = false) => page!.waitFor(
    `${rows}.some(el => el.textContent.includes(${JSON.stringify(note)}) && ${withTrace ? "el.nextElementSibling?.textContent.includes('$ printf')" : "el.textContent.includes('Skipped')"})`,
    note,
  );
  cards.enqueueSystemWake("firstmate", "routine.progress", skipped, {}, { terminal: false });
  await waitForWake(skipped);
  cards.enqueueSystemWake("firstmate", "project.refresh", quiet, {}, { terminal: true });
  await waitForWake(quiet, true);
  cards.enqueueSystemWake("firstmate", "project.refresh", quietAgain, {}, { terminal: true });
  await waitForWake(quietAgain, true);
  cards.enqueueSystemWake("firstmate", "release.ready", published, {}, { terminal: true });
  await page.waitFor(`document.querySelector('main').innerText.split(${JSON.stringify(replies)}).length === 3`, "second wake reply");
  cards.enqueueSystemWake("firstmate", "project.refresh", deployment, {}, { terminal: true });
  await waitForWake(deployment, true);

  const verifyCollapsed = async () => {
    await page!.waitForSelector(`${group}:not([open])`);
    assert.deepEqual(await page!.eval(`Array.from(document.querySelectorAll('${group} > summary')).map(el => el.querySelector('span').innerText)`), ["4 Fleet wakes · 1 skipped"]);
    const time = await page!.eval<string>(`document.querySelector('${group} > summary span:last-child').innerText`);
    assert.match(time, /\d{1,2}:\d{2}/u);
    const lines = await page!.eval<string>("document.querySelector('main').innerText");
    let last = -1;
    for (const line of [captain, delivered, replies, "4 Fleet wakes · 1 skipped", replies, deployment]) {
      const next = lines.indexOf(line, last + 1);
      assert(next > last, `Expected ${line} in chronological order`);
      last = next;
    }
    for (const hidden of [skipped, quiet, quietAgain, published, skipReason, "FLEET_SILENT"]) assert(!lines.includes(hidden), hidden);
    assert(!await page!.eval(`document.querySelector('${group}').innerText.includes('$ printf')`), "Grouped quiet activity is hidden");
    assert.equal(lines.split(replies).length, 3, "Both wake replies remain visible");
  };

  const expandGroup = async () => {
    await page!.clickSelector(`${group} > summary`);
    const wakes = await page!.eval<string[][]>(`${rows}.filter(el => el.closest('${group}')).map(el => [el.querySelector('summary span:nth-of-type(2)').innerText, el.querySelector('summary span:last-child').innerText, el.nextElementSibling?.querySelector('button')?.innerText ?? ''])`);
    assert.deepEqual(wakes.map(([status, note]) => [status, note]), [
      ["Skipped", skipped], ["Delivered to First Mate", quiet], ["Delivered to First Mate", quietAgain], ["Delivered to First Mate", published],
    ]);
    assert.equal(wakes[0]![2], "");
    for (const wake of wakes.slice(1, 3)) assert.match(wake[2]!, /^Thought for \S+ · \$ printf/u);
    assert.equal(wakes[3]![2], "");
    await page!.clickText(`${group} ${wake} summary`, "Skipped");
    await page!.waitForText(skipReason);
    await page!.clickText(`${group} ${activity}`, "$ " + quietCommand);
    await page!.waitForText(quietThinking);
    await page!.clickText(`${group} ${wake} + div button:not([aria-expanded])`, "$ " + quietCommand);
    await page!.waitFor(`Array.from(document.querySelectorAll('main pre')).some(el => !el.closest('[inert]') && el.innerText.trim() === 'Project index is current')`, "quiet command output");
  };
  const collapseGroup = () => page!.clickSelector(`${group}[open] > summary`);

  await verifyCollapsed();
  await expandGroup();
  await collapseGroup();
  await page.clickSelector(`${group}:not([open]) > summary`);
  await page.waitForText(skipReason);
  await page.waitForText(quietThinking);
  await page.reload();
  await verifyCollapsed();
  await expandGroup();
  await fixture.close();
  fixture = undefined;
  fixture = await start();
  await page.goto(fixture.url);
  await verifyCollapsed();
  if (shots) await screenshot(fixture.url, join(shots, "after-desktop-collapsed.png"), group);
  await expandGroup();
  if (shots) {
    await page.eval(`document.querySelector('${group}').scrollIntoView({ block: 'start' })`);
    await page.screenshot(join(shots, "after-desktop-expanded.png"));
  }
  await page.setViewport(390, 844, shots ? 2 : 1);
  await page.reload();
  await verifyCollapsed();
  assert.equal(await page.eval("innerWidth === 390 && document.documentElement.scrollWidth === innerWidth"), true, "Phone chat fits viewport");
  const alignment = `document.querySelector('${group}').getBoundingClientRect().left === document.querySelector('${wake}').getBoundingClientRect().left`;
  assert.equal(await page.eval(alignment), true, "Group and standalone wake share the chat column");
  if (shots) await page.screenshot(join(shots, "after-phone-collapsed.png"));
  await expandGroup();
  if (shots) {
    await page.eval(`document.querySelector('${group}').scrollIntoView({ block: 'start' })`);
    await page.screenshot(join(shots, "after-phone-expanded.png"));
  }
  assert.deepEqual(page.errors, []);
  console.log("PASS: Chrome groups quiet and skipped wakes in order and keeps replies visible after reload and server restart.");
} finally {
  await page?.close();
  await fixture?.close();
  rmSync(home, { recursive: true, force: true });
}
