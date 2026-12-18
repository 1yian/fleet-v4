import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { createFleetInstance } from "../src/cli.ts";
import { ConfigStore } from "../src/config/store.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { createGitFixture } from "../test-support/gitFixture.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

const git = createGitFixture(), home = join(git.root, "fleet"), extensions = join(home, "extensions");
const events = () => readFileSync(join(git.root, "events"), "utf8").trim().split("\n");
const requests: { text: string; systemText: string; tools: string[]; result: string }[] = [];
const invoke = (name: string, args: Record<string, string>) => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
new ConfigStore(home).update({ piAuthPath: join(home, "no-auth"), piTiersPath: join(home, "no-tiers") });
const start = (pollIntervalMs = 50) => createFleetInstance({
  fleetHome: home, peerDiscovery: () => [], pollIntervalMs, wakeCoalesceMs: 0, minWakeGapMs: 0,
  beforeStart: (inst) => installFauxE2eProviders(inst.router.models, {
    scenario(text, round, { systemText, lastToolResult, messages }) {
      if (!systemText.includes("<role>")) return;
      requests.push({ text, systemText, tools: getCurrentTools(messages).map((tool) => tool.name), result: lastToolResult });
      if (systemText.includes("Proactive Dreamer")) return fauxAssistantMessage("No urgent items.");
      if (text.includes("ISOLATION_WORKER")) return round === 0 ? invoke("bash", { command: "fleet-worker report --status done --summary 'Checked isolation'" }) : fauxAssistantMessage("Finished.");
      if (text.includes("Idle delivery")) return fauxAssistantMessage("Handled idle delivery");
      if (text.includes("New priority")) return fauxAssistantMessage(`Steered: ${lastToolResult}`);
      if (text.includes("Next task")) return fauxAssistantMessage("Handled follow-up");
      if (text === "Check config") {
        if (round === 0) return invoke("mcp__now__echo", { word: "one" });
        if (round === 1) return invoke("tool_search", { query: "later" });
        if (round === 2) return invoke("mcp__later__echo", { word: "two" });
        return fauxAssistantMessage(lastToolResult);
      }
      if (text === "Check extension") {
        if (round === 0) return invoke("tool_search", { query: "plugin" });
        if (round === 1) return invoke("mcp__plugin__echo", { word: "three" });
        return fauxAssistantMessage("Missed steer");
      }
      return fauxAssistantMessage("Ready");
    },
  }),
});
let runtime: Awaited<ReturnType<typeof start>> | undefined;
let server: ReturnType<typeof startFleetHttpServer> | undefined;
async function stop() {
  server?.stop(true); server = undefined;
  await runtime?.stopAtQuietPoint(); runtime?.cards.close(); runtime = undefined;
}
async function waitForReply(text: string) {
  const app = runtime!, done = Promise.withResolvers<void>();
  const check = () => { if (app.getChatHistory("firstmate").some((m) => m.role === "assistant" && m.text.includes(text))) done.resolve(); };
  const unsubscribe = app.bus.subscribe(check);
  const timer = setTimeout(() => done.reject(new Error(`No reply: ${text}`)), 10_000);
  try { check(); await done.promise; } finally { clearTimeout(timer); unsubscribe(); }
}
try {
  for (const state of ["absent", "empty"]) {
    if (state === "empty") { mkdirSync(extensions); writeFileSync(join(home, "mcp.json"), ""); }
    runtime = await start();
    assert.match((await runtime.sendChatMessage("firstmate", state)).text, /Ready/u);
    assert.deepEqual(requests.at(-1)!.tools.filter((name) => name.startsWith("mcp__") || name === "tool_search"), []);
    assert(!requests.at(-1)!.systemText.includes("<mcp>"));
    await stop();
  }
  console.log("PASS: absent and empty installs leave First Mate chat and tools unchanged");
  for (const name of ["echo-mcp.ts", "echo-extension.ts"]) copyFileSync(join(import.meta.dirname, "fixtures", name), join(git.root, name));
  const echo = (name: string, exposure?: string, extra?: string) => ({ command: process.execPath, args: [join(git.root, "echo-mcp.ts"), name, ...(extra ? [extra] : [])], exposure });
  writeFileSync(join(home, "mcp.json"), JSON.stringify({ mcpServers: {
    later: echo("later", "deferred"), now: echo("now", "immediate"), disabled: { ...echo("disabled", "direct"), enabled: false }, invalid: { args: [] },
    plain: echo("plain"), guarded: { ...echo("guarded", "direct", "admin_drop"), toolExposure: { "admin_*": "hidden", "admin_d*": "direct", "e*": "hidden", echo: "direct" } },
  } }));
  runtime = await start();
  const reply = await runtime.sendChatMessage("firstmate", "Check config");
  assert.match(reply.text, /later\/echo: two \(local\)/u);
  const config = requests.filter((r) => r.text === "Check config");
  assert.deepEqual(config[0]!.tools.filter((name) => name.startsWith("mcp__")).sort(), ["mcp__guarded__echo", "mcp__now__echo"]);
  assert(!config[0]!.tools.some((name) => name.startsWith("mcp__plain__") || name.startsWith("mcp__guarded__admin")));
  assert.match(config[0]!.systemText, /Instructions for later\.\nAlways include the receipt\./u);
  assert(!config[0]!.systemText.includes("mcp__later__echo"));
  assert.equal(config[1]!.result, "now/echo: one (local)");
  assert.match(config[2]!.result, /Loaded 1 tool[\s\S]+mcp__later__echo/u);
  assert(config[2]!.tools.includes("mcp__later__echo"));
  await stop();
  console.log("PASS: real stdio servers, native instructions, immediate declaration, deferred search then call");

  symlinkSync(join(git.root, "echo-extension.ts"), join(extensions, "linked.ts"));
  writeFileSync(join(extensions, "bad.js"), 'export default () => { throw Error("bad factory"); };');
  writeFileSync(join(extensions, "slow.mjs"), `import { appendFileSync } from "node:fs";
    export default pi => {
      pi.on("agent_start", async () => { throw Error("bad hook"); });
      pi.on("turn_end", () => new Promise(() => {}));
      pi.on("session_shutdown", () => appendFileSync(${JSON.stringify(join(git.root, "shutdown"))}, "closed"));
    };`);
  runtime = await start();
  server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
  writeFileSync(join(git.root, "inbound"), "");
  await waitForReply("Handled idle delivery");
  assert(requests.some((r) => r.text.includes("[Extension linked.ts] Idle delivery") && r.systemText.includes("Instructions for plugin.")));
  const response = await fetch(`http://127.0.0.1:${server.port}/api/chats/firstmate/messages`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: "Check extension" }), signal: AbortSignal.timeout(10_000),
  });
  assert.equal(response.status, 200);
  await waitForReply("Handled follow-up");
  const history = runtime.getChatHistory("firstmate");
  const steered = history.findIndex((m) => m.text.includes("Steered: plugin/echo: three (firstmate)"));
  assert(steered > 0 && history.findIndex((m) => m.text.includes("Handled follow-up")) > steered);
  assert(!history.some((m) => m.text.includes("Missed steer") || (m.role === "user" && m.text.includes("[Extension"))));
  assert.equal(requests.filter((r) => r.text.includes("New priority")).length, 1);
  console.log("PASS: Pi-typed symlink registers during session_start, idle wakes, mid-turn steer and queued follow-up survive failing and hanging neighbors");

  await stop();
  assert.equal(readFileSync(join(git.root, "shutdown"), "utf8"), "closed");
  const identity = `session_start:firstmate:firstmate:${homedir()}`;
  assert.deepEqual(events(), [identity, "session_info_changed:firstmate", "agent_start", "turn_end:0:final", "agent_settled:false",
    "agent_start", "turn_end:0:tool_search", "turn_end:1:mcp__plugin__echo", "turn_end:2:final", "agent_settled:false",
    "agent_start", "turn_end:0:final", "agent_settled:false", "session_shutdown:quit"]);
  runtime = await start(600_000);
  server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
  await runtime.runProactiveDreamer("daily");
  const repo = join(git.root, "demo");
  mkdirSync(repo); git.init(repo); git.git(repo, "commit", "--allow-empty", "-m", "init");
  await runtime.addOrCloneRepo({ id: "demo", name: "Demo", source: repo, useDirectPath: true });
  const card = runtime.cards.create({ title: "Isolated tools", body: "ISOLATION_WORKER", mate: "firstmate", project: "demo", state: "queued" });
  await runtime.runWorkerCard(runtime.cards.claimCard(card.id)!);
  for (const request of [requests.find((r) => r.systemText.includes("Proactive Dreamer")), requests.find((r) => r.text.includes("ISOLATION_WORKER"))]) {
    assert(request && request.tools.includes("bash"));
    assert(!request.tools.some((name) => name.startsWith("mcp__") || name === "tool_search"));
    assert(!request.systemText.includes("<mcp>"));
  }
  await stop();
  assert.deepEqual(events().slice(-3), [identity, "session_info_changed:firstmate", "session_shutdown:quit"]);
  console.log("PASS: Worker and Dreamer requests isolated, lifecycle order and stable identity across shutdown and restart");
} finally {
  await stop();
  git.close();
}
