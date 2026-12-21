import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { chromium } from "playwright";
import { createFleetInstance } from "../src/cli.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { findChromeBinary } from "./cdp.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

const home = mkdtempSync(join(tmpdir(), "fleet-card-qa-"));
const planTitle = "First Mate turn latency & inline-vs-delegate invariants";
const planOpenUi = `$timeout = "20s"
root = Col([
  Markdown("Lower First Mate's default bash timeout from 120s to **20s**."),
  SegmentedControl($timeout, ["15s", "20s", "30s"], true),
  Button("Build this", @ToAssistant("Build this plan"))
])`;
const q1 = "This will just cut the default to 20s right? not a hard cutoff?";
const a1 = "Exactly right - it only lowers First Mate's default timeout to 20s, not a hard cutoff.";
const q2 = "What about background workers?";
const a2Explicit = "Background workers stay untouched at the 120s default.";
const a2Chat = "Background workers are untouched. Put the card back in Inbox.";
const q3 = "Does explicit timeout still override it?";
const a3 = "Yes, passing an explicit timeout always overrides the 20s default.";
const secretTitle = "Provide deployment API token";
const secretHelpQ = "Where do I find the API token?";
const secretHelpA = "Open Settings -> Tokens in your dashboard and copy the deploy key.";
const buildAck = "Approved - moving forward with the 20s default.";

let planCardId = "";
let secretCardId = "";

const runtime = await createFleetInstance({
  fleetHome: home,
  peerDiscovery: () => [],
  pollIntervalMs: 30,
  wakeCoalesceMs: 10,
  minWakeGapMs: 10,
  beforeStart: (inst) => {
    installFauxE2eProviders(inst.router.models, {
      scenario(text, round) {
        if (text.includes(q1)) {
          if (round === 0) return fauxAssistantMessage([fauxToolCall("bash", { command: `fleet card ask ${planCardId}` })], { stopReason: "toolUse" });
          return fauxAssistantMessage(`root = Col([Markdown(${JSON.stringify(a1)}), CardEmbed(${JSON.stringify(`#${planCardId.replace(/^c-/u, "")}`)})])`);
        }
        if (text.includes(q2)) {
          if (round === 0) return fauxAssistantMessage([fauxToolCall("bash", { command: `fleet card ask ${planCardId} --reply ${JSON.stringify(a2Explicit)}` })], { stopReason: "toolUse" });
          return fauxAssistantMessage(a2Chat);
        }
        if (text.includes(q3)) {
          if (round === 0) return fauxAssistantMessage([fauxToolCall("bash", { command: `fleet card ask ${planCardId} --reply ${JSON.stringify(a3)}` })], { stopReason: "toolUse" });
          return fauxAssistantMessage(a3);
        }
        if (text.includes("Build this plan")) {
          return fauxAssistantMessage(buildAck);
        }
        if (text.includes(secretHelpQ)) {
          return fauxAssistantMessage(secretHelpA);
        }
      },
    });
  },
});

const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
const url = `http://127.0.0.1:${server.port}`;
const browser = await chromium.launch({ executablePath: findChromeBinary(), args: ["--no-sandbox"] });

const waitUntil = async (fn: () => boolean, label: string, timeoutMs = 15_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await Bun.sleep(40);
  }
  throw new Error(`Timed out waiting for: ${label}`);
};

try {
  const token = runtime.getOperatorToken();
  const created = await runtime.executeAxi(token, [
    "card", "create",
    "--title", planTitle,
    "--summary", "Lower First Mate's default bash timeout to 20s.",
    "--openui", planOpenUi,
    "--ask",
  ]);
  assert.equal(created.exitCode, 0, created.stdout);
  const planCard = runtime.cards.listInbox("active").find((c) => c.title === planTitle)!;
  assert(planCard);
  planCardId = planCard.id;

  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(10_000);
  await page.goto(url);
  await page.getByRole("navigation", { name: "Main navigation" }).getByRole("button", { name: /^Inbox\b/u }).click();

  const openDialogIfClosed = async () => {
    if (!(await dialog.isVisible())) await row.getByRole("button", { name: "Open", exact: true }).click();
  };

  const row = page.getByRole("article", { name: planTitle }).first();
  await row.getByRole("button", { name: "Open", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: planTitle });
  assert.equal(await dialog.locator("[data-card-qa]").count(), 0);
  await dialog.getByRole("textbox", { name: "Decision reply" }).fill(q1);
  await dialog.getByRole("button", { name: "Send", exact: true }).click();

  await waitUntil(() => (runtime.cards.get(planCardId)?.cardUi?.qa?.length ?? 0) === 1, "auto-captured Q&A on re-asked card");
  const qaAfterQ1 = runtime.cards.get(planCardId)!.cardUi!.qa!;
  assert.equal(qaAfterQ1[0]?.question, q1);
  assert.equal(qaAfterQ1[0]?.answer, a1, "CardEmbed reference is stripped from auto-captured OpenUI answer");

  if (await dialog.isVisible()) await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await row.locator("[data-inbox-reply-preview]").filter({ hasText: a1 }).waitFor();
  await row.getByRole("button", { name: "Open", exact: true }).click();
  const qaSection = dialog.locator("[data-card-qa]");
  await qaSection.getByText("First Mate replied", { exact: true }).waitFor();
  await qaSection.getByText(q1, { exact: true }).waitFor();
  await qaSection.getByText(a1, { exact: true }).waitFor();

  await dialog.getByRole("button", { name: "Inspect" }).click();
  await page.getByText(q1, { exact: true }).waitFor();
  await page.getByText(a1, { exact: true }).waitFor();

  await page.getByRole("navigation", { name: "Main navigation" }).getByRole("button", { name: /^Inbox\b/u }).click();
  await row.getByRole("button", { name: "Open", exact: true }).click();
  await dialog.getByRole("textbox", { name: "Decision reply" }).fill(q2);
  await dialog.getByRole("button", { name: "Send", exact: true }).click();

  await waitUntil(() => runtime.getChatHistory("firstmate").some((m) => m.role === "assistant" && m.text.includes(a2Chat)), "second question chat ack");
  const qaAfterQ2 = runtime.cards.get(planCardId)!.cardUi!.qa!;
  assert.equal(qaAfterQ2.length, 2, "Explicit --reply is not duplicated by the chat reply");
  assert.equal(qaAfterQ2[1]?.question, q2);
  assert.equal(qaAfterQ2[1]?.answer, a2Explicit);

  await openDialogIfClosed();
  await qaSection.getByText("First Mate replies (2)", { exact: true }).waitFor();
  await qaSection.getByText(a2Explicit, { exact: true }).waitFor();
  await dialog.getByRole("textbox", { name: "Decision reply" }).fill(q3);
  await dialog.getByRole("button", { name: "Send", exact: true }).click();

  await waitUntil(() => (runtime.cards.get(planCardId)?.cardUi?.qa?.length ?? 0) === 3, "third Q&A recorded");
  await openDialogIfClosed();
  await qaSection.getByText("First Mate replies (3)", { exact: true }).waitFor();
  assert.equal(await qaSection.getByText(a1, { exact: true }).count(), 0, "Older Q&A collapses when more than 2 exist");
  await qaSection.getByRole("button", { name: "Show 1 earlier", exact: true }).click();
  await qaSection.getByText(a1, { exact: true }).waitFor();

  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390, "Phone card dialog with Q&A fits viewport");

  await dialog.getByRole("button", { name: "Build this", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  await waitUntil(() => runtime.getChatHistory("firstmate").some((m) => m.role === "assistant" && m.text.includes(buildAck)), "build decision ack");
  assert.equal(runtime.cards.get(planCardId)?.cardUi?.qa, undefined, "Moving past an Inbox prompt clears stale cardUi.qa");
  assert.equal(runtime.cards.listEntries(planCardId, false).filter((e) => e.by === "firstmate" && e.kind === "answer").length, 4, "All First Mate answers stay in card entries");

  const secretCreated = await runtime.executeAxi(token, [
    "card", "create",
    "--title", secretTitle,
    "--openui", 'root = Col([Markdown("Paste your deployment API token."), SecretInput("global", "QA_TEST_TOKEN", "API token")])',
    "--ask",
  ]);
  assert.equal(secretCreated.exitCode, 0, secretCreated.stdout);
  const secretCard = runtime.cards.listInbox("active").find((c) => c.title === secretTitle)!;
  secretCardId = secretCard.id;
  const initialPromptId = secretCard.cardUi?.promptId;

  await page.setViewportSize({ width: 1440, height: 900 });
  const secretRow = page.getByRole("article", { name: secretTitle }).first();
  await secretRow.getByRole("button", { name: "Open", exact: true }).click();
  const secretDialog = page.getByRole("dialog", { name: secretTitle });
  await secretDialog.getByRole("textbox", { name: "Decision reply" }).fill(secretHelpQ);
  await secretDialog.getByRole("button", { name: "Send", exact: true }).click();

  await secretDialog.locator("[data-card-qa]").getByText(secretHelpA, { exact: true }).waitFor();
  assert.equal(runtime.cards.get(secretCardId)?.cardUi?.promptId, initialPromptId, "In-place Q&A answer does not rotate promptId");

  const updated = await runtime.executeAxi(token, ["card", "update", secretCardId, "--reply", "You can also reuse the staging key."]);
  assert.equal(updated.exitCode, 0, updated.stdout);
  await secretDialog.locator("[data-card-qa]").getByText("You can also reuse the staging key.", { exact: true }).waitFor();
  assert.equal(runtime.cards.get(secretCardId)?.cardUi?.promptId, initialPromptId, "fleet card update --reply does not rotate promptId");

  console.log("PASS: Card Q&A renders inside Inbox cards (auto-captured, explicit --reply, collapsible multi-turn, in-place iterate, and CardDetailView).");
} finally {
  await browser.close();
  server.stop(true);
  await runtime.stop();
  runtime.cards.close();
  rmSync(home, { recursive: true, force: true });
}
