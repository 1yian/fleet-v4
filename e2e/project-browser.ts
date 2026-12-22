import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { chromium } from "playwright";
import { createFleetInstance } from "../src/cli.ts";
import { ConfigStore } from "../src/config/store.ts";
import { bootstrapRemoteHost } from "../src/runner/hosts.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { installReviewFixture } from "../test-support/reviewFixture.ts";
import { findChromeBinary } from "./cdp.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

const sshTarget = process.env.FLEET_E2E_SSH_TARGET;
assert(sshTarget, "Set FLEET_E2E_SSH_TARGET to a Linux worker with desktop Chrome, Xvfb and SSH forwarding");
const remote = (command: string) => execFileSync("ssh", ["-T", "-o", "BatchMode=yes", "--", sshTarget, command], { encoding: "utf8" }).trim();
const dir = remote("mktemp -d /tmp/fleet-project-browser-XXXXXXXX");
assert.match(dir, /^\/tmp\/fleet-project-browser-\w+$/u);
const home = mkdtempSync(join(tmpdir(), "fleet-project-browser-"));
const shots = process.argv[2] || "artifacts/project-browser";
mkdirSync(shots, { recursive: true });
installReviewFixture(join(home, "bin"));
process.env.PATH = `${home}/bin:${process.env.PATH}`;
process.env.REVIEW_HOME = home;
process.env.FLEET_BROWSER_HOST = "default.invalid";
const store = new ConfigStore(home);
const peer = { ...store.getLocalHost(), id: "remote", label: sshTarget, sshTarget, fleetHome: dir, tags: ["ssh"] };
store.update({ hosts: [store.getLocalHost(), peer], piAuthPath: join(home, "auth.json"), piTiersPath: join(home, "tiers.json") });
const site = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
  const signedIn = req.headers.get("cookie")?.includes("account=journal");
  return new Response(`<title>${signedIn ? "Signed in" : "Verify access"}</title><style>body{margin:10%;font:22px system-ui;color:#153c38}input{font:inherit}</style><h1>Field Notes</h1><p>Enter your demo verification code</p><input autofocus oninput="if(this.value==='4821'){document.cookie='account=journal;path=/';document.title='Verified';document.body.innerHTML='<h1>Access confirmed</h1>'}">`, { headers: { "Content-Type": "text/html" } });
} });
const url = `http://127.0.0.1:${site.port}/`;
const tool = (command: string) => fauxAssistantMessage([fauxToolCall("bash", { command, timeout: 90 })], { stopReason: "toolUse" });
const cli = (code: string) => `BROWSER_USE_OFFLINE=1 browser-use <<'PY' 2>&1\n${code}\nPY`;
const handoff = `curl -sS -o /dev/null -w 'handoff=%{http_code}' "$FLEET_API_URL/api/browser/handoff" -H "Authorization: Bearer $FLEET_AXI_TOKEN" -H 'Content-Type: application/json' -d '{"note":"Verify the Field Notes sign-in."}'`;
const results = new Map<string, ReturnType<typeof Promise.withResolvers<string>>>();
for (const step of ["Challenge", "Handback", "Another project", "Fresh lease"]) results.set(step, Promise.withResolvers<string>());
const boot = () => createFleetInstance({ fleetHome: home, peerDiscovery: () => [], pollIntervalMs: 100, wakeCoalesceMs: 10, minWakeGapMs: 10,
  beforeStart: inst => installFauxE2eProviders(inst.router.models, { scenario(text, round, { lastToolResult, systemText }) {
    if (!systemText.includes("fleet-worker")) return fauxAssistantMessage([fauxToolCall("yield", {})], { stopReason: "toolUse" });
    const step = text.includes("handed back the browser") ? "Handback" : [...results.keys()].find(key => text.includes(key));
    if (!step) return;
    if (round === 0) {
      if (step === "Challenge") return tool(`${handoff}; echo\n${cli(`new_tab("${url}")\nactivate_tab(current_tab())\nassert not js('document.cookie')\njs('window.challenge = "still open"')\nprint(current_tab()['targetId'])`)}\n${handoff}`);
      if (step === "Handback") return tool(cli(`${text.match(/switch_tab\("[A-F0-9]+", activate=True\)/u)?.[0]}\nprint(current_tab()['targetId'], js('window.challenge'), js('document.title'))`));
      return tool(cli(`assert not list_tabs()\nnew_tab("${url}")\nprint(js('document.title'))`));
    }
    results.get(step)!.resolve(lastToolResult);
    if (round === 1 && step !== "Challenge") return tool("fleet-worker report --status done --summary Verified");
    return fauxAssistantMessage("Waiting.");
  } }),
});
let runtime = await boot();
let server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
const browser = await chromium.launch({ executablePath: findChromeBinary() });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const result = async (key: string) => {
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => timeout.reject(Error(`No result for ${key}`)), 90_000);
  try { return await Promise.race([results.get(key)!.promise, timeout.promise]); }
  finally { clearTimeout(timer); }
};
const dispatch = async (title: string, project: string) => {
  const task = await runtime.executeAxi(runtime.getOperatorToken(), ["card", "create", "--title", title, "--body", title, "--project", project, "--dispatch", "--shared-browser"]);
  assert.equal(task.exitCode, 0, task.stdout);
  return result(title);
};
const state = async () => (await fetch(new URL("api/browser/state", server.url), { headers: { Origin: server.url.origin } })).json();
const ports = [site.port, server.port];
const bridge = Bun.spawn(["ssh", "-T", "-o", "ExitOnForwardFailure=yes", ...ports.flatMap(p => ["-R", `127.0.0.1:${p}:127.0.0.1:${p}`]), "--", sshTarget, "echo ready; exec cat >/dev/null"], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
try {
  assert.equal(new TextDecoder().decode((await bridge.stdout.getReader().read()).value).trim(), "ready");
  assert((await bootstrapRemoteHost(peer)).shimsInstalled);
  for (const id of ["notes", "other"]) {
    const path = `${dir}/${id}`;
    remote(`git init -q -b main ${path} && git -C ${path} -c user.name=Fleet -c user.email=fleet@example.invalid commit -qm init --allow-empty`);
    runtime.configStore.upsertRepo({ id, name: id, source: path, path, hostId: peer.id, cloneHostId: peer.id, pinMachine: true, baseBranch: "main", cowPaths: [], startupScript: "" });
  }
  const challenge = await dispatch("Challenge", "notes");
  assert.match(challenge, /handoff=403.*handoff=201/su);
  const tab = challenge.match(/[A-F0-9]{32}/u)?.[0];
  assert(tab, challenge);
  const worker = runtime.cards.list().find(card => card.title === "Challenge")!;
  if (worker.state !== "waiting") {
    const waiting = Promise.withResolvers<void>();
    const unwatch = runtime.bus.subscribe(() => { if (runtime.cards.get(worker.id)?.state === "waiting") waiting.resolve(); });
    try { await Promise.race([waiting.promise, Bun.sleep(15_000).then(() => { throw Error("Worker did not pause"); })]); }
    finally { unwatch(); }
  }
  assert.equal((await state()).activeTabId, tab);
  console.log("PASS: pinned SSH browser handoff refused before lease (403), accepted after browser-use (201); worker waited on the challenge tab");
  const port = server.port;
  await server.stop(true);
  await runtime.stop(); runtime.cards.close();
  runtime = await boot();
  server = startFleetHttpServer(runtime, { host: "127.0.0.1", port });
  assert.equal((await page.goto(server.url.href))?.status(), 200);
  await page.getByLabel("Live browser preview").first().waitFor();
  assert.equal((await state()).host, sshTarget);
  assert.equal((await state()).activeTabId, tab);
  await page.getByRole("button", { name: "Take over browser" }).first().click();
  const canvas = page.getByLabel("Live browser", { exact: true });
  await canvas.waitFor();
  assert.equal(await Bun.spawn([process.execPath, "e2e/screenshot.ts", `${server.url.href}#browser`, join(shots, "takeover.png"), "[data-ready] canvas.block"], { stdout: "inherit", stderr: "inherit" }).exited, 0);
  await canvas.focus();
  await page.keyboard.type("4821", { delay: 50 });
  await page.waitForFunction(async () => (await (await fetch("/api/browser/state")).json()).tabs.some((tab: { title: string }) => tab.title === "Verified"));
  await page.getByRole("button", { name: "Done (hand back)" }).click();
  assert.match(await result("Handback"), new RegExp(`${tab} still open .*Verified`));
  assert.equal(runtime.cards.get(worker.id)?.conversationId, worker.conversationId);
  await page.waitForFunction(async () => (await (await fetch("/api/browser/state")).json()).host === "default.invalid");
  console.log("PASS: Fleet reloaded, captain typed into the live SSH display and handed the same tab back to the same conversation");
  assert.match(await dispatch("Another project", "other"), /Verify access/u);
  runtime.configStore.update({ hosts: [{ ...runtime.configStore.getLocalHost(), enabled: false }, peer] });
  runtime.configStore.upsertRepo({ ...runtime.configStore.getRepo("notes")!, pinMachine: false });
  assert.match(await dispatch("Fresh lease", "notes"), /Signed in/u);
  console.log("PASS: another pinned project started signed out; a new lease placed on the same machine after unpinning retained the project cookie but not the old tab");
} catch (error) {
  console.error(runtime.cards.list().map(c => [c.title, c.state, runtime.cards.listEntries(c.id, false).at(-1)?.text]));
  await page.screenshot({ path: join(shots, "failure.png") });
  throw error;
} finally {
  await browser.close(); bridge.kill(); await bridge.exited;
  await site.stop(true); await server.stop(true);
  await runtime.stop(); runtime.cards.close();
  remote(`for path in ${dir}/browser/fleet-chrome-*; do [ ! -d "$path" ] || systemctl --user stop "$(basename "$path")"; done`);
  remote(`rm -rf ${dir}`);
  rmSync(home, { recursive: true, force: true });
}
