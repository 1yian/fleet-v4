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
    const trigger = page.getByRole("button", { name: "Open navigation" });
    const close = drawer.getByRole("button", { name: "Close navigation" });
    const opened = () => page.waitForFunction(() => document.querySelector("dialog[open] aside")?.getBoundingClientRect().left === 0);
    const openFromButton = async () => { await trigger.tap(); await opened(); };
    const closed = () => drawer.waitFor({ state: "hidden" });
    const edge = () => drawer.locator("aside").evaluate((panel) => Math.round(panel.getBoundingClientRect().right));
    await page.goto(server.url.href);
    const table = page.locator(".fleet-table-wrap");
    await table.waitFor();
    await page.evaluate(() => document.fonts.ready);

    await touch("touchStart", { x: 128, y: 280 });
    await touch("touchMove", { x: 193, y: 284 });
    assert.equal(await edge(), 65, "The drawer follows the first part of a rightward drag");
    await touch("touchMove", { x: 258, y: 284 });
    assert.equal(await edge(), 130);
    assert.equal(await drawer.evaluate((el) => getComputedStyle(el, "::before").opacity), "0.5", "Backdrop is half dimmed at half travel");
    await touch("touchEnd");
    await opened();
    assert.equal(await close.evaluate((el) => el.matches(":focus")), true);
    await touch("touchStart", { x: 204, y: 385 });
    await touch("touchMove", { x: 74, y: 385 });
    assert.equal(await edge(), 130, "The drawer follows the finger back to the left");
    await touch("touchEnd");
    await closed();
    assert.equal(await trigger.evaluate((el) => el.matches(":focus")), true);

    await touch("touchStart", { x: 34, y: 280 });
    await touch("touchMove", { x: 174, y: 280 });
    assert.equal(await edge(), 140);
    await touch("touchCancel");
    await closed();
    await touch("touchStart", { x: 92, y: 280 });
    await touch("touchMove", { x: 136, y: 280 });
    assert.equal(await edge(), 44);
    await page.waitForTimeout(160);
    await touch("touchEnd");
    await closed();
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
    const composer = page.getByRole("textbox", { name: "Message First Mate" });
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
    assert((await transcript.evaluate((el) => el.scrollTop)) < top - 80, "Vertical swipes scroll the transcript");
    assert.equal(await drawer.isVisible(), false);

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
    assert.equal(await page.getByRole("combobox").evaluate((el) => el.matches(":focus")), true);
    await page.keyboard.press("Escape");
    await page.getByRole("combobox").waitFor({ state: "hidden" });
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
