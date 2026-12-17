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
const diagramSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="240"><rect width="240" height="240" fill="#326898"/></svg>';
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
const floating = createDecision(floatingTitle, 'root = Markdown("Confirm all checkpoints are ready.")');
const ts = Date.now() + 100;
runtime.getChatHistory(mate).push(
  ...Array.from({ length: 16 }, (_, i) => ({ id: `archive-${i}`, mateId: mate, role: "assistant" as const, text: `Archived release note ${i + 1}`, ts: ts - 2000 + i })),
  ...Array.from({ length: 22 }, (_, i) => ({ id: `note-${i}`, mateId: mate, role: "assistant" as const, text: `Release note ${i + 1}${i === 3 ? "\n\n![Reading diagram](/reading-diagram.svg)" : ""}`, ts: ts - 1000 + i })),
  { id: "decision", mateId: mate, role: "assistant", thinking: "Preparing release decisions.", text: `root = Col([Markdown("Please review this decision."), CardEmbed("${card.id}"), Table(["Check", "Status"], ${JSON.stringify(rows)}), CardEmbed("${floating.id}"), Markdown("I will wait for your approval.")])`, ts },
  ...Array.from({ length: 9 }, (_, i) => ({ id: `wake-${i}`, mateId: mate, role: "system" as const, text: `Fleet update ${i + 1}`, ts: ts + i + 1, fleetWake: { status: i === 8 ? "delivered" as const : "pending" as const } })),
);
const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0, webDistDir: resolve("web/dist") });
const url = `http://127.0.0.1:${server.port}`;
const args = process.argv.slice(2), shots = args.find((arg) => !arg.startsWith("--"));
const engines = process.platform === "darwin" || args.includes("--webkit") ? [webkit, chromium] : [chromium];
const selector = ".fleet-chat .overflow-y-auto.overscroll-y-none";
const publishStream = (partialText: string) => runtime.bus.publish("chat.stream", { stream: { mateId: mate, busy: true, startedAt: ts, partialText, activeTools: [] } });
const stream = (text: string) => publishStream(markdownOpenUi(text.replaceAll("\n", "\n\n")));
if (shots) mkdirSync(shots, { recursive: true });
try {
  console.log(`Chat scroll engines (${process.platform}): ${engines.map((engine) => engine.name()).join(", ")}`);
  for (const engine of engines) {
    const browser = await engine.launch(engine === chromium ? { executablePath: findChromeBinary(), chromiumSandbox: process.env.FLEET_WORKER_SANDBOX !== "1", ignoreDefaultArgs: ["--hide-scrollbars"] } : { executablePath: process.env.FLEET_E2E_WEBKIT });
    try {
      for (const viewport of [{ width: 1440, height: 768 }, { width: 390, height: 844 }]) {
        const label = `${engine.name()}-${viewport.width}`;
        const page = await browser.newPage({ viewport, deviceScaleFactor: 2, colorScheme: "dark", hasTouch: engine === chromium });
        const errors: string[] = [];
        page.on("pageerror", (err) => errors.push(err.message));
        const releaseReadingMedia = Promise.withResolvers<void>();
        await page.route("**/reading-diagram.svg", async (route) => {
          await releaseReadingMedia.promise;
          await route.fulfill({ contentType: "image/svg+xml", body: diagramSvg });
        });
        const initial = page.waitForResponse((r) => new URL(r.url()).pathname === `/api/chats/${mate}` && r.ok());
        await page.goto(url);
        assert.equal((await (await initial).json()).hasEarlier, true);
        const inlineDecision = page.getByRole("article", { name: title });
        await inlineDecision.getByText("Roll out once the checks pass.").waitFor();
        page.setDefaultTimeout(5000);
        const floatingDecision = page.getByRole("article", { name: floatingTitle });
        await floatingDecision.getByRole("button", { name: "Open" }).waitFor();
        const table = page.getByRole("table");
        await table.getByRole("cell", { name: "Release checkpoint 32", exact: true }).waitFor();
        const drawers = page.locator("[data-activity-drawer] > button");
        const wakes = drawers.filter({ hasText: /^Thinking\d/u });
        await wakes.getByText("Thinking", { exact: true }).waitFor();
        assert.equal(await drawers.count(), 2, "The decision prompt and the standalone wakes have separate Thinking drawers");
        const jump = page.getByRole("button", { name: "Jump to latest" });
        const scroller = page.locator(selector);
        await page.evaluate((frame) => {
          const spacers: HTMLElement[] = [];
          Object.assign(window, {
            addSpacer: (height: number) => {
              const spacer = document.createElement("div");
              spacer.style.height = `${height}px`;
              spacer.style.marginTop = "0";
              document.querySelector(frame)!.firstElementChild!.append(spacer);
              spacers.push(spacer);
              return spacer;
            },
            clearSpacers: () => spacers.splice(0).forEach((spacer) => spacer.remove()),
          });
        }, selector);
        const addSpacer = (height: number) => page.evaluate((px) => { Reflect.get(window, "addSpacer")(px); }, height);
        const clearSpacers = () => page.evaluate(() => Reflect.get(window, "clearSpacers")());
        const position = () => scroller.evaluate((el) => ({ top: el.scrollTop, gap: el.scrollHeight - el.clientHeight - el.scrollTop }));
        const scrollSettled = () => scroller.evaluate(async (el) => {
          let still = 0, last = el.scrollTop;
          const deadline = performance.now() + 5000;
          while (still < 5) {
            if (performance.now() > deadline) throw new Error("Transcript kept scrolling during the gesture");
            await new Promise(requestAnimationFrame);
            still = el.scrollTop === last ? still + 1 : 0;
            last = el.scrollTop;
          }
        });
        const detached = async () => {
          const callSite = new Error().stack;
          await jump.waitFor().catch(async () => assert.fail(`${label}: expected Jump to latest while detached; ${JSON.stringify(await position())}\n${callSite}`));
        };
        const bounds = (await scroller.boundingBox())!;
        const pointAtTranscript = async () => {
          const { x, y, height } = (await scroller.boundingBox())!;
          await page.mouse.move(x + 12, y + height / 2);
        };
        const atBottom = async () => {
          await jump.waitFor({ state: "hidden" });
          await page.waitForFunction(() => {
            const button = document.querySelector('[aria-label="Jump to latest"]');
            return !!button && getComputedStyle(button).opacity === "0" && document.activeElement !== button;
          });
          assert(Math.abs((await position()).gap) <= 2, `${label}: transcript should stay at the scroll boundary`);
          const summary = (await wakes.boundingBox())!, frame = (await scroller.boundingBox())!;
          assert(summary.y >= frame.y && summary.y + summary.height <= frame.y + frame.height, `${label}: latest wake summary should fit in view`);
        };
        await atBottom();
        const open = inlineDecision.getByRole("button", { name: "Open" });
        await open.click();
        const note = page.getByRole("dialog", { name: title }).getByRole("textbox", { name: "Release note" });
        await note.fill("Hold for QA");
        const saveDeadline = Date.now() + 5000;
        while (runtime.cards.get(card.id)?.cardUi?.uiState["$note"] !== "Hold for QA") {
          if (Date.now() > saveDeadline) assert.fail(`${label}: the embedded card should save the typed note`);
          await Bun.sleep(30);
        }
        await page.keyboard.press("Escape");
        await page.mouse.move(bounds.x + 12, bounds.y + bounds.height / 2);
        await page.mouse.wheel(0, 100000);
        await atBottom();
        const probed = [open, floatingDecision, table];
        await Promise.all(probed.map((locator) => locator.evaluate((el) => el.setAttribute("data-session-probe", "kept"))));
        const assertStableTranscript = async () => {
          const survived = await Promise.all(probed.map((locator) => locator.evaluate((el) => el.isConnected && el.getAttribute("data-session-probe") === "kept")));
          assert.deepEqual(survived, [true, true, true], `${label}: scrolling must not remount card previews or the table`);
        };
        await page.mouse.move(bounds.x + 12, bounds.y + bounds.height / 2);
        await page.mouse.wheel(0, -430);
        await detached();
        await assertStableTranscript();
        await page.waitForFunction((selector) => {
          const el = document.querySelector(selector)!;
          return el.scrollHeight - el.clientHeight - el.scrollTop >= 400;
        }, selector).catch(async () => assert.fail(`${label}: upward wheel should leave the bottom by at least 400px; reached ${(await position()).gap}px`));
        await page.mouse.wheel(0, 1000);
        await atBottom();
        await assertStableTranscript();
        await open.click();
        assert.equal(await note.inputValue(), "Hold for QA", `${label}: the typed note must survive scrolling and reopening`);
        await page.keyboard.press("Escape");
        await pointAtTranscript();
        await page.mouse.wheel(0, 100000);
        await atBottom();
        await page.mouse.wheel(0, -430);
        await detached();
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

        const atBoundary = async (stage = "following") => {
          const callSite = new Error().stack;
          await page.waitForFunction((selector) => {
            const el = document.querySelector(selector)!;
            return Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop) <= 2 && el.querySelector('[aria-label="Jump to latest"]')?.getAttribute("data-visible") === "false";
          }, selector).catch(async () => assert.fail(`${label}: ${stage} should be pinned with Jump to latest hidden; ${JSON.stringify(await position())}\n${callSite}`));
        };
        await pointAtTranscript();
        await page.mouse.wheel(0, -200);
        await detached();
        await scrollSettled();
        await page.mouse.wheel(0, Math.round((await position()).gap) - 55);
        await page.waitForFunction((selector) => {
          const el = document.querySelector(selector)!;
          const gap = el.scrollHeight - el.clientHeight - el.scrollTop;
          return gap >= 52 && gap <= 58;
        }, selector);
        assert(await jump.isVisible(), `${label}: 55px away is still outside the re-pin zone`);
        await page.mouse.wheel(0, 16);
        await atBoundary("returning within 48px");
        const incremental = await scroller.evaluate(async (el) => {
          const start = el.scrollTop;
          for (let i = 0; i < 56; i++) {
            el.scrollTop -= 1;
            await new Promise(requestAnimationFrame);
          }
          return start - el.scrollTop;
        });
        assert(incremental >= 54, `${label}: 1px upward steps must accumulate without snapping back; moved ${incremental}px`);
        await detached();
        await jump.press("Enter");
        await atBoundary("jumping after incremental upward scrolling");
        await scroller.focus();
        await page.keyboard.press("PageUp");
        await page.waitForFunction((selector) => {
          const el = document.querySelector(selector)!;
          return el.scrollHeight - el.clientHeight - el.scrollTop > el.clientHeight * 0.8;
        }, selector).catch(async () => assert.fail(`${label}: PageUp did not scroll back one page; ${JSON.stringify(await position())}`));
        await detached();
        await scrollSettled();
        await jump.press("Enter");
        await atBoundary("jumping after PageUp");

        const startGrowth = () => page.evaluate(() => {
          const spacer = Reflect.get(window, "addSpacer")(0) as HTMLElement;
          let height = 0, running = true;
          const tick = () => {
            if (!running) return;
            spacer.style.height = `${height += 8}px`;
            requestAnimationFrame(tick);
          };
          Object.assign(window, { stopGrowth: () => { running = false; Reflect.get(window, "clearSpacers")(); } });
          requestAnimationFrame(tick);
        });
        const stopGrowth = () => page.evaluate(() => Reflect.get(window, "stopGrowth")());
        const { x: paddingX, y: paddingY } = await scroller.evaluate((el) => {
          const frame = el.getBoundingClientRect();
          const x = frame.left + 4, y = frame.top + frame.height / 2;
          if (document.elementFromPoint(x, y) !== el) throw new Error("Expected bare transcript padding");
          return { x, y };
        });
        await page.mouse.move(paddingX, paddingY);
        await page.mouse.down();
        try {
          await addSpacer(180);
          await scrollSettled();
          assert((await position()).gap > 150, `${label}: holding the transcript must pause follow before focus is lost`);
          await page.evaluate(() => window.dispatchEvent(new Event("blur")));
          await atBoundary("resuming follow after blur without a pointer release");
        } finally {
          await page.mouse.up();
        }
        await clearSpacers();
        await atBoundary("removing growth after focus loss");

        if (await page.evaluate(() => CSS.supports("overflow-anchor", "auto"))) {
          await pointAtTranscript();
          await page.mouse.wheel(0, -30);
          await page.waitForFunction((frame) => {
            const el = document.querySelector(frame)!;
            return Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop - 30) <= 2;
          }, selector);
          await page.waitForTimeout(550);
          const beforeAnchor = await position();
          const aboveViewport = await scroller.evaluateHandle((el) => {
            const spacer = document.createElement("div");
            spacer.style.cssText = "height: 240px; margin-block-end: 0; overflow-anchor: none";
            el.firstElementChild!.prepend(spacer);
            return spacer;
          });
          await page.waitForFunction(({ frame, top }) => document.querySelector(frame)!.scrollTop >= top + 200, { frame: selector, top: beforeAnchor.top });
          await scrollSettled();
          assert(Math.abs((await position()).gap - beforeAnchor.gap) <= 2, `${label}: anchoring near the bottom must preserve the reading gap`);
          await addSpacer(180);
          await detached();
          await scrollSettled();
          assert(Math.abs((await position()).top - beforeAnchor.top - 240) <= 2, `${label}: growth after anchoring must not resume follow`);
          await aboveViewport.evaluate((spacer) => spacer.remove());
          await aboveViewport.dispose();
          await clearSpacers();
          await pointAtTranscript();
          await page.mouse.wheel(0, 20);
          await atBoundary("returning after passive anchoring");

          for (const [wheel, readingGap, belowHeight] of [[-30, 30, 20], [40, 60, 30]] as const) {
            const mixedResize = await scroller.evaluateHandle((el, height) => {
              const content = el.firstElementChild!;
              const above = document.createElement("div"), below = document.createElement("div");
              above.style.cssText = below.style.cssText = "margin-block-end: 0; overflow-anchor: none";
              below.style.height = `${height}px`;
              content.append(below);
              return { above, below, grow: () => {
                above.style.height = "240px";
                content.prepend(above);
                below.style.height = "0";
              } };
            }, belowHeight);
            await atBoundary("following the initial spacer growth");
            if (wheel > 0) {
              await page.mouse.wheel(0, -100);
              await page.waitForFunction((frame) => {
                const el = document.querySelector(frame)!;
                return Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop - 100) <= 2;
              }, selector);
            }
            const beforeMixedResize = await position();
            await scroller.evaluate((el, { fixture, gap }) => {
              const afterGesture = () => {
                if (Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop - gap) > 2) return;
                el.removeEventListener("scroll", afterGesture);
                requestAnimationFrame(() => requestAnimationFrame(fixture.grow));
              };
              el.addEventListener("scroll", afterGesture);
            }, { fixture: mixedResize, gap: readingGap });
            await page.mouse.wheel(0, wheel);
            await page.waitForFunction(({ frame, top }) => document.querySelector(frame)!.scrollTop >= top + 180, { frame: selector, top: beforeMixedResize.top });
            await scrollSettled();
            assert(Math.abs((await position()).gap - (readingGap - belowHeight)) <= 2, `${label}: mixed growth and shrink after wheel ${wheel} must preserve the anchored reading position; ${JSON.stringify(await position())}`);
            await addSpacer(180);
            await scrollSettled();
            assert((await position()).gap > 170, `${label}: later growth must not follow after wheel ${wheel} and mixed anchoring`);
            await mixedResize.evaluate(({ above, below }) => { above.remove(); below.remove(); });
            await mixedResize.dispose();
            await clearSpacers();
            await jump.press("Enter");
            await atBoundary("jumping after mixed anchoring");
          }
        }

        const staysDetached = async (gesture: string) => {
          await detached();
          await scrollSettled();
          assert((await position()).gap > 100, `${label}: ${gesture} during transcript growth must stay detached; ${JSON.stringify(await position())}`);
          await detached();
        };
        const returnToBottom = async (stage: string) => {
          await jump.press("Enter");
          await page.waitForTimeout(300);
          await stopGrowth();
          await atBoundary(stage);
        };
        for (const key of ["PageUp", "Shift+Space"]) {
          await scroller.focus();
          await scrollSettled();
          const before = await position();
          await startGrowth();
          await page.keyboard.press(key);
          await page.waitForFunction(({ selector, top }) => document.querySelector(selector)!.scrollTop < top - 100, { selector, top: before.top });
          await staysDetached(key);
          await returnToBottom(`jumping after ${key} during growth`);
        }
        await pointAtTranscript();
        await page.mouse.wheel(0, -300);
        await detached();
        await scrollSettled();
        const nearGap = (await position()).gap;
        assert(nearGap > 100, `${label}: expected a reading gap before returning toward the bottom; ${nearGap}px`);
        await scroller.evaluate((el) => el.addEventListener("wheel", () => requestAnimationFrame(() => { Reflect.get(window, "addSpacer")(4); }), { once: true }));
        await page.mouse.wheel(0, nearGap - 8);
        await atBoundary("returning within 48px during transcript growth");
        await addSpacer(200);
        await atBoundary("following growth after returning within 48px");
        await clearSpacers();
        await atBoundary("removing growth after returning within 48px");

        const gutter = await scroller.evaluate((el) => (el as HTMLElement).offsetWidth - el.clientWidth);
        if (gutter > 0 || engine === chromium) {
          if (gutter === 0) {
            await pointAtTranscript();
            await page.mouse.wheel(0, -100);
            await detached();
            await scrollSettled();
            await page.mouse.wheel(0, 300);
            await atBoundary("revealing overlay scrollbar");
          }
          const { x, y, width, height } = (await scroller.boundingBox())!;
          const thumbX = x + width - (gutter > 0 ? gutter / 2 : 5);
          await page.mouse.move(thumbX, y + height - 26);
          await page.mouse.down();
          await page.mouse.move(thumbX, y + height - 100, { steps: 5 });
          await detached();
          await page.mouse.move(thumbX, y + height - 2, { steps: 5 });
          await page.mouse.up();
          await atBoundary("returning with the native scrollbar thumb");
          await addSpacer(180);
          await atBoundary("following growth after returning with the native scrollbar thumb");
          await clearSpacers();
          await atBoundary("removing growth after the native scrollbar thumb returned");
          await page.mouse.move(thumbX, y + height - 26);
          await page.mouse.down();
          await page.waitForTimeout(400);
          await startGrowth();
          await page.mouse.move(thumbX, y + height - 160, { steps: 8 });
          await staysDetached("dragging a held scrollbar thumb");
          await page.mouse.up();
          await staysDetached("releasing the scrollbar thumb");
          await returnToBottom("jumping after held thumb drag during growth");
        }
        if (engine === chromium) {
          const cdp = await page.context().newCDPSession(page);
          const { x, y, height } = (await scroller.boundingBox())!, touchX = x + Math.min(400, x + 40), touchY = y + height / 2;
          await startGrowth();
          await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: touchX, y: touchY }] });
          for (let step = 1; step <= 10; step++) {
            await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: touchX, y: touchY + step * 25 }] });
            await page.waitForTimeout(20);
          }
          await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
          await staysDetached("touch drag and momentum");
          await returnToBottom("jumping after touch drag during growth");
          await cdp.detach();
        }

        await scrollSettled();
        const closedTop = (await position()).top;
        const wakeBounds = (await wakes.boundingBox())!;
        await page.mouse.click(wakeBounds.x + wakeBounds.width / 2, wakeBounds.y + wakeBounds.height / 2);
        await page.waitForFunction(({ selector, top }) => document.querySelector(selector)!.scrollTop > top + 100, { selector, top: closedTop }).catch(async () => assert.fail(`${label}: opening Thinking should expand the transcript; from ${closedTop} to ${JSON.stringify(await position())}`));
        await atBoundary("opening Thinking");
        await wakes.evaluate((button) => (button as HTMLButtonElement).click());
        await page.waitForFunction(({ selector, top }) => Math.abs(document.querySelector(selector)!.scrollTop - top) <= 2, { selector, top: closedTop }).catch(async () => assert.fail(`${label}: closing Thinking should shrink the transcript; from ${closedTop} to ${JSON.stringify(await position())}`));
        await atBoundary("collapsing Thinking");

        const growingReply = Array.from({ length: 12 }, (_, i) => `Streaming release detail ${i + 1}`).join("\n");
        const largeReply = Array.from({ length: 40 }, (_, i) => `Live release update ${i + 1}`).join("\n");
        stream(largeReply);
        await page.getByText("Live release update 40").waitFor();
        await atBoundary();
        await pointAtTranscript();
        await page.mouse.wheel(0, -60);
        await detached();
        await page.waitForFunction((selector) => {
          const el = document.querySelector(selector)!;
          return Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop - 60) <= 2;
        }, selector);
        const beforeResize = await position();
        await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
        await page.setViewportSize({ ...viewport, height: viewport.height + 24 });
        await page.waitForFunction((selector) => {
          const el = document.querySelector(selector)!;
          const gap = el.scrollHeight - el.clientHeight - el.scrollTop;
          return gap >= 32 && gap <= 40 && el.querySelector('[aria-label="Jump to latest"]')?.getAttribute("data-visible") === "true";
        }, selector).catch(async () => assert.fail(`${label}: passive resize into the re-pin zone must leave a reading gap; ${JSON.stringify({ beforeResize, afterResize: await position() })}`));
        stream(`${largeReply}\nUpdate after the detached viewport resize`);
        await page.getByText("Update after the detached viewport resize").waitFor();
        await detached();
        assert(Math.abs((await position()).top - beforeResize.top) <= 2, `${label}: growth after passive resize must not pull the reader to the bottom`);
        await jump.press("Enter");
        await page.setViewportSize(viewport);
        await atBoundary("jumping after passive viewport resize");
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
        await atBoundary("expanding the composer to seven lines");
        await composer.fill(Array.from({ length: 7 }, (_, i) => `Edited draft line ${i + 1}`).join("\n"));
        await atBoundary("editing the multiline draft");
        const beforeGrowth = await position();
        await scroller.evaluate((el, { textarea, compactHeight }) => {
          const height = el.clientHeight;
          Object.assign(window, { grown: new Promise<{ viewportGrowth: number; bottom: number }>((done) => el.addEventListener("keydown", () => requestAnimationFrame(() => {
            Reflect.get(window, "addSpacer")(340);
            textarea.style.setProperty("height", `${compactHeight}px`, "important");
            textarea.style.setProperty("min-height", "0", "important");
            done({ viewportGrowth: el.clientHeight - height, bottom: el.scrollHeight - el.clientHeight });
          }), { once: true })) });
        }, { textarea: (await composer.elementHandle())!, compactHeight: singleLineHeight });
        await scroller.focus();
        await page.keyboard.press("PageUp");
        const geometry = await page.evaluate(() => Reflect.get(window, "grown") as Promise<{ viewportGrowth: number; bottom: number }>);
        assert(geometry.viewportGrowth > 100 && geometry.bottom > beforeGrowth.top + 48, `${label}: viewport and transcript must grow together without clamping the old top; ${JSON.stringify(geometry)}`);
        await page.waitForFunction((selector) => {
          const el = document.querySelector(selector)!;
          return el.scrollHeight - el.clientHeight - el.scrollTop > el.clientHeight * 0.8;
        }, selector).catch(async () => assert.fail(`${label}: PageUp during concurrent viewport and transcript growth was pulled back to the bottom; ${JSON.stringify(await position())}`));
        await detached();
        await jump.press("Enter");
        await atBoundary();
        await clearSpacers();
        await atBoundary("removing the earlier growth");
        const noteHandle = (await open.elementHandle())!;
        const focusGrowth = await scroller.evaluate((el, target) => {
          const before = el.scrollHeight;
          Reflect.get(window, "addSpacer")(340);
          target.focus();
          return el.scrollHeight - before;
        }, noteHandle);
        assert(focusGrowth >= 300, `${label}: the focus regression must grow the transcript while focusing; grew ${focusGrowth}px`);
        const noteVisible = () => scroller.evaluate((el, target) => {
          const frame = el.getBoundingClientRect(), box = target.getBoundingClientRect();
          return box.top >= frame.top && box.bottom <= frame.bottom;
        }, noteHandle);
        await jump.waitFor().catch(async () => assert.fail(`${label}: focusing an older control during transcript growth must leave follow mode; ${JSON.stringify(await position())}`));
        await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 50)))));
        assert(await noteVisible(), `${label}: the older focused control must be visible after resize follow has run; ${JSON.stringify(await position())}`);
        await jump.press("Enter");
        await atBoundary();
        await composer.fill("");
        await clearSpacers();
        await scroller.evaluate((el, textarea) => {
          textarea.style.removeProperty("min-height");
          if (textarea.style.getPropertyPriority("height") === "important") textarea.style.removeProperty("height");
        }, (await composer.elementHandle())!);
        await atBoundary();
        const settled = { id: "settled-scroll", mateId: mate, role: "assistant" as const, text: "Settled reply after the larger live stream.", thinking: "Reviewing the release.", ts: ts + 12 };
        runtime.bus.publish("chat.message", { message: settled });
        runtime.bus.publish("chat.stream", { stream: { mateId: mate, busy: false, partialText: "", partialThinking: "", activeTools: [] } });
        await page.getByText(settled.text, { exact: true }).waitFor();
        await page.getByText("Live release update 40").waitFor({ state: "detached" });
        assert.equal(await wakes.count(), 0, `${label}: the settled answer replaces the live drawer and its grouped wakes`);
        assert.equal(await drawers.last().getAttribute("aria-expanded"), "false", `${label}: the settled reply keeps its own Thinking collapsed`);
        await atBoundary();
        if (shots) await page.screenshot({ path: join(shots, `${label}-settled.png`) });
        const shortened = `Shortened below the reading position\n\n\`\`\`text\n${"wide-example-".repeat(20)}\n\`\`\``;
        const markdownLargeReply = `${shortened}\n\n${largeReply.replaceAll("\n", "\n\n")}`;
        publishStream(markdownLargeReply);
        await page.getByText("Live release update 40").waitFor();
        await atBoundary();
        const clampWhileDetached = async () => {
          await pointAtTranscript();
          await page.mouse.wheel(0, -300);
          await detached();
          await scrollSettled();
          publishStream(shortened);
          await page.getByText("Live release update 40").waitFor({ state: "detached" });
          await scrollSettled();
          assert(Math.abs((await position()).gap) <= 2, `${label}: shrinking must clamp the detached transcript to the bottom; ${JSON.stringify(await position())}`);
          await detached();
        };
        await clampWhileDetached();
        publishStream(markdownLargeReply);
        await page.getByText("Live release update 40").waitFor();
        await scrollSettled();
        assert((await position()).gap > 300, `${label}: clamping to the bottom must not resume follow on later growth`);
        await jump.press("Enter");
        await atBoundary("jumping after content shrank and regrew");
        for (const [gesture, resume] of [
          ["downward wheel over a code block", async () => {
            const code = scroller.locator("pre").filter({ hasText: "wide-example" });
            await code.hover({ position: { x: 16, y: 10 } });
            assert(await code.evaluate((el) => el.scrollWidth > el.clientWidth && el.scrollHeight === el.clientHeight), `${label}: the code block must scroll horizontally but not vertically`);
            await page.mouse.wheel(0, 80);
          }],
          ["End", async () => { await scroller.press("End"); }],
          ["Jump to latest", async () => { await jump.press("Enter"); }],
        ] as const) {
          await clampWhileDetached();
          await resume();
          await atBoundary(`resuming at the clamped bottom with ${gesture}`);
          publishStream(markdownLargeReply);
          await page.getByText("Live release update 40").waitFor();
          await atBoundary(`following growth after ${gesture} at the clamped bottom`);
        }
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
        await detached();
        await scrollSettled();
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
        await detached();
        await scrollSettled();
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
        await composer.fill("Draft before moving focus");
        await reachable.evaluate((button) => (button as HTMLElement).focus());
        await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
        assert(await reachable.evaluate((button, el) => {
          const room = el.getBoundingClientRect(), box = button!.getBoundingClientRect();
          return box.bottom > room.top && box.top < room.bottom;
        }, (await scroller.elementHandle())!), `${label}: focusing an older control after typing keeps it on screen`);
        await reachable.dispose();
        await jump.press("Enter");
        await atBoundary();

        const isEarlier = (u: URL) => u.pathname === `/api/chats/${mate}` && u.searchParams.has("before");
        const releasePage = Promise.withResolvers<void>();
        await page.route(isEarlier, async (route) => { await releasePage.promise; await route.continue(); });
        const requested = page.waitForRequest((r) => isEarlier(new URL(r.url())));
        await pointAtTranscript();
        await page.mouse.wheel(0, 140 - (await position()).top);
        await requested.catch(async () => assert.fail(`${label}: expected an earlier page request; ${JSON.stringify(await position())}`));
        const anchor = page.getByText("Release note 19", { exact: true });
        const anchorY = (await anchor.boundingBox().catch(async () => assert.fail(`${label}: expected Release note 19 before pagination; visible history: ${(await scroller.innerText()).slice(0, 600)}`)))!.y;
        releasePage.resolve();
        await page.getByText("Release note 1", { exact: true }).waitFor();
        assert(Math.abs((await anchor.boundingBox())!.y - anchorY) <= 2, `${label}: pagination should preserve the visible note position`);
        await jump.press("Enter");
        await atBoundary("jumping after pagination");

        const releaseNextPage = Promise.withResolvers<void>();
        await page.route(isEarlier, async (route) => { await releaseNextPage.promise; await route.continue(); }, { times: 1 });
        const nextRequested = page.waitForRequest((r) => isEarlier(new URL(r.url())));
        await pointAtTranscript();
        await page.mouse.wheel(0, 140 - (await position()).top);
        await nextRequested;
        await jump.press("Enter");
        await atBoundary("jumping while the earlier page is in flight");
        await pointAtTranscript();
        await page.mouse.wheel(0, -160);
        await detached();
        await scrollSettled();
        const gapBeforePage = (await position()).gap;
        releaseNextPage.resolve();
        await page.getByText("Archived release note 1", { exact: true }).waitFor();
        await detached();
        assert(Math.abs((await position()).gap - gapBeforePage) <= 2, `${label}: the history prepend must preserve the new reading position`);
        await jump.press("Enter");
        await atBoundary("jumping after the pending page commits");

        const lateTitle = "Review the deployment checklist", lateId = `c-late-${label}`, lateTs = ts + 20;
        const lateCard = { ...runtime.cards.get(card.id)!, id: lateId, title: lateTitle };
        const media = page.getByRole("img", { name: "Deployment diagram" });
        const releaseMedia = Promise.withResolvers<void>();
        await page.route("**/deployment-diagram.svg", async (route) => {
          await releaseMedia.promise;
          await route.fulfill({ contentType: "image/svg+xml", body: diagramSvg });
        });
        runtime.bus.publish("card.held", { card: lateCard });
        runtime.bus.publish("chat.message", { message: { id: lateId, mateId: mate, role: "assistant", text: `root = Col([CardEmbed("${lateId}")])`, ts: lateTs + 1 } });
        runtime.bus.publish("chat.message", { message: { id: `${lateId}-media`, mateId: mate, role: "assistant", text: "![Deployment diagram](/deployment-diagram.svg)", ts: lateTs + 2 } });
        const arrived = page.getByRole("article", { name: lateTitle });
        await arrived.waitFor();
        await atBoundary("inline card arrival");
        const beforeMedia = (await position()).top;
        releaseMedia.resolve();
        await media.evaluate((el) => (el as HTMLImageElement).decode());
        await atBoundary("late image sizing");
        assert((await position()).top - beforeMedia > 100, `${label}: decoded media must grow the transcript`);
        await page.setViewportSize({ width: viewport.width - 30, height: viewport.height - 170 });
        await atBoundary("viewport shrink");
        await page.setViewportSize(viewport);
        await atBoundary("viewport growth");

        if (await page.evaluate(() => CSS.supports("overflow-anchor", "auto"))) {
          const diagram = page.getByRole("img", { name: "Reading diagram" }), marker = page.getByText("Release note 5", { exact: true });
          const viewportTop = (await scroller.boundingBox())!.y;
          const offset = (await marker.boundingBox())!.y - viewportTop - 4;
          await pointAtTranscript();
          await page.mouse.wheel(0, Math.round(offset));
          await detached();
          await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
          const readingY = (await marker.boundingBox())!.y, unloaded = (await diagram.boundingBox())!;
          assert(readingY >= viewportTop && readingY <= viewportTop + 8 && unloaded.y + unloaded.height <= viewportTop, `${label}: the reading note must be visible below the offscreen diagram`);
          const readingTop = (await position()).top;
          releaseReadingMedia.resolve();
          await diagram.evaluate((el) => (el as HTMLImageElement).decode());
          await page.waitForFunction(({ selector, top }) => document.querySelector(selector)!.scrollTop > top + 100, { selector, top: readingTop }).catch(async () => assert.fail(`${label}: loading the offscreen diagram should compensate the viewport from ${readingTop}px; ${JSON.stringify(await position())}`));
          assert(Math.abs((await marker.boundingBox())!.y - readingY) <= 2, `${label}: late media above the viewport must preserve the visible note`);
          await jump.press("Enter");
          await atBoundary("returning after detached image sizing");
        } else {
          releaseReadingMedia.resolve();
          await page.getByRole("img", { name: "Reading diagram" }).evaluate((el) => (el as HTMLImageElement).decode());
          await atBoundary("late image sizing without native anchoring");
        }

        const messagesPath = `**/api/chats/${mate}/messages`;
        const releasePosts = Promise.withResolvers<void>();
        await page.route(messagesPath, async (route) => {
          await releasePosts.promise;
          await route.fulfill({ json: {} });
        });
        const pendingPosts: Array<Promise<unknown>> = [];
        const sendWhileReading = async (text: string) => {
          await pointAtTranscript();
          await page.mouse.wheel(0, -360);
          await detached();
          await composer.fill(text);
          assert(await jump.isVisible(), `${label}: drafting must not return the reader to the bottom`);
          const request = page.waitForRequest(messagesPath);
          await composer.press("Enter");
          const posted = await request.catch(() => assert.fail(`${label}: send did not post "${text}"`));
          pendingPosts.push(posted.response());
          assert.equal(posted.postDataJSON().text, text);
          await page.locator(".fleet-user-message").getByText(text, { exact: true }).waitFor();
          await atBoundary(text);
        };
        runtime.bus.publish("chat.stream", { stream: { mateId: mate, busy: false, partialText: "", activeTools: [] } });
        const thinking = page.locator('[data-activity-drawer="live"]');
        await thinking.waitFor({ state: "detached" });
        await sendWhileReading("Check the deployment timeline");
        await thinking.waitFor();
        stream(largeReply);
        await page.getByText("Live release update 40").waitFor();
        await atBoundary("streaming after send");
        await sendWhileReading("Include the mobile timeline too");
        stream(`${largeReply}\nMobile deployment detail`);
        await page.getByText("Mobile deployment detail").waitFor();
        await atBoundary("streaming after steer");
        if (shots) await page.screenshot({ path: join(shots, `${label}-steered.png`) });
        releasePosts.resolve();
        await Promise.all(pendingPosts);
        assert.deepEqual(errors, []);
        console.log(`PASS ${label}: follow streams, Thinking, cards and viewport resize; respect upward scroll and pagination; snap on send and steer`);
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
