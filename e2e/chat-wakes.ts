import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFleetInstance } from "../src/cli.ts";
import type { ChatMessage } from "../src/harness/runtime.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { CdpPage } from "./cdp.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";
import { screenshot } from "./screenshot.ts";

const shots = process.argv[2];
const quietThinking = "Checking the refreshed project index.", quietCommand = "printf 'Project index is current'";
const delivered = "Release checks ready for review", skipped = "Routine noise: check still running";
const quiet = "Routine housekeeping: refreshed project index", published = "Release artifacts published";
const reply = "Release checks passed and the build is ready for review.";
const home = mkdtempSync(join(tmpdir(), "fleet-chat-wakes-"));
let cardId: string;
const start = async () => {
  const runtime = await createFleetInstance({
    fleetHome: home, peerDiscovery: () => [], pollIntervalMs: 30, wakeCoalesceMs: 10, minWakeGapMs: 10,
    beforeStart: (inst) => installFauxE2eProviders(inst.router.models, {
      scenario(text, round) {
        if (text.startsWith("Fleet inbox") && text.includes(delivered)) inst.cards.addEntry(cardId, { by: "firstmate", kind: "status", text: "Reviewed release checks." });
        if (text.includes("Routine housekeeping") && !round) return fauxAssistantMessage([fauxThinking(quietThinking), fauxToolCall("bash", { command: quietCommand })], { stopReason: "toolUse" });
        if (text.includes(published)) {
          if (round === 0) return fauxAssistantMessage([fauxThinking("Reviewing the release card."), fauxToolCall("bash", { command: `fleet card ${cardId}` })], { stopReason: "toolUse" });
          if (round === 1) return fauxAssistantMessage([fauxThinking("Verifying the build."), fauxToolCall("bash", { command: "printf 'Build verified'" })], { stopReason: "toolUse" });
          return fauxAssistantMessage([fauxThinking("All checks passed."), fauxText(reply)]);
        }
        if (text.includes("Quiet model check")) return round ? fauxAssistantMessage([fauxToolCall("yield", {})], { stopReason: "toolUse" }) : fauxAssistantMessage([fauxToolCall("bash", { command: "fleet models" })], { stopReason: "toolUse" });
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
const drawer = "main [data-activity-drawer]", labels = `${drawer} > button`, expanded = `${drawer}:has(> button[aria-expanded=true])`;
const firstReply = "Acknowledged wake notification and reviewed open cards.";
const skipReason = "Skip reason: Routine progress, redundant status note, or already handled/expected update that does not need an interruption.";
try {
  fixture = await start();
  const { cards, bus } = fixture.runtime;
  const ts = Date.now() - 1000;
  fixture.runtime.getChatHistory("firstmate").push({
    id: "legacy", mateId: "firstmate", role: "assistant", text: "The release is queued.", ts, thinking: "Checking the release queue.",
    tools: [{ name: "bash", summary: "$ printf queued", input: "printf queued", output: "queued", id: "old", status: "done", startedAt: ts }],
  });
  page = await CdpPage.launch({ userDataDir: join(home, "chrome"), captureShots: Boolean(shots) });
  await page.setViewport(1440, 900, shots ? 2 : 1);
  await page.goto(fixture.url);
  const captain = "Show me what happened with the release checks.";
  await page.fill('textarea[placeholder*="Message First Mate"]', captain);
  await page.clickSelector('button[aria-label="Send message"]:not(:disabled)');
  await page.waitForText(captain);
  await page.waitFor(`document.querySelector('main').innerText.includes('OK') && !document.querySelector('button[aria-label="Stop"]')`, "captain turn settled");
  const card = cards.create({ mate: "firstmate", title: delivered, body: "Verify the release checks", state: "running", holder: "worker:release" });
  cardId = card.id;
  cards.hold(card.id, "firstmate", { by: "worker:release", reason: "All checks passed. Ready for First Mate review." });
  await page.waitForText(firstReply);
  const wake = async (note: string, status: "quiet" | "skipped" | "delivered") => {
    const settled = Promise.withResolvers<void>();
    const unsubscribe = bus.subscribe(({ type, data }) => {
      const row = data.message as ChatMessage | undefined;
      if (type === "chat.message" && row?.fleetWake?.status === status && row.text.includes(note)) settled.resolve();
    });
    const timeout = setTimeout(() => settled.reject(new Error(`Wake did not settle: ${note}`)), 15_000);
    try {
      cards.enqueueSystemWake("firstmate", "release.check", note, {}, { terminal: status !== "skipped" });
      await settled.promise;
    } finally { clearTimeout(timeout); unsubscribe(); }
  };
  await wake(skipped, "skipped");
  await wake(quiet, "quiet");
  await wake(published, "delivered");
  await wake("Routine housekeeping: verified the build cache", "quiet");
  await wake("Quiet model check", "quiet");

  const verifyCollapsed = async () => {
    await page!.waitForText(reply);
    await page!.waitForText("Thinking · 2 steps");
    assert.deepEqual(await page!.eval(`Array.from(document.querySelectorAll('${labels}'), el => el.firstElementChild.nextElementSibling.innerText)`), ["Thinking · 1 step", "Thinking", "Thinking · 3 steps", "Thinking · 2 steps"]);
    const times = await page!.eval<string[]>(`Array.from(document.querySelectorAll('${labels}'), el => el.innerText).slice(1)`);
    for (const time of times) assert.match(time, /\d{1,2}:\d{2}/u);
    const lines = await page!.eval<string>("document.querySelector('main').innerText");
    let last = -1;
    for (const line of [captain, "Thinking", firstReply, "Thinking · 3 steps", reply, "Thinking · 2 steps"]) {
      const next = lines.indexOf(line, last + 1);
      assert(next > last, `Expected ${line} in chronological order`);
      last = next;
    }
    for (const hidden of ["Fleet wake", delivered, skipped, quiet, published, "Inspected", "Checked models", "$ printf", skipReason]) assert(!lines.includes(hidden), hidden);
    assert.equal(await page!.eval(`document.querySelectorAll('${expanded}, main [aria-label="Fleet command details"]').length`), 0);
  };
  const expandReply = async () => {
    await page!.clickText(labels, "Thinking · 3 steps");
    const notes = await page!.eval<string[][]>(`Array.from(document.querySelectorAll('${expanded} [data-fleet-wake] summary'), el => [el.querySelector('span:nth-of-type(2)').innerText, el.querySelector('span:last-child').innerText])`);
    assert.deepEqual(notes, [["Skipped", skipped], ["Delivered to First Mate", quiet], ["Delivered to First Mate", published]]);
    const lines = await page!.eval<string>(`document.querySelector('${expanded}').innerText`);
    let last = -1;
    for (const item of [skipped, quiet, quietThinking, `$ ${quietCommand}`, published, "Reviewing the release card.", `Inspected ${cardId}`, "Verifying the build.", "$ printf 'Build verified'", "All checks passed."]) {
      assert(lines.indexOf(item) > last, `Expected ${item} in chronological order: ${lines}`);
      last = lines.indexOf(item);
    }
    assert.equal(await page!.eval(`document.querySelectorAll('${expanded} [data-activity-drawer]').length`), 0);
  };
  await verifyCollapsed();
  await expandReply();
  await page.clickText(`${expanded} summary`, "Skipped");
  await page.waitForText(skipReason);
  await page.clickText(`${expanded} button`, `$ ${quietCommand}`);
  await page.waitFor(`Array.from(document.querySelectorAll('main pre')).some(el => !el.closest('[inert]') && el.innerText.trim() === 'Project index is current')`, "quiet command output");
  await page.clickText(labels, "Thinking · 3 steps");
  await page.clickText(labels, "Thinking · 3 steps");
  await page.waitForText(skipReason);
  await page.clickSelector(`${expanded} [aria-label="Fleet command details"]`);
  await page.waitFor(`Array.from(document.querySelectorAll('main pre')).some(el => !el.closest('[inert]') && el.innerText === 'fleet card ${cardId}')`, "raw Fleet command");
  await page.clickText(`${expanded} button`, `Inspected ${cardId}`);
  await page.waitFor(`document.querySelector('main header h1')?.innerText === ${JSON.stringify(delivered)}`, "Inspect opens the release card");
  await page.clickSelector('button[aria-label="Back to Home"]');
  await verifyCollapsed();
  await page.clickText(labels, "Thinking · 2 steps");
  await page.waitForText("Checked models");
  assert.equal(await page.eval(`document.querySelectorAll('${expanded} [data-fleet-wake]').length`), 2);
  await page.clickText(`${expanded} button`, "Checked models");
  await page.waitForText("Connected model accounts");
  await fixture.close();
  fixture = undefined;
  fixture = await start();
  await page.goto(fixture.url);
  await verifyCollapsed();
  await page.clickText(labels, "Thinking · 1 step");
  assert.match(await page.eval<string>(`document.querySelector('${expanded}').innerText`), /Checking the release queue\.[\s\S]+\$ printf queued/u);
  await page.reload();
  await verifyCollapsed();
  if (shots) await screenshot(fixture.url, join(shots, "after-desktop-collapsed.png"), drawer);
  await expandReply();
  if (shots) await page.screenshot(join(shots, "after-desktop-expanded.png"));
  await page.setViewport(390, 844, shots ? 2 : 1);
  await page.reload();
  await verifyCollapsed();
  if (shots) await page.screenshot(join(shots, "after-phone-collapsed.png"));
  await expandReply();
  assert.equal(await page.eval("innerWidth === 390 && document.documentElement.scrollWidth === innerWidth"), true, "Phone chat fits viewport");
  if (shots) await page.screenshot(join(shots, "after-phone-expanded.png"));
  assert.deepEqual(page.errors, []);
  console.log("PASS: Wakes, thoughts, tools and Fleet actions share a chronological drawer with details and navigation, including after restart and on phones.");
} finally {
  await page?.close();
  await fixture?.close();
  rmSync(home, { recursive: true, force: true });
}
