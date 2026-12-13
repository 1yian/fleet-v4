import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, devices, webkit, type Browser, type Locator, type Page } from "playwright";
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
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <script defer src="/api/attachments/media-demo/delayed.js"></script>
</head><body><h2><span id="intro-label">Revised preview</span></h2>
  <img src="/api/attachments/media-demo/preview.svg" alt="Preview illustration" width="32" height="24" />
  <button type="button" id="play-preview">Play preview</button>
  <video id="script-preview" muted playsinline loop src="/api/attachments/media-demo/demo.mp4" width="160" preload="auto"></video>
  <video id="native-preview" autoplay muted playsinline loop src="/api/attachments/media-demo/demo.mp4" width="160"></video>
  <video id="manual-preview" controls muted playsinline loop src="/api/attachments/media-demo/demo.mp4" width="240" preload="metadata"></video>
  <script>
    const preview = document.querySelector('#script-preview');
    document.querySelector('#play-preview').addEventListener('click', () => preview.play());
    document.addEventListener('DOMContentLoaded', () => { preview.dataset.domReady = ''; });
    for (const video of document.querySelectorAll('video')) {
      video.addEventListener('timeupdate', () => { video.dataset.lastTime = String(video.currentTime); });
    }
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

const clickNativePlay = async (video: Locator) => {
  await waitForMedia(video, "loadedmetadata");
  const rect = await video.boundingBox();
  assert.ok(rect);
  const position = { x: 24, y: rect.height - 48 };
  await video.hover({ position });
  await video.click({ position });
};

const revealMedia = async (page: Page, media: Locator) => {
  await media.evaluate((node) => node.scrollIntoView({ block: "center", inline: "center" }));
  const box = await media.boundingBox({ timeout: 3000 });
  const viewport = page.viewportSize();
  if (box && viewport && (box.y < 0 || box.y + box.height > viewport.height)) {
    await media.scrollIntoViewIfNeeded({ timeout: 3000 });
    return media.boundingBox({ timeout: 3000 });
  }
  return box;
};

const assertPaintedColor = async (page: Page, media: Locator, rgb: number[], label: string, inset = 0) => {
  const deadline = performance.now() + 3000;
  let fraction: number;
  do {
    const webkitCapture = page.context().browser()?.browserType().name() === "webkit";
    const box = await revealMedia(page, media);
    assert.ok(box, `Expected a viewport location for ${label}`);
    const screenshot = webkitCapture
      ? await media.screenshot({ scale: "css", timeout: 3000 })
      : await page.screenshot({ scale: "css", timeout: 3000 });
    fraction = await page.evaluate(async ({ png, rgb, box, inset }) => {
      const capture = new Image();
      capture.src = `data:image/png;base64,${png}`;
      await capture.decode();
      const surface = document.createElement("canvas");
      surface.width = box ? Math.ceil(box.width) : capture.width;
      surface.height = box ? Math.ceil(box.height) : capture.height;
      const ctx = surface.getContext("2d")!;
      ctx.drawImage(capture, box ? -Math.round(box.x) : 0, box ? -Math.round(box.y) : 0);
      const x = Math.floor(surface.width * inset);
      const y = Math.floor(surface.height * inset);
      const { data } = ctx.getImageData(x, y, surface.width - 2 * x, surface.height - 2 * y);
      let matching = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (rgb.every((value, channel) => Math.abs(data[i + channel]! - value) < 12)) matching++;
      }
      return matching / (data.length / 4);
    }, { png: screenshot.toString("base64"), rgb, box: webkitCapture ? null : box, inset });
    if (fraction > 0.75) return;
  } while (performance.now() < deadline);
  assert.fail(`Expected painted ${label}, got ${fraction * 100}% fixture-colored pixels`);
};

const assertPaintedPlayback = async (page: Page, video: Locator, label: string) => {
  await revealMedia(page, video);
  await waitForMedia(video, "timeupdate");
  await assertPaintedColor(page, video, [28, 39, 59], label, 0.3);
};

async function checkCanvasPlayback(browser: Browser, base: string, phone: boolean, parent: "updated" | "silent legacy" | "responsive legacy" = "updated") {
  const engine = browser.browserType().name();
  const label = `${engine} ${phone ? "phone" : "desktop"} ${new URL(base).protocol} ${parent} parent`;
  const page = await browser.newPage({
    ...(phone ? devices[engine === "webkit" ? "iPhone 13" : "Pixel 7"] : { viewport: { width: 1440, height: 1000 } }),
    ignoreHTTPSErrors: true,
    reducedMotion: "reduce",
  });
  try {
    page.setDefaultTimeout(10_000);
    await page.route(/https:\/\/fonts\.(googleapis|gstatic)\.com\//u, (route) => route.abort());
    if (parent !== "updated") {
      await page.route((url) => url.pathname.startsWith("/api/canvas/") && url.searchParams.has("mediaGate"), (route) => {
        const url = new URL(route.request().url());
        url.searchParams.delete("mediaGate");
        return route.fulfill({ status: 302, headers: { location: url.href } });
      });
    }
    await page.addInitScript((parent) => {
      if (window === window.parent) return;
      window.addEventListener("message", (event) => {
        if ((parent !== "responsive legacy" && event.data?.type === "fleet:media-startup")
          || (parent !== "updated" && event.data?.type === "fleet:media-inactive")) {
          event.stopImmediatePropagation();
        }
      });
    }, parent);
    await page.goto(base, { waitUntil: "domcontentloaded" });
    const card = page.getByRole("article", { name: title, exact: true });
    const dialog = page.getByRole("dialog", { name: `Canvas: ${title}` });
    const frame = "iframe[data-fleet-canvas-frame]";
    const inline = card.frameLocator(frame);
    const expanded = dialog.frameLocator(frame);
    const assertVisiblePlayback = async (canvas: typeof inline) => {
      await canvas.getByRole("heading", { name: "Revised preview" }).waitFor({ state: "visible" });
      const image = canvas.getByRole("img", { name: "Preview illustration" });
      await image.waitFor({ state: "visible" });
      assert.deepEqual(await image.evaluate(async (node: HTMLImageElement) => {
        await node.decode();
        return [node.naturalWidth, node.naturalHeight];
      }), [32, 24]);
      await assertPaintedColor(page, image, [34, 139, 34], "forest-green illustration");
      await assertPaintedPlayback(page, canvas.locator("#script-preview"), "script-started video");
      await assertPaintedPlayback(page, canvas.locator("#native-preview"), "native autoplay video");
    };
    const assertManualPlay = async (video: Locator, activate: () => Promise<void>, label: string) => {
      const initial = await video.evaluate((node: HTMLVideoElement) => {
        node.pause();
        node.currentTime = 0;
        return { paused: node.paused, time: node.currentTime };
      });
      assert.deepEqual(initial, { paused: true, time: 0 });
      await activate();
      await assertPaintedPlayback(page, video, label).catch((cause) => {
        throw new Error(`${label} did not visibly advance after activation`, { cause });
      });
    };
    const assertView = async (canvas: typeof inline, view: string) => {
      await assertVisiblePlayback(canvas);
      const playButton = canvas.getByRole("button", { name: "Play preview" });
      await assertManualPlay(canvas.locator("#script-preview"), () => playButton.press("Enter"), `${view} custom Play video`);
      const nativeVideo = canvas.locator("#manual-preview");
      await waitForMedia(nativeVideo, "loadedmetadata");
      await assertManualPlay(nativeVideo, async () => {
        if (engine === "webkit") {
          if (phone) await nativeVideo.tap();
          else await nativeVideo.click();
          await page.mouse.move(0, 0);
        } else {
          await nativeVideo.press("Space");
          await nativeVideo.blur();
        }
      }, `${view} native controls video`);
    };
    await assertView(inline, "collapsed");
    await card.getByRole("button", { name: "Expand", exact: true }).click();
    await dialog.getByRole("button", { name: /^v1\b/u }).click();
    await expanded.getByRole("heading", { name: "Canvas Demo Video" }).waitFor({ state: "visible" });
    await dialog.getByRole("button", { name: /^v2\b/u }).click();
    await assertView(expanded, "expanded");
    if (parent === "updated") {
      assert.equal(await inline.locator("#script-preview").getAttribute("data-play-result"), "AbortError");
    }
    if (parent !== "silent legacy") {
      for (const selector of ["#script-preview", "#native-preview"]) {
        const hidden = await inline.locator(selector).evaluate((video: HTMLVideoElement) => ({
          paused: video.paused, time: video.currentTime, lastTime: Number(video.dataset.lastTime ?? 0),
        }));
        if (parent === "updated") assert.deepEqual(hidden, { paused: true, time: 0, lastTime: 0 });
        else assert.equal(hidden.paused, true, `${selector} must stop behind the dialog after the legacy parent replies`);
      }
    }
    console.log(`PASS: ${label} Canvas image, autoplay, and manual playback in both views.`);
  } catch (cause) {
    throw new Error(`${label} Canvas playback failed`, { cause });
  } finally {
    await page.close();
  }
}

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
    writeFileSync(join(dir, "delayed.js"), "");
    writeFileSync(join(dir, "preview.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="24"><rect width="32" height="24" fill="forestgreen"/></svg>');

    const axi = (args: string[]) => fetch(`${base}/api/axi`, {
      method: "POST",
      headers: { Authorization: `Bearer ${runtime.getOperatorToken()}`, "Content-Type": "application/json" },
      body: JSON.stringify({ args }),
    });
    const emit = await axi(["card", "create", "--ask", "--title", title, "--openui", openui, "--html", html, "--actions", JSON.stringify([{ id: "approve", label: "Approve", style: "primary", isDefault: true, effect: "approve" }])]);
    assert.ok(emit.ok, await emit.text());
    const emittedCard = runtime.cards.list().find((card) => card.title === title);
    const canvas = emittedCard?.cardUi?.canvas;
    assert.ok(emittedCard && canvas);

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
    const importMap = (await proxy.text()).match(/<script type="importmap">(.*?)<\/script>/su)?.[1];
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
    const inlineCanvasVideo = inlineCanvas.locator("video:not(#native-preview, #manual-preview)");
    const expandedCanvas = dialog.frameLocator(frame);
    const expand = card.getByRole("button", { name: "Expand", exact: true });
    const close = dialog.getByRole("button", { name: "Close", exact: true });
    const pin = page.getByRole("button", { name: "Cancel pin" });

    const play = async (video: Locator, label: string) => {
      await video.evaluate((node: HTMLVideoElement) => { node.loop = true; });
      await clickNativePlay(video);
      await page.mouse.move(0, 0);
      await assertPaintedPlayback(page, video, label).catch((error) => {
        throw new Error(`${label}: native Play did not visibly advance`, { cause: error });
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
    await inlineCanvasVideo.evaluate(async (video) => {
      const deadline = performance.now() + 3000;
      let previousHeight = 0;
      let stableFrames = 0;
      do {
        await new Promise(requestAnimationFrame);
        const { top, bottom } = video.getBoundingClientRect();
        const fits = innerHeight >= 800 && top >= 0 && bottom <= innerHeight;
        stableFrames = fits ? (innerHeight === previousHeight ? stableFrames + 1 : 1) : 0;
        if (stableFrames === 20) return;
        previousHeight = innerHeight;
      } while (performance.now() < deadline);
      throw new Error(`Responsive Canvas must settle with the clip in view: height=${innerHeight}, stableFrames=${stableFrames}`);
    });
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
    assert.equal(await inlineCanvas.getByRole("button", { name: "1", exact: true }).count(), 0, "Replacing the prompt clears the unsent pin from the previous revision");
    assert.equal(await card.getByText("Review the intro", { exact: true }).count(), 0);
    await expand.click();
    assert.equal(await dialogToggle.getAttribute("aria-checked"), "false");
    await dialogToggle.click();
    await expandedCanvas.locator("html.fleet-annotate-mode").waitFor();
    await expandedCanvas.getByText("Revised preview", { exact: true }).click({ modifiers: ["Alt"] });
    const revisedPin = "Review the revised intro";
    await page.getByRole("textbox", { name: "Annotation comment" }).fill(revisedPin);
    await page.getByRole("button", { name: "Add pin", exact: true }).click();
    await expandedCanvas.getByRole("button", { name: "1", exact: true }).waitFor({ state: "visible" });
    await close.click();
    await inlineCanvas.getByRole("button", { name: "1", exact: true }).waitFor({ state: "visible" });
    await expand.click();
    const key = join(home, "https.key");
    const cert = join(home, "https.crt");
    const generated = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-keyout", key, "-out", cert]);
    assert.equal(generated.exitCode, 0, generated.stderr.toString());
    const tlsProxy = Bun.serve({
      hostname: "127.0.0.1", port: 0, tls: { key: Bun.file(key), cert: Bun.file(cert) },
      fetch(request) {
        const url = new URL(request.url);
        const headers = new Headers(request.headers);
        headers.set("host", url.host);
        headers.set("x-forwarded-proto", "https");
        headers.set("accept-encoding", "identity");
        return fetch(`${base}${url.pathname}${url.search}`, { method: request.method, headers, body: request.body });
      },
    });
    let safariEngine: Browser | undefined;
    try {
      if (process.argv.includes("--webkit")) safariEngine = await webkit.launch({ executablePath: process.env["FLEET_E2E_WEBKIT"] });
      await checkCanvasPlayback(browser, base, false, "silent legacy");
      await checkCanvasPlayback(browser, base, false, "responsive legacy");
      const origins = [base, `https://127.0.0.1:${tlsProxy.port}`];
      for (const engine of safariEngine ? [browser, safariEngine] : [browser]) {
        for (const origin of origins) {
          for (const phone of [false, true]) await checkCanvasPlayback(engine, origin, phone);
        }
      }
    } finally {
      await safariEngine?.close();
      tlsProxy.stop(true);
    }

    await page.setViewportSize({ width: 640, height: 320 });
    await overallNote.fill("The clip played in both layouts.");
    await dialogToggle.click();
    assert.equal(await dialogToggle.getAttribute("aria-checked"), "false");
    assert.equal(await overallNote.inputValue(), "The clip played in both layouts.");
    await dialog.getByRole("button", { name: "Send 1 annotation to First Mate", exact: true }).click({ trial: true });
    await dialog.getByRole("button", { name: /^Approve\b/u }).click();
    await dialog.waitFor({ state: "hidden" });
    assert.ok(runtime.cards.listEntries(emittedCard.id).some((entry) => entry.kind === "decision" && entry.meta?.actionId === "approve" && entry.text.includes(revisedPin) && entry.text.includes("canvas, v2") && !entry.text.includes("Review the intro") && entry.text.includes("The clip played in both layouts.")),
      "Approving with Annotate off must submit the revised pin and overall note, not the replaced prompt's pin");

    assert.deepEqual(errors, []);
    console.log("PASS: Native Play, inactive revision playback, bounded sizing, prompt replacement, revised pin markers, and approval from a short expanded dialog.");
    await page.close();
  } finally {
    await browser?.close();
    server.stop(true);
    await runtime.stop();
    runtime.cards.close();
  }
} finally {
  rmSync(home, { recursive: true, force: true });
}
