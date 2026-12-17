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
const contract = "https://github.com/reason-machines/reason-network/tree/71dde96c3add4e4156ba2c0bb3c0b6db99b5aaf6/src";
const calls = [
  { name: "list_team", input: {}, expected: /sam\/release@laptop/u },
  { name: "send_message", input: { to: "sam/release@laptop", message: "release" }, expected: /→ sam\/release@laptop: queued\nmessage id msg-1/u },
  { name: "check_inbox", input: {}, expected: /^No messages\.$/u },
  { name: "message_status", input: { ids: ["msg-1"] }, expected: /"status":"accepted"/u },
  { name: "ask_user", input: { question: "Ship the release?" }, expected: /^Sam approved\.$/u },
];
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
        if (round === 1) return fauxAssistantMessage([
          ...calls.map(({ name, input }) => fauxToolCall(prefix + name, input)),
          fauxToolCall(prefix + "send_message", { message: "do not send" }),
          fauxToolCall(prefix + "ask_user", { question: "Ship the release?", about: "missing-message" }),
        ], { stopReason: "toolUse" });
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
  assert.deepEqual(loaded?.tools.filter(name => name.startsWith(prefix)).sort(), calls.map(({ name }) => prefix + name).sort(), `Pi MCP discovery: ${contract}/pi-extension.ts and mcp.rs`);
  for (const { name, expected } of calls) {
    const tool = reply.tools?.find(t => t.name === prefix + name && t.status === "done");
    assert.match(tool?.output ?? "", expected);
  }
  const missingRecipient = reply.tools?.find(t => t.name === prefix + "send_message" && t.status === "error");
  assert.match(missingRecipient?.output ?? "", /\bto\b/u, `send_message requires to: ${contract}/mcp.rs`);
  const invalidApproval = reply.tools?.find(t => t.name === prefix + "ask_user" && t.status === "error");
  assert.equal(invalidApproval?.output, "no message missing-message from a teammate to this session", `Approval result and error: ${contract}/daemon/ask.rs`);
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
