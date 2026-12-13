import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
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
let iconCalls = 0;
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
          iconCalls++;
          if (stubbedIconFails) throw new Error("Jev unavailable");
          return stubbedIcon;
        },
        repeatChoice: (state) => (repeatHook ? repeatHook(state) : "new"),
      });
    },
  });

  const mateToken = runtime.mintAxiToken({ role: "mate", mateId: "firstmate" });
  const mediaDir = join(runtime.configStore.attachmentsDir, "media-demo");
  mkdirSync(mediaDir, { recursive: true });
  copyFileSync(join(import.meta.dir, "fixtures", "sample-clip.webm"), join(mediaDir, "demo.webm"));

  stubbedIcon = "view";
  const todoEmit = await runtime.executeAxi(mateToken, [
    "card", "create", "--ask",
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
  const visualCard = runtime.cards.create({
    mate: "firstmate",
    title: "To-do cards with paste-a-secret box: approve to merge",
    body: "Adds numbered steps, Open link, write-only secret paste box, and Done button to Inbox cards.",
    state: "held",
    holder: "firstmate",
  });
  stubbedIcon = "task";
  const visualEmit = await runtime.executeAxi(mateToken, [
    "card", "ask", visualCard.id,
    "--title", visualCard.title,
    "--summary", "Adds numbered steps, Open link, write-only secret paste box, and Done button to Inbox cards. Verified across Safari and Chrome on desktop and phone; secret leak check passed.",
    "--openui", openui,
    "--actions", JSON.stringify([
      { id: "approve", label: "Approve", style: "primary", isDefault: true, declines: false, effect: "approve" },
      { id: "not-yet", label: "Not yet", style: "secondary", isDefault: false, declines: true, effect: "decline" },
    ]),
    "--force-ask",
  ]);
  assert.equal(visualEmit.exitCode, 0, visualEmit.stdout);

  stubbedIcon = "approve";
  const quickEmit = await runtime.executeAxi(mateToken, [
    "card", "create", "--ask",
    "--title", "Choose rollout channel for Friday",
    "--summary", "Should the new Inbox deploy to canary first or go straight to all machines after checks pass?",
    "--actions", JSON.stringify([
      { id: "canary", label: "Use canary", style: "primary", isDefault: true, declines: false, effect: "reply" },
      { id: "all", label: "Roll out all", style: "secondary", isDefault: false, declines: false, effect: "reply" },
    ]),
    "--force-ask",
  ]);
  assert.equal(quickEmit.exitCode, 0, quickEmit.stdout);

  stubbedIcon = "approve";
  const peekEmit = await runtime.executeAxi(mateToken, [
    "card", "create", "--ask",
    "--title", "Pick the release window",
    "--summary", "Plain decision used to prove an opened row stops offering one-click resolution.",
    "--actions", JSON.stringify([
      { id: "ship", label: "Ship now", style: "primary", isDefault: true, declines: false, effect: "approve" },
      { id: "wait", label: "Wait", style: "secondary", isDefault: false, declines: false, effect: "reply" },
    ]),
    "--force-ask",
  ]);
  assert.equal(peekEmit.exitCode, 0, peekEmit.stdout);

  const secondaryOnlyTitle = "Pick notification cadence";
  stubbedIcon = "reply";
  const secondaryOnlyEmit = await runtime.executeAxi(mateToken, [
    "card", "create", "--ask",
    "--title", secondaryOnlyTitle,
    "--summary", "Two secondary choices with no explicit default should expand instead of quick-resolving.",
    "--actions", JSON.stringify([
      { id: "daily", label: "Daily", style: "secondary", isDefault: false, declines: false, effect: "reply" },
      { id: "weekly", label: "Weekly", style: "secondary", isDefault: false, declines: false, effect: "reply" },
    ]),
    "--force-ask",
  ]);
  assert.equal(secondaryOnlyEmit.exitCode, 0, secondaryOnlyEmit.stdout);

  const inPlaceTitle = "Approve the staging deploy";
  stubbedIcon = "approve";
  const inPlaceEmit = await runtime.executeAxi(mateToken, [
    "card", "create", "--ask",
    "--title", inPlaceTitle,
    "--summary", "Plain decision that later gains a visual in place.",
    "--actions", JSON.stringify([
      { id: "approve", label: "Deploy staging", style: "primary", isDefault: true, declines: false, effect: "approve" },
      { id: "wait", label: "Wait", style: "secondary", isDefault: false, declines: false, effect: "reply" },
    ]),
    "--force-ask",
  ]);
  assert.equal(inPlaceEmit.exitCode, 0, inPlaceEmit.stdout);

  const escalatedCard = runtime.cards.create({
    mate: "firstmate",
    title: "No dashed outline when Annotate is off: approve to merge",
    body: "Removes the faint dashed hover outline on visual cards while Annotate is off; keeps the outline when Annotate is switched on. Before/after screenshots verified in Safari and Chrome.",
    state: "held",
    holder: "firstmate",
  });
  stubbedIcon = "reply";
  const escRes = await runtime.executeAxi(mateToken, ["card", "escalate", escalatedCard.id]);
  assert.equal(escRes.exitCode, 0, escRes.stdout);

  const unclassifiedTitle = "Unclassified deploy decision";
  stubbedIconFails = true;
  const unclassifiedEmit = await runtime.executeAxi(mateToken, [
    "card", "create", "--ask",
    "--title", unclassifiedTitle,
    "--summary", "When Jev cannot answer, the row omits the icon instead of calling fallback models.",
    "--actions", JSON.stringify([
      { id: "approve", label: "Ship now", style: "primary", isDefault: true, declines: false, effect: "approve" },
      { id: "hold", label: "Hold", style: "secondary", isDefault: false, declines: true, effect: "decline" },
    ]),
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

  const activeInbox = runtime.cards.listInbox("active");
  const iconByTitle = Object.fromEntries(activeInbox.map((c) => [c.title, c.cardUi?.rowIcon]));
  assert.equal(iconByTitle["Paste VinSolutions Connect Event secret"], "view");
  assert.equal(iconByTitle[visualCard.title], "task");
  assert.equal(iconByTitle["Choose rollout channel for Friday"], "approve");
  assert.equal(iconByTitle[secondaryOnlyTitle], "reply");
  assert.equal(iconByTitle[inPlaceTitle], "approve");
  const inPlaceCard = activeInbox.find((c) => c.title === inPlaceTitle)!;
  const callsBeforeAttach = iconCalls;
  const attachRes = await runtime.executeAxi(mateToken, ["ui", "--card", inPlaceCard.id, "--openui", openui]);
  assert.equal(attachRes.exitCode, 0, attachRes.stdout);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(runtime.cards.get(inPlaceCard.id)?.cardUi?.rowIcon, undefined, "Adding a visual in place must drop the stale row icon");
  assert.equal(iconCalls, callsBeforeAttach, "Attaching a visual must not send the card's existing text to the classifier");
  assert.equal(iconByTitle[escalatedCard.title], "reply");
  assert.equal(iconByTitle[unclassifiedTitle], undefined, "When Jev fails, rowIcon must stay absent");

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
        await page.locator("main").getByRole("article", { name: visualCard.title, exact: true }).waitFor();
        await page.waitForTimeout(250);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `Chrome ${vpName} ${theme} overflow`);
        await page.screenshot({ path: join(evidenceDir, `chrome-${vpName}-${theme}.png`) });
        if (vpName === "desktop" && theme === "dark") {
          const row = page.getByRole("article", { name: visualCard.title, exact: true });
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

  const activeFixtureTitles = ["Paste VinSolutions Connect Event secret", visualCard.title, "Choose rollout channel for Friday", "Pick the release window", secondaryOnlyTitle, inPlaceTitle, escalatedCard.title, unclassifiedTitle];
  const initialCount = activeFixtureTitles.length;
  const headline = page.getByRole("heading", { level: 2 });
  await headline.getByText(`${initialCount} cards`, { exact: true }).waitFor();
  await headline.getByText("1 snoozed", { exact: true }).waitFor();
  assert.equal(await headline.getByRole("button").count(), 0, "Headline counts are text, not duplicate tab buttons");

  const pillIcon = (title: string) => page.getByRole("article", { name: title, exact: true }).locator("[data-row-icon]");
  const glyphByIcon: Record<string, string> = { approve: "lucide-check", reply: "lucide-message-circle", view: "lucide-eye", task: "lucide-list-checks" };
  for (const [title, icon] of [
    ["Paste VinSolutions Connect Event secret", "view"],
    [visualCard.title, "task"],
    ["Choose rollout channel for Friday", "approve"],
    [secondaryOnlyTitle, "reply"],
    [escalatedCard.title, "reply"],
  ] as const) {
    const glyphClass = (await pillIcon(title).getAttribute("class")) ?? "";
    assert(glyphClass.split(/\s+/u).includes(glyphByIcon[icon]!), `Pill of "${title}" must render ${glyphByIcon[icon]} for "${icon}", got "${glyphClass}"`);
  }
  assert.equal(await pillIcon(unclassifiedTitle).count(), 0, "Unclassified row must render no pill icon");
  assert.equal(await pillIcon(inPlaceTitle).count(), 0, "Row whose visual was attached in place must render no stale pill icon");

  assert.equal(await page.getByRole("article", { name: visualCard.title, exact: true }).getByRole("button", { name: "Open", exact: true }).count(), 1, "Visual card must show Open pill, not quick-resolve");
  assert.equal(await page.getByRole("article", { name: secondaryOnlyTitle, exact: true }).getByRole("button", { name: "Open", exact: true }).count(), 1, "Secondary-only actions must show Open pill, not list[0] promotion");
  assert.equal(await page.getByRole("article", { name: escalatedCard.title, exact: true }).getByRole("button", { name: "Open", exact: true }).count(), 1, "Card with no declared default action must show Open pill");
  assert.equal(await page.getByRole("article", { name: "Paste VinSolutions Connect Event secret", exact: true }).getByRole("button", { name: "Open", exact: true }).count(), 1, "Secret to-do must show Open pill");
  assert.equal(await page.getByRole("article", { name: "Choose rollout channel for Friday", exact: true }).getByRole("button", { name: "Use canary", exact: true }).count(), 1, "Plain card with explicit default action shows one-click pill");

  await page.route("**/api/bootstrap", (route) => route.abort());
  await page.getByRole("button", { name: /^Updated /u }).click();
  await page.getByRole("button", { name: "Refresh failed - retry", exact: true }).waitFor();
  await page.unroute("**/api/bootstrap");
  await page.getByRole("button", { name: "Refresh failed - retry", exact: true }).click();
  await page.getByRole("button", { name: /^Updated /u }).waitFor();

  await page.getByRole("button", { name: "Show less", exact: true }).click();
  assert.equal(await page.getByRole("article").count(), 0, "Show less collapses the Inbox list");
  await page.getByRole("button", { name: `Show ${initialCount} cards`, exact: true }).click();
  assert.equal(await page.getByRole("article").count(), initialCount, "Show N cards restores all rows");

  await page.getByRole("tab", { name: "Snoozed (1)" }).click();
  await page.getByRole("article", { name: snoozedCard.title, exact: true }).waitFor();
  assert.equal(await pillIcon(snoozedCard.title).count(), 0, "Snoozed row Open pill omits action icon");
  await page.getByRole("tab", { name: `Needs you (${initialCount})` }).click();

  const quickRow = page.getByRole("article", { name: "Choose rollout channel for Friday", exact: true });
  const quickTitle = "Choose rollout channel for Friday";
  const quickCardId = runtime.cards.listInbox("active").find((c) => c.title === quickTitle)!.id;
  const snoozePosts: string[] = [];
  page.on("request", (req) => { if (req.method() === "POST" && req.url().endsWith("/snooze")) snoozePosts.push(req.url()); });
  const notNow = quickRow.getByRole("button", { name: "Not now", exact: true });
  const moreActions = quickRow.getByRole("button", { name: "More actions", exact: true });
  const focused = (locator: import("playwright").Locator) => locator.evaluate((n) => n === document.activeElement);
  const inboxHeading = page.getByRole("heading", { level: 1, name: "Inbox", exact: true });

  await moreActions.click();
  const menuButtons = await quickRow.locator(".fleet-popover button").allInnerTexts();
  assert.deepEqual(menuButtons.map((s) => s.trim()), ["Details", "Snooze"], "Overflow menu contains only Details and Snooze");
  await quickRow.getByRole("button", { name: "Details", exact: true }).focus();
  await page.keyboard.press("Escape");
  assert.equal(await focused(moreActions), true, "Dismissing the overflow with Escape returns focus to its trigger");
  const tabsStayOutOfPopovers = async (label: string) => {
    for (let i = 0; i < 3; i++) {
      await page.keyboard.press("Tab");
      assert.equal(await page.evaluate(() => !!document.activeElement?.closest(".fleet-popover")), false, `${label}: keyboard traversal must skip a dismissed popover while it fades out`);
    }
  };
  await tabsStayOutOfPopovers("Overflow");
  assert.equal(await inboxHeading.isVisible(), true, "A dismissed overflow must not run Details");
  await moreActions.click();
  await quickRow.getByRole("button", { name: "Snooze", exact: true }).click();
  await quickRow.getByRole("button", { name: "In 1 hour", exact: true }).focus();
  await page.keyboard.press("Escape");
  assert.equal(await focused(notNow), true, "Dismissing the snooze menu with Escape returns focus to its trigger");
  await tabsStayOutOfPopovers("Snooze");
  await page.waitForTimeout(300);
  assert.deepEqual(snoozePosts, [], "Dismissing the snooze menu must not submit a deferral");
  assert.equal(runtime.cards.get(quickCardId)?.snoozeUntil ?? null, null, "A dismissed snooze menu leaves the card in Needs you");

  const gateSnooze = async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    await page.route("**/api/cards/*/snooze", async (route) => { await gate; await route.continue(); });
    return release;
  };
  const quickBringBack = page.getByRole("article", { name: quickTitle, exact: true }).getByRole("button", { name: "Bring back now", exact: true });

  const releaseSnooze = await gateSnooze();
  await notNow.click();
  await quickRow.getByRole("button", { name: "In 1 hour", exact: true }).click();
  runtime.cards.snooze(quickCardId, Date.now() + 7_200_000, "Deferred from another tab");
  await page.getByRole("tab", { name: "Snoozed (2)" }).waitFor();
  await page.getByRole("tab", { name: "Snoozed (2)" }).click();
  await page.waitForTimeout(300);
  assert.equal(await quickBringBack.isDisabled(), true, "An unrelated live snooze must not release a row whose own snooze request is still in flight");
  await quickRow.locator("h3").click();
  assert.equal(await quickBringBack.isDisabled(), true, "The expanded row stays locked while the collapsed row's snooze request is in flight");
  releaseSnooze();
  await quickBringBack.click();
  await page.unroute("**/api/cards/*/snooze");
  await page.getByRole("tab", { name: `Needs you (${initialCount})` }).waitFor();
  await page.getByRole("tab", { name: `Needs you (${initialCount})` }).click();
  assert.equal(runtime.cards.get(quickCardId)?.snoozeUntil ?? null, null, "Bring back now must be the last write after the delayed snooze settles");

  const releaseExpandedSnooze = await gateSnooze();
  await quickRow.locator("h3").click();
  await notNow.click();
  await quickRow.getByRole("button", { name: "In 1 hour", exact: true }).click();
  await quickRow.getByRole("button", { name: "Close", exact: true }).click();
  await page.waitForTimeout(300);
  assert.equal(await notNow.isDisabled(), true, "The collapsed row stays locked while the expanded row's snooze request is in flight");
  releaseExpandedSnooze();
  await page.getByRole("tab", { name: "Snoozed (2)" }).waitFor();
  await page.unroute("**/api/cards/*/snooze");
  await page.getByRole("tab", { name: "Snoozed (2)" }).click();
  await quickBringBack.click();
  await page.getByRole("tab", { name: `Needs you (${initialCount})` }).waitFor();
  await page.getByRole("tab", { name: `Needs you (${initialCount})` }).click();

  const unsnoozePosts: string[] = [];
  page.on("request", (req) => { if (req.method() === "POST" && req.url().endsWith("/unsnooze")) unsnoozePosts.push(req.url()); });
  const releaseRemountSnooze = await gateSnooze();
  await notNow.click();
  await quickRow.getByRole("button", { name: "In 1 hour", exact: true }).click();
  runtime.cards.snooze(quickCardId, Date.now() + 7_200_000, "Deferred from another tab");
  await page.getByRole("tab", { name: "Snoozed (2)" }).waitFor();
  await page.getByRole("button", { name: /^Settings\b/u }).click();
  await openInbox(page, false);
  await page.getByRole("tab", { name: "Snoozed (2)" }).click();
  await page.waitForTimeout(300);
  assert.equal(await quickBringBack.isDisabled(), true, "A remounted Inbox must keep Bring back now locked while the delayed snooze is in flight");
  assert.deepEqual(unsnoozePosts, [], "No bring-back request may be sent while the delayed snooze is in flight");
  releaseRemountSnooze();
  await quickBringBack.click();
  await page.getByRole("tab", { name: `Needs you (${initialCount})` }).waitFor();
  await page.unroute("**/api/cards/*/snooze");
  assert.equal(unsnoozePosts.length, 1, "Bring back now is sent once the delayed snooze settles");
  assert.equal(runtime.cards.get(quickCardId)?.snoozeUntil ?? null, null, "Bring back now must land after the delayed snooze settles");

  await page.getByRole("tab", { name: `Needs you (${initialCount})` }).click();
  await notNow.click();
  await quickRow.getByRole("button", { name: "In 1 hour", exact: true }).waitFor();
  runtime.cards.snooze(quickCardId, Date.now() + 7_200_000, "Deferred from another tab");
  await page.getByRole("tab", { name: "Snoozed (2)" }).waitFor();
  runtime.cards.unsnooze(quickCardId);
  await page.getByRole("tab", { name: `Needs you (${initialCount})` }).waitFor();
  await quickRow.getByRole("button", { name: "In 1 hour", exact: true }).waitFor({ state: "detached", timeout: 3000 });

  const staleUi = runtime.cards.get(quickCardId)!.cardUi!;
  await notNow.click();
  await quickRow.getByRole("button", { name: "In 1 hour", exact: true }).waitFor();
  runtime.cards.hold(quickCardId, "captain", { cardUi: { summary: staleUi.summary, actions: staleUi.actions, uiState: {} }, by: "firstmate" });
  await quickRow.getByRole("button", { name: "Use canary", exact: true }).waitFor();
  await quickRow.getByRole("button", { name: "In 1 hour", exact: true }).waitFor({ state: "detached", timeout: 3000 });

  await quickRow.locator("h3").click();
  await notNow.click();
  await quickRow.getByRole("button", { name: "In 1 hour", exact: false }).waitFor();
  runtime.cards.snooze(quickCardId, Date.now() + 7_200_000, "Deferred from another tab");
  await page.getByRole("tab", { name: "Snoozed (2)" }).waitFor();
  await page.getByRole("tab", { name: "Snoozed (2)" }).click();
  await quickRow.locator("h3").click();
  await quickRow.getByRole("button", { name: "In 1 hour", exact: true }).waitFor({ state: "detached", timeout: 3000 });
  await quickBringBack.click();
  await page.getByRole("tab", { name: `Needs you (${initialCount})` }).waitFor();
  await page.getByRole("tab", { name: `Needs you (${initialCount})` }).click();

  await page.route("**/api/cards/*/resolve", (route) => route.abort());
  await quickRow.getByRole("button", { name: "Use canary", exact: true }).click();
  await quickRow.getByRole("alert").waitFor();
  assert.equal(runtime.cards.get(runtime.cards.listInbox("active").find((c) => c.title === "Choose rollout channel for Friday")!.id)?.holder, "captain", "Failed quick action must leave the card with the captain");
  await page.unroute("**/api/cards/*/resolve");
  await quickRow.getByRole("button", { name: "Use canary", exact: true }).click();
  await page.getByRole("tab", { name: `Needs you (${initialCount - 1})` }).waitFor();
  assert.equal(await quickRow.getByRole("alert").count(), 0);

  const visualRow = page.getByRole("article", { name: visualCard.title, exact: true });
  await visualRow.getByRole("button", { name: "Open", exact: true }).click();
  await visualRow.getByText("To-do cards merge review").waitFor();
  assert.equal(await visualRow.locator("[inert] [data-fleet-openui]").count(), 0, "An expanded visual is interactive");
  await visualRow.getByRole("button", { name: "Close", exact: true }).click();
  assert.equal(await visualRow.locator("[inert] [data-fleet-openui]").count(), 1, "A collapsed visual must be inert so media cannot keep playing out of sight");
  await visualRow.getByRole("button", { name: "Open", exact: true }).click();
  await visualRow.getByRole("button", { name: "Approve", exact: true }).click();
  await page.getByRole("tab", { name: `Needs you (${initialCount - 2})` }).waitFor();

  const todoRow = page.getByRole("article", { name: "Paste VinSolutions Connect Event secret", exact: true });
  await todoRow.locator("h3").click();
  await todoRow.getByRole("button", { name: "Open link", exact: true }).waitFor();
  await todoRow.locator('input[type="password"]').waitFor();
  await todoRow.locator('input[type="password"]').fill("typed-but-unsaved");
  await todoRow.getByRole("button", { name: "Close", exact: true }).click();
  assert.equal(await todoRow.locator('input[type="password"]').isVisible(), false, "Close hides the expanded surface");
  await page.getByRole("tab", { name: /^Snoozed/u }).click();
  await page.getByRole("tab", { name: /^Needs you/u }).click();
  await todoRow.getByRole("button", { name: "Open", exact: true }).click();
  assert.equal(await todoRow.locator('input[type="password"]').inputValue(), "typed-but-unsaved", "Unsaved input survives Close and tab switches while the request is active");
  await todoRow.getByRole("button", { name: "Close", exact: true }).click();

  await todoRow.getByRole("button", { name: "Not now", exact: true }).click();
  await todoRow.getByRole("button", { name: "In 1 hour", exact: true }).click();
  await page.getByRole("tab", { name: `Needs you (${initialCount - 3})` }).waitFor();
  await page.getByRole("tab", { name: /^Snoozed/u }).click();
  await todoRow.getByRole("button", { name: "Open", exact: true }).click();
  assert.equal(await todoRow.locator('input[type="password"]').inputValue(), "typed-but-unsaved", "Unsaved input survives snoozing the same prompt");
  await todoRow.getByRole("button", { name: "Close", exact: true }).click();
  await todoRow.getByRole("button", { name: "Bring back now", exact: true }).click();
  await page.getByRole("tab", { name: `Needs you (${initialCount - 2})` }).waitFor();
  await page.getByRole("tab", { name: /^Needs you/u }).click();
  await todoRow.getByRole("button", { name: "Open", exact: true }).click();
  assert.equal(await todoRow.locator('input[type="password"]').inputValue(), "typed-but-unsaved", "Unsaved input survives bringing the same prompt back");
  await todoRow.getByRole("button", { name: "Close", exact: true }).click();

  const peekRow = page.getByRole("article", { name: "Pick the release window", exact: true });
  const peekPill = peekRow.getByRole("button", { name: "Ship now", exact: true });
  await peekPill.waitFor();
  assert.equal(await peekRow.locator("[data-row-icon]").count(), 1);
  await peekRow.locator("h3").click();
  await peekRow.getByRole("button", { name: "Close", exact: true }).click();
  assert.equal(await peekPill.count(), 1, "Reading a row without leaving feedback keeps its one-click decision");
  assert.equal(await peekRow.locator("[data-row-icon]").count(), 1);

  await peekRow.locator("h3").click();
  await peekRow.getByLabel("Decision reply").fill("Hold until Monday.");
  await peekRow.getByRole("button", { name: "Close", exact: true }).click();
  assert.equal(await peekPill.count(), 0, "A pending reply draft must stop one-click resolution");
  assert.equal(await peekRow.getByRole("button", { name: "Open", exact: true }).count(), 1);
  assert.equal(await peekRow.locator("[data-row-icon]").count(), 0, "The classified action glyph must not label a different pill");
  await peekRow.getByRole("button", { name: "Open", exact: true }).click();
  await peekRow.getByLabel("Decision reply").fill("");
  await peekRow.getByRole("button", { name: "Close", exact: true }).click();
  assert.equal(await peekPill.count(), 1, "Clearing the draft restores one-click resolution");
  assert.equal(await peekRow.locator("[data-row-icon]").count(), 1);

  await peekRow.locator("h3").click();
  await peekRow.getByText("Plain decision used to prove", { exact: false }).click();
  await page.getByRole("textbox", { name: "Annotation comment" }).fill("Prefer Tuesday");
  await page.getByRole("textbox", { name: "Annotation comment" }).press("Enter");
  await peekRow.getByRole("button", { name: "Close", exact: true }).click();
  assert.equal(await peekPill.count(), 0, "A committed pin must stop one-click resolution");
  assert.equal(await peekRow.getByRole("button", { name: "Open", exact: true }).count(), 1);

  const playTitle = "Review the demo clip";
  const playEmit = await runtime.executeAxi(mateToken, [
    "card", "create", "--ask",
    "--title", playTitle,
    "--summary", "Playable clip used to prove hidden reviews stop playing.",
    "--openui", `root = Col([Title("Demo clip", "md"), Video("/api/attachments/media-demo/demo.webm", "Demo clip")])`,
    "--actions", JSON.stringify([{ id: "approve", label: "Approve", style: "primary", isDefault: true, declines: false, effect: "approve" }]),
    "--force-ask",
  ]);
  assert.equal(playEmit.exitCode, 0, playEmit.stdout);
  const playCard = runtime.cards.listInbox("active").find((c) => c.title === playTitle)!;
  const playRow = page.getByRole("article", { name: playTitle, exact: true });
  const play = (video: import("playwright").Locator) => video.evaluate(async (node: HTMLVideoElement) => {
    node.muted = true;
    node.loop = true;
    await node.play();
    await new Promise<void>((resolve) => { const check = () => (node.currentTime > 0.12 ? resolve() : setTimeout(check, 50)); check(); });
  });
  const nothingPlaying = () => page.evaluate(() => [...document.querySelectorAll("video")].every((v) => v.paused));
  await playRow.getByRole("button", { name: "Open", exact: true }).click();
  await play(playRow.locator("video"));
  assert.equal(await nothingPlaying(), false, "Fixture video must be playing before the row closes");
  await playRow.getByRole("button", { name: "Close", exact: true }).click();
  assert.equal(await nothingPlaying(), true, "Closing a row must stop its media");

  await playRow.getByRole("button", { name: "Open", exact: true }).click();
  await playRow.getByRole("button", { name: "Expand", exact: true }).click();
  const playDialog = page.getByRole("dialog", { name: `Canvas: ${playTitle}` });
  await play(playDialog.locator("video"));
  runtime.cards.snooze(playCard.id, Date.now() + 3_600_000, "Deferred 1 hour");
  await playDialog.waitFor({ state: "detached" });
  assert.equal(await nothingPlaying(), true, "Deferring a review elsewhere must close its fullscreen view and stop its media");
  runtime.cards.unsnooze(playCard.id);
  await runtime.resolveCaptainCard(playCard.id, { promptId: runtime.cards.get(playCard.id)?.cardUi?.promptId, actionId: "approve" });
  await playRow.waitFor({ state: "detached" });

  const draftRow = page.getByRole("article", { name: unclassifiedTitle, exact: true });
  await draftRow.locator("h3").click();
  await draftRow.getByLabel("Decision reply").fill("Wait for canary first.");
  await draftRow.getByRole("button", { name: "Close", exact: true }).click();
  await draftRow.getByRole("button", { name: "Open", exact: true }).click();
  await draftRow.getByLabel("Decision reply").waitFor();
  assert.equal(await draftRow.getByLabel("Decision reply").inputValue(), "Wait for canary first.", "Pending composer draft turns pill into Open and survives collapse");
  await draftRow.getByRole("button", { name: "Send", exact: true }).click();
  await page.getByRole("tab", { name: `Needs you (${initialCount - 3})` }).waitFor();

  const repeatCard = runtime.cards.create({ mate: "firstmate", title: "Deploy billing worker?", body: "Ship billing worker to prod.", state: "held", holder: "firstmate" });
  stubbedIconFails = true;
  const firstRepeatEmit = await runtime.executeAxi(mateToken, ["card", "ask", repeatCard.id, "--title", repeatCard.title, "--summary", "Ship billing worker to prod."]);
  assert.equal(firstRepeatEmit.exitCode, 0, firstRepeatEmit.stdout);
  await runtime.resolveCaptainCard(repeatCard.id, { promptId: runtime.cards.get(repeatCard.id)?.cardUi?.promptId, actionId: "approve" });
  runtime.cards.hold(repeatCard.id, "firstmate", { by: "firstmate", reason: "Re-checking" });
  const captainHeldReemit = await runtime.executeAxi(mateToken, ["card", "ask", repeatCard.id, "--title", repeatCard.title, "--summary", "Ship billing worker to prod.", "--force-ask"]);
  assert.equal(captainHeldReemit.exitCode, 0, captainHeldReemit.stdout);
  assert.equal(runtime.cards.get(repeatCard.id)?.holder, "captain");
  assert.equal(runtime.cards.get(repeatCard.id)?.cardUi?.rowIcon, undefined);
  const activePromptId = runtime.cards.get(repeatCard.id)?.cardUi?.promptId;
  assert(activePromptId, "Re-emitted card must have an active promptId");
  let iconLandedDuringScreening = false;
  repeatHook = () => {
    const updated = runtime!.cards.setRowIcon(repeatCard.id, activePromptId, "approve");
    iconLandedDuringScreening = updated?.cardUi?.rowIcon === "approve";
    return "prior_1";
  };
  const duplicateEmit = await runtime.executeAxi(mateToken, ["card", "ask", repeatCard.id, "--title", repeatCard.title, "--summary", "Ship billing worker to prod."]);
  repeatHook = undefined;
  assert.equal(iconLandedDuringScreening, true, "setRowIcon must actually land while the card is captain-held during repeat screening");
  assert.equal(runtime.cards.get(repeatCard.id)?.cardUi?.rowIcon, "approve");
  assert.match(duplicateEmit.stdout, /Bounced by repeat-decision gate/u, "An icon-only update landing while captain-held must not defeat repeat matching");

  const longToken = "release-candidate-".repeat(8) + "final";
  const longCard = runtime.cards.create({ mate: "firstmate", title: "Old title", body: "Prior rollout body that must not show", state: "held", holder: "firstmate" });
  stubbedIcon = "approve";
  const longEmit = await runtime.executeAxi(mateToken, ["card", "ask", longCard.id, "--title", longToken, "--summary", longToken, "--force-ask"]);
  assert.equal(longEmit.exitCode, 0, longEmit.stdout);
  await page.setViewportSize({ width: 390, height: 844 });
  const longRow = page.getByRole("article", { name: longToken, exact: true });
  await longRow.waitFor();
  assert.equal((await longRow.locator("p").first().innerText()).trim(), longToken, "Explicit summary equal to the title is shown, not the prior body");
  assert.equal(await longRow.getByText("Prior rollout body that must not show").count(), 0);
  const overflow = await longRow.evaluate((el) => {
    const box = el.getBoundingClientRect(), pad = parseFloat(getComputedStyle(el).paddingRight);
    const limit = box.right - pad + 0.5;
    return [...el.querySelectorAll("h3, p")].flatMap((n) => {
      const range = document.createRange();
      range.selectNodeContents(n);
      return [...range.getClientRects()].filter((r) => r.width > 0 && r.right > limit).map((r) => `${n.tagName}:${Math.round(r.right)}>${Math.round(limit)}`);
    });
  });
  assert.deepEqual(overflow, [], "Every rendered fragment of a long single-token title and summary must stay inside the phone row content");
  await page.waitForTimeout(150);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "Phone 390 Inbox must not overflow horizontally");

  assert.deepEqual(pageErrors, [], `Browser errors: ${pageErrors.join("; ")}`);
  await ctx.close();
  console.log("PASS: Inbox redesign (Jev-only icons, catch-up headline, refresh chip, compact rows, snooze moon, lean overflow, expand-in-place, show less, draft guard, repeat gate, phone 390) verified.");
} finally {
  await browser?.close().catch(() => {});
  server?.stop(true);
  await runtime?.stop().catch(() => {});
  rmSync(home, { recursive: true, force: true });
}
