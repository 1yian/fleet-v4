// Run after build:web. Chrome talks to the built Fleet app; only the OAuth upstream is scripted.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createFleetInstance } from "../src/cli.ts";
import { startFleetHttpServer } from "../src/server/http.ts";

const home = mkdtempSync(join(tmpdir(), "fleet-accounts-proof-"));
process.env.HOME = home;
const id = "anthropic-2", api = "/api/accounts", code = "DEMO-CODE";
const piAuthPath = join(home, "auth.json");
writeFileSync(piAuthPath, JSON.stringify({ [id]: { type: "api_key", key: "synthetic-proof-key" } }));
writeFileSync(join(home, "fleet.yaml"), JSON.stringify({ dataDir: home, piAuthPath, piTiersPath: join(home, "tiers.json") }));
const runtime = await createFleetInstance({ fleetHome: home, startScheduler: false });
const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("Foreign page", { headers: { "Content-Type": "text/html" } }) });
const browser = await chromium.launch({ channel: "chrome", headless: true });
const originalFetch = globalThis.fetch;
try {
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL) => {
    switch (String(input)) {
      case "https://auth.x.ai/oauth2/device/code": return Response.json({ device_code: "private-fixture", user_code: code, verification_uri: "https://accounts.x.ai/device", expires_in: 300, interval: 5 });
      case "https://auth.x.ai/oauth2/token": return Response.json({ error: "authorization_pending" }, { status: 400 });
      default: throw Error("Unexpected upstream request in Accounts proof");
    }
  }, { preconnect: originalFetch.preconnect });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1140 } });
  page.setDefaultTimeout(10000);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const shot = (name: string) => page.screenshot({ path: join(import.meta.dirname, `screenshots/${name}.png`), animations: "disabled" });
  const response = async (method: string, path: string, status: number, action: () => Promise<unknown>) => {
    const [res] = await Promise.all([page.waitForResponse(r => r.url() === new URL(path, server.url).href && r.request().method() === method), action()]);
    assert.equal(res.status(), status);
    if (path !== api) assert.equal(await res.headerValue('access-control-allow-origin'), null);
    console.log(`Fleet page: ${method} ${path} → ${res.status()}`);
    return res;
  };
  await page.goto(server.url.href, { waitUntil: "domcontentloaded" });
  await button("Open project settings").click();
  await response('GET', api, 200, () => button('Accounts').click());
  const rowButton = (name: string, action: string) => page.locator('strong').filter({ hasText: name }).locator('..').getByRole('button', { name: action, exact: true });
  const label = 'Work subscription';
  page.once('dialog', dialog => dialog.accept(label));
  await response('PATCH', `${api}/${id}`, 200, () => rowButton(id, 'Rename').click());
  await response('PATCH', `${api}/${id}`, 200, () => rowButton(label, 'Prefer').click());
  await rowButton(label, 'Clear preference').waitFor();
  await response('PATCH', `${api}/${id}`, 200, () => rowButton(label, 'Pause').click());
  await rowButton(label, 'Resume').waitFor();
  await shot('accounts');

  const poll = page.waitForResponse(r => r.request().method() === 'GET' && r.url().startsWith(new URL(`${api}/login/`, server.url).href));
  const start = await response('POST', `${api}/login`, 201, () => button('Sign in with xAI').click());
  const login = `${api}/login/${(await start.json()).id}`;
  const challenge = await poll;
  assert.equal(challenge.url(), new URL(login, server.url).href);
  assert.equal(challenge.status(), 200);
  const headers = await challenge.request().allHeaders();
  assert.equal(headers.origin, undefined);
  assert.equal(new URL(headers.referer!).origin, server.url.origin);
  assert.equal(await challenge.headerValue('access-control-allow-origin'), null);
  console.log('Fleet page: GET login poll → 200 (Referer present, Origin absent)');
  await page.getByText(code, { exact: true }).waitFor();
  await shot('accounts-device');

  const foreign = await browser.newPage();
  await foreign.goto(other.url.href);
  // CORS hides the denied response from page JS. Observe the wire status and headers via CDP.
  const network = await foreign.context().newCDPSession(foreign);
  await network.send('Network.enable');
  const requests = new Map<string, string>();
  const received = new Map<string, { statusCode: number; headers: Record<string, unknown> }>();
  network.on('Network.requestWillBeSent', e => requests.set(e.requestId, `${e.request.method} ${e.request.url}`));
  network.on('Network.responseReceivedExtraInfo', e => received.set(e.requestId, e));
  for (const [method, path] of [['POST', `${api}/login`], ['GET', login]] as const) {
    const url = new URL(path, server.url).href;
    const blocked = await foreign.evaluate(async ({ method, url }) => {
      try { await fetch(url, { method, ...(method === 'POST' ? { headers: { 'Content-Type': 'text/plain' }, body: '{}' } : {}) }); return false; }
      catch { return true; }
    }, { method, url });
    assert.equal(blocked, true);
    const request = [...requests].find(([, desc]) => desc === `${method} ${url}`);
    assert.ok(request);
    const wire = received.get(request[0]);
    assert.equal(wire?.statusCode, 403);
    assert.ok(!Object.keys(wire.headers).some(k => k.toLowerCase() === 'access-control-allow-origin'));
    console.log(`Foreign page: ${method} ${path} → 403 (no Access-Control-Allow-Origin)`);
  }
  const list = await foreign.evaluate(async url => { const r = await fetch(url); return { status: r.status, text: await r.text() }; }, new URL(api, server.url).href);
  assert.equal(list.status, 200);
  assert.ok(JSON.parse(list.text).accounts.some((a: { id: string }) => a.id === id));
  assert.ok(!list.text.includes(code) && !list.text.includes('userCode'));
  console.log('Foreign page: GET account list → 200, readable, no user code');

  await response('DELETE', login, 200, () => button('General').click());
  await response('GET', api, 200, () => button('Accounts').click());
  page.once('dialog', dialog => dialog.accept());
  await response('DELETE', `${api}/${id}`, 200, () => rowButton(label, 'Disconnect').click());
  await page.getByText(label, { exact: true }).waitFor({ state: 'detached' });
  assert.equal(runtime.router.accounts.meta(id).detached, true);
} finally {
  globalThis.fetch = originalFetch;
  await browser.close();
  await other.stop(true);
  await server.stop(true);
  await runtime.stop();
  rmSync(home, { recursive: true, force: true });
}
