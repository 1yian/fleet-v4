import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, devices } from "playwright";
import { createFleetInstance } from "../src/cli.ts";
import { ConfigStore } from "../src/config/store.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { findChromeBinary } from "./cdp.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

const transcript = "Please review the release notes.";
const draftText = "Unsent draft";
const root = resolve(".fleet-e2e");
mkdirSync(root, { recursive: true });
const home = mkdtempSync(join(root, "voice-gestures-"));
const realFetch = globalThis.fetch;
let runtime: Awaited<ReturnType<typeof createFleetInstance>> | undefined;
let server: ReturnType<typeof startFleetHttpServer> | undefined;
let uploads = 0;
let pending: ReturnType<typeof Promise.withResolvers<void>> | undefined;

try {
  const config = new ConfigStore(home);
  config.update({ voice: { ...config.get().voice, provider: "groq" }, piAuthPath: join(home, "auth.json"), piTiersPath: join(home, "tiers.json") });
  const fleet = runtime = await createFleetInstance({ fleetHome: home, pollIntervalMs: 600_000, peerDiscovery: () => [], beforeStart: inst => { installFauxE2eProviders(inst.router.models, {}); } });
  fleet.secretStore.setGroqKey("gsk_synthetic_e2e_key_0000");
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url !== "https://api.groq.com/openai/v1/audio/transcriptions") return realFetch(input, init);
    const clip = init?.body instanceof FormData && init.body.get("file");
    assert(clip instanceof File && clip.size > 0 && clip.type.startsWith("audio/"));
    uploads++;
    await pending?.promise;
    return Response.json({ text: transcript });
  }) as typeof fetch;
  server = startFleetHttpServer(fleet, { host: "127.0.0.1", port: 0 });
  const url = `http://127.0.0.1:${server.port}`;
  const browser = await chromium.launch({ executablePath: findChromeBinary(), args: ["--no-sandbox", "--autoplay-policy=no-user-gesture-required"], env: { ...process.env, HOME: home } });
  try {
    for (const phone of [false, true]) {
      const context = await browser.newContext({ ...(phone ? devices["iPhone 13"] : { viewport: { width: 1440, height: 1000 } }) });
      try {
        const page = await context.newPage();
        const errors: string[] = [];
        page.on("pageerror", error => errors.push(error.message));
        page.setDefaultTimeout(10_000);
        await page.clock.install();
        await page.addInitScript(() => {
          navigator.mediaDevices.getUserMedia = async () => {
            const audio = new AudioContext(), source = audio.createOscillator(), output = audio.createMediaStreamDestination();
            source.connect(output);
            source.start();
            void audio.resume();
            const track = output.stream.getAudioTracks()[0]!;
            const stopTrack = track.stop.bind(track);
            track.stop = () => { stopTrack(); void audio.close(); };
            return output.stream;
          };
        });
        await page.goto(url);
        const draft = page.getByRole("textbox", { name: "Message First Mate" });
        const start = page.getByRole("button", { name: "Dictate message", exact: true });
        const meter = page.getByRole("meter", { name: "Microphone level" });
        const ready = async () => {
          const alert = page.getByRole("alert");
          try { await meter.or(alert).first().waitFor(); }
          catch (error) { throw Error(`${phone ? "Phone" : "Desktop"}: ${await page.locator("form").last().ariaSnapshot()}`, { cause: error }); }
          assert(await meter.isVisible(), (await alert.allTextContents()).join(" "));
        };
        const stop = page.getByRole("button", { name: "Stop recording", exact: true });
        const send = page.getByRole("button", { name: "Send dictated message" });
        const sent = () => fleet.getChatHistory("firstmate").filter(msg => msg.role === "user").map(msg => msg.text);
        const baseline = sent().length;
        let order = 0;
        const checkSent = async () => {
          try { await page.locator(".fleet-user-message").filter({ hasText: transcript }).nth(baseline + order).waitFor(); }
          catch (error) { throw Error(`${phone ? "Phone" : "Desktop"}: expected message ${order + 1}, history ${JSON.stringify(sent())}, uploads ${uploads}\n${await page.locator("main").ariaSnapshot()}`, { cause: error }); }
          order++;
          assert.deepEqual(sent().slice(baseline), Array(order).fill(transcript));
          assert.equal(await draft.inputValue(), draftText);
          await start.waitFor();
        };
        const noDelivery = async () => {
          assert.equal(await draft.inputValue(), draftText);
          assert.equal(sent().length, baseline + order);
        };
        await draft.fill(draftText);
        if (!phone) {
          await page.evaluate(() => {
            class LocalSpeech {
              static async available({ processLocally }: { processLocally: boolean }) { return processLocally ? "available" : "unavailable"; }
              processLocally = false;
              onresult?: (event: { results: { transcript: string }[][] }) => void;
              start(track: MediaStreamTrack) {
                if (!this.processLocally || track.kind !== "audio") throw Error("Expected on-device recognition using the recording track");
                Object.assign(window, { dictate: (words: string) => this.onresult?.({ results: [[{ transcript: words }]] }) });
              }
              abort() {}
            }
            Object.defineProperty(window, "SpeechRecognition", { configurable: true, value: LocalSpeech });
          });
          const dictate = async (words: string) => {
            await page.waitForFunction(() => typeof Reflect.get(window, "dictate") === "function");
            await page.evaluate((text) => Reflect.get(window, "dictate")(text), words);
          };
          const beforePreview = uploads;
          await start.click(); await ready();
          await dictate("Please review");
          await page.waitForFunction((expected) => document.querySelector(".fleet-composer textarea")?.getAttribute("readonly") === null && (document.querySelector(".fleet-composer textarea") as HTMLTextAreaElement).value === expected, `${draftText} Please review`);
          await draft.focus();
          await draft.press("Home");
          await draft.pressSequentially("My ");
          await dictate("Please review the release");
          await page.waitForFunction((expected) => (document.querySelector(".fleet-composer textarea") as HTMLTextAreaElement).value === expected, `My ${draftText} Please review the release`);
          assert.equal(await draft.evaluate((el) => (el as HTMLTextAreaElement).selectionStart), 3);
          assert.equal(uploads, beforePreview);
          await stop.click(); await start.waitFor();
          assert.equal(await draft.inputValue(), `My ${draftText} ${transcript}`);
          assert.equal(uploads, beforePreview + 1);
          assert.equal(sent().length, baseline);
          await draft.fill(draftText);
          await page.evaluate(() => { Reflect.deleteProperty(window, "SpeechRecognition"); });
          for (const capped of [false, true]) {
            const before = uploads;
            await start.click(); await ready();
            if (capped) await page.clock.fastForward(120_000);
            else await stop.click();
            await start.waitFor();
            assert.equal(await draft.inputValue(), `${draftText} ${transcript}`);
            assert.equal(await draft.getAttribute("readonly"), null);
            assert.equal(sent().length, baseline);
            assert.equal(uploads, before + 1);
            await draft.fill(draftText);
          }
          const before = uploads;
          await start.click(); await ready();
          await page.clock.fastForward(119_000);
          await send.evaluate(node => { const button = node as HTMLButtonElement; button.click(); button.click(); });
          await page.clock.fastForward(1_000);
          await checkSent();
          assert.equal(uploads, before + 1);
        } else {
          const cdp = await context.newCDPSession(page);
          const press = async () => {
            const bounds = await start.boundingBox();
            assert(bounds);
            await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 }] });
            await ready();
          };
          const release = () => cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
          const cancel = () => cdp.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
          let before = uploads;
          await press(); await noDelivery(); assert.equal(uploads, before);
          await release(); await checkSent(); assert.equal(uploads, before + 1);

          before = uploads;
          await press(); await cancel(); await start.waitFor();
          await noDelivery(); assert.equal(uploads, before);

          await press();
          const gate = pending = Promise.withResolvers<void>();
          await page.clock.fastForward(120_000);
          await page.getByRole("status").filter({ hasText: "Transcribing" }).waitFor();
          await noDelivery();
          await release();
          pending = undefined; gate.resolve();
          await checkSent();
          assert.equal(uploads, before + 1);

          for (const discard of [false, true]) {
            before = uploads;
            await press(); await page.clock.fastForward(120_000);
            await meter.waitFor({ state: "hidden" });
            await page.getByRole("button", { name: "Release to send", exact: true }).waitFor();
            await noDelivery(); assert.equal(uploads, before + 1);
            if (discard) { await cancel(); await start.waitFor(); await noDelivery(); }
            else { await release(); await checkSent(); }
            assert.equal(uploads, before + 1);
          }
        }
        assert.deepEqual(errors, []);
        console.log(`${phone ? "Phone" : "Desktop"} voice gestures passed`);
      } finally { pending?.resolve(); pending = undefined; await context.close(); }
    }
  } finally { await browser.close(); }
} finally {
  globalThis.fetch = realFetch;
  server?.stop(true);
  try { await runtime?.stop(); }
  finally { runtime?.cards.close(); rmSync(home, { recursive: true, force: true }); }
}
