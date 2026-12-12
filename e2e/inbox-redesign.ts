import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
      installFauxE2eProviders(inst.router.models);
    },
  });

  const mateToken = runtime.mintAxiToken({ role: "mate", mateId: "firstmate" });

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

  const viewEmit = await runtime.executeAxi(mateToken, [
    "emit",
    "--title", "Review new sidebar spacing mockup",
    "--summary", "Side-by-side desktop and phone comparison of the updated sidebar row spacing.",
    "--openui", `root = Col([Title("Sidebar spacing", "md"), Text("Inspect desktop and phone spacing before building.")])`,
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
  const escRes = await runtime.executeAxi(mateToken, ["escalate", escalatedCard.id]);
  assert.equal(escRes.exitCode, 0, escRes.stdout);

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
  assert.equal(iconByTitle["Paste VinSolutions Connect Event secret"], "task", "Jev must pick task icon for secret to-do");
  assert.equal(iconByTitle["To-do cards with paste-a-secret box: approve to merge"], "approve", "Jev must pick approve icon for merge approval");
  assert.equal(iconByTitle["Choose rollout channel for Friday"], "reply", "Jev must pick reply icon for choice question");
  assert.equal(iconByTitle["Review new sidebar spacing mockup"], "view", "Jev must pick view icon for visual mockup review");
  assert.equal(iconByTitle["No dashed outline when Annotate is off: approve to merge"], "approve", "Jev must pick approve icon on direct escalate");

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

    const remotePort = 14324;
    const remoteScript = `
import { webkit } from "/Users/yian/.fleet-v4/workspaces/fleet-v4/c-266/node_modules/playwright/index.mjs";
const browser = await webkit.launch();
const out = {};
try {
  for (const [vpName, viewport] of [["desktop", { width: 1440, height: 900 }], ["phone", { width: 390, height: 844 }]]) {
    for (const theme of ["dark", "light"]) {
      const ctx = await browser.newContext({ viewport, deviceScaleFactor: 2, reducedMotion: "reduce" });
      const page = await ctx.newPage();
      await page.addInitScript((t) => localStorage.setItem("fleet-theme", t), theme);
      await page.goto("http://127.0.0.1:${remotePort}");
      if (vpName === "phone") {
        await page.getByRole("button", { name: "Open navigation" }).click();
        await page.locator("dialog[open]").getByRole("button", { name: /^Inbox\\b/u }).click();
      } else {
        await page.getByRole("navigation", { name: "Main navigation" }).getByRole("button", { name: /^Inbox\\b/u }).click();
      }
      await page.getByRole("heading", { level: 1, name: "Inbox", exact: true }).waitFor();
      await page.locator("main").getByRole("article", { name: ${JSON.stringify(approveCard.title)}, exact: true }).waitFor();
      await page.waitForTimeout(250);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      if (overflow) throw new Error("Safari overflow on " + vpName + " " + theme);
      const buf = await page.screenshot();
      out["safari-" + vpName + "-" + theme + ".png"] = buf.toString("base64");
      await ctx.close();
    }
  }
} finally {
  await browser.close();
}
process.stdout.write(JSON.stringify(out));
`;
    const proc = Bun.spawn([
      "ssh", "-o", "BatchMode=yes", "-o", "ExitOnForwardFailure=yes",
      "-R", `127.0.0.1:${remotePort}:127.0.0.1:${server.port}`,
      "maverick", "/Users/yian/.local/bin/bun run -",
    ], { stdin: new Response(remoteScript), stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    assert.equal(exitCode, 0, `Safari evidence capture failed: ${stderr}`);
    const shots = JSON.parse(stdout) as Record<string, string>;
    for (const [name, b64] of Object.entries(shots)) {
      writeFileSync(join(evidenceDir, name), Buffer.from(b64, "base64"));
    }

    const videoTmp = mkdtempSync(join(tmpdir(), "fleet-inbox-video-"));
    try {
      const vCtx = await browser.newContext({
        viewport: { width: 1280, height: 800 },
        recordVideo: { dir: videoTmp, size: { width: 1280, height: 800 } },
      });
      const vPage = await vCtx.newPage();
      await vPage.addInitScript(() => localStorage.setItem("fleet-theme", "dark"));
      await vPage.goto(baseUrl);
      await openInbox(vPage, false);
      const row = vPage.getByRole("article", { name: approveCard.title, exact: true });
      await row.waitFor();
      await vPage.waitForTimeout(700);
      await row.locator("h3").click();
      await row.getByText("To-do cards merge review").waitFor();
      await vPage.waitForTimeout(900);
      await row.getByRole("button", { name: "Approve", exact: true }).click();
      await vPage.getByRole("tab", { name: "Needs you (4)" }).waitFor();
      await vPage.waitForTimeout(800);
      await vCtx.close();

      const webm = readdirSync(videoTmp).find((f) => f.endsWith(".webm"));
      assert(webm, "Playwright video recording must produce a .webm file");
      const webmPath = join(videoTmp, webm);
      const mp4Path = join(evidenceDir, "open-and-approve.mp4");
      const ff = Bun.spawnSync(["ffmpeg", "-y", "-i", webmPath, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", mp4Path], { stdout: "pipe", stderr: "pipe" });
      if (ff.exitCode === 0) {
        console.log("Recorded video:", mp4Path);
      } else {
        const destWebm = join(evidenceDir, "open-and-approve.webm");
        writeFileSync(destWebm, await Bun.file(webmPath).bytes());
        console.log("Recorded video:", destWebm);
      }
    } finally {
      rmSync(videoTmp, { recursive: true, force: true });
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
  await page.getByRole("heading", { level: 2 }).getByRole("button", { name: `${initialCount} cards`, exact: true }).waitFor();
  await page.getByRole("heading", { level: 2 }).getByRole("button", { name: "1 snoozed", exact: true }).waitFor();

  await page.getByRole("button", { name: /^Updated /u }).click();

  await page.getByRole("button", { name: "Show less", exact: true }).click();
  assert.equal(await page.locator("main article").count(), 0, "Show less collapses the Inbox list");
  await page.getByRole("button", { name: `Show ${initialCount} cards`, exact: true }).click();
  assert.equal(await page.locator("main article").count(), initialCount, "Show N cards restores the Inbox list");

  await page.getByRole("heading", { level: 2 }).getByRole("button", { name: "1 snoozed", exact: true }).click();
  await page.getByRole("article", { name: snoozedCard.title, exact: true }).waitFor();
  await page.getByRole("heading", { level: 2 }).getByRole("button", { name: `${initialCount} cards`, exact: true }).click();

  const replyRow = page.getByRole("article", { name: "Choose rollout channel for Friday", exact: true });
  await replyRow.getByRole("button", { name: "Not now", exact: true }).click();
  await replyRow.getByRole("button", { name: "In 1 hour", exact: true }).click();
  await page.getByRole("tab", { name: "Snoozed (2)" }).waitFor();
  await page.getByRole("tab", { name: "Snoozed (2)" }).click();
  const snoozedReplyRow = page.getByRole("article", { name: "Choose rollout channel for Friday", exact: true });
  await snoozedReplyRow.getByRole("button", { name: "Bring back now", exact: true }).click();
  await page.getByRole("tab", { name: `Needs you (${initialCount})` }).click();

  await replyRow.getByRole("button", { name: "More actions", exact: true }).click();
  await replyRow.getByRole("button", { name: "Roll out all", exact: true }).click();
  await page.getByRole("tab", { name: `Needs you (${initialCount - 1})` }).waitFor();

  const todoRow = page.getByRole("article", { name: "Paste VinSolutions Connect Event secret", exact: true });
  await todoRow.locator("h3").click();
  await todoRow.getByRole("button", { name: "Open link", exact: true }).waitFor();
  await todoRow.locator('input[type="password"]').waitFor();
  await todoRow.getByRole("button", { name: "Close", exact: true }).click();
  assert.equal(await todoRow.locator('input[type="password"]').count(), 0, "Close collapses the expanded card in place");

  const escRow = page.getByRole("article", { name: escalatedCard.title, exact: true });
  await escRow.locator("h3").click();
  await escRow.getByLabel("Decision reply").waitFor();
  await escRow.getByRole("button", { name: "Approve", exact: true }).click();
  await page.getByRole("tab", { name: `Needs you (${initialCount - 2})` }).waitFor();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(150);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "Phone 390 Inbox must not overflow horizontally");

  assert.deepEqual(pageErrors, [], `Browser errors: ${pageErrors.join("; ")}`);
  await ctx.close();
  console.log("PASS: Inbox redesign (Jev-picked icons, catch-up headline, refresh chip, compact rows, snooze moon, kebab menu, expand-in-place, show less, phone 390) verified.");
} finally {
  await browser?.close().catch(() => {});
  server?.stop(true);
  await runtime?.stop().catch(() => {});
  rmSync(home, { recursive: true, force: true });
}
