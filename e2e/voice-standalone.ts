import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, devices } from "playwright";
import { createFleetInstance } from "../src/cli.ts";
import { ConfigStore } from "../src/config/store.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { findChromeBinary } from "./cdp.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

const root = resolve(".fleet-e2e");
mkdirSync(root, { recursive: true });
const home = mkdtempSync(join(root, "voice-standalone-"));
const realFetch = globalThis.fetch;
let runtime: Awaited<ReturnType<typeof createFleetInstance>> | undefined;
let server: ReturnType<typeof startFleetHttpServer> | undefined;

try {
  const config = new ConfigStore(home);
  config.update({ voice: { ...config.get().voice, provider: "groq" }, piAuthPath: join(home, "auth.json"), piTiersPath: join(home, "tiers.json") });
  const fleet = runtime = await createFleetInstance({ fleetHome: home, pollIntervalMs: 600_000, peerDiscovery: () => [], beforeStart: inst => { installFauxE2eProviders(inst.router.models, {}); } });
  fleet.secretStore.setGroqKey("gsk_synthetic_e2e_key_0000");
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url !== "https://api.groq.com/openai/v1/audio/transcriptions") return realFetch(input, init);
    return Response.json({ text: "Hello." });
  }) as typeof fetch;
  server = startFleetHttpServer(fleet, { host: "127.0.0.1", port: 0 });
  const url = `http://127.0.0.1:${server.port}`;
  const browser = await chromium.launch({ executablePath: findChromeBinary(), args: ["--no-sandbox", "--autoplay-policy=no-user-gesture-required"], env: { ...process.env, HOME: home } });
  try {
    for (const standalone of [true, false]) {
      const context = await browser.newContext({ ...devices["iPhone 13"], hasTouch: false, isMobile: false, viewport: { width: 1000, height: 800 } });
      try {
        const page = await context.newPage();
        const errors: string[] = [];
        page.on("pageerror", error => errors.push(error.message));
        page.setDefaultTimeout(10_000);
        await page.addInitScript(isStandalone => {
          Object.defineProperty(navigator, "standalone", { value: isStandalone, configurable: true });
          const audit = { acquired: 0, stopped: 0, tracks: [] as MediaStreamTrack[] };
          (window as unknown as { audit: typeof audit }).audit = audit;
          navigator.mediaDevices.getUserMedia = async () => {
            audit.acquired++;
            const audio = new AudioContext(), source = audio.createOscillator(), output = audio.createMediaStreamDestination();
            source.connect(output); source.start(); void audio.resume();
            const track = output.stream.getAudioTracks()[0]!, stopTrack = track.stop.bind(track);
            track.stop = () => { audit.stopped++; stopTrack(); void audio.close(); };
            audit.tracks.push(track);
            return output.stream;
          };
        }, standalone);
        await page.goto(url);
        const start = page.getByRole("button", { name: "Dictate message", exact: true });
        const stop = page.getByRole("button", { name: "Stop recording", exact: true });
        const meter = page.getByRole("meter", { name: "Microphone level" });
        const draft = page.getByRole("textbox", { name: "Message First Mate" });
        const audit = () => page.evaluate(() => {
          const a = (window as unknown as { audit: { acquired: number; stopped: number; tracks: MediaStreamTrack[] } }).audit;
          return { acquired: a.acquired, stopped: a.stopped, enabled: a.tracks.map(t => t.enabled) };
        });
        const take = async () => {
          await start.click(); await meter.waitFor();
          const live = await audit();
          await stop.click(); await start.waitFor();
          return live;
        };
        await draft.fill("");
        const first = await take();
        assert.deepEqual([first.acquired, first.enabled], [1, [true]]);
        const afterFirst = await audit();
        if (standalone) {
          assert.deepEqual([afterFirst.stopped, afterFirst.enabled], [0, [false]]);
          const second = await take();
          assert.deepEqual([second.acquired, second.stopped, second.enabled], [1, 0, [true]]);
          await start.click(); await meter.waitFor();
          await page.evaluate(() => {
            Object.defineProperty(document, "hidden", { value: true, configurable: true });
            document.dispatchEvent(new Event("visibilitychange"));
          });
          await start.waitFor();
          assert.equal((await audit()).stopped, 1);
          await page.evaluate(() => { Object.defineProperty(document, "hidden", { value: false, configurable: true }); });
          const third = await take();
          assert.deepEqual([third.acquired, third.enabled], [2, [false, true]]);
        } else {
          assert.deepEqual([afterFirst.stopped, afterFirst.enabled.length], [1, 1]);
          const second = await take();
          assert.deepEqual([second.acquired, second.stopped], [2, 1]);
          assert.equal((await audit()).stopped, 2);
        }
        assert.deepEqual(errors, []);
        console.log(`${standalone ? "Standalone PWA keeps the microphone warm and releases it when hidden" : "Regular browser stops the microphone after every recording"}`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
} finally {
  globalThis.fetch = realFetch;
  server?.stop(true);
  try { await runtime?.stop(); }
  finally { runtime?.cards.close(); rmSync(home, { recursive: true, force: true }); }
}
