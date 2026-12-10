import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFleetInstance } from "../src/cli.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { CdpPage } from "./cdp.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";
import { screenshot } from "./screenshot.ts";

const shots = process.argv[2], home = mkdtempSync(join(tmpdir(), "fleet-card-replies-"));
const exportTitle = "Choose a format for the release export", choice = "Use CSV";
const rolloutTitle = "Choose a rollout plan", direction = "Start with the pilot group and show me their feedback.";
const exportAck = "CSV selected. I’ll bring the sample export back for review.";
const rolloutAck = "I’ll start with the pilot group and bring their feedback back here.";
const start = async () => {
  let owesExportAck = false;
  const runtime = await createFleetInstance({
    fleetHome: home, peerDiscovery: () => [], pollIntervalMs: 30, wakeCoalesceMs: 10, minWakeGapMs: 10,
    beforeStart: (inst) => installFauxE2eProviders(inst.router.models, {
      scenario: (text) => {
        if (text.startsWith("Captain message from card ") && text.includes(exportTitle) && text.endsWith(choice)) {
          owesExportAck = true;
          return fauxAssistantMessage("`FLEET_SILENT`");
        }
        if (owesExportAck && text.includes("visible acknowledgement")) {
          owesExportAck = false;
          return fauxAssistantMessage(exportAck);
        }
        if (text.startsWith("Captain message from card ") && text.includes(rolloutTitle) && text.endsWith(direction)) return fauxAssistantMessage(rolloutAck);
        return undefined;
      },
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
try {
  fixture = await start();
  const { cards } = fixture.runtime;
  const exportCard = cards.create({ mate: "firstmate", title: exportTitle, body: "Pick CSV or JSON for the sample export.", state: "held", holder: "captain",
    cardUi: { actions: [{ id: "csv", label: choice, effect: "approve", style: "primary", isDefault: true, declines: false }, { id: "json", label: "Use JSON", effect: "approve", style: "secondary", isDefault: false, declines: false }], uiState: {} } });
  const rolloutCard = cards.create({ mate: "firstmate", title: rolloutTitle, body: "Share any rollout requirements.", state: "held", holder: "captain" });
  page = await CdpPage.launch({ userDataDir: join(home, "chrome"), captureShots: Boolean(shots) });
  await page.setViewport(1440, 900, shots ? 2 : 1);
  await page.goto(fixture.url);
  const nav = 'aside nav[aria-label="Main navigation"] button';
  await page.clickText(nav, "Inbox");
  await page.waitForText("Needs you (2)");
  await page.clickText("main article button", choice);
  await page.waitForText("Needs you (1)");
  await page.fill('input[aria-label="Decision reply"]', direction);
  await page.clickText("main article button[type=submit]", "Send");
  await page.waitForText("Nothing waiting on you");
  await page.clickText(nav, "Home");

  const verify = async () => {
    const exportSource = `From card ${exportCard.id} · ${exportTitle}`, rolloutSource = `From card ${rolloutCard.id} · ${rolloutTitle}`;
    await page!.waitForText(exportAck);
    await page!.waitForText(rolloutAck);
    assert.deepEqual(await page!.eval(`Array.from(document.querySelectorAll('main .fleet-user-message')).map(el => el.innerText)`), [
      `${exportSource}\n${choice}`, `${rolloutSource}\nReply: ${direction}`,
    ], "Captain's card replies appear in arrival order");
    const timeline = await page!.eval<string>("document.querySelector('main').innerText");
    assert(timeline.indexOf(exportSource) < timeline.indexOf(exportAck) && timeline.indexOf(rolloutSource) < timeline.indexOf(rolloutAck));
    for (const ack of [exportAck, rolloutAck]) assert.equal(timeline.split(ack).length, 2, "Exactly one visible acknowledgement per reply");
    assert(!timeline.includes("FLEET_SILENT"));
    assert.equal(await page!.eval(`document.querySelectorAll('[data-fleet-activity], [data-fleet-wake]').length`), 0, "Card replies are not background wakes");
  };

  await verify();
  await page.reload();
  await verify();
  await fixture.close();
  fixture = undefined;
  fixture = await start();
  await page.goto(fixture.url);
  await verify();
  if (shots) {
    mkdirSync(shots, { recursive: true });
    await screenshot(fixture.url, join(shots, "card-replies-desktop.png"), ".fleet-user-message");
  }
  await page.setViewport(390, 844, shots ? 2 : 1);
  await page.reload();
  await verify();
  assert.equal(await page.eval("document.documentElement.scrollWidth === innerWidth"), true, "Phone chat fits viewport");
  if (shots) await page.screenshot(join(shots, "card-replies-phone.png"));
  assert.deepEqual(page.errors, []);
  console.log("PASS: Inbox decisions and typed replies appear in First Mate chat in order, with one visible acknowledgement each, after reload and restart.");
} finally {
  await page?.close();
  await fixture?.close();
  rmSync(home, { recursive: true, force: true });
}
