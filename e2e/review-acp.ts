import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { parse } from "yaml";
import { createFleetInstance } from "../src/cli.ts";
import { ConfigStore } from "../src/config/store.ts";
import { installReviewFixture } from "../test-support/reviewFixture.ts";
import { extractUserText, installFauxE2eProviders } from "./fauxModels.ts";

const home = mkdtempSync(join(tmpdir(), "fleet-acp-")), gate = join(home, "checkout"), bin = join(home, "bin");
const config = join(home, "config.yaml"), piAuthPath = join(home, "auth.json"), piTiersPath = join(home, "tiers.json");
const socket = join(home, "review/acp.sock"), repo = "https://github.com/1yian/fleet-v4.git";
const writeTiers = (reviewer: string[], fixer: string[]) => writeFileSync(piTiersPath, JSON.stringify({
  accounts: { claude: ["anthropic", "anthropic-2"] }, tiers: { reviewer: { chain: reviewer }, "nm-fixer": { chain: fixer } },
}));
const codex = `openai-codex-${crypto.randomUUID()}`;
let runtime: Awaited<ReturnType<typeof createFleetInstance>> | undefined;
try {
  process.env.HOME = home;
  installReviewFixture(bin);
  const path = [bin, resolve("node_modules/.bin"), process.env.PATH].join(":");
  process.env.PATH = path;
  const env = { HOME: home, PATH: path, NM_HOME: home, FLEET_HOME: home, NO_MISTAKES_GATE: "1" };
  mkdirSync(gate);
  writeFileSync(config, "agent: pi\nreview_agents:\n  reviewer: { agent: pi, model: tier/reviewer, effort: medium }\n");
  writeFileSync(join(gate, "input.txt"), "review fixture");
  writeTiers(["claude/claude-sonnet-5-6:low"], ["claude/claude-sonnet-5-5:medium"]);
  const store = new ConfigStore(home);
  store.update({ piAuthPath, piTiersPath, reviewAcpHosts: [store.getLocalHost().id] });
  runtime = await createFleetInstance({ fleetHome: home, peerDiscovery: () => [], startScheduler: false });
  const router = runtime.router;
  installFauxE2eProviders(router.models, { scenario: (prompt, round, ctx) => {
    if (ctx.messages.some((message) => extractUserText(message) === "quota")) {
      if (ctx.provider === codex) return fauxAssistantMessage("", { stopReason: "error", errorMessage: "Usage limit reached" });
      return fauxAssistantMessage(JSON.stringify({ resumed: ctx.provider }));
    }
    if (prompt === "review") {
      if (!round) return fauxAssistantMessage([fauxToolCall("read", { path: "input.txt" })], { stopReason: "toolUse" });
      return fauxAssistantMessage(JSON.stringify({ provider: ctx.provider, effort: ctx.reasoning, input: ctx.lastToolResult }));
    }
    if (prompt === "fix") {
      if (!round) return fauxAssistantMessage([fauxToolCall("write", { path: "output.txt", content: "fixed" })], { stopReason: "toolUse" });
      if (round === 1) return fauxAssistantMessage([fauxToolCall("bash", { command: 'test "$NO_MISTAKES_GATE" = 1 && cat output.txt' })], { stopReason: "toolUse" });
      return fauxAssistantMessage(JSON.stringify({ provider: ctx.provider, effort: ctx.reasoning, output: ctx.lastToolResult }));
    }
    return fauxAssistantMessage("Unexpected input");
  } });
  const provider = router.models.getProvider("openai-codex")!;
  router.accounts.put(codex, { type: "oauth", access: "fixture", refresh: "fixture", expires: Date.now() + 3600_000 });
  router.models.setProvider(router.observe({ ...provider, id: codex, getModels: () => provider.getModels().map((m) => ({ ...m, provider: codex })) }));
  router.accounts.patch("openai-codex", { paused: true });
  await runtime.start(undefined, "manual");
  const install = (expectedExit = 0) => {
    const result = Bun.spawnSync([process.execPath, "src/cli.ts", "review-acp", "install"], { env, stderr: "pipe", timeout: 15_000 });
    assert.equal(result.exitCode, expectedExit, result.stderr.toString());
    return readFileSync(config, "utf8");
  };
  const first = install();
  assert.equal(install(), first);
  const conflicting = first.replace("tier/nm-fixer", "tier/custom");
  writeFileSync(config, conflicting);
  assert.equal(install(1), conflicting);
  writeFileSync(config, first);
  const settings = parse(first), roles = settings.repository_overrides[repo].review_agents;
  assert.equal(settings.agent, "pi");
  assert.equal(settings.acpx_path, resolve("node_modules/.bin/acpx"));
  assert.equal(settings.review_agents.reviewer.effort, "medium");
  assert.deepEqual(roles, { reviewer: { agent: "acp:fleet", model: "tier/reviewer" }, fixer: { agent: "acp:fleet", model: "tier/nm-fixer" } });
  const run = async (model: string, prompt: string) => {
    const proc = Bun.spawn([settings.acpx_path, "--agent", settings.acp_registry_overrides.fleet, "--cwd", gate, "--format", "json", "--json-strict", "--approve-all", "--non-interactive-permissions", "deny", "--suppress-reads", "--model", model, "exec", "--file", "-"], {
      cwd: gate, env, stdin: new Blob([prompt]), stdout: "pipe", stderr: "pipe", timeout: 30_000,
    });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    assert.equal(code, 0, stdout + stderr);
    const events = stdout.trim().split("\n").map((line) => JSON.parse(line));
    const updates = events.flatMap((event) => event.method === "session/update" ? [event.params.update] : []);
    assert.equal(events.at(-1).result.stopReason, "end_turn");
    assert.equal(updates.at(-2).sessionUpdate, "usage_update");
    return JSON.parse(updates.filter((event) => event.sessionUpdate === "agent_message_chunk").map((event) => event.content.text).join(""));
  };
  assert.equal((await router.resolve("reviewer"))?.modelId, "claude-sonnet-5-6");
  assert.deepEqual(await run(roles.reviewer.model, "review"), { provider: "anthropic", effort: "low", input: "review fixture" });
  writeTiers(["openai-codex/gpt-6.2-sol:low"], ["claude/claude-opus-5-6:high"]);
  assert.deepEqual(await run(roles.reviewer.model, "review"), { provider: codex, effort: "low", input: "review fixture" });
  assert.deepEqual(await run(roles.fixer.model, "fix"), { provider: "anthropic", effort: "high", output: "Exit 0\nfixed" });
  assert.equal(readFileSync(join(gate, "output.txt"), "utf8"), "fixed");
  writeTiers(["openai-codex/gpt-6.2-sol:low", "claude/claude-opus-5-5:low"], ["claude/claude-sonnet-5-5:medium"]);
  assert.deepEqual(await run(roles.reviewer.model, "quota"), { resumed: "anthropic" });
  writeTiers(["openai-codex/gpt-6.2-sol:low"], []);
  assert.equal(await router.resolve("reviewer"), null);
  writeTiers(["openai-codex/gpt-6.2-sol:low", "anthropic/claude-opus-5-5:medium"], []);
  assert.equal((await router.resolve("reviewer"))?.provider, "anthropic");
  assert.equal(await router.resolve("nm-fixer"), null);
  router.accounts.patch("anthropic", { paused: true });
  assert.equal(await router.resolve("reviewer"), null);
  assert.equal(existsSync(piAuthPath), false);
  await runtime.stop();
  assert.equal(existsSync(socket), false);
  assert.equal(install(1), first);
  console.log("PASS: Fleet-only ACP reviewer and fixer via acpx, gate files and shell, live chain changes, UUID account, pause/cooldown, no crew fallback or Pi credential export.");
} finally { await runtime?.stop(); runtime?.cards.close(); rmSync(home, { recursive: true, force: true }); }
