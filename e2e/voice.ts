import { mkdirSync, rmdirSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import { createFleetInstance } from "../src/cli.ts";
import { runOnHost, shellQuote } from "../src/runner/hosts.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import type { VoiceStatus } from "../src/server/voice.ts";
import { findChromeBinary } from "./cdp.ts";

const phrase = "Fleet is ready. Please review the settings and record a short message. The quick brown fox jumps over the lazy dog.";
const names = { full: "Transcribe 2", nano: "Transcribe 2 Nano" };
const fixtures: Record<string, keyof typeof names> = { p620: "full", maverick: "nano" };
const expectedModel = (envName: string, alias: string) => {
  const id = process.env[envName] ?? Object.entries(fixtures).find(([key]) => alias.toLowerCase().split(".")[0] === key)?.[1];
  if (id !== "full" && id !== "nano") throw Error(`Set ${envName} to full or nano for the known hardware of ${alias}.`);
  return names[id];
};
const words = (text: string) => text.toLowerCase().match(/[a-z]+/gu)?.join(" ");

export async function wireFileType(req: Request) {
  const boundary = /;\s*boundary=(?:"([^"]+)"|([^;\s]+))/iu.exec(req.headers.get("content-type") ?? "");
  if (!boundary) return "";
  const wire = Buffer.from(await req.clone().arrayBuffer()).toString("latin1");
  const headers = wire.split(`\r\n--${boundary[1] ?? boundary[2]}`).map(part => part.split("\r\n\r\n", 1)[0] ?? "")
    .find(part => /^content-disposition:[^\r\n]*;[ \t]*name="file"(?:;|\r?$)/imu.test(part));
  return /^content-type:[ \t]*([^\r\n]+)/imu.exec(headers ?? "")?.[1]?.trim() ?? "";
}

export async function verifyVoice(home: string) {
  const dir = resolve("artifacts/voice"), wav = resolve(process.env.FLEET_VOICE_WAV || join(dir, "sample.wav"));
  if (!await Bun.file(wav).exists()) throw Error("Supply the known speech fixture via FLEET_VOICE_WAV (see docs/voice.md).");
  mkdirSync(dir, { recursive: true });
  const runtime = await createFleetInstance({ fleetHome: home, startScheduler: false, peerDiscovery: () => [] });
  const localHostname = hostname().split(".")[0] || "local";
  const target = process.env.FLEET_VOICE_REMOTE || "maverick";
  const remoteId = target.replace(/^.*@/u, "").replace(/[^a-z0-9_.-]/giu, "-");
  const remote = { ...runtime.configStore.getLocalHost(), id: remoteId, label: remoteId, sshTarget: target };
  const frame = "@@fleet-voice-e2e@@";
  const temp = await runOnHost(remote, `printf '%s\\n' ${frame}; mktemp -d /tmp/fleet-voice-e2e.XXXXXXXX`);
  const tempDir = temp.stdout.slice(temp.stdout.lastIndexOf(frame) + frame.length).trim();
  if (!temp.ok || !/^\/tmp\/fleet-voice-e2e\.\w+$/u.test(tempDir)) throw Error(`Cannot create remote test directory on ${target}: ${temp.stderr}`);
  remote.fleetHome = tempDir;
  let upstream = 0;
  const audioIngress: Uint8Array[] = [];
  const proxied = (capture = false) => Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async req => { const at = new URL(req.url), body = req.method === "GET" ? undefined : await req.arrayBuffer(); if (capture && body && at.pathname === "/api/voice/transcribe") audioIngress.push(new Uint8Array(body)); return fetch(`http://127.0.0.1:${upstream}${at.pathname}${at.search}`, { method: req.method, headers: req.headers, body, redirect: "manual" }); } });
  const configured = proxied(true), unconfigured = proxied();
  const originalOrigin = process.env.FLEET_VOICE_ORIGIN;
  process.env.FLEET_VOICE_ORIGIN = `http://127.0.0.1:${configured.port}`;
  let server: ReturnType<typeof startFleetHttpServer> | undefined;
  try {
    runtime.configStore.update({ hosts: [] });
    const local = runtime.configStore.voiceHosts().find(host => !host.sshTarget);
    if (!local) throw Error("Voice did not offer a local machine.");
    server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
    const url = `http://127.0.0.1:${server.port}`, port = server.port;
    upstream = Number(port);
    const browser = await chromium.launch({ executablePath: findChromeBinary(), args: ["--no-sandbox", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", `--use-file-for-fake-audio-capture=${wav}`, "--host-resolver-rules=MAP fleet-insecure.test 127.0.0.1", "--no-proxy-server"] });
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, permissions: ["microphone"] });
      page.setDefaultTimeout(20_000);
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      const sent: string[] = [], uploads: string[] = [];
      page.on("request", request => { if (request.method() === "POST" && new URL(request.url()).pathname === "/api/voice/transcribe") { uploads.push(request.url()); } if (request.method() === "POST" && /\/api\/chats\/[^/]+\/messages$/u.test(new URL(request.url()).pathname)) sent.push(request.url()); });
      const draft = page.getByRole("textbox", { name: "Message First Mate" });
      const visit = (at: string) => page.goto(at, { waitUntil: "domcontentloaded" });
      await visit(url);
      await draft.waitFor();
      await page.screenshot({ path: join(dir, "desktop-composer.png") });
      await visit(`http://fleet-insecure.test:${port}`);
      await page.getByRole("button", { name: "Dictate message" }).click();
      const help = page.getByRole("alert").filter({ hasText: "Microphone access requires HTTPS or localhost" });
      await help.waitFor();
      await page.screenshot({ path: join(dir, "desktop-insecure.png") });
      const openVoice = async (base = url) => {
        await page.setViewportSize({ width: 1440, height: 1000 });
        await visit(base);
        await page.getByRole("button", { name: "Settings", exact: true }).first().click();
        await page.getByRole("button", { name: "Voice", exact: true }).click();
      };
      for (const [index, host] of [local, remote].entries()) {
        if (index) runtime.configStore.update({ hosts: [remote] });
        await openVoice();
        const select = page.getByLabel("Voice machine");
        if (await select.textContent() !== host.label) {
          await select.click();
          await page.getByRole("option", { name: host.label, exact: true }).click();
        }
        const name = index ? expectedModel("FLEET_VOICE_REMOTE_MODEL", host.id) : expectedModel("FLEET_VOICE_LOCAL_MODEL", localHostname);
        const row = page.getByText(name, { exact: true }).locator("../..");
        await row.getByText("Recommended", { exact: true }).waitFor();
        await row.getByRole("button", { name: `Download ${name}`, exact: true }).click();
        const available = row.getByRole("button", { name: "Make active" });
        const downloadError = page.getByRole("alert");
        try { await available.or(downloadError).first().waitFor({ timeout: 1_900_000 }); }
        catch (error) {
          await page.screenshot({ path: join(dir, `${host.id}-download-timeout.png`) });
          throw Error(`${host.id} model row: ${await row.innerText()}`, { cause: error });
        }
        if (await downloadError.count()) throw Error(`${host.id}: ${(await downloadError.allTextContents()).join(" ")}`);
        const before = await page.evaluate(async () => (await (await fetch("/api/voice/route")).json()).route as string);
        await row.getByRole("button", { name: "Make active" }).click();
        await row.getByText("Active", { exact: true }).waitFor();
        const stale = await page.evaluate(async (route) => {
          const res = await fetch("/api/voice/transcribe", { method: "POST", headers: { "content-type": "audio/wav", "x-voice-route": route }, body: new Blob([new Uint8Array(64)]) });
          return { status: res.status, error: (await res.json()).error as string };
        }, before);
        if (stale.status !== 422 || !/Voice settings changed/u.test(stale.error)) throw Error(`${host.id}: stale recording was not rejected: ${JSON.stringify(stale)}`);
        if (!index) {
          runtime.configStore.upsertHost({ ...remote, id: localHostname, label: localHostname });
          await openVoice();
          await select.click();
          await page.getByRole("option", { name: localHostname, exact: true }).waitFor();
          await page.keyboard.press("Escape");
          if (await select.textContent() !== local.label || (await (await page.request.get(`${url}/api/voice`)).json()).host !== local.id) throw Error("Adding an SSH machine with the server hostname changed the selected local fallback.");
          await row.getByText("Active", { exact: true }).waitFor();
        }
        const width = index ? "phone" : "desktop";
        if (index) await page.setViewportSize({ width: 390, height: 844 });
        await page.screenshot({ path: join(dir, `${width}-settings.png`) });
        await visit(url);
        await draft.fill("Draft:");
        const baseline = uploads.length;
        await page.getByRole("button", { name: "Dictate message" }).click();
        await page.getByRole("button", { name: "Stop recording" }).waitFor();
        await Bun.sleep(1_000);
        await page.getByRole("button", { name: "Cancel dictation" }).click();
        await Bun.sleep(1_000);
        if (await draft.inputValue() !== "Draft:") throw Error("Cancel changed the draft.");
        if (uploads.length !== baseline) throw Error("Cancelling a recording uploaded audio.");
        if (sent.length) throw Error(`Cancelling dictation sent a chat message: ${sent.join(" ")}`);
        await page.screenshot({ path: join(dir, `${width}-idle.png`) });
        if (!index) {
          const microphone = await page.evaluateHandle(() => {
            const media = navigator.mediaDevices;
            const getUserMedia = media.getUserMedia;
            const capture: { track?: MediaStreamTrack } = {};
            media.getUserMedia = async (...args) => {
              media.getUserMedia = getUserMedia;
              const stream = await getUserMedia.apply(media, args);
              capture.track = stream.getAudioTracks()[0];
              return stream;
            };
            return capture;
          });
          await page.getByRole("button", { name: "Dictate message" }).click();
          await page.getByRole("button", { name: "Stop recording" }).waitFor();
          if (await microphone.evaluate(({ track }) => track?.readyState) !== "live") throw Error("Dictation did not start a live microphone track.");
          await page.getByRole("button", { name: "Settings", exact: true }).first().click();
          await page.getByRole("heading", { name: "Settings", exact: true }).waitFor();
          await page.waitForFunction(({ track }) => track?.readyState === "ended", microphone, { timeout: 5_000 });
          await microphone.dispose();
          await page.getByRole("button", { name: "Home", exact: true }).click();
          await page.getByRole("button", { name: "Dictate message" }).waitFor();
          if (await draft.inputValue() !== "Draft:" || uploads.length !== baseline) throw Error("Leaving chat did not discard the recording without changing the draft.");
        }
        for (let run = 0; run < 3; run++) {
          await draft.fill("Draft:");
          await page.getByRole("button", { name: "Dictate message" }).click();
          const stop = page.getByRole("button", { name: "Stop recording" });
          await stop.waitFor();
          const since = performance.now();
          const decisionTitle = "Choose a rollout plan during dictation";
          const emptyChat = page.getByRole("heading", { name: "What are we working on, captain?" });
          let decisionId: string | undefined;
          if (!index && run === 0) {
            await emptyChat.waitFor();
            decisionId = runtime.cards.create({ mate: "firstmate", title: decisionTitle, body: "Choose a pilot group.", state: "held", holder: "captain", cardUi: { summary: "Choose a pilot group.", uiState: {} } }).id;
            await page.getByRole("button", { name: /^(?:Inbox 1|1 inbox)$/u }).first().waitFor();
            if (!(await emptyChat.isVisible())) throw Error("An incoming decision that no reply embeds appeared in the chat.");
            if (!(await stop.isVisible())) throw Error("An incoming decision stopped the recording in the same chat.");
          }
          if (run === 0) {
            await page.waitForFunction(() => Number(document.querySelector('[role="meter"]')?.getAttribute("aria-valuenow")) > 0);
            await page.screenshot({ path: join(dir, `${width}-recording.png`) });
          }
          await Bun.sleep(Math.max(0, 10_000 - (performance.now() - since)));
          const started = performance.now();
          await stop.click();
          if (run === 0 && await page.getByRole("status").filter({ hasText: "Transcribing" }).count()) await page.screenshot({ path: join(dir, `${width}-transcribing.png`) });
          await page.waitForFunction(() => /quick brown fox/iu.test(document.querySelector("textarea")?.value ?? "") || document.querySelector('[role="alert"]'), undefined, { timeout: 115_000 });
          const ms = performance.now() - started, text = await draft.inputValue();
          if (!text.startsWith("Draft: ") || words(text) !== words(`Draft: ${phrase}`)) throw Error(`${host.id}: ${text} ${(await page.getByRole("alert").allTextContents()).join(" ")}`);
          if (sent.length) throw Error(`Dictation sent a chat message: ${sent.join(" ")}`);
          if (uploads.length !== baseline + run + 1) throw Error(`${host.id}: expected ${run + 1} transcription uploads after cancelling, saw ${uploads.length - baseline}.`);
          if (run === 0) await page.screenshot({ path: join(dir, `${width}-transcript.png`) });
          console.log(`${host.id} ${name} run ${run + 1}: ${ms.toFixed(0)} ms stop to draft. ${text}`);
          if (decisionId) runtime.cards.cancelCard(decisionId, "Dictation transition verified", "captain");
        }
        await openVoice();
        if (index) await page.setViewportSize({ width: 390, height: 844 });
        const test = page.getByRole("button", { name: "Record test clip" });
        await test.click();
        const stop = page.getByRole("button", { name: "Stop recording" });
        await stop.waitFor();
        await Bun.sleep(10_000);
        await stop.click();
        await page.getByText(/s from stop to transcript/u).waitFor({ timeout: 115_000 });
        const transcript = await page.locator('p[role="status"]').innerText();
        if (words(transcript) !== words(phrase)) throw Error(`${host.id}: Settings test heard: ${transcript}`);
        await page.screenshot({ path: join(dir, `${width}-settings-test.png`) });
        if (index) {
          const replacement = { ...remote, label: `${remote.label} replacement`, fleetHome: `${remote.fleetHome}/replacement` };
          const weights = `voice/${Buffer.from(remote.id).toString("hex")}`;
          const file = `${weights}/${name === names.full ? "full" : "nano"}.gguf`;
          const linked = await runOnHost(remote, `mkdir -p ${shellQuote(`${replacement.fleetHome}/${weights}`)} && ln ${shellQuote(`${remote.fleetHome}/${file}`)} ${shellQuote(`${replacement.fleetHome}/${file}`)}`);
          if (!linked.ok) throw Error(`Could not prepare model weights at replacement destination: ${linked.stderr}`);
          const result = await page.request.post(`${url}/api/hosts`, { data: { ...replacement, bootstrap: false } });
          if (result.status() !== 201) throw Error(`Replacing the machine returned ${result.status()}.`);
          await select.getByText(replacement.label, { exact: true }).waitFor();
          if ((await (await page.request.get(`${url}/api/voice`)).json()).host !== remote.id) throw Error("Voice stopped selecting the replaced machine ID.");
          await available.waitFor();
          await available.click();
          await row.getByText("Active", { exact: true }).waitFor();
        }
        const deleteModel = row.getByRole("button", { name: `Delete ${name}`, exact: true });
        const staged = `${runtime.configStore.configPath}.${process.pid}.tmp`;
        mkdirSync(staged);
        try {
          const [failed] = await Promise.all([
            page.waitForResponse(res => new URL(res.url()).pathname === "/api/voice" && res.request().method() === "POST"),
            deleteModel.click(),
          ]);
          if (failed.status() !== 422) throw Error(`${host.id}: deleting the active model without a writable config returned ${failed.status()}.`);
          const state: VoiceStatus = await (await fetch(`${url}/api/voice`)).json();
          if (!state.models.some(model => model.id === state.active && model.name === name && model.downloaded)) throw Error(`${host.id}: failed delete did not preserve the active model and its weights.`);
        } finally { rmdirSync(staged); }
        await deleteModel.click();
        await row.getByText(/Not downloaded/u).waitFor();
        await page.getByText("Download and activate a model first.", { exact: true }).waitFor();
      }
      const syntheticKey = "gsk_synthetic_e2e_key_0000";
      const groqCalls: { authorization: string | null; contentType: string | null; model: unknown; language: unknown; name: string; type: string; bytes: Uint8Array }[] = [];
      const receiver = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async req => {
        const type = await wireFileType(req);
        const contentType = req.headers.get("content-type");
        const form = await req.formData(), sent = form.get("file");
        if (!(sent instanceof File)) return Response.json({ error: "no file" }, { status: 400 });
        groqCalls.push({ authorization: req.headers.get("authorization"), contentType, model: form.get("model"), language: form.get("language"), name: sent.name, type, bytes: new Uint8Array(await sent.arrayBuffer()) });
        return Response.json({ text: phrase });
      } });
      const realFetch = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (target !== "https://api.groq.com/openai/v1/audio/transcriptions") return realFetch(input, init);
        return realFetch(`http://127.0.0.1:${receiver.port}/openai/v1/audio/transcriptions`, init);
      }) as typeof fetch;
      const proxyUrl = `http://127.0.0.1:${configured.port}`;
      try {
        await openVoice(proxyUrl);
        await page.getByLabel("Transcription provider").click();
        await page.getByRole("option", { name: "Groq" }).click();
        await page.getByLabel("Groq API key").fill(syntheticKey);
        await page.getByRole("button", { name: "Save key", exact: true }).click();
        await page.getByText("A key is saved in Fleet’s secret store.").waitFor();
        await visit(proxyUrl);
        await draft.fill("Draft:");
        await page.getByRole("button", { name: "Dictate message" }).click();
        const hostedStop = page.getByRole("button", { name: "Stop recording" });
        await hostedStop.waitFor();
        await Bun.sleep(1_500);
        await hostedStop.click();
        await page.waitForFunction(() => /quick brown fox/iu.test(document.querySelector("textarea")?.value ?? "") || document.querySelector('[role="alert"]'), undefined, { timeout: 30_000 });
        const hostedText = await draft.inputValue();
        if (!hostedText.startsWith("Draft: ") || words(hostedText) !== words(`Draft: ${phrase}`)) throw Error(`hosted: ${hostedText} ${(await page.getByRole("alert").allTextContents()).join(" ")}`);
        if (sent.length) throw Error(`Hosted dictation sent a chat message: ${sent.join(" ")}`);
        const call = groqCalls[0], uploaded = audioIngress.at(-1);
        const ascii = (from: number, to: number) => call ? String.fromCharCode(...call.bytes.slice(from, to)) : "";
        const container = !call ? "" : call.bytes[0] === 0x1a && call.bytes[1] === 0x45 && call.bytes[2] === 0xdf && call.bytes[3] === 0xa3 ? "webm" : ascii(0, 4) === "OggS" ? "ogg" : ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE" ? "wav" : ascii(4, 8) === "ftyp" ? "m4a" : "";
        const mimes: Record<string, string> = { webm: "audio/webm", ogg: "audio/ogg", wav: "audio/wav", m4a: "audio/mp4" };
        if (groqCalls.length !== 1 || !call || call.authorization !== `Bearer ${syntheticKey}` || !call.contentType?.startsWith("multipart/form-data; boundary=") || call.model !== "whisper-large-v3-turbo" || call.language !== "en" || !container || !call.name.endsWith(`.${container}`) || call.type.split(";")[0] !== mimes[container] || !uploaded || !Buffer.from(call.bytes).equals(Buffer.from(uploaded))) throw Error(`hosted request contract: ${JSON.stringify(groqCalls.map(c => ({ authorized: c.authorization === `Bearer ${syntheticKey}`, model: c.model, language: c.language, name: c.name, type: c.type, size: c.bytes.length, container })))}`);
        await openVoice();
        await page.getByRole("button", { name: "Remove key", exact: true }).click();
        await page.getByText("Add a key to use Whisper Large V3 Turbo.").waitFor();
      } finally { globalThis.fetch = realFetch; receiver.stop(true); }
      const provider = () => runtime.configStore.get().voice.provider;
      const mutate = async (via: number, origin: string) => (await fetch(`http://127.0.0.1:${via}/api/voice`, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify({ action: "provider", provider: "local" }) })).status;
      const configuredOrigin = `http://127.0.0.1:${configured.port}`, otherOrigin = `http://127.0.0.1:${unconfigured.port}`;
      if (provider() !== "groq") throw Error(`Expected the hosted provider before the origin checks, saw ${provider()}.`);
      for (const [via, origin] of [[unconfigured.port, otherOrigin], [configured.port, otherOrigin], [unconfigured.port, configuredOrigin]] as const) {
        if (await mutate(via!, origin) !== 403 || provider() !== "groq") throw Error(`Origin ${origin} through the proxy on ${via} was not rejected without changing Settings.`);
      }
      if (await mutate(configured.port!, configuredOrigin) !== 200 || provider() !== "local") throw Error("The configured loopback origin through its proxy did not change Settings.");
      if (errors.length) throw Error(errors.join("\n"));
    } finally { await browser.close(); }
  } finally {
    if (originalOrigin === undefined) delete process.env.FLEET_VOICE_ORIGIN; else process.env.FLEET_VOICE_ORIGIN = originalOrigin;
    configured.stop(true);
    unconfigured.stop(true);
    server?.stop(true);
    await runtime.stop();
    runtime.cards.close();
    await runOnHost(remote, `rm -rf ${shellQuote(remote.fleetHome)}`);
  }
}
