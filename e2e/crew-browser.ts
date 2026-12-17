import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, watch } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { chromium, webkit } from "playwright";
import { createFleetInstance } from "../src/cli.ts";
import { ConfigStore } from "../src/config/store.ts";
import { bootstrapRemoteHost, shellQuote } from "../src/runner/hosts.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { installReviewFixture } from "../test-support/reviewFixture.ts";
import { findChromeBinary } from "./cdp.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

const home = mkdtempSync(join(tmpdir(), "crew-browser-"));
const sshTarget = "p620";
const remote = (command: string) => execFileSync("ssh", ["-T", "-o", "BatchMode=yes", sshTarget, command], { encoding: "utf8" }).trim();
const dir = remote("mktemp -d /tmp/crew-browser-XXXXXXXX");
assert.match(dir, /^\/tmp\/crew-browser-\w+$/);
const port = remote(`python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])'`);
assert.match(port, /^\d+$/);
assert.notEqual(port, "19223");
process.env.FLEET_BROWSER_HOST = sshTarget;
process.env.FLEET_BROWSER_PROFILE = `${dir}/profile`;
process.env.FLEET_BROWSER_PORT = port;
installReviewFixture(join(home, "bin"));
process.env.REVIEW_HOME = home;
process.env.PATH = `${home}/bin:${process.env.PATH}`;
new ConfigStore(home).update({ piAuthPath: join(home, "auth.json"), piTiersPath: join(home, "tiers.json") });
const shots = process.argv[2] || "artifacts/crew-browser";
mkdirSync(shots, { recursive: true });
const gates = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
const site = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 180, async fetch(req) {
  const name = new URL(req.url).pathname.slice(1);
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
const tasks = new Map<string, { command: string; next: string; result: ReturnType<typeof Promise.withResolvers<string>> }>();
const runtime = await createFleetInstance({ fleetHome: home, peerDiscovery: () => [], pollIntervalMs: 100, wakeCoalesceMs: 10, minWakeGapMs: 10,
  beforeStart: inst => installFauxE2eProviders(inst.router.models, { scenario(text, round, { lastToolResult, systemText }) {
    if (text.includes("handed back the browser")) {
      if (!systemText.includes("fleet-worker")) { resume.reject(Error("Incorrect handback to First Mate")); return; }
      if (round === 0) return shell(cli(`${text.match(/switch_tab\("[A-F0-9]+", activate=True\)/u)?.[0]}\nprint(page_info())`));
      resume.resolve(lastToolResult);
      return shell(report);
    }
    const task = [...tasks].find(([key]) => text === key || text.startsWith("Card #") && text.includes(key))?.[1];
    if (!task) return;
    if (!round) return shell(task.command);
    task.result.resolve(lastToolResult);
    return task.next && round === 1 ? shell(task.next) : fauxAssistantMessage("Done.");
  } }),
});
const before = process.env.FLEET_BASE_WEB && startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0, webDistDir: resolve(process.env.FLEET_BASE_WEB) });
const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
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
const gate = (key: string) => {
  const wait = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  gates.set(key, wait);
  gates.set(`${key}-entered`, entered);
  return { open: wait.resolve, entered: entered.promise, command: `curl -fsS ${target}/${key} >/dev/null` };
};
const local = runtime.configStore.getLocalHost();
const initRepo = (path: string) => `git init -q -b main ${shellQuote(path)} && cd ${shellQuote(path)} && git -c user.name=Fleet -c user.email=fleet@example.invalid commit -qm init --allow-empty`;
const browser = await chromium.launch({ executablePath: findChromeBinary() });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, recordVideo: { dir: shots, size: { width: 1440, height: 900 } } });
page.setDefaultTimeout(25_000);
const button = (name: string) => page.getByRole("button", { name, exact: true });
const tab = (name: string) => page.getByRole("region", { name: "Browser" }).locator("span.truncate").filter({ hasText: name });
const card = (key: string) => runtime.cards.list().find(c => c.title === key)!;
try {
  assert.equal(new TextDecoder().decode((await bridge.stdout.getReader().read()).value).trim(), "ready");
  execFileSync("sh", ["-c", initRepo(join(home, "demo"))]);
  await runtime.addOrCloneRepo({ source: join(home, "demo"), id: project, hostId: local.id, useDirectPath: true });
  const seedGate = gate("seed");
  const seed = mate("Seed journal", `${cli(`new_tab("${target}/Original")\njs('document.cookie="journal=signed-in;path=/"')\nprint(page_info())`)}\n${seedGate.command}`);
  await seedGate.entered;
  assert.match(await worker("While mate drives", cli("print(page_info())"), true), /Browser busy: First Mate is driving/);
  seedGate.open();
  assert.match(await seed, /Original/);
  await page.goto(`${base}/#browser`);
  const original = await page.waitForFunction(async url => {
    const { tabs } = await (await fetch("/api/browser/state")).json() as { tabs: { id: string; url: string }[] };
    return tabs.find(t => t.url === url)?.id;
  }, `${target}/Original`).then(handle => handle.jsonValue());
  const finish = gate("finish");
  const isolated = (key: string) => worker(key, `${cli(`import os\nnew_tab("${target}/${key}")\nassert not js("document.cookie")\njs('document.cookie="owner=${key};path=/"')\nprint(os.environ["BH_RUNTIME_DIR"])`)}\n${cli('print(js("document.cookie"))')}\n${handoff}`, false, `${finish.command}; ${report}`);
  const [a, b] = await Promise.all([isolated("Alpine"), isolated("Aspen")]);
  assert.match(a, /owner=Alpine/);
  assert.match(b, /owner=Aspen/);
  assert.match(a, /http=403/);
  const profiles = [a, b].map(out => out.match(/\/tmp\/fleet-bu-[\w-]+/)![0]);
  assert.notEqual(profiles[0], profiles[1]);
  assert(profiles.every(p => existsSync(join(p, "chrome", "Default"))));
  const cleaned = Promise.withResolvers<void>();
  const check = () => {
    if (["Alpine", "Aspen"].every(key => card(key).state === "done") && profiles.every(p => !existsSync(p))) cleaned.resolve();
  };
  const watcher = watch(dirname(profiles[0]), check);
  const unwatch = runtime.bus.subscribe(check);
  const timer = setTimeout(() => cleaned.reject(Error(`Isolated cleanup timed out: ${["Alpine", "Aspen"].map(key => `${key}=${card(key).state}`).join(", ")}; remaining profiles: ${profiles.filter(p => existsSync(p)).join(", ")}`)), 25_000);
  try {
    finish.open();
    await cleaned.promise;
  } finally {
    clearTimeout(timer);
    watcher.close();
    unwatch();
  }
  console.log("PASS: parallel isolated workers kept separate cookies and removed both profiles after reporting done");
  const done = gate("done");
  const shared = await worker("Shared", cli(`switch_tab("${original}", activate=True)\njs('void window.open("${target}/Popup")')\nnew_tab("${target}/Shared")\nprint(js("document.cookie"))`), true, `${done.command}; ${report}`);
  assert.match(shared, /journal=signed-in/);
  await tab("Popup").waitFor();
  assert.match(await worker("Contender", cli('print(page_info())'), true), /Browser busy: leased by card/);
  assert.match(await mate("Challenge lease", cli('print(page_info())')), /Browser busy: leased by card/);
  assert.equal((await fetch(`${runtime.browser.env.BU_CDP_URL}/json/version`)).status, 409);
  done.open();
  await page.getByText("First Mate driving").waitFor();
  await tab("Popup").waitFor({ state: "detached" });
  await tab("Original").waitFor();
  console.log("PASS: other drivers blocked until release; lease cleanup closed the worker popup and preserved its original tab");
  const peer = { ...local, id: "remote", sshTarget, label: sshTarget, fleetHome: dir };
  assert((await bootstrapRemoteHost(peer)).shimsInstalled);
  remote(initRepo(`${dir}/demo`));
  runtime.configStore.update({ hosts: [{ ...local, enabled: false }, peer] });
  project = peer.id;
  runtime.configStore.upsertRepo({ ...runtime.configStore.getRepo("local")!, id: project, hostId: peer.id, cloneHostId: peer.id, path: `${dir}/demo`, source: `${dir}/demo` });
  assert.match(await isolated("Birch"), /owner=Birch/);
  const pause = gate("pause");
  const remoteOut = await worker("Remote", cli(`new_tab("${target}/Remote")\nprint(js("document.cookie"))`), true, `${pause.command}; ${handoff}`);
  assert.match(remoteOut, /journal=signed-in/);
  const owner = card("Remote");
  assert.equal(owner.host, peer.id);
  const label = `Card #${owner.id.slice(2)} driving`;
  await page.getByText(label).waitFor();
  await tab("Remote").waitFor();
  await page.getByLabel("Live browser").waitFor();
  assert.equal(await Bun.spawn([process.execPath, "e2e/screenshot.ts", `${base}/#browser`, join(shots, "page.png"), "[data-ready] canvas.block"], { stdout: "inherit", stderr: "inherit" }).exited, 0);
  if (before) {
    const safari = await webkit.launch();
    try {
      for (const [engine, client] of [["Chrome", browser], ["WebKit", safari]] as const) {
        for (const width of [1440, 390]) for (const theme of ["light", "dark"]) {
          const viewport = { width, height: width === 390 ? 844 : 900 };
          const view = await client.newPage({ viewport, reducedMotion: "reduce" });
          await view.addInitScript(theme => localStorage.setItem("fleet-theme", theme), theme);
          for (const [side, port] of [["before", before.port], ["after", server.port]] as const) {
            await view.goto(`http://127.0.0.1:${port}/#browser`);
            await view.getByText(side === "before" ? "First Mate driving" : label, { exact: true }).waitFor();
            await view.getByLabel("Live browser").waitFor();
            await view.screenshot({ path: join(shots, `${side}-${engine}-${width}-${theme}.png`), animations: "disabled" });
          }
          await view.close();
        }
      }
    } finally { await safari.close(); }
  }
  pause.open();
  await page.getByText("Confirm journal access.", { exact: true }).first().waitFor();
  assert.equal(card("Remote").state, "waiting");
  assert.equal(runtime.cards.listInbox("active").length, 1);
  await button("Take control").click();
  await page.waitForFunction(() => document.querySelector("canvas")?.width === 1440);
  await page.getByLabel("Live browser").focus();
  await page.keyboard.press("Control+t");
  await page.keyboard.type(`${target}/Captain`, { delay: 25 });
  await page.keyboard.press("Enter");
  await page.waitForFunction(async url => (await (await fetch("/api/browser/state")).json()).tabs.some((t: {url:string}) => t.url === url), `${target}/Captain`);
  await button("Done (hand back)").click();
  await page.getByText(label).waitFor();
  const resumed = await Promise.race([resume.promise, Bun.sleep(60_000).then(() => { throw Error("No handback wake"); })]);
  assert.match(resumed, /Captain/);
  await page.getByText("First Mate driving").waitFor();
  await tab("Remote").waitFor({ state: "detached" });
  await tab("Shared").waitFor({ state: "detached" });
  await tab("Original").waitFor();
  await tab("Captain").waitFor();
  assert.equal(card("Remote").conversationId, owner.conversationId);
  assert.equal(runtime.cards.listInbox("active").length, 0);
  assert.match(await mate("Use after release", cli("print(list_tabs())")), /Original/);
  console.log("PASS: SSH isolated + shared browser-use, worker paused, handback woke same conversation on captain-created tab, only worker tabs closed");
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
  await site.stop(true);
  if (before) await before.stop(true);
  await server.stop(true);
  await runtime.stop(); runtime.cards.close();
  remote(`systemctl --user stop fleet-chrome-${port} 2>/dev/null || :; rm -rf ${dir}`);
  rmSync(home, { recursive: true, force: true });
}
