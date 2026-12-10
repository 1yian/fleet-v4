import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFleetInstance } from "../src/cli.ts";
import { ConfigStore } from "../src/config/store.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { CdpPage } from "./cdp.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";
import { screenshot } from "./screenshot.ts";

const shots = process.argv[2], home = mkdtempSync(join(tmpdir(), "fleet-card-replies-"));
new ConfigStore(home).update({ piAuthPath: join(home, "no-auth"), piTiersPath: join(home, "no-tiers") });
const exportTitle = "Choose a format for the release export", choice = "Use CSV";
const rolloutTitle = "Choose a rollout plan", direction = "Start with the pilot group and show me their feedback.";
const exportAck = "CSV selected. I’ll bring the sample export back for review.";
const rolloutAck = "I’ll start with the pilot group and bring their feedback back here.";
const laneDecisionTitle = "Approve ops staging deploy", laneDecisionReply = "Proceed with staging";
const laneDecisionAck = "Passed your approval to Ops for the staging deploy.";
const laneDecisionWakeReply = "Ops lane received staging approval and resumed the deploy.";
const laneReplyTitle = "Watch ops canary rollout", laneReplyText = "Keep canary at 10 percent";
const laneReplyAck = "Forwarded your canary instruction to Ops.";
const laneReplyWakeReply = "Ops lane received canary guidance and held at 10 percent.";
const abortTitle = "Abort test card", abortReply = "Pause the rollout";
const restartAckTitle = "Restart during ack card", restartAckReply = "Proceed after restart";
const restartAckVisible = "Recovered after restart and confirmed next steps.";

let entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
const gate = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() { entered.resolve(); await release.promise; return new Response("ok"); } });
let blockAckOnGate = false, expectRestartAck = false;

const start = async () => {
  let owesExportAck = false;
  const runtime = await createFleetInstance({
    fleetHome: home, peerDiscovery: () => [], pollIntervalMs: 30, wakeCoalesceMs: 10, minWakeGapMs: 10,
    beforeStart: (inst) => installFauxE2eProviders(inst.router.models, {
      scenario: (text, round) => {
        if (text.startsWith("Captain message from card ") && text.includes(exportTitle) && text.endsWith(choice)) {
          owesExportAck = true;
          return fauxAssistantMessage("`FLEET_SILENT`");
        }
        if (owesExportAck && text.includes("visible acknowledgement")) {
          owesExportAck = false;
          return fauxAssistantMessage(exportAck);
        }
        if (text.startsWith("Captain message from card ") && text.includes(rolloutTitle) && text.endsWith(direction)) return fauxAssistantMessage(rolloutAck);
        if (text.startsWith("Captain message from card ") && text.includes(laneDecisionTitle)) return fauxAssistantMessage(laneDecisionAck);
        if (text.startsWith("Fleet inbox for ops") && text.includes(laneDecisionTitle)) return fauxAssistantMessage(laneDecisionWakeReply);
        if (text.startsWith("Captain message from card ") && text.includes(laneReplyTitle)) return fauxAssistantMessage(laneReplyAck);
        if (text.startsWith("Fleet inbox for ops") && text.includes(laneReplyTitle)) return fauxAssistantMessage(laneReplyWakeReply);
        if (text.startsWith("Captain message from card ") && text.includes(abortTitle) && round === 0) {
          return fauxAssistantMessage([fauxToolCall("bash", { command: `curl -fsS ${gate.url.href}` })], { stopReason: "toolUse" });
        }
        if (text.startsWith("Captain message from card ") && text.includes(restartAckTitle)) {
          return fauxAssistantMessage("FLEET_SILENT");
        }
        if (text.includes("visible acknowledgement") && expectRestartAck) {
          if (blockAckOnGate && round === 0) {
            blockAckOnGate = false;
            return fauxAssistantMessage([fauxToolCall("bash", { command: `curl -fsS ${gate.url.href}` })], { stopReason: "toolUse" });
          }
          expectRestartAck = false;
          return fauxAssistantMessage(restartAckVisible);
        }
        return undefined;
      },
    }),
  });
  const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
  return { runtime, url: `http://127.0.0.1:${server.port}`, async close(force = false) {
    server.stop(true);
    if (force) await runtime.stop();
    else await runtime.stopAtQuietPoint();
    runtime.cards.close();
  } };
};

const waitUntil = async (fn: () => boolean, label: string, timeoutMs = 15_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await Bun.sleep(30);
  }
  throw new Error(`Timed out waiting for: ${label}`);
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
    const normalize = (text: string) => text.replace(/\s+/gu, " ").trim();
    const replies = await page!.eval<string[]>(`Array.from(document.querySelectorAll('main .fleet-user-message')).map(el => el.innerText)`);
    assert.deepEqual(replies.map(normalize), [
      `${exportSource}\n${choice}`, `${rolloutSource}\nReply: ${direction}`,
    ].map(normalize), "Captain's card replies appear in arrival order");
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

  fixture.runtime.configStore.upsertLane({ id: "ops", name: "Ops", parentMateId: "firstmate", description: "Ops lane", allowedRepos: [], tier: "orchestrator" });
  const laneEscalated = fixture.runtime.cards.create({ mate: "ops", title: laneDecisionTitle, body: "Escalated ops card.", state: "held", holder: "ops", directResume: false });
  fixture.runtime.cards.hold(laneEscalated.id, "firstmate", { by: "ops", reason: "Needs captain approval." });
  fixture.runtime.cards.hold(laneEscalated.id, "captain", { by: "firstmate", reason: "Needs captain approval." });
  const laneResolveRes = await fetch(`${fixture.url}/api/cards/${laneEscalated.id}/resolve`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ actionId: "reply", reply: laneDecisionReply }),
  });
  assert.equal(laneResolveRes.status, 200);
  await waitUntil(() => fixture!.runtime.getChatHistory("firstmate").some((m) => m.role === "assistant" && m.text.includes(laneDecisionAck)), "firstmate ack for escalated lane decision");
  await waitUntil(() => fixture!.runtime.getChatHistory("ops").some((m) => m.role === "assistant" && m.text.includes(laneDecisionWakeReply)), "ops wake for escalated lane decision");

  const laneHeld = fixture.runtime.cards.create({ mate: "ops", title: laneReplyTitle, body: "Open ops card.", state: "held", holder: "ops" });
  const laneReplyRes = await fetch(`${fixture.url}/api/cards/${laneHeld.id}/reply`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: laneReplyText }),
  });
  assert.equal(laneReplyRes.status, 200);
  await waitUntil(() => fixture!.runtime.getChatHistory("firstmate").some((m) => m.role === "assistant" && m.text.includes(laneReplyAck)), "firstmate ack for open lane card reply");
  await waitUntil(() => fixture!.runtime.getChatHistory("ops").some((m) => m.role === "assistant" && m.text.includes(laneReplyWakeReply)), "ops wake for open lane card reply");

  const abortCard = fixture.runtime.cards.create({ mate: "firstmate", title: abortTitle, body: "Abort test.", state: "held", holder: "firstmate" });
  entered = Promise.withResolvers<void>(); release = Promise.withResolvers<void>();
  const abortRes = await fetch(`${fixture.url}/api/cards/${abortCard.id}/reply`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: abortReply }),
  });
  assert.equal(abortRes.status, 200);
  const { entry: abortEntry } = (await abortRes.json()) as { entry: { id: string } };
  await entered.promise;
  await fixture.runtime.stopChat("firstmate");
  release.resolve();
  await waitUntil(() => fixture!.runtime.getChatHistory("firstmate").some((m) => m.id === `captain-${abortEntry.id}-a`), "aborted card reply diagnostic");
  const abortMsg = fixture.runtime.getChatHistory("firstmate").find((m) => m.id === `captain-${abortEntry.id}-a`);
  assert.equal(abortMsg?.role, "system");
  assert(abortMsg?.text.includes("Mate reply not delivered (aborted)"), `Expected aborted diagnostic, got: ${abortMsg?.text}`);
  assert(!fixture.runtime.getChatHistory("firstmate").some((m) => m.text.includes("couldn't confirm what happened next")));

  const restartAckCard = fixture.runtime.cards.create({ mate: "firstmate", title: restartAckTitle, body: "Restart ack test.", state: "held", holder: "firstmate" });
  entered = Promise.withResolvers<void>(); release = Promise.withResolvers<void>();
  blockAckOnGate = true; expectRestartAck = true;
  const restartAckRes = await fetch(`${fixture.url}/api/cards/${restartAckCard.id}/reply`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: restartAckReply }),
  });
  assert.equal(restartAckRes.status, 200);
  const { entry: restartAckEntry } = (await restartAckRes.json()) as { entry: { id: string } };
  await entered.promise;
  await fixture.close(true);
  release.resolve();
  fixture = undefined;
  fixture = await start();
  await waitUntil(() => fixture!.runtime.getChatHistory("firstmate").some((m) => m.id === `captain-${restartAckEntry.id}-a`), "recovered card reply ack after restart");
  const recoveredMsg = fixture.runtime.getChatHistory("firstmate").find((m) => m.id === `captain-${restartAckEntry.id}-a`);
  assert.equal(recoveredMsg?.role, "assistant");
  assert.equal(recoveredMsg?.text, restartAckVisible);

  console.log("PASS: Inbox decisions and typed replies appear in First Mate chat in order, wake lane mates, preserve aborted diagnostics, and recover ack after restart.");
} finally {
  gate.stop(true);
  await page?.close();
  await fixture?.close();
  rmSync(home, { recursive: true, force: true });
}
