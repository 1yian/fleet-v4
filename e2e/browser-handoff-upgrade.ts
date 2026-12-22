import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { findChromeBinary } from "./cdp.ts";
import type { BrowserState } from "../src/browser/session.ts";
import { createFleetInstance } from "../src/cli.ts";
import { ConfigStore } from "../src/config/store.ts";
import type { ChatMessage } from "../src/harness/runtime.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { installReviewFixture } from "../test-support/reviewFixture.ts";

const root = mkdtempSync(join(tmpdir(), "fleet-handoff-upgrade-"));
const bin = join(root, "bin"), note = "Please sign in to the journal.";
installReviewFixture(bin);
process.env.PATH = `${bin}:${process.env.PATH}`;
process.env.REVIEW_HOME = root;

const browser = await chromium.launch({ executablePath: findChromeBinary(), headless: true, args: ["--no-sandbox"] });
try {
  for (const representation of ["plain", "text block", "visual block", "attached UI", "stateful", "prose only", "retry repair"] as const) {
    const home = join(root, representation);
    new ConfigStore(home).update({ piAuthPath: join(home, "auth.json"), piTiersPath: join(home, "tiers.json") });
    let cardId = "", legacy: ChatMessage | undefined;
    const runtime = await createFleetInstance({ fleetHome: home, peerDiscovery: () => [], startScheduler: false, beforeStart(instance) {
      cardId = instance.cards.requestBrowserHandoff(note).id;
      if (representation === "retry repair") return;
      const number = Number(cardId.slice(2)), program = `root = Col([handoff])\nhandoff = CardEmbed(${number})`;
      const message: ChatMessage = { id: "legacy-reply", mateId: "firstmate", role: "assistant", ts: 1, text: `Please take over browser for #${number}.` };
      legacy = representation === "plain" ? { ...message, text: `root = CardEmbed(" ${cardId.toUpperCase()} ")` }
        : representation === "text block" ? { ...message, turnContent: [{ type: "text", text: program }] }
        : representation === "visual block" ? { ...message, turnContent: [{ type: "visual", version: 1, turnId: "turn", partId: "part", seq: 1, kind: "visual", payload: { openui: program }, fallbackText: message.text }] }
        : representation === "attached UI" ? { ...message, ui: { openui: `root = CardEmbed("#${number}")` } }
        : representation === "stateful" ? { ...message, text: `$show = false\nroot = $show ? Col([CardEmbed(${number}), Button("Hide old preview", @Set($show, false))]) : Button("Show old preview", @Set($show, true))`, ui: { uiState: { "$show": true } } }
        : message;
      const chats = join(home, "harness", "chats");
      mkdirSync(chats, { recursive: true });
      writeFileSync(join(chats, "firstmate.json"), JSON.stringify([legacy]));
    } });
    const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(7000);
    try {
      const chat = async () => {
        const response = await fetch(new URL("/api/chats/firstmate", server.url));
        assert.equal(response.status, 200);
        return ((await response.json()) as { messages: ChatMessage[] }).messages;
      };
      const token = runtime.mintAxiToken({ role: "mate", mateId: "firstmate", captain: true });
      const request = (requestNote: string) => fetch(new URL("/api/browser/handoff", server.url), {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ note: requestNote }),
      });
      const acceptedRetry = async () => {
        const retry = await request(note);
        assert.equal(retry.status, 200);
        assert.deepEqual(await retry.json(), { cardId, note });
      };
      if (representation === "retry repair") {
        assert.deepEqual(await chat(), []);
        const conflict = await request("Please sign in to a different site.");
        assert.equal(conflict.status, 409);
        assert.deepEqual(await conflict.json(), { cardId, note });
        assert.deepEqual(await chat(), [], "A rejected conflict must not repair the missing chat row");
        await acceptedRetry();
      } else await runtime.start();

      const initial = await chat();
      if (legacy) assert.deepEqual(initial.find((message) => message.id === legacy?.id), legacy);
      const preview: BrowserState = { status: "ready", host: "fixture", tabs: [], controller: "agent", mobile: false, surface: "fixture", handoff: { cardId, note } };
      await page.route((url) => url.pathname === "/api/browser/stream", (route) => route.fulfill({
        contentType: "text/event-stream",
        body: `retry: 60000\nevent: state\ndata: ${JSON.stringify(preview)}\n\n`,
      }));
      await page.goto(server.url.href);
      const takeover = page.locator(".fleet-transcript").getByRole("article", { name: "Browser" }).filter({ hasText: note }).getByRole("button", { name: "Take over browser", exact: true });
      const assertTakeover = async () => {
        await takeover.first().waitFor();
        assert.equal(await takeover.count(), 1, representation);
        assert.equal(await takeover.isEnabled(), true, representation);
      };
      await assertTakeover();
      const changeLegacyUi = async (button: string, next: string) => {
        const saved = page.waitForResponse((res) => res.request().method() === "PATCH" && res.url().endsWith("/legacy-reply/ui-state") && res.ok());
        await page.getByRole("button", { name: button, exact: true }).click();
        await saved;
        await page.getByRole("button", { name: next, exact: true }).waitFor();
        await assertTakeover();
      };
      if (representation === "stateful") await changeLegacyUi("Hide old preview", "Show old preview");
      const beforeRetry = await chat();
      await acceptedRetry();
      assert.deepEqual(await chat(), beforeRetry, `Retry changed the chat for ${representation}`);
      await page.reload();
      await assertTakeover();
      if (representation === "retry repair") {
        const reclaim = () => runtime.executeAxi(token, ["browser", "reclaim"]);
        assert.match((await reclaim()).stdout, /status: already_released/);
        const take = (cardId?: string) => fetch(new URL("/api/browser/control", server.url), {
          method: "POST", headers: { "Content-Type": "application/json", Origin: server.url.origin }, body: JSON.stringify({ action: "take", cardId }),
        });
        assert.equal((await take(cardId)).status, 200);
        const cancel = await runtime.executeAxi(token, ["card", "cancel", cardId, "--reason", "No longer needed"]);
        assert.equal(cancel.exitCode, 0, cancel.stdout);
        assert.match((await reclaim()).stdout, /status: already_released/);
        assert.equal((await take()).status, 200);
        assert.match((await reclaim()).stdout, /status: reclaimed/);
        assert.equal((await request(note)).status, 201);
        console.log("PASS: reclaim leaves previews open, cancel releases a takeover and standalone reclaim permits the next request");
      }
      if (representation === "stateful") {
        await changeLegacyUi("Show old preview", "Hide old preview");
        runtime.cards.handBackBrowser(cardId, "fixture-tab");
        await page.reload();
        const legacyRow = page.locator(".fleet-transcript [data-transcript-row]").filter({ has: page.getByRole("button", { name: "Hide old preview", exact: true }) });
        await legacyRow.getByRole("article", { name: "Browser" }).getByRole("status").getByText("Handed back", { exact: true }).waitFor();
        assert.equal(await takeover.count(), 0);
      }
    } finally {
      await page.close();
      server.stop(true);
      await runtime.stop();
      runtime.cards.close();
    }
  }
  console.log("PASS: one inline takeover across upgrades, state changes and retries; legacy handback status preserved; conflicts leave chat unchanged");
} finally {
  await browser.close();
  rmSync(root, { recursive: true, force: true });
}
