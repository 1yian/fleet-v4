import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall, getSystemMessageText } from "@earendil-works/pi-ai";
import { createFleetInstance } from "../src/cli.ts";
import { ConfigStore } from "../src/config/store.ts";
import type { ChatMessage } from "../src/harness/runtime.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

const home = mkdtempSync(join(tmpdir(), "fleet-mate-turns-"));
new ConfigStore(home).update({ piAuthPath: join(home, "no-auth"), piTiersPath: join(home, "no-tiers") });
const folding = Promise.withResolvers<void>(), finishFold = Promise.withResolvers<void>();
const waking = Promise.withResolvers<void>(), finishWake = Promise.withResolvers<void>();
const pendingMemory = Promise.withResolvers<void>();
const compacting = Promise.withResolvers<void>(), canceled = Promise.withResolvers<void>(), finishSummary = Promise.withResolvers<void>();
let holdSummary = false;
const turns: { text: string; effort?: string; snapshot: string; userSnapshots: string[]; system: string; patches: string[] }[] = [];
const memoryEfforts = new Set<string>();
const summaries: { provider: string; effort?: string }[] = [];
const next = async <T>(promise: Promise<T>, label: string) => {
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => deadline.reject(Error(`Timed out waiting for ${label}`)), 5_000);
  try { return await Promise.race([promise, deadline.promise]); } finally { clearTimeout(timer); }
};
const runtime = await createFleetInstance({
  fleetHome: home, peerDiscovery: () => [], pollIntervalMs: 20, minWakeGapMs: 60_000, wakeCoalesceMs: 0,
  dreamEveryNTurns: 0, dreamEveryNCards: 0, cacheColdMs: 40,
  beforeStart(inst) {
    inst.router.applyTiers({ orchestrator: { chain: ["google-vertex/gemini-4-neon:medium"] }, background: { chain: ["anthropic/claude-haiku-4-5:high"] } });
    installFauxE2eProviders(inst.router.models, {
      async *textChunks(text) {
        if (text === "Fold ready") { folding.resolve(); await finishFold.promise; }
        if (text === "Reviewing release") { waking.resolve(); await finishWake.promise; }
        if (text === "Idle summary") { compacting.resolve(); await finishSummary.promise; }
        if (text === "Memory still pending") { pendingMemory.resolve(); await finishSummary.promise; }
        yield text;
      },
      scenario(text, round, { systemText, provider, reasoning, messages, signal }) {
        if (systemText.startsWith("Summarize the supplied conversation prefix")) {
          if (!holdSummary) return fauxAssistantMessage("Manual summary");
          summaries.push({ provider, effort: reasoning });
          signal?.addEventListener("abort", () => canceled.resolve(), { once: true });
          return fauxAssistantMessage("Idle summary");
        }
        if (systemText.startsWith("You write OptChat's memory")) {
          memoryEfforts.add(reasoning ?? "off");
          if (text.includes("Late memory")) return fauxAssistantMessage("Memory still pending");
          return fauxAssistantMessage(text.includes("Hold this fold") ? "Fold ready" : "Saved context");
        }
        if (provider !== "google-vertex") return;
        const userSnapshots = messages.filter((m) => m.role === "user").map((m) => (Array.isArray(m.content) && m.content[0]?.type === "text" ? m.content[0].text : ""));
        const snapshot = userSnapshots.at(-1) ?? "";
        const [base, ...updates] = messages.filter((m) => m.role === "system");
        turns.push({ text, effort: reasoning, snapshot, userSnapshots, system: base ? getSystemMessageText(base) : "", patches: updates.flatMap((m) => Object.keys(m.sections ?? {})) });
        if (text.startsWith("Fleet inbox")) return round === 0
          ? fauxAssistantMessage([fauxText("Reviewing release"), fauxToolCall("bash", { command: "printf ready" })], { stopReason: "toolUse" })
          : fauxAssistantMessage("Release reviewed");
        if (text.startsWith("Idle after this")) {
          const reply = fauxAssistantMessage("Ready to idle");
          return { ...reply, usage: { ...reply.usage, input: 30_000, cacheRead: 1, totalTokens: 30_001 } };
        }
        return fauxAssistantMessage(`Handled: ${text.slice(-40)}`);
      },
    });
  },
});
const send = (text: string) => runtime.sendChatMessage("firstmate", text);
try {
  const { cards } = runtime;
  const release = cards.create({ mate: "firstmate", state: "held", holder: "firstmate", title: "Check release", body: "Internal description" });
  const decision = cards.create({ mate: "firstmate", state: "held", holder: "captain", title: "Pick region", body: "Where to launch?" });
  cards.create({ mate: "firstmate", state: "done", title: "Closed release", body: "Finished" });
  await runtime.runDiagnostics();
  const start = Date.now();
  await send("Check status");
  runtime.secretStore.set("global", "FROZEN_EPOCH_TEST_SECRET", "hidden-value");
  await runtime.runDiagnostics();
  cards.updateCard(release.id, { title: "Updated release" });
  await send("Check again");
  const [first, second] = turns;
  assert(first && second && first.system.length && first.system === second.system, "Board, OptChat, and ecosystem updates preserve the frozen system prompt");
  assert.deepEqual(second.patches, [], "Neither <history> nor <ecosystem> mutates mid-epoch");
  assert.doesNotMatch(second.system, /FROZEN_EPOCH_TEST_SECRET/u, "Mid-epoch ecosystem updates stay frozen until compaction");
  assert.equal(second.userSnapshots[0], first.snapshot, "Prior user messages keep their Fleet snapshot intact across turns");
  assert.doesNotMatch(first.system, /Fleet snapshot UTC|Check release|Updated release/u);
  assert.match(first.snapshot, /Captain: active/u);
  assert.match(first.snapshot, /#1 held firstmate "Check release"/u);
  assert.match(second.snapshot, /#1 held firstmate "Updated release"/u);
  assert.match(second.snapshot, /#2 held captain "Pick region"/u);
  assert.doesNotMatch(second.snapshot, /Closed release|Internal description/u);
  assert.deepEqual(runtime.getChatHistory("firstmate").filter((m) => m.role === "user").map((m) => m.text), ["Check status", "Check again"]);
  assert.equal(runtime.optchat.zoom("firstmate", 0), "0+1|user: Check status");
  console.log("PASS: Updated open cards in user input, unchanged system prompt, verbatim chat and OptChat.");

  runtime.optchat.append("firstmate", "talk", "Hold this fold ".repeat(50));
  const manual = send("/compact");
  await next(folding.promise, "manual fold");
  const expired = Promise.withResolvers<void>(), followed = Promise.withResolvers<void>();
  runtime.bus.subscribe((e) => {
    if (e.type === "card.unsnoozed") expired.resolve();
    const msg = e.data.message as ChatMessage | undefined;
    if (e.type === "chat.message" && msg?.role === "assistant" && msg.text.includes("Handled: During wake")) followed.resolve();
  });
  cards.snooze(release.id, Date.now() - 1);
  await next(expired.promise, "scheduled release wake");
  const captain = send("Captain goes first");
  await runtime.resolveCaptainCard(decision.id, { promptId: decision.cardUi?.promptId, reply: "Launch in Tokyo" });
  cards.presence.update({ action: "afk" });
  finishFold.resolve();
  await next(waking.promise, "wake after captain queue");
  assert.match(turns.at(-1)!.snapshot, /Captain: AFK/u);
  const queued = await send("During wake");
  assert.equal(queued.delivery, "followUp");
  cards.updateCard(decision.id, { title: "Pick region later" });
  const changedAt = Date.now();
  finishWake.resolve();
  await next(Promise.all([manual, captain, followed.promise]), "captain reply after live wake");
  assert.deepEqual(turns.slice(2).map(({ text, effort }) => [text.split("\n")[0]?.split(" (")[0], effort]), [
    ["Captain goes first", "medium"], ["Captain message from card #2", "medium"],
    ["Fleet inbox for firstmate:", "low"], ["Fleet inbox for firstmate:", "low"], ["During wake", "medium"],
  ]);
  for (const { snapshot } of turns) {
    const stamp = Date.parse(/^Fleet snapshot UTC (\S+Z) /u.exec(snapshot)?.[1] ?? "");
    assert(stamp >= start && stamp <= Date.now(), "Every user and wake input starts with current UTC");
  }
  assert.match(turns[4]!.snapshot, /#2 held firstmate "Pick region"/u);
  const dispatched = turns.at(-1)!.snapshot;
  assert.match(dispatched, /Captain: active/u);
  assert.match(dispatched, /#2 held \w+ "Pick region later"/u);
  assert(Date.parse(/^Fleet snapshot UTC (\S+Z) /u.exec(dispatched)?.[1] ?? "") >= changedAt, "A queued follow-up is stamped at dispatch, not submission");
  console.log("PASS: Captain and card reply beat a queued wake; both wake steps used low, follow-up restored medium.");

  holdSummary = true;
  await send(`Idle after this ${"context ".repeat(12_000)}`);
  await next(compacting.promise, "cold-cache idle summary");
  assert.deepEqual(summaries, [{ provider: "anthropic", effort: "low" }]);
  runtime.optchat.append("firstmate", "talk", "Late memory ".repeat(50));
  await next(pendingMemory.promise, "pending OptChat memory");
  const answer = await next(send("Back from idle"), "captain answer with both summaries still held");
  assert.match(answer.text, /Handled: Back from idle/u);
  await next(canceled.promise, "idle compaction canceled at the provider");
  assert.deepEqual([...memoryEfforts], ["low"]);
  assert.equal((await runtime.router.resolve("background"))?.thinkingLevel, "high");
  assert.equal(turns.at(-1)?.effort, "medium");
  console.log("PASS: Captain answered without releasing idle compaction, canceled at provider; summary low, background tier high.");

  finishSummary.resolve();
  const compacted = Promise.withResolvers<void>();
  const unsubCompact = runtime.bus.subscribe((e) => { if (e.type === "mate.compacted") compacted.resolve(); });
  try {
    await send(`Idle after this again ${"context ".repeat(12_000)}`);
    await next(compacted.promise, "post-cancel idle compaction");
  } finally { unsubCompact(); }
  await send("After compaction");
  const postCompact = turns.at(-1)!;
  assert.match(postCompact.system, /FROZEN_EPOCH_TEST_SECRET/u, "Compaction boundary refreshes frozen <ecosystem>");
  assert.match(postCompact.system, /OptChat conversation history/u, "Compaction boundary refreshes frozen <history>");
  runtime.secretStore.set("global", "MANUAL_COMPACT_TEST_SECRET", "hidden-value-2");
  await runtime.runDiagnostics();
  await send(`Manual compact context ${"detail ".repeat(12_000)}`);
  await send("/compact");
  await send("After manual compaction");
  const postManual = turns.at(-1)!;
  assert.match(postManual.system, /MANUAL_COMPACT_TEST_SECRET/u, "Manual /compact boundary refreshes frozen <ecosystem>");
  console.log("PASS: Compaction boundary refreshed <ecosystem> and <history> for the new epoch.");
} finally {
  finishWake.resolve(); finishFold.resolve(); finishSummary.resolve();
  await runtime.stopAtQuietPoint();
  runtime.cards.close();
  rmSync(home, { recursive: true, force: true });
}
