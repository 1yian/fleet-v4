import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, webkit } from "playwright";
import { markdownOpenUi } from "../src/ui/openIntelligentUi.tsx";
import { createFleetInstance } from "../src/cli.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { findChromeBinary } from "./cdp.ts";

const home = mkdtempSync(join(tmpdir(), "fleet-chat-scroll-"));
const runtime = await createFleetInstance({ fleetHome: home, startScheduler: false, peerDiscovery: () => [] });
const title = "Approve the release plan";
const mate = "firstmate";
const floatingTitle = "Confirm release readiness";
const createDecision = (title: string, openui: string) => {
  const card = runtime.cards.create({ mate, title, body: title, state: "held", holder: mate });
  runtime.cards.hold(card.id, "captain", {
    by: mate,
    cardUi: {
      openui,
      uiState: {},
    },
  });
  return card;
};
const card = createDecision(title, '$note = ""\nroot = Col([Markdown("Roll out once the checks pass."), Input($note, "Release note")])');
const rows = Array.from({ length: 32 }, (_, i) => [`Release checkpoint ${i + 1}`, "Ready"]);
const floating = createDecision(floatingTitle, `root = Col([Table(["Check", "Status"], ${JSON.stringify(rows)})])`);
const ts = Date.now() + 100;
runtime.getChatHistory(mate).push(
  ...Array.from({ length: 22 }, (_, i) => ({ id: `note-${i}`, mateId: mate, role: "assistant" as const, text: `Release note ${i + 1}`, ts: ts - 1000 + i })),
  { id: "decision", mateId: mate, role: "assistant", text: `root = Col([Markdown("Please review this decision."), CardEmbed("${card.id}"), CardEmbed("${floating.id}"), Markdown("I will wait for your approval.")])`, ts },
  ...Array.from({ length: 9 }, (_, i) => ({ id: `wake-${i}`, mateId: mate, role: "system" as const, text: `Fleet update ${i + 1}`, ts: ts + i + 1, fleetWake: { status: i === 8 ? "delivered" as const : "pending" as const } })),
);
const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0, webDistDir: resolve("web/dist") });
const url = `http://127.0.0.1:${server.port}`;
const args = process.argv.slice(2), shots = args.find((arg) => !arg.startsWith("--"));
const engines = process.platform === "darwin" || args.includes("--webkit") ? [webkit, chromium] : [chromium];
const selector = ".fleet-chat .overflow-y-auto";
const stream = (text: string) => runtime.bus.publish("chat.stream", { stream: { mateId: mate, busy: true, startedAt: ts, partialText: markdownOpenUi(text.replaceAll("\n", "\n\n")), activeTools: [] } });
if (shots) mkdirSync(shots, { recursive: true });
try {
  console.log(`Chat scroll engines (${process.platform}): ${engines.map((engine) => engine.name()).join(", ")}`);
  for (const engine of engines) {
    const browser = await engine.launch(engine === chromium ? { executablePath: findChromeBinary(), chromiumSandbox: process.env.FLEET_WORKER_SANDBOX !== "1" } : {});
    try {
      for (const { viewport, fallback } of [{ viewport: { width: 1280, height: 768 }, fallback: false }, { viewport: { width: 1280, height: 768 }, fallback: true }, { viewport: { width: 390, height: 844 }, fallback: false }]) {
        const label = `${engine.name()}-${viewport.width}${fallback ? "-script-sizing" : ""}`;
        const page = await browser.newPage({ viewport, deviceScaleFactor: 2, colorScheme: "dark" });
        if (fallback) {
          await page.addInitScript(() => {
            const supports = CSS.supports.bind(CSS);
            CSS.supports = ((...args: [string, string?]) => args[0] === "field-sizing" ? false : supports(...(args as [string, string]))) as typeof CSS.supports;
          });
        }
        page.setDefaultTimeout(5000);
        const errors: string[] = [];
        page.on("pageerror", (err) => errors.push(err.message));
        const initial = page.waitForResponse((r) => new URL(r.url()).pathname === `/api/chats/${mate}` && r.ok());
        await page.goto(url);
        if (fallback) await page.addStyleTag({ content: "textarea { field-sizing: fixed !important; }" });
        assert.equal((await (await initial).json()).hasEarlier, true);
        const inlineDecision = page.getByRole("article", { name: title });
        await inlineDecision.getByText("Roll out once the checks pass.").waitFor();
        const floatingDecision = page.getByRole("article", { name: floatingTitle });
        const table = floatingDecision.getByRole("table");
        await table.getByRole("cell", { name: "Release checkpoint 32", exact: true }).waitFor();
        const wakes = page.locator("[data-activity-drawer] > button");
        await wakes.getByText("Thinking", { exact: true }).waitFor();
        assert.equal(await wakes.count(), 1);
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
        const note = inlineDecision.getByRole("textbox", { name: "Release note" });
        await note.fill("Hold for QA");
        const saveDeadline = Date.now() + 5000;
        while (runtime.cards.get(card.id)?.cardUi?.uiState["$note"] !== "Hold for QA") {
          if (Date.now() > saveDeadline) assert.fail(`${label}: the embedded card should save the typed note`);
          await Bun.sleep(30);
        }
        await page.mouse.move(bounds.x + 12, bounds.y + bounds.height / 2);
        await page.mouse.wheel(0, 100000);
        await atBottom();
        const probed = [note, floatingDecision, table];
        await Promise.all(probed.map((locator) => locator.evaluate((el) => el.setAttribute("data-session-probe", "kept"))));
        const assertStableTranscript = async () => {
          const survived = await Promise.all(probed.map((locator) => locator.evaluate((el) => el.isConnected && el.getAttribute("data-session-probe") === "kept")));
          assert.deepEqual(survived, [true, true, true], `${label}: scrolling must not remount the embedded card, its table, or the field the captain is editing`);
          assert.equal(await note.inputValue(), "Hold for QA", `${label}: the typed note must survive scrolling`);
        };
        await page.mouse.move(bounds.x + 12, bounds.y + bounds.height / 2);
        await page.mouse.wheel(0, -430);
        await jump.waitFor();
        await assertStableTranscript();
        await page.waitForFunction((selector) => {
          const el = document.querySelector(selector)!;
          return el.scrollHeight - el.clientHeight - el.scrollTop >= 400;
        }, selector).catch(async () => assert.fail(`${label}: upward wheel should leave the bottom by at least 400px; reached ${(await position()).gap}px`));
        await page.mouse.wheel(0, 1000);
        await atBottom();
        await assertStableTranscript();
        await page.mouse.wheel(0, -430);
        await jump.waitFor();
        await jump.focus();
        await page.waitForFunction(() => getComputedStyle(document.querySelector('[aria-label="Jump to latest"]')!).opacity === "1");
        const up = await position();
        const button = (await jump.boundingBox())!, fade = (await page.locator(".fleet-composer-fade").boundingBox())!;
        assert(button.y >= bounds.y && button.y + button.height <= fade.y, `${label}: jump must be within the transcript and above the composer fade`);
        if (shots) await page.screenshot({ path: join(shots, `${label}-scrolled-up.png`) });
        await page.mouse.move(button.x + button.width / 2, button.y + button.height / 2);
        await page.mouse.wheel(0, 230);
        await page.waitForFunction(({ selector, top }) => document.querySelector(selector)!.scrollTop >= top + 200, { selector, top: up.top }).catch(async () => {
          assert.fail(`${label}: wheel over Jump to latest should advance the transcript from ${up.top}px; reached ${(await position()).top}px`);
        });
        assert((await position()).gap >= 160, `${label}: scrolling through the button should not jump to the bottom`);
        await page.mouse.wheel(0, 1000);
        await atBottom();
        await assertStableTranscript();
        if (shots) await page.screenshot({ path: join(shots, `${label}-bottom.png`) });

        const atBoundary = async () => {
          await page.waitForFunction((selector) => {
            const el = document.querySelector(selector)!;
            return Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop) <= 2;
          }, selector);
          assert.equal(await jump.count(), 0, `${label}: jump to latest should stay hidden while following`);
        };
        const growingReply = Array.from({ length: 12 }, (_, i) => `Streaming release detail ${i + 1}`).join("\n");
        const largeReply = Array.from({ length: 40 }, (_, i) => `Live release update ${i + 1}`).join("\n");
        stream(largeReply);
        await page.getByText("Live release update 40").waitFor();
        await atBoundary();
        const oldBottom = await position();
        stream("Shortened live reply");
        await page.getByText("Shortened live reply", { exact: true }).waitFor();
        await atBoundary();
        assert(oldBottom.top - (await position()).top > 400, `${label}: shrink must clamp the former scroll position`);
        stream(largeReply);
        await page.getByText("Live release update 40").waitFor();
        await atBoundary();
        const composer = page.getByRole("textbox", { name: "Message First Mate" });
        const singleLineHeight = (await composer.boundingBox())!.height;
        await composer.fill(Array.from({ length: 7 }, (_, i) => `Draft line ${i + 1}`).join("\n"));
        await page.waitForFunction((height) => document.querySelector(".fleet-composer textarea")!.getBoundingClientRect().height > height + 100, singleLineHeight);
        await atBoundary();
        await composer.fill(Array.from({ length: 7 }, (_, i) => `Edited draft line ${i + 1}`).join("\n"));
        await atBoundary();
        await composer.fill("");
        await atBoundary();
        await scroller.evaluate((el) => {
          document.querySelector(".fleet-composer textarea")!.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new WheelEvent("wheel", { deltaY: -300, bubbles: true }));
          el.scrollTop -= 300;
        });
        await jump.waitFor();
        await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
        assert((await position()).gap >= 250, `${label}: a real upward scroll in the same frame as composer input must release follow`);
        await jump.press("Enter");
        await atBoundary();
        const settled = { id: "settled-scroll", mateId: mate, role: "assistant" as const, text: "Settled reply after the larger live stream.", ts: ts + 12 };
        runtime.bus.publish("chat.message", { message: settled });
        runtime.bus.publish("chat.stream", { stream: { mateId: mate, busy: false, partialText: "", partialThinking: "", activeTools: [] } });
        await page.getByText(settled.text, { exact: true }).waitFor();
        await page.getByText("Live release update 40").waitFor({ state: "detached" });
        await atBoundary();
        if (shots) await page.screenshot({ path: join(shots, `${label}-settled.png`) });
        stream(largeReply);
        await page.getByText("Live release update 40").waitFor();
        await atBoundary();
        await pointAtTranscript();
        await page.mouse.wheel(0, -300);
        await jump.waitFor();
        stream("Shortened below the reading position");
        await page.getByText("Shortened below the reading position", { exact: true }).waitFor();
        await atBoundary();
        stream(largeReply);
        await page.getByText("Live release update 40").waitFor();
        await atBoundary();
        const resizeContent = (action: "add" | "remove") => scroller.evaluate(async (el, step) => {
          const content = el.firstElementChild!;
          const holder = window as typeof window & { spacer?: HTMLElement };
          if (step === "add") {
            holder.spacer = document.createElement("div");
            holder.spacer.style.height = "1200px";
            content.append(holder.spacer);
            return;
          }
          holder.spacer!.remove();
          await new Promise<void>((done) => requestAnimationFrame(() => setTimeout(done, 0)));
          holder.spacer = document.createElement("div");
          holder.spacer.style.height = "1200px";
          content.append(holder.spacer);
        }, action);
        await resizeContent("add");
        await atBoundary();
        await resizeContent("remove");
        await atBoundary();
        await page.evaluate(() => (window as typeof window & { spacer?: HTMLElement }).spacer?.remove());
        await atBoundary();
        stream(growingReply);
        await page.getByText("Streaming release detail 12").waitFor();
        await atBoundary();
        await pointAtTranscript();
        await page.mouse.wheel(0, -420);
        await jump.waitFor();
        const reading = (await position()).top;
        stream(`${growingReply}\nNew detail below the reading position`);
        await page.getByText("New detail below the reading position").waitFor();
        assert(Math.abs((await position()).top - reading) <= 2, `${label}: streaming should not pull the reader away from older content`);
        await jump.press("Enter");
        await atBoundary();

        const older = await scroller.evaluateHandle((el) => {
          const room = el.getBoundingClientRect();
          return [...el.querySelectorAll<HTMLElement>("button")].find((button) => {
            const offset = button.getBoundingClientRect().top - room.top + el.scrollTop;
            return offset > 600 && el.scrollHeight - offset > el.clientHeight * 1.5;
          }) ?? null;
        });
        assert(older.asElement(), `${label}: the transcript should have an older focusable control`);
        await older.evaluate((button) => (button as HTMLElement).focus());
        await jump.waitFor();
        const focusedAt = (await position()).top;
        stream(`${growingReply}\nDetail after keyboard focus moved up`);
        await page.getByText("Detail after keyboard focus moved up").waitFor();
        assert(Math.abs((await position()).top - focusedAt) <= 2, `${label}: focusing an older control must release bottom follow`);
        await older.dispose();
        await jump.press("Enter");
        await atBoundary();

        const reachable = await scroller.evaluateHandle((el) => {
          const room = el.getBoundingClientRect();
          return [...el.querySelectorAll<HTMLElement>("button")].find((button) => {
            const offset = button.getBoundingClientRect().top - room.top + el.scrollTop;
            return offset > 600 && el.scrollHeight - offset > el.clientHeight * 1.5;
          }) ?? null;
        });
        assert(reachable.asElement(), `${label}: the transcript should still have an older focusable control`);
        await reachable.evaluate((button) => {
          document.querySelector(".fleet-composer textarea")!.dispatchEvent(new Event("input", { bubbles: true }));
          document.querySelector(".fleet-composer textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true }));
          (button as HTMLElement).focus();
        });
        await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
        assert(await reachable.evaluate((button, el) => {
          const room = el.getBoundingClientRect(), box = button!.getBoundingClientRect();
          return box.bottom > room.top && box.top < room.bottom;
        }, (await scroller.elementHandle())!), `${label}: shift-tabbing into an older control in the frame after typing keeps it on screen`);
        await reachable.dispose();
        await jump.press("Enter");
        await atBoundary();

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
        console.log(`PASS ${label}: scroll past the table and jump, follow live resize and completion, respect upward scroll, and preserve pagination position`);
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
