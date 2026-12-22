import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { ConfigStore } from "../src/config/store.ts";
import { createFleetInstance } from "../src/cli.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { createGitFixture } from "../test-support/gitFixture.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

const fixture = createGitFixture(), source = join(fixture.root, "source");
mkdirSync(source); fixture.init(source); fixture.git(source, "commit", "--allow-empty", "-m", "Initial");
process.env["HOME"] = fixture.root;
const calls: string[] = [];
let primaryError = "";
let refreshed = 0;
const scopedCalls: string[] = [];
const fleetHome = join(fixture.root, ".fleet-v4");
new ConfigStore(fleetHome).update({ piAuthPath: join(fleetHome, "auth.json"), piTiersPath: join(fleetHome, "tiers.json") });
const runtime = await createFleetInstance({ fleetHome, startScheduler: false, pollIntervalMs: 600_000, peerDiscovery: () => [], beforeStart: (inst) => {
  installFauxE2eProviders(inst.router.models, { scenario: (prompt, _count, ctx) => {
    if (!prompt.includes("Exhaust the first account") && !calls.length) return;
    calls.push(ctx.provider);
    if (ctx.provider === "openai-codex") return fauxAssistantMessage("", { stopReason: "error", errorMessage: primaryError });
    if (ctx.lastToolResult) return fauxAssistantMessage(`Reported ${ctx.lastToolResult}`);
    return fauxAssistantMessage([fauxToolCall("bash", { command: 'fleet-worker report --status done --summary "Finished on fallback account"' })], { stopReason: "toolUse" });
  } });
  const claude = inst.router.models.getProvider("anthropic")!, oauth = claude.auth.oauth!;
  inst.router.models.setProvider(inst.router.observe({
    ...claude, auth: { ...claude.auth, oauth: {
      ...oauth, login: async () => ({ type: "oauth", access: "fixture", refresh: "fixture", expires: 1 }),
      refresh: async c => { refreshed++; return { ...c, access: "renewed", expires: Date.now() + 3600_000 }; },
      toAuth: async c => ({ apiKey: c.access }),
    } },
    streamSimple: (model, ctx, opts) => {
      if (opts?.apiKey === "renewed") scopedCalls.push(model.provider);
      return claude.streamSimple(model, ctx, opts);
    },
  }));
  inst.router.models.setProvider(inst.router.observe(inst.router.models.getProvider("openai-codex")!));
} });
const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0, webDistDir: resolve("web/dist") });
try {
  await runtime.start(undefined, "manual");
  const { repo } = await runtime.addOrCloneRepo({ id: "app", name: "App", source });
  for (const error of ["Codex error: Our servers are currently overloaded. Please try again later.", "HTTP 503", "529", "overloaded_error", "Codex error: The usage limit has been reached"]) {
    primaryError = error;
    calls.length = 0;
    runtime.router.markCooldown("openai-codex", 0);
    const card = runtime.cards.create({ title: "Worker fallback", body: "Exhaust the first account", project: repo.id, mate: "firstmate", state: "queued" });
    await runtime.runWorkerCard(runtime.cards.claimCard(card.id)!);
    const done = runtime.cards.get(card.id)!;
    assert.notEqual(done.state, "failed", JSON.stringify(runtime.cards.listEntries(card.id).map((e) => e.text)));
    assert.ok(runtime.cards.listEntries(card.id).some((e) => e.text.includes("Finished on fallback account")), "Worker must finish on the fallback account");
    assert.equal(done.attempts, 1);
    const routes = runtime.cards.listEntries(card.id).filter((e) => e.by === "system:runner" && e.meta?.model).map((e) => `${e.meta!["model"]}`);
    assert.ok(routes[0]?.startsWith("openai-codex/"), routes.join(", "));
    assert.ok(routes.at(-1)?.startsWith("anthropic/"), routes.join(", "));
    assert.equal(runtime.cards.listEntries(card.id).filter(e => e.meta?.continuation).length, 1, "First continuation must switch providers");
    if (error.includes("usage limit")) assert.equal(calls.filter(p => p === "openai-codex").length, 1);
    const until = (await runtime.router.getAccountStatuses()).find(a => a.id === "openai-codex")?.cooldownUntil;
    assert.ok(until && until > Date.now());
    assert.equal(until > Date.now() + 60_000, error.includes("usage limit"), error);
    console.log(`PASS: ${error} triggered cooldown and fallback to ${routes.at(-1)} on the first continuation from ${routes[0]}.`);
  }
  const origin = server.url.origin;
  const login = (project?: string, account?: string) => fetch(`${origin}/api/accounts/login`, {
    method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ provider: "anthropic", project, account }),
  });
  assert.equal((await login("unknown")).status, 404);
  const signed = await login(repo.id);
  assert.equal(signed.status, 201);
  const { id } = await signed.json(), scoped = `anthropic-${id}`;
  const { router } = runtime, stickyKey = "card:reused";
  const status = async () => (await router.getAccountStatuses("all")).find(a => a.id === scoped);
  assert.equal((await status())?.project, repo.id);
  assert.equal((await login(undefined, scoped)).status, 201);
  assert.equal((await status())?.project, repo.id);
  assert.equal((await login(repo.id, "anthropic")).status, 400);
  assert.equal(await router.accounts.read(scoped), undefined);
  assert.equal(await router.accounts.forProject("other").read(scoped), undefined);
  assert.equal(await router.models.getAuth(scoped), undefined);
  assert.ok(!(await router.getAccountStatuses()).some(a => a.id === scoped));
  assert.ok(!(await router.routingStatus()).models.some(m => m.account === scoped));
  assert.equal((await router.resolve("default", { project: repo.id, stickyKey }))?.provider, scoped);
  const override = { provider: scoped, modelId: "claude-sonnet-5-5" };
  for (const project of ["other", undefined]) {
    assert.equal((await router.resolve("default", { project, stickyKey, override }))?.provider, "anthropic");
    assert.equal((await router.resolve("default", { project }))?.provider, "anthropic");
  }
  for (const tier of ["reviewer", "nm-fixer", "background", "orchestrator"]) {
    assert.notEqual((await router.resolve(tier, { project: repo.id, override }))?.provider, scoped);
  }
  const view = router.harnessModels(() => "other"), model = view.getModel(scoped, override.modelId)!;
  assert.ok(model);
  assert.throws(() => view.streamSimple(model, { messages: [] }, { sessionId: "unrelated" }), /unavailable/);
  assert.throws(() => view.streamSimple(model, { messages: [] }), /unavailable/);
  assert.equal(refreshed, 0);
  const scopedCard = runtime.cards.create({ title: "Bound account", body: "Only this project", project: repo.id, mate: "firstmate", state: "queued" });
  await runtime.runWorkerCard(runtime.cards.claimCard(scopedCard.id)!);
  assert.ok(runtime.cards.listEntries(scopedCard.id).some(e => e.text.includes("Finished on fallback account")), JSON.stringify(runtime.cards.listEntries(scopedCard.id).map(e => e.text)));
  assert.deepEqual([...new Set(scopedCalls)], [scoped]);
  assert.equal(refreshed, 1);
  assert.equal((await status())?.project, repo.id);
  assert.equal(await router.accounts.read(scoped), undefined);
  router.markCooldown(scoped);
  assert.equal((await router.resolve("default", { project: repo.id, stickyKey }))?.provider, "anthropic");
  console.log("PASS: scoped OAuth, reauthentication, worker dispatch and refresh, global and other-project isolation, override, review, sticky and quota fallback.");
} finally { await runtime.stop(); server.stop(true); runtime.cards.close(); fixture.close(); }
