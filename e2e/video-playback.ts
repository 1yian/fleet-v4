import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Locator } from "playwright";
import { createFleetInstance } from "../src/cli.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { findChromeBinary } from "./cdp.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

const title = "Media Playback Card";
const clip = "/api/attachments/media-demo/demo.webm";
const openui = `root = Col([
  Title("Media Review Summary", "md"),
  Metrics([Metric("Clip length", "2.0 s", "16:10 VP8", "good"), Metric("Audio", "1.0 s WAV", "PCM", "neutral")], 2),
  Video("${clip}", "OpenUI video preview")
])`;
const html = `<!doctype html><html data-note='Before > After class="untouched"' class=demo-layout><body>
  <style>
    #intro { min-height: 100vh; }
    #intro:has(option[value="fixed"]:checked) { min-height: 3200px; }
    #intro:has(option[value="long"]:checked) { min-height: 24000px; }
    #intro:has(option[value="responsive"]:checked) { min-height: 900px; }
    @media (min-height: 680px) {
      main:has(option[value="responsive"]:checked) { min-height: 640px; }
      #intro:has(option[value="responsive"]:checked) { min-height: 25px; }
    }
    @media (min-height: 800px) {
      main:has(option[value="responsive"]:checked) { min-height: 740px; }
    }
  </style>
  <main>
  <section id="intro">
    <h2 tabindex="0" style="margin:0"><span id="intro-label">Full-height intro</span></h2>
    <label>Intro layout <select><option value="viewport">Viewport</option><option value="responsive">Responsive</option><option value="fixed">Fixed</option><option value="long">Very long</option></select></label>
  </section>
  <section data-section="Canvas Video">
    <h2>Canvas Demo Video</h2>
    <video src="${clip}" controls playsinline preload="metadata" style="display:block;width:480px"></video>
    <p>Caption below video for annotation check.</p>
  </section>
  <section data-section="Canvas Audio">
    <h2>Canvas Demo Audio</h2>
    <audio src="/api/attachments/media-demo/demo.wav" controls preload="metadata"></audio>
  </section>
  </main>
</body></html>`;

const previewRevision = `\uFEFF<!-- Preview revision --><!doctype html><!-- Document root --><html><!-- Preview metadata --><head data-title="Before > After">
  <script defer src="/api/attachments/media-demo/delayed.js"></script>
</head><body><h2><span id="intro-label">Revised preview</span></h2>
  <video muted loop src="${clip}" preload="auto"></video>
  <script>
    const preview = document.querySelector('video');
    document.addEventListener('DOMContentLoaded', () => { preview.dataset.domReady = ''; });
    preview.addEventListener('timeupdate', () => { preview.dataset.lastTime = String(preview.currentTime); });
    preview.play().then(
      () => { preview.dataset.playResult = 'fulfilled'; },
      (error) => { preview.dataset.playResult = error.name; },
    );
  </script></body></html>`;

const sampleWav = () => {
  const rate = 8000, samples = rate;
  const buf = Buffer.alloc(44 + samples * 2);
  buf.write("RIFF", 0); buf.writeUInt32LE(36 + samples * 2, 4); buf.write("WAVE", 8);
  buf.write("fmt ", 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write("data", 36); buf.writeUInt32LE(samples * 2, 40);
  return buf;
};

const waitForMedia = (media: Locator, event: "loadedmetadata" | "timeupdate" | "pause") =>
  media.evaluate(async (node: HTMLMediaElement, event) => {
    const reached = () => event === "loadedmetadata" ? node.readyState >= 1
      : event === "timeupdate" ? !node.paused && node.currentTime > 0.12
      : node.paused && !node.ended;
    if (!reached()) {
      const signal = AbortSignal.timeout(3000);
      await new Promise<void>((resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error(`Expected ${event}: time=${node.currentTime}, paused=${node.paused}, ended=${node.ended}, mediaError=${node.error?.message}`)), { once: true });
        node.addEventListener(event, () => { if (reached()) resolve(); }, { signal });
      });
    }
  }, event);

const home = mkdtempSync(join(tmpdir(), "fleet-video-playback-"));
try {
  const runtime = await createFleetInstance({
    fleetHome: home,
    pollIntervalMs: 600_000,
    peerDiscovery: () => [],
    beforeStart: (instance) => { installFauxE2eProviders(instance.router.models, {}); },
  });
  const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    const base = `http://127.0.0.1:${server.port}`;
    const dir = join(runtime.configStore.attachmentsDir, "media-demo");
    mkdirSync(dir, { recursive: true });
    copyFileSync(join(import.meta.dir, "fixtures", "sample-clip.mp4"), join(dir, "demo.mp4"));
    copyFileSync(join(import.meta.dir, "fixtures", "sample-clip.webm"), join(dir, "demo.webm"));
    writeFileSync(join(dir, "demo.wav"), sampleWav());

    const axi = (args: string[]) => fetch(`${base}/api/axi`, {
      method: "POST",
      headers: { Authorization: `Bearer ${runtime.getOperatorToken()}`, "Content-Type": "application/json" },
      body: JSON.stringify({ args }),
    });
    const emit = await axi(["emit", "--title", title, "--openui", openui, "--html", html, "--actions", JSON.stringify([{ id: "approve", label: "Approve", style: "primary", isDefault: true, effect: "approve" }])]);
    assert.ok(emit.ok, await emit.text());
    const emittedCard = runtime.cards.list().find((card) => card.title === title);
    const canvas = emittedCard?.cardUi?.canvas;
    assert.ok(emittedCard && canvas);

    const index = await fetch(`${base}/`);
    assert.ok(index.ok);
    assert.equal(index.headers.get("cache-control"), "no-cache");

    const range = await fetch(`${base}/api/attachments/media-demo/demo.mp4`, { headers: { Range: "bytes=0-1023" } });
    assert.equal(range.status, 206);
    assert.equal((await range.arrayBuffer()).byteLength, 1024);
    const publicHost = "fleet.example.test";
    const proxy = await fetch(`${base}/api/canvas/${encodeURIComponent(canvas.scopeId)}/1?theme=dark&mode=inline&channel=legacy`, { headers: { "X-Forwarded-Proto": "https", Host: publicHost } });
    assert.ok(proxy.ok);
    const directives = new Map(proxy.headers.get("content-security-policy")?.split(";").map((directive) => {
      const [name, ...sources] = directive.trim().split(/\s+/u);
      return [name, sources] as const;
    }));
    assert.ok((directives.get("media-src") ?? directives.get("default-src"))?.includes(`https://${publicHost}`));
    const proxyHtml = await proxy.text();
    assert.ok(proxyHtml.includes('id="fleet-canvas-theme"') && proxyHtml.includes("Canvas Demo Video"));
    assert.ok(!proxyHtml.includes("document.write("), "Managed Canvas responses must render HTML directly without a document.write startup gate");
    const importMap = proxyHtml.match(/<script type="importmap">(.*?)<\/script>/su)?.[1];
    assert.ok(importMap);
    assert.equal(new URL(JSON.parse(importMap).imports.react).origin, `https://${publicHost}`);

    browser = await chromium.launch({ executablePath: findChromeBinary(), args: ["--mute-audio"] });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: "reduce" });
    page.setDefaultTimeout(10_000);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route(/https:\/\/fonts\.(googleapis|gstatic)\.com\//u, (route) => route.abort());
    await page.goto(base, { waitUntil: "domcontentloaded" });
    const card = page.getByRole("article", { name: title, exact: true });
    const dialog = page.getByRole("dialog", { name: `Canvas: ${title}` });
    const frame = "iframe[data-fleet-canvas-frame]";
    const inlineOpenui = card.locator("video");
    const inlineCanvas = card.frameLocator(frame);
    const inlineCanvasVideo = inlineCanvas.locator("video");
    const expandedCanvas = dialog.frameLocator(frame);
    const expand = card.getByRole("button", { name: "Expand", exact: true });
    const close = dialog.getByRole("button", { name: "Close", exact: true });
    const pin = page.getByRole("button", { name: "Cancel pin" });

    const play = async (video: Locator, label: string) => {
      await video.evaluate((node: HTMLVideoElement) => { node.loop = true; });
      await waitForMedia(video, "loadedmetadata");
      const rect = await video.boundingBox();
      assert.ok(rect);
      const position = { x: 24, y: rect.height - 48 };
      await video.hover({ position });
      await video.click({ position });
      await waitForMedia(video, "timeupdate").catch((error) => {
        throw new Error(`${label}: native Play did not advance`, { cause: error });
      });
      assert.equal(await pin.count(), 0, "Native Play must not open an annotation");
    };

    const requestPlayback = (media: Locator) => media.evaluate(async (video: HTMLVideoElement) => {
      try { await video.play(); } catch (err) {
        if (!(err instanceof DOMException) || err.name !== "AbortError") throw err;
      }
      return !video.paused;
    });

    const inlineToggle = card.getByRole("switch", { name: "Annotate", exact: true });
    assert.equal(await inlineToggle.getAttribute("aria-checked"), "false", "Annotate toggle must default OFF");

    await play(inlineOpenui, "Inline OpenUI");
    await expand.click();
    await waitForMedia(inlineOpenui, "pause");
    assert.equal(await requestPlayback(inlineOpenui), false, "OpenUI must not restart playback behind the modal");
    const dialogToggle = dialog.getByRole("switch", { name: "Annotate", exact: true });
    const overallNote = dialog.getByRole("textbox", { name: "Overall feedback note" });
    assert.equal(await dialogToggle.getAttribute("aria-checked"), "false", "Expanded Annotate toggle must stay OFF");
    await overallNote.waitFor({ state: "visible" });
    assert.equal(await dialog.getByText("Annotations (0)", { exact: true }).count(), 0, "Empty annotation controls must stay hidden when Annotate is OFF");
    await play(dialog.locator("video"), "Expanded OpenUI");
    await close.click();
    assert.ok(await inlineOpenui.evaluate((video: HTMLVideoElement) => video.paused));
    await card.getByText("OpenUI video preview", { exact: true }).click();
    assert.equal(await pin.count(), 0, "Clicking OpenUI text with Annotate OFF must not open a pin composer");

    const playBelowIntro = async (canvasFrame: typeof inlineCanvas, label: string, pinTray?: Locator) => {
      const root = canvasFrame.locator("html.demo-layout");
      assert.equal(await root.getAttribute("data-note"), 'Before > After class="untouched"');
      const video = canvasFrame.locator("video");
      assert.ok(await video.evaluate((node) => node.getBoundingClientRect().top >= window.innerHeight), `${label}: fixture must start with the video below the fold`);
      const intro = canvasFrame.getByRole("heading", { name: "Full-height intro" });
      const introPin = canvasFrame.getByRole("button", { name: "1", exact: true });
      if (pinTray) await introPin.waitFor({ state: "visible" });
      await intro.focus();
      const start = await video.evaluate(() => window.scrollY);
      await intro.press("PageDown");
      await video.evaluate(async (node, start) => {
        const revealed = () => window.scrollY > start && node.getBoundingClientRect().top < window.innerHeight;
        if (revealed()) return;
        const signal = AbortSignal.timeout(3000);
        await new Promise<void>((resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error(`Page Down did not reveal the Canvas video: start=${start}, scroll=${window.scrollY}, viewport=${innerHeight}, document=${document.scrollingElement?.scrollHeight}`)), { once: true });
          window.addEventListener("scroll", () => { if (revealed()) resolve(); }, { signal });
        });
      }, start);
      if (pinTray) await introPin.waitFor({ state: "hidden" });
      await play(video, label);
      if (!pinTray) return;
      await pinTray.getByText("Review the intro", { exact: true }).click();
      await introPin.waitFor({ state: "visible" });
      await intro.evaluate(async (node, label) => {
        const revealed = () => {
          const { top, bottom } = node.getBoundingClientRect();
          return top >= 0 && bottom <= window.innerHeight;
        };
        if (revealed()) return;
        const signal = AbortSignal.timeout(3000);
        await new Promise<void>((resolve, reject) => {
          signal.addEventListener("abort", () => {
            const { top, bottom } = node.getBoundingClientRect();
            reject(new Error(`${label}: selecting the tray row must reveal its heading inside the Canvas (top=${top}, bottom=${bottom}, viewport=${innerHeight})`));
          }, { once: true });
          window.addEventListener("scroll", () => { if (revealed()) resolve(); }, { signal });
        });
      }, label);
    };

    await playBelowIntro(inlineCanvas, "Inline Canvas with Annotate off");
    await expand.click();
    await waitForMedia(inlineCanvasVideo, "pause");
    assert.equal(await dialogToggle.getAttribute("aria-checked"), "false");
    await playBelowIntro(expandedCanvas, "Expanded Canvas with Annotate off");
    await close.click();
    await inlineCanvasVideo.evaluate(() => window.scrollTo(0, 0));

    await inlineToggle.click();
    assert.equal(await inlineToggle.getAttribute("aria-checked"), "true");
    await card.getByText("OpenUI video preview", { exact: true }).click();
    await pin.click();

    const introLabel = inlineCanvas.locator("#intro-label");
    await introLabel.hover();
    await introLabel.click({ modifiers: ["Alt"] });
    await page.getByRole("textbox", { name: "Annotation comment" }).fill("Review the intro");
    await page.getByRole("button", { name: "Add pin", exact: true }).click();

    assert.equal(await inlineToggle.getAttribute("aria-checked"), "true", "The switch must still be named Annotate after adding a pin");
    await playBelowIntro(inlineCanvas, "Inline Canvas with Annotate on", card);
    await expand.click();
    await waitForMedia(inlineCanvasVideo, "pause");
    assert.equal(await requestPlayback(inlineCanvasVideo), false, "A Canvas playlist must not restart playback behind the modal");
    await playBelowIntro(expandedCanvas, "Expanded Canvas with Annotate on", dialog);
    await waitForMedia(expandedCanvas.locator("audio"), "loadedmetadata");
    await close.click();
    assert.ok(await inlineCanvasVideo.evaluate((video: HTMLVideoElement) => video.paused));
    assert.equal(await requestPlayback(inlineCanvasVideo), true, "Closing the modal must allow new playback requests");
    await inlineCanvasVideo.evaluate((video: HTMLVideoElement) => video.pause());

    const layout = inlineCanvas.getByRole("combobox", { name: "Intro layout" });
    await layout.selectOption("responsive");
    const viewportSamples = await inlineCanvasVideo.evaluate(async (video) => {
      const sizes = [];
      for (let i = 0; i < 30; i++) {
        await new Promise(requestAnimationFrame);
        const bounds = video.getBoundingClientRect();
        sizes.push({ height: innerHeight, clipFits: bounds.top >= 0 && bounds.bottom <= innerHeight });
      }
      return sizes.slice(10);
    });
    assert.ok(viewportSamples.every(({ height, clipFits }) => height === viewportSamples[0]?.height && height >= 800 && clipFits),
      `Responsive Canvas must settle with the clip in view: ${JSON.stringify(viewportSamples)}`);
    await play(inlineCanvasVideo, "Inline Canvas at a height breakpoint");
    await inlineCanvasVideo.evaluate((video: HTMLVideoElement) => video.pause());

    await layout.selectOption("fixed");
    await inlineCanvasVideo.evaluate((video) => {
      const fits = () => innerHeight > 3200 && document.scrollingElement!.scrollHeight <= innerHeight
        && video.getBoundingClientRect().bottom <= innerHeight;
      if (fits()) return;
      return new Promise<void>((resolve, reject) => {
        const signal = AbortSignal.timeout(3000);
        signal.addEventListener("abort", () => reject(new Error(`Fixed intro and clip did not fit: viewport=${innerHeight}`)), { once: true });
        window.addEventListener("resize", () => { if (fits()) resolve(); }, { signal });
      });
    });
    await layout.selectOption("long");
    await inlineCanvasVideo.evaluate(() => {
      const bounded = () => innerHeight === 20_000 && document.scrollingElement!.scrollHeight > innerHeight;
      if (bounded()) return;
      return new Promise<void>((resolve, reject) => {
        const signal = AbortSignal.timeout(3000);
        signal.addEventListener("abort", () => reject(new Error(`Very long Canvas did not scroll at the inline ceiling: viewport=${innerHeight}`)), { once: true });
        window.addEventListener("resize", () => { if (bounded()) resolve(); }, { signal });
      });
    });
    const delayed = Promise.withResolvers<void>();
    await page.route("**/delayed.js", async (route) => {
      await delayed.promise;
      await route.fulfill({ contentType: "application/javascript", body: "" });
    });
    const assertRevisionDocument = async (video: Locator) => {
      assert.deepEqual(await video.evaluate(() => ({
        mode: document.compatMode, title: document.head.dataset.title,
      })), { mode: "CSS1Compat", title: "Before > After" });
    };
    const assertInactivePreview = async () => {
      const expandedPreview = expandedCanvas.locator("video[data-play-result]");
      await waitForMedia(expandedPreview, "timeupdate");
      await assertRevisionDocument(expandedPreview);
      assert.equal(await expandedPreview.getAttribute("data-play-result"), "fulfilled");
      const inlinePreview = inlineCanvas.locator("video[data-play-result]");
      await assertRevisionDocument(inlinePreview);
      const hiddenPreview = await inlinePreview.evaluate((video: HTMLVideoElement) => ({
        domReady: video.hasAttribute("data-dom-ready"), paused: video.paused,
        time: video.currentTime, lastTime: Number(video.dataset.lastTime ?? 0),
      }));
      assert.deepEqual(hiddenPreview, { domReady: false, paused: true, time: 0, lastTime: 0 });
    };
    const changeActivityDuringNavigation = async (navigate: Locator, transition: Locator) => {
      const inlineRevision = (url: URL) => url.pathname === `/api/canvas/${encodeURIComponent(canvas.scopeId)}/2` && url.searchParams.get("mode") === "inline";
      const response = Promise.withResolvers<void>();
      await page.route(inlineRevision, async (route) => {
        await response.promise;
        await route.continue();
      }, { times: 1 });
      try {
        await Promise.all([page.waitForRequest((request) => inlineRevision(new URL(request.url()))), navigate.click()]);
        await transition.click();
      } finally {
        response.resolve();
      }
    };
    try {
      await expand.click();
      const revisionFile = join(home, "preview.html");
      writeFileSync(revisionFile, previewRevision);
      const revise = await axi(["ui", "--card", emittedCard.id, "--file", revisionFile]);
      assert.ok(revise.ok, await revise.text());
      await dialog.getByRole("button", { name: /^v2\b/u }).click();
      await assertInactivePreview();
      await close.click();
      assert.ok(await inlineCanvasVideo.evaluate((video: HTMLVideoElement) => video.paused));
      assert.equal(await requestPlayback(inlineCanvasVideo), true);

      await card.getByRole("button", { name: "v1", exact: true }).click();
      await changeActivityDuringNavigation(card.getByRole("button", { name: "v2", exact: true }), expand);
      await assertInactivePreview();

      await dialog.getByRole("button", { name: /^v1\b/u }).click();
      await changeActivityDuringNavigation(dialog.getByRole("button", { name: /^v2\b/u }), close);
      const activePreview = inlineCanvas.locator("video[data-play-result]");
      await assertRevisionDocument(activePreview);
      assert.equal(await activePreview.getAttribute("data-play-result"), "fulfilled");
      await waitForMedia(activePreview, "timeupdate");
      assert.equal(await activePreview.getAttribute("data-dom-ready"), null);
    } finally {
      delayed.resolve();
    }
    await inlineCanvas.getByRole("button", { name: "1", exact: true }).waitFor({ state: "visible" });
    await expand.click();
    await expandedCanvas.getByRole("button", { name: "1", exact: true }).waitFor({ state: "visible" });
    const stalePage = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: "reduce" });
    stalePage.setDefaultTimeout(10_000);
    await stalePage.route(/https:\/\/fonts\.(googleapis|gstatic)\.com\//u, (route) => route.abort());
    await stalePage.addInitScript(() => {
      const origAdd = window.addEventListener.bind(window);
      window.addEventListener = function (type: string, listener: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) {
        if (type === "message" && typeof listener === "function") {
          return origAdd(type, function (this: unknown, ev: Event) {
            if ((ev as MessageEvent).data?.type === "fleet:media-startup") return;
            return listener.call(this, ev);
          }, opts);
        }
        return origAdd(type, listener, opts);
      } as typeof window.addEventListener;
    });
    await stalePage.goto(base, { waitUntil: "domcontentloaded" });
    const staleCard = stalePage.getByRole("article", { name: title, exact: true });
    const staleCanvas = staleCard.frameLocator(frame);
    await staleCanvas.getByRole("heading", { name: "Revised preview" }).waitFor({ state: "visible" });
    const stalePreview = staleCanvas.locator("video[data-play-result]");
    await waitForMedia(stalePreview, "timeupdate");
    assert.equal(await stalePreview.getAttribute("data-play-result"), "fulfilled");
    await staleCard.getByRole("button", { name: "v1", exact: true }).click();
    await staleCanvas.getByRole("heading", { name: "Canvas Demo Video" }).waitFor({ state: "visible" });
    const staleVideo = staleCanvas.locator("video");
    await waitForMedia(staleVideo, "loadedmetadata");
    const staleMetrics = await staleVideo.evaluate(async (video: HTMLVideoElement) => {
      await video.play();
      return {
        dark: document.documentElement.classList.contains("dark"),
        bg: getComputedStyle(document.documentElement).backgroundColor,
        height: innerHeight,
        paused: video.paused,
      };
    });
    assert.equal(staleMetrics.dark, true);
    assert.equal(staleMetrics.bg, "rgb(14, 14, 14)");
    assert.ok(staleMetrics.height > 260, `Stale tab Canvas must resize beyond 260px, got ${staleMetrics.height}`);
    assert.equal(staleMetrics.paused, false);
    await stalePage.close();

    await page.setViewportSize({ width: 640, height: 320 });
    await overallNote.fill("The clip played in both layouts.");
    await dialogToggle.click();
    assert.equal(await dialogToggle.getAttribute("aria-checked"), "false");
    assert.equal(await overallNote.inputValue(), "The clip played in both layouts.");
    await dialog.getByRole("button", { name: "Send 1 annotation", exact: true }).click({ trial: true });
    await dialog.getByRole("button", { name: /^Approve\b/u }).click();
    await dialog.waitFor({ state: "hidden" });
    assert.ok(runtime.cards.listEntries(emittedCard.id).some((entry) => entry.kind === "decision" && entry.meta?.actionId === "approve" && entry.text.includes("Review the intro") && entry.text.includes("The clip played in both layouts.")),
      "Approving with Annotate off must submit both the queued pin and the overall note");

    assert.deepEqual(errors, []);
    console.log("PASS: Native Play, inactive revision playback, stale-client fallback, bounded sizing, cross-revision markers, and approval from a short expanded dialog.");
  } finally {
    await browser?.close();
    server.stop(true);
    await runtime.stop();
    runtime.cards.close();
  }
} finally {
  rmSync(home, { recursive: true, force: true });
}
