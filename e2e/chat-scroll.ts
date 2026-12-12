import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, webkit } from "playwright";
import { createFleetInstance } from "../src/cli.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { findChromeBinary } from "./cdp.ts";

const home = mkdtempSync(join(tmpdir(), "fleet-chat-scroll-"));
const runtime = await createFleetInstance({ fleetHome: home, startScheduler: false, peerDiscovery: () => [] });
const title = "Approve the release plan";
const mate = "firstmate";
const card = runtime.cards.create({ mate, title, body: title, state: "held", holder: mate });
runtime.cards.hold(card.id, "captain", {
  by: mate, emitted: true,
  cardUi: {
    openui: `root = Col([${Array.from({ length: 32 }, (_, i) => `Text("Release checkpoint ${i + 1}: verify readiness")`).join(",")}])`,
    actions: [{ id: "approve", label: "Approve", style: "primary", isDefault: true, declines: false, effect: "approve" }],
    uiState: {},
  },
});
const ts = Date.now() + 100;
runtime.getChatHistory(mate).push(
  ...Array.from({ length: 22 }, (_, i) => ({ id: `note-${i}`, mateId: mate, role: "assistant" as const, text: `Release note ${i + 1}`, ts: ts - 1000 + i })),
  { id: "decision", mateId: mate, role: "assistant", text: `Please review this decision.\n\n[[card:${card.id}]]\n\nI will wait for your approval.`, ts },
  ...Array.from({ length: 9 }, (_, i) => ({ id: `wake-${i}`, mateId: mate, role: "system" as const, text: `Fleet update ${i + 1}`, ts: ts + i + 1, fleetWake: { status: i === 8 ? "delivered" as const : "pending" as const } })),
);
const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0, webDistDir: resolve("web/dist") });
const url = `http://127.0.0.1:${server.port}`;
const shots = process.argv[2];
const selector = ".fleet-chat .overflow-y-auto";
const stream = (text: string) => runtime.bus.publish("chat.stream", { stream: { mateId: mate, busy: true, startedAt: ts, partialText: text, partialThinking: "", activeTools: [] } });
if (shots) mkdirSync(shots, { recursive: true });
try {
  for (const engine of [webkit, chromium]) {
    const browser = await engine.launch(engine === chromium ? { executablePath: findChromeBinary(), chromiumSandbox: process.env.FLEET_WORKER_SANDBOX !== "1" } : {});
    try {
      for (const viewport of [{ width: 1280, height: 768 }, { width: 390, height: 844 }]) {
        const label = `${engine.name()}-${viewport.width}`;
        const page = await browser.newPage({ viewport, deviceScaleFactor: 2, colorScheme: "dark" });
        page.setDefaultTimeout(5000);
        const errors: string[] = [];
        page.on("pageerror", (err) => errors.push(err.message));
        const initial = page.waitForResponse((r) => new URL(r.url()).pathname === `/api/chats/${mate}` && r.ok());
        await page.goto(url);
        assert.equal((await (await initial).json()).hasEarlier, true);
        const decision = page.locator(".fleet-inline-decision").getByRole("article", { name: title });
        await decision.getByText("Release checkpoint 32: verify readiness").waitFor();
        const wakes = page.locator("[data-fleet-activity]:not([open])").getByText("9 Fleet wakes · 0 skipped");
        await wakes.waitFor();
        const jump = page.getByRole("button", { name: "Jump to latest" });
        const scroller = page.locator(selector);
        const position = () => scroller.evaluate((el) => ({ top: el.scrollTop, gap: el.scrollHeight - el.clientHeight - el.scrollTop }));
        const bounds = (await scroller.boundingBox())!;
        const pointAtTranscript = () => page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
        const atBottom = async () => {
          await jump.waitFor({ state: "hidden" });
          await page.waitForFunction(() => {
            const button = document.querySelector('[aria-label="Jump to latest"]');
            return !!button && getComputedStyle(button).opacity === "0" && document.activeElement !== button;
          });
          assert(Math.abs((await position()).gap) <= 2, `${label}: transcript should stay at the scroll boundary`);
          const summary = (await wakes.boundingBox())!;
          assert(summary.y >= bounds.y && summary.y + summary.height <= bounds.y + bounds.height, `${label}: latest wake summary should fit in view`);
        };
        await atBottom();
        await pointAtTranscript();
        await page.mouse.wheel(0, -430);
        await jump.waitFor();
        await jump.focus();
        const up = await position();
        assert(up.gap >= 400, `${label}: upward scroll should leave the bottom`);
        const button = (await jump.boundingBox())!;
        await page.mouse.move(button.x + button.width / 2, button.y + button.height / 2);
        await page.mouse.wheel(0, 230);
        await page.waitForFunction(({ selector, top }) => document.querySelector(selector)!.scrollTop >= top + 200, { selector, top: up.top }).catch(async () => {
          assert.fail(`${label}: wheel over Jump to latest should advance the transcript from ${up.top}px; reached ${(await position()).top}px`);
        });
        assert((await position()).gap >= 160, `${label}: scrolling through the button should not jump to the bottom`);
        await page.mouse.wheel(0, 1000);
        await atBottom();
        if (shots) await page.screenshot({ path: join(shots, `${label}-bottom.png`) });

        const growingReply = Array.from({ length: 12 }, (_, i) => `Streaming release detail ${i + 1}`).join("\n");
        stream(growingReply);
        await page.getByText("Streaming release detail 12").waitFor();
        await page.waitForFunction((selector) => {
          const el = document.querySelector(selector)!;
          return Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop) <= 2;
        }, selector);
        await pointAtTranscript();
        await page.mouse.wheel(0, -420);
        await jump.waitFor();
        const reading = (await position()).top;
        stream(`${growingReply}\nNew detail below the reading position`);
        await page.getByText("New detail below the reading position").waitFor();
        assert(Math.abs((await position()).top - reading) <= 2, `${label}: streaming should not pull the reader away from older content`);
        await jump.press("Enter");
        await atBottom();

        const isEarlier = (u: URL) => u.pathname === `/api/chats/${mate}` && u.searchParams.has("before");
        const releasePage = Promise.withResolvers<void>();
        await page.route(isEarlier, async (route) => { await releasePage.promise; await route.continue(); });
        const requested = page.waitForRequest((r) => isEarlier(new URL(r.url())));
        await page.mouse.wheel(0, 140 - (await position()).top);
        await requested;
        const anchor = page.getByText("Release note 19", { exact: true });
        const anchorY = (await anchor.boundingBox())!.y;
        releasePage.resolve();
        await page.getByText("Release note 1", { exact: true }).waitFor();
        assert(Math.abs((await anchor.boundingBox())!.y - anchorY) <= 2, `${label}: pagination should preserve the visible note position`);
        assert.deepEqual(errors, []);
        console.log(`PASS ${label}: scroll through the focused jump button, reach latest, follow streaming, and preserve pagination position`);
        await page.close();
      }
    } finally {
      await browser.close();
    }
  }
} finally {
  server.stop(true);
  await runtime.stop();
  runtime.cards.close();
  rmSync(home, { recursive: true, force: true });
}
