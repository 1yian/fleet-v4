import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:https";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, devices, webkit, type Page } from "playwright";
import { installFauxE2eProviders } from "./fauxModels.ts";
import { createFleetInstance } from "../src/cli.ts";
import type { HostConfig } from "../src/config/schema.ts";
import { runOnHost, shellQuote } from "../src/runner/hosts.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { findChromeBinary } from "./cdp.ts";

const fixture = resolve(process.env.FLEET_VOICE_WAV ?? "artifacts/voice-stream/sample.wav");
const results = resolve("artifacts/voice-stream");
const expected = "after early nightfall the yellow lamps would light up here and there the squalid quarter of the brothels";
const words = (text: string) => text.toLowerCase().match(/[a-z]+/gu) ?? [];
const wordDistance = (a: string[], b: string[]) => {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = a[i - 1] === b[j - 1] ? prev[j - 1]! : 1 + Math.min(prev[j]!, next[j - 1]!, prev[j - 1]!);
    prev = next;
  }
  return prev[b.length]!;
};
const assertTranscript = (actual: string) => {
  const got = words(actual), want = words(`draft ${expected}`);
  assert(wordDistance(got, want) <= 1, `Expected "${want.join(" ")}" (<=1 word diff), got "${got.join(" ")}"`);
};
const sample = Uint8Array.from(await Bun.file(fixture).bytes());
assert(sample.length > 0, "Voice fixture is empty");
mkdirSync(results, { recursive: true });
const home = mkdtempSync(join(tmpdir(), "fleet-stream-e2e-"));
let runtime: Awaited<ReturnType<typeof createFleetInstance>> | undefined;
let remote: HostConfig | undefined;
let proxy: ReturnType<typeof createServer> | undefined;
let server: ReturnType<typeof startFleetHttpServer> | undefined;
try {
  runtime = await createFleetInstance({ fleetHome: home, pollIntervalMs: 600_000, peerDiscovery: () => [], beforeStart: inst => { installFauxE2eProviders(inst.router.models, {}); } });
  const cert = join(home, "cert.pem"), key = join(home, "key.pem");
  const openssl = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=localhost"], { stderr: "ignore" });
  assert.equal(openssl.exitCode, 0);
  const target = process.env.FLEET_VOICE_REMOTE;
  if (target) {
    const host = { ...runtime.configStore.getLocalHost(), id: "voice-remote", label: target, sshTarget: target };
    const temp = await runOnHost(host, "mktemp -d /tmp/fleet-stream-e2e.XXXXXXXX");
    const fleetHome = temp.stdout.trim().split("\n").at(-1) ?? "";
    if (/^\/tmp\/fleet-stream-e2e\.\w+$/u.test(fleetHome)) remote = { ...host, fleetHome };
    assert(temp.ok && remote, "Could not set up isolated remote voice directory");
    runtime.configStore.update({ hosts: [remote] });
  }
  let listenerPort: number;
  proxy = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (incoming, outgoing) => {
    const upstream = request({ host: "127.0.0.1", port: listenerPort, path: incoming.url, method: incoming.method, headers: incoming.headers }, response => {
      outgoing.writeHead(response.statusCode ?? 502, response.headers);
      response.pipe(outgoing);
      outgoing.on("close", () => response.destroy());
    });
    upstream.on("error", () => outgoing.destroy());
    incoming.pipe(upstream);
  });
  proxy.on("upgrade", (req, socket, head) => {
    const upstream = connect(listenerPort, "127.0.0.1", () => {
      upstream.write(`${req.method} ${req.url} HTTP/1.1\r\n${req.rawHeaders.reduce((headers, value, i) => headers + value + (i % 2 ? "\r\n" : ": "), "")}\r\n`);
      upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
    socket.on("close", () => upstream.destroy());
    upstream.on("close", () => socket.destroy());
  });
  await once(proxy.listen(0, "127.0.0.1"), "listening");
  const address = proxy.address();
  assert(address && typeof address !== "string");
  const url = `https://127.0.0.1:${address.port}`;
  process.env.FLEET_VOICE_ORIGIN = url;
  server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
  listenerPort = server.port!;

  async function install(page: Page) {
    await page.goto(url);
    await page.getByRole("textbox", { name: "Message First Mate" }).waitFor();
    const menu = page.getByRole("button", { name: "Open navigation", exact: true });
    if (await menu.isVisible()) await menu.click();
    await page.getByRole("button", { name: "Settings", exact: true }).first().click();
    await page.getByRole("button", { name: "Voice", exact: true }).click();
    const provider = page.getByLabel("Transcription provider");
    await provider.selectOption("streaming");
    if (remote) await page.getByLabel("Voice machine").selectOption(remote.id);
    await page.getByRole("button", { name: "Download Nemotron Streaming 0.6B" }).click();
    const active = page.getByRole("button", { name: "Make active", exact: true });
    try { await active.click({ timeout: 120_000 }); }
    catch (error) { throw Error((await page.getByRole("alert").allTextContents()).join(" ") || "Model did not download.", { cause: error }); }
    await page.getByText("Active", { exact: true }).waitFor();
    await provider.selectOption("groq");
    await page.getByLabel("Groq API key").waitFor();
    await provider.selectOption("local");
    await page.getByText("Transcribe 2 Nano", { exact: true }).waitFor();
    await provider.selectOption("streaming");
    await page.getByText("Active", { exact: true }).waitFor();
  }

  const variants = (process.env.FLEET_STREAM_BROWSERS ?? "chrome-desktop,chrome-phone,webkit-desktop,webkit-phone").split(",");
  const rejected = await fetch(`http://127.0.0.1:${listenerPort}/api/voice/stream`, { headers: { Origin: "https://other.example" } });
  assert.equal(rejected.status, 403);
  for (const [index, name] of variants.entries()) {
    const chrome = name.startsWith("chrome"), phone = name.endsWith("phone");
    const browser = chrome ? await chromium.launch({ executablePath: findChromeBinary(), args: ["--no-sandbox"] }) : await webkit.launch();
    try {
      const context = await browser.newContext({ ...(phone ? devices["iPhone 13"] : {}), ignoreHTTPSErrors: true, viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 1000 }, recordVideo: { dir: results, size: phone ? { width: 390, height: 844 } : { width: 1440, height: 1000 } } });
      try {
        const page = await context.newPage();
        const useAudioFixture = () => page.evaluate((bytes: number[]) => {
          let capture: AudioContext | undefined;
          const connectCapture = (event: Event) => {
            if (!(event.target instanceof Element) || !event.target.closest('[aria-label="Dictate message"], [aria-label="Start live test"]')) return;
            capture = new AudioContext();
            void capture.resume();
          };
          window.addEventListener("click", connectCapture, { capture: true });
          window.addEventListener("pointerdown", event => { if (event.pointerType === "touch") connectCapture(event); }, { capture: true });
          Object.defineProperty(Object.getPrototypeOf(navigator.mediaDevices), "getUserMedia", { configurable: true, value: async () => {
            if (!capture) throw Error("Missing microphone gesture");
            const ctx = capture, dest = ctx.createMediaStreamDestination(), node = ctx.createBufferSource();
            capture = undefined;
            node.buffer = await ctx.decodeAudioData(new Uint8Array(bytes).buffer);
            node.connect(dest);
            const observer = new MutationObserver(() => {
              if (!document.querySelector('[aria-label="Stop recording"], [aria-label="Release to send"]')) return;
              observer.disconnect();
              node.start();
              document.body.dataset.audioStarted = String(performance.now());
            });
            observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-label"] });
            const track = dest.stream.getTracks()[0]!, stop = track.stop.bind(track);
            track.stop = () => { observer.disconnect(); stop(); void ctx.close(); };
            return dest.stream;
          } });
        }, Array.from(sample));
        const errors: string[] = [];
        const messages = () => runtime!.getChatHistory("firstmate").filter(msg => msg.role === "user");
        const initialMessages = messages().length;
        const sent = () => messages().slice(initialMessages).map(msg => msg.text);
        page.on("pageerror", error => errors.push(error.message));
        if (index === 0) {
          await install(page);
          await page.screenshot({ path: join(results, "desktop-settings.png") });
        }
        if (phone && chrome) {
          await page.goto(url);
          await page.getByRole("button", { name: "Open navigation", exact: true }).click();
          await page.getByRole("button", { name: "Settings", exact: true }).first().click();
          await page.getByRole("button", { name: "Voice", exact: true }).click();
          await page.getByText("Active", { exact: true }).waitFor();
          await page.screenshot({ path: join(results, "phone-settings.png"), scale: "css" });
          await useAudioFixture();
          await page.getByRole("button", { name: "Start live test" }).click();
          await page.getByText("Live preview", { exact: true }).waitFor();
          await page.getByText(/^After early/u).waitFor();
          await page.getByRole("button", { name: "Stop recording" }).click();
          await page.getByText(/s from stop to transcript/u).waitFor();
          assert.match(await page.locator('p[role="status"]').innerText(), /^After early/u);
        }
        await page.goto(url);
        assert.equal(await page.evaluate(() => window.isSecureContext), true);
        await useAudioFixture();
        const draft = page.getByRole("textbox", { name: "Message First Mate" }), start = page.getByRole("button", { name: "Dictate message" }), stop = page.getByRole("button", { name: "Stop recording" });
        const hold = page.getByRole("button", { name: "Release to send" }), alert = page.getByRole("alert");
        const reopen = async () => { await page.reload(); await useAudioFixture(); await start.waitFor(); };
        const awaitCapture = async () => {
          const indicator = phone ? hold : stop;
          await indicator.or(alert).first().waitFor();
          assert(await indicator.isVisible(), (await alert.allTextContents()).join(" "));
          const first = await page.waitForFunction(() => {
            const at = document.body.dataset.audioStarted;
            return at && /^Draft: After(?:\s|$)/u.test(document.querySelector("textarea")?.value ?? "") ? performance.now() - Number(at) : false;
          }, undefined, { timeout: 9000 });
          return first.jsonValue();
        };
        const lastWords = () => page.waitForFunction(() => /brothel/u.test(document.querySelector("textarea")?.value ?? ""));
        const verifySend = async (releaseOrSend: () => Promise<unknown>) => {
          assert.deepEqual(sent(), [], "A partial transcript was sent");
          const started = performance.now();
          await releaseOrSend();
          await page.getByText(/^After early nightfall.*brothels[.!]?$/u).nth(initialMessages).waitFor();
          const [text, ...extra] = sent();
          assert(typeof text === "string");
          assertTranscript(`Draft: ${text}`);
          assert.deepEqual(extra, [], "A single gesture sent more than one message");
          assert.equal(await draft.inputValue(), "Draft:");
          await start.waitFor();
          await page.screenshot({ path: join(results, `${name}-sent.png`), scale: "css" });
          return Math.round(performance.now() - started);
        };
        await draft.fill("Draft:");
        if (phone) {
          const bounds = (await start.boundingBox())!, x = Math.round(bounds.x + bounds.width / 2), y = Math.round(bounds.y + bounds.height / 2);
          let press: () => Promise<unknown>, release: () => Promise<unknown>, pointerCancel: () => Promise<unknown>;
          if (chrome) {
            const cdp = await context.newCDPSession(page);
            press = () => cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
            release = () => cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
            pointerCancel = () => cdp.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
          } else {
            await page.evaluate(() => {
              let mic: Element | null = null;
              const forward = (event: PointerEvent) => {
                if (event.pointerType !== "mouse") return;
                if (event.type === "pointerdown") mic = (event.target as Element).closest('[aria-label="Dictate message"]');
                if (!mic) return;
                event.stopImmediatePropagation();
                mic.dispatchEvent(new PointerEvent(event.type, { bubbles: true, cancelable: true, pointerId: event.pointerId, pointerType: "touch", isPrimary: true }));
                if (event.type === "pointerup") mic = null;
              };
              window.addEventListener("pointerdown", forward, { capture: true });
              window.addEventListener("pointerup", forward, { capture: true });
            });
            press = async () => { await page.mouse.move(x, y); await page.mouse.down(); };
            release = () => page.mouse.up();
            pointerCancel = async () => { await hold.dispatchEvent("pointercancel", { pointerId: 1, isPrimary: true, pointerType: "touch" }); await page.mouse.up(); };
          }
          if (chrome) {
            await press(); await awaitCapture(); await pointerCancel();
            await start.waitFor();
            assert.equal(await draft.inputValue(), "Draft:");
            assert.deepEqual(sent(), []);
            await reopen();
          }
          await press();
          const firstMs = await awaitCapture();
          await page.screenshot({ path: join(results, `${name}-holding.png`), scale: "css" });
          await lastWords();
          const sentMs = await verifySend(release);
          console.log(`${name}: held phone mic, first word ${Math.round(Number(firstMs))} ms, release to visible sent transcript ${sentMs} ms`);
        } else {
          await start.click();
          const firstMs = await awaitCapture();
          const send = page.getByRole("button", { name: "Send dictated message" });
          assert.equal(await send.isEnabled(), true);
          await page.screenshot({ path: join(results, `${name}-recording.png`), scale: "css" });
          await lastWords();
          await stop.click(); await start.waitFor();
          assertTranscript(await draft.inputValue());
          assert.equal(await draft.getAttribute("readonly"), null);
          assert.deepEqual(sent(), []);
          await page.screenshot({ path: join(results, `${name}-stopped.png`), scale: "css" });
          await reopen();
          assertTranscript(await draft.inputValue());
          await draft.fill("Draft:");
          await start.click(); await awaitCapture();
          await page.getByRole("button", { name: "Cancel dictation" }).click();
          assert.equal(await draft.inputValue(), "Draft:"); assert.deepEqual(sent(), []);
          await reopen();
          await start.click(); await awaitCapture(); await lastWords();
          const sentMs = await verifySend(() => send.click());
          console.log(`${name}: first word ${Math.round(Number(firstMs))} ms, Stop kept an editable draft, Send delivered only final text in ${sentMs} ms`);
        }
        assert.deepEqual(errors, []);
      } finally {
        const video = context.pages()[0]?.video();
        await context.close();
        if (video) { await video.saveAs(join(results, `${name}-gestures.webm`)); await video.delete(); }
      }
    } finally { await browser.close(); }
  }
} finally {
  try {
    proxy?.close();
    server?.stop(true);
    if (remote) {
      const cleanup = await runOnHost(remote, `rm -rf ${shellQuote(remote.fleetHome)}`);
      assert(cleanup.ok, `Could not remove isolated remote voice directory: ${cleanup.stderr}`);
    }
  } finally {
    try { await runtime?.stop(); }
    finally {
      try { runtime?.cards.close(); }
      finally { rmSync(home, { recursive: true, force: true }); }
    }
  }
}
