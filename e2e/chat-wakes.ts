import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFleetInstance } from "../src/cli.ts";
import { ConfigStore } from "../src/config/store.ts";
import type { ChatMessage, LiveStreamState } from "../src/harness/runtime.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { CdpPage } from "./cdp.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";
import { screenshot } from "./screenshot.ts";

const shots = process.argv[2];
const quietThinking = "Checking the refreshed project index.", quietCommand = "printf 'Project index is current'";
const delivered = "Release checks ready for review", skipped = "Routine noise: check still running";
const quiet = "Routine housekeeping: refreshed project index", published = "The captain handed back the browser. Verify the published release artifacts.";
const review = "Quiet release review", models = "Quiet model check", followup = "Follow-up release published", late = "Quiet late check", lateCommand = "printf 'Late check'";
const askQuietly = "Request launch signoff silently", askWithReply = "Request rollback signoff with context";
const reask = "Can I review the launch checks again?", intro = "Here are the latest checks.", reaskReply = "Yes, all launch checks passed.";
const reaskGate = Promise.withResolvers<void>(), embedGate = Promise.withResolvers<void>();
const showLaunch = "Show me the launch card", partial = 'root = Col([Markdown("Launch details:"), CardEmbed("#4';
const followupReply = "The follow-up release is ready.";
const draft = "I will verify the build before reporting back.";
const reply = "Release checks passed and the build is ready for review.";
const inOrder = (chat: string, items: string[]) => {
  let last = -1;
  for (const item of items) {
    const next = chat.indexOf(item, last + 1);
    assert(next > last, `Expected ${item} in chronological order: ${chat}`);
    last = next;
  }
};
const releaseReply = Promise.withResolvers<void>();
const home = mkdtempSync(join(tmpdir(), "fleet-chat-wakes-"));
new ConfigStore(home).update({ piTiersPath: join(home, "tiers.json") });
let cardId: string;
const start = async () => {
  const runtime = await createFleetInstance({
    fleetHome: home, peerDiscovery: () => [], pollIntervalMs: 30, wakeCoalesceMs: 10, minWakeGapMs: 10,
    beforeStart: (inst) => installFauxE2eProviders(inst.router.models, {
      async *textChunks(text) {
        if (text.startsWith(partial)) {
          yield partial;
          await embedGate.promise;
          yield text.slice(partial.length);
        } else yield text;
        if (text === reply) await releaseReply.promise;
        if (text === reaskReply) await reaskGate.promise;
      },
      scenario(text, round, { systemText }) {
        if (systemText.startsWith("Summarize the supplied conversation prefix") || systemText.startsWith("You write OptChat's memory")) return fauxAssistantMessage("Reviewed launch and rollback checks.");
        if (text.startsWith("Fleet inbox") && text.includes(delivered)) inst.cards.addEntry(cardId, { by: "firstmate", kind: "status", text: "Reviewed release checks." });
        if (text.includes("Routine housekeeping") && !round) return fauxAssistantMessage([fauxThinking(quietThinking), fauxToolCall("bash", { command: quietCommand })], { stopReason: "toolUse" });
        if (text === showLaunch) return fauxAssistantMessage(`${partial}14")])`);
        if (text.includes(reask)) {
          if (!round) return fauxAssistantMessage([fauxText(intro), fauxToolCall("bash", { command: `fleet card ask ${cardId} --summary "Launch checks complete"` })], { stopReason: "toolUse" });
          return fauxAssistantMessage(reaskReply);
        }
        if (text.includes(askQuietly) || text.includes(askWithReply)) {
          const silent = text.includes(askQuietly);
          if (!round) return fauxAssistantMessage([fauxToolCall("bash", { command: silent ? `fleet card ask ${cardId} && fleet card update ${cardId} --summary "Ready for launch"` : 'fleet card create --ask --title "Rollback signoff" --body "Review the rollback."' })], { stopReason: "toolUse" });
          if (silent) return fauxAssistantMessage([fauxToolCall("yield", {})], { stopReason: "toolUse" });
          const rollback = inst.cards.listInbox("active").find(c => c.title === "Rollback signoff")!;
          return fauxAssistantMessage(`root = Col([Markdown("Please check the rollback."), CardEmbed("#${rollback.id.slice(2)}")])`);
        }
        if (text.includes(published)) {
          if (!round) return fauxAssistantMessage([fauxThinking("Verifying the build."), fauxText(draft), fauxToolCall("bash", { command: "printf 'Build verified'" })], { stopReason: "toolUse" });
          return fauxAssistantMessage([fauxThinking("All checks passed."), fauxText(reply)]);
        }
        if (text.includes(followup)) return fauxAssistantMessage([fauxThinking("Confirming the follow-up."), fauxText(followupReply)]);
        if (text.includes(review) || text.includes(models) || text.includes(late)) {
          if (round) return fauxAssistantMessage([fauxToolCall("yield", {})], { stopReason: "toolUse" });
          return text.includes(review)
            ? fauxAssistantMessage([fauxThinking("Reviewing the release card."), fauxToolCall("bash", { command: `fleet card ${cardId}` })], { stopReason: "toolUse" })
            : fauxAssistantMessage([fauxToolCall("bash", { command: text.includes(late) ? lateCommand : "fleet models" })], { stopReason: "toolUse" });
        }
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
  const { cards } = fixture.runtime;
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
  cards.create({ id: "c-4", mate: "firstmate", title: "Unrelated archived card", body: "Archive receipts", state: "done" });
  const card = cards.create({ id: "c-414", mate: "firstmate", title: delivered, body: "Verify the release checks", state: "running", holder: "worker" });
  cardId = card.id;
  cards.hold(card.id, "firstmate", { by: "worker:release", reason: "All checks passed. Ready for First Mate review." });
  await page.waitForText(firstReply);
  const wake = async (note: string, status: "quiet" | "skipped" | "delivered") => {
    const { cards, bus } = fixture!.runtime;
    const settled = Promise.withResolvers<void>();
    const unsubscribe = bus.subscribe(({ type, data }) => {
      const row = data.message as ChatMessage | undefined;
      if (type === "chat.message" && row?.fleetWake?.status === status && row.text.includes(note)) settled.resolve();
    });
    const timeout = setTimeout(() => settled.reject(new Error(`Wake did not settle: ${note}`)), 15_000);
    try {
      const enqueue = () => cards.enqueueSystemWake("firstmate", note === published ? "browser.done" : "release.check", note, {}, { terminal: status !== "skipped" });
      if (note === published) {
        try {
          await page!.waitFor(`fetch('/api/chats/firstmate').then(r => r.json()).then(({ stream }) => !stream.busy)`, "previous wake stream idle");
          const liveButton = 'main [data-activity-drawer="live"] > button';
          const frame = (wakeId: string, updates: Partial<LiveStreamState> = {}) => bus.publish("chat.stream", { stream: { mateId: "firstmate", busy: true, wakeId, partialText: "", activeTools: [], ...updates } });
          const startedAt = Date.now();
          frame("before-gap", { startedAt, activeTools: [{ id: "quiet-yield", name: "yield", summary: "yield", input: "", output: "", status: "running", startedAt }] });
          await page!.clickText(liveButton, "yield");
          await page!.waitForSelector(`${liveButton}[aria-expanded="true"]`);
          frame("after-gap");
          await page!.clickText(`${liveButton}[aria-expanded="false"]`, "Working");
          await page!.waitForSelector(`${liveButton}[aria-expanded="true"]`);
          const thought = "Checking a new wake after reconnect.";
          frame("after-gap", { startedAt, activity: [{ type: "thinking", text: thought }] });
          await page!.waitForText(thought);
          enqueue();
          await page!.clickText(`${liveButton}[aria-expanded="false"]`, "Thinking");
          await page!.waitForText("Verifying the build.");
          await page!.clickText(`${expanded} button`, "$ printf 'Build verified'");
          await page!.waitFor(`Array.from(document.querySelectorAll('main pre')).some(el => !el.closest('[inert]') && el.innerText.trim() === 'Build verified')`, "live wake command output");
          await page!.waitForText("All checks passed.");
          const { stream } = await (await fetch(`${fixture!.url}/api/chats/firstmate`)).json() as { stream: LiveStreamState };
          assert(stream.wakeId && stream.busy, "The browser handback is still active");
          assert.equal(stream.partialText, "", "The live wake snapshot omits provisional reply text");
          assert.equal(stream.turnContent, undefined, "The live wake snapshot omits retained reply blocks");
          const visible = await page!.eval<string>("document.querySelector('main').innerText");
          assert(!visible.includes(draft) && !visible.includes(reply), "The live drawer shows activity without reply prose");
        } finally { releaseReply.resolve(); }
      } else enqueue();
      await settled.promise;
    } finally { clearTimeout(timeout); unsubscribe(); }
  };
  await wake(published, "delivered");
  await page.waitForText(reply);
  const replyToggle = 'main [data-transcript-row]:has([aria-label="Copy response"]) [data-activity-drawer="history"] > button';
  await page.waitFor(`document.querySelectorAll('${replyToggle}').length === 2`, "legacy and new replies show Thinking");
  assert.equal(await page.eval(`Array.from(document.querySelectorAll('${replyToggle}')).at(-1).getAttribute('aria-expanded')`), "false", "An expanded live wake collapses on reply");
  await page.eval(`Array.from(document.querySelectorAll('${replyToggle}')).at(-1).click()`);
  await page.waitForText("All checks passed.");
  assert.match(await page.eval<string>(`document.querySelector('${expanded}').innerText`), /Verifying the build\.[\s\S]+\$ printf 'Build verified'[\s\S]+All checks passed\./u);
  await page.clickSelector(`${expanded} > button`);
  await wake(skipped, "skipped");
  await wake(quiet, "quiet");
  await wake(review, "quiet");
  const inspection = fixture.runtime.getChatHistory("firstmate").flatMap((m) => m.tools ?? []).find((t) => t.input === `fleet card ${cardId}`);
  assert(inspection && !("actions" in inspection));
  Object.assign(inspection, { actions: [{ kind: "card", text: `Inspected ${cardId}`, cardId }] });
  await wake(models, "quiet");
  await wake(followup, "delivered");
  await wake(late, "quiet");

  const verifyCollapsed = async () => {
    await page!.waitForText(reply);
    await page!.waitForText(followupReply);
    await page!.waitFor(`Array.from(document.querySelectorAll('${labels}')).at(-1)?.innerText.match(/^Thinking · 1 step\\s*\\d/u)`, "late wake folded into history");
    const drawers = await page!.eval<string[]>(`Array.from(document.querySelectorAll('${labels}'), el => el.innerText)`);
    assert.equal(drawers.length, 5, "Three replies with activity and two standalone groups, without empty replies");
    assert.deepEqual(drawers.slice(0, 2), ["Thinking · 1 step", "Thinking · 1 step"]);
    assert.match(drawers[2]!, /^Thinking · 3 steps\s*\d{1,2}:\d{2}/u);
    assert.equal(drawers[3], "Thinking");
    assert.match(drawers[4]!, /^Thinking · 1 step\s*\d{1,2}:\d{2}/u);
    const lines = await page!.eval<string>("document.querySelector('main').innerText");
    inOrder(lines, ["The release is queued.", captain, firstReply, reply, "Thinking · 3 steps", followupReply, "Thinking · 1 step"]);
    for (const hidden of ["Fleet wake", delivered, skipped, quiet, published, followup, late, "Confirming the follow-up.", "$ fleet card", "$ fleet models", "$ printf", skipReason]) assert(!lines.includes(hidden), hidden);
    assert.equal(await page!.eval(`document.querySelectorAll('${expanded}, main [aria-label="Fleet command details"]').length`), 0);
  };
  const expandWakes = async () => {
    await page!.clickText(labels, "Thinking · 3 steps");
    const notes = await page!.eval<string[][]>(`Array.from(document.querySelectorAll('${expanded} [data-fleet-wake] summary'), el => [el.querySelector('span:nth-of-type(2)').innerText, el.querySelector('span:last-child').innerText])`);
    assert.deepEqual(notes, [["Skipped", skipped], ["Delivered to First Mate", quiet], ["Delivered to First Mate", review], ["Delivered to First Mate", models]]);
    const lines = await page!.eval<string>(`document.querySelector('${expanded}').innerText`);
    inOrder(lines, [skipped, quiet, quietThinking, `$ ${quietCommand}`, review, "Reviewing the release card.", `$ fleet card ${cardId}`, models, "$ fleet models"]);
    assert.doesNotMatch(lines, /Inspected|Checked models/u);
    assert.equal(await page!.eval(`document.querySelectorAll('${expanded} [data-activity-drawer]').length`), 0);
  };
  await verifyCollapsed();
  await page.clickText(labels, /^Thinking · 1 step\d/u);
  const lateLines = await page.eval<string>(`document.querySelector('${expanded}').innerText`);
  assert(lateLines.includes(late) && lateLines.includes(`$ ${lateCommand}`), `Expected the late wake details: ${lateLines}`);
  await page.clickSelector(`${expanded} > button`);
  await page.waitFor(`!document.querySelector('main').innerText.includes(${JSON.stringify(late)})`, "late wake details hidden after collapse");
  await verifyCollapsed();
  await expandWakes();
  await page.clickText(`${expanded} summary`, "Skipped");
  await page.waitForText(skipReason);
  await page.clickText(`${expanded} button`, `$ ${quietCommand}`);
  await page.waitFor(`Array.from(document.querySelectorAll('main pre')).some(el => !el.closest('[inert]') && el.innerText.trim() === 'Project index is current')`, "quiet command output");
  await page.clickText(labels, "Thinking · 3 steps");
  await page.clickText(labels, "Thinking · 3 steps");
  await page.waitForText(skipReason);
  await page.clickText(`${expanded} button`, `$ fleet card ${cardId}`);
  await page.waitFor(`Array.from(document.querySelectorAll('main pre')).some(el => !el.closest('[inert]') && el.innerText === 'fleet card ${cardId}')`, "raw Fleet command");
  await page.waitForText("Verify the release checks");
  await page.waitForText(`id: "#${cardId.slice(2)}"`);
  await page.clickText(`${expanded} button`, "$ fleet models");
  await page.waitForText("claude/claude-opus-5-6:low");
  await page.clickText(`${expanded} button`, "Show full output");
  await page.waitForText("classifier:");
  await fixture.close();
  fixture = undefined;
  fixture = await start();
  await page.goto(fixture.url);
  await verifyCollapsed();
  if (shots) await screenshot(fixture.url, join(shots, "after-desktop-collapsed.png"), drawer);
  await expandWakes();
  if (shots) await page.screenshot(join(shots, "after-desktop-expanded.png"));
  await page.setViewport(390, 844, shots ? 2 : 1);
  await page.reload();
  await verifyCollapsed();
  if (shots) await page.screenshot(join(shots, "after-phone-collapsed.png"));
  await expandWakes();
  assert.equal(await page.eval("innerWidth === 390 && document.documentElement.scrollWidth === innerWidth"), true, "Phone chat fits viewport");
  if (shots) await page.screenshot(join(shots, "after-phone-expanded.png"));
  await wake(askQuietly, "quiet");
  const previews = `Array.from(document.querySelectorAll('main article:has(button[aria-haspopup=dialog])')).map(el => el.innerText)`;
  await page.waitFor(`${previews}.some(text => text.includes('Ready for launch'))`, "Quiet ask posts an inline card that updates in place");
  if (shots) await screenshot(fixture.url, join(shots, "inbox.png"), 'main article button[aria-haspopup=dialog]');
  await wake(askWithReply, "delivered");
  await page.waitForText("Please check the rollback.");
  const checkPreviews = async () => {
    await page!.waitFor(`${previews}.some(text => text.includes('Rollback signoff'))`, "Create --ask posts an inline card");
    const rows = await page!.eval<string[]>(previews);
    for (const title of [delivered, "Rollback signoff"]) assert.equal(rows.filter(text => text.includes(title)).length, 1, title);
  };
  await checkPreviews();
  await page.reload();
  await page.waitForText("Please check the rollback.");
  await checkPreviews();
  await page.fill('textarea[placeholder*="Message First Mate"]', reask);
  await page.clickSelector('button[aria-label="Send message"]:not(:disabled)');
  const order = ["Ready for launch", "Rollback signoff", reask, intro, "Launch checks complete", reaskReply];
  const checkReask = async () => {
    await page!.waitForText(reaskReply);
    inOrder(await page!.eval<string>("document.querySelector('main').innerText"), order);
    assert.equal((await page!.eval<string[]>(previews)).filter(text => text.includes(delivered)).length, 2);
    assert.equal(fixture!.runtime.cards.listInbox("active").filter(card => card.id === cardId).length, 1);
  };
  await page.waitForText(reaskReply);
  await page.waitForSelector('[data-activity-drawer="live"]');
  if (shots) await page.screenshot(join(shots, "reask.png"));
  await checkReask();
  await page.eval('document.body.dataset.beforeReload = "true"');
  await page.reload();
  await page.waitFor('document.body && !document.body.dataset.beforeReload && document.querySelector(\'[data-activity-drawer="live"]\') !== null', "live re-ask restored");
  await checkReask();
  reaskGate.resolve();
  await page.waitFor(`!document.querySelector('[data-activity-drawer="live"]')`, "re-ask settled");
  await checkReask();
  const compacted = await fixture.runtime.sendChatMessage("firstmate", "/compact");
  await page.reload();
  await page.waitForText(compacted.text);
  await checkReask();
  const handoff = "Please sign in for launch.";
  const request = () => fetch(`${fixture!.url}/api/browser/handoff`, {
    method: "POST", headers: { Authorization: `Bearer ${fixture!.runtime.getOperatorToken()}`, "Content-Type": "application/json" }, body: JSON.stringify({ note: handoff }),
  });
  assert.equal((await request()).status, 201);
  await page.waitForText(handoff);
  await page.fill('textarea[placeholder*="Message First Mate"]', showLaunch);
  await page.clickSelector('button[aria-label="Send message"]:not(:disabled)');
  await page.waitForText("Launch details:");
  assert.equal((await page.eval<string[]>(previews)).some(text => text.includes("Unrelated archived card")), false, "Partial card ID must not resolve to another card");
  assert.equal((await request()).status, 200);
  embedGate.resolve();
  const checkEmbed = async () => {
    await page!.waitFor(`${previews}.filter(text => text.includes('Launch checks complete')).length === 2`, "Complete ID embeds the launch card in a later turn");
    inOrder(await page!.eval<string>("document.querySelector('main').innerText"), [...order, handoff, showLaunch, "Launch details:", "Launch checks complete"]);
    assert.equal(await page!.eval(`document.querySelectorAll('main article[aria-label="Browser"]').length`), 1);
  };
  await checkEmbed();
  await page.waitFor(`!document.querySelector('button[aria-label="Stop"]')`, "complete ID settled");
  await fixture.close();
  fixture = await start();
  await page.goto(fixture.url);
  await page.waitFor(`location.origin === ${JSON.stringify(fixture.url)}`, "restarted chat");
  await checkEmbed();
  assert.deepEqual(page.errors, []);
  console.log("PASS: Ask, re-ask, browser handoff and streamed CardEmbed stay in order across live reload, compaction and restart.");
  console.log("PASS: Live wake Thinking and tool output collapse on reply. Replies and quiet groups remain inspectable after restart and on phones.");
} finally {
  reaskGate.resolve();
  embedGate.resolve();
  await page?.close();
  await fixture?.close();
  rmSync(home, { recursive: true, force: true });
}
