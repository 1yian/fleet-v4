import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createFleetInstance } from "../src/cli.ts";
import { ConfigStore } from "../src/config/store.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { findChromeBinary } from "./cdp.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

const evidenceIdx = process.argv.indexOf("--evidence");
const evidenceDir = evidenceIdx >= 0 ? process.argv[evidenceIdx + 1] : undefined;

const home = mkdtempSync(join(tmpdir(), "fleet-inbox-redesign-"));
const config = new ConfigStore(home);
config.update({ piAuthPath: join(home, "no-auth"), piTiersPath: join(home, "no-tiers") });

let stubbedIcon = "view";
let stubbedIconFails = false;
let repeatHook: ((state: unknown) => string) | undefined;

let runtime: Awaited<ReturnType<typeof createFleetInstance>> | undefined;
let server: ReturnType<typeof startFleetHttpServer> | undefined;
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;

async function openInbox(page: import("playwright").Page, phone: boolean): Promise<void> {
  if (phone) {
    await page.getByRole("button", { name: "Open navigation" }).click();
    await page.locator("dialog[open]").getByRole("button", { name: /^Inbox\b/u }).click();
  } else {
    await page.getByRole("navigation", { name: "Main navigation" }).getByRole("button", { name: /^Inbox\b/u }).click();
  }
  await page.getByRole("heading", { level: 1, name: "Inbox", exact: true }).waitFor();
}

try {
  runtime = await createFleetInstance({
    fleetHome: home,
    peerDiscovery: () => [],
    pollIntervalMs: 30,
    wakeCoalesceMs: 10,
    minWakeGapMs: 10,
    beforeStart: (inst) => {
      inst.secretStore.set("cleo", "VINSOLUTIONS_CONNECT_EVENT_URL", "https://example.com/reveal");
      installFauxE2eProviders(inst.router.models, {
        iconChoice: () => {
          if (stubbedIconFails) throw new Error("Jev unavailable");
          return stubbedIcon;
        },
        repeatChoice: (state) => repeatHook ? repeatHook(state) : "new",
      });
    },
  });

  const mateToken = runtime.mintAxiToken({ role: "mate", mateId: "firstmate" });

  stubbedIcon = "view";
  const todoEmit = await runtime.executeAxi(mateToken, [
    "emit",
    "--title", "Paste VinSolutions Connect Event secret",
    "--summary", "Open the one-time VinSolutions link, complete the human check, and paste the Connect Event secret into Fleet so the final Cox e2e test can run.",
    "--step", "Click Open link to reveal the one-time Connect Event secret in your browser.",
    "--step", "Complete the VinSolutions human verification check and copy the secret.",
    "--step", "Paste it into the write-only box below and click Save secret.",
    "--link-secret", "cleo:VINSOLUTIONS_CONNECT_EVENT_URL",
    "--secret-scope", "cleo",
    "--secret-name", "E8__VINSOLUTIONS_CONNECT_EVENT_SECRET",
    "--force-ask",
  ]);
  assert.equal(todoEmit.exitCode, 0, todoEmit.stdout);

  const openui = `root = Col([Title("To-do cards merge review", "md"), Metrics([Metric("Checks", "Passed", null, "good"), Metric("Secret leaks", "0 found", null, "good")]), Text("Verified Safari and Chrome on desktop and phone, dark and light.")])`;
  const approveCard = runtime.cards.create({
    mate: "firstmate",
    title: "To-do cards with paste-a-secret box: approve to merge",
    body: "Adds numbered steps, Open link, write-only secret paste box, and Done button to Inbox cards.",
    state: "held",
    holder: "firstmate",
  });
  stubbedIcon = "task";
  const approveEmit = await runtime.executeAxi(mateToken, [
    "emit",
    "--card", approveCard.id,
    "--title", approveCard.title,
    "--summary", "Adds numbered steps, Open link, write-only secret paste box, and Done button to Inbox cards. Verified across Safari and Chrome on desktop and phone; secret leak check passed.",
    "--openui", openui,
    "--actions", JSON.stringify([
      { id: "approve", label: "Approve", style: "primary", isDefault: true, declines: false, effect: "approve" },
      { id: "not-yet", label: "Not yet", style: "secondary", isDefault: false, declines: true, effect: "decline" },
    ]),
    "--force-ask",
  ]);
  assert.equal(approveEmit.exitCode, 0, approveEmit.stdout);

  stubbedIcon = "approve";
  const replyEmit = await runtime.executeAxi(mateToken, [
    "emit",
    "--title", "Choose rollout channel for Friday",
    "--summary", "Should the new Inbox deploy to canary first or go straight to all machines after checks pass?",
    "--actions", JSON.stringify([
      { id: "canary", label: "Use canary", style: "primary", isDefault: true, declines: false, effect: "reply" },
      { id: "all", label: "Roll out all", style: "secondary", isDefault: false, declines: false, effect: "reply" },
    ]),
    "--force-ask",
  ]);
  assert.equal(replyEmit.exitCode, 0, replyEmit.stdout);

  stubbedIcon = "reply";
  const viewEmit = await runtime.executeAxi(mateToken, [
    "emit",
    "--title", "Review new sidebar spacing mockup",
    "--summary", "Side-by-side desktop and phone comparison of the updated sidebar row spacing.",
    "--openui", `$keepCompact = false\nroot = Col([Title("Sidebar spacing", "md"), Text("Inspect desktop and phone spacing before building."), Checkbox($keepCompact, "Keep compact density")])`,
    "--actions", JSON.stringify([
      { id: "look", label: "Looks good", style: "primary", isDefault: true, declines: false, effect: "reply" },
      { id: "tweak", label: "Needs tweaks", style: "secondary", isDefault: false, declines: true, effect: "decline" },
    ]),
    "--force-ask",
  ]);
  assert.equal(viewEmit.exitCode, 0, viewEmit.stdout);

  const escalatedCard = runtime.cards.create({
    mate: "firstmate",
    title: "No dashed outline when Annotate is off: approve to merge",
    body: "Removes the faint dashed hover outline on visual cards while Annotate is off; keeps the outline when Annotate is switched on. Before/after screenshots verified in Safari and Chrome.",
    state: "held",
    holder: "firstmate",
  });
  stubbedIcon = "reply";
  const escRes = await runtime.executeAxi(mateToken, ["escalate", escalatedCard.id]);
  assert.equal(escRes.exitCode, 0, escRes.stdout);

  const unclassifiedTitle = "Confirm cache warmup before Friday";
  stubbedIconFails = true;
  const unclassifiedEmit = await runtime.executeAxi(mateToken, [
    "emit",
    "--title", unclassifiedTitle,
    "--summary", "Confirm the cache warmup job may run before the Friday rollout.",
    "--force-ask",
  ]);
  stubbedIconFails = false;
  assert.equal(unclassifiedEmit.exitCode, 0, unclassifiedEmit.stdout);

  const snoozedCard = runtime.cards.create({
    mate: "firstmate",
    title: "VinSolutions PR #3228: merge + 3 Cox to-dos",
    body: "Cox gaps email ready to send; PR #3228 merge approval still open.",
    state: "held",
    holder: "captain",
    cardUi: {
      promptId: "p-301",
      summary: "Cox gaps email ready to send (5 gaps, request log); PR #3228 merge approval still open.",
      rowIcon: "approve",
      actions: [{ id: "approve", label: "Approve", style: "primary", isDefault: true, declines: false, effect: "approve" }],
      uiState: {},
    },
  });
  runtime.cards.snooze(snoozedCard.id, Date.now() + 86_400_000, "Deferred until tomorrow 9am");

  server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
  const baseUrl = `http://127.0.0.1:${server.port}`;
  browser = await chromium.launch({
    executablePath: findChromeBinary(),
    chromiumSandbox: process.env.FLEET_WORKER_SANDBOX !== "1",
  });

  if (evidenceDir) {
    mkdirSync(evidenceDir, { recursive: true });
    for (const [vpName, viewport] of [["desktop", { width: 1440, height: 900 }], ["phone", { width: 390, height: 844 }]] as const) {
      for (const theme of ["dark", "light"] as const) {
        const ctx = await browser.newContext({ viewport, deviceScaleFactor: 2, reducedMotion: "reduce" });
        const page = await ctx.newPage();
        await page.addInitScript((t) => localStorage.setItem("fleet-theme", t), theme);
        await page.goto(baseUrl);
        await openInbox(page, vpName === "phone");
        await page.locator("main").getByRole("article", { name: approveCard.title, exact: true }).waitFor();
        await page.waitForTimeout(250);
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
        assert.equal(overflow, false, `Chrome ${vpName} ${theme} must have zero horizontal overflow`);
        await page.screenshot({ path: join(evidenceDir, `chrome-${vpName}-${theme}.png`) });
        if (vpName === "desktop" && theme === "dark") {
          const row = page.getByRole("article", { name: approveCard.title, exact: true });
          await row.locator("h3").click();
          await row.getByText("To-do cards merge review").waitFor();
          await page.waitForTimeout(250);
          await page.screenshot({ path: join(evidenceDir, "chrome-desktop-dark-expanded.png") });
        }
        await ctx.close();
      }
    }
  }

  const pageErrors: string[] = [];
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => pageErrors.push(e.message));
  await page.addInitScript(() => localStorage.setItem("fleet-theme", "dark"));
  await page.goto(baseUrl);
  await openInbox(page, false);

  const initialCount = runtime.cards.listInbox("active").length;
  const headline = page.getByRole("heading", { level: 2 });
  await headline.getByText(`${initialCount} cards`, { exact: true }).waitFor();
  await headline.getByText("1 snoozed", { exact: true }).waitFor();
  assert.equal(await headline.getByRole("button").count(), 0, "Headline counts are text, not second tab controls");

  const pillIcon = (title: string) => page.getByRole("article", { name: title, exact: true }).locator("[data-row-icon]");
  const glyphByIcon: Record<string, string> = { approve: "lucide-check", reply: "lucide-message-circle", view: "lucide-eye", task: "lucide-list-checks" };
  const expectedIcons: Array<[string, string]> = [
    ["Paste VinSolutions Connect Event secret", "view"],
    [approveCard.title, "task"],
    ["Choose rollout channel for Friday", "approve"],
    ["Review new sidebar spacing mockup", "reply"],
    [escalatedCard.title, "reply"],
  ];
  for (const [title, icon] of expectedIcons) {
    const glyphClass = (await pillIcon(title).getAttribute("class")) ?? "";
    assert(glyphClass.split(/\s+/u).includes(glyphByIcon[icon]!), `Pill of "${title}" must draw the ${glyphByIcon[icon]} glyph for Jev's "${icon}" answer, got "${glyphClass}"`);
  }
  assert.equal(await pillIcon(unclassifiedTitle).count(), 0, "A row Jev could not classify must render no pill icon");

  await page.route("**/api/bootstrap", (route) => route.abort());
  await page.getByRole("button", { name: /^Updated /u }).click();
  await page.getByRole("button", { name: "Refresh failed - retry", exact: true }).waitFor();
  await page.unroute("**/api/bootstrap");
  await page.getByRole("button", { name: "Refresh failed - retry", exact: true }).click();
  await page.getByRole("button", { name: /^Updated /u }).waitFor();

  await page.getByRole("button", { name: "Show less", exact: true }).click();
  assert.equal(await page.locator("main article").count(), 0, "Show less collapses the Inbox list");
  await page.getByRole("button", { name: `Show ${initialCount} cards`, exact: true }).click();
  assert.equal(await page.locator("main article").count(), initialCount, "Show N cards restores the Inbox list");

  await page.getByRole("tab", { name: "Snoozed (1)" }).click();
  await page.getByRole("article", { name: snoozedCard.title, exact: true }).waitFor();
  assert.equal(await pillIcon(snoozedCard.title).count(), 0, "A snoozed row's Open pill must not reuse the stored action icon");
  await page.getByRole("tab", { name: `Needs you (${initialCount})` }).click();

  const replyRow = page.getByRole("article", { name: "Choose rollout channel for Friday", exact: true });
  await replyRow.getByRole("button", { name: "Not now", exact: true }).click();
  await replyRow.getByRole("button", { name: "In 1 hour", exact: true }).click();
  await page.getByRole("tab", { name: "Snoozed (2)" }).waitFor();
  await page.getByRole("tab", { name: "Snoozed (2)" }).click();
  const snoozedReplyRow = page.getByRole("article", { name: "Choose rollout channel for Friday", exact: true });
  await snoozedReplyRow.getByRole("button", { name: "Bring back now", exact: true }).click();
  await page.getByRole("tab", { name: `Needs you (${initialCount})` }).click();

  const rolloutCard = runtime.cards.listInbox("active").find((c) => c.title === "Choose rollout channel for Friday")!;
  runtime.cards.updateUiState(rolloutCard.id, { channel: "canary" });
  await replyRow.getByRole("button", { name: "More actions", exact: true }).click();
  await replyRow.getByRole("button", { name: "Roll out all", exact: true }).click();
  await page.getByRole("tab", { name: `Needs you (${initialCount - 1})` }).waitFor();
  const rolloutDecision = runtime.cards.listEntries(rolloutCard.id).find((e) => e.kind === "decision");
  assert.deepEqual(rolloutDecision?.meta?.["uiState"], { channel: "canary" }, "A collapsed action must record the card's saved interactive state");

  const todoRow = page.getByRole("article", { name: "Paste VinSolutions Connect Event secret", exact: true });
  await todoRow.locator("h3").click();
  await todoRow.getByRole("button", { name: "Open link", exact: true }).waitFor();
  await todoRow.locator('input[type="password"]').fill("unsaved-secret-value");
  await todoRow.getByRole("button", { name: "Close", exact: true }).click();
  assert.equal(await todoRow.locator('input[type="password"]').count(), 0, "Close collapses the expanded card in place");
  await todoRow.locator("h3").click();
  assert.equal(await todoRow.locator('input[type="password"]').inputValue(), "unsaved-secret-value", "An unsaved secret must survive a collapse");
  const storedSecrets = await page.evaluate(() => {
    window.dispatchEvent(new Event("pagehide"));
    return [localStorage, sessionStorage].flatMap((s) => Object.keys(s).filter((k) => (s.getItem(k) ?? "").includes("unsaved-secret-value")));
  });
  assert.deepEqual(storedSecrets, [], "An unsaved secret must never reach browser storage");
  await todoRow.locator('input[type="password"]').fill("");
  await todoRow.getByRole("button", { name: "Close", exact: true }).click();

  const escRow = page.getByRole("article", { name: escalatedCard.title, exact: true });
  await escRow.locator("h3").click();
  await escRow.getByLabel("Decision reply").waitFor();
  await escRow.getByRole("button", { name: "Approve", exact: true }).click();
  await page.getByRole("tab", { name: `Needs you (${initialCount - 2})` }).waitFor();

  const pinRow = page.getByRole("article", { name: approveCard.title, exact: true });
  await pinRow.locator("h3").click();
  await pinRow.getByRole("switch", { name: "Annotate", exact: true }).click();
  await pinRow.locator("[data-fleet-openui] h3").click();
  await page.getByRole("textbox", { name: "Annotation comment" }).fill("Pin that must survive a collapse");
  await page.getByRole("button", { name: "Add pin", exact: true }).click();
  await pinRow.getByRole("button", { name: "Send 1 annotation", exact: true }).waitFor();
  await pinRow.locator("[data-fleet-openui] p").first().click();
  await page.getByRole("textbox", { name: "Annotation comment" }).fill("Unfinished note");
  const storedPinEntries = await page.evaluate(() => {
    window.dispatchEvent(new Event("pagehide"));
    return [localStorage, sessionStorage].flatMap((s) => Object.keys(s).filter((k) => k.includes("Unfinished note") || (s.getItem(k) ?? "").includes("Unfinished note")));
  });
  assert.deepEqual(storedPinEntries, [], "Unsent annotation text must stay in memory and never reach browser storage, even after a flush");
  await pinRow.getByRole("button", { name: "Close", exact: true }).click();
  await pinRow.getByRole("button", { name: "Approve", exact: true }).click();
  await pinRow.getByRole("button", { name: "Send 1 annotation", exact: true }).waitFor();
  assert.equal(await page.getByRole("textbox", { name: "Annotation comment" }).inputValue(), "Unfinished note", "An unfinished annotation comment must survive pointer collapse");
  assert.equal(runtime.cards.get(approveCard.id)?.holder, "captain", "A collapsed pill click with unsent annotation work must not resolve the card");

  const viewCard = runtime.cards.listInbox("active").find((c) => c.title === "Review new sidebar spacing mockup")!;
  const viewRow = page.getByRole("article", { name: viewCard.title, exact: true });
  let delayedPatchFinished = false;
  await page.route(`**/api/cards/${viewCard.id}/ui-state`, async (route) => {
    await new Promise((r) => setTimeout(r, 250));
    await route.continue();
    delayedPatchFinished = true;
  });
  await viewRow.locator("h3").click();
  await viewRow.getByRole("checkbox", { name: "Keep compact density" }).click();
  await viewRow.getByRole("button", { name: "Close", exact: true }).click();
  await viewRow.getByRole("button", { name: "Looks good", exact: true }).click();
  await page.getByRole("tab", { name: `Needs you (${initialCount - 3})` }).waitFor();
  await page.unroute(`**/api/cards/${viewCard.id}/ui-state`);
  assert.equal(delayedPatchFinished, true, "Collapsed quick action must wait for an in-flight ui-state PATCH");
  const viewDecision = runtime.cards.listEntries(viewCard.id).find((e) => e.kind === "decision");
  assert.deepEqual(viewDecision?.meta?.["uiState"], { $keepCompact: true }, "Collapsed quick action must record the newly edited interactive state");

  const stalePromptId = runtime.cards.get(approveCard.id)?.cardUi?.promptId;
  stubbedIcon = "task";
  const replacementEmit = await runtime.executeAxi(mateToken, [
    "emit",
    "--card", approveCard.id,
    "--title", approveCard.title,
    "--summary", "Replacement prompt for the same card.",
    "--openui", openui,
    "--actions", JSON.stringify([{ id: "approve", label: "Approve", style: "primary", isDefault: true, declines: false, effect: "approve" }]),
    "--force-ask",
  ]);
  assert.equal(replacementEmit.exitCode, 0, replacementEmit.stdout);
  const stalePatch = await fetch(`${baseUrl}/api/cards/${approveCard.id}/ui-state`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ promptId: stalePromptId, patch: { leaked: true } }) });
  assert.equal(stalePatch.status, 409, "A ui-state write from a replaced decision must be rejected");
  assert.equal(runtime.cards.get(approveCard.id)?.cardUi?.uiState?.["leaked"], undefined, "A stale ui-state write must not reach the replacement decision");
  const postResolve = (id: string, body: Record<string, unknown>) => fetch(`${baseUrl}/api/cards/${id}/resolve`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const entriesBeforeStale = runtime.cards.listEntries(approveCard.id).length;
  assert.equal((await postResolve(approveCard.id, { promptId: stalePromptId, mode: "iterate", reply: "Feedback on the replaced prompt", uiState: { leaked: true } })).status, 409, "Visual feedback on a replaced decision must be rejected");
  assert.equal((await postResolve(approveCard.id, { promptId: stalePromptId, actionId: "approve" })).status, 409, "An answer to a replaced decision must be rejected");
  assert.equal(runtime.cards.get(approveCard.id)?.cardUi?.uiState?.["leaked"], undefined, "Stale feedback must not write canvas state into the replacement");
  assert.equal(runtime.cards.listEntries(approveCard.id).length, entriesBeforeStale, "Stale feedback must not reach the mate or the card history");
  assert.equal(runtime.cards.get(approveCard.id)?.holder, "captain", "A stale answer must not resolve the replacement decision");
  await pinRow.locator("h3").click();
  await pinRow.getByRole("button", { name: "Close", exact: true }).waitFor();
  assert.equal(await pinRow.getByRole("button", { name: "Send 1 annotation", exact: true }).count(), 0, "Committed pins must not carry over to a replacement prompt");
  assert.equal(await page.getByRole("textbox", { name: "Annotation comment" }).count(), 0, "Annotation work must not carry over to a replacement prompt");
  await pinRow.getByRole("button", { name: "Close", exact: true }).click();

  const draftRow = page.getByRole("article", { name: unclassifiedTitle, exact: true });
  await draftRow.locator("h3").click();
  await draftRow.getByLabel("Decision reply").fill("Wait for canary first.");
  await draftRow.getByRole("button", { name: "Close", exact: true }).click();
  await draftRow.getByRole("button", { name: "Approve", exact: true }).click();
  await draftRow.getByLabel("Decision reply").waitFor();
  assert.equal(await draftRow.getByLabel("Decision reply").inputValue(), "Wait for canary first.", "A pending reply draft must survive a collapsed pill click");
  assert.equal(await page.getByRole("tab", { name: `Needs you (${initialCount - 3})` }).count(), 1, "A collapsed pill click with a pending draft must not resolve the card");
  await draftRow.getByRole("button", { name: "Send", exact: true }).click();
  await page.getByRole("tab", { name: `Needs you (${initialCount - 4})` }).waitFor();

  const repeatCard = runtime.cards.create({ mate: "firstmate", title: "Deploy billing worker?", body: "Ship billing worker to prod.", state: "held", holder: "firstmate" });
  stubbedIconFails = true;
  const firstRepeatEmit = await runtime.executeAxi(mateToken, ["emit", "--card", repeatCard.id, "--title", repeatCard.title, "--summary", "Ship billing worker to prod."]);
  assert.equal(firstRepeatEmit.exitCode, 0, firstRepeatEmit.stdout);
  await runtime.resolveCaptainCard(repeatCard.id, { promptId: runtime.cards.get(repeatCard.id)?.cardUi?.promptId, actionId: "reply", reply: "Approved, ship it." });
  runtime.cards.hold(repeatCard.id, "captain", { cardUi: { summary: "Ship billing worker to prod.", actions: [{ id: "approve", label: "Approve", style: "primary", isDefault: true, declines: false, effect: "approve" }], uiState: {} }, by: "firstmate", reason: "Re-checking" });
  const repeatPromptId = runtime.cards.get(repeatCard.id)?.cardUi?.promptId;
  assert.equal(runtime.cards.get(repeatCard.id)?.cardUi?.rowIcon, undefined, "The re-surfaced card starts without an icon");
  let iconLanded = false;
  repeatHook = () => {
    iconLanded = repeatPromptId !== undefined && runtime!.cards.setRowIcon(repeatCard.id, repeatPromptId, "approve") !== null;
    return "prior_1";
  };
  const secondRepeatEmit = await runtime.executeAxi(mateToken, ["emit", "--card", repeatCard.id, "--title", repeatCard.title, "--summary", "Ship billing worker to prod."]);
  repeatHook = undefined;
  assert.equal(iconLanded, true, "The icon must land while repeat screening is pending");
  assert.equal(runtime.cards.get(repeatCard.id)?.cardUi?.rowIcon, "approve");
  assert.match(secondRepeatEmit.stdout, /Bounced by repeat-decision gate/u, "An icon-only update during repeat screening must not defeat repeat matching");

  stubbedIcon = "reply";
  const failingEmit = await runtime.executeAxi(mateToken, [
    "emit",
    "--title", "Review failing-save mockup",
    "--summary", "Checks that an unsaved canvas edit is never submitted as if it were saved.",
    "--openui", `$keepCompact = false\nroot = Col([Title("Failing save", "md"), Checkbox($keepCompact, "Keep compact density")])`,
    "--actions", JSON.stringify([{ id: "look", label: "Looks good", style: "primary", isDefault: true, declines: false, effect: "reply" }]),
    "--force-ask",
  ]);
  assert.equal(failingEmit.exitCode, 0, failingEmit.stdout);
  const failingCard = runtime.cards.listInbox("active").find((c) => c.title === "Review failing-save mockup")!;
  const failingRow = page.getByRole("article", { name: failingCard.title, exact: true });
  await page.route(`**/api/cards/${failingCard.id}/ui-state`, (route) => route.abort());
  await failingRow.locator("h3").click();
  const patchFailed = page.waitForEvent("requestfailed");
  await failingRow.getByRole("checkbox", { name: "Keep compact density" }).click();
  await patchFailed;
  await failingRow.getByRole("button", { name: "Close", exact: true }).click();
  await failingRow.getByRole("button", { name: "Looks good", exact: true }).click();
  await failingRow.getByRole("alert").waitFor();
  await failingRow.getByRole("button", { name: "Close", exact: true }).click();
  await failingRow.getByRole("button", { name: "Looks good", exact: true }).click();
  await failingRow.getByRole("button", { name: "Close", exact: true }).waitFor();
  assert.equal(runtime.cards.get(failingCard.id)?.holder, "captain", "A collapsed action must not submit an edit that failed to save");
  assert.equal(runtime.cards.listEntries(failingCard.id).some((e) => e.kind === "decision"), false, "A second attempt must not submit the previous saved state either");
  await page.unroute(`**/api/cards/${failingCard.id}/ui-state`);
  await failingRow.getByRole("checkbox", { name: "Keep compact density" }).click();
  await failingRow.getByRole("button", { name: "Close", exact: true }).click();
  await failingRow.getByRole("button", { name: "Looks good", exact: true }).click();
  for (let i = 0; i < 50 && runtime.cards.get(failingCard.id)?.holder === "captain"; i++) await page.waitForTimeout(100);
  assert.deepEqual(runtime.cards.listEntries(failingCard.id).find((e) => e.kind === "decision")?.meta?.["uiState"], { $keepCompact: true }, "Re-applying the failed edit saves it and the action records it");

  const patchUiState = (id: string, body: Record<string, unknown>) => fetch(`${baseUrl}/api/cards/${id}/ui-state`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  assert.equal((await patchUiState(approveCard.id, { patch: { leaked: true } })).status, 400, "A ui-state write must state which decision it observed");
  const bareCard = runtime.cards.create({ mate: "firstmate", title: "Bare card without a prompt", body: "No decision yet.", state: "held", holder: "firstmate" });
  assert.equal((await patchUiState(bareCard.id, { promptId: null, patch: { early: true } })).status, 200, "A write observed on a card without a prompt is accepted while it has none");
  const bareEmit = await runtime.executeAxi(mateToken, ["emit", "--card", bareCard.id, "--title", bareCard.title, "--summary", "First decision on this card.", "--force-ask"]);
  assert.equal(bareEmit.exitCode, 0, bareEmit.stdout);
  assert.equal((await patchUiState(bareCard.id, { promptId: null, patch: { late: true } })).status, 409, "A write observed before the first decision must not land on it");
  assert.equal(runtime.cards.get(bareCard.id)?.cardUi?.uiState?.["late"], undefined);

  stubbedIcon = "reply";
  const replyOnlyEmit = await runtime.executeAxi(mateToken, [
    "emit",
    "--title", "Pick the rollout ring",
    "--summary", "Choose the ring for the rollout.",
    "--openui", `$ring = "canary"\nroot = Col([TextInput($ring, "Ring")])`,
    "--actions", JSON.stringify([{ id: "go", label: "Go", style: "primary", isDefault: true, declines: false, effect: "approve" }]),
    "--force-ask",
  ]);
  assert.equal(replyOnlyEmit.exitCode, 0, replyOnlyEmit.stdout);
  const replyOnlyCard = runtime.cards.listInbox("active").find((c) => c.title === "Pick the rollout ring")!;
  runtime.cards.updateUiState(replyOnlyCard.id, { ring: "internal" });
  assert.equal((await postResolve(replyOnlyCard.id, { promptId: replyOnlyCard.cardUi?.promptId, actionId: "reply", reply: "Which ring is safest?" })).status, 200);
  const replyOnlyDecision = runtime.cards.listEntries(replyOnlyCard.id).find((e) => e.kind === "decision");
  assert.equal(replyOnlyDecision?.meta?.["uiState"], undefined, "A text-only reply must not attach saved canvas inputs");
  assert.equal(/Interactive state/u.test(replyOnlyDecision?.text ?? ""), false, "A text-only reply must not format saved canvas inputs");

  const blockedWork = runtime.cards.create({ mate: "firstmate", title: "Ship the billing migration", body: "Waiting on a go decision.", state: "held", holder: "firstmate" });
  const gateEmit = await runtime.executeAxi(mateToken, ["emit", "--blocks", blockedWork.id, "--title", "Go-ahead for billing migration?", "--summary", "Confirm the billing migration may start.", "--force-ask"]);
  assert.equal(gateEmit.exitCode, 0, gateEmit.stdout);
  assert.equal(runtime.cards.get(blockedWork.id)?.state, "waiting", "The blocked work waits on the decision before it is declined");
  const gateCard = runtime.cards.listInbox("active").find((c) => c.title === "Go-ahead for billing migration?")!;
  const gateRow = page.getByRole("article", { name: gateCard.title, exact: true });
  await gateRow.getByRole("button", { name: "More actions", exact: true }).click();
  await gateRow.getByRole("button", { name: "Decline", exact: true }).click();
  for (let i = 0; i < 50 && runtime.cards.get(gateCard.id)?.state === "held"; i++) await page.waitForTimeout(100);
  assert.equal(runtime.cards.get(gateCard.id)?.state, "canceled", "A fallback Decline must reject the decision instead of closing it as approved");
  const heldWork = runtime.cards.get(blockedWork.id);
  assert.equal(heldWork?.state, "held", "A declined gate must hold the work it blocks");
  assert.equal(heldWork?.holder, "firstmate", "A declined gate hands the blocked work back to its mate");
  const workEntries = runtime.cards.listEntries(blockedWork.id);
  assert.equal(workEntries.some((e) => e.by === "captain"), false, "A declined gate must not forward a captain answer to the work it blocks");
  assert.equal(workEntries.some((e) => e.kind === "escalation" && /was canceled/u.test(e.text)), true, "The mate is told the prerequisite was canceled");

  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(150);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "Phone 390 Inbox must not overflow horizontally");

  assert.deepEqual(pageErrors, [], `Browser errors: ${pageErrors.join("; ")}`);
  await ctx.close();
  console.log("PASS: Inbox redesign (Jev-picked icons, catch-up headline, refresh chip, compact rows, snooze moon, kebab menu, expand-in-place, show less, pending-draft guard, phone 390) verified.");
} finally {
  await browser?.close().catch(() => {});
  server?.stop(true);
  await runtime?.stop().catch(() => {});
  rmSync(home, { recursive: true, force: true });
}
