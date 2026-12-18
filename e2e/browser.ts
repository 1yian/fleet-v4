import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { chromium } from "playwright";
import { createFleetInstance } from "../src/cli.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { ConfigStore } from "../src/config/store.ts";
import { findChromeBinary } from "./cdp.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

assert.equal(hostname().split(".")[0], "p620", "Run this live check on p620 with SSH to maverick");
const shots = process.argv[2] || "artifacts/browser";
mkdirSync(shots, { recursive: true });
const home = mkdtempSync(join(tmpdir(), "fleet-browser-e2e-"));
const reserve = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
const port = reserve.port;
reserve.stop(true);
assert.notEqual(port, 19223);
process.env.FLEET_BROWSER_PORT = String(port);
process.env.FLEET_BROWSER_HOST = "p620";
process.env.FLEET_BROWSER_PROFILE = join(home, "profile");
new ConfigStore(home).update({ piAuthPath: join(home, "auth.json"), piTiersPath: join(home, "tiers.json") });
const site = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
  if (new URL(req.url).pathname === "/other") return new Response('<title>Second</title><style>body{background:#2b1d3a}</style>', { headers: { "Content-Type": "text/html" } });
  return new Response(`<!doctype html>
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Field Notes</title>
<style>*{box-sizing:border-box}body{margin:0;background:#dce9ed;color:#17382f;font:16px system-ui}main{width:420px;margin:48px auto;border-radius:20px;padding:24px;background:white;box-shadow:0 8px 64px #2c564616}h1{margin:0;height:64px;letter-spacing:-1px}input,button{width:100%;font:inherit;border:1px solid #becdc2;border-radius:10px;height:48px;padding:0 14px}button{background:#184e3a;color:white;border:0}section{display:flex;gap:4px}main>*,section{margin-bottom:12px}</style>
<main><h1>Field Notes</h1><input id="nameField" placeholder="Journal name" oninput="document.title=this.value"><button onclick="passkey()">Sign in with a passkey</button>
<button onclick="document.title='Saved: '+nameField.value;this.textContent='Saved'">Create journal</button>
<section><button onclick="document.title='Prompt: '+prompt('Which journal?')">Prompt</button><button onclick="file.click()">File</button><button onclick="locate()">Location</button></section>
<input id="file" type="file" hidden oncancel="document.title='Picker closed'"><p id="note">Choose a journal.</p></main>
<script>
async function passkey() {
  note.textContent='Waiting for your passkey...';
  try { await navigator.credentials.get({ publicKey: { rpId:'localhost', challenge:crypto.getRandomValues(new Uint8Array(32)) } }); }
  catch { document.title=note.textContent='Passkey dismissed'; }
}
function locate() { navigator.geolocation.getCurrentPosition(()=>document.title='Allowed',()=>document.title='Denied') }
</script>`, { headers: { "Content-Type": "text/html" } });
} });
const target = `http://localhost:${site.port}`;
const browserUse = (code: string) => `ssh maverick "BU_CDP_URL='$BU_CDP_URL' BU_NAME='$BU_NAME' BROWSER_USE_OFFLINE=1 browser-use" <<'PY' 2>&1\n${code}\nPY\necho "exit=$?"`;
const wakeStep = { command: "", done: Promise.withResolvers<string>() };
const steps = new Map<string, { command: string; done: ReturnType<typeof Promise.withResolvers<string>> }>();
const runtime = await createFleetInstance({
  fleetHome: home, peerDiscovery: () => [], pollIntervalMs: 30, wakeCoalesceMs: 10, minWakeGapMs: 10,
  beforeStart: (inst) => installFauxE2eProviders(inst.router.models, {
    scenario(text, round, { lastToolResult }) {
      const step = text.includes("handed back the browser") ? wakeStep : [...steps].find(([key]) => text.includes(key))?.[1];
      if (!step) return undefined;
      if (step === wakeStep && round === 0) {
        const switchTab = text.match(/switch_tab\("[A-F0-9]+", activate=True\)/u)?.[0];
        step.command = browserUse(`${switchTab}\nprint(page_info())`);
      }
      if (round === 0) return fauxAssistantMessage([fauxToolCall("bash", { command: step.command })], { stopReason: "toolUse" });
      step.done.resolve(lastToolResult);
      const request = lastToolResult.match(/"cardId":"(c-\d+)"/u);
      return fauxAssistantMessage([fauxText(request ? `root = Col([CardEmbed("${request[1]}")])` : "Done.")]);
    },
  }),
});
const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
const base = `http://127.0.0.1:${server.port}`;
const { BU_CDP_URL } = runtime.browser.env, proxyPort = new URL(BU_CDP_URL).port;
const bridge = Bun.spawn(["ssh", "-o", "ExitOnForwardFailure=yes", "-R", `127.0.0.1:${proxyPort}:127.0.0.1:${proxyPort}`, "maverick", "echo ready; exec cat >/dev/null"], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
async function mate(command: string) {
  const key = `browser-step-${steps.size + 1}`, step = { command, done: Promise.withResolvers<string>() };
  steps.set(key, step);
  const sent = fetch(`${base}/api/chats/firstmate/messages`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: key }) });
  const timer = setTimeout(() => step.done.reject(Error(`${key} did not finish`)), 90_000);
  try {
    const out = await step.done.promise;
    assert.equal((await sent).status, 200);
    return out;
  } finally { clearTimeout(timer); }
}
async function agent(code: string, blocked = false) {
  const out = await mate(browserUse(code));
  if (blocked) {
    assert.doesNotMatch(out, /exit=0/);
    assert.match(out, /Captain is currently controlling the browser|HTTP 409/);
    const denied = await fetch(`${BU_CDP_URL}/json/version`);
    assert.equal(denied.status, 409);
    assert.equal(await denied.text(), "Captain is currently controlling the browser");
    console.log("browser-use blocked: Captain is currently controlling the browser");
  } else {
    assert.match(out, /exit=0/);
    console.log(out.trim());
  }
  return out;
}
const browser = await chromium.launch({ executablePath: findChromeBinary() });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
const page = await context.newPage();
page.setDefaultTimeout(12_000);
page.on("pageerror", (err) => console.error(err.message));
page.on("response", (res) => { if (res.url().includes("/api/browser/") && res.status() >= 400) console.log(res.url(), res.status()); });
const headers = { "Content-Type": "application/json", origin: base };
const post = (action: string, body: unknown) => fetch(`${base}/api/browser/${action}`, { method: "POST", headers, body: JSON.stringify(body) });
const button = (name: string) => page.getByRole("button", { name, exact: true });
const canvas = page.getByLabel("Live browser");
const width = (size: number) => page.waitForFunction(size => document.querySelector("canvas")?.width === size, size);
const point = (dx: number, y: number) => canvas.evaluate((el, [dx, y]) => {
  const c = el as HTMLCanvasElement, box = c.getBoundingClientRect();
  return { x: box.x + box.width * (0.5 + dx / c.width), y: box.y + y * box.height / c.height };
}, [dx, y] as const);
const click = async (dx: number, y: number) => { const p = await point(dx, y); await page.mouse.click(p.x, p.y); };
const waitTitle = (title: string) => page.evaluate(title => new Promise<void>((resolve, reject) => {
  const stream = new EventSource("/api/browser/stream");
  const timeout = setTimeout(() => { stream.close(); reject(Error(`Missing tab title: ${title}`)); }, 8000);
  stream.addEventListener("state", event => {
    const { tabs } = JSON.parse(event.data);
    if (tabs.some((t: { title: string }) => t.title.endsWith(title))) {
      stream.close(); clearTimeout(timeout); resolve();
    }
  });
}), title);
const waitModal = () => page.waitForFunction(() => {
  const c = document.querySelector("canvas")!;
  const ctx = c.getContext("2d")!;
  return ctx.getImageData(8, 150, 1, 1).data[0]! < 150 && ctx.getImageData(c.width / 2 - 190, 150, 1, 1).data[0]! > 235;
});
const shoot = async (label: string) => {
  await page.mouse.move(1, 1);
  for (const theme of ["dark", "light"] as const) {
    if (await page.locator("html").evaluate((el) => el.classList.contains("dark")) !== (theme === "dark")) {
      const mobile = page.viewportSize()!.width < 768;
      if (mobile) await button("Open navigation").click();
      await page.getByTitle(`Switch to ${theme} mode`).filter({ visible: true }).click();
      if (mobile) await button("Close navigation").click();
    }
    await page.screenshot({ path: join(shots, `${label}-${theme}.png`), animations: "disabled" });
  }
};
try {
  assert.equal(new TextDecoder().decode((await bridge.stdout.getReader().read()).value).trim(), "ready");
  const state = async () => await (await fetch(`${base}/api/browser/state`, { headers })).json() as { status: string; activeTabId: string; mobile: boolean; surface: string };
  assert.equal((await state()).status, "stopped");
  assert.equal((await post("input", { type: "text", text: "no" })).status, 409);
  assert.equal((await post("command", { action: "reload" })).status, 409);
  assert.match(await agent(`new_tab("${target}")\nactivate_tab(current_tab())\nprint(page_info())`), /Field Notes/);
  const tab = (await state()).activeTabId;
  await page.goto(base);
  await button("Browser").click();
  await canvas.waitFor();
  await page.getByText("First Mate driving").waitFor();
  await shoot("desktop-view");
  await button("Take control").click();
  await width(1440);
  await agent(`goto_url("${target}/other")`, true);
  await click(0, 307);
  await waitModal();
  await shoot("desktop-passkey");
  await button("Done (hand back)").click();
  await width(1439);
  await button("Take control").click();
  await width(1440);
  await waitModal();
  await click(163, 346);
  await waitTitle("Passkey dismissed");
  await click(-126, 427);
  await waitModal();
  await page.keyboard.type("Creek");
  await page.keyboard.press("Enter");
  await waitTitle("Prompt: Creek");
  await click(126, 427);
  await page.waitForFunction(() => {
    const ctx = document.querySelector("canvas")!.getContext("2d")!;
    const [r, g, b] = ctx.getImageData(152, 125, 1, 1).data;
    return r! > 240 && g! > 240 && b! > 240;
  });
  await shoot("permission");
  await button("Esc").click();
  await waitTitle("Denied");
  await click(0, 247);
  await page.keyboard.type("North");
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.evaluate(() => navigator.clipboard.writeText(" Shore"));
  await page.keyboard.press("Control+v");
  await waitTitle("North Shore");
  assert.equal((await post("control", { action: "release" })).status, 200);
  await page.getByText("First Mate driving").waitFor();
  assert.equal((await state()).activeTabId, tab);
  await page.setViewportSize({ width: 390, height: 844 });
  await shoot("phone-view");
  await page.setViewportSize({ width: 1440, height: 900 });
  await button("Home").click();
  assert.match(await agent(`new_tab("${target}/other")\nactivate_tab(current_tab())\nprint(page_info())`), /Second/);
  const request = `curl -sS -w ' http=%{http_code}' "$FLEET_API_URL/api/browser/handoff" -H "Authorization: Bearer $FLEET_AXI_TOKEN" -H 'Content-Type: application/json' -d '{"note":"Choose a journal name in Field Notes."}'`;
  const handoff = await mate(request);
  assert.match(handoff, /"note":"Choose a journal name in Field Notes\."/);
  assert.match(handoff, /http=201/);
  const id = handoff.match(/"cardId":"(c-\d+)"/u)![1]!;
  await page.getByRole("navigation").getByText("Needs you").waitFor();
  const preview = page.getByLabel("Live browser preview");
  await preview.waitFor();
  await preview.click();
  assert.match(await agent('js(\'document.title="Chat confirmation"; document.body.style.background="#27ae60"\')\nprint(page_info())'), /Chat confirmation/);
  await page.waitForFunction(() => {
    const ctx = document.querySelector<HTMLCanvasElement>('canvas[aria-label="Live browser preview"]')!.getContext("2d")!;
    const [r, g] = ctx.getImageData(10, 10, 1, 1).data;
    return r! < 50 && g! > 160;
  });
  assert.match(await mate(`fleet card close ${id} --result "Resolved in chat"`), /marked done/);
  await page.getByText("Resolved", { exact: true }).waitFor();
  await preview.waitFor({ state: "detached" });
  assert.match(await mate(request), /http=201/);
  await preview.waitFor();
  assert.equal((await post("control", { action: "take", cardId: id })).status, 409);
  assert.equal((await post("control", { action: "take" })).status, 409);
  assert.match(await agent(`goto_url("${target}/other")\nprint(page_info())`), /Second/);
  const observer = await context.newPage();
  await observer.goto(base);
  await observer.getByRole("button", { name: /Inbox 1/ }).click();
  const observerRow = observer.locator("[data-inbox-row]");
  const observerPreview = observerRow.getByLabel("Live browser preview");
  await observerPreview.waitFor();
  await observerRow.getByRole("button", { name: /^#\d+$/u }).click();
  const reader = observer.getByRole("dialog");
  await reader.getByText("Choose a journal name in Field Notes.", { exact: true }).waitFor();
  assert.equal(await reader.getByLabel("Live browser preview").count(), 0);
  await reader.getByRole("button", { name: "Close", exact: true }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await button("Take over browser").click();
  await page.waitForURL(`${base}/#browser`);
  await observerRow.getByText("You have control").waitFor();
  await observerPreview.waitFor({ state: "detached" });
  assert.equal(await observerRow.getByRole("button", { name: /browser/i }).count(), 0);
  await observer.close();
  await canvas.waitFor();
  await width(500);
  await agent(`goto_url("${target}/other")`, true);
  const current = await state();
  assert.notEqual(current.activeTabId, tab);
  assert.equal((await post("input", { type: "text", text: "stale", surface: "expired" })).status, 502);
  await canvas.focus();
  await page.keyboard.press("Control+Shift+Tab");
  await page.waitForFunction(() => {
    const ctx = document.querySelector("canvas")!.getContext("2d")!;
    const [r, g, b] = ctx.getImageData(18, 130, 1, 1).data;
    return r! > 210 && g! > r! && b! > g!;
  });
  const touch = await page.context().newCDPSession(page);
  await touch.send("Emulation.setTouchEmulationEnabled", { enabled: true });
  const start = async (dx: number, y: number) => touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [await point(dx, y)] });
  const end = () => touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  const tap = async (dx: number, y: number) => { await start(dx, y); await end(); };
  await tap(0, 307);
  await waitModal();
  await shoot("phone-passkey");
  await button("Esc").click();
  await page.waitForFunction(() => document.querySelector("canvas")!.getContext("2d")!.getImageData(8, 150, 1, 1).data[0]! > 210);
  await tap(0, 427);
  await page.waitForFunction(() => document.querySelector("canvas")!.width > 500);
  await page.getByTitle("Zoom in").click();
  await page.getByTitle("Fit to screen").waitFor();
  const cancel = [await canvas.evaluate(el => (el as HTMLCanvasElement).width / 2 - 139), 799] as const;
  await page.waitForFunction(dx => {
    const c = document.querySelector("canvas")!;
    const box = c.getBoundingClientRect();
    return box.left + box.width * (0.5 + dx / c.width) > innerWidth;
  }, cancel[0]);
  await start(160, 600);
  await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [await point(-160, 450)] });
  await end();
  await page.waitForFunction(([dx, y]) => {
    const c = document.querySelector("canvas")!;
    const box = c.getBoundingClientRect();
    return document.elementFromPoint(box.left + box.width * (0.5 + dx / c.width), box.top + y * box.height / c.height) === c;
  }, cancel);
  await tap(...cancel);
  await waitTitle("Picker closed");
  await width(500);
  await tap(132, 258);
  await page.getByTitle("Show keyboard").click();
  await page.keyboard.press("End");
  await page.keyboard.insertText(" Café");
  await page.keyboard.insertText("漢");
  await page.keyboard.insertText("字");
  await waitTitle("North Shore Café漢字");
  await start(0, 367);
  await page.getByTitle("Desktop viewport").evaluate(el => (el as HTMLElement).click());
  await width(1440);
  await end();
  assert.equal((await post("input", { type: "text", surface: current.surface, text: "stale" })).status, 502);
  await page.getByTitle("Phone viewport").click();
  await width(500);
  await tap(-126, 427);
  await waitModal();
  await button("Done (hand back)").click();
  await page.getByRole("alert").getByText("Could not verify the visible Chrome tab.", { exact: false }).waitFor();
  await page.getByText("You have control").waitFor();
  assert.equal((await state()).activeTabId, current.activeTabId);
  assert.equal(runtime.cards.listInbox("active").length, 1);
  await button("Esc").click();
  await waitTitle("Prompt: null");
  await tap(0, 367);
  await waitTitle("Saved: North Shore Café漢字");
  const release = await post("control", { action: "release" });
  assert.equal(release.status, 409);
  assert.match(await release.text(), /Done \(hand back\)/);
  assert.equal((await fetch(`${BU_CDP_URL}/json/version`)).status, 409);
  assert.equal(runtime.cards.listInbox("active").length, 1);
  await button("Done (hand back)").click();
  await page.getByText("First Mate driving").waitFor();
  await width(1439);
  assert.equal((await state()).activeTabId, tab);
  const resumed = await Promise.race([wakeStep.done.promise, Bun.sleep(30_000).then(() => { throw Error("First Mate could not drive the browser right after handback"); })]);
  assert.match(resumed, /exit=0/);
  assert.match(resumed, /Saved: North Shore Café漢字/);
  assert.equal(runtime.cards.listInbox("active").length, 0);
  assert.equal(await Bun.spawn([process.execPath, "e2e/screenshot.ts", `${base}/#browser`, join(shots, "page.png"), "[data-ready] canvas.block"], { stdout: "inherit", stderr: "inherit" }).exited, 0);
  await button("Take control").click();
  await page.getByText("You have control").waitFor();
  assert.equal((await post("command", { action: "restart" })).status, 200);
  await canvas.waitFor();
  await page.getByText("You have control").waitFor();
  await width(500);
  const detached = canvas.waitFor({ state: "hidden" });
  assert.equal(await Bun.spawn(["systemctl", "--user", "stop", `fleet-chrome-${port}`]).exited, 0);
  await detached;
  await canvas.waitFor({ timeout: 30_000 });
  await page.getByText("You have control").waitFor();
  console.log("Browser takeover passed: WebAuthn, JS prompt, permission bubble, chooser, desktop and touch input, paste, zoom/pan, tabs, live preview, chat-only close, stale click rejection, inline takeover, visible-tab wake, geometry restore, restart and recovery");
} catch (err) {
  console.error((await page.locator("body").innerText()).slice(-900));
  await page.screenshot({ path: join(shots, "failure.png") });
  throw err;
} finally {
  await browser.close();
  bridge.kill();
  await site.stop(true);
  await server.stop(true);
  await runtime.stop(); runtime.cards.close();
  await Bun.spawn(["systemctl", "--user", "stop", `fleet-chrome-${port}`], { stderr: "ignore" }).exited;
  rmSync(home, { recursive: true, force: true });
}
