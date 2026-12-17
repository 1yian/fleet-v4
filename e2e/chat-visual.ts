import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import { createFleetInstance } from "../src/cli.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { findChromeBinary } from "./cdp.ts";
import { screenshot } from "./screenshot.ts";

const output = resolve(process.argv[2] ?? "artifacts/chat-visual");
mkdirSync(output, { recursive: true });
const home = mkdtempSync(join(tmpdir(), "fleet-chat-visual-"));
const fleet = await createFleetInstance({ fleetHome: home, startScheduler: false, peerDiscovery: () => [] });
const mate = "firstmate", ts = Date.UTC(2026, 0, 15, 12);
const seedChat = () => fleet.getChatHistory(mate).push(
  { id: "request", mateId: mate, ts, role: "user", text: "What is left before we release?" },
  { id: "response", mateId: mate, ts: ts + 1, role: "assistant", thinking: "Reviewing release readiness", text: 'root = Col([Markdown("## Release readiness\\n\\nThe desktop and mobile checks passed. **One decision remains:** pick a rollout window."), Table(["Check", "Status"], [["Browser tests", "Passed"], ["Release notes", "Ready"], ["Rollout window", "Pending"]])])' },
);
const server = startFleetHttpServer(fleet, { host: "127.0.0.1", port: 0, webDistDir: resolve("web/dist") });
const url = `http://127.0.0.1:${server.port}`;
try {
  const browser = await chromium.launch({ executablePath: findChromeBinary(), args: ["--no-sandbox"] });
  try {
    for (const reducedMotion of ["no-preference", "reduce"] as const) {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion });
      await page.route("**/api/chats/firstmate/messages", (route) => route.fulfill({ json: {} }));
      await page.goto(url);
      await page.getByRole("heading", { name: "What are we working on, captain?" }).waitFor();
      await page.evaluate(async () => {
        await document.fonts.ready;
        await Promise.allSettled(document.getAnimations().filter((a) => Number.isFinite(a.effect?.getComputedTiming().endTime)).map((a) => a.finished));
      });
      await page.screenshot({ path: join(output, `welcome-${reducedMotion}.png`) });
      const input = page.getByRole("textbox", { name: "Message First Mate" });
      await input.fill("Check the release notes");
      const positions = await input.evaluateHandle((field) => {
        const samples: number[] = [];
        const track = () => {
          samples.push(field.getBoundingClientRect().top);
          requestAnimationFrame(track);
        };
        track();
        return samples;
      });
      await input.press("Enter");
      await page.getByText("Check the release notes", { exact: true }).waitFor();
      await page.waitForFunction((samples) => samples.at(-1)! > innerHeight * 0.8, positions);
      const frames = await positions.jsonValue();
      const glided = frames.some((y) => y > frames[0]! + 2 && y < frames.at(-1)! - 2);
      assert.equal(glided, reducedMotion === "no-preference", `First send should only glide when motion is enabled: ${frames}`);
      await page.close();
    }
    seedChat();
    await screenshot(url, join(output, "page.png"), "[data-ready]");
    for (const width of [1440, 390]) for (const theme of ["light", "dark"]) {
      const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 900 }, reducedMotion: "reduce", isMobile: width === 390, hasTouch: width === 390 });
      await page.addInitScript((mode) => localStorage.setItem("fleet-theme", mode), theme);
      await page.goto(url);
      await page.getByRole("cell", { name: "Pending", exact: true }).waitFor();
      await page.getByRole("textbox", { name: "Message First Mate" }).fill("Let's review the options.");
      await page.waitForFunction(async () => {
        await document.fonts.ready;
        const send = document.querySelector<HTMLButtonElement>('[aria-label="Send message"]');
        return send && !send.disabled && getComputedStyle(send).opacity === "1";
      });
      await page.screenshot({ path: join(output, `${width}-${theme}.png`) });
      await page.close();
    }
    const streaming = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await streaming.goto(url);
    await streaming.getByRole("cell", { name: "Pending", exact: true }).waitFor();
    const startedAt = Date.now();
    const publishing = (partialText: string) => setInterval(() => fleet.bus.publish("chat.stream", { stream: { mateId: mate, busy: true, startedAt, partialText, activeTools: [] } }), 100);
    const requested: string[] = [];
    streaming.on("request", (request) => { if (new URL(request.url()).pathname === "/provisional-probe.png") requested.push(request.url()); });
    let publish = publishing("$PATH");
    try { await streaming.getByText("$PATH", { exact: true }).waitFor(); } finally { clearInterval(publish); }
    publish = publishing("Before ![Probe alt](/provisional-probe.png) after");
    try { await streaming.getByText("Probe alt").waitFor(); } finally { clearInterval(publish); }
    await streaming.waitForTimeout(300);
    assert.deepEqual(requested, [], "a live reply must not fetch Markdown images before it settles");
    fleet.bus.publish("chat.message", { message: { id: "settled-image", mateId: mate, role: "assistant", text: "Done ![Probe alt](/provisional-probe.png)", ts: Date.now() } });
    fleet.bus.publish("chat.stream", { stream: { mateId: mate, busy: false, partialText: "", partialThinking: "", activeTools: [] } });
    await streaming.waitForRequest((request) => new URL(request.url()).pathname === "/provisional-probe.png");
    await streaming.close();
  } finally { await browser.close(); }
} finally {
  server.stop(true);
  await fleet.stop();
  fleet.cards.close();
  rmSync(home, { recursive: true, force: true });
}
