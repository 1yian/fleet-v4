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
process.env.FLEET_BROWSER_PORT = String(port);
process.env.FLEET_BROWSER_HOST = "p620";
process.env.FLEET_BROWSER_PROFILE = join(home, "profile");
new ConfigStore(home).update({ piAuthPath: join(home, "auth.json"), piTiersPath: join(home, "tiers.json") });
const site = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(`<!doctype html>
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Field Notes</title>
<style>*{box-sizing:border-box}body{margin:0;display:grid;place-items:center;height:100vh;background:#edf3ee;color:#17382f;font:16px system-ui}main{width:min(420px,90vw);border-radius:20px;padding:32px;background:white;box-shadow:0 8px 64px #2c564616}h1{margin:0 0 20px;letter-spacing:-1px}input,button{width:100%;font:inherit;border:1px solid #becdc2;border-radius:10px;height:48px;padding:0 14px}button{margin-top:16px;background:#184e3a;color:white;border:0}</style>
<main><h1>Field Notes</h1><input placeholder="Name your journal" oninput="document.title=this.value"><button onclick="document.title='Saved: '+document.querySelector('input').value;this.textContent='Saved'">Create journal</button></main>`, { headers: { "Content-Type": "text/html" } }) });
const target = `http://127.0.0.1:${site.port}`;
const clicked = Promise.withResolvers<void>(), clicks: string[] = [];
const second = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
  if (new URL(req.url).pathname === "/click") { clicks.push("click"); clicked.resolve(); return new Response(null, { status: 204 }); }
  return new Response(`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Second</title><style>html,body{margin:0;height:100%;background:#2b1d3a}</style><script>document.onclick=()=>fetch("/click")</script>`, { headers: { "Content-Type": "text/html" } });
} });
const secondTarget = `http://127.0.0.1:${second.port}`;
const browserUse = (code: string) => `ssh maverick "BU_CDP_URL='$BU_CDP_URL' BU_NAME='$BU_NAME' BROWSER_USE_OFFLINE=1 browser-use" <<'PY' 2>&1\n${code}\nPY\necho "exit=$?"`;
const wakeStep = { command: browserUse("print(page_info())"), done: Promise.withResolvers<string>() };
const steps = new Map<string, { command: string; done: ReturnType<typeof Promise.withResolvers<string>> }>();
const runtime = await createFleetInstance({
  fleetHome: home, peerDiscovery: () => [], pollIntervalMs: 30, wakeCoalesceMs: 10, minWakeGapMs: 10,
  beforeStart: (inst) => installFauxE2eProviders(inst.router.models, {
    scenario(text, round, { lastToolResult }) {
      const step = text.includes("handed back the browser") ? wakeStep : [...steps].find(([key]) => text.includes(key))?.[1];
      if (!step) return undefined;
      if (round === 0) return fauxAssistantMessage([fauxToolCall("bash", { command: step.command })], { stopReason: "toolUse" });
      step.done.resolve(lastToolResult);
      return fauxAssistantMessage([fauxText("Done.")]);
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
    assert.match(out, /Captain is currently controlling the browser/);
    console.log("browser-use blocked: Captain is currently controlling the browser");
  } else {
    assert.match(out, /exit=0/);
    console.log(out.trim());
  }
  return out;
}
const browser = await chromium.launch({ executablePath: findChromeBinary() });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
page.setDefaultTimeout(12_000);
page.on("pageerror", (err) => console.error(err.message));
page.on("response", (res) => { if (res.url().includes("/api/browser/") && res.status() >= 400) console.log(res.url(), res.status()); });
const headers = { "Content-Type": "application/json", origin: base };
const post = (action: string, body: unknown) => fetch(`${base}/api/browser/${action}`, { method: "POST", headers, body: JSON.stringify(body) });
const button = (name: string) => page.getByRole("button", { name, exact: true });
const canvas = page.getByLabel("Live browser");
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
  const state = async () => await (await fetch(`${base}/api/browser/state`, { headers })).json() as { status: string; activeTabId: string; mobile: boolean };
  assert.equal((await state()).status, "stopped");
  assert.equal((await post("input", { type: "text", text: "no" })).status, 409);
  assert.equal((await post("command", { action: "reload" })).status, 409);
  assert.match(await agent(`new_tab("https://example.com")\nprint(page_info())`), /Example Domain/);
  const tab = (await state()).activeTabId;
  await page.goto(base);
  await button("Browser").click();
  await canvas.waitFor();
  await page.getByText("First Mate driving").waitFor();
  await shoot("desktop-view");
  await button("Take control").click();
  await page.getByText("You have control").waitFor();
  await agent(`goto_url("https://example.org/")`, true);
  await page.getByTitle("New tab", { exact: true }).filter({ has: page.locator("svg.lucide-plus") }).click();
  await page.locator('button[aria-pressed="true"][title="New tab"]').waitFor();
  await page.locator('button[aria-pressed="true"]').locator("..").getByLabel("Close New tab").click();
  await page.getByText(/Example Domain|example.com/).first().waitFor();
  await canvas.waitFor();
  await button("Done (hand back)").click();
  await page.getByText("First Mate driving").waitFor();
  assert.equal((await state()).activeTabId, tab);
  await page.setViewportSize({ width: 390, height: 844 });
  await shoot("phone-view");
  await page.setViewportSize({ width: 1440, height: 900 });
  await button("Home").click();
  const handoff = await mate(`curl -sS -w ' http=%{http_code}' "$FLEET_API_URL/api/browser/handoff" -H "Authorization: Bearer $FLEET_AXI_TOKEN" -H 'Content-Type: application/json' -d '{"note":"Choose a journal name in Field Notes."}'`);
  assert.match(handoff, /"note":"Choose a journal name in Field Notes\."/);
  assert.match(handoff, /http=201/);
  await page.getByRole("navigation").getByText("Needs you").waitFor();
  await agent(`goto_url("https://example.org/")`, true);
  await page.getByRole("button", { name: /Inbox 1/ }).click();
  await page.getByText("Take over First Mate’s browser").first().click();
  await button("Open Browser").click();
  await page.waitForURL(`${base}/#browser`);
  await canvas.waitFor();
  await button("Take control").click();
  await page.getByText("You have control").waitFor();
  await agent(`goto_url("https://example.org/")`, true);
  const current = await state();
  assert.equal((await post("input", { type: "text", text: "stale", tab: "not-the-active-tab", mobile: current.mobile })).status, 502);
  assert.equal((await post("input", { type: "text", text: "stale", tab: current.activeTabId, mobile: !current.mobile })).status, 502);
  await page.getByLabel("Address", { exact: true }).fill("no-such-host.invalid");
  await page.getByLabel("Address", { exact: true }).press("Enter");
  await page.getByRole("alert").getByText(/Navigation failed/).waitFor();
  await page.getByLabel("Address", { exact: true }).fill(target);
  await page.getByLabel("Address", { exact: true }).press("Enter");
  await page.getByText(/Field Notes/).filter({ visible: true }).first().waitFor();
  const waitForSite = async () => page.waitForFunction(() => {
    const c = document.querySelector("canvas")!;
    const [r, g, b] = c.getContext("2d")!.getImageData(12, 12, 1, 1).data;
    return r! > 225 && r! < 245 && g! > r! && b! < g!;
  });
  await waitForSite();
  const center = async (offset: number) => canvas.evaluate((el, offset) => {
    const rect = el.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 + offset * rect.height / (el as HTMLCanvasElement).height };
  }, offset);
  const field = await center(0);
  await page.mouse.click(field.x, field.y);
  await page.keyboard.type("North");
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.evaluate(() => navigator.clipboard.writeText(" Shore"));
  await page.keyboard.press("Control+v");
  await page.getByText(/North Shore/).first().waitFor();
  await shoot("desktop-control");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByTitle("Phone viewport").click();
  await page.waitForFunction(() => document.querySelector("canvas")?.width === 390);
  await waitForSite();
  const touch = await page.context().newCDPSession(page);
  await touch.send("Emulation.setTouchEmulationEnabled", { enabled: true });
  const tap = async (offset: number) => {
    await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [await center(offset)] });
    await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  };
  await tap(0);
  await page.getByTitle("Show keyboard").click();
  await page.keyboard.insertText(" Trail");
  await page.getByText(/North Shore Trail/).first().waitFor();
  await shoot("phone-control");
  await tap(63);
  await page.getByText(/Saved: North Shore Trail/).first().waitFor();
  const waitForSecond = () => page.waitForFunction(() => {
    const [r, g, b] = document.querySelector("canvas")!.getContext("2d")!.getImageData(12, 12, 1, 1).data;
    return r! < 80 && g! < 60 && b! > r!;
  });
  await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [await center(0)] });
  await page.getByTitle("New tab", { exact: true }).filter({ has: page.locator("svg.lucide-plus") }).evaluate((el) => (el as HTMLElement).click());
  await page.locator('button[aria-pressed="true"][title="New tab"]').waitFor();
  await page.getByLabel("Address", { exact: true }).fill(secondTarget);
  await page.getByLabel("Address", { exact: true }).press("Enter");
  await waitForSecond();
  await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await page.getByTitle("Reload").click();
  await page.waitForFunction(() => ![...document.querySelectorAll("button")].find((b) => b.textContent === "Done (hand back)")?.disabled);
  assert.equal(clicks.length, 0);
  await waitForSecond();
  await tap(0);
  await Promise.race([clicked.promise, Bun.sleep(15_000).then(() => { throw Error("Tap on the second page never arrived"); })]);
  assert.equal(clicks.length, 1);
  await page.getByLabel("Close Second").click();
  await page.getByText(/Saved: North Shore Trail/).first().waitFor();
  await waitForSite();
  await button("Done (hand back)").click();
  await page.getByText("First Mate driving").waitFor();
  assert.equal((await state()).activeTabId, tab);
  const resumed = await Promise.race([wakeStep.done.promise, Bun.sleep(30_000).then(() => { throw Error("First Mate could not drive the browser right after handback"); })]);
  assert.match(resumed, /exit=0/);
  assert.match(resumed, /Saved: North Shore Trail/);
  assert.equal(runtime.cards.listInbox("active").length, 0);
  assert.equal(await Bun.spawn([process.execPath, "e2e/screenshot.ts", `${base}/#browser`, join(shots, "page.png"), "[data-ready] canvas.block"], { stdout: "inherit", stderr: "inherit" }).exited, 0);
  await button("Take control").click();
  await page.getByText("You have control").waitFor();
  assert.equal((await post("command", { action: "restart" })).status, 200);
  await canvas.waitFor();
  await page.getByText("You have control").waitFor();
  await page.getByLabel("Address", { exact: true }).fill(target);
  await page.getByLabel("Address", { exact: true }).press("Enter");
  await waitForSite();
  const detached = canvas.waitFor({ state: "hidden" });
  assert.equal(await Bun.spawn(["systemctl", "--user", "stop", `fleet-chrome-${port}`]).exited, 0);
  await detached;
  await canvas.waitFor({ timeout: 30_000 });
  await page.getByText("You have control").waitFor();
  console.log("Browser takeover passed: desktop and touch input, paste, tabs, Inbox, lock, wake, handback, restart and recovery");
} catch (err) {
  console.error((await page.locator("body").innerText()).slice(-900));
  await page.screenshot({ path: join(shots, "failure.png") });
  throw err;
} finally {
  await browser.close();
  bridge.kill();
  await site.stop(true);
  await second.stop(true);
  await server.stop(true);
  await runtime.stop(); runtime.cards.close();
  await Bun.spawn(["systemctl", "--user", "stop", `fleet-chrome-${port}`], { stderr: "ignore" }).exited;
  rmSync(home, { recursive: true, force: true });
}
