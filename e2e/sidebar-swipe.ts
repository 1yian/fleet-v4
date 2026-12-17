import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createFleetInstance } from "../src/cli.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { findChromeBinary } from "./cdp.ts";

const home = mkdtempSync(join(tmpdir(), "fleet-sidebar-swipe-"));
const runtime = await createFleetInstance({ fleetHome: home, startScheduler: false, peerDiscovery: () => [] });
const mateId = "firstmate";
runtime.getChatHistory(mateId).push(
  ...Array.from({ length: 16 }, (_, i) => ({ id: `note-${i}`, mateId, role: "assistant" as const, ts: i, text: `Release checkpoint ${i}` })),
  { id: "table", mateId, role: "assistant", ts: 17, text: "| Branch | Environment | Deployment | Revision | Status |\n|---|---|---|---|---|\n| main | Staging | Canary | 34 | Ready |" },
);
const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
try {
  const browser = await chromium.launch({ executablePath: findChromeBinary() });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    page.setDefaultTimeout(15000);
    await page.route(/^https:\/\/fonts\./, (route) => route.abort());
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const cdp = await page.context().newCDPSession(page);
    const touch = (type: "touchStart" | "touchMove" | "touchEnd" | "touchCancel", ...touchPoints: { x: number; y: number }[]) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints });
    const swipe = async (from: number, to: number, y: number) => {
      await touch("touchStart", { x: from, y });
      await touch("touchMove", { x: (from + to) / 2, y });
      await touch("touchMove", { x: to, y });
      await touch("touchEnd");
    };
    const drawer = page.getByRole("dialog", { name: "Navigation" });
    const surface = page.locator('dialog[aria-label="Navigation"]');
    const trigger = page.getByRole("button", { name: "Open navigation" });
    const close = drawer.getByRole("button", { name: "Close navigation" });
    const composer = page.getByRole("textbox", { name: "Message First Mate" });
    const opened = () => page.waitForFunction(() => document.querySelector("dialog[open] aside")?.getBoundingClientRect().left === 0);
    const openFromButton = async () => { await trigger.tap(); await opened(); };
    const closed = () => surface.waitFor({ state: "detached" });
    const edge = () => surface.locator("aside").evaluate((panel) => Math.round(panel.getBoundingClientRect().right));
    const freezeSettle = () => page.waitForFunction(() => {
      const slide = document.querySelector('dialog[aria-label="Navigation"] aside')?.getAnimations()[0];
      if (!slide) return false;
      slide.pause();
      slide.currentTime = 0;
      return true;
    });
    const noncancelableMove = (x: number, y: number, clientX: number) => page.evaluate(({ x, y, clientX }) => {
      const target = document.elementFromPoint(x, y)!;
      const touch = new Touch({ identifier: 0, target, clientX, clientY: y + 8 });
      target.dispatchEvent(new TouchEvent("touchmove", { touches: [touch], bubbles: true, cancelable: false }));
    }, { x, y, clientX });
    const composerKeepsFocus = async () => {
      assert.equal(await composer.evaluate((el) => el === document.activeElement), true, "The preview must not blur the composer");
      assert.equal(await trigger.getAttribute("aria-expanded"), "false");
      assert.equal(await drawer.count(), 0, "An uncommitted drawer is not interactive navigation");
    };
    await page.goto(server.url.href);
    await cdp.send("Page.resetNavigationHistory");
    const table = page.locator(".fleet-table-wrap");
    await table.waitFor();
    await page.evaluate(() => document.fonts.ready);

    await composer.focus();
    await touch("touchStart", { x: 128, y: 280 });
    await touch("touchMove", { x: 193, y: 284 });
    assert.equal(await edge(), 65, "The drawer follows the first part of a rightward drag");
    await touch("touchMove", { x: 258, y: 284 });
    assert.equal(await edge(), 130);
    assert.equal(await surface.evaluate((el) => getComputedStyle(el, "::before").opacity), "0.5", "Backdrop is half dimmed at half travel");
    await composerKeepsFocus();
    await touch("touchEnd");
    await opened();
    assert.equal(await close.evaluate((el) => el.matches(":focus")), true);
    await touch("touchStart", { x: 204, y: 385 });
    await touch("touchMove", { x: 74, y: 385 });
    assert.equal(await edge(), 130, "The drawer follows the finger back to the left");
    await touch("touchEnd");
    await closed();
    assert.equal(await trigger.evaluate((el) => el.matches(":focus")), true);

    await composer.focus();
    await touch("touchStart", { x: 34, y: 280 });
    await touch("touchMove", { x: 174, y: 280 });
    assert.equal(await edge(), 140);
    await composerKeepsFocus();
    await touch("touchCancel");
    await closed();
    await composerKeepsFocus();
    await touch("touchStart", { x: 92, y: 280 });
    await touch("touchMove", { x: 136, y: 280 });
    assert.equal(await edge(), 44);
    await composerKeepsFocus();
    await page.waitForTimeout(160);
    await touch("touchEnd");
    await freezeSettle();
    assert.equal(await edge(), 44, "Retry while the short swipe is still retracting");
    await touch("touchStart", { x: 92, y: 280 });
    await touch("touchMove", { x: 242, y: 280 });
    assert.equal(await edge(), 194, "The opening retry adds finger travel to the visible edge");
    await composerKeepsFocus();
    await touch("touchEnd");
    await opened();
    await close.tap();
    await closed();

    const commands = page.getByRole("combobox", { name: "Search commands" });
    for (const previewing of [true, false]) {
      await touch("touchStart", { x: 92, y: 280 });
      if (previewing) {
        await touch("touchMove", { x: 242, y: 280 });
        assert.equal(await edge(), 150);
      }
      await page.keyboard.press("Control+k");
      await commands.waitFor();
      if (!previewing) await touch("touchMove", { x: 242, y: 280 });
      await touch("touchEnd");
      await closed();
      assert.equal(await commands.evaluate((el) => el.matches(":focus")), true, "Navigation must not take focus from the palette");
      await page.keyboard.press("Control+k");
      await commands.waitFor({ state: "hidden" });
    }

    await swipe(10, 194, 280);
    assert.equal(await drawer.isVisible(), false, "Leave the native back gesture alone");
    await touch("touchStart", { x: 70, y: 280 }, { x: 70, y: 370 });
    await touch("touchMove", { x: 240, y: 280 }, { x: 240, y: 370 });
    await touch("touchEnd");
    assert.equal(await drawer.isVisible(), false, "Ignore multi-touch");

    await page.getByText("Release checkpoint 15").evaluate((el) => window.getSelection()!.selectAllChildren(el));
    await swipe(85, 245, 280);
    assert.equal(await drawer.isVisible(), false, "Leave selected text alone");
    await page.evaluate(() => window.getSelection()!.removeAllRanges());
    const box = (await composer.boundingBox())!;
    await swipe(box.x + 20, box.x + 190, box.y + box.height / 2);
    assert.equal(await drawer.isVisible(), false, "Do not swipe over the composer");
    await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.style.cssText = "position: fixed; top: 200px; left: 25px; z-index: 10";
      document.querySelector("main")!.append(canvas);
    });
    await swipe(64, 244, 280);
    assert.equal(await drawer.isVisible(), false, "Canvas owns its gestures");
    await page.locator("main canvas").evaluate((el) => el.remove());

    const row = (await table.boundingBox())!;
    await table.evaluate((el) => { el.scrollLeft = 160; });
    assert.equal(await table.evaluate((el) => el.scrollLeft), 160);
    await swipe(80, 250, row.y + row.height / 2);
    await page.waitForFunction(() => document.querySelector(".fleet-table-wrap")!.scrollLeft < 80);
    assert.equal(await drawer.isVisible(), false, "Horizontal swipes scroll wide tables");
    const transcript = page.locator(".fleet-chat .overflow-y-auto.overscroll-y-none");
    const top = await transcript.evaluate((el) => el.scrollTop);
    await touch("touchStart", { x: 100, y: 230 });
    await touch("touchMove", { x: 106, y: 290 });
    await touch("touchMove", { x: 230, y: 460 });
    await touch("touchEnd");
    await page.getByRole("button", { name: "Jump to latest" }).waitFor();
    await page.waitForFunction(({ el, top }) => el.scrollTop < top - 80, { el: (await transcript.elementHandle())!, top });
    assert.equal(await drawer.isVisible(), false);

    for (const dismissing of [false, true]) {
      if (dismissing) await openFromButton();
      for (const live of [false, true]) {
        const x = dismissing ? 204 : 92, y = dismissing ? 385 : 280;
        const direction = dismissing ? -1 : 1;
        await touch("touchStart", { x, y });
        if (live) {
          await touch("touchMove", { x: x + 130 * direction, y });
          assert.equal(await edge(), 130);
        }
        await noncancelableMove(x, y, x + 135 * direction);
        await touch("touchMove", { x: x + 155 * direction, y });
        await touch("touchEnd");
        if (dismissing) await opened();
        else await closed();
      }
      if (dismissing) {
        assert.equal(await close.evaluate((el) => el.matches(":focus")), true);
        await close.tap();
        await closed();
      }
    }

    await openFromButton();
    await touch("touchStart", { x: 204, y: 385 });
    await touch("touchMove", { x: 124, y: 385 });
    await touch("touchCancel");
    await freezeSettle();
    assert.equal(await edge(), 180);
    await touch("touchStart", { x: 160, y: 385 });
    await touch("touchMove", { x: 135, y: 385 });
    assert.equal(await edge(), 155, "The dismissal retry moves left from the visible edge");
    await page.waitForTimeout(160);
    await touch("touchEnd");
    await closed();

    await openFromButton();
    await swipe(343, 145, 390);
    await closed();
    await openFromButton();
    await page.touchscreen.tap(362, 400);
    await closed();
    await openFromButton();
    await page.keyboard.press("Escape");
    await closed();
    await openFromButton();
    await drawer.getByRole("button", { name: "Open command palette" }).tap();
    await closed();
    await swipe(75, 260, 460);
    assert.equal(await drawer.isVisible(), false);
    assert.equal(await commands.evaluate((el) => el.matches(":focus")), true);
    await page.keyboard.press("Escape");
    await commands.waitFor({ state: "hidden" });
    assert.equal(await trigger.evaluate((el) => el.matches(":focus")), true, "Focus returns after leaving the palette");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await trigger.tap();
    await close.tap();
    await closed();
    await trigger.tap();
    await drawer.getByRole("button", { name: "Inbox" }).tap();
    await closed();
    await page.getByRole("heading", { name: "Inbox" }).waitFor();
    await openFromButton();
    await page.setViewportSize({ width: 1440, height: 900 });
    await closed();
    const desktop = page.getByRole("navigation", { name: "Main navigation" });
    await desktop.waitFor();
    await page.waitForFunction(() => document.querySelector(".fleet-sidebar-shell")?.getBoundingClientRect().width === Number(localStorage.getItem("fleet-sidebar-width")));
    const before = await desktop.boundingBox();
    await swipe(422, 740, 480);
    assert.equal(await drawer.isVisible(), false);
    assert.equal(await trigger.isVisible(), false);
    assert.deepEqual(await desktop.boundingBox(), before);
    assert.deepEqual(errors, []);
    console.log("PASS: Live mobile drawer, native scrolling and input gestures, dismissal, focus and desktop navigation.");
  } finally { await browser.close(); }
} finally {
  server.stop(true);
  await runtime.stop();
  runtime.cards.close();
  rmSync(home, { recursive: true, force: true });
}
