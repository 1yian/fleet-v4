import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { fauxAssistantMessage, fauxToolCall, getSystemMessageText } from "@earendil-works/pi-ai";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatCopyText } from "../src/harness/chatTranscript.ts";
import { markdownOpenUi } from "../src/ui/openIntelligentUi.tsx";
import { createFleetInstance } from "../src/cli.ts";
import { ConfigStore } from "../src/config/store.ts";
import type { ChatMessage } from "../src/harness/runtime.ts";
import type { Card } from "../src/board/types.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { CdpPage } from "./cdp.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";
import { screenshot } from "./screenshot.ts";

const choices = (labels: string[], program?: string) => {
  const buttons = labels.map((label) => `Button(${JSON.stringify(label)}, @ToAssistant(${JSON.stringify(label)}))`);
  return program ? `root = Col([body, ${buttons.join(", ")}])\n${program.replace(/^root\s*=/mu, "body =")}` : `root = Col([${buttons.join(", ")}])`;
};

const shots = process.argv[2], home = mkdtempSync(join(tmpdir(), "fleet-card-replies-"));
const config = new ConfigStore(home), firstMateCharter = "Coordinate the release export with the captain.";
config.update({ piAuthPath: join(home, "no-auth"), piTiersPath: join(home, "no-tiers") });
config.saveCharter("firstmate", firstMateCharter);
const exportTitle = "Choose a format for the release export", choice = "Continue";
const isExportDecisionPrompt = (text: string) => text.startsWith("Captain message from card ") && text.includes(exportTitle) && text.endsWith(`\n\n${choice}`);
const rolloutTitle = "Choose a rollout plan", direction = "Start with the pilot group and show me their feedback.";
const confirmTitle = "Confirm worker restart policy", confirmLabel = "Confirm";
const defaultApproveTitle = "Approve default action card", defaultApproveAck = "I received your answer and will review the card before taking action.";
const exportAck = "CSV selected. I’ll bring the sample export back for review.";
const exportAckPrefix = "CSV selected.", releaseExportAck = Promise.withResolvers<void>();
const retentionFollowUp = "When will the sample export be ready?", retentionFollowUpReply = "The sample export will be ready this afternoon.";
const modelRequests: { text: string; firstMate: boolean }[] = [];
const rolloutAck = "I’ll start with the pilot group and bring their feedback back here.";
const confirmAck = "Confirmed. Workers will stay pinned to their machine across restarts.";
const midTurnTitle = "Pick the Fleet logo (6 options)", midTurnChoice = "6 Meridian";
const midTurnAck = "Checked the pipeline and locked in 6 Meridian for the logo.";
const laneDecisionTitle = "Approve ops staging deploy", laneDecisionReply = "Proceed with staging";
const laneDecisionAck = "I received your staging decision and will keep the card here for review.";
const laneReplyTitle = "Watch ops canary rollout", laneReplyText = "Keep canary at 10 percent";
const laneReplyAck = "Forwarded your canary instruction to Ops.";
const laneReplyWakeReply = "Ops lane received canary guidance and held at 10 percent.";
const abortTitle = "Abort test card", abortReply = "Pause the rollout";
const restartAckTitle = "Resolve incomplete records", restartAckReply = "Proceed after restart";
const restartAckVisible = "Recovered after restart and confirmed next steps.";
const dependencyTitle = "Choose a region for the dependent rollout", dependencyChoice = "Deploy in Dublin";
const dependentTitle = "Rollout waiting for a region", dependentAck = "Ops can now start the dependent rollout.";
const providerTitle = "Resume after the provider rejects a request", providerAnswer = "Use the secondary route", providerAck = "The secondary route is selected.";
const uncertainTitle = "Do not redo work after a failed continuation", uncertainAck = "The existing work stays on file and nothing was repeated.";
let expectUncertainAck = false, stopAckPhase: "off" | "block" | "answer" = "off";
const stopAckTitle = "Keep the stopped acknowledgement pending", stopAckReply = "Recovered the stopped acknowledgement without repeating work.";
const stopOrigTitle = "Resume after stopping the original decision", stopOrigAck = "The stopped decision was acknowledged once without repeating its work.";
const markedQuestion = "Where is the marked decision?", afterwardsQuestion = "Say something afterwards", afterwardsReply = "Afterwards reply.";
let markedCardId = "";
const unrelatedChat = "Unrelated chat before the restart", unrelatedReply = "Unrelated chat answered.";
const pinTitle = "Choose the rollback owner", pinSummary = "Pick who owns the rollback.", pinComment = "Name a backup owner too", pinNote = "Go with Dana";
const targetTitle = "Confirm the deploy target", targetLabel = "Confirm target";
let rejectDecision = true, stopRetryHold = false;
const stopRetryTitle = "Hold the retry when the captain stops it", stopRetryAck = "The stopped retry was acknowledged once.";
let stopRetryAckRequests = 0;
const feedbackText = "Use a larger legend in the preview.", feedbackAck = "First Mate received the visual feedback.";
const dependencyAck = "I received your choice. The rollout is still waiting.";
const extractionPrompts: string[] = [];

let entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
const gate = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() { entered.resolve(); await release.promise; return new Response("ok"); } });
let blockAckOnGate = false, expectRestartAck = false, failRestartAck = false, confirmDeliveries = 0, midTurnArchivedDuringOwnTurn = false, restartAckDecisionDeliveries = 0, failedAckCalls = 0;
const midTurnContextCounts: number[] = [];
let beforeVisibleRestartAck: (() => void) | undefined;

const optchatVerbatimEntries = (runtime: Awaited<ReturnType<typeof createFleetInstance>>, mateId: string) => {
  const latest = runtime.optchat.latestId(mateId), entries: string[] = [];
  for (let i = 0; i <= latest; i++) entries.push(runtime.optchat.zoom(mateId, i, 1));
  return entries;
};

const start = async (firstMateAvailable = true) => {
  let owesExportAck = false;
  const runtime = await createFleetInstance({
    fleetHome: home, peerDiscovery: () => [], pollIntervalMs: 30, wakeCoalesceMs: 10, minWakeGapMs: 10,
    beforeStart: (inst) => {
      if (!firstMateAvailable) {
        const resolve = inst.router.resolve.bind(inst.router);
        inst.router.resolve = (tier, options) => options?.stickyKey === "mate:firstmate" ? Promise.resolve(null) : resolve(tier, options);
      }
      installFauxE2eProviders(inst.router.models, {
        async *textChunks(text) {
          if (text === exportAck) { yield exportAckPrefix; await releaseExportAck.promise; yield text.slice(exportAckPrefix.length); }
          else yield text;
        },
        scenario: (text, round, { messages, systemText }) => {
          modelRequests.push({ text, firstMate: systemText.includes(firstMateCharter) });
          if (systemText.includes("Memory Extraction (Phase 1)")) {
            extractionPrompts.push(text);
            return fauxAssistantMessage('{"items":[]}');
          }
          if (isExportDecisionPrompt(text)) {
            owesExportAck = true;
            return fauxAssistantMessage([fauxToolCall("yield", {})], { stopReason: "toolUse" });
          }
          if (owesExportAck && text.includes("card reply needs a visible acknowledgement")) {
            owesExportAck = false;
            return fauxAssistantMessage(exportAck);
          }
          if (text.startsWith("Captain message from card ") && text.includes("Confirm another rollout region")) {
            if (round === 0) return fauxAssistantMessage([fauxToolCall("bash", { command: `curl -fsS ${gate.url.href}` })], { stopReason: "toolUse" });
            return fauxAssistantMessage("Kept the decision on file.");
          }
          if (text === retentionFollowUp) return fauxAssistantMessage(retentionFollowUpReply);
          if (text.startsWith("Captain message from card ") && text.includes(rolloutTitle) && text.endsWith(direction)) return fauxAssistantMessage(rolloutAck);
          if (text.startsWith("Captain message from card ") && text.includes(confirmTitle) && text.endsWith(confirmLabel)) {
            confirmDeliveries += 1;
            return fauxAssistantMessage(confirmAck);
          }
          if (text.startsWith("Captain message from card ") && text.includes(defaultApproveTitle) && text.endsWith("Approve")) return fauxAssistantMessage(defaultApproveAck);
          if (text.includes("Check release readiness") && round === 0) {
            return fauxAssistantMessage([fauxToolCall("bash", { command: `curl -fsS ${gate.url.href}` })], { stopReason: "toolUse" });
          }
          if (text.startsWith("Captain message from card ") && text.includes(midTurnTitle) && text.endsWith(midTurnChoice)) {
            const contextText = messages.map((m) => m.role === "system" ? getSystemMessageText(m) : typeof m.content === "string" ? m.content : m.content.map((b) => b.type === "text" ? b.text : "").join("\n")).join("\n");
            midTurnContextCounts.push(contextText.split(midTurnChoice).length - 1);
            midTurnArchivedDuringOwnTurn = optchatVerbatimEntries(inst, "firstmate").some((e) => e.includes(midTurnChoice));
            return fauxAssistantMessage(midTurnAck);
          }
          if (text.startsWith("Captain message from card ") && text.includes(stopRetryTitle)) {
            if (rejectDecision) return fauxAssistantMessage([], { stopReason: "error", errorMessage: "401 Unauthorized" });
            if (stopRetryHold && round === 0) return fauxAssistantMessage([fauxToolCall("bash", { command: `curl -fsS ${gate.url.href}` })], { stopReason: "toolUse" });
            return fauxAssistantMessage("The retried decision was answered.");
          }
          if (text.startsWith("The captain's card reply needs a visible acknowledgement") && text.includes(stopRetryTitle)) {
            stopRetryAckRequests += 1;
            return fauxAssistantMessage(stopRetryAck);
          }
          if (text.startsWith("Captain message from card ") && text.includes(providerTitle)) {
            return rejectDecision ? fauxAssistantMessage([], { stopReason: "error", errorMessage: "401 Unauthorized" }) : fauxAssistantMessage(providerAck);
          }
          if (text.startsWith("Captain message from card ") && text.includes(uncertainTitle)) {
            if (round === 0) return fauxAssistantMessage([fauxToolCall("bash", { command: "printf 'Work already started'" })], { stopReason: "toolUse" });
            expectUncertainAck = true;
            return fauxAssistantMessage([], { stopReason: "error", errorMessage: "401 Unauthorized" });
          }
          if (text.startsWith("Captain message from card ") && text.includes(stopAckTitle)) {
            if (round === 0) return fauxAssistantMessage([fauxToolCall("bash", { command: "printf 'Stop work already started'" })], { stopReason: "toolUse" });
            return fauxAssistantMessage([], { stopReason: "error", errorMessage: "401 Unauthorized" });
          }
          if (text.startsWith("Captain message from card ") && text.includes(stopOrigTitle)) {
            if (round === 0) return fauxAssistantMessage([fauxToolCall("bash", { command: `curl -fsS ${gate.url.href}` })], { stopReason: "toolUse" });
            return fauxAssistantMessage("The stopped decision was replayed.");
          }
          if (text.startsWith("The captain's card reply needs a visible acknowledgement") && text.includes(stopOrigTitle)) return fauxAssistantMessage(stopOrigAck);
          if (text === markedQuestion) return fauxAssistantMessage(`root = Col([Markdown("Here is the decision:"), CardEmbed("${markedCardId}")])`);
          if (text === afterwardsQuestion) return fauxAssistantMessage(afterwardsReply);
          if (text === unrelatedChat) return fauxAssistantMessage(unrelatedReply);
          if (stopAckPhase !== "off" && text.startsWith("The captain's card reply needs a visible acknowledgement") && text.includes(stopAckTitle)) {
            if (stopAckPhase === "answer") return fauxAssistantMessage(stopAckReply);
            if (round === 0) return fauxAssistantMessage([fauxToolCall("bash", { command: `curl -fsS ${gate.url.href}` })], { stopReason: "toolUse" });
          }
          if (expectUncertainAck && text.startsWith("The captain's card reply needs a visible acknowledgement") && text.includes(uncertainTitle)) {
            expectUncertainAck = false;
            return fauxAssistantMessage(uncertainAck);
          }
          if (text.startsWith("Captain message from card ") && text.includes(dependencyTitle)) return fauxAssistantMessage(dependencyAck);
          if (text.startsWith("Fleet inbox for ops") && text.includes(dependentTitle)) return fauxAssistantMessage(dependentAck);
          if (text.startsWith("Captain message from card ") && text.includes(feedbackText)) return fauxAssistantMessage(feedbackAck);
          if (text.startsWith("Captain message from card ") && text.includes(laneDecisionTitle)) return fauxAssistantMessage(laneDecisionAck);
          if (text.startsWith("Captain message from card ") && text.includes(laneReplyTitle)) return fauxAssistantMessage(laneReplyAck);
          if (text.startsWith("Fleet inbox for ops") && text.includes(laneReplyTitle)) return fauxAssistantMessage(laneReplyWakeReply);
          if (text.startsWith("Captain message from card ") && text.includes(abortTitle) && round === 0) {
            return fauxAssistantMessage([fauxToolCall("bash", { command: `curl -fsS ${gate.url.href}` })], { stopReason: "toolUse" });
          }
          if (text.startsWith("Captain message from card ") && text.includes(restartAckTitle)) {
            restartAckDecisionDeliveries += 1;
            return fauxAssistantMessage([fauxToolCall("yield", {})], { stopReason: "toolUse" });
          }
          if (text.includes("visible acknowledgement") && expectRestartAck) {
            if (blockAckOnGate && round === 0) {
              blockAckOnGate = false;
              return fauxAssistantMessage([fauxToolCall("bash", { command: `curl -fsS ${gate.url.href} # ${restartAckReply}` })], { stopReason: "toolUse" });
            }
            if (failRestartAck) {
              if (round === 0) failedAckCalls++;
              return fauxAssistantMessage("", { stopReason: "error", errorMessage: "Invalid model request" });
            }
            expectRestartAck = false;
            beforeVisibleRestartAck?.();
            return fauxAssistantMessage(restartAckVisible);
          }
          return undefined;
        },
      });
    },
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
  const exportCard = cards.create({ mate: "firstmate", title: exportTitle, body: "Continue with CSV or switch to JSON for the sample export.", state: "held", holder: "captain",
    cardUi: { uiState: {}, openui: choices([choice, "Use JSON"]) } });
  const rolloutCard = cards.create({ mate: "firstmate", title: rolloutTitle, body: "Share any rollout requirements.", state: "held", holder: "captain" });
  page = await CdpPage.launch({ userDataDir: join(home, "chrome"), captureShots: Boolean(shots) });
  await page.setViewport(1440, 900, shots ? 2 : 1);
  await page.goto(fixture.url);
  const nav = 'aside nav[aria-label="Main navigation"] button';
  await page.clickText(nav, "Inbox");
  await page.waitForText("Needs you (2)");
  await page.clickText("main article h3", exportTitle);
  await page.clickText("[role=dialog] button", choice);
  await page.waitForText("Needs you (1)");
  await page.clickText("main article h3", rolloutTitle);
  await page.fill('[aria-label="Decision reply"]', direction);
  await page.clickText("[role=dialog] button[type=submit]", "Send");
  await page.waitForText("Nothing waiting on you");
  await page.clickText(nav, "Home");
  await page.waitFor(`document.querySelector('[data-activity-drawer="live"]')?.parentElement?.textContent?.includes(${JSON.stringify(exportAckPrefix)})`, "the card acknowledgement appears before it settles");
  assert(!fixture.runtime.getChatHistory("firstmate").some((message) => message.role === "assistant" && chatCopyText(message) === exportAck));
  releaseExportAck.resolve();

  const verify = async () => {
    const exportRef = `${exportCard.id} · ${exportTitle}`, rolloutRef = `${rolloutCard.id} · ${rolloutTitle}`;
    await page!.waitForText(exportAck);
    await page!.waitForText(rolloutAck);
    assert.deepEqual(await page!.eval(`Array.from(document.querySelectorAll('main .fleet-user-message')).map(el => el.innerText)`), [
      `You decided: ${choice}\n${exportRef}`,
      `You decided: ${direction}\n${rolloutRef}`,
    ], "Captain's card decisions render as You picked / You decided bubbles with quiet card refs in order");
    const timeline = await page!.eval<string>("document.querySelector('main').innerText");
    assert(timeline.indexOf(exportRef) < timeline.indexOf(exportAck) && timeline.indexOf(rolloutRef) < timeline.indexOf(rolloutAck));
    for (const ack of [exportAck, rolloutAck]) assert.equal(timeline.split(ack).length, 2, "Exactly one visible acknowledgement per decision");
    assert(!timeline.includes("From card "));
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

  const confirmCard = fixture.runtime.cards.create({
    mate: "firstmate", title: confirmTitle, body: "Confirm that resumed workers stay pinned to one machine.", state: "held", holder: "captain",
    cardUi: { uiState: {}, openui: choices([confirmLabel, "Cancel"]) },
  });
  const chatFile = join(home, "harness", "chats", "firstmate.json");
  const chatTempPath = `${chatFile}.tmp`;
  const optchatBeforeConfirm = optchatVerbatimEntries(fixture.runtime, "firstmate");
  const optchatLog = join(home, "harness", "optchat", "firstmate", "log.jsonl");
  const sequentialLog = readFileSync(optchatLog, "utf8");
  const legacyRecord = (i: number, text: string) => JSON.stringify({ i, kind: "user", text, date: "2026-01-01T00:00:00.000Z" });
  const gapRecord = legacyRecord(optchatBeforeConfirm.length + 1, "Saved after a missed archive write");
  const openGapLog = sequentialLog + gapRecord;
  writeFileSync(optchatLog, openGapLog);
  assert.throws(() => fixture!.runtime.optchat.append("firstmate", "user", "New archive entry"), /OptChat log/);
  assert.equal(readFileSync(optchatLog, "utf8"), openGapLog, "An open archive refuses to replace even one complete discontinuous record without a newline");
  writeFileSync(optchatLog, sequentialLog);
  renameSync(optchatLog, `${optchatLog}.bak`);
  mkdirSync(optchatLog);
  const confirmRes = await fetch(`${fixture.url}/api/cards/${confirmCard.id}/resolve`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ promptId: confirmCard.cardUi?.promptId, reply: confirmLabel, context: { choice: "confirm" } }),
  });
  assert.equal(confirmRes.status, 200);
  await waitUntil(() => fixture!.runtime.getChatHistory("firstmate").some((m) => m.role === "assistant" && m.text.includes(confirmAck)), "confirm decision ack");
  const confirmBubble = fixture.runtime.getChatHistory("firstmate").find((m) => m.cardReply?.id === confirmCard.id);
  assert.equal(confirmBubble?.cardReply?.kind, "decided", "Confirm is a selection because a button was clicked");
  assert.equal(confirmBubble?.text, confirmLabel);
  const confirmEntry = fixture.runtime.cards.listEntries(confirmCard.id).find((entry) => entry.kind === "decision")!;
  assert.equal(confirmBubble?.ts, confirmEntry.createdAt, "Decision bubbles keep the board entry timestamp");
  const confirmArchive = `user: From card ${confirmCard.id} · ${confirmTitle}\n${confirmLabel}`;
  assert.deepEqual(optchatVerbatimEntries(fixture.runtime, "firstmate"), optchatBeforeConfirm, "Unwritten records are not exposed in OptChat");
  await fixture.close();
  fixture = undefined;
  fixture = await start();
  assert.equal(fixture.runtime.getChatHistory("firstmate").filter((m) => m.role === "assistant" && chatCopyText(m) === confirmAck).length, 1, "Fleet starts and serves the original acknowledgement while the archive is unreadable");
  await fixture.close();
  fixture = undefined;
  rmdirSync(optchatLog);
  const legacyGapDir = join(home, "harness", "optchat", "legacy-gap");
  mkdirSync(legacyGapDir);
  const legacyGapPath = join(legacyGapDir, "log.jsonl");
  const legacyGapLog = [legacyRecord(0, "Start"), legacyRecord(2, "Out of order"), legacyRecord(1, "Recovered missing turn"), legacyRecord(2, "Saved on the next turn")].join("\n");
  writeFileSync(legacyGapPath, legacyGapLog);
  const recoveredGapEntries = ["0+1|user: Start", "1+1|user: Recovered missing turn", "2+1|user: Saved on the next turn", "3+1|user: New turn after recovery"];
  const sparseGapDir = join(home, "harness", "optchat", "sparse-gap");
  mkdirSync(sparseGapDir);
  const sparseGapPath = join(sparseGapDir, "log.jsonl");
  const sparseGapLog = [legacyRecord(0, "First turn"), legacyRecord(3, "Saved ahead of the missing turns")].join("\n");
  writeFileSync(sparseGapPath, sparseGapLog);
  const sparseGapEntries = ["0+1|user: First turn", "1+1|user: Restore turn one", "2+1|user: Restore turn two"];
  renameSync(`${optchatLog}.bak`, optchatLog);
  const legacyText = "Saved after a malformed archive line";
  const legacyId = optchatBeforeConfirm.length;
  const legacyLine = `${legacyId}+1|user: ${legacyText}`;
  const readableLegacySuffix = `{"text":"malformed\nnull\n${legacyRecord(legacyId, legacyText)}\n{"text":"legacy malformed before torn write\n`;
  const tornTail = '{"text":"torn';
  appendFileSync(optchatLog, readableLegacySuffix + tornTail);
  const savedBeforeRecovery = JSON.parse(readFileSync(chatFile, "utf8")) as ChatMessage[];
  const exportBubble = savedBeforeRecovery.find((m) => m.cardReply?.id === exportCard.id)!;
  assert(savedBeforeRecovery.some((m) => m.id === `${exportBubble.id}-a`), "The export already has a persisted acknowledgement");
  const chatWithPendingCleanup = JSON.stringify(savedBeforeRecovery.map((m) => m.id === exportBubble.id ? { ...m, awaitingReply: m.id } : m));
  writeFileSync(chatFile, chatWithPendingCleanup);
  mkdirSync(chatTempPath);
  try {
    fixture = await start();
    const history = fixture.runtime.getChatHistory("firstmate");
    assert.equal(history.filter((m) => m.role === "assistant" && chatCopyText(m) === confirmAck).length, 1, "Fleet serves the existing acknowledgement during the chat write outage");
    assert.equal(history.find((m) => m.id === confirmBubble?.id)?.archived, false, "Failed archive cleanup keeps the live marker pending");
    assert.equal(history.find((m) => m.id === exportBubble.id)?.awaitingReply, exportBubble.id, "Failed acknowledgement cleanup keeps the live marker pending");
    assert.equal(readFileSync(chatFile, "utf8"), chatWithPendingCleanup, "Failed cleanup leaves the persisted chat untouched");
    assert.equal(optchatVerbatimEntries(fixture.runtime, "firstmate").filter((e) => e.endsWith(confirmArchive)).length, 1, "OptChat recovers even while the chat file cannot be saved");
    for (const id of [confirmCard.id, exportCard.id]) {
      assert(fixture.runtime.bus.recent().some((e) => e.type === "chat.card_reply_error" && e.data["cardId"] === id), "Failed startup cleanup reports the affected card");
      assert(!fixture.runtime.bus.recent().some((e) => e.type === "chat.message" && (e.data["message"] as ChatMessage | undefined)?.cardReply?.id === id), "Failed cleanup does not broadcast unsaved state");
    }
  } finally { rmdirSync(chatTempPath); }
  await fixture.close();
  fixture = undefined;
  fixture = await start();
  const recoveredChat = JSON.parse(readFileSync(chatFile, "utf8")) as ChatMessage[];
  const recoveredConfirm = recoveredChat.find((m) => m.id === confirmBubble?.id);
  const recoveredExport = recoveredChat.find((m) => m.id === exportBubble.id);
  assert(recoveredConfirm && recoveredConfirm.archived === undefined, "Restart retains the bubble and persists archive cleanup when chat writes recover");
  assert(recoveredExport && recoveredExport.awaitingReply === undefined, "Restart retains the bubble and persists acknowledgement cleanup when chat writes recover");
  assert.equal(recoveredChat.filter((m) => m.role === "assistant" && chatCopyText(m) === exportAck).length, 1, "Cleanup leaves one export acknowledgement");
  assert(!recoveredChat.some((m) => m.id === `${exportBubble.id}-resume`), "Shutdown does not add a restart notice for an already acknowledged decision");
  fixture.runtime.optchat.append("legacy-gap", "user", "New turn after recovery");
  assert.deepEqual(optchatVerbatimEntries(fixture.runtime, "legacy-gap"), recoveredGapEntries, "Recovered legacy history accepts the next sequential entry");
  assert(readFileSync(legacyGapPath, "utf8").startsWith(`${legacyGapLog}\n`), "Appending preserves every legacy byte and supplies the missing separator");
  fixture.runtime.optchat.append("sparse-gap", "user", "Restore turn one");
  fixture.runtime.optchat.append("sparse-gap", "user", "Restore turn two");
  const filledGapLog = readFileSync(sparseGapPath, "utf8");
  assert(filledGapLog.startsWith(`${sparseGapLog}\n`), "Filling unused IDs preserves the complete legacy record ahead of them");
  assert.equal(fixture.runtime.optchat.zoom("firstmate", legacyId, 1), legacyLine, "A sequential record after a malformed line remains readable at its saved ID");
  assert.equal(optchatVerbatimEntries(fixture.runtime, "firstmate").filter((e) => e.endsWith(confirmArchive)).length, 1, "Restart recovers the unwritten decision after the readable suffix");
  const repairedLegacyLog = readFileSync(optchatLog, "utf8");
  assert(repairedLegacyLog.startsWith(sequentialLog + readableLegacySuffix), "Append preserves the legacy bytes before the torn tail");
  assert(!repairedLegacyLog.startsWith(sequentialLog + readableLegacySuffix + tornTail), "Only the unterminated fragment is removed");
  assert.equal(fixture.runtime.getChatHistory("firstmate").filter((m) => m.role === "assistant" && chatCopyText(m) === confirmAck).length, 1, "Archive recovery preserves the original acknowledgement");
  assert.equal(confirmDeliveries, 1, "Archive recovery does not redeliver the decision");
  await page.goto(fixture.url);

  appendFileSync(optchatLog, '{"text":"torn again');
  const defaultApproveCard = fixture.runtime.cards.create({
    mate: "firstmate", title: defaultApproveTitle, body: "Approve the plan.", state: "held", holder: "captain", cardUi: { openui: 'root = Col([Button("Approve", @ToAssistant("Approve"))])', uiState: {} },
  });
  await page.setViewport(1440, 900, shots ? 2 : 1);
  await page.clickText(nav, "Inbox");
  await page.clickText("main article h3", defaultApproveTitle);
  await page.clickText("[role=dialog] button", "Approve");
  await page.waitForText("Nothing waiting on you");
  assert.equal(fixture.runtime.cards.get(defaultApproveCard.id)?.state, "held");
  assert.equal(fixture.runtime.cards.get(defaultApproveCard.id)?.holder, "firstmate");
  await page.clickText(nav, "Home");
  await waitUntil(() => fixture!.runtime.getChatHistory("firstmate").some((m) => m.role === "assistant" && m.text.includes(defaultApproveAck)), "default approve ack");
  const approveBubble = fixture.runtime.getChatHistory("firstmate").find((m) => m.cardReply?.id === defaultApproveCard.id);
  assert.equal(approveBubble?.cardReply?.kind, "decided");
  assert.equal(approveBubble?.text, "Approve");
  await page.reload();
  await page.waitForText(defaultApproveAck);
  const approveTimeline = await page.eval<string>("document.querySelector('main').innerText");
  assert.equal(approveTimeline.split(defaultApproveAck).length, 2, "Default Approve produces one visible First Mate acknowledgement");
  assert(approveTimeline.includes(`You decided: Approve\n${defaultApproveCard.id} · ${defaultApproveTitle}`), "Default Approve renders as a button selection");
  if (shots) await page.screenshot(join(shots, "approve-first-mate.png"));
  await fixture.close();
  const entriesBeforeMissingNewline = optchatVerbatimEntries(fixture.runtime, "firstmate");
  fixture = undefined;
  const logWithNewline = readFileSync(optchatLog);
  assert.equal(logWithNewline.at(-1), 10);
  writeFileSync(optchatLog, logWithNewline.subarray(0, -1));
  fixture = await start();
  assert.deepEqual(optchatVerbatimEntries(fixture.runtime, "legacy-gap"), recoveredGapEntries, "The next entry in recovered legacy history survives reopening");
  assert.deepEqual(optchatVerbatimEntries(fixture.runtime, "sparse-gap"), sparseGapEntries, "Filled IDs remain readable after reopening");
  assert.throws(() => fixture!.runtime.optchat.append("sparse-gap", "user", "Would reuse saved ID"), /OptChat log/);
  assert.equal(readFileSync(sparseGapPath, "utf8"), filledGapLog, "A conflicting append leaves every persisted byte alone");
  const recoveredEntries = optchatVerbatimEntries(fixture.runtime, "firstmate");
  assert.deepEqual(recoveredEntries, entriesBeforeMissingNewline, "A complete record without its final newline keeps its history ID");
  assert.deepEqual(recoveredEntries.slice(0, legacyId + 1), [...optchatBeforeConfirm, legacyLine], "The readable legacy suffix and earlier history survive later appends and reopening");
  assert.equal(recoveredEntries.filter((e) => e.endsWith(confirmArchive)).length, 1, "The recovered decision survives reopening OptChat");
  assert.equal(recoveredEntries.filter((e) => e.endsWith(`user: From card ${defaultApproveCard.id} · ${defaultApproveTitle}\nApprove`)).length, 1, "An append after a torn write in the running process survives reopening OptChat");

  const midTurnCard = fixture.runtime.cards.create({
    mate: "firstmate", title: midTurnTitle, body: "Pick one logo concept.", state: "held", holder: "captain",
    cardUi: { uiState: {}, openui: choices(["4 Armada", midTurnChoice]) },
  });
  entered = Promise.withResolvers<void>(); release = Promise.withResolvers<void>();
  const chatPromise = fixture.runtime.sendChatMessage("firstmate", "Check release readiness");
  await entered.promise;
  const [firstResolve, dupResolve] = await Promise.all([
    fetch(`${fixture.url}/api/cards/${midTurnCard.id}/resolve`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ promptId: midTurnCard.cardUi?.promptId, reply: midTurnChoice, context: { choice: "meridian" } }) }),
    fetch(`${fixture.url}/api/cards/${midTurnCard.id}/resolve`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ promptId: midTurnCard.cardUi?.promptId, reply: midTurnChoice, context: { choice: "meridian" } }) }),
  ]);
  assert.equal(firstResolve.status, 200);
  assert.equal(dupResolve.status, 400);
  assert.equal(optchatVerbatimEntries(fixture.runtime, "firstmate").filter((e) => e.includes(midTurnChoice)).length, 0, "Queued card decision must not leak into OptChat while an earlier turn is still running");
  fixture.runtime.configStore.upsertLane({ id: "ops", name: "Ops", parentMateId: "firstmate", description: "Ops lane", allowedRepos: [], tier: "orchestrator" });
  const laneHeld = fixture.runtime.cards.create({ mate: "ops", title: laneReplyTitle, body: "Open ops card.", state: "held", holder: "ops" });
  const laneReplyRes = await fetch(`${fixture.url}/api/cards/${laneHeld.id}/reply`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: laneReplyText }),
  });
  assert.equal(laneReplyRes.status, 200);
  const { entry: commentEntry } = (await laneReplyRes.json()) as { entry: { id: string; createdAt: number } };
  const commentBubble = fixture.runtime.getChatHistory("firstmate").find((m) => m.id === `captain-${commentEntry.id}`);
  assert.equal(commentBubble?.ts, commentEntry.createdAt, "Comment bubbles keep the board entry timestamp");
  const commentArchive = `user: From card ${laneHeld.id} · ${laneReplyTitle}\n${laneReplyText}`;
  assert.equal(optchatVerbatimEntries(fixture.runtime, "firstmate").filter((e) => e.endsWith(commentArchive)).length, 1, "An accepted comment is already in OptChat while First Mate is busy");
  release.resolve();
  await chatPromise;
  await waitUntil(() => fixture!.runtime.getChatHistory("firstmate").some((m) => m.role === "assistant" && m.text.includes(midTurnAck)), "mid-turn card decision ack");
  await Bun.sleep(150);
  const historyAfterMidTurn = fixture.runtime.getChatHistory("firstmate");
  const midTurnBubbles = historyAfterMidTurn.filter((m) => m.cardReply?.id === midTurnCard.id);
  assert.equal(midTurnBubbles.length, 1, "Mid-turn and duplicate resolve produce exactly one bubble");
  assert.equal(midTurnBubbles[0]?.cardReply?.kind, "decided");
  assert.equal(midTurnBubbles[0]?.delivery, undefined);
  assert.equal(midTurnBubbles[0]?.awaitingReply, undefined);
  assert.equal(midTurnBubbles[0]?.archived, undefined);
  assert.equal(midTurnArchivedDuringOwnTurn, false, "Card decision is not duplicated in OptChat history during its own model call");
  assert.equal(optchatVerbatimEntries(fixture.runtime, "firstmate").filter((e) => e.includes(`user: From card ${midTurnCard.id} · ${midTurnTitle}\n${midTurnChoice}`)).length, 1, "Mid-turn card decision is archived in OptChat verbatim exactly once");
  assert.deepEqual(midTurnContextCounts, [2], "First Mate sees the displayed choice and the answer without a duplicate archived reply");
  assert.equal(historyAfterMidTurn.filter((m) => m.role === "assistant" && m.text.includes(midTurnAck)).length, 1, "Mid-turn card decision produces one acknowledgement");

  await waitUntil(() => fixture!.runtime.getChatHistory("firstmate").some((m) => m.role === "assistant" && m.text.includes(laneReplyAck)), "firstmate ack for open lane card reply");
  await waitUntil(() => fixture!.runtime.getChatHistory("ops").some((m) => m.role === "assistant" && m.text.includes(laneReplyWakeReply)), "ops wake for open lane card reply");
  const laneReplyBubble = fixture.runtime.getChatHistory("firstmate").find((m) => m.cardReply?.id === laneHeld.id);
  assert.equal(laneReplyBubble?.cardReply?.kind, undefined, "Ordinary card comments do not get a decision caption");
  assert.equal(optchatVerbatimEntries(fixture.runtime, "firstmate").filter((e) => e.endsWith(commentArchive)).length, 1, "Acknowledging a comment does not archive it again");

  const laneEscalated = fixture.runtime.cards.create({ mate: "ops", title: laneDecisionTitle, body: "Escalated ops card.", state: "held", holder: "ops" });
  fixture.runtime.cards.hold(laneEscalated.id, "firstmate", { by: "ops", reason: "Needs captain approval." });
  fixture.runtime.cards.hold(laneEscalated.id, "captain", { by: "firstmate", reason: "Needs captain approval." });
  const laneResolveRes = await fetch(`${fixture.url}/api/cards/${laneEscalated.id}/resolve`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ promptId: fixture.runtime.cards.get(laneEscalated.id)?.cardUi?.promptId, reply: laneDecisionReply }),
  });
  assert.equal(laneResolveRes.status, 200);
  await waitUntil(() => fixture!.runtime.getChatHistory("firstmate").some((m) => m.role === "assistant" && m.text.includes(laneDecisionAck)), "firstmate ack for escalated lane decision");
  assert.equal(fixture.runtime.cards.get(laneEscalated.id)?.holder, "firstmate");
  assert(!modelRequests.some(({ text }) => text.startsWith("Fleet inbox for ops") && text.includes(laneDecisionTitle)), "The lane does not wake when the captain answers");
  const returned = await fixture.runtime.executeAxi(fixture.runtime.getOperatorToken(), ["card", "return", laneEscalated.id, "--summary", "Plan staging, but do not deploy yet."]);
  assert.equal(returned.exitCode, 0, returned.stdout);
  assert.equal(fixture.runtime.cards.get(laneEscalated.id)?.holder, "ops");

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

  const restartAckCard = fixture.runtime.cards.create({ mate: "firstmate", title: restartAckTitle, body: "Restart ack test.", state: "held", holder: "captain" });
  entered = Promise.withResolvers<void>(); release = Promise.withResolvers<void>();
  blockAckOnGate = true; expectRestartAck = true;
  const restartAckRes = await fetch(`${fixture.url}/api/cards/${restartAckCard.id}/resolve`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ promptId: restartAckCard.cardUi?.promptId, reply: restartAckReply }),
  });
  assert.equal(restartAckRes.status, 200);
  const restartAckEntry = fixture.runtime.cards.listEntries(restartAckCard.id).find((entry) => entry.by === "captain" && entry.kind === "decision");
  assert(restartAckEntry, "Resolving the held card records a captain decision");
  await entered.promise;
  const legacyDecisionArchive = `From card ${restartAckCard.id} · ${restartAckTitle}\n${restartAckReply}`;
  fixture.runtime.optchat.append("firstmate", "user", legacyDecisionArchive);
  await fixture.close(true);
  release.resolve();
  fixture = undefined;
  const decisionId = `captain-${restartAckEntry.id}`, resumeId = `${decisionId}-resume`;
  const noticePrefix = `Fleet restarted before acknowledging card ${restartAckCard.id} (${restartAckTitle}).`;
  const savedNotice = `${noticePrefix} Continuing.`;
  const savedChat = JSON.parse(readFileSync(chatFile, "utf8")) as ChatMessage[];
  const savedResume = savedChat.find((m) => m.id === resumeId);
  assert.equal(savedResume?.text, `${noticePrefix} Some tool work may be incomplete. Continuing.`, "Shutdown reports actual running tool work without exposing its command");
  const oldDecision = savedChat.find((m) => m.id === decisionId);
  assert(oldDecision?.awaitingReply && oldDecision.cardReply, "Upgrade starts with a pending card reply");
  const legacyPendingChat = savedChat.map((m) => m.id === decisionId
    ? { ...oldDecision, archived: undefined, cardReply: { ...oldDecision.cardReply, kind: undefined } }
    : m);
  const pendingWithoutNotice = JSON.stringify(legacyPendingChat.filter((m) => m.id !== resumeId));
  writeFileSync(chatFile, pendingWithoutNotice);
  failRestartAck = true;
  mkdirSync(chatTempPath);
  try {
    fixture = await start();
    const { runtime } = fixture;
    const decisionSaveErrors = () => runtime.bus.recent().filter((e) => e.type === "chat.card_reply_error" && e.data["cardId"] === restartAckCard.id).length;
    assert.equal(decisionSaveErrors(), 2, "Startup reports both the failed legacy backfill and the failed resume notice");
    const history = runtime.getChatHistory("firstmate");
    const pending = history.find((m) => m.id === decisionId);
    assert.equal(pending?.awaitingReply, oldDecision.awaitingReply, "The unfinished decision remains pending during the outage");
    assert.equal(pending?.cardReply?.kind, undefined, "A failed backfill does not appear in live history");
    assert(!history.some((m) => m.id === resumeId), "A failed notice save does not appear in live history");
    await fixture.close(true);
    fixture = undefined;
    assert.equal(decisionSaveErrors(), 3, "Shutdown reports the failed notice and still completes");
    assert.equal(readFileSync(chatFile, "utf8"), pendingWithoutNotice, "Neither lifecycle operation changes the saved chat during the outage");
    assert(!runtime.bus.recent().some((e) => e.type === "chat.message" && [decisionId, resumeId].includes((e.data["message"] as ChatMessage).id)), "Failed lifecycle writes are not broadcast");
  } finally { rmdirSync(chatTempPath); }
  writeFileSync(chatFile, JSON.stringify(legacyPendingChat.map((m) => m.id === resumeId ? { ...m, text: savedNotice } : m)));
  failedAckCalls = 0;
  fixture = await start();
  await waitUntil(() => fixture!.runtime.getChatHistory("firstmate").some((m) => m.text.includes("Card acknowledgement not delivered (model_error)")), "failed acknowledgement recovery");
  assert.equal(failedAckCalls, 1, "One restart sends only one fresh acknowledgement request after the terminal acknowledgement");
  const resumeRow = fixture.runtime.getChatHistory("firstmate").find((m) => m.id === resumeId);
  assert.equal(resumeRow?.text, savedNotice, "Startup keeps a saved no-tool notice even when the card title contains 'incomplete'");
  await fixture.close();
  fixture = undefined;
  failRestartAck = false;
  const chatBeforeRecovery = JSON.parse(readFileSync(chatFile, "utf8")) as ChatMessage[];
  writeFileSync(chatFile, JSON.stringify(chatBeforeRecovery.map((m) => m.id === decisionId && m.cardReply
    ? { ...m, cardReply: { ...m.cardReply, kind: undefined }, awaitingReply: `${decisionId}-ack-retry-${crypto.randomUUID()}` }
    : m)));
  mkdirSync(chatTempPath);
  beforeVisibleRestartAck = () => rmdirSync(chatTempPath);
  fixture = await start();
  await waitUntil(() => fixture!.runtime.getChatHistory("firstmate").some((m) => m.id === `${decisionId}-a`) &&
    fixture!.runtime.getChatHistory("firstmate").find((m) => m.id === decisionId)?.awaitingReply === undefined, "recovered card reply ack and cleanup after restart");
  assert(fixture.runtime.bus.recent().some((e) => e.type === "chat.card_reply_error" && e.data["cardId"] === restartAckCard.id), "Startup could not backfill the legacy caption before the acknowledgement");
  const completedDecision = (JSON.parse(readFileSync(chatFile, "utf8")) as ChatMessage[]).find((m) => m.id === decisionId);
  assert.equal(completedDecision?.cardReply?.kind, "decided", "Completing the acknowledgement persists the recovered caption when writes return");
  assert.equal(completedDecision?.awaitingReply, undefined);
  const recoveredMsg = fixture.runtime.getChatHistory("firstmate").find((m) => m.id === `captain-${restartAckEntry.id}-a`);
  assert.equal(recoveredMsg?.role, "assistant");
  assert.equal(recoveredMsg && chatCopyText(recoveredMsg), restartAckVisible);
  assert.equal(restartAckDecisionDeliveries, 1, "Upgrading during ack recovery never replays the original card decision");
  const recoveredDecision = fixture.runtime.getChatHistory("firstmate").find((m) => m.id === decisionId);
  assert.equal(recoveredDecision?.cardReply?.kind, "decided");
  assert.equal(recoveredDecision?.text, restartAckReply, "Upgrade preserves the canonical decision text");
  assert.equal(optchatVerbatimEntries(fixture.runtime, "firstmate").filter((entry) => entry.endsWith(legacyDecisionArchive)).length, 1, "Upgrade does not archive an already archived decision again");
  await page.goto(fixture.url);
  await page.waitForText(`You decided: ${restartAckReply}`);
  assert.equal(fixture.runtime.getChatHistory("firstmate").filter((m) => m.role === "assistant" && chatCopyText(m) === restartAckVisible).length, 1);
  assert.deepEqual(optchatVerbatimEntries(fixture.runtime, "firstmate").slice(0, entriesBeforeMissingNewline.length), entriesBeforeMissingNewline, "Subsequent appends keep the recovered record readable after reopening");

  const source = fixture.runtime.cards.create({ mate: "firstmate", title: dependencyTitle, body: "Select a rollout region.", state: "held", holder: "captain",
    cardUi: { uiState: {}, openui: choices([dependencyChoice, "Deploy in Paris"]) } });
  const dependent = fixture.runtime.cards.create({ mate: "ops", title: dependentTitle, body: "Deploy once the region is picked.", needs: [source.id] });
  assert.equal(dependent.state, "waiting");
  const resolveCard = (id: string, input: Record<string, unknown>) => fetch(`${fixture!.url}/api/cards/${id}/resolve`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ promptId: fixture!.runtime.cards.get(id)?.cardUi?.promptId, ...input }),
  });
  const patchForm = (id: string, patch: Record<string, unknown>, promptId?: string) => fetch(`${fixture!.url}/api/cards/${id}/ui-state`, {
    method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ patch, promptId }),
  });
  await page.clickText(nav, "Inbox");
  await page.clickText("main article h3", dependencyTitle);
  await page.clickText("[role=dialog] button", dependencyChoice);
  await page.waitForText("Nothing waiting on you");
  assert.equal((await resolveCard(source.id, { reply: dependencyChoice, context: { choice: "dublin" } })).status, 400);
  await page.clickText(nav, "Home");
  await page.waitForText(dependencyAck);
  assert.equal(fixture.runtime.cards.get(source.id)?.state, "held");
  assert.equal(fixture.runtime.cards.get(source.id)?.holder, "firstmate");
  assert.equal(fixture.runtime.cards.get(dependent.id)?.state, "waiting");
  assert(!fixture.runtime.cards.listEntries(dependent.id).some((e) => e.by === "captain"));
  assert.equal(modelRequests.filter(({ text, firstMate }) => firstMate && text.startsWith(`Captain message from card ${source.id} `) && text.endsWith(dependencyChoice)).length, 1);
  const closed = await fixture.runtime.executeAxi(fixture.runtime.getOperatorToken(), ["card", "close", source.id, "--result", "Deploy in Dublin"]);
  assert.equal(closed.exitCode, 0, closed.stdout);
  assert.equal(fixture.runtime.cards.get(dependent.id)?.state, "held");
  await waitUntil(() => fixture!.runtime.getChatHistory("ops").some((m) => chatCopyText(m) === dependentAck), "dependent mate wake after explicit close");
  await page.reload();
  await page.waitForText(`You decided: ${dependencyChoice}`);
  assert.deepEqual((await page.eval<string[]>(`Array.from(document.querySelectorAll('main .fleet-user-message')).map(el => el.innerText)`)).filter((text) => text.includes(dependencyTitle)), [
    `You decided: ${dependencyChoice}\n${source.id} · ${dependencyTitle}`,
  ], "A decision renders a single captioned source bubble");
  const extractionStart = extractionPrompts.length;
  const dreamResponse = await fetch(`${fixture.url}/api/chats/firstmate/messages`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: "/dream" }),
  });
  assert.equal(dreamResponse.status, 200, await dreamResponse.text());
  const firstMateTranscripts = extractionPrompts.slice(extractionStart).map((prompt) => prompt.split("\n")).filter((lines) => lines.includes(`user: ${restartAckReply}`));
  assert(firstMateTranscripts.length > 0, "Memory extraction received the direct decision transcript");
  assert(firstMateTranscripts.some((lines) => lines.includes(`user: ${dependencyChoice}`)), "The answer stays in First Mate’s transcript");

  const detailTitle = "Pick the project release window", detailAnswer = "Ship on Tuesday after the backup.";
  const detailCard = fixture.runtime.cards.create({ mate: "firstmate", project: "project-release", title: detailTitle, body: "Pick a release window.", state: "held", holder: "captain" });
  const formDraft = "backup-rotation-internal-only";
  const oldVisual = fixture.runtime.cards.hold(detailCard.id, "captain", { by: "firstmate", cardUi: {
    uiState: {}, openui: '$window = "early"\nroot = Col([SegmentedControl($window, ["early", "late"], true)])',
  } })!;
  await page.clickText(nav, "Inbox");
  await page.clickText("main article h3", detailTitle);
  await page.clickText("[role=dialog] button", "Inspect");
  await page.eval(`(() => {
    const send = window.fetch;
    window.fetch = (url, init) => {
      if (url !== ${JSON.stringify(`/api/cards/${detailCard.id}/ui-state`)}) return send(url, init);
      window.staleFormBody = JSON.parse(init.body);
      return new Promise(resolve => {
        window.releaseStaleForm = () => send(url, init).then(response => {
          window.staleFormStatus = response.status;
          resolve(response);
        });
      });
    };
  })()`);
  await page.clickText("button", "late");
  await page.waitFor(`Boolean(window.staleFormBody)`, "old tab sends its form edit");
  assert.deepEqual(await page.eval(`window.staleFormBody`), { patch: { $window: "late" }, promptId: oldVisual.cardUi?.promptId });
  const newVisual = fixture.runtime.cards.hold(detailCard.id, "captain", { by: "firstmate", cardUi: { uiState: {} } })!;
  assert.equal((await patchForm(detailCard.id, { note: formDraft }, newVisual.cardUi?.promptId)).status, 200);
  await page.eval(`window.releaseStaleForm()`);
  assert.equal(await page.eval(`window.staleFormStatus`), 400, "The old tab's in-flight edit cannot change the replacement prompt");
  assert.equal((await patchForm(detailCard.id, { note: "unbound-window" })).status, 400);
  assert.equal((await resolveCard(detailCard.id, { mode: "iterate", promptId: oldVisual.cardUi?.promptId, uiState: { note: "stale-iteration" } })).status, 400);
  assert.equal((await resolveCard(detailCard.id, { mode: "iterate", promptId: undefined, reply: "Send this to Ops instead", annotations: [{ id: "pin-1", source: "card", targetLabel: "Chart", comment: "Wrong axis" }] })).status, 400, "Unbound iterate cannot bypass prompt validation");
  assert.equal(fixture.runtime.cards.listEntries(detailCard.id).filter((entry) => entry.by === "captain").length, 0, "Rejected feedback leaves no captain entry");
  await page.clickText(nav, "Inbox");
  await page.clickText("main article h3", detailTitle);
  await page.clickText("[role=dialog] button", "Inspect");
  await page.fill('textarea[aria-label="Send decision to First Mate"]', detailAnswer);
  await page.clickText('main button[aria-label="Send message"]', "");
  await waitUntil(() => modelRequests.some(({ text, firstMate }) => firstMate && text.startsWith(`Captain message from card ${detailCard.id} `) && text.endsWith(detailAnswer)), "First Mate receives the card detail answer");
  assert.equal(fixture.runtime.cards.get(detailCard.id)?.holder, "firstmate");
  assert.deepEqual(fixture.runtime.cards.listEntries(detailCard.id).filter((e) => e.by === "captain").map(({ kind, text }) => ({ kind, text })), [{ kind: "decision", text: detailAnswer }]);
  const detailEntry = fixture.runtime.cards.listEntries(detailCard.id).find((entry) => entry.kind === "decision")!;
  const receipt = await fetch(`${fixture.url}/api/cards/${detailCard.id}/messages/receipt/${detailEntry.meta?.chatClientId}`);
  assert.deepEqual(await receipt.json(), { stored: true, outcome: "decision" });
  for (const path of ["", "/summary"]) {
    const publicBody = await (await fetch(`${fixture.url}/api/cards/${detailCard.id}${path}`)).text();
    assert(!publicBody.includes(formDraft), `Saved-only form state is absent from card${path || " detail"} JSON`);
  }
  const bootstrapBody = await (await fetch(`${fixture.url}/api/bootstrap`)).text();
  assert(!bootstrapBody.includes(formDraft), "Saved-only form state is absent from bootstrap events and decision history");
  const lastCardEvent = fixture.runtime.bus.recent().filter((event) => (event.type === "card.held" || event.type === "card.updated") && (event.data["card"] as Card | undefined)?.id === detailCard.id).at(-1);
  assert.deepEqual((lastCardEvent?.data["card"] as Card | undefined)?.cardUi?.uiState, {}, "Consumed form state is absent from card events");
  const detailInput = modelRequests.find(({ text, firstMate }) => firstMate && text.startsWith(`Captain message from card ${detailCard.id} (`))?.text;
  assert.match(detailInput ?? "", /Interactive state: \{"note":"backup-rotation-internal-only"\}/u);
  await waitUntil(() => optchatVerbatimEntries(fixture!.runtime, "firstmate").some((entry) => entry.endsWith(`From card ${detailCard.id} · ${detailTitle}\n${detailAnswer}`)), "archive contains only the submitted reply");
  assert(!optchatVerbatimEntries(fixture.runtime, "firstmate").some((entry) => entry.includes(formDraft)), "Draft-only state does not reach the archive");
  assert.equal(fixture.runtime.getChatHistory("firstmate").find((msg) => msg.cardReply?.id === detailCard.id)?.text, detailAnswer);
  const pinCard = fixture.runtime.cards.create({ mate: "firstmate", title: pinTitle, body: pinSummary, state: "held", holder: "captain", cardUi: { summary: pinSummary, uiState: {} } });
  await page.clickText(nav, "Inbox");
  await page.clickText("main article h3", pinTitle);
  await page.clickText('[role=dialog] button[role="switch"]', "Annotate");
  await page.clickText("[role=dialog] p", pinSummary);
  await page.waitForSelector('input[aria-label="Annotation comment"]');
  await page.fill('input[aria-label="Annotation comment"]', pinComment);
  await page.clickText("button", "Add pin");
  await page.waitForText(pinComment);
  await page.clickText("[role=dialog] button", "Inspect");
  await page.waitForText(pinComment);
  await page.fill('textarea[aria-label="Send decision to First Mate"]', pinNote);
  await page.clickText('main button[aria-label="Send message"]', "");
  await waitUntil(() => modelRequests.some(({ text, firstMate }) => firstMate && text.startsWith(`Captain message from card ${pinCard.id} `) && text.includes(pinComment) && text.endsWith(pinNote)), "First Mate receives the pins with the detail composer reply");
  assert.equal((fixture.runtime.cards.listEntries(pinCard.id).find((entry) => entry.by === "captain" && entry.kind === "reply")?.meta?.annotations as unknown[] | undefined)?.length, 1, "A pin added in the Inbox survives into the detail composer feedback");
  assert.equal(fixture.runtime.cards.get(pinCard.id)?.holder, "captain", "Annotated feedback from the detail composer keeps the card open like the card form");
  const targetCard = fixture.runtime.cards.create({ mate: "firstmate", title: targetTitle, body: "Confirm the target.", state: "held", holder: "captain", cardUi: {
    uiState: { $target: "staging" }, openui: choices([targetLabel], '$target = "staging"\nroot = Col([SegmentedControl($target, ["staging", "production"], true)])'),
  } });
  await page.clickText(nav, "Inbox");
  await page.clickText("main article h3", targetTitle);
  await page.clickText("[role=dialog] button", "Inspect");
  await page.waitForText(targetLabel);
  await page.clickText("main article button", "production");
  await waitUntil(() => fixture!.runtime.cards.get(targetCard.id)?.cardUi?.uiState["$target"] === "production", "The first tab saves its form edit");
  await Bun.sleep(300);
  assert.equal((await patchForm(targetCard.id, { $target: "staging" }, targetCard.cardUi?.promptId)).status, 200);
  await page.clickText("main article button", targetLabel);
  await waitUntil(() => modelRequests.some(({ text, firstMate }) => firstMate && text.startsWith(`Captain message from card ${targetCard.id} `) && text.includes('Interactive state: {"$target":"production"}')), "The state the captain confirmed is recorded even when another tab saved a newer value");
  const targetUi = (label: string) => ({
    uiState: { $target: "staging" }, openui: choices([label], '$target = "staging"\nroot = Col([SegmentedControl($target, ["staging", "production"], true)])'),
  });
  const openDetail = async (title: string, label: string) => {
    await page!.clickText(nav, "Inbox");
    await page!.clickText("main article h3", title);
    await page!.clickText("[role=dialog] button", "Inspect");
    await page!.waitForText(label);
  };
  const planPatches = (handler: string) => page!.eval(`(() => {
    window.nativeFetch ??= window.fetch; const send = window.nativeFetch, handle = ${handler};
    window.fetch = (url, init) => {
      if (String(url).includes("/api/bootstrap")) { window.bootstrapsInFlight = (window.bootstrapsInFlight ?? 0) + 1; return send(url, init).finally(() => { window.bootstrapsInFlight -= 1; }); }
      if (!String(url).endsWith("/ui-state") || init?.method !== "PATCH") return send(url, init);
      return handle(send, url, init, JSON.parse(init.body)) ?? send(url, init);
    };
  })()`);
  const deliveredState = (cardId: string, state: string) => modelRequests.some(({ text, firstMate }) => firstMate && text.startsWith(`Captain message from card ${cardId} `) && text.includes(`Interactive state: {"$target":"${state}"}`));
  const frozenTitle = "Confirm the lagging target", frozenLabel = "Confirm lagging";
  const frozenCard = fixture.runtime.cards.create({ mate: "firstmate", title: frozenTitle, body: "Confirm the lagging target.", state: "held", holder: "captain", cardUi: targetUi(frozenLabel) });
  await openDetail(frozenTitle, frozenLabel);
  await page.eval(`(() => { window.nativeFetch ??= window.fetch; const send = window.nativeFetch; window.fetch = (url, init) => /\\/api\\/(bootstrap|cards\\/[^/]+\\/summary)/.test(String(url)) ? new Promise(() => {}) : send(url, init); })()`);
  assert.equal((await patchForm(frozenCard.id, { $target: "production" }, frozenCard.cardUi?.promptId)).status, 200);
  await page.fill('textarea[aria-label="Send decision to First Mate"]', "Go with what I see");
  await page.clickText('main button[aria-label="Send message"]', "");
  await waitUntil(() => deliveredState(frozenCard.id, "staging"), "The detail composer records the state the captain saw, not a newer value from another tab");
  await page.eval("window.fetch = window.nativeFetch");
  const quotedTitle = "Held worker card with a quoted program", quotedProgram = 'root = Col([Title("Quoted worker program")])';
  const quotedCard = fixture.runtime.cards.create({ mate: "firstmate", title: quotedTitle, body: "A worker quoted a program.", state: "held", holder: "captain", cardUi: { uiState: {} } });
  fixture.runtime.cards.addEntry(quotedCard.id, { by: "worker", kind: "reply", text: quotedProgram });
  await openDetail(quotedTitle, 'Title("Quoted worker program")');
  assert.equal(await page.eval<boolean>(`document.querySelector('main').innerText.includes(${JSON.stringify(quotedProgram)}) && !document.querySelector('main [data-fleet-openui]')?.innerText.includes('Quoted worker program')`), true, "A crewmate's quoted OpenUI stays literal text even while the card is held by the captain");
  const lostTitle = "Paste the lost-response token", lostText = "The link expired, can you resend?";
  const lostCard = fixture.runtime.cards.create({ mate: "firstmate", title: lostTitle, body: "Paste the token.", state: "held", holder: "captain", cardUi: { uiState: {}, openui: 'root = Col([Markdown("Paste the token."), SecretInput("global", "LOST_KEY", "Token")])' } });
  await page.clickText(nav, "Inbox");
  await page.clickText("main article h3", lostTitle);
  await page.eval(`(() => { window.nativeFetch ??= window.fetch; const send = window.nativeFetch; window.fetchLog = []; let lost = false; window.fetch = async (url, init) => { const target = String(url); window.fetchLog.push({ method: init?.method ?? "GET", target, body: init?.body ? String(init.body) : "" }); const res = await send(url, init); if (!lost && target.endsWith("/resolve") && init?.method === "POST") { lost = true; throw new TypeError("response lost"); } return res; }; })()`);
  await page.fill('[aria-label="Decision reply"]', lostText);
  await page.clickText("[role=dialog] button[type=submit]", "Send");
  await page.waitFor(`document.querySelector('[aria-label="Decision reply"]')?.value === ""`, "A confirmed receipt clears the submitted draft");
  const fetchLog = await page.eval<{ method: string; target: string; body: string }[]>("window.fetchLog");
  await page.eval("window.fetch = window.nativeFetch");
  const posts = fetchLog.filter((entry) => entry.method === "POST" && entry.target.endsWith(`/api/cards/${lostCard.id}/resolve`));
  assert.equal(posts.length, 1, "The browser submits once and confirms the lost response by receipt instead of posting again");
  const lostClient = (JSON.parse(posts[0]!.body) as { clientId: string }).clientId;
  assert.match(lostClient, /^[0-9a-f]{32}$/u);
  assert(fetchLog.some((entry) => entry.method === "GET" && entry.target.endsWith(`/api/cards/${lostCard.id}/messages/receipt/${lostClient}`)), "The receipt check uses the exact submitted client ID");
  assert.equal(fixture.runtime.cards.listEntries(lostCard.id).filter((e) => e.by === "captain" && e.kind === "reply" && e.meta?.chatClientId === lostClient).length, 1, "The lost response leaves exactly one recorded reply");
  await page.clickSelector('[role="dialog"] button[aria-label="Close"]');
  assert.equal(fixture.runtime.cards.get(lostCard.id)?.holder, "captain", "Secret help feedback keeps the card open");
  const draftTitle = "Paste the in-flight token", firstNote = "First note while the send is pending", laterNote = "Second note typed while the first is in flight";
  const draftCard = fixture.runtime.cards.create({ mate: "firstmate", title: draftTitle, body: "Paste the token.", state: "held", holder: "captain", cardUi: { uiState: {}, openui: 'root = Col([Markdown("Paste the token."), SecretInput("global", "DRAFT_KEY", "Token")])' } });
  await page.clickText(nav, "Inbox");
  await page.clickText("main article h3", draftTitle);
  await page.eval(`(() => { window.nativeFetch ??= window.fetch; const send = window.nativeFetch; window.holdResolve = new Promise((release) => { window.releaseResolve = release; }); window.fetch = async (url, init) => { const res = await send(url, init); if (String(url).endsWith("/resolve") && init?.method === "POST") await window.holdResolve; return res; }; })()`);
  await page.fill('[aria-label="Decision reply"]', firstNote);
  await page.clickText("[role=dialog] button[type=submit]", "Send");
  await waitUntil(() => fixture!.runtime.cards.listEntries(draftCard.id).some((e) => e.by === "captain" && e.kind === "reply"), "The first note is recorded while the browser still waits");
  await page.fill('[aria-label="Decision reply"]', laterNote);
  await page.clickText('[role=dialog] button[role="switch"]', "Annotate");
  await page.clickText("[role=dialog] p", "Paste the token.");
  await page.waitForSelector('input[aria-label="Annotation comment"]');
  await page.fill('input[aria-label="Annotation comment"]', "Unsaved pin note");
  await page.eval("window.releaseResolve()");
  await Bun.sleep(500);
  await page.eval("window.fetch = window.nativeFetch");
  assert.equal(await page.eval<string>(`document.querySelector('[aria-label="Decision reply"]')?.value ?? ""`), laterNote, "A note typed while a send is pending survives its confirmation");
  assert.equal(await page.eval<string>(`document.querySelector('input[aria-label="Annotation comment"]')?.value ?? ""`), "Unsaved pin note", "An annotation being written while a send is pending survives its confirmation");
  await page.clickSelector('[role="dialog"] button[aria-label="Close"]');
  const failTitle = "Confirm the failover target", failLabel = "Confirm failover";
  const failCard = fixture.runtime.cards.create({ mate: "firstmate", title: failTitle, body: "Confirm the failover target.", state: "held", holder: "captain", cardUi: targetUi(failLabel) });
  await openDetail(failTitle, failLabel);
  await planPatches(`() => { window.rejected = true; return Promise.resolve(new Response(JSON.stringify({ error: "save failed" }), { status: 500, headers: { "Content-Type": "application/json" } })); }`);
  await page.clickText("main article button", "production");
  await page.waitFor(`window.rejected === true`, "The form save is rejected");
  await Bun.sleep(300);
  await page.waitFor(`!window.bootstrapsInFlight`, "The page settles after the rejected save");
  assert.equal(fixture.runtime.cards.get(failCard.id)?.cardUi?.uiState["$target"], "staging", "The rejected save never reached the card");
  await page.clickText("main article button", failLabel);
  await waitUntil(() => deliveredState(failCard.id, "production"), "A rejected form save stays an unsaved edit and travels with the decision");
  const raceTitle = "Confirm the replica target", raceLabel = "Confirm replica";
  const raceCard = fixture.runtime.cards.create({ mate: "firstmate", title: raceTitle, body: "Confirm the replica target.", state: "held", holder: "captain", cardUi: targetUi(raceLabel) });
  await openDetail(raceTitle, raceLabel);
  await planPatches(`(() => {
    let productions = 0;
    return (send, url, init, body) => {
      if (body.patch.$target !== "production") return;
      productions += 1;
      if (productions === 1) return send(url, init).then((response) => new Promise((resolve) => { window.releaseFirst = () => resolve(response); }));
      window.held = (window.held ?? 0) + 1;
      return new Promise(() => {});
    };
  })()`);
  await page.clickText("main article button", "production");
  await waitUntil(() => fixture!.runtime.cards.get(raceCard.id)?.cardUi?.uiState["$target"] === "production", "The first save reaches the card");
  await page.clickText("main article button", "staging");
  await page.clickText("main article button", "production");
  await page.waitFor(`typeof window.releaseFirst === "function"`, "The first save response is delayed");
  await page.eval(`window.releaseFirst()`);
  await page.waitFor(`window.held > 0`, "The newest save is held before reaching the card");
  await waitUntil(() => fixture!.runtime.cards.get(raceCard.id)?.cardUi?.uiState["$target"] === "staging", "The middle save reaches the card");
  await page.clickText("main article button", raceLabel);
  await waitUntil(() => deliveredState(raceCard.id, "production"), "A delayed response to an equal earlier value cannot retire the newest unsaved edit");
  const orderTitle = "Confirm the ordering target", orderLabel = "Confirm ordering";
  const orderCard = fixture.runtime.cards.create({ mate: "firstmate", title: orderTitle, body: "Confirm the ordering target.", state: "held", holder: "captain", cardUi: targetUi(orderLabel) });
  await openDetail(orderTitle, orderLabel);
  await planPatches(`(() => {
    let first = true;
    return (send, url, init, body) => {
      if (first && body.patch.$target === "production") { first = false; return new Promise((resolve) => { window.releaseFirst = () => send(url, init).then(resolve); }); }
    };
  })()`);
  await page.clickText("main article button", "production");
  await page.waitFor(`typeof window.releaseFirst === "function"`, "The older save is delayed before reaching the card");
  await page.clickText("main article button", "staging");
  await Bun.sleep(500);
  await page.eval(`window.releaseFirst()`);
  await Bun.sleep(1500);
  assert.equal(fixture.runtime.cards.get(orderCard.id)?.cardUi?.uiState["$target"], "staging", "An older delayed save cannot commit after a newer edit");
  await page.clickText("main article button", orderLabel);
  await waitUntil(() => deliveredState(orderCard.id, "staging"), "The newest edit is the one delivered");
  const lagTitle = "Confirm the lagging target", lagLabel = "Confirm lagging";
  const lagCard = fixture.runtime.cards.create({ mate: "firstmate", title: lagTitle, body: "Confirm the lagging target.", state: "held", holder: "captain", cardUi: targetUi(lagLabel) });
  await openDetail(lagTitle, lagLabel);
  await page.eval(`(() => {
    window.nativeFetch ??= window.fetch;
    const send = window.nativeFetch;
    window.heldReads = [];
    window.fetch = (url, init) => {
      const path = new URL(String(url), location.href).pathname, parts = path.split("/");
      const read = (!init || !init.method || init.method === "GET") && (path === "/api/bootstrap" || (parts[2] === "cards" && (parts.length === 4 || (parts.length === 5 && parts[4] === "summary"))));
      return read ? new Promise((resolve) => { window.heldReads.push(() => send(url, init).then(resolve)); }) : send(url, init);
    };
  })()`);
  const targetIsActive = (label: string) => page!.eval<boolean>(`Array.from(document.querySelectorAll("main article button")).find((b) => b.innerText.trim() === ${JSON.stringify(label)})?.getAttribute("aria-checked") === "true"`);
  await page.clickText("main article button", "production");
  await waitUntil(() => fixture!.runtime.cards.get(lagCard.id)?.cardUi?.uiState["$target"] === "production", "The lagging card's save reaches the card");
  await Bun.sleep(600);
  assert.equal(await targetIsActive("production"), true, "The saved value stays visible while the card refresh is delayed");
  await page.eval(`window.heldReads.splice(0).forEach((release) => release()); window.fetch = window.nativeFetch;`);
  await page.clickText("main article button", lagLabel);
  await waitUntil(() => deliveredState(lagCard.id, "production"), "The visible saved value is the delivered value");
  const twoTitle = "Confirm the two-field target", twoLabel = "Confirm two fields";
  const twoCard = fixture.runtime.cards.create({ mate: "firstmate", title: twoTitle, body: "Confirm the two-field target.", state: "held", holder: "captain", cardUi: {
    uiState: {}, openui: choices([twoLabel], '$target = "staging"\n$window = "early"\nroot = Col([SegmentedControl($target, ["staging", "production"], "Target"), SegmentedControl($window, ["early", "late"], true)])'),
  } });
  await openDetail(twoTitle, twoLabel);
  await page.eval(`(() => {
    window.nativeFetch ??= window.fetch;
    const send = window.nativeFetch;
    window.heldReads = [];
    window.fetch = (url, init) => {
      const path = new URL(String(url), location.href).pathname, parts = path.split("/");
      const read = (!init || !init.method || init.method === "GET") && (path === "/api/bootstrap" || (parts[2] === "cards" && (parts.length === 4 || (parts.length === 5 && parts[4] === "summary"))));
      return read ? new Promise((resolve) => { window.heldReads.push(() => send(url, init).then(resolve)); }) : send(url, init);
    };
  })()`);
  assert.equal((await patchForm(twoCard.id, { $window: "late" }, twoCard.cardUi?.promptId)).status, 200);
  await page.clickText("main article button", "production");
  await waitUntil(() => fixture!.runtime.cards.get(twoCard.id)?.cardUi?.uiState["$target"] === "production", "The second tab's save reaches the card");
  await Bun.sleep(600);
  assert.equal(await targetIsActive("production"), true, "The saved field stays visible while the card refresh is delayed");
  assert.equal(await targetIsActive("late"), true, "The other tab's saved field is visible after this tab's save");
  await page.eval(`window.heldReads.splice(0).forEach((release) => release()); window.fetch = window.nativeFetch;`);
  await page.clickText("main article button", twoLabel);
  await waitUntil(() => modelRequests.some(({ text, firstMate }) => firstMate && text.startsWith(`Captain message from card ${twoCard.id} `) && text.includes('"$target":"production"') && text.includes('"$window":"late"')), "Both saved fields are delivered");
  const defaultsTitle = "Confirm the default target", defaultsLabel = "Confirm defaults";
  const defaultsCard = fixture.runtime.cards.create({ mate: "firstmate", title: defaultsTitle, body: "Confirm the default target.", state: "held", holder: "captain", cardUi: {
    uiState: {}, openui: choices([defaultsLabel], '$target = "staging"\n$window = "early"\nroot = Col([SegmentedControl($target, ["staging", "production"], "Target"), SegmentedControl($window, ["early", "late"], true)])'),
  } });
  await openDetail(defaultsTitle, defaultsLabel);
  assert.equal(await targetIsActive("staging"), true, "The declared default is visible");
  await page.clickText("main article button", defaultsLabel);
  await waitUntil(() => modelRequests.some(({ text, firstMate }) => firstMate && text.startsWith(`Captain message from card ${defaultsCard.id} `) && text.includes('"$target":"staging"') && text.includes('"$window":"early"')), "Visible defaults are delivered with an unchanged confirmation");
  const revTitle = "Confirm the revised form", revLabel = "Confirm revised form";
  const revCard = fixture.runtime.cards.create({ mate: "firstmate", title: revTitle, body: "Confirm the revised form.", state: "held", holder: "captain", cardUi: {
    uiState: {}, openui: choices([revLabel], '$target = "staging"\nroot = Col([SegmentedControl($target, ["staging", "production"], true)])'),
  } });
  const revPrompt = revCard.cardUi?.promptId;
  assert.equal(fixture.runtime.cards.updateCardUi(revCard.id, { rowIcon: undefined })?.cardUi?.promptId, revPrompt, "A presentation-only update keeps the prompt");
  const revised = fixture.runtime.cards.updateCardUi(revCard.id, { openui: '$target = "production"\nroot = Col([SegmentedControl($target, ["staging", "production"], true)])' })!;
  assert.notEqual(revised.cardUi?.promptId, revPrompt, "Replacing the form of an open decision starts a new prompt");
  assert.equal((await patchForm(revCard.id, { $target: "staging" }, revPrompt)).status, 400, "An old tab cannot save into the replacement form");
  assert.equal((await resolveCard(revCard.id, { promptId: revPrompt, reply: confirmLabel, context: { choice: "confirm" } })).status, 400, "An old tab cannot confirm the replacement form");
  assert.equal((await resolveCard(revCard.id, { promptId: revised.cardUi?.promptId, reply: confirmLabel, context: { choice: "confirm" } })).status, 200);
  await waitUntil(() => modelRequests.some(({ text, firstMate }) => firstMate && text.startsWith(`Captain message from card ${revCard.id} `) && text.includes('"$target":"production"')), "The replacement form's confirmation carries its own default");
  const chatRevTitle = "Confirm the chat revision", chatRevLabel = "Confirm chat revision";
  const chatRevProgram = (value: string) => `$target = "${value}"\nroot = Col([Title("Chat revision target"), SegmentedControl($target, ["staging", "production"], true)])`;
  const chatRevCard = fixture.runtime.cards.create({ mate: "firstmate", title: chatRevTitle, body: "Confirm the chat revision.", state: "held", holder: "captain", kindSource: "mate:emit", cardUi: {
    summary: "Pick the chat revision target.", uiState: {}, openui: choices([chatRevLabel], chatRevProgram("staging")),
  } });
  markedCardId = chatRevCard.id;
  await fixture.runtime.sendChatMessage("firstmate", markedQuestion);
  await waitUntil(() => fixture!.runtime.getChatHistory("firstmate").some((m) => m.role === "assistant" && m.text.includes(`CardEmbed("${chatRevCard.id}")`)), "The marked reply is saved");
  await fixture.runtime.sendChatMessage("firstmate", afterwardsQuestion);
  await waitUntil(() => fixture!.runtime.getChatHistory("firstmate").some((m) => m.role === "assistant" && chatCopyText(m) === afterwardsReply), "The later reply is saved");
  const decisionAboveLaterReply = () => page!.eval<boolean>(`(() => {
    const article = Array.from(document.querySelectorAll("main article")).find((a) => a.querySelector("h3")?.textContent?.includes(${JSON.stringify(chatRevTitle)}));
    const later = Array.from(document.querySelectorAll("main *")).find((e) => e.children.length === 0 && e.textContent?.trim() === ${JSON.stringify(afterwardsReply)});
    return Boolean(article && later && article.getBoundingClientRect().top < later.getBoundingClientRect().top);
  })()`);
  await page.clickText(nav, "Home");
  await page.waitForText("Pick the chat revision target.");
  assert.equal(await decisionAboveLaterReply(), true, "The marked decision renders at its marker");
  await page.clickText("main article button", "Open");
  await page.clickText('[role=dialog] button[role="switch"]', "Annotate");
  await page.clickText('[role=dialog] [data-fleet-openui] [role="heading"]', "Chat revision target");
  await page.waitForSelector('input[aria-label="Annotation comment"]');
  await page.fill('input[aria-label="Annotation comment"]', "Unfinished pin for the old prompt");
  const chatRevPrompt = chatRevCard.cardUi?.promptId;
  await page.fill('[aria-label="Decision reply"]', "Reply typed for the old prompt");
  const storedDraft = () => page!.eval<boolean>(`Object.keys(sessionStorage).concat(Object.keys(localStorage)).some((key) => key.includes(${JSON.stringify(chatRevPrompt)}))`);
  await page.waitFor(`Object.keys(sessionStorage).concat(Object.keys(localStorage)).some((key) => key.includes(${JSON.stringify(chatRevPrompt)}))`, "The unsent reply is stored for its prompt");
  await page.eval(`(() => {
    window.nativeFetch ??= window.fetch;
    const send = window.nativeFetch;
    window.heldUploads = [];
    window.fetch = (url, init) => String(url).endsWith("/api/attachments") ? new Promise((resolve) => { window.heldUploads.push(() => send(url, init).then((response) => { const read = response.json.bind(response); response.json = async () => { const value = await read(); window.uploadBodyRead = true; return value; }; resolve(response); })); }) : send(url, init);
    const input = document.querySelector('[role=dialog] input[type="file"]');
    const data = new DataTransfer();
    data.items.add(new File(["late"], "late.txt", { type: "text/plain" }));
    input.files = data.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  })()`);
  await page.waitForText("Uploading");
  const chatRevised = fixture.runtime.cards.updateCardUi(chatRevCard.id, { openui: choices([chatRevLabel], chatRevProgram("production")) })!;
  assert.notEqual(chatRevised.cardUi?.promptId, chatRevPrompt);
  await page.waitFor(`document.querySelectorAll('input[aria-label="Annotation comment"]').length === 0`, "The unfinished pin of the replaced prompt is gone");
  await page.waitFor(`!Object.keys(sessionStorage).concat(Object.keys(localStorage)).some((key) => key.includes(${JSON.stringify(chatRevPrompt)}))`, "The replaced prompt's stored draft is retired");
  assert.equal(await storedDraft(), false);
  await page.eval(`window.heldUploads.splice(0).forEach((release) => release()); window.fetch = window.nativeFetch;`);
  await page.waitFor(`window.uploadBodyRead === true`, "The late upload response is processed");
  await page.eval(`new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => { window.dispatchEvent(new Event("pagehide")); resolve(true); })))`);
  assert.equal(await storedDraft(), false, "A late upload cannot resurrect the replaced prompt's draft");
  assert.equal(await decisionAboveLaterReply(), true, "The revised decision keeps its marker placement live");
  await page.reload();
  await page.waitForText("Pick the chat revision target.");
  assert.equal(await decisionAboveLaterReply(), true, "The revised decision keeps its marker placement after a reload");
  await page.clickText("main article button", "Open");
  await page.clickText("[role=dialog] button", chatRevLabel);
  await waitUntil(() => modelRequests.some(({ text, firstMate }) => firstMate && text.startsWith(`Captain message from card ${chatRevCard.id} `) && text.includes('"$target":"production"')), "The revised inline decision is actionable in chat");
  const activeCard = await (await fetch(`${fixture.url}/api/cards/${chatRevCard.id}/summary`)).json() as { card: Card };
  assert.equal(activeCard.card.cardUi?.promptId, chatRevised.cardUi?.promptId, "The reloaded card carries the revised prompt");
  assert(activeCard.card.cardUi?.openui?.includes('$target = "production"'), "The reloaded card carries the revised visual");
  const buttonTitle = "Confirm the button form", buttonLabel = "Confirm button form";
  const buttonCard = fixture.runtime.cards.create({ mate: "firstmate", title: buttonTitle, body: "Confirm the button form.", state: "held", holder: "captain", cardUi: {
    uiState: {}, openui: choices([buttonLabel], '$target = "staging"\nroot = Col([SegmentedControl($target, ["staging", "production"], true), Button("Use production", @Set($target, "production")), Button("Reset form", @Reset($target))])'),
  } });
  await openDetail(buttonTitle, buttonLabel);
  await page.clickText("main article button", "Use production");
  await waitUntil(() => fixture!.runtime.cards.get(buttonCard.id)?.cardUi?.uiState["$target"] === "production", "A Set button edit is saved");
  await page.clickText("main article button", "Reset form");
  await waitUntil(() => fixture!.runtime.cards.get(buttonCard.id)?.cardUi?.uiState["$target"] === "staging", "A Reset button edit is saved");
  await page.clickText("main article button", "Use production");
  await page.clickText("main article button", buttonLabel);
  await waitUntil(() => modelRequests.some(({ text, firstMate }) => firstMate && text.startsWith(`Captain message from card ${buttonCard.id} `) && text.includes('"$target":"production"')), "A button-driven form edit is delivered");
  const clockCard = fixture.runtime.cards.create({ mate: "firstmate", title: "Order the card clock", body: "Order the card clock.", state: "held", holder: "firstmate", cardUi: { uiState: {} } });
  let clock = fixture.runtime.cards.get(clockCard.id)!.updatedAt;
  for (let i = 0; i < 40; i++) {
    for (const step of [() => fixture!.runtime.cards.updateUiState(clockCard.id, { tick: i }), () => fixture!.runtime.cards.addEntry(clockCard.id, { by: "captain", kind: "reply", text: `note ${i}` }), () => fixture!.runtime.cards.updateUiState(clockCard.id, { tock: i })]) {
      step();
      const next = fixture.runtime.cards.get(clockCard.id)!.updatedAt;
      assert(next > clock, `The card clock only moves forward across writers (${clock} -> ${next})`);
      clock = next;
    }
  }
  const staleTitle = "Confirm the replaced prompt", staleLabel = "Confirm replaced prompt";
  const staleProgram = (value: string) => `$target = "${value}"\nroot = Col([SegmentedControl($target, ["staging", "production"], true)])`;
  const staleCard = fixture.runtime.cards.create({ mate: "firstmate", title: staleTitle, body: "Confirm the replaced prompt.", state: "held", holder: "captain", cardUi: {
    uiState: {}, openui: choices([staleLabel], staleProgram("staging")),
  } });
  await openDetail(staleTitle, staleLabel);
  await page.eval(`(() => {
    window.nativeFetch ??= window.fetch;
    const send = window.nativeFetch;
    window.heldReads = [];
    window.fetch = (url, init) => {
      const path = new URL(String(url), location.href).pathname, parts = path.split("/");
      const read = (!init || !init.method || init.method === "GET") && (path === "/api/bootstrap" || (parts[2] === "cards" && (parts.length === 4 || (parts.length === 5 && parts[4] === "summary"))));
      return read ? new Promise((resolve) => { window.heldReads.push(() => send(url, init).then(resolve)); }) : send(url, init);
    };
  })()`);
  fixture.runtime.cards.updateCardUi(staleCard.id, { openui: staleProgram("production") });
  await page.clickText("main article button", staleLabel);
  await page.waitForText("no longer active");
  assert.equal(fixture.runtime.cards.listEntries(staleCard.id).some((entry) => entry.kind === "decision"), false, "The stale confirmation was rejected");
  await page.eval(`window.heldReads.splice(0).forEach((release) => release()); window.fetch = window.nativeFetch;`);
  const hydTitle = "Confirm the mixed form", hydLabel = "Confirm mixed form";
  const hydCard = fixture.runtime.cards.create({ mate: "firstmate", title: hydTitle, body: "Confirm the mixed form.", state: "held", holder: "captain", cardUi: {
    uiState: {}, openui: choices([hydLabel], '$note = ""\n$window = "early"\nroot = Col([Input($note, "Enter a note"), SegmentedControl($window, ["early", "late"], true)])'),
  } });
  await openDetail(hydTitle, hydLabel);
  await page.eval(`(() => {
    window.nativeFetch ??= window.fetch;
    const send = window.nativeFetch;
    window.heldReads = [];
    window.bodies = [];
    window.fetch = (url, init) => {
      const path = new URL(String(url), location.href).pathname, parts = path.split("/");
      if (init && init.method === "PATCH" && path.endsWith("/ui-state")) window.bodies.push(JSON.parse(init.body));
      const read = (!init || !init.method || init.method === "GET") && (path === "/api/bootstrap" || (parts[2] === "cards" && (parts.length === 4 || (parts.length === 5 && parts[4] === "summary"))));
      return read ? new Promise((resolve) => { window.heldReads.push(() => send(url, init).then(resolve)); }) : send(url, init);
    };
  })()`);
  await page.fill('main article input[type="text"]', "typed here");
  await page.waitFor(`window.bodies.length >= 1`, "The typed note is saved");
  const typedPatch = await page.eval<Record<string, unknown>>(`window.bodies[0].patch`);
  const noteKey = "$note";
  const typedValue = typedPatch[noteKey];
  const otherValue = typedValue && typeof typedValue === "object" ? { ...(typedValue as object), value: "from the other tab" } : "from the other tab";
  assert.equal((await patchForm(hydCard.id, { [noteKey]: otherValue, $window: "late" }, hydCard.cardUi?.promptId)).status, 200);
  const patchesBeforeRefresh = await page.eval<number>(`window.bodies.length`);
  await Bun.sleep(300);
  await page.eval(`window.heldReads.splice(0).forEach((release) => release())`);
  await Bun.sleep(1500);
  assert.equal(await page.eval<number>(`window.bodies.length`), patchesBeforeRefresh, "Refreshing a tab never saves renderer hydration as an edit");
  assert.equal(fixture.runtime.cards.get(hydCard.id)?.cardUi?.uiState["$window"], "late", "The other tab's bound field survives this tab's refresh");
  await page.eval(`window.fetch = window.nativeFetch;`);
  const longTitle = "Confirm the long question", longLabel = "Confirm long", longTail = "Tail condition: staging only.";
  const longProgram = choices([longLabel], markdownOpenUi(`${"Background detail. ".repeat(150)}${longTail}`));
  const longCard = fixture.runtime.cards.create({ mate: "firstmate", title: longTitle, body: "Confirm the long question.", state: "held", holder: "captain", cardUi: {
    summary: `${"Background detail. ".repeat(150)}${longTail}`,
    uiState: {}, openui: longProgram,
  } });
  assert.equal((await resolveCard(longCard.id, { promptId: longCard.cardUi?.promptId, reply: confirmLabel, context: { choice: "confirm" } })).status, 200);
  await waitUntil(() => modelRequests.some(({ text, firstMate }) => firstMate && text.startsWith(`Captain message from card ${longCard.id} `) && text.includes(longTail)), "The whole displayed question reaches First Mate");
  const uploadTitle = "Confirm the upload target", uploadLabel = "Confirm upload", uploadNote = "Keep this note while the file uploads.";
  const uploadCard = fixture.runtime.cards.create({ mate: "firstmate", title: uploadTitle, body: "Confirm the upload target.", state: "held", holder: "captain", cardUi: targetUi(uploadLabel) });
  await openDetail(uploadTitle, uploadLabel);
  await page.fill('[aria-label="Decision reply"]', uploadNote);
  await planPatches(`(send, url, init) => undefined`);
  await page.eval(`(() => {
    const send = window.fetch;
    window.fetch = (url, init) => String(url).endsWith("/api/attachments") ? new Promise(() => {}) : send(url, init);
    const input = document.querySelector('main article input[type="file"]');
    const data = new DataTransfer();
    data.items.add(new File(["pending"], "pending.txt", { type: "text/plain" }));
    input.files = data.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  })()`);
  await page.waitForText("Uploading");
  await page.clickText("main article button", "Expand");
  await page.waitForSelector('[role="dialog"] [aria-label="Decision reply"]');
  await page.clickText('[role="dialog"] button', uploadLabel);
  await Bun.sleep(800);
  assert.equal(fixture.runtime.cards.listEntries(uploadCard.id).filter((entry) => entry.by === "captain").length, 0, "A confirm made while an upload is pending is not sent");
  assert.equal(await page.eval(`document.querySelector('[role="dialog"] [aria-label="Decision reply"]')?.value`), uploadNote, "The skipped confirm keeps the expanded reply");
  assert.equal(await page.eval(`document.querySelectorAll('[role="dialog"]').length`), 1, "The skipped confirm keeps the expanded visual open");
  await page.clickSelector('[role="dialog"] button[aria-label="Close"]');
  const noteTitle = "Confirm the archive target", noteLabel = "Confirm archive", cardNote = "Only if the backup is verified.", modalNote = `${cardNote} Page Dana first.`;
  const noteCard = fixture.runtime.cards.create({ mate: "firstmate", title: noteTitle, body: "Confirm the archive target.", state: "held", holder: "captain", cardUi: targetUi(noteLabel) });
  await openDetail(noteTitle, noteLabel);
  await page.fill('[aria-label="Decision reply"]', cardNote);
  await page.clickText("main article button", "Expand");
  await page.waitForSelector('[role="dialog"] [aria-label="Decision reply"]');
  assert.equal(await page.eval(`document.querySelector('[role="dialog"] [aria-label="Decision reply"]').value`), cardNote, "The expanded visual shows the same decision reply as the card");
  await page.fill('[role="dialog"] [aria-label="Decision reply"]', modalNote);
  await page.clickText('[role="dialog"] button', noteLabel);
  await waitUntil(() => modelRequests.some(({ text, firstMate }) => firstMate && text.startsWith(`Captain message from card ${noteCard.id} `) && text.endsWith(modalNote)), "The card and the expanded visual share one decision reply");
  const oldPrompt = newVisual.cardUi?.promptId;
  assert.equal((await patchForm(detailCard.id, { note: "already-consumed" }, oldPrompt)).status, 400);
  const staleReply = { promptId: oldPrompt, reply: "Do not forward this stale answer." };
  assert.equal((await resolveCard(detailCard.id, staleReply)).status, 400);
  fixture.runtime.cards.updateUiState(detailCard.id, { leftover: "old-prompt-value" });
  const replacement = fixture.runtime.cards.hold(detailCard.id, "captain", { by: "firstmate" })!;
  assert.notEqual(replacement.cardUi?.promptId, oldPrompt);
  assert.deepEqual(replacement.cardUi?.uiState, {}, "A replacement prompt starts without the previous prompt's form values");
  assert.equal((await resolveCard(detailCard.id, staleReply)).status, 400);
  assert.equal((await resolveCard(detailCard.id, { ...staleReply, promptId: undefined })).status, 400);
  assert.equal(fixture.runtime.cards.get(detailCard.id)?.holder, "captain");
  assert.equal(fixture.runtime.cards.listEntries(detailCard.id).filter((entry) => entry.by === "captain").length, 1);

  const todo = fixture.runtime.cards.create({ mate: "firstmate", title: "Review the release notes", body: "Check the changes.", state: "held", holder: "captain",
    cardUi: { uiState: {}, openui: 'root = Col([Markdown("Read the release notes")])' } });
  for (const actionId of ["approve", "decline"]) assert.equal((await resolveCard(todo.id, { actionId })).status, 400);
  assert.equal(fixture.runtime.cards.get(todo.id)?.holder, "captain", "A plain to-do does not accept default decision buttons");
  assert(!fixture.runtime.cards.listEntries(todo.id).some((entry) => entry.kind === "decision"));
  const todoAnswer = "The release notes are ready for review.";
  for (const route of ["reply", "messages"]) {
    const comment: Response = await fetch(`${fixture.url}/api/cards/${todo.id}/${route}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: `Ordinary comment via ${route}.` }),
    });
    assert.equal(comment.status, route === "reply" ? 200 : 400, "A comment is accepted but an ordinary card message cannot bypass a pending decision");
    assert.equal(fixture.runtime.cards.get(todo.id)?.holder, "captain");
  }
  assert.deepEqual(fixture.runtime.cards.listEntries(todo.id).filter((entry) => entry.by === "captain").map((entry) => entry.kind), ["reply"]);
  assert.equal((await resolveCard(todo.id, { reply: todoAnswer })).status, 200);
  await waitUntil(() => modelRequests.some(({ text, firstMate }) => firstMate && text.startsWith(`Captain message from card ${todo.id} `) && text.endsWith(todoAnswer) && text.includes("Read the release notes")), "First Mate receives the standalone to-do reply with its displayed checklist");

  const blockedOrdinary = fixture.runtime.cards.create({ mate: "firstmate", title: "Select a maintenance window", body: "Choose when to pause traffic.", state: "held", holder: "captain",
    cardUi: { uiState: {}, openui: choices(["Pause at midnight"], 'root = Col([Markdown("Choose when to pause traffic.")])') } });
  const blockedComment = fixture.runtime.cards.create({ mate: "firstmate", title: "Discuss maintenance coverage", body: "Leave a comment for First Mate.", state: "held", holder: "firstmate" });
  const blockedSource = fixture.runtime.cards.create({ mate: "firstmate", title: `${dependencyTitle} during a chat outage`, body: "Select a region without a writable chat transcript.", state: "held", holder: "captain" });
  const blockedDependent = fixture.runtime.cards.create({ mate: "ops", title: "Rollout waiting during a chat outage", body: "Deploy after approval.", needs: [blockedSource.id] });
  await waitUntil(() => [detailCard.id, todo.id].every((id) => {
    const row = fixture!.runtime.getChatHistory("firstmate").find((m) => m.cardReply?.id === id);
    return row && !row.awaitingReply;
  }), "detail answer and to-do reply are acknowledged");
  const providerCard = fixture.runtime.cards.create({ mate: "firstmate", title: providerTitle, body: "Choose a route.", state: "held", holder: "captain" });
  assert.equal((await resolveCard(providerCard.id, { reply: providerAnswer })).status, 200);
  const providerEntry = fixture.runtime.cards.listEntries(providerCard.id).find((e) => e.kind === "decision")!;
  const providerInputId = `captain-${providerEntry.id}`;
  await waitUntil(() => fixture!.runtime.getChatHistory("firstmate").some((m) => m.role === "system" && m.text === "Mate reply not delivered (model_error)."), "provider rejected the submitted decision");
  assert(fixture.runtime.getChatHistory("firstmate").find((m) => m.id === providerInputId)?.awaitingReply, "An HTTP 401 before model work leaves the accepted decision pending for restart");
  const stopRetryCard = fixture.runtime.cards.create({ mate: "firstmate", title: stopRetryTitle, body: "Choose a route.", state: "held", holder: "captain" });
  assert.equal((await resolveCard(stopRetryCard.id, { reply: "Keep the retried route" })).status, 200);
  const stopRetryInputId = `captain-${fixture.runtime.cards.listEntries(stopRetryCard.id).find((e) => e.kind === "decision")!.id}`;
  await waitUntil(() => fixture!.runtime.getChatHistory("firstmate").filter((m) => m.role === "system" && m.text === "Mate reply not delivered (model_error).").length >= 2, "provider rejected the second submitted decision");
  const uncertainCard = fixture.runtime.cards.create({ mate: "firstmate", title: uncertainTitle, body: "Check the existing work.", state: "held", holder: "captain" });
  assert.equal((await resolveCard(uncertainCard.id, { reply: "Keep the work on file" })).status, 200);
  const uncertainEntry = fixture.runtime.cards.listEntries(uncertainCard.id).find((e) => e.kind === "decision")!;
  const uncertainInputId = `captain-${uncertainEntry.id}`;
  await waitUntil(() => fixture!.runtime.getChatHistory("firstmate").some((m) => m.id === `${uncertainInputId}-a` && m.role === "assistant" && chatCopyText(m) === uncertainAck), "provider failure after real tool work gets a visible acknowledgement without replaying the decision");
  assert(!fixture.runtime.getChatHistory("firstmate").find((m) => m.id === uncertainInputId)?.awaitingReply, "The acknowledged decision is no longer pending");
  assert(!fixture.runtime.getChatHistory("firstmate").some((m) => m.id === `${uncertainInputId}-a` && m.text.startsWith("Mate reply not delivered")), "The provider failure is not the final visible outcome");
  const stopCard = fixture.runtime.cards.create({ mate: "firstmate", title: stopAckTitle, body: "Stop the acknowledgement.", state: "held", holder: "captain" });
  entered = Promise.withResolvers<void>(); release = Promise.withResolvers<void>();
  stopAckPhase = "block";
  assert.equal((await resolveCard(stopCard.id, { reply: "Keep the stopped work on file" })).status, 200);
  const stopEntry = fixture.runtime.cards.listEntries(stopCard.id).find((e) => e.kind === "decision")!;
  const stopInputId = `captain-${stopEntry.id}`;
  await entered.promise;
  await fixture.runtime.stopChat("firstmate");
  release.resolve();
  await waitUntil(() => fixture!.runtime.getChatHistory("firstmate").some((m) => m.role === "system" && m.text.includes("Card acknowledgement stopped")), "Stop ends the acknowledgement-only turn");
  assert(fixture.runtime.getChatHistory("firstmate").find((m) => m.id === stopInputId)?.awaitingReply, "A stopped acknowledgement leaves the decision pending");
  assert(!fixture.runtime.getChatHistory("firstmate").some((m) => m.id === `${stopInputId}-a`), "A stopped acknowledgement is not recorded as a completed acknowledgement");
  stopAckPhase = "answer";
  const stopOrigCard = fixture.runtime.cards.create({ mate: "firstmate", title: stopOrigTitle, body: "Stop the original decision.", state: "held", holder: "captain" });
  entered = Promise.withResolvers<void>(); release = Promise.withResolvers<void>();
  assert.equal((await resolveCard(stopOrigCard.id, { reply: "Keep the original stopped work on file" })).status, 200);
  const stopOrigInputId = `captain-${fixture.runtime.cards.listEntries(stopOrigCard.id).find((e) => e.kind === "decision")!.id}`;
  await entered.promise;
  await fixture.runtime.stopChat("firstmate");
  release.resolve();
  await waitUntil(() => fixture!.runtime.getChatHistory("firstmate").some((m) => m.role === "system" && m.text.includes("Card acknowledgement stopped") && m.ts > (fixture!.runtime.getChatHistory("firstmate").find((row) => row.id === stopOrigInputId)?.ts ?? Infinity)), "Stopping the original decision turn ends it");
  assert(fixture.runtime.getChatHistory("firstmate").find((m) => m.id === stopOrigInputId)?.awaitingReply, "A stopped original decision leaves only its acknowledgement pending");
  assert(!fixture.runtime.getChatHistory("firstmate").some((m) => m.id === `${stopOrigInputId}-a`), "A stopped original decision is not recorded as acknowledged");
  await fixture.runtime.sendChatMessage("firstmate", unrelatedChat);
  await waitUntil(() => fixture!.runtime.getChatHistory("firstmate").some((m) => m.role === "assistant" && chatCopyText(m) === unrelatedReply), "An unrelated chat turn completes while the acknowledgement is pending");
  const chatBeforeOutage = readFileSync(chatFile, "utf8");
  mkdirSync(chatTempPath);
  try {
    const commentResponse = await fetch(`${fixture.url}/api/cards/${blockedComment.id}/reply`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: "Keep a backup on call." }),
    });
    assert.equal(commentResponse.status, 200, "An ordinary comment is accepted once its durable record is committed");
    assert(!fixture.runtime.getChatHistory("firstmate").some((m) => m.cardReply?.id === blockedComment.id), "A comment that cannot be saved to chat never appears in live chat");
    assert(fixture.runtime.cards.pendingCaptainDecisions().some((entry) => entry.cardId === blockedComment.id), "The accepted comment waits in the durable handoff queue");
    assert.equal((await resolveCard(blockedOrdinary.id, { reply: "Pause at midnight", context: { choice: "midnight" } })).status, 200);
    assert.equal(fixture.runtime.cards.get(blockedOrdinary.id)?.holder, "firstmate");
    assert.equal((await resolveCard(blockedSource.id, { reply: "Approve", context: { choice: "approve" } })).status, 200);
    assert.equal((await resolveCard(blockedSource.id, { reply: "Approve", context: { choice: "approve" } })).status, 400);
    assert.equal(fixture.runtime.cards.get(blockedSource.id)?.holder, "firstmate");
    assert.equal(fixture.runtime.cards.get(blockedDependent.id)?.state, "waiting");
    assert.deepEqual(fixture.runtime.cards.listEntries(blockedSource.id).filter((e) => e.kind === "decision").map((e) => e.text), ["Approve"]);
    assert(!fixture.runtime.cards.listEntries(blockedDependent.id).some((e) => e.by === "captain"));
    assert.equal(readFileSync(chatFile, "utf8"), chatBeforeOutage);
    for (const id of [blockedOrdinary.id, blockedSource.id]) {
      assert(!fixture.runtime.getChatHistory("firstmate").some((m) => m.cardReply?.id === id), "An unsaved bubble never enters live history");
      assert(!fixture.runtime.bus.recent().some((e) => e.type === "chat.message" && (e.data["message"] as ChatMessage | undefined)?.cardReply?.id === id), "An unsaved bubble is never broadcast");
    }
    assert(fixture.runtime.bus.recent().some((e) => e.type === "chat.card_reply_error" && e.data["cardId"] === blockedComment.id), "The oldest unsaved reply reports its failed delivery; newer ones wait behind it");
    fixture.runtime.cards.hold(blockedOrdinary.id, "captain", { by: "firstmate", title: "Choose the replacement maintenance question", cardUi: { summary: "Replacement: choose the production freeze window.", uiState: {} } });
    await fixture.close();
    fixture = undefined;
  } finally { rmdirSync(chatTempPath); }
  fixture = await start(false);
  const unavailable = fixture.runtime.cards.create({ mate: "firstmate", title: "Choose a maintenance target", body: "Apply the choice when model access returns.", state: "held", holder: "captain",
    cardUi: { uiState: { target: "staging", includeBackup: true }, openui: choices(["Continue"]) } });
  const twinTitle = "Choose between identical buttons";
  const twin = fixture.runtime.cards.create({ mate: "firstmate", title: twinTitle, body: "Pick the production target.", state: "held", holder: "captain",
    cardUi: { uiState: {}, openui: 'root = Col([Button("Continue", @ToAssistant("Continue", {choice: "choose-staging"})), Button("Continue", @ToAssistant("Continue", {choice: "choose-prod"}))])' } });
  await page.goto(fixture.url);
  await page.clickText(nav, "Inbox");
  await page.clickText("main article h3", twinTitle);
  await page.eval(`(() => {
    const article = document.querySelector('[role="dialog"]');
    [...article.querySelectorAll('button')].filter((b) => b.textContent.trim() === 'Continue')[1].click();
  })()`);
  await waitUntil(() => fixture!.runtime.cards.listEntries(twin.id).some((e) => e.kind === "decision"), "the second identical button records a decision");
  assert.deepEqual((fixture.runtime.cards.listEntries(twin.id).find((e) => e.kind === "decision")?.meta as { context?: unknown } | undefined)?.context, { choice: "choose-prod" }, "Clicking the second of two identically labeled buttons submits that button's own action context");
  const form = new FormData();
  form.set("file", new File(["Release policy"], "release-policy.txt", { type: "text/plain" }));
  const uploaded = await fetch(`${fixture.url}/api/attachments`, { method: "POST", headers: { Origin: fixture.url }, body: form });
  assert.equal(uploaded.status, 201);
  const attachment = await uploaded.json() as { id: string };
  assert.equal((await resolveCard(unavailable.id, { reply: "Continue", context: { choice: "choose-prod" }, uiState: { target: "production" }, attachments: [attachment.id] })).status, 200);
  await waitUntil(() => fixture!.runtime.bus.recent().some((e) => e.type === "chat.card_reply_error" && e.data["cardId"] === unavailable.id && String(e.data["reason"]).includes("No authenticated LLM")), "model unavailable after decision acceptance");
  const unavailableRow = fixture.runtime.getChatHistory("firstmate").find((m) => m.cardReply?.id === unavailable.id);
  assert(unavailableRow?.awaitingReply, "A chat row is saved even though no input reached First Mate");
  const recoveredAnswers = [blockedOrdinary.id, blockedSource.id, unavailable.id, twin.id, stopCard.id, stopOrigCard.id].map((cardId) => {
    const decision = fixture!.runtime.cards.listEntries(cardId).find((e) => e.kind === "decision")!;
    return { cardId, id: `captain-${decision.id}` };
  });
  await fixture.close();
  const chatBeforeRestart = JSON.parse(readFileSync(chatFile, "utf8")) as ChatMessage[];
  writeFileSync(chatFile, JSON.stringify(chatBeforeRestart.map((message) => message.id === stopInputId ? { ...message, awaitingReply: stopInputId } : message)));
  rejectDecision = false;
  stopRetryHold = true;
  entered = Promise.withResolvers<void>(); release = Promise.withResolvers<void>();
  fixture = await start();
  await entered.promise;
  await fixture.runtime.stopChat("firstmate");
  release.resolve();
  stopRetryHold = false;
  await waitUntil(() => fixture!.runtime.getChatHistory("firstmate").find((m) => m.id === stopRetryInputId)?.awaitingReply?.startsWith(`${stopRetryInputId}-ack-retry-`) === true, "A stop during a fresh decision retry leaves only the acknowledgement pending");
  await Bun.sleep(500);
  assert.equal(stopRetryAckRequests, 0, "A stopped retry does not immediately launch its acknowledgement");
  assert.equal(modelRequests.filter(({ text, firstMate }) => firstMate && text.startsWith("Captain message from card ") && text.includes(stopRetryTitle)).length, 2, "The stopped decision is not submitted again");
  await waitUntil(() => fixture!.runtime.getChatHistory("firstmate").some((m) => m.id === `${providerInputId}-a` && chatCopyText(m) === providerAck), "provider-rejected decision reaches First Mate after model access returns");
  for (const { cardId, id } of recoveredAnswers) {
    await waitUntil(() => {
      const chat = fixture!.runtime.getChatHistory("firstmate");
      return chat.some((message) => message.id === id && !message.awaitingReply)
        && chat.some((message) => message.id === `${id}-a` && message.role === "assistant");
    }, `missing decision ${cardId} reaches First Mate and gets a visible acknowledgement after restart`);
  }
  assert(fixture.runtime.getChatHistory("firstmate").some((m) => m.id === `${recoveredAnswers.find((answer) => answer.cardId === stopOrigCard.id)!.id}-a` && chatCopyText(m) === stopOrigAck), "The restarted acknowledgement is bound to the stopped decision");
  assert(!fixture.runtime.getChatHistory("firstmate").some((m) => m.id === `${recoveredAnswers.find((answer) => answer.cardId === stopCard.id)!.id}-a` && chatCopyText(m) === stopOrigAck), "The other pending acknowledgement is not answered with the wrong decision's reply");
  assert.equal(modelRequests.filter(({ text, firstMate }) => firstMate && text.startsWith("Captain message from card ") && text.includes(stopOrigTitle)).length, 1, "The stopped decision is never replayed");
  const recoveredTitle = fixture.runtime.getChatHistory("firstmate").find((m) => m.cardReply?.id === blockedOrdinary.id)?.cardReply?.title;
  assert.equal(recoveredTitle, "Select a maintenance window");
  assert(modelRequests.some(({ text, firstMate }) => firstMate && text.startsWith(`Captain message from card ${blockedOrdinary.id} (Select a maintenance window).`) && text.includes('Question shown to the captain: "Choose when to pause traffic.\\nPause at midnight"') && !text.includes("production freeze window")), "A recovered answer carries the question that was displayed, not the replacement");
  assert(optchatVerbatimEntries(fixture.runtime, "firstmate").some((entry) => entry.endsWith(`From card ${blockedOrdinary.id} · Select a maintenance window\nPause at midnight`)));
  assert.equal((await resolveCard(blockedOrdinary.id, { reply: "Pause at midnight", context: { choice: "midnight" }, promptId: blockedOrdinary.cardUi?.promptId })).status, 400);
  assert.deepEqual(fixture.runtime.cards.listEntries(blockedOrdinary.id).filter((e) => e.kind === "decision").map((e) => e.text), ["Pause at midnight"], "Retry after chat recovery does not accept the decision twice");
  const delivered = modelRequests.find(({ text, firstMate }) => firstMate && text.startsWith(`Captain message from card ${unavailable.id} `))?.text;
  assert.match(delivered ?? "", /release-policy\.txt/u, "A decision attachment reaches First Mate after recovery");
  assert.match(delivered ?? "", /Action context: \{"choice":"choose-prod"\}/u, "The submitted action context reaches First Mate after recovery");
  assert.match(modelRequests.find(({ text, firstMate }) => firstMate && text.startsWith(`Captain message from card ${twin.id} `))?.text ?? "", /Action context: \{"choice":"choose-prod"\}/u, "The clicked identical button's action context reaches First Mate");
  assert.match(delivered ?? "", /Interactive state: \{"target":"production","includeBackup":true\}/u, "Effective form state merges the saved selection and the submitted patch");

  const visual = fixture.runtime.cards.create({ mate: "firstmate", state: "held", holder: "captain", title: "Preview rollout chart", body: "Revise the chart.", cardUi: { uiState: {} } });
  assert.equal((await patchForm(visual.id, { legend: "small" }, visual.cardUi?.promptId)).status, 200, "The active card can save form state");
  renameSync(optchatLog, `${optchatLog}.bak`);
  mkdirSync(optchatLog);
  try {
    assert.equal((await resolveCard(visual.id, { mode: "iterate", reply: feedbackText, uiState: { legend: "large" } })).status, 200);
    assert.deepEqual(fixture.runtime.cards.get(visual.id)?.cardUi?.uiState, { legend: "large" });
    assert.deepEqual(fixture.runtime.cards.listEntries(visual.id).filter((e) => e.kind === "reply").map((e) => e.text.split("\n").at(-1)), [feedbackText]);
    assert(fixture.runtime.bus.recent().some((e) => e.type === "chat.archive_error" && e.data["mateId"] === "firstmate"));
    assert.equal(fixture.runtime.cards.get(visual.id)?.holder, "captain", "Visual feedback does not consume the captain hold");
    await waitUntil(() => fixture!.runtime.getChatHistory("firstmate").some((m) => chatCopyText(m) === feedbackAck), "visual feedback reaches First Mate during archive outage");
  } finally {
    rmdirSync(optchatLog);
    renameSync(`${optchatLog}.bak`, optchatLog);
  }
  await fixture.close();
  fixture = undefined;

  assert.equal(modelRequests.filter(({ text, firstMate }) => firstMate && isExportDecisionPrompt(text)).length, 1, "First Mate received the original export choice once before retention");
  const retentionChat = JSON.parse(readFileSync(chatFile, "utf8")) as ChatMessage[];
  const exportAckId = retentionChat.find((m) => m.role === "assistant" && chatCopyText(m) === exportAck)?.id;
  assert(exportAckId, "The original export acknowledgement is saved before the retention scenario");
  const laterMessages: ChatMessage[] = Array.from({ length: 300 }, (_, i) => ({
    id: `retention-${i}`, mateId: "firstmate", role: "user", text: `Later chat message ${i + 1}`, ts: Date.now() + i,
  }));
  writeFileSync(chatFile, JSON.stringify([
    ...retentionChat.map((m) => m.id === exportBubble.id ? { ...m, awaitingReply: m.id } : m), ...laterMessages,
  ]));
  mkdirSync(chatTempPath);
  try { fixture = await start(); }
  finally { rmdirSync(chatTempPath); }
  assert.equal(fixture.runtime.getChatHistory("firstmate").find((m) => m.id === exportBubble.id)?.awaitingReply, exportBubble.id, "The startup outage leaves acknowledgement cleanup pending");
  const retentionCard = fixture.runtime.cards.create({ mate: "firstmate", title: "Confirm another rollout region", body: "Record one more decision.", state: "held", holder: "captain" });
  fixture.runtime.cards.create({ mate: "ops", title: dependentTitle, body: "Wait for the decision.", needs: [retentionCard.id] });
  entered = Promise.withResolvers<void>(); release = Promise.withResolvers<void>();
  assert.equal((await resolveCard(retentionCard.id, { reply: "Approve", context: { choice: "approve" } })).status, 200);
  await entered.promise;
  const afterChurn = JSON.parse(readFileSync(chatFile, "utf8")) as ChatMessage[];
  assert.equal(afterChurn.at(-1)?.cardReply?.id, retentionCard.id, "Resolving a decision appends a new chat row");
  assert.equal(afterChurn.filter((m) => m.id.startsWith("retention-")).length, 298, "The append applies the normal retention limit");
  assert.equal(afterChurn.find((m) => m.id === exportBubble.id)?.awaitingReply, exportBubble.id);
  assert.deepEqual(afterChurn.filter((m) => chatCopyText(m) === exportAck).map((m) => m.id), [exportAckId], "Retention keeps the original acknowledgement while cleanup is pending");
  release.resolve();
  await waitUntil(() => fixture!.runtime.getChatHistory("firstmate").some((m) => m.role === "assistant" && chatCopyText(m) === "Kept the decision on file."), "retention card acknowledgement");
  await fixture.close();
  fixture = undefined;
  fixture = await start();
  const reopenedChat = await (await fetch(`${fixture.url}/api/chats/firstmate?limit=0`)).json() as { messages: ChatMessage[] };
  assert(reopenedChat.messages.some((m) => m.id === exportBubble.id && !m.awaitingReply), "Restart clears the pending marker using the retained acknowledgement");
  assert.deepEqual(reopenedChat.messages.filter((m) => chatCopyText(m) === exportAck).map((m) => m.id), [exportAckId], "Restart serves the same acknowledgement exactly once");
  assert(!reopenedChat.messages.some((m) => m.id === `${exportBubble.id}-resume`), "The acknowledged decision gets no restart notice");
  const followUp = await fetch(`${fixture.url}/api/chats/firstmate/messages`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: retentionFollowUp, whenBusy: "followUp" }),
  });
  assert.equal(followUp.status, 200, await followUp.text());
  await waitUntil(() => fixture!.runtime.getChatHistory("firstmate").some((m) => m.role === "assistant" && chatCopyText(m) === retentionFollowUpReply), "First Mate follow-up after the retention restart");
  const retentionDecision = fixture.runtime.cards.listEntries(retentionCard.id).find((entry) => entry.kind === "decision")!;
  const conversationId = (JSON.parse(readFileSync(join(home, "harness", "conversations.json"), "utf8")) as Record<string, ConversationId>)["firstmate"]!;
  const storage = await openNodeSqliteStorage(join(home, "harness", "durable.db"));
  try {
    const submissions = await storage.scanSubmissions({ conversationId }, 1000, undefined, BACKGROUND_CONTEXT);
    assert.equal(submissions.next, undefined, "The fixture fits in one page of durable submissions");
    const inputs: { requestId?: string; text?: string; status: string }[] = [];
    for (const submission of submissions.items) {
      if (submission.type !== "input" || submission.entry === undefined) continue;
      const record = await storage.entry(conversationId, submission.entry, BACKGROUND_CONTEXT);
      const message = record?.entry.model?.find((m) => m.role === "user");
      const text = typeof message?.content === "string" ? message.content : message?.content.map((block) => block.type === "text" ? block.text : "").join("");
      inputs.push({ requestId: submission.requestId, text, status: submission.status });
    }
    assert.deepEqual(inputs.filter(({ text }) => text?.startsWith(`Captain message from card ${providerCard.id} (`)).map(({ status }) => status), ["unanswered", "done"], "Only the rejected input and one successful recovery are admitted");
    assert.deepEqual(inputs.filter(({ text }) => text?.startsWith(`Captain message from card ${uncertainCard.id} (`)).map(({ requestId, status }) => ({ requestId, status })), [{ requestId: uncertainInputId, status: "unanswered" }], "A decision with durable tool work is never submitted again");
    for (const { cardId, id } of [{ cardId: exportCard.id, id: exportBubble.id }, ...recoveredAnswers, { cardId: retentionCard.id, id: `captain-${retentionDecision.id}` }]) {
      assert.deepEqual(inputs.filter(({ text }) => text?.startsWith(`Captain message from card ${cardId} (`)).map(({ requestId }) => requestId), [id], "Exactly one durable First Mate input carries the accepted decision across restarts");
    }
  } finally { await storage.close(BACKGROUND_CONTEXT); }
  const afterFollowUp = await (await fetch(`${fixture.url}/api/chats/firstmate?limit=0`)).json() as { messages: ChatMessage[] };
  const savedIds = new Set(afterChurn.map((m) => m.id));
  assert.deepEqual(afterFollowUp.messages.filter((m) => m.role === "assistant" && !savedIds.has(m.id)).map((m) => chatCopyText(m)), ["Kept the decision on file.", retentionFollowUpReply], "Only the new decision and follow-up add assistant rows");
  assert(!fixture.runtime.bus.recent().some((event) => event.type === "chat.message" && (event.data["message"] as ChatMessage | undefined)?.id === exportAckId), "Recovery does not republish the original acknowledgement");
  const strandedCard = fixture.runtime.cards.create({ mate: "firstmate", state: "held", holder: "captain", title: "Revise the legend again", body: "Tighten the legend.", cardUi: { uiState: {} } });
  const strandedText = "Tighten the legend once more", strandedClient = "0123456789abcdef0123456789abcdee";
  const strandedReplies = (cardId: string) => fixture!.runtime.cards.listEntries(cardId).filter((e) => e.by === "captain" && e.kind === "reply");
  const reachedFirstMate = (cardId: string, text: string) => modelRequests.some((r) => r.firstMate && r.text.startsWith(`Captain message from card ${cardId} `) && r.text.includes(text));
  mkdirSync(chatTempPath);
  try {
    for (let attempt = 0; attempt < 2; attempt++) assert.equal((await resolveCard(strandedCard.id, { mode: "iterate", reply: strandedText, clientId: strandedClient })).status, 200, "Feedback is accepted once its record is committed");
    assert.equal(strandedReplies(strandedCard.id).length, 1, "A repeated client ID records the feedback once");
    assert(!reachedFirstMate(strandedCard.id, strandedText), "Feedback waits while chat cannot be written");
  } finally { rmdirSync(chatTempPath); }
  await waitUntil(() => reachedFirstMate(strandedCard.id, strandedText), "Committed feedback is handed to First Mate once chat is writable again, without another submit");
  assert.equal(strandedReplies(strandedCard.id).length, 1, "The retried feedback is still recorded once");
  assert.equal(fixture.runtime.cards.get(strandedCard.id)?.holder, "captain");

  const orderFirst = fixture.runtime.cards.create({ mate: "firstmate", state: "held", holder: "captain", title: "Change the target first", body: "Revise the target.", cardUi: { uiState: {} } });
  const orderSecond = fixture.runtime.cards.create({ mate: "firstmate", state: "held", holder: "captain", title: "Approve the target second", body: "Approve the target.", cardUi: { uiState: {} } });
  const orderFeedback = "Change the target to staging", orderDecision = "Approve the target now";
  mkdirSync(chatTempPath);
  try {
    assert.equal((await resolveCard(orderFirst.id, { mode: "iterate", reply: orderFeedback })).status, 200);
  } finally { rmdirSync(chatTempPath); }
  assert.equal((await resolveCard(orderSecond.id, { reply: orderDecision })).status, 200);
  await waitUntil(() => reachedFirstMate(orderFirst.id, orderFeedback) && reachedFirstMate(orderSecond.id, orderDecision), "Both card replies reach First Mate");
  const orderIndex = (cardId: string) => modelRequests.findIndex((r) => r.firstMate && r.text.startsWith(`Captain message from card ${cardId} `));
  assert(orderIndex(orderFirst.id) < orderIndex(orderSecond.id), "Older committed feedback reaches First Mate before a newer decision");

  const renameCard = fixture.runtime.cards.create({ mate: "firstmate", state: "held", holder: "captain", title: "Original legend title", body: "Tighten the legend.", cardUi: { uiState: {} } });
  const renameText = "Tighten the legend before the rename";
  mkdirSync(chatTempPath);
  try {
    assert.equal((await resolveCard(renameCard.id, { mode: "iterate", reply: renameText })).status, 200);
  } finally { rmdirSync(chatTempPath); }
  fixture.runtime.cards.updateCard(renameCard.id, { title: "Replacement legend title" });
  await waitUntil(() => reachedFirstMate(renameCard.id, renameText), "Delayed feedback reaches First Mate");
  assert(modelRequests.find((r) => r.firstMate && r.text.startsWith(`Captain message from card ${renameCard.id} `))!.text.startsWith(`Captain message from card ${renameCard.id} (Original legend title)`), "Delayed feedback keeps the title the captain saw");

  const backlogCard = fixture.runtime.cards.create({ mate: "firstmate", state: "held", holder: "captain", title: "Backlog legend", body: "Tighten the legend.", cardUi: { uiState: {} } });
  const mateHeldCard = fixture.runtime.cards.create({ mate: "firstmate", state: "held", holder: "firstmate", title: "Mate held legend", body: "Waiting on First Mate." });
  const backlogText = "Backlog feedback goes first", ordinaryText = "Ordinary reply goes second";
  mkdirSync(chatTempPath);
  try {
    assert.equal((await resolveCard(backlogCard.id, { mode: "iterate", reply: backlogText })).status, 200);
    const rejected = await fetch(`${fixture.url}/api/cards/${mateHeldCard.id}/reply`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: ordinaryText }) });
    assert.equal(rejected.status, 200, "A reply behind committed feedback is accepted into the same durable queue");
    assert.equal(strandedReplies(mateHeldCard.id).length, 1, "The accepted reply is recorded once");
  } finally { rmdirSync(chatTempPath); }
  await waitUntil(() => reachedFirstMate(backlogCard.id, backlogText) && reachedFirstMate(mateHeldCard.id, ordinaryText), "Backlog feedback and the ordinary reply reach First Mate");
  assert(orderIndex(backlogCard.id) < orderIndex(mateHeldCard.id), "An ordinary card reply never overtakes committed feedback");

  const solo = fixture.runtime.cards.create({ mate: "firstmate", state: "held", holder: "firstmate", title: "Solo legend", body: "Waiting on First Mate." });
  const soloText = "Reply during an outage with nothing queued", soloClient = "0123456789abcdef0123456789abcdef";
  mkdirSync(chatTempPath);
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const soloResponse: Response = await fetch(`${fixture.url}/api/cards/${solo.id}/messages`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: soloText, clientId: soloClient }) });
      assert.equal(soloResponse.status, 200, "A reply with an empty backlog is accepted during a chat outage, and so is the identical retry");
    }
    assert.equal(strandedReplies(solo.id).length, 1, "The same client ID is recorded once");
    const receipt = await (await fetch(`${fixture.url}/api/cards/${solo.id}/messages/receipt/${soloClient}`)).json() as { stored: boolean };
    assert.equal(receipt.stored, true, "The receipt confirms only a reply that will be delivered");
    assert(!reachedFirstMate(solo.id, soloText));
  } finally { rmdirSync(chatTempPath); }
  await waitUntil(() => reachedFirstMate(solo.id, soloText), "The accepted reply reaches First Mate once chat is writable");
  assert.equal(strandedReplies(solo.id).length, 1);
  await Bun.sleep(300);
  assert.equal(modelRequests.filter((r) => r.firstMate && r.text.startsWith(`Captain message from card ${solo.id} `)).length, 1, "The retried reply is delivered once");

  const transition = fixture.runtime.cards.create({ mate: "firstmate", state: "held", holder: "firstmate", title: "Transition legend", body: "Waiting on First Mate." });
  const transitionClient = "0123456789abcdef0123456789abcddd";
  const sendTransition = () => fetch(`${fixture!.url}/api/cards/${transition.id}/messages`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: "Reply before the card moves", clientId: transitionClient }) });
  assert.equal((await sendTransition()).status, 200);
  fixture.runtime.cards.hold(transition.id, "captain", { by: "firstmate", cardUi: { uiState: {} } });
  assert.equal((await sendTransition()).status, 200, "A retried reply is recognized after the card moves to the captain");
  assert.equal(strandedReplies(transition.id).length, 1, "The retry after a state change adds no second entry");

  const scrubValue = "scrub-me-value-4f9c2a71";
  fixture.runtime.secretStore.set("global", "SCRUB_E2E", scrubValue);
  const scrubCard = fixture.runtime.cards.create({ mate: "firstmate", state: "held", holder: "firstmate", title: "Scrub legend", body: "Waiting on First Mate." });
  mkdirSync(chatTempPath);
  try {
    const legacy = await fetch(`${fixture.url}/api/cards/${scrubCard.id}/reply`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: `The token is ${scrubValue}` }) });
    assert.equal(legacy.status, 200);
  } finally { rmdirSync(chatTempPath); }
  await waitUntil(() => modelRequests.some((r) => r.firstMate && r.text.startsWith(`Captain message from card ${scrubCard.id} `)), "The recovered reply reaches First Mate");
  assert(!modelRequests.some((r) => r.text.includes(scrubValue)), "A recovered ordinary reply never sends a known secret to the model");
  assert(!readFileSync(chatFile, "utf8").includes(scrubValue), "A recovered ordinary reply never writes a known secret to the chat log");

  const restartCard = fixture.runtime.cards.create({ mate: "firstmate", state: "held", holder: "captain", title: "Revise the legend after restart", body: "Tighten the legend.", cardUi: { uiState: { legend: "small" } } });
  const restartText = "Tighten the legend after the restart", restartState = { legend: "large" };
  mkdirSync(chatTempPath);
  try {
    assert.equal((await resolveCard(restartCard.id, { mode: "iterate", reply: restartText, context: { choice: "tighten" }, uiState: restartState })).status, 200);
  } finally { rmdirSync(chatTempPath); }
  assert(!reachedFirstMate(restartCard.id, restartText));
  await fixture.close();
  fixture = await start();
  await waitUntil(() => reachedFirstMate(restartCard.id, restartText), "Committed feedback is replayed after a restart");
  const replayed = modelRequests.find((r) => r.firstMate && r.text.startsWith(`Captain message from card ${restartCard.id} `))!.text;
  assert.match(replayed, /Action context: \{"choice":"tighten"\}/u, "Replayed feedback keeps its action context");
  assert.match(replayed, /Interactive state: \{"legend":"large"\}/u, "Replayed feedback keeps its form snapshot");
  assert.equal(strandedReplies(restartCard.id).length, 1);
  console.log("PASS: Card captions, explicit First Mate routing, visual feedback, archive recovery, and restart acknowledgements.");
} finally {
  releaseExportAck.resolve();
  gate.stop(true);
  await page?.close();
  await fixture?.close();
  rmSync(home, { recursive: true, force: true });
}
