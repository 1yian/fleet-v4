import { expectedCardLabel } from "./expectedCardLabel.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { createFleetInstance } from "../src/cli.ts";
import { ConfigStore } from "../src/config/store.ts";
import type { ChatMessage } from "../src/harness/runtime.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { CdpPage } from "./cdp.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

const shots = process.argv.slice(2).find((arg) => !arg.startsWith("--"));
const home = mkdtempSync(join(tmpdir(), "fleet-chat-queue-"));
type GateSignal = ReturnType<typeof Promise.withResolvers<void>>;
const gates = new Map<string, { entered: GateSignal; release: GateSignal }>();
const gateServer = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 45, async fetch(req) {
  const name = new URL(req.url).pathname.slice(1), gate = gates.get(name);
  if (!gate) return new Response(null, { status: 404 });
  gate.entered.resolve();
  await gate.release.promise;
  return new Response(`Released ${name}`);
} });
const pause = (gate: string) => fauxAssistantMessage([fauxToolCall("bash", { command: `curl -fsS ${gateServer.url.href}${gate}` })], { stopReason: "toolUse" });
const composer = 'main textarea[placeholder*="Message First Mate"]';
const queuedNotes = ["Include the API status", "Include the iOS status", "Include the Android status"];
const priorReply = "Initial status check complete.";
const question = "How is the rollout going?", correction = "Focus on iOS", answer = "The iOS rollout is complete.";
const progress = "Checking the rollout now.";
let releaseCard: string;
let failBatch = false;
const waitForGate = (gate: string) => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  gates.set(gate, { entered, release });
  const wait = async () => {
    const timeout = setTimeout(() => entered.reject(new Error(`Timed out waiting for ${gate}`)), 15_000);
    try { await entered.promise; } finally { clearTimeout(timeout); }
  };
  return { wait, release: release.resolve };
};

try {
  new ConfigStore(home).update({ piAuthPath: join(home, "no-auth"), piTiersPath: join(home, "no-tiers") });
  const runtime = await createFleetInstance({ fleetHome: home, peerDiscovery: () => [], dreamEveryNTurns: 0, pollIntervalMs: 25, wakeCoalesceMs: 10, minWakeGapMs: 250,
    beforeStart: (inst) => installFauxE2eProviders(inst.router.models, {
      scenario(text, round, { messages }) {
        if (text.startsWith("Fleet inbox") && text.includes("Review delayed handoffs") && !round) return pause("handoffs");
        if (text.startsWith("Fleet inbox") && text.includes("Review release checks")) {
          if (!round) return pause("wake");
          if (round === 1) return fauxAssistantMessage([fauxToolCall("bash", { command: `fleet card close ${releaseCard} --result 'Release verified'` })], { stopReason: "toolUse" });
          return fauxAssistantMessage([fauxToolCall("yield", {})], { stopReason: "toolUse" });
        }
        if (text === question && !round) return fauxAssistantMessage([fauxText(progress), fauxToolCall("bash", { command: `curl -fsS ${gateServer.url.href}visible` })], { stopReason: "toolUse" });
        if (text === correction) return fauxAssistantMessage(answer);
        if (text.startsWith("Check initial status for ")) {
          return round === 0 ? pause(text.slice("Check initial status for ".length)) : fauxAssistantMessage(priorReply);
        }
        if (!queuedNotes.includes(text)) return;
        const lastUser = messages.findLastIndex((message) => message.role === "user");
        const boundary = messages.slice(0, lastUser).findLastIndex((message) => message.role === "assistant");
        const received = messages.slice(boundary + 1).flatMap((message) => message.role !== "user" ? [] : typeof message.content === "string" ? [message.content] : message.content.flatMap((block) => block.type === "text" ? [block.text] : []));
        if (round === 0 && received.includes(queuedNotes[0]!)) return pause("batch");
        if (failBatch) return fauxAssistantMessage("", { stopReason: "error", errorMessage: "Invalid model request" });
        return fauxAssistantMessage(`Status checked: ${received.map((note) => note.replace(/^Include the (.+) status$/u, "$1")).join(", ")}.`);
      },
    }),
  });
  const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
  const url = `http://127.0.0.1:${server.port}`;
  const chatUrl = `${url}/api/chats/firstmate`;
  const postMessage = (text: string, whenBusy: "steer" | "followUp") => fetch(`${chatUrl}/messages`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text, whenBusy }) });
  let page: CdpPage | undefined;
  try {
    page = await CdpPage.launch({ userDataDir: join(home, "chrome"), captureShots: Boolean(shots) });
    const send = async (text: string) => {
      await page!.fill(composer, text);
      await page!.clickSelector('button[aria-label="Send message"]:not(:disabled)');
    };
    await page.goto(url);
    const wake = waitForGate("wake"), visible = waitForGate("visible");
    releaseCard = runtime.cards.create({ mate: "firstmate", createdBy: "worker:release", title: "Review release checks", body: "Close after verification." }).id;
    await wake.wait();
    const wakeCommand = `$ curl -fsS ${gateServer.url.href}wake`;
    await page.clickText('main [data-activity-drawer="live"] > button', wakeCommand);
    await page.waitForText("Review release checks");
    await page.waitFor(`document.querySelector('[data-activity-drawer="live"] button:not([aria-expanded])')?.innerText.includes(${JSON.stringify(wakeCommand)})`, "running command in the expanded wake");
    await send(question);
    await page.waitForSelector("main small button");
    const history = () => runtime.getChatHistory("firstmate");
    assert.equal(history().find((m) => m.text === question)?.delivery, "followUp");
    await page.waitForText("Queued · after this turn");
    if (shots) await page.screenshot(join(shots, "background-queued.png"));
    wake.release();
    await visible.wait();
    await page.waitForText(progress);
    assert.equal(runtime.cards.get(releaseCard)?.result, "Release verified");
    const quiet = history().find((m) => m.fleetWake?.status === "quiet");
    assert.deepEqual(quiet?.tools?.map((tool) => tool.name), ["bash", "bash", "yield"]);
    await page.waitForSelector('main [data-activity-drawer="history"] > button[aria-expanded=false]');
    assert.equal(await page.eval(`document.querySelector('main').innerText.includes(${JSON.stringify(wakeCommand)})`), false, "The wake folds away before the queued turn");
    assert.equal(history().filter((m) => m.role === "assistant").length, 0, "A quiet wake creates no empty reply");
    assert.equal(history().at(-1)?.delivery, undefined);
    assert.equal(history().at(-1)?.text, question);
    assert.deepEqual(runtime.getLiveStream("firstmate").activeTools.map((t) => t.name), ["bash"]);
    await send(correction);
    await page.waitForText("Steering · delivered at next step");
    if (shots) await page.screenshot(join(shots, "visible-steer.png"));
    visible.release();
    await page.waitForText(answer);
    await page.reload();
    await page.waitForText(answer);
    const timeline = await page.eval<string>("document.querySelector('main').innerText");
    assert(timeline.includes(question) && timeline.indexOf(question) < timeline.indexOf(progress) && timeline.indexOf(progress) < timeline.indexOf(correction) && timeline.indexOf(correction) < timeline.indexOf(answer), timeline);
    assert.doesNotMatch(JSON.stringify(history().slice(history().indexOf(quiet!) + 1)), /Release verified|\/wake\b|"yield"/u);
    if (shots) await page.screenshot(join(shots, "visible-reply.png"));
    console.log("PASS: Normal chat waits for a live card wake to fold away, streams separately and accepts visible steers.");

    const { cards } = runtime, handoffs = waitForGate("handoffs");
    const hold = (title: string) => cards.create({ mate: "firstmate", createdBy: "worker:release", initiativeSource: "manual", title, body: "Review the release." }).id;
    const untouched = hold("Pending rollout"), touched = hold("Reviewed rollout"), moved = hold("Needs approval"), snoozed = hold("Deferred rollout"), later = hold("Vendor check");
    cards.enqueueSystemWake("firstmate", "release.review", "Review delayed handoffs", { cardId: untouched }, { terminal: true });
    await handoffs.wait();
    cards.addEntry(touched, { by: "firstmate", kind: "status", text: "Waiting on the vendor." });
    cards.hold(moved, "captain", { by: "firstmate" });
    cards.snooze(snoozed, Date.now() + 60_000);
    handoffs.release();
    const waitForRollouts = (count: number) => page!.waitFor(`(async () => (await (await fetch('/api/wakes')).json()).wakes.filter(w => w.notes.some(n => n.includes('Pending rollout'))).length >= ${count})()`, `rollout wake ${count}`, 5_000);
    await waitForRollouts(2);
    cards.addEntry(later, { by: "firstmate", kind: "status", text: "Vendor confirmed during backoff." });
    await waitForRollouts(3);
    const rolloutWakes = () => cards.listRecentWakes().reverse().filter((w) => w.notes.some((n) => n.includes("Pending rollout")));
    const [initial, retry, last] = rolloutWakes();
    const ids = (notes: readonly string[]) => notes.flatMap((n) => n.match(/#\d+/gu) ?? []);
    assert.deepEqual(ids(initial!.notes), [untouched, touched, moved, snoozed, later].map(expectedCardLabel));
    assert.deepEqual(ids(retry!.notes), [untouched, later].map(expectedCardLabel));
    assert.deepEqual(ids(last!.notes), [untouched].map(expectedCardLabel));
    assert(retry!.deliveredAt - initial!.deliveredAt >= 250 && last!.deliveredAt - retry!.deliveredAt >= 1000, "Second retry backs off beyond the usual 250ms wake gap");

    for (const [viewport, width, height] of [["desktop", 1440, 900], ["phone", 390, 844]] as const) {
      for (const mode of ["steer", "followUp"] as const) {
        const key = `${viewport}-${mode}`, busyName = `busy-${key}`;
        const first = `Check initial status for ${busyName}`;
        const busy = waitForGate(busyName), batch = waitForGate("batch");
        const pendingLabel = mode === "steer" ? "Steering · delivered at next step" : "Queued · after this turn";
        const pendingCount = `([...document.querySelectorAll('main small')].filter(el => el.textContent.includes(${JSON.stringify(pendingLabel)})).length)`;
        const reply = "Status checked: API, iOS, Android.";
        const timeline = `(() => {
          const rows = Array.from(document.querySelectorAll('main .fleet-user-message, main [data-fleet-openui]'), el => el.textContent.trim());
          const start = rows.indexOf(${JSON.stringify(first)});
          return start < 0 ? [] : rows.slice(start);
        })()`;
        await page.setViewport(width, height, shots ? 2 : 1);
        await page.goto(url);
        await send(first);
        await busy.wait();
        for (const [i, note] of queuedNotes.entries()) {
          if (mode === "steer") await send(note);
          else assert.equal((await postMessage(note, mode)).status, 200);
          await page.waitFor(`${pendingCount} === ${i + 1}`, `${i + 1} messages visibly queued`);
        }
        if (shots) await page.screenshot(join(shots, `${key}-queued.png`));

        busy.release();
        await batch.wait();
        await page.waitFor(`${pendingCount} === 0`, `${key}: no messages pending after the first opening`);
        console.log(`${key}: all queued messages delivered at the first opening`);
        if (shots) await page.screenshot(join(shots, `${key}-first-opening.png`));
        batch.release();
        const settled = `!document.querySelector('button[aria-label="Stop"]') && (${pendingCount} === 0)`;
        await page.waitFor(`${timeline}.includes(${JSON.stringify(reply)})`, `${key}: reply ${reply}`);
        await page.waitFor(settled, `${key}: chat settled`);
        if (shots) await page.screenshot(join(shots, `${key}-reply.png`));
        const expectedOrder = [first, ...(mode === "followUp" ? [priorReply] : []), ...queuedNotes, reply];
        const order = `${timeline}.filter(text => text.startsWith('Status checked: ') || ${JSON.stringify([first, priorReply, ...queuedNotes])}.includes(text))`;
        for (const stage of ["delivered", "reloaded"]) {
          if (stage === "reloaded") { await page.reload(); await page.waitFor(`${timeline}.includes(${JSON.stringify(reply)})`, `${key}: reloaded reply`); }
          assert.deepEqual(await page.eval(order), expectedOrder, `${key}: separate captain messages and one ordered reply (${stage})`);
        }
      }
    }

    failBatch = true;
    const turns = () => runtime.dreaming.getScheduleState().turnsSinceDream["firstmate"] ?? 0;
    for (const [outcome, mode] of [["error", "steer"], ["error", "followUp"], ["stop", "steer"], ["stop", "followUp"]] as const) {
      const busyName = `${outcome}-${mode}`, first = `Check initial status for ${busyName}`;
      const busy = waitForGate(busyName), batch = waitForGate("batch"), before = turns();
      const opening = postMessage(first, mode);
      await busy.wait();
      for (const note of queuedNotes) assert.equal((await postMessage(note, mode)).status, 200);
      busy.release();
      await batch.wait();
      if (outcome === "stop") assert.equal((await fetch(`${chatUrl}/stop`, { method: "POST" })).status, 200);
      batch.release();
      assert.equal((await opening).status, 200);
      const messages: ChatMessage[] = await page.waitFor<ChatMessage[]>(`(async () => {
        const { messages, stream } = await (await fetch(${JSON.stringify(chatUrl)})).json();
        return stream.busy ? false : messages.slice(messages.findIndex(m => m.text === ${JSON.stringify(first)}));
      })()`, `${busyName}: chat settled`);
      const failures = messages.filter((m) => m.text.startsWith("Mate reply not delivered (")).map((m) => m.text);
      const inputs = messages.filter((m) => m.role === "user");
      assert.deepEqual(inputs.map((m) => m.text), [first, ...queuedNotes]);
      assert(inputs.every((m) => !m.delivery), `${busyName}: every input placed`);
      if (outcome === "stop") {
        assert(inputs.every((m) => !m.awaitingReply), `${busyName}: Stop settles every placed input's reply obligation`);
        assert.deepEqual(failures, mode === "steer" ? ["Mate reply not delivered (aborted)."] : [], `${busyName}: Stop adds no diagnostic for queued inputs`);
        assert.equal(turns() - before, 1, `${busyName}: only the initial turn is counted`);
      } else {
        assert.deepEqual(failures, ["Mate reply not delivered (model_error)."], `${busyName}: one diagnostic for the failed run`);
        assert(inputs.every((m) => !m.awaitingReply), `${busyName}: every input acknowledged`);
        assert.equal(turns() - before, mode === "steer" ? 1 : 2, `${busyName}: one turn counted per run`);
      }
    }
    assert.equal(rolloutWakes().length, 3, "An untouched card stops after two retries");
    console.log("PASS: Only the untouched held card wakes again, once per retry with bounded backoff.");
    assert.deepEqual(page.errors, []);
  } finally {
    for (const gate of gates.values()) gate.release.resolve();
    await page?.close();
    server.stop(true);
    await runtime.stop();
    runtime.cards.close();
  }
} finally {
  gateServer.stop(true);
  rmSync(home, { recursive: true, force: true });
}
