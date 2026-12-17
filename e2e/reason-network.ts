import assert from "node:assert/strict";
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import { createFleetInstance } from "../src/cli.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

const root = mkdtempSync(join(tmpdir(), "fleet-reason-"));
const binary = join(root, "reason-network");
process.env["FLEET_REASON_NETWORK_BIN"] = binary;
const prefix = "mcp__reason_network__";
const names = ["list_team", "send_message", "check_inbox", "message_status", "ask_user"];
const idle = `<reason-message>${"message part ".repeat(120)}reference c-412</reason-message>`;
const requests: { text: string; prompt: string; tools: string[] }[] = [];
const start = () => createFleetInstance({
  fleetHome: join(root, "fleet"), peerDiscovery: () => [], pollIntervalMs: 25, wakeCoalesceMs: 5, minWakeGapMs: 5,
  beforeStart: (inst) => installFauxE2eProviders(inst.router.models, {
    wakeChoice: "ignore",
    scenario(text, round, { messages }) {
      requests.push({ text, prompt: getCurrentSystemPrompt(messages), tools: getCurrentTools(messages).map(t => t.name) });
      if (getCurrentSystemPrompt(messages).includes("You are Fleet's Proactive Dreamer")) return fauxAssistantMessage("Heartbeat complete");
      if (text === "Reach my teammate") {
        if (!round) return fauxAssistantMessage([fauxToolCall("tool_search", { query: "Reason Network" })], { stopReason: "toolUse" });
        if (round === 1) return fauxAssistantMessage(names.map(name => fauxToolCall(prefix + name, name === "send_message" ? { message: "release" } : {})), { stopReason: "toolUse" });
        return fauxAssistantMessage("No steer arrived");
      }
      if (text === "<reason-message>Reply to firstmate: release</reason-message>") return fauxAssistantMessage("Received the release reply mid-turn");
      if (text.includes(idle)) return fauxAssistantMessage("Received the full idle message");
    },
  }),
});
let runtime: Awaited<ReturnType<typeof start>> | undefined;
const stop = async () => {
  await runtime?.stopAtQuietPoint();
  runtime?.cards.close();
  runtime = undefined;
};
try {
  runtime = await start();
  assert.match((await runtime.sendChatMessage("firstmate", "No network installed")).text, /OK/u);
  const absent = requests.find(r => r.text === "No network installed")!;
  assert(!absent.tools.some(name => name === "tool_search" || name.startsWith(prefix)));
  assert(!absent.prompt.includes("Native instructions"));
  await stop();

  copyFileSync(join(import.meta.dirname, "fixtures/reason-network.ts"), binary);
  chmodSync(binary, 0o755);
  runtime = await start();
  for (const role of ["worker", "dreamer"] as const) {
    const tools = runtime.getRegisteredTools(role);
    assert(tools.includes("bash") && !tools.some(name => name === "tool_search" || name.startsWith(prefix)));
  }
  await runtime.runProactiveDreamer();
  const dream = requests.find(r => r.prompt.includes("You are Fleet's Proactive Dreamer"));
  assert(dream && !dream.prompt.includes("Native instructions") && !dream.tools.some(name => name === "tool_search" || name.startsWith(prefix)));
  const reply = await runtime.sendChatMessage("firstmate", "Reach my teammate");
  const [initial, loaded] = requests.filter(r => r.text === "Reach my teammate");
  assert(initial && initial.prompt.includes(`Native instructions for firstmate in ${root}`));
  assert(initial.tools.includes("tool_search") && !initial.tools.some(name => name.startsWith(prefix)));
  assert.deepEqual(loaded?.tools.filter(name => name.startsWith(prefix)).sort(), names.map(name => prefix + name).sort());
  for (const name of names) {
    const tool = reply.tools?.find(t => t.name === prefix + name);
    assert.equal(tool?.output, `firstmate/${name}: ${name === "send_message" ? "release" : "received"}`);
    assert.equal(tool?.status, name === "ask_user" ? "error" : "done");
  }
  assert.match(reply.text, /Received the release reply mid-turn/u);

  const woke = Promise.withResolvers<void>();
  const unsubscribe = runtime.bus.subscribe(({ type, data }) => {
    if (type === "chat.message" && (data.message as { text: string }).text.includes("Received the full idle message")) woke.resolve();
  });
  const timeout = setTimeout(() => woke.reject(Error("Idle Reason message did not wake First Mate")), 15_000);
  writeFileSync(join(root, "poll"), idle);
  try { await woke.promise; } finally { clearTimeout(timeout); unsubscribe(); }
  assert.equal(requests.filter(r => r.text.includes(idle)).length, 1);
  assert.deepEqual(runtime.getChatHistory("firstmate").filter(m => m.role === "user").map(m => m.text), ["No network installed", "Reach my teammate"]);
  assert.deepEqual(runtime.optchat.memory("firstmate").entries.filter(e => e.kind === "user").map(e => e.text), ["No network installed", "Reach my teammate"]);
  await stop();
  const events = readFileSync(join(root, "events"), "utf8").trim().split("\n").map(line => {
    const { agent, session, event } = JSON.parse(line);
    assert.equal(agent, "pi");
    assert.equal(session, "firstmate");
    if (event.startsWith("hook ")) assert.match(event, /^hook pi .* --session firstmate$/u);
    return event as string;
  });
  assert.deepEqual(events.filter(e => !e.includes(" poll ") && !e.includes(" post-tool-use ")), [
    "mcp", "hook pi status --state idle --session firstmate", "status --name firstmate", "hook pi doing --doing Fleet First Mate --session firstmate",
    "hook pi status --state busy --session firstmate", "hook pi status --state idle --session firstmate",
    "hook pi status --state busy --session firstmate", "hook pi status --state idle --session firstmate",
    "mcp closed", "hook pi session-end --session firstmate",
  ]);
  console.log("PASS: absent Reason no-op, native instructions, deferred discovery and five MCP calls, single Pi session, busy steer, full idle wake and shutdown.");
} finally {
  await stop();
  rmSync(root, { recursive: true, force: true });
}
