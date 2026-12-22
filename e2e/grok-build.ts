import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Cursor } from "@cursor/sdk";
import { chromium, webkit } from "playwright";
import { findChromeBinary } from "./cdp.ts";
import { createFleetInstance } from "../src/cli.ts";
import { ConfigStore } from "../src/config/store.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { createGitFixture } from "../test-support/gitFixture.ts";
import { installReviewFixture } from "../test-support/reviewFixture.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

const fixture = createGitFixture(), { root } = fixture;
const source = join(root, "app"), fleetHome = join(root, "fleet"), bin = join(root, "bin"), activity = join(root, "activity");
installReviewFixture(bin);
process.env.PATH = `${bin}:${process.env.PATH}`;
process.env.HOME = root;
delete process.env.FLEET_AXI_TOKEN;
delete process.env.FLEET_API_URL;
writeFileSync(join(bin, "bun"), `#!/usr/bin/env python3
import os,sys
if sys.argv[-1].endswith('/src/runner/grokAgent.ts'):
  os.environ['CURSOR_BACKEND_URL']='http://127.0.0.1:1'
  os.environ['LOCAL_FIXTURE']='1'
  source=open(sys.argv[-1]).read().replace('"@cursor/sdk"','"${resolve("e2e/fixtures/grok-sdk.ts")}"')
  os.execv('${process.execPath}', ['bun','--no-env-file','-e',source])
os.execv('${process.execPath}', ['bun',*sys.argv[1:]])
`, { mode: 0o755 });
writeFileSync(join(bin, "ssh"), `#!/usr/bin/env python3
import os,sys
assert sys.argv[-2]=='vm.fixture'
os.environ.pop('FLEET_AXI_TOKEN',None)
os.environ.pop('FLEET_API_URL',None)
os.environ['CURSOR_BACKEND_URL']='http://127.0.0.1:1'
command=sys.argv[-1].replace('/bin/sh -lc ', '/bin/sh -c ').replace('"@cursor/sdk@1.6.1"', '"${resolve("e2e/fixtures/grok-sdk.ts")}"')
assert 'fixture-scoped-key' not in command
os.execl('/bin/sh','sh','-c',command)
`, { mode: 0o755 });
mkdirSync(source); fixture.init(source); fixture.git(source, "commit", "--allow-empty", "-m", "Initial");
const config = new ConfigStore(fleetHome);
config.update({ piAuthPath: join(root, "auth.json"), piTiersPath: join(root, "tiers.json") });
const local = config.getLocalHost();
const vm = config.upsertHost({ ...local, id: "build-node", label: "Build node", sshTarget: "vm.fixture", fleetHome: join(root, "vm") });
const repo = config.upsertRepo({ id: "atlas-app", name: "Atlas", hostId: vm.id, cloneHostId: vm.id, path: source, source, pinMachine: true, baseBranch: "main", cowPaths: [], startupScript: "" });
const secondSource = join(root, "portal");
mkdirSync(secondSource); fixture.init(secondSource); fixture.git(secondSource, "commit", "--allow-empty", "-m", "Initial");
const second = config.upsertRepo({ ...repo, id: "portal", name: "Portal", hostId: local.id, cloneHostId: local.id, pinMachine: false, path: secondSource, source: secondSource });
const runtime = await createFleetInstance({ fleetHome, startScheduler: false, pollIntervalMs: 600000, peerDiscovery: () => [], beforeStart: inst => installFauxE2eProviders(inst.router.models) });
const shots = process.env.FLEET_SHOTS_DIR, baseline = process.env.FLEET_BASELINE_WEB_DIST;
const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0, webDistDir: baseline });
const origin = server.url.origin;
const api = (path: string, method = "GET", data?: unknown) => fetch(`${origin}/api/${path}`, { method, headers: { origin, "content-type": "application/json" }, body: data ? JSON.stringify(data) : undefined });
const route = `models/projects/${repo.id}`, secondRoute = `models/projects/${second.id}`;
const login = (project?: string) => api("accounts/login", "POST", { provider: "grok-build", project });
try {
  await runtime.start(undefined, "manual");
  await runtime.bootstrapHostById(vm.id);
  const { router, cards } = runtime;
  const original = await api("models").then(r => r.json());
  assert.equal((await login()).status, 400);
  assert.equal((await login("missing")).status, 404);
  assert.equal((await api("models/projects/missing")).status, 404);
  const challenge = await login(repo.id).then(r => r.json());
  const real = await api(`accounts/login/${challenge.id}`).then(r => r.json());
  assert.equal(new URL(real.url).origin, "https://cursor.com");
  await api(`accounts/login/${challenge.id}`, "DELETE");
  let approval: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  Cursor.auth.login = async options => {
    assert.equal(options?.store, null);
    assert.equal(options?.openBrowser, false);
    options?.onLoginUrl?.("https://cursor.com/loginDeepControl?challenge=fixture");
    if (approval) await approval.promise;
    const apiKey = options.apiKeyName === "Fleet - portal" ? "fixture-portal-key" : "fixture-scoped-key";
    return { apiKey, apiKeyExpiresAtMs: Date.now() + 3600000 };
  };
  Cursor.models.list = async options => {
    if (options?.apiKey === "fixture-portal-key") return [{ id: "portal-model", displayName: "Portal Model" }];
    assert.equal(options?.apiKey, "fixture-scoped-key");
    return [{ id: "team-code", displayName: "Team Code", variants: [
      { displayName: "Low", params: [{ id: "effort", value: "low" }] }, { displayName: "High", params: [{ id: "effort", value: "high" }], isMaxMode: true },
    ] }, { id: "team-fast", displayName: "Team Fast" }];
  };
  if (shots) {
    mkdirSync(shots, { recursive: true });
    const capture = Bun.spawn([process.execPath, "e2e/screenshot.ts", origin, join(shots, "page.png"), "[data-ready]"], { stdout: "inherit", stderr: "inherit" });
    assert.equal(await capture.exited, 0);
  }
  for (const engine of shots ? [chromium, webkit] : [chromium]) {
    const browser = await engine.launch({ executablePath: engine === chromium ? findChromeBinary() : process.env.FLEET_E2E_WEBKIT, slowMo: shots ? 170 : undefined });
    try {
      for (const width of shots ? [1440, 390] : [1440]) for (const theme of shots ? ["light", "dark"] : ["light"]) {
        const viewport = { width, height: width === 390 ? 844 : 900 }, name = `${engine === chromium ? "chrome" : "webkit"}-${width}-${theme}`;
        const page = await browser.newPage({ viewport, recordVideo: shots ? { dir: root, size: viewport } : undefined });
        page.setDefaultTimeout(8000);
        await page.addInitScript(value => localStorage.setItem("fleet-theme", value), theme);
        await page.goto(origin);
        if (width === 390) await page.getByRole("button", { name: "Open navigation" }).click();
        await page.getByRole("button", { name: "Settings", exact: true }).click();
        await page.getByRole("button", { name: "Models", exact: true }).click();
        await page.getByRole("heading", { name: "First Mate", exact: true }).first().waitFor();
        const capture = async (step: string) => {
          if (!shots) return;
          await page.evaluate(() => Promise.all(document.getAnimations().filter(a => a.effect?.getTiming().iterations !== Infinity).map(a => a.finished.catch(() => {}))));
          await page.screenshot({ path: join(shots, `${name}-${step}.png`) });
        };
        await capture("global");
        if (!baseline) {
          const scope = page.getByRole("combobox", { name: "Model scope" });
          const project = page.getByRole("option", { name: repo.name, exact: true });
          await scope.click();
          await project.waitFor();
          await capture("scope");
          await project.click();
          const connect = page.getByRole("button", { name: "Connect Grok Build" });
          await connect.waitFor();
          await capture("connect");
          approval = Promise.withResolvers<void>();
          await connect.click();
          const signIn = page.getByRole("link", { name: /Open Cursor sign-in/ });
          assert.equal(await signIn.getAttribute("href"), "https://cursor.com/loginDeepControl?challenge=fixture");
          await capture("challenge");
          approval.resolve();
          approval = undefined;
          const picker = page.getByRole("combobox", { name: "Standard worker model" });
          await picker.click();
          await capture("picker");
          await page.getByRole("option", { name: "Team Code · High · Max" }).click();
          await picker.getByText("Team Code · High · Max").waitFor();
          await scope.click();
          await page.getByRole("option", { name: second.name, exact: true }).click();
          await connect.waitFor();
          assert.equal(await picker.count(), 0);
          await scope.click();
          await project.click();
          await picker.getByText("Team Code · High · Max").waitFor();
          assert.equal(await page.getByRole("combobox", { name: /worker model/ }).count(), 4);
          assert.equal(await page.evaluate(() => document.body.scrollWidth), width);
          await capture("saved");
          await api(route, "DELETE");
        }
        await page.close();
        if (shots) await page.video()!.saveAs(join(shots, `${name}.webm`));
      }
    } finally { await browser.close(); }
  }
  console.log("PASS: Models browser flow");
  for (const id of [repo.id, second.id]) {
    const signed = await login(id).then(r => r.json());
    assert.equal((await api(`accounts/login/${signed.id}`).then(r => r.json())).state, "done");
  }
  const settings = await api(route).then(r => r.json());
  assert.deepEqual(settings.choices.map((c: { label: string }) => c.label), ["Team Code · Low", "Team Code · High · Max", "Team Fast"]);
  const key = settings.choices[1].key;
  const other = await api(secondRoute).then(r => r.json());
  assert.deepEqual(other.choices.map((c: { label: string }) => c.label), ["Portal Model"]);
  const otherKey = other.choices[0].key;
  assert.equal((await api(`${secondRoute}/default`, "PUT", { key })).status, 400);
  assert.equal((await api(`${route}/default`, "PUT", { key: otherKey })).status, 400);
  assert.equal((await api(`${secondRoute}/default`, "PUT", { key: otherKey })).status, 200);
  assert.equal((await api(`${route}/default`, "PUT", { key: "unauthorized" })).status, 400);
  for (const tier of ["orchestrator", "background", "reviewer", "nm-fixer"]) assert.equal((await api(`${route}/${tier}`, "PUT", { key })).status, 404);
  assert.equal((await api(`${route}/default`, "PUT", { key })).status, 200);
  assert.equal((await api("models/default", "PUT", { chain: ["grok-build/team-code"] })).status, 400);
  const reconnect = await login(repo.id).then(r => r.json());
  assert.equal((await api(`accounts/login/${reconnect.id}`).then(r => r.json())).state, "done");
  assert.equal((await api(route).then(r => r.json())).routes.default.key, key);
  assert.equal(JSON.stringify(settings).includes("fixture-scoped-key"), false);
  assert.equal(existsSync(join(root, ".cursor/sdk/auth.json")), false);
  assert.equal(existsSync(join(root, "auth.json")), false);
  assert.deepEqual((await api("models").then(r => r.json())).tiers, original.tiers);
  for (const project of [undefined, repo.id, second.id, "unrelated"]) {
    for (const id of ["grok-build", `grok-build:${repo.id}`, `grok-build:${second.id}`]) {
      assert.equal(await (project ? router.accounts.forProject(project) : router.accounts).read(id), undefined);
    }
    const view = router.harnessModels(() => project);
    assert.equal(view.getModel("grok-build", key), undefined);
    if (project !== repo.id) {
      const model = view.getModel("anthropic", "claude-sonnet-5-6")!;
      assert.throws(() => view.streamSimple({ ...model, provider: "grok-build", id: key }, { messages: [] }, { sessionId: "unrelated" }), /unavailable/);
    }
    for (const tier of ["orchestrator", "reviewer", "nm-fixer", "background", "default", "deep"]) {
      const resolved = await router.resolve(tier, { project, stickyKey: "retry", override: { provider: "grok-build", modelId: key } });
      assert.notEqual(resolved?.provider, "grok-build");
    }
  }
  console.log("PASS: Cursor challenge, scoped account and team variants, no shared credentials, overrides or global route changes");
  const card = cards.create({ title: "Build scoped feature", project: repo.id, mate: "firstmate", state: "queued", body: "Create a proof file" });
  const progress = Promise.withResolvers<void>();
  const unsub = runtime.bus.subscribe(() => {
    if (cards.listEntries(card.id).some(e => e.text.includes("Created proof in worktree"))) progress.resolve();
  });
  const running = runtime.runWorkerCard(cards.claimCard(card.id)!);
  await Promise.race([progress.promise, running, Bun.sleep(25000)]);
  unsub();
  assert.ok(cards.listEntries(card.id).some(e => e.text.includes("Created proof in worktree")), JSON.stringify(cards.listEntries(card.id).map(e => e.text)));
  assert.ok(existsSync(join(cards.get(card.id)!.worktreePath!, "proof")));
  await runtime.stopCardWorker(card.id);
  await running;
  assert.equal(cards.get(card.id)!.state, "held");
  assert.equal(readFileSync(activity, "utf8"), `start agent-${card.id}\ncancel agent-${card.id}\n`);
  runtime.configStore.upsertRepo({ ...repo, hostId: config.getLocalHost().id });
  cards.queue(card.id);
  await runtime.runWorkerCard(cards.claimCard(card.id)!);
  assert.match(cards.listEntries(card.id).at(-1)!.text, /pinned/);
  runtime.configStore.upsertRepo(repo);
  cards.queue(card.id);
  await runtime.runWorkerCard(cards.claimCard(card.id)!);
  assert.equal(cards.get(card.id)!.state, "held");
  assert.equal(cards.listEntries(card.id).findLast(e => e.kind === "report")?.text, "Resumed from SDK checkpoint");
  assert.equal(readFileSync(activity, "utf8"), `start agent-${card.id}\ncancel agent-${card.id}\nresume agent-${card.id}\n`);
  assert.ok(runtime.getWorkerLogs(card.id).some(e => e.tools?.some(t => t.name === "shell")));
  assert.equal(JSON.stringify([runtime.getWorkerLogs(card.id), cards.listEntries(card.id)]).includes("fixture-scoped-key"), false);
  assert.equal((await api(`${route}/default`, "PUT", { key: null })).status, 200);
  assert.deepEqual((await api(route).then(r => r.json())).routes, {});
  await api(route, "DELETE");
  assert.equal((await api(route).then(r => r.json())).connected, false);
  assert.equal((await api(secondRoute).then(r => r.json())).routes.default.key, otherKey);
  runtime.configStore.upsertHost({ ...vm, enabled: false });
  const localCard = cards.create({ title: "Build scoped feature", project: second.id, mate: "firstmate", state: "queued", body: "Create a local proof file" });
  await runtime.runWorkerCard(cards.claimCard(localCard.id)!);
  assert.equal(cards.get(localCard.id)!.host, local.id);
  assert.equal(cards.listEntries(localCard.id).findLast(e => e.kind === "report")?.text, "Local project completed", JSON.stringify(cards.listEntries(localCard.id).map(e => e.text)));
  assert.ok(existsSync(join(cards.get(localCard.id)!.worktreePath!, "proof")));
  assert.equal(JSON.stringify([other, runtime.getWorkerLogs(localCard.id), cards.listEntries(localCard.id)]).includes("fixture-portal-key"), false);
  runtime.configStore.upsertRepo({ ...second, source: "replacement" });
  assert.equal((await api(secondRoute).then(r => r.json())).connected, false);
  console.log("PASS: Pinned SSH and unpinned local SDK workers, real worktree shell and Fleet reports, cancel, pin rejection, agent resume, isolated reset and disconnect");
} finally { await runtime.stop(); server.stop(true); runtime.cards.close(); fixture.close(); }
