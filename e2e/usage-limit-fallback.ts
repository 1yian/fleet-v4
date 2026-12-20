import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createFleetInstance } from "../src/cli.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { createGitFixture } from "../test-support/gitFixture.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

const fixture = createGitFixture(), source = join(fixture.root, "source");
mkdirSync(source); fixture.init(source); fixture.git(source, "commit", "--allow-empty", "-m", "Initial");
process.env["HOME"] = fixture.root;
const calls: string[] = [];
const runtime = await createFleetInstance({ fleetHome: join(fixture.root, ".fleet-v4"), startScheduler: false, pollIntervalMs: 600_000, peerDiscovery: () => [], beforeStart: (inst) => {
  installFauxE2eProviders(inst.router.models, { scenario: (prompt, _count, ctx) => {
    if (!prompt.includes("Exhaust the first account") && !calls.length) return;
    calls.push(ctx.provider);
    if (ctx.provider === "openai-codex") return fauxAssistantMessage("", { stopReason: "error", errorMessage: "Codex error: The usage limit has been reached" });
    if (ctx.lastToolResult) return fauxAssistantMessage(`Reported ${ctx.lastToolResult}`);
    return fauxAssistantMessage([fauxToolCall("bash", { command: 'fleet-worker report --status done --summary "Finished on fallback account"' })], { stopReason: "toolUse" });
  } });
  for (const id of ["anthropic", "openai-codex"]) inst.router.models.setProvider(inst.router.observe(inst.router.models.getProvider(id)!));
} });
const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0, webDistDir: resolve("web/dist") });
try {
  await runtime.start(undefined, "manual");
  const { repo } = await runtime.addOrCloneRepo({ id: "app", name: "App", source });
  const card = runtime.cards.create({ title: "Usage limit fallback", body: "Exhaust the first account", project: repo.id, mate: "firstmate", state: "queued" });
  await runtime.runWorkerCard(runtime.cards.claimCard(card.id)!);
  const done = runtime.cards.get(card.id)!;
  assert.notEqual(done.state, "failed", JSON.stringify(runtime.cards.listEntries(card.id).map((e) => e.text)));
  assert.ok(runtime.cards.listEntries(card.id).some((e) => e.text.includes("Finished on fallback account")), "Worker must finish on the fallback account");
  assert.equal(done.attempts, 1);
  const routes = runtime.cards.listEntries(card.id).filter((e) => e.by === "system:runner" && e.meta?.model).map((e) => `${e.meta!["model"]}`);
  assert.ok(routes[0]?.startsWith("openai-codex/"), routes.join(", "));
  assert.ok(routes.at(-1)?.startsWith("anthropic/"), routes.join(", "));
  assert.equal(calls.filter((p) => p === "openai-codex").length, 1, "Exhausted account must not be retried");
  assert.ok((await runtime.router.getAccountStatuses()).find((a) => a.id === "openai-codex")?.cooldownUntil, "Exhausted account must be in cooldown");
  console.log(`PASS: In-stream usage limit tripped cooldown and the worker continued on ${routes.at(-1)} after a single attempt on ${routes[0]}.`);
} finally { await runtime.stop(); server.stop(true); runtime.cards.close(); fixture.close(); }
