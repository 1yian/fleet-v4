import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createFleetInstance } from "../src/cli.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { findChromeBinary } from "./cdp.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";
import { screenshot } from "./screenshot.ts";

const home = mkdtempSync(join(tmpdir(), "fleet-inbox-openui-"));
const runtime = await createFleetInstance({ fleetHome: home, peerDiscovery: () => [], pollIntervalMs: 30, wakeCoalesceMs: 10, minWakeGapMs: 10, beforeStart: (inst) => installFauxE2eProviders(inst.router.models, {
  scenario(text) {
    if (text.includes("Build the release")) return fauxAssistantMessage('root = Markdown("Release decision received.")');
  },
}) });
const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
const browser = await chromium.launch({ executablePath: findChromeBinary(), args: ["--no-sandbox"] });
try {
  const token = runtime.getOperatorToken();
  const result = await runtime.executeAxi(token, ["card", "create", "--title", "Choose rollout channel", "--ask", "--openui", 'root = Col([Markdown("Review the staged rollout."), Button("Use canary", @ToAssistant("Use canary"))])']);
  assert.equal(result.exitCode, 0, result.stdout);
  const card = runtime.cards.listInbox("active").find((candidate) => candidate.title === "Choose rollout channel");
  assert(card);
  const page = await browser.newPage({ viewport: { width: 1200, height: 820 } });
  page.setDefaultTimeout(7000);
  await page.goto(`http://127.0.0.1:${server.port}`);
  await page.getByRole("navigation", { name: "Main navigation" }).getByRole("button", { name: /^Inbox\b/u }).click();
  const item = page.getByRole("article", { name: "Choose rollout channel", exact: true }).first();
  await item.getByRole("button", { name: "Open", exact: true }).click();
  await item.getByText("Review the staged rollout.", { exact: true }).waitFor();
  const reply = item.getByRole("textbox", { name: "Decision reply" });
  await reply.fill("Wait for the canary results.");
  await item.getByRole("button", { name: "Close", exact: true }).first().click();
  await item.getByRole("button", { name: "Open", exact: true }).click();
  assert.equal(await reply.inputValue(), "Wait for the canary results.");
  const snooze = item.getByRole("button", { name: "Not now", exact: true }).first();
  await snooze.click();
  await item.getByRole("button", { name: "In 1 hour", exact: true }).first().click();
  await page.getByRole("tab", { name: /^Snoozed/u }).click();
  await item.getByRole("button", { name: "Bring back now" }).first().waitFor();
  assert.equal(runtime.cards.get(card.id)?.holder, "captain");
  assert(runtime.cards.get(card.id)?.snoozeUntil);
  assert(!runtime.cards.listEntries(card.id).some((entry) => entry.kind === "decision"));
  await item.getByRole("button", { name: "Bring back now" }).first().click();
  await page.getByRole("tab", { name: /^Needs you/u }).click();
  await page.setViewportSize({ width: 390, height: 820 });
  await item.getByRole("button", { name: "Open", exact: true }).click();
  assert.equal(await reply.inputValue(), "Wait for the canary results.");
  await item.getByRole("button", { name: "Use canary", exact: true }).click();
  await page.getByText("Nothing waiting on you", { exact: true }).waitFor();
  assert.equal(runtime.cards.get(card.id)?.holder, "firstmate");
  assert.deepEqual(runtime.cards.listEntries(card.id).filter((entry) => entry.kind === "decision").map((entry) => entry.text), ["Use canary\nWait for the canary results."]);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  console.log("PASS: Inbox keeps drafts across collapse and snooze, and an explicit OpenUI action submits the decision on mobile.");

  const createDecision = async (title: string, openui: string) => {
    const result = await runtime.executeAxi(token, ["card", "create", "--title", title, "--ask", "--openui", openui]);
    assert.equal(result.exitCode, 0, result.stdout);
    const created = runtime.cards.listInbox("active").find((candidate) => candidate.title === title);
    assert(created, result.stdout);
    return created;
  };
  const release = await createDecision("Release checklist", 'root = Col([Markdown("Review the release checklist."), Button("Build selected (5)", @ToAssistant("Build the release"))])');
  runtime.getChatHistory("firstmate").push({ id: "embedded-release", mateId: "firstmate", role: "assistant", ts: Date.now(), text: `root = Col([Markdown("Here is the checklist."), CardEmbed(${JSON.stringify(release.id)})])` });
  await page.setViewportSize({ width: 1200, height: 820 });
  await page.reload();
  const homeComposer = page.getByRole("textbox", { name: "Message First Mate" });
  await page.getByRole("article", { name: release.title }).getByRole("button", { name: "Expand", exact: true }).click();
  const releaseDialog = page.getByRole("dialog", { name: release.title });
  await releaseDialog.getByRole("button", { name: "Build selected (5)", exact: true }).click();
  await releaseDialog.waitFor({ state: "hidden" });
  await homeComposer.waitFor();
  await page.getByText("Release decision received.", { exact: true }).waitFor();

  const timing = await createDecision("Choose release timing", 'root = Markdown("Choose when the release should go live.")');
  await page.getByRole("navigation", { name: "Main navigation" }).getByRole("button", { name: /^Inbox\b/u }).click();
  const timingItem = page.getByRole("article", { name: timing.title }).first();
  await timingItem.getByRole("button", { name: "Open", exact: true }).click();
  await timingItem.getByRole("button", { name: "Expand", exact: true }).click();
  const timingDialog = page.getByRole("dialog", { name: timing.title });
  const timingReply = timingDialog.getByRole("textbox", { name: "Decision reply" });
  const timingSend = timingDialog.getByRole("button", { name: "Send", exact: true });
  await timingDialog.getByRole("switch", { name: "Annotate" }).click();
  await timingDialog.getByText("Choose when the release should go live.", { exact: true }).click();
  await page.getByRole("textbox", { name: "Annotation comment" }).fill("Include a rollback window.");
  await page.getByRole("button", { name: "Add pin" }).click();
  await timingSend.click();
  await timingDialog.waitFor({ state: "hidden" });
  await page.getByRole("heading", { name: "Inbox", exact: true }).waitFor();
  assert.equal(runtime.cards.get(timing.id)?.holder, "captain");
  assert(runtime.cards.listEntries(timing.id).some((entry) => entry.kind === "reply" && entry.text.includes("Include a rollback window.")));
  await timingItem.getByRole("button", { name: "Expand", exact: true }).click();
  const resolveUrl = `**/api/cards/${timing.id}/resolve`;
  await page.route(resolveUrl, (route) => route.fulfill({ status: 409, json: { error: "Could not save release timing." } }), { times: 1 });
  await timingReply.fill("Release on Tuesday morning.");
  await timingSend.click();
  await timingDialog.getByRole("alert").filter({ hasText: "Could not save release timing." }).waitFor();
  assert.equal(await timingReply.inputValue(), "Release on Tuesday morning.");
  const shots = process.env["FLEET_EXPANDED_DECISION_SHOTS"];
  if (shots) {
    mkdirSync(shots, { recursive: true });
    await page.screenshot({ path: join(shots, "expanded-decision-error.png"), animations: "disabled" });
  }
  await timingSend.click();
  await timingDialog.waitFor({ state: "hidden" });
  await homeComposer.waitFor();
  assert.equal(await page.getByRole("heading", { name: "Inbox", exact: true }).count(), 0);
  assert.deepEqual(runtime.cards.listEntries(timing.id).filter((entry) => entry.kind === "decision").map((entry) => entry.text), ["Release on Tuesday morning."]);
  if (shots) {
    await page.screenshot({ path: join(shots, "expanded-decision-home.png"), animations: "disabled" });
    await screenshot(`http://127.0.0.1:${server.port}`, join(shots, "page.png"), "[data-ready]");
  }
  console.log("PASS: Expanded decisions return to First Mate from chat and Inbox. Annotation iteration closes without leaving Inbox, and a rejected reply keeps its dialog, draft, and error visible.");
} finally {
  await browser.close();
  server.stop(true);
  await runtime.stop();
  runtime.cards.close();
  rmSync(home, { recursive: true, force: true });
}
