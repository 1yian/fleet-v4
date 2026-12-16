import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createFleetInstance } from "../src/cli.ts";
import { ConfigStore } from "../src/config/store.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { createGitFixture } from "../test-support/gitFixture.ts";
import { installReviewFixture } from "../test-support/reviewFixture.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

mkdirSync("artifacts", { recursive: true });
const git = createGitFixture(resolve("artifacts")), home = join(git.root, "fleet"), bin = join(git.root, "bin");
installReviewFixture(bin);
Object.assign(process.env, { HOME: git.root, REVIEW_HOME: git.root, PATH: `${bin}:${process.env.PATH}` });
new ConfigStore(home).update({ piAuthPath: join(home, "auth.json"), piTiersPath: join(home, "tiers.json") });
const value = crypto.randomUUID() + "1234", notes = "Read my personal inbox with mailctl.\nAsk before sending a reply.";
const observations = new Map<string, { prompt: string; output: string }>();
const runtime = await createFleetInstance({
  fleetHome: home, peerDiscovery: () => [], pollIntervalMs: 600_000,
  beforeStart: (inst) => installFauxE2eProviders(inst.router.models, {
    scenario(text, round, { systemText, lastToolResult }) {
      const role = systemText.includes("Proactive Dreamer") ? "dreamer" : text.match(/SOURCE_CHECK_(\w+)/u)?.[1];
      if (!role || !systemText.includes("<role>")) return;
      if (round === 0) return fauxAssistantMessage([fauxToolCall("bash", { command: 'echo "lengths=${#MAIL_KEY},${#BOOK_KEY}"; echo "$MAIL_KEY Continue?"' })], { stopReason: "toolUse" });
      if (round === 1) observations.set(role, { prompt: systemText, output: lastToolResult });
      if (role === "worker" && round === 1) return fauxAssistantMessage([fauxToolCall("bash", { command: 'fleet-worker report --status done --summary "Source check complete"' })], { stopReason: "toolUse" });
      return fauxAssistantMessage("Checked sources.");
    },
  }),
});
const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
const base = `http://127.0.0.1:${server.port}`;
async function request(path: string, body?: object, method = body ? "POST" : "GET") {
  const response = await fetch(`${base}/api/${path}`, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const text = await response.text();
  assert(!text.includes(value), `Secret leaked in ${path}`);
  assert(response.ok, `${path} returned ${response.status}`);
  return JSON.parse(text);
}
try {
  await runtime.sendChatMessage("firstmate", "SOURCE_CHECK_empty");
  assert(observations.has("empty") && !observations.get("empty")!.prompt.includes("<sources>"));
  const mail = { name: "Personal mail", notes, newSecret: { name: "MAIL_KEY", value } };
  const { source } = await request("sources", mail);
  assert.equal(source.id, "personal-mail");
  const second = await request("sources", { name: "Personal mail", secrets: ["MAIL_KEY"] });
  assert.equal(second.source.id, "personal-mail-2");
  await request("sources/personal-mail-2", undefined, "DELETE");
  assert.equal((await request("secrets?scope=sources")).secrets[0].masked, "••••1234");
  assert(!readFileSync(runtime.configStore.configPath, "utf8").includes(value));
  assert.equal(new ConfigStore(home).get().sources[0]?.notes, notes);
  await request("sources", { name: "Reading list", newSecret: { name: "BOOK_KEY", value: crypto.randomUUID() } });
  for (const name of ["MAIL_KEY", "BOOK_KEY"]) await request("secrets", { scope: "global", name, value: crypto.randomUUID().slice(0, 10) });
  await request("secrets", { scope: "demo", name: "BOOK_KEY", value: crypto.randomUUID().slice(0, 20) });
  await runtime.sendChatMessage("firstmate", "SOURCE_CHECK_firstmate");
  await runtime.runProactiveDreamer("daily");
  const repo = join(git.root, "demo");
  mkdirSync(repo); git.init(repo); git.git(repo, "commit", "--allow-empty", "-m", "init");
  await runtime.addOrCloneRepo({ id: "demo", name: "Demo", source: repo, useDirectPath: true });
  const card = runtime.cards.create({ title: "Source check", body: "SOURCE_CHECK_worker", mate: "firstmate", project: "demo", state: "queued" });
  await runtime.runWorkerCard(runtime.cards.claimCard(card.id)!);
  for (const role of ["firstmate", "dreamer", "worker"]) {
    const seen = observations.get(role);
    assert(seen, `Missing ${role} tool call`);
    const section = seen.prompt.split("<sources>")[1]?.split("</sources>")[0];
    assert(section?.includes("Personal mail") && section.includes("MAIL_KEY") && section.includes("Ask before sending a reply."));
    assert(!seen.prompt.includes(value) && !seen.output.includes(value));
    assert(seen.output.includes(role === "worker" ? "lengths=40,20" : "lengths=40,36"), `${role} bash precedence`);
    assert(seen.output.includes("[REDACTED:MAIL_KEY] Continue?"));
    assert(seen.output.includes("interactive prompt"));
    console.log(`PASS: ${role} sees current source notes and secret names, bash applies scope precedence, echoed value is masked.`);
  }
  assert(JSON.stringify(await request("chats/firstmate")).includes("[REDACTED:MAIL_KEY]"));
  await request("bootstrap");
  for (const file of readdirSync(join(home, "harness"))) if (file.startsWith("durable.db")) assert(!readFileSync(join(home, "harness", file)).includes(value), `Unmasked tool output in ${file}`);
  await request("sources/personal-mail", undefined, "DELETE");
  assert(!readFileSync(runtime.secretStore.vaultPath, "utf8").includes(value));
  await request("secrets/sources/BOOK_KEY", undefined, "DELETE");
  assert.deepEqual((await request("sources")).sources, [{ id: "reading-list", name: "Reading list", notes: "", secrets: [] }]);
  await request("sources/reading-list", undefined, "DELETE");
  console.log("PASS: slug collision, persisted config, shared secret retention, secret and source cleanup, write-only API and transcript.");
} finally {
  await server.stop(true);
  await runtime.stop(); runtime.cards.close(); git.close();
}
