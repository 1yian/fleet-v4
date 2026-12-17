import assert from "node:assert/strict";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxToolCall, getCurrentSystemPrompt, getCurrentTools, type JsonObject, type Tool } from "@earendil-works/pi-ai";
import { Harness } from "@earendil-works/pi-durable";
import { createFleetInstance } from "../src/cli.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

if (!process.argv[2]) {
  const root = mkdtempSync(join(tmpdir(), "fleet-reason-"));
  try {
    const result = Bun.spawnSync([process.execPath, import.meta.path, root], {
      env: { ...process.env, HOME: join(root, "home"), USERPROFILE: join(root, "home") }, stdout: "inherit", stderr: "inherit",
    });
    process.exitCode = result.exitCode;
  } finally { rmSync(root, { recursive: true, force: true }); }
  process.exit(process.exitCode);
}
const root = process.argv[2];
const home = join(root, "home"), fleetHome = join(home, ".fleet-v4"), alternate = join(root, "alternate"), eventLog = join(home, "events");
const standardBin = join(home, ".local", "bin", "reason-network");
mkdirSync(home, { recursive: true });
process.env["FLEET_HOME"] = fleetHome;
delete process.env["FLEET_REASON_NETWORK_BIN"];
delete process.env["REASON_NETWORK_BIN_DIR"];
const install = (binary: string) => {
  mkdirSync(dirname(binary), { recursive: true });
  copyFileSync(join(import.meta.dirname, "fixtures/reason-network.ts"), binary);
  chmodSync(binary, 0o755);
};
const events = () => readFileSync(eventLog, "utf8").trim().split("\n").map(line => JSON.parse(line) as { agent: string; session: string; event: string; binary: string });
const prefix = "mcp__reason_network__";
const contract = "https://github.com/reason-machines/reason-network/tree/71dde96c3add4e4156ba2c0bb3c0b6db99b5aaf6/src";
const calls: { name: string; required: string[]; input: JsonObject; expected: RegExp }[] = [
  { name: "list_team", required: [], input: {}, expected: /sam\/release@laptop/u },
  { name: "send_message", required: ["message", "to"], input: { to: "sam/release@laptop", message: "release" }, expected: /→ sam\/release@laptop: queued\nmessage id msg-1/u },
  { name: "check_inbox", required: [], input: {}, expected: /^No messages\.$/u },
  { name: "message_status", required: ["ids"], input: { ids: ["missing-receipt"] }, expected: /^\[\{"id":"missing-receipt","stage":"unknown"\}\]$/u },
  { name: "ask_user", required: ["question"], input: { question: "Ship the release?" }, expected: /^Sam approved\.$/u },
];
const idle = `<reason-message>${"message part ".repeat(120)}reference c-412</reason-message>`;
const unplaced = "<reason-message>Reply to firstmate: unplaced release</reason-message>";
const failRound = "Reached the tool-round limit";
const requests: { text: string; prompt: string; tools: Tool[] }[] = [];
let durable: Harness | undefined;
const start = (dir = fleetHome) => createFleetInstance({
  fleetHome: dir, peerDiscovery: () => [], pollIntervalMs: 25, wakeCoalesceMs: 5, minWakeGapMs: 5,
  beforeStart: (inst) => installFauxE2eProviders(inst.router.models, {
    wakeChoice: "ignore",
    async *textChunks(text) {
      if (text === failRound) {
        assert(durable);
        const { submissions } = await durable.inspect(BACKGROUND_CONTEXT);
        const active = submissions.find(s => s.status === "placed");
        assert(active);
        const conv = await durable.conversation(active.conversationId, BACKGROUND_CONTEXT);
        assert(conv);
        await conv.configure({ maxTurns: 2 }, BACKGROUND_CONTEXT);
      }
      yield text;
    },
    scenario(text, round, { messages }) {
      requests.push({ text, prompt: getCurrentSystemPrompt(messages), tools: getCurrentTools(messages) });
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
      if (text === "Exercise failure before placement") {
        if (!round) return fauxAssistantMessage([fauxToolCall("tool_search", { query: "Reason Network" })], { stopReason: "toolUse" });
        if (round === 1) return fauxAssistantMessage([
          fauxText(failRound), fauxToolCall(prefix + "send_message", { to: "sam/release@laptop", message: "unplaced release" }),
        ], { stopReason: "toolUse" });
      }
      if (text.includes(unplaced)) return fauxAssistantMessage("Received the unplaced reply through a wake");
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
  assert(!absent.tools.some(({ name }) => name === "tool_search" || name.startsWith(prefix)));
  assert(!absent.prompt.includes("Native instructions"));
  await stop();

  install(standardBin);
  runtime = await start(alternate);
  assert(!runtime.getRegisteredTools().includes("tool_search"));
  await stop();

  const managedBin = join(home, ".reason", "bin", "reason-network");
  const customBin = join(home, "custom", "reason-network"), override = join(home, "override", "reason-network");
  install(managedBin);
  install(customBin);
  install(override);
  process.env["REASON_NETWORK_BIN_DIR"] = dirname(customBin);
  process.env["FLEET_REASON_NETWORK_BIN"] = override;
  runtime = await start(alternate);
  await stop();
  assert.equal(events()[0]?.binary, override);
  delete process.env["FLEET_REASON_NETWORK_BIN"];
  rmSync(eventLog);
  runtime = await start();
  await stop();
  assert.equal(events()[0]?.binary, customBin);
  delete process.env["REASON_NETWORK_BIN_DIR"];
  rmSync(eventLog);
  runtime = await start();
  await stop();
  assert.equal(events()[0]?.binary, managedBin);
  rmSync(managedBin);
  rmSync(eventLog);

  const open = Harness.open;
  Harness.open = async (storage, options, context) => durable = await open(storage, { ...options, settings: { ...options?.settings, afterFailedRun: "withdraw" } }, context);
  try { runtime = await start(); } finally { Harness.open = open; }
  for (const role of ["worker", "dreamer"] as const) {
    const tools = runtime.getRegisteredTools(role);
    assert(tools.includes("bash") && !tools.some(name => name === "tool_search" || name.startsWith(prefix)));
  }
  await runtime.runProactiveDreamer();
  const dream = requests.find(r => r.prompt.includes("You are Fleet's Proactive Dreamer"));
  assert(dream && !dream.prompt.includes("Native instructions") && !dream.tools.some(({ name }) => name === "tool_search" || name.startsWith(prefix)));
  const reply = await runtime.sendChatMessage("firstmate", "Reach my teammate");
  const [initial, loaded] = requests.filter(r => r.text === "Reach my teammate");
  assert(initial && initial.prompt.includes(`Native instructions for firstmate in ${home}`));
  assert(initial.tools.some(({ name }) => name === "tool_search") && !initial.tools.some(({ name }) => name.startsWith(prefix)));
  const discovered = loaded?.tools.filter(({ name }) => name.startsWith(prefix));
  assert.deepEqual(discovered?.map(({ name }) => name).sort(), calls.map(({ name }) => prefix + name).sort(), `Pi MCP discovery: ${contract}/pi-extension.ts and mcp.rs`);
  for (const { name, required, expected } of calls) {
    const schema = discovered?.find(t => t.name === prefix + name)?.parameters as { type: string; required?: string[] } | undefined;
    assert.equal(schema?.type, "object");
    assert.deepEqual([...(schema?.required ?? [])].sort(), required, `Native ${name} schema: ${contract}/mcp.rs`);
    const tool = reply.tools?.find(t => t.name === prefix + name && t.status === "done");
    assert.match(tool?.output ?? "", expected);
  }
  const missingRecipient = reply.tools?.find(t => t.name === prefix + "send_message" && t.status === "error");
  assert.match(missingRecipient?.output ?? "", /\bto\b/u, `send_message requires to: ${contract}/mcp.rs`);
  const invalidApproval = reply.tools?.find(t => t.name === prefix + "ask_user" && t.status === "error");
  assert.equal(invalidApproval?.output, "no message missing-message from a teammate to this session", `Approval result and error: ${contract}/daemon/ask.rs`);
  assert.match(reply.text, /Received the release reply mid-turn/u);

  const awaitReply = async (expected: string, trigger: () => unknown) => {
    const woke = Promise.withResolvers<void>();
    const unsubscribe = runtime!.bus.subscribe(({ type, data }) => {
      if (type === "chat.message" && (data.message as { text: string }).text.includes(expected)) woke.resolve();
    });
    const timeout = setTimeout(() => woke.reject(Error(`No reply: ${expected}`)), 15_000);
    try { await Promise.all([woke.promise, Promise.resolve().then(trigger)]); } finally { clearTimeout(timeout); unsubscribe(); }
  };
  await awaitReply("Received the unplaced reply through a wake", async () => {
    const failed = await runtime!.sendChatMessage("firstmate", "Exercise failure before placement");
    assert.match(failed.text, /turn_limit/u);
  });
  const deliveries = requests.filter(r => r.text.includes(unplaced));
  assert.equal(deliveries.length, 1);
  assert.match(deliveries[0]!.text, /^Fleet inbox for firstmate/u);
  await awaitReply("Received the full idle message", () => writeFileSync(join(home, "poll"), idle));
  assert.equal(requests.filter(r => r.text.includes(idle)).length, 1);
  const captainInputs = ["No network installed", "Reach my teammate", "Exercise failure before placement"];
  assert.deepEqual(runtime.getChatHistory("firstmate").filter(m => m.role === "user").map(m => m.text), captainInputs);
  assert.deepEqual(runtime.optchat.memory("firstmate").entries.filter(e => e.kind === "user").map(e => e.text), captainInputs);
  await stop();
  const lifecycle = events().map(({ agent, session, event, binary }) => {
    assert.equal(binary, standardBin);
    assert.equal(agent, "pi");
    assert.equal(session, "firstmate");
    if (event.startsWith("hook ")) assert.match(event, /^hook pi .* --session firstmate$/u);
    return event as string;
  });
  assert.deepEqual(lifecycle.filter(e => !e.includes(" poll ") && !e.includes(" post-tool-use ")), [
    "mcp", "hook pi status --state idle --session firstmate", "hook pi doing --doing Fleet First Mate --session firstmate",
    ...Array.from({ length: 4 }, () => ["hook pi status --state busy --session firstmate", "hook pi status --state idle --session firstmate"]).flat(),
    "mcp closed", "hook pi session-end --session firstmate",
  ]);
  console.log("PASS: isolated native discovery, Pi MCP contract, busy steer, failed-steer wake, full idle wake and shutdown.");
} finally {
  await stop();
}
