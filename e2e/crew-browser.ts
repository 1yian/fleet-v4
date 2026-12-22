import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { chromium } from "playwright";
import { createFleetInstance } from "../src/cli.ts";
import { ConfigStore } from "../src/config/store.ts";
import { bootstrapRemoteHost, shellQuote } from "../src/runner/hosts.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { installReviewFixture } from "../test-support/reviewFixture.ts";
import { findChromeBinary } from "./cdp.ts";
import type { BrowserState } from "../src/browser/session.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

const home = mkdtempSync(join(tmpdir(), "crew-browser-"));
const override = process.env.FLEET_E2E_SSH_TARGET;
const splitHosts = !override && hostname().split(".")[0] === "p620";
const chromeHost = override || "p620";
const sshTarget = splitHosts ? "maverick" : chromeHost;
const remote = (command: string, host = sshTarget) => execFileSync("ssh", ["-T", "-o", "BatchMode=yes", host, command], { encoding: "utf8" }).trim();
const dir = remote("mktemp -d /tmp/crew-browser-XXXXXXXX");
assert.match(dir, /^\/tmp\/crew-browser-\w+$/);
const port = remote(`python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])'`, chromeHost);
assert.match(port, /^\d+$/);
assert.notEqual(port, "19223");
process.env.FLEET_BROWSER_HOST = chromeHost;
process.env.FLEET_BROWSER_PROFILE = `${splitHosts ? home : dir}/profile`;
process.env.FLEET_BROWSER_PORT = port;
installReviewFixture(join(home, "bin"));
process.env.REVIEW_HOME = home;
process.env.BH_RUNTIME_DIR ||= home;
process.env.BH_TMP_DIR = home;
process.env.BH_OWNER_PID = String(process.pid);
process.env.PATH = `${home}/bin:${process.env.PATH}`;
new ConfigStore(home).update({ piAuthPath: join(home, "auth.json"), piTiersPath: join(home, "tiers.json") });
const shots = process.argv[2] || "artifacts/crew-browser";
mkdirSync(shots, { recursive: true });
const gates = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
const site = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 180, async fetch(req) {
  const name = new URL(req.url).pathname.slice(1);
  if (name === "Captain") {
    const accepted = req.headers.get("cookie")?.includes("journal=ui-signed-in") || req.method === "POST" && (await req.formData()).get("code") === "fleet-demo-4821";
    const markup = accepted ? '<h1>Captain signed in</h1><p>Journal access confirmed.</p>' : '<h1>Journal sign-in</h1><p>Enter the synthetic access code.</p><form method="post"><input name="code" aria-label="Access code" autocomplete="one-time-code" autofocus required><button>Sign in</button></form>';
    return new Response(`<title>${accepted ? "Captain signed in" : "Journal sign-in"}</title><style>body{background:#edf0ed;color:#153c38;font:22px system-ui;margin:12% auto;width:480px}main{background:white;border-radius:18px;padding:32px}input,button{font:inherit;margin-right:12px}small{color:#627975}</style><main><small>Field Notes</small>${markup}</main>`, { headers: { "content-type": "text/html", ...(accepted ? { "set-cookie": "journal=ui-signed-in; Path=/; SameSite=Lax" } : {}) } });
  }
  gates.get(`${name}-entered`)?.resolve();
  await gates.get(name)?.promise;
  return new Response(`<title>${name}</title><style>body{background:#edf0ed;color:#153c38;font:22px system-ui;margin:12% auto;width:480px}main{background:white;border-radius:18px;padding:32px}h1{font-size:36px}small{color:#627975}</style><main><small>Field Notes</small><h1>${name}</h1><p>Journal access confirmed.</p></main>`, { headers: { "content-type": "text/html" } });
} });
const target = `http://127.0.0.1:${site.port}`;
const cli = (code: string) => `BROWSER_USE_OFFLINE=1 browser-use <<'PY' 2>&1\n${code}\nPY`;
const handoff = `curl -sS -w ' http=%{http_code}' "$FLEET_API_URL/api/browser/handoff" -H "Authorization: Bearer $FLEET_AXI_TOKEN" -H 'Content-Type: application/json' -d '{"note":"Confirm journal access."}'`;
const report = `fleet-worker report --status done --summary verified`;
const shell = (command: string) => fauxAssistantMessage([fauxToolCall("bash", { command, timeout: 180 })], { stopReason: "toolUse" });
const resume = Promise.withResolvers<string>();
const reclaimResume = Promise.withResolvers<string>();
const browserWake = Promise.withResolvers<string>();
const tasks = new Map<string, { command: string; next: string; result: ReturnType<typeof Promise.withResolvers<string>> }>();
let remoteTab: string | undefined;
const afterPopup = gate("after-popup"), afterReclaim = gate("after-reclaim");
const boot = () => createFleetInstance({ fleetHome: home, peerDiscovery: () => [], pollIntervalMs: 100, wakeCoalesceMs: 10, minWakeGapMs: 10,
  beforeStart: inst => installFauxE2eProviders(inst.router.models, { scenario(text, round, { lastToolResult, systemText }) {
    if (text.startsWith("Fleet inbox for firstmate:") && text.includes("Browser request")) {
      if (remoteTab) browserWake.resolve(text);
      return fauxAssistantMessage([fauxToolCall("yield", {})], { stopReason: "toolUse" });
    }
    if (text.includes("handed back the browser") || text.includes("First Mate reclaimed the browser")) {
      const resumed = remoteTab ? resume : reclaimResume;
      if (!systemText.includes("fleet-worker")) { resumed.reject(Error("Incorrect handback to First Mate")); return; }
      const inspect = `${text.match(/switch_tab\("[A-F0-9]+", activate=True\)/u)?.[0]}\nprint(page_info())`;
      if (round === 0) return shell(cli(remoteTab ? `${inspect}\nprint(js("document.cookie"))\nswitch_tab("${remoteTab}", activate=True)\ncdp("Runtime.evaluate", expression='void window.open("${target}/AfterHandback")', userGesture=True)` : inspect));
      resumed.resolve(lastToolResult);
      return shell(`${remoteTab ? afterPopup.command : afterReclaim.command}; ${report}`);
    }
    const task = [...tasks].find(([key]) => text === key || systemText.includes("fleet-worker") && text.includes(key))?.[1];
    if (!task) return;
    if (!round) return shell(task.command);
    task.result.resolve(lastToolResult);
    return task.next && round === 1 ? shell(task.next) : fauxAssistantMessage("Done.");
  } }),
});
let runtime = await boot();
let server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
const base = `http://127.0.0.1:${server.port}`;
const bridge = Bun.spawn(["ssh", "-T", "-o", "ExitOnForwardFailure=yes", ...[site.port, server.port].flatMap(p => ["-R", `127.0.0.1:${p}:127.0.0.1:${p}`]), sshTarget, "echo ready; exec cat >/dev/null"], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
const operator = runtime.mintAxiToken({ role: "mate", mateId: "firstmate", captain: true });
let project = "local";
const schedule = (key: string, command: string, next: string) => {
  const result = Promise.withResolvers<string>();
  tasks.set(key, { command, next, result });
  const timeout = setTimeout(() => result.reject(Error(`Timed out: ${key}, cards: ${runtime.cards.list().map(c => `${c.title} ${c.state}: ${runtime.cards.listEntries(c.id, false).at(-1)?.text}`).join(", ")}`)), 80_000);
  return result.promise.finally(() => clearTimeout(timeout));
};
async function mate(key: string, command: string) {
  const out = schedule(key, command, "");
  const sent = await fetch(`${base}/api/chats/firstmate/messages`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: key }) });
  assert.equal(sent.status, 200);
  return out;
}
async function worker(key: string, command: string, shared = false, next = report) {
  const out = schedule(key, command, next);
  const dispatch = await runtime.executeAxi(operator, ["card", "create", "--title", key, "--project", project, "--body", key, "--dispatch", ...(shared ? ["--shared-browser"] : [])]);
  assert.equal(dispatch.exitCode, 0, dispatch.stdout);
  return out;
}
function gate(key: string) {
  const wait = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  gates.set(key, wait);
  gates.set(`${key}-entered`, entered);
  return { open: wait.resolve, entered: entered.promise, command: `curl -fsS ${target}/${key} >/dev/null` };
}
const local = runtime.configStore.getLocalHost();
const initRepo = (path: string) => `git init -q -b main ${shellQuote(path)} && cd ${shellQuote(path)} && git -c user.name=Fleet -c user.email=fleet@example.invalid commit -qm init --allow-empty`;
const browser = await chromium.launch({ executablePath: findChromeBinary() });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, recordVideo: { dir: shots, size: { width: 1440, height: 900 } } });
page.setDefaultTimeout(30_000);
await page.addInitScript(() => {
  const stream = new EventSource("/api/browser/stream");
  stream.addEventListener("state", e => { (window as Window & { crewBrowserState?: BrowserState }).crewBrowserState = JSON.parse(e.data); });
});
const waitForBrowserTab = (match: { title?: string; url?: string }) => page.waitForFunction(wanted => {
  const state = (window as Window & { crewBrowserState?: BrowserState }).crewBrowserState;
  return state?.tabs.find(tab => (!wanted.title || tab.title === wanted.title) && (!wanted.url || tab.url === wanted.url))?.id;
}, match).then(handle => handle.jsonValue());
const button = (name: string) => page.getByRole("button", { name, exact: true });
const tab = (name: string) => page.getByRole("region", { name: "Browser" }).locator("span.truncate").filter({ hasText: name });
const card = (key: string) => runtime.cards.list().find(c => c.title === key)!;
try {
  assert.equal(new TextDecoder().decode((await bridge.stdout.getReader().read()).value).trim(), "ready");
  execFileSync("sh", ["-c", initRepo(join(home, "demo"))]);
  await runtime.addOrCloneRepo({ source: join(home, "demo"), id: project, hostId: local.id, useDirectPath: true });
  const mateOrigin = new URL(runtime.browser.env.BU_CDP_URL).origin;
  assert.equal((await fetch(`${mateOrigin}/json/version`)).status, 403);
  const seedGate = gate("seed");
  const seed = mate("Seed journal", `${cli(`new_tab("${target}/Original")\njs('document.cookie="journal=signed-in;path=/"')\nprint(page_info())\ncdp("Runtime.evaluate", expression='void window.open("${target}/Popup")', userGesture=True)`)}\n${seedGate.command}`);
  await seedGate.entered;
  const mateContention = await worker("While mate drives", cli("print(page_info())"), true);
  seedGate.open();
  const seeded = await seed;
  console.log("First Mate synthetic login:", seeded);
  console.log("Shared contender while First Mate drives:", mateContention.trim());
  assert.match(seeded, /Original/);
  assert.match(mateContention, /Browser busy: First Mate is driving/);
  await page.goto(`${base}/#browser`);
  await waitForBrowserTab({ url: `${target}/Original` });
  const finish = gate("finish");
  const isolated = (key: string) => worker(key, `${cli(`import os\nnew_tab("${target}/${key}")\nassert not js("document.cookie")\njs('document.cookie="owner=${key};path=/"')\nprint(os.environ["BH_RUNTIME_DIR"])`)}\n${cli(`new_tab("${target}/${key}-again")\nprint(js("document.cookie"))`)}\n${handoff}`, false, `${finish.command}; ${report}`);
  const [a, b] = await Promise.all([isolated("Alpine"), isolated("Aspen")]);
  console.log("Isolated browser-use output:", a.trim().slice(0, 450), b.trim().slice(0, 450));
  assert.match(a, /owner=Alpine/);
  assert.match(b, /owner=Aspen/);
  assert.match(a, /http=403/);
  const profiles = [a, b].map(out => out.match(/\/tmp\/fleet-bu-[\w-]+/)![0]);
  assert.notEqual(profiles[0], profiles[1]);
  assert(profiles.every(p => existsSync(join(p, "chrome", "Default"))));
  const cleaned = Promise.withResolvers<void>();
  const check = () => {
    if (["Alpine", "Aspen"].every(key => card(key).state === "held" && runtime.cards.listEntries(card(key).id, false).some(e => e.kind === "report" && e.text === "verified")) && profiles.every(p => !existsSync(p))) cleaned.resolve();
  };
  const observation = setInterval(check, 100);
  const timer = setTimeout(() => cleaned.reject(Error(`Isolated cleanup timed out: ${["Alpine", "Aspen"].map(key => `${key}=${card(key).state}`).join(", ")}; remaining profiles: ${profiles.filter(p => existsSync(p)).join(", ")}`)), 25_000);
  try {
    finish.open();
    check();
    await cleaned.promise;
  } finally {
    clearTimeout(timer);
    clearInterval(observation);
  }
  console.log("PASS: parallel isolated workers kept separate cookies and removed both profiles after reporting done");
  const clickDone = () => Promise.all([
    page.waitForResponse(r => r.url().endsWith("/api/browser/control") && r.request().postDataJSON()?.action === "done"),
    button("Done (hand back)").click(),
  ]).then(([res]) => res);
  const done = gate("done"), modal = gate("native-modal"), revoked = gate("driver-revoked");
  modal.open(); revoked.open();
  const prompt = `bun -e ${shellQuote(`
    const env = await fetch(process.env.FLEET_API_URL + "/api/browser/connect", {
      method: "POST", headers: { Authorization: "Bearer " + process.env.FLEET_AXI_TOKEN, "Content-Type": "application/json" }, body: "{}",
    }).then(r => r.json());
    const browser = env.BU_CDP_URL;
    if ((await fetch(new URL(browser).origin + "/json/list")).status !== 403) throw Error("Bare CDP origin exposed");
    const tabs = await fetch(browser + "/json/list").then(r => r.json());
    const target = tabs.find(t => t.url.endsWith("/Shared"));
    if (!(await fetch(browser + "/json/activate/" + target.id)).ok) throw Error("Could not activate Shared");
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    socket.onopen = () => socket.send(JSON.stringify({ id: 1, method: "Page.enable" }));
    socket.onmessage = ({ data }) => {
      const msg = JSON.parse(data);
      if (msg.id === 1) socket.send(JSON.stringify({ id: 2, method: "Runtime.evaluate", params: {
        expression: 'document.title = confirm("Fleet takeover test") ? "Modal accepted" : "Modal dismissed"',
      } }));
      if (msg.id === 2) throw Error("Evaluation finished before takeover revoked it");
      if (msg.method === "Page.javascriptDialogOpening" && msg.params.message === "Fleet takeover test") void fetch(${JSON.stringify(`${target}/native-modal`)});
    };
    socket.onclose = async ({ code }) => {
      if (code !== 1008) throw Error("Expected takeover to revoke the driver socket");
      await fetch(${JSON.stringify(`${target}/driver-revoked`)});
    };
  `)}`;
  const startPrompt = gate("start-prompt");
  const holdCommand = cli(`assert cdp("Runtime.evaluate", expression='fetch("/start-prompt").then(r=>r.ok)', awaitPromise=True, _response_timeout=45)["result"]["value"]`);
  const windowId = 'print("window:", cdp("Browser.getWindowForTarget", targetId=current_tab()["targetId"])["windowId"])';
  const shared = await worker("Shared", cli(`new_tab("${target}/Shared")\nprint(js("document.cookie"))\n${windowId}\ncdp("Runtime.evaluate", expression='void window.open("${target}/OwnedChild")', userGesture=True)`), true, `set -e\n${holdCommand}\n${prompt} && ${done.command} && ${report}`);
  console.log("Shared lease owner output:", shared.trim().slice(-1200));
  assert.match(shared, /journal=signed-in/);
  await tab("Popup").waitFor();
  await tab("OwnedChild").waitFor();
  const deadline = async <T>(promise: Promise<T>, message: string, ms = 25_000) => {
    const timeout = Promise.withResolvers<never>();
    const timer = setTimeout(() => timeout.reject(Error(message)), ms);
    try { return await Promise.race([promise, timeout.promise]); }
    finally { clearTimeout(timer); }
  };
  await deadline(startPrompt.entered, "First worker did not leave a browser command in flight");
  const foreign = await waitForBrowserTab({ url: `${target}/Shared` });
  const probe = `bun -e ${shellQuote(`
    const { BU_CDP_URL: proxy } = await fetch(process.env.FLEET_API_URL + "/api/browser/connect", {
      method: "POST", headers: { Authorization: "Bearer " + process.env.FLEET_AXI_TOKEN, "Content-Type": "application/json" }, body: "{}",
    }).then(r => r.json());
    const own = await fetch(proxy + "/json/list").then(r => r.json());
    if (own.length !== 1 || !own[0].url.endsWith("/Contender")) throw Error("Wrong HTTP discovery");
    for (const path of ["close", "activate"]) {
      if ((await fetch(proxy + "/json/" + path + "/${foreign}")).status !== 403) throw Error("Cross-worker " + path);
    }
    await new Promise((resolve, reject) => {
      const other = new WebSocket(own[0].webSocketDebuggerUrl.replace(own[0].id, "${foreign}"));
      other.onopen = () => reject(Error("Connected to a foreign page"));
      other.onclose = resolve;
    });
    const extra = await fetch(proxy + "/json/new", { method: "PUT" }).then(r => r.json());
    if (!extra.id || !(await fetch(proxy + "/json/close/" + extra.id)).ok) throw Error("Own HTTP tab creation failed");
    const version = await fetch(proxy + "/json/version").then(r => r.json());
    const ws = new WebSocket(version.webSocketDebuggerUrl);
    const seen = [];
    const calls = ["Target.setDiscoverTargets", "Target.attachToTarget", "Target.getTargetInfo", "Target.closeTarget", "Target.activateTarget", "Target.setAutoAttach", "Target.attachToBrowserTarget", "Browser.close"];
    ws.onopen = () => calls.forEach((method, id) => ws.send(JSON.stringify({ id, method, params: id === 0 ? { discover: true } : { targetId: "${foreign}", flatten: true } })));
    let replies = 0;
    ws.onmessage = ({ data }) => {
      const msg = JSON.parse(data);
      if (msg.method === "Target.targetCreated") seen.push(msg.params.targetInfo.targetId);
      if (msg.id === undefined) return;
      if (msg.id === 0 ? msg.error : msg.error?.message !== "Outside your browser lease") throw Error("Unexpected " + calls[msg.id]);
      if (++replies === calls.length) {
        if (seen.length !== 1 || seen[0] !== own[0].id) throw Error("Wrong events");
        console.log("Scoped discovery and commands verified");
        ws.close();
      }
    };
  `)}`;
  const contender = await worker("Contender", `${cli(`new_tab("${target}/Contender")\n${windowId}\nprint(js("document.cookie"))\nprint(list_tabs())`)}\n${probe}`, true);
  console.log("Second shared worker:", contender.trim());
  assert.match(contender, /journal=signed-in/);
  assert.match(contender, /Scoped discovery and commands verified/);
  assert.doesNotMatch(contender, /Shared|OwnedChild|Original/);
  assert.notEqual(shared.match(/window: (\d+)/)![1], contender.match(/window: (\d+)/)![1]);
  await tab("Contender").waitFor({ state: "detached" });
  await tab("OwnedChild").waitFor();
  startPrompt.open();
  const mateDuringLease = await mate("Challenge lease", 'curl -sS "$BU_CDP_URL/json/version"');
  console.log("First Mate during worker lease:", mateDuringLease.trim());
  assert.match(mateDuringLease, /Browser busy: leased by card/);
  await deadline(modal.entered, "Chrome did not open the native dialog");
  await button("Take control").click();
  await page.getByText("You have control").waitFor({ timeout: 8_000 });
  await deadline(revoked.entered, "Takeover did not revoke the worker socket");
  assert.equal((await fetch(`${runtime.browser.env.BU_CDP_URL}/json/version`)).status, 409);
  const earlyDone = await page.evaluate(async () => {
    const res = await fetch("/api/browser/control", { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"action":"done"}' });
    return { status: res.status, body: await res.text() };
  });
  assert.equal(earlyDone.status, 409);
  assert.match(earlyDone.body, /commands are still settling/);
  assert.match(await mate("Try reclaim with a command pending", "fleet browser reclaim"), /commands are still settling/);
  await page.getByLabel("Live browser").waitFor();
  await page.screenshot({ path: join(shots, "takeover-dialog.png"), timeout: 5000 });
  console.log("Early Done:", earlyDone.status, earlyDone.body);
  await button("Esc").click({ timeout: 8_000 });
  await waitForBrowserTab({ title: "Modal dismissed" });
  let modalDone = await clickDone();
  console.log("Done after dialog dismissal:", modalDone.status());
  if (modalDone.status() === 409) {
    await page.getByText("Previous browser commands are still settling.", { exact: false }).waitFor();
    await Bun.sleep(3500);
    modalDone = await clickDone();
    console.log("Done retry after dialog dismissal:", modalDone.status());
  }
  assert.equal(modalDone.status(), 200, await modalDone.text());
  await tab("Modal dismissed").waitFor();
  done.open();
  await page.getByText("First Mate driving").waitFor();
  await tab("Modal dismissed").waitFor({ state: "detached" });
  await tab("OwnedChild").waitFor({ state: "detached" });
  await tab("Popup").waitFor();
  await tab("Original").waitFor();
  console.log("PASS: captain dismissed an in-flight worker dialog after revocation; cleanup closed worker lineage and preserved the ambiguous popup and original tab");
  const waitForHelp = async (title: string) => {
    if (card(title).state === "waiting") return;
    const waiting = Promise.withResolvers<void>();
    const unwatch = runtime.bus.subscribe(() => { if (card(title).state === "waiting") waiting.resolve(); });
    try { await deadline(waiting.promise, "Worker did not wait for help at the end of its turn"); }
    finally { unwatch(); }
  };
  for (const timing of ["running", "waiting"] as const) {
    const title = `Chat login ${timing}`, journal = `Journal-${timing}`;
    const pauseClose = gate(`before-chat-close-${timing}`);
    if (timing === "waiting") pauseClose.open();
    await worker(title, cli(`new_tab("${target}/${journal}")\nactivate_tab(current_tab())`), true, `${handoff}; ${pauseClose.command}`);
    await deadline(pauseClose.entered, "Worker did not request browser help");
    if (timing === "waiting") await waitForHelp(title);
    const login = card(title), request = runtime.cards.listInbox("active").find(c => c.cardUi?.browserHandoff)!;
    assert.equal(login.state, timing);
    const result = `Resolved in chat while ${timing}`;
    const continued = schedule(result, cli("print(list_tabs())"), report);
    const close = await runtime.executeAxi(operator, ["card", "close", request.id, "--result", result]);
    assert.equal(close.exitCode, 0, close.stdout);
    pauseClose.open();
    assert.match(await continued, new RegExp(journal));
    assert.equal(card(title).conversationId, login.conversationId);
    assert(!runtime.cards.listEntries(login.id).some(e => e.text.includes("Worker replied without a handoff report")));
    await page.getByText("First Mate driving").waitFor();
  }
  console.log("PASS: chat close resumed running and waiting workers in the same conversation with their tabs");
  const takeRequest = async () => {
    const request = runtime.cards.listInbox("active").find(c => c.cardUi?.browserHandoff)!;
    await page.getByRole("button", { name: /Inbox 1/ }).click();
    await page.locator(`[data-inbox-row="${request.id}"]`).getByRole("button", { name: "Take over browser" }).click();
    await page.getByText("You have control").waitFor();
    return request;
  };
  const reclaimTitle = "Reclaim login";
  await worker(reclaimTitle, cli(`new_tab("${target}/Reclaim")\nactivate_tab(current_tab())`), true, handoff);
  await waitForHelp(reclaimTitle);
  const waiting = card(reclaimTitle);
  const takeover = await takeRequest();
  const denied = await fetch(`${base}/api/browser/control`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${operator}` }, body: '{"action":"done"}' });
  assert.equal(denied.status, 403);
  assert.match(await worker("Worker cannot reclaim", "fleet-worker browser reclaim", true), /unknown command 'browser'/);
  assert.equal(card(reclaimTitle).state, "waiting");
  assert.equal((await fetch(`${runtime.browser.env.BU_CDP_URL}/json/version`)).status, 409);
  await page.getByLabel("Live browser").waitFor();
  await page.screenshot({ path: join(shots, "captain-locked.png") });
  const reclaimed = await mate("Resume the journal", "fleet browser reclaim");
  assert.match(reclaimed, /status: reclaimed/);
  assert.match(await deadline(reclaimResume.promise, "Worker did not resume after reclaim"), /\/Reclaim/);
  assert.equal(card(reclaimTitle).conversationId, waiting.conversationId);
  assert.equal(runtime.cards.get(takeover.id)?.state, "done");
  await page.getByText(`Card #${waiting.id.slice(2)} driving`).waitFor();
  assert.equal(await Bun.spawn([process.execPath, "e2e/screenshot.ts", `${base}/#browser`, join(shots, "worker-resumed.png"), "[data-ready] canvas.block"], { stdout: "inherit", stderr: "inherit" }).exited, 0);
  afterReclaim.open();
  await page.getByText("First Mate driving").waitFor();
  assert.match(await mate("Already resumed", "fleet browser reclaim"), /status: already_released/);
  console.log("PASS: First Mate alone reclaimed the takeover through AXI; the waiting worker resumed in its original tab and conversation");
  const pauseCancel = gate("before-worker-settlement");
  const canceledTitle = "Canceled login";
  await worker(canceledTitle, cli(`new_tab("${target}/CanceledLogin")`), true, `${handoff}; ${pauseCancel.command}`);
  await deadline(pauseCancel.entered, "Worker did not request browser help");
  const requester = card(canceledTitle);
  assert.equal(requester.state, "running");
  const pending = runtime.cards.listInbox("active").find(c => c.cardUi?.browserHandoff)!;
  const reason = "Sign-in no longer needed";
  const canceled = await fetch(`${base}/api/cards/${pending.id}/cancel`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reason }),
  });
  assert.equal(canceled.status, 200);
  assert.equal((await canceled.json()).card.state, "canceled");
  assert.equal(card(canceledTitle).state, "held");
  assert.deepEqual(card(canceledTitle).needs, []);
  assert(runtime.cards.listEntries(requester.id, false).some(e => e.kind === "escalation" && e.text.includes(reason)));
  pauseCancel.open();
  await page.getByText("First Mate driving").waitFor();
  console.log("PASS: canceling a Browser request held its running worker for review and released the browser");
  const pauseStop = gate("pause-stop");
  const stopped = await worker("Interrupted login", cli(`new_tab("${target}/Interrupted")\nprint(page_info())`), true, `${pauseStop.command}; ${handoff}`);
  assert.match(stopped, /Interrupted/);
  const interrupted = card("Interrupted login");
  const previous = runtime.cards.create({ mate: "firstmate", title: "Completed dependency", body: "Already done" });
  runtime.cards.closeCard(previous.id, "done", "firstmate");
  runtime.cards.addNeeds(interrupted.id, [previous.id]);
  pauseStop.open();
  await waitForHelp(interrupted.title);
  await page.getByText("Confirm journal access.", { exact: true }).first().waitFor();
  const redispatch = await runtime.executeAxi(operator, ["card", "dispatch", interrupted.id]);
  assert.notEqual(redispatch.exitCode, 0);
  assert.match(redispatch.stdout, /Finish or stop the browser handoff/);
  assert.equal(card(interrupted.title).sharedBrowser, true);
  const stoppedRequest = await takeRequest();
  assert.equal((await fetch(`${base}/api/cards/${interrupted.id}/stop`, { method: "POST" })).status, 200);
  assert.equal(runtime.cards.get(stoppedRequest.id)?.state, "canceled");
  await page.getByText("First Mate driving").waitFor();
  assert.equal((await fetch(`${runtime.browser.env.BU_CDP_URL}/json/version`)).status, 200);
  assert.deepEqual(card(interrupted.title).needs, [previous.id]);
  assert.equal(card(interrupted.title).state, "held");
  tasks.delete(interrupted.title);
  const retry = schedule("Resumed login", "echo resumed", report);
  const dispatched = await runtime.executeAxi(operator, ["card", "dispatch", interrupted.id, "--title", "Resumed login", "--body", "Resumed login"]);
  assert.equal(dispatched.exitCode, 0, dispatched.stdout);
  assert.match(await retry, /resumed/);
  console.log("PASS: redispatch refused during handoff; Stop removed only the browser prerequisite and the same card ran again");
  const chat = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await chat.goto(base);
  const inline = chat.getByRole("article", { name: "Browser" }).filter({ hasText: "Confirm journal access." });
  const mateRequest = await mate("Request journal help", `${handoff}; ${handoff}`);
  assert.match(mateRequest, /http=201.*http=200/s);
  await inline.getByLabel("Live browser preview").waitFor();
  const mateCard = runtime.cards.listInbox("active").find(c => c.cardUi?.browserHandoff)!;
  assert.equal((await runtime.executeAxi(operator, ["card", "close", mateCard.id, "--result", "Resolved in chat"])).exitCode, 0);
  await inline.waitFor({ state: "detached" });
  const during = gate("during-preview"), inFlight = gate("parallel-command"), blocked = gate("blocked"), draining = gate("draining"), returned = gate("returned");
  const expectBlocked = (reason: string) => `if output=$(${cli("print(list_tabs())")}
); then exit 1; fi
echo "$output" | grep -q '${reason}'`;
  const parallel = await worker("Parallel", cli(`new_tab("${target}/Parallel")\n${windowId}\nprint(js("document.cookie"))`), true, `set -e
${during.command}
${cli(`activate_tab(current_tab())\nassert len(list_tabs()) == 1\njs('document.title="Parallel active"')`)}
${handoff} | grep -q 'http=409'
if ${cli(`cdp("Runtime.evaluate", expression='const req = new XMLHttpRequest(); req.open("GET", "/parallel-command", false); req.send(); document.title="Parallel drained"', _response_timeout=120)`)}
then exit 1; fi
${expectBlocked("Captain is currently controlling the browser")}
${blocked.command}
${expectBlocked("Previous browser commands are still settling")}
${draining.command}
${cli(`tabs = list_tabs()\nassert len(tabs) == 1 and tabs[0]["url"].endswith("/Parallel")\nswitch_tab(tabs[0])\nassert 'journal=ui-signed-in' in js("document.cookie")\njs('document.title="Parallel resumed"')`)}
${returned.command}
${report}`);
  assert.match(parallel, /journal=signed-in/);
  assert.equal(card("Parallel").host, local.id);
  await deadline(during.entered, "Local worker did not keep its lease");
  const peer = { ...local, id: "remote", sshTarget, label: sshTarget, fleetHome: dir };
  assert((await bootstrapRemoteHost(peer)).shimsInstalled);
  remote(initRepo(`${dir}/demo`));
  runtime.configStore.update({ hosts: [{ ...local, enabled: false }, peer] });
  project = peer.id;
  runtime.configStore.upsertRepo({ ...runtime.configStore.getRepo("local")!, id: project, hostId: peer.id, cloneHostId: peer.id, path: `${dir}/demo`, source: `${dir}/demo` });
  const birch = await isolated("Birch");
  console.log("SSH isolated browser-use:", birch.trim());
  assert.match(birch, /owner=Birch/);
  assert.match(birch, /http=403/);
  const pause = gate("pause"), beforeTake = gate("before-take");
  const pendingDrive = cli('js(\'document.title="Worker still driving"; document.onkeydown=e=>{if(e.key==="r")document.title="Remote focused"}\')');
  const remoteOut = await worker("Remote", cli(`new_tab("${target}/Remote")\nactivate_tab(current_tab())\n${windowId}\nprint(js("document.cookie"))\nprint(list_tabs())`), true, `${pause.command}; ${handoff}\n${pendingDrive}\n${beforeTake.command}`);
  runtime.configStore.update({ hosts: [local, peer] });
  assert.notEqual(parallel.match(/window: (\d+)/)![1], remoteOut.match(/window: (\d+)/)![1]);
  assert.doesNotMatch(remoteOut, /Parallel|Original/);
  console.log("SSH shared lease owner output:", remoteOut.trim().slice(0, 1400));
  assert.match(remoteOut, /journal=signed-in/);
  const owner = card("Remote");
  assert.equal(owner.host, peer.id);
  const label = `Card #${owner.id.slice(2)} driving`;
  await page.getByText(label).waitFor();
  await tab("Remote").waitFor();
  remoteTab = await waitForBrowserTab({ url: `${target}/Remote` });
  await page.getByLabel("Live browser").waitFor();
  await page.screenshot({ path: join(shots, "lease-owner.png"), timeout: 5000 });
  pause.open();
  await page.getByText("Confirm journal access.", { exact: true }).first().waitFor();
  await deadline(beforeTake.entered, "Worker did not continue after requesting help");
  await tab("Worker still driving").waitFor();
  assert.equal(card("Remote").state, "running");
  during.open();
  await deadline(inFlight.entered, "Parallel worker did not leave a command in flight after its competing request was refused");
  await tab("Parallel active").waitFor();
  assert.equal(await page.getByLabel("Address").inputValue(), `${target}/Remote`);
  await page.screenshot({ path: join(shots, "handoff-pending.png"), timeout: 5000 });
  const [handoffTask] = runtime.cards.list({ holder: "captain", state: "held" }).filter(c => c.cardUi?.browserHandoff);
  assert(handoffTask);
  assert(card("Remote").needs.includes(handoffTask.id));
  const wake = await deadline(browserWake.promise, "First Mate did not wake for browser help");
  assert(wake.includes(`Browser request #${handoffTask.id.slice(2)} from card #${owner.id.slice(2)}`));
  await inline.getByLabel("Live browser preview").waitFor();
  await inline.getByRole("button", { name: "Take over browser" }).waitFor();
  await chat.screenshot({ path: join(shots, "handoff-chat.png"), timeout: 5000 });
  const wrongAction = await fetch(`${base}/api/cards/${handoffTask.id}/resolve`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ promptId: handoffTask.cardUi?.promptId, reply: "Signed in" }),
  });
  const replyText = await wrongAction.text();
  console.log("Generic handoff reply refused:", wrongAction.status, replyText);
  assert.equal(wrongAction.status, 400);
  assert.match(replyText, /Done \(hand back\)/);
  assert.equal(await button("Take over browser").count(), 0);
  assert.equal(await button("Take control").count(), 0);
  await page.getByRole("button", { name: /Inbox 1/ }).click();
  const row = page.locator(`[data-inbox-row="${handoffTask.id}"]`);
  await row.getByText("Confirm journal access.", { exact: true }).waitFor();
  await row.getByLabel("Live browser preview").waitFor();
  await page.screenshot({ path: join(shots, "handoff-inbox.png"), timeout: 5000, animations: "disabled" });
  await chat.close();
  await row.getByRole("button", { name: "Take over browser" }).click();
  await page.getByText("You have control").waitFor();
  beforeTake.open();
  await deadline(blocked.entered, "Local shared driver was not fenced");
  const wrongClose = await runtime.executeAxi(operator, ["card", "close", handoffTask.id, "--result", "Signed in"]);
  assert.notEqual(wrongClose.exitCode, 0);
  assert.match(wrongClose.stdout, /Done \(hand back\)/);
  console.log("Generic handoff close refused:", wrongClose.stdout.trim());
  assert.equal(runtime.cards.get(handoffTask.id)?.state, "held");
  assert.equal(card("Remote").state, "waiting");
  await page.waitForFunction(() => document.querySelector("canvas:not(.hidden)") instanceof HTMLCanvasElement && document.querySelector<HTMLCanvasElement>("canvas:not(.hidden)")?.width === 1440);
  assert.equal(await page.getByText(/Could not verify that the requested tab is in front/).count(), 0);
  await page.getByTitle("Phone viewport").click();
  await page.waitForFunction(() => document.querySelector("canvas")?.width === 500);
  await page.getByTitle("Desktop viewport").click();
  await page.waitForFunction(() => document.querySelector("canvas")?.width === 1440);
  await page.getByLabel("Live browser").focus();
  await page.keyboard.press("r");
  await waitForBrowserTab({ title: "Remote focused" });
  assert.equal(await Bun.spawn([process.execPath, "e2e/screenshot.ts", `${base}/#browser`, join(shots, "handoff-focused.png"), "[data-ready] canvas.block"], { stdout: "inherit", stderr: "inherit" }).exited, 0);
  await page.keyboard.press("Control+t");
  await page.keyboard.type(`${target}/Captain`, { delay: 25 });
  await page.keyboard.press("Enter");
  await waitForBrowserTab({ url: `${target}/Captain`, title: "Journal sign-in" });
  await page.getByLabel("Live browser").focus();
  await page.keyboard.type("fleet-demo-4821", { delay: 30 });
  await page.keyboard.press("Enter");
  await waitForBrowserTab({ title: "Captain signed in" });
  await Bun.sleep(1400);
  await page.screenshot({ path: join(shots, "captain-signed-in.png"), timeout: 5000 });
  const handback = await clickDone();
  assert.equal(handback.status(), 200, await handback.text());
  await page.getByText(label).waitFor();
  const resumed = await deadline(resume.promise, "No handback wake", 60_000);
  console.log("Resumed SSH worker:", resumed.trim());
  assert.match(resumed, /Captain signed in/);
  assert.match(resumed, /journal=ui-signed-in/);
  await tab("AfterHandback").waitFor();
  afterPopup.open();
  await tab("AfterHandback").waitFor({ state: "detached" });
  assert.equal((await fetch(`${runtime.browser.env.BU_CDP_URL}/json/version`)).status, 409);
  blocked.open();
  await deadline(draining.entered, "Parallel driver was not fenced until its command settled");
  inFlight.open();
  await tab("Parallel drained").waitFor();
  draining.open();
  await deadline(returned.entered, "Local worker did not recover its own tab with the captain's session");
  await tab("Parallel resumed").waitFor();
  returned.open();
  await page.getByText("First Mate driving").waitFor();
  await tab("Parallel resumed").waitFor({ state: "detached" });
  console.log("PASS: takeover fenced both workers and focused the requester; handback resumed it before the parallel command drained, then each cleaned up separately");
  await tab("Remote focused").waitFor({ state: "detached" });
  await tab("Shared").waitFor({ state: "detached" });
  await tab("Original").waitFor();
  await tab("Captain signed in").waitFor();
  assert.equal(card("Remote").conversationId, owner.conversationId);
  assert.equal(runtime.cards.listInbox("active").filter(c => c.cardUi?.browserHandoff).length, 0);
  assert.match(await mate("Use after release", cli("print(list_tabs())")), /Original/);
  console.log("PASS: SSH shared browser-use, worker paused, handback woke same conversation on captain-created tab, only worker tabs including post-handback popup closed");
  const instance = () => JSON.parse(remote(`curl -fsS http://127.0.0.1:${port}/json/version`, chromeHost)).webSocketDebuggerUrl;
  const originalInstance = instance();
  runtime.configStore.update({ hosts: [{ ...local, enabled: false }, peer] });
  const lost = gate("lost");
  const tunnel = worker("Transport loss", cli(`new_tab("${target}/Loss")\ncdp("Runtime.evaluate", expression='fetch("/lost").then(() => true)', awaitPromise=True)`), true);
  await deadline(lost.entered, "Expected a pending browser command");
  const pid = Number(execFileSync("pgrep", ["-P", String(process.pid), "-f", `127.0.0.1:[0-9]+:127.0.0.1:${port} `], { encoding: "utf8" }));
  assert(Number.isSafeInteger(pid) && pid > 1);
  process.kill(pid, "SIGKILL");
  await page.getByText(/Chrome disconnected during a command/).waitFor();
  lost.open();
  await tunnel;
  assert.equal((await fetch(`${runtime.browser.env.BU_CDP_URL}/json/version`)).status, 409);
  await server.stop(true);
  await runtime.stop(); runtime.cards.close();
  runtime = await boot();
  server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
  await page.goto(`http://127.0.0.1:${server.port}/#browser`);
  await page.getByText(/Chrome disconnected during a command/).waitFor();
  assert.equal((await fetch(`${runtime.browser.env.BU_CDP_URL}/json/version`)).status, 409);
  assert.equal(instance(), originalInstance);
  await button("Take control").click();
  assert.equal((await clickDone()).status(), 409);
  const blockedReclaim = await runtime.executeAxi(runtime.getOperatorToken(), ["browser", "reclaim"]);
  assert.equal(blockedReclaim.exitCode, 1);
  assert.match(blockedReclaim.stdout, /Restart browser/);
  await page.screenshot({ path: join(shots, "restart-required.png") });
  await button("Restart browser").click();
  await page.getByLabel("Live browser").waitFor();
  assert.notEqual(instance(), originalInstance);
  const recovered = await clickDone();
  assert.equal(recovered.status(), 200, await recovered.text());
  await page.getByText("First Mate driving").waitFor();
  assert.equal((await fetch(`${runtime.browser.env.BU_CDP_URL}/json/version`)).status, 200);
  console.log("PASS: real SSH interruption during an accepted CDP command blocked automation across Fleet reload until the captain restarted and verified a different Chrome instance");
  await button("Take control").click();
  await page.getByText("You have control").waitFor();
  await page.goto("about:blank");
  await server.stop(true);
  await runtime.stop(); runtime.cards.close();
  runtime = await boot();
  server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
  assert.equal((await fetch(`${runtime.browser.env.BU_CDP_URL}/json/version`)).status, 409);
  const stale = await runtime.executeAxi(runtime.getOperatorToken(), ["browser", "reclaim"]);
  assert.equal(stale.exitCode, 0, stale.stdout);
  assert.equal((await fetch(`${runtime.browser.env.BU_CDP_URL}/json/version`)).status, 200);
  console.log("PASS: Fleet reclaimed a persisted standalone captain lock without opening a Browser page");
} catch (error) {
  console.error((await page.locator("body").innerText()).slice(-800));
  console.error(runtime.cards.list().map(c => [c.title, c.state, runtime.cards.listEntries(c.id, false).at(-1)?.text]));
  await page.screenshot({ path: join(shots, "failure.png") });
  throw error;
} finally {
  for (const gate of gates.values()) gate.resolve();
  await page.close();
  await browser.close();
  bridge.kill();
  await bridge.exited;
  await site.stop(true);
  await server.stop(true);
  await runtime.stop(); runtime.cards.close();
  remote(`systemctl --user stop fleet-chrome-${port} 2>/dev/null || :`, chromeHost);
  remote(`rm -rf ${dir}`);
  rmSync(home, { recursive: true, force: true });
}
