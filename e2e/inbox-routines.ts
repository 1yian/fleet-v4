import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFleetInstance } from "../src/cli.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { CdpPage } from "./cdp.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

const shots = process.env.FLEET_SHOTS_DIR;
const home = mkdtempSync(join(tmpdir(), "fleet-inbox-routines-"));
try {
  const runtime = await createFleetInstance({
    fleetHome: home, pollIntervalMs: 50, peerDiscovery: () => [],
    beforeStart: (inst) => { installFauxE2eProviders(inst.router.models, {}); },
  });
  const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
  let page: CdpPage | undefined;
  try {
    page = await CdpPage.launch({ userDataDir: join(home, "chrome"), captureShots: Boolean(shots) });
    await page.setViewport(1440, 900);
    await page.goto(server.url.href);
    await page.clickText('aside nav[aria-label="Main navigation"] button', /\bInbox\b/u);
    await page.waitForText("Nothing waiting on you");
    await page.clickText('main [role="tab"]', /^Routines$/u);
    await page.waitForText("No routines yet");
    runtime.configStore.upsertLane({ id: "release", name: "Release Mate", allowedRepos: [], parentMateId: "firstmate", description: "", tier: "orchestrator" });
    const check = runtime.cards.triggers.add("firstmate", { when: "check:printf '%s\\n' 'refs/heads/main'", every: "2m", mode: "changed", repeat: true, note: "Wake me when origin/main moves." });
    const event = runtime.cards.triggers.add("release", { when: "event:merge.landed project=fleet-v4", repeat: true, note: "Review the latest Fleet landing." });
    const checkRow = `article[aria-labelledby="${check.id}-title"]`;
    const eventRow = `article[aria-labelledby="${event.id}-title"]`;
    const read = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`;
    const expectText = (selector: string, text: string) => page!.waitFor(`${read(selector)}?.innerText.includes(${JSON.stringify(text)})`, `${selector}: ${text}`);
    await expectText(checkRow, "Check every 2 minutes");
    await expectText(checkRow, "First Mate");
    await expectText(checkRow, "Wake me when origin/main moves.");
    await expectText(checkRow, "Next check");
    await expectText(eventRow, "When a merge lands");
    await expectText(eventRow, "Release Mate · project: fleet-v4");
    await expectText(eventRow, "Review the latest Fleet landing.");
    await expectText(eventRow, "On matching event");
    assert.equal(await page.eval(`${read(`${eventRow} dl`)}.querySelectorAll('time').length`), 0, "An event cursor is not a timestamp");
    await page.clickSelector(`${checkRow} summary`);
    await expectText(checkRow, "unchanged");
    assert.match(await page.eval<string>(`${read(`${checkRow} dl time`)}.dateTime`), /^\d{4}-\d\d-\d\dT/u);
    await expectText(`${checkRow} dl time`, "in ");
    await page.clickSelector(`${checkRow} summary`);
    const card = runtime.cards.create({ title: "Release", body: "Release", mate: "release", project: "fleet-v4", state: "running" });
    const token = runtime.mintAxiToken({ role: "worker", mateId: "release", cardId: card.id, epoch: card.epoch, convId: card.id });
    const report = await runtime.executeAxi(token, ["report", "--status", "merged", "--summary", "Landed", "--commit", "0123456789abcdef0123456789abcdef01234567"]);
    assert.equal(report.exitCode, 0, report.stdout);
    await expectText(eventRow, "1 / 0");
    await page.clickSelector(`${eventRow} summary`);
    await expectText(eventRow, "Fired (woke mate)");
    if (shots) await page.screenshot(join(shots, "routines-desktop.png"));

    await page.setViewport(390, 844);
    await page.clickSelector('button[aria-label="Open navigation"]');
    await page.clickText('dialog[open] nav[aria-label="Main navigation"] button', /\bInbox\b/u);
    await page.waitFor('!document.querySelector("dialog[open]")', "Inbox dismisses navigation");
    await page.waitForSelector('main section[data-ready][aria-label="Routines"]');
    await page.eval('document.activeElement?.blur()');
    if (shots) await page.screenshot(join(shots, "routines-phone.png"));
    await page.setViewport(320, 720);
    assert.equal(await page.eval(`Array.from(document.querySelectorAll('main [role="tab"], main article')).every(el => el.getBoundingClientRect().right <= innerWidth)`), true, "Routines and Inbox tabs fit narrow phones");
    runtime.cards.triggers.manage(check.id, "pause");
    await expectText(checkRow, "Paused");
    await expectText(checkRow, "Not scheduled");
    await page.clickText('main [role="tab"]', /\bSnoozed\b/u);
    await page.waitForText("No snoozed decisions");
    assert.deepEqual(page.errors, [], "Browser errors");
    console.log("PASS: Inbox Routines shows two mates, a check schedule and a merge event, live runs and pause state, and fits a 320px phone.");
  } finally {
    await page?.close();
    server.stop(true);
    await runtime.stop();
    runtime.cards.close();
  }
} finally {
  rmSync(home, { recursive: true, force: true });
}
