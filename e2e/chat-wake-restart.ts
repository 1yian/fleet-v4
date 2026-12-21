import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { createFleetInstance } from "../src/cli.ts";
import { ConfigStore } from "../src/config/store.ts";
import type { ChatMessage, LiveStreamState } from "../src/harness/runtime.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { extractUserText, installFauxE2eProviders } from "./fauxModels.ts";

const question = "How is the rollout going?", correction = "Focus on iOS", progress = "Checking the rollout now.", answer = "The iOS rollout is complete.";
const LONG_WAKE_ROUNDS = 40;
const curl = (url: string) => fauxToolCall("bash", { command: `curl -fsS ${url}` });

if (process.argv[2] === "--server") {
  const [home, port, wakeGate, visibleGate, tickUrl, resumed] = process.argv.slice(3) as [string, string, string, string, string, string];
  new ConfigStore(home).update({ piAuthPath: join(home, "no-auth"), piTiersPath: join(home, "no-tiers"), tiers: { orchestrator: { chain: ["google-vertex/gemini-4-neon:medium"] } } });
  const runtime = await createFleetInstance({
    fleetHome: home, peerDiscovery: () => [], dreamEveryNTurns: 0, pollIntervalMs: 25, wakeCoalesceMs: 10, minWakeGapMs: 250,
    beforeStart: (instance) => installFauxE2eProviders(instance.router.models, {
      scenario(text, round, { messages, reasoning }) {
        if (text.startsWith("Fleet inbox") && text.includes("Review release checks")) {
          assert.equal(reasoning, "low", "A resumed background wake stays at low effort");
          if (round < LONG_WAKE_ROUNDS) return fauxAssistantMessage([curl(tickUrl)], { stopReason: "toolUse" });
          return round < LONG_WAKE_ROUNDS + (resumed ? 2 : 1) ? fauxAssistantMessage([curl(wakeGate)], { stopReason: "toolUse" }) : fauxAssistantMessage([fauxToolCall("yield", {})], { stopReason: "toolUse" });
        }
        if (text === correction) {
          assert.equal(reasoning, "medium", "The queued captain turn restores orchestrator effort after restart");
          if (round === 0) return fauxAssistantMessage([fauxText(progress), curl(visibleGate)], { stopReason: "toolUse" });
          const users = messages.filter((m) => m.role === "user").map(extractUserText);
          const followUp = users.slice(users.findLastIndex((t) => t.startsWith("Fleet inbox")) + 1).join("\n");
          const asked = followUp.indexOf(question);
          return fauxAssistantMessage(asked >= 0 && followUp.indexOf(correction) > asked ? answer : "Captain inputs did not arrive in order after the wake.");
        }
      },
    }),
  });
  if (!resumed) runtime.cards.create({ mate: "firstmate", createdBy: "worker:release", title: "Review release checks", body: "Close after verification." });
  const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: Number(port) });
  console.log(`LISTENING ${server.port}`);
} else {
  const home = mkdtempSync(join(tmpdir(), "fleet-chat-wake-restart-"));
  type Signal = ReturnType<typeof Promise.withResolvers<void>>;
  const gates = new Map<string, { entered: Signal; release: Signal }>();
  const gateServer = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 45, async fetch(req) {
    const name = new URL(req.url).pathname.slice(1), gate = gates.get(name);
    if (name === "tick") return new Response("tick");
    if (!gate) return new Response(null, { status: 404 });
    gate.entered.resolve();
    await gate.release.promise;
    return new Response("released");
  } });
  const gate = (name: string) => {
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    gates.set(name, { entered, release });
    const wait = async () => {
      const timeout = setTimeout(() => entered.reject(new Error(`Timed out waiting for ${name}`)), 20_000);
      try { await entered.promise; } finally { clearTimeout(timeout); }
    };
    return { wait, release: release.resolve, url: `${gateServer.url.href}${name}` };
  };
  const spawn = (port: number, wakeGate: string, visibleGate: string, resumed: boolean) => Bun.spawn([process.execPath, import.meta.path, "--server", home, String(port), wakeGate, visibleGate, `${gateServer.url.href}tick`, resumed ? "1" : ""], { stdout: "pipe", stderr: "inherit" });
  const wake = gate("wake"), restartedWake = gate("wake-restarted"), visible = gate("visible");
  let fleet = spawn(0, wake.url, visible.url, false);
  const listening = async () => {
    const reader = fleet.stdout.getReader();
    let output = "";
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) throw new Error("Fleet exited before listening");
        output += new TextDecoder().decode(value);
        const port = output.match(/LISTENING (\d+)/u)?.[1];
        if (port) return Number(port);
      }
    } finally { reader.releaseLock(); }
  };
  try {
    const port = await listening(), chatUrl = `http://127.0.0.1:${port}/api/chats/firstmate`;
    const read = async () => (await (await fetch(chatUrl)).json()) as { messages: ChatMessage[]; stream: LiveStreamState };
    const post = async (text: string, whenBusy: "steer" | "followUp") => ((await (await fetch(`${chatUrl}/messages`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text, whenBusy, clientId: crypto.randomUUID().replaceAll("-", "") }) })).json()) as { message: ChatMessage }).message;
    const until = async (check: () => Promise<boolean>, label: string) => {
      for (let i = 0; i < 400; i++) { if (await check()) return; await Bun.sleep(50); }
      throw new Error(`Timed out waiting for ${label}`);
    };
    await wake.wait();
    const queued = await post(question, "steer");
    assert.equal(queued.delivery, "followUp", "A message sent during a live wake queues behind it");
    const running = (await read()).stream;
    assert.equal(running.busy, true);
    const wakeId = (await read()).messages.find((m) => m.fleetWake?.status === "pending")?.id;
    assert(wakeId, "The live wake has a durable pending row");
    assert.equal(running.wakeId, wakeId);
    assert.equal(running.activeTools.at(-1)?.input, `curl -fsS ${wake.url}`);
    assert.equal(running.input, undefined, "The queued captain message does not own the wake");
    const api = `http://127.0.0.1:${port}/api`;
    const mode = async () => ((await (await fetch(`${api}/bootstrap`)).json()) as { presence: { mode: string } }).presence.mode;
    assert((await fetch(`${api}/presence`, { method: "POST", body: JSON.stringify({ action: "afk" }) })).ok);
    fleet.kill("SIGKILL");
    await fleet.exited;

    fleet = spawn(port, restartedWake.url, visible.url, true);
    assert.equal(await listening(), port);
    await restartedWake.wait();
    assert.equal(await mode(), "manual", "Replaying a queued captain message must not clear manual AFK");
    let state = await read();
    assert.equal(state.stream.busy, true, "The resumed wake streams while the queued captain message waits");
    assert.equal(state.stream.activeTools.at(-1)?.input, `curl -fsS ${restartedWake.url}`);
    assert.equal(state.stream.input, undefined, "The resumed wake is not the captain reply");
    assert.equal(state.messages.find((m) => m.text === question)?.delivery, "followUp");
    const corrected = await post(correction, "steer");
    assert.equal(await mode(), "active");
    assert.equal(corrected.delivery, "followUp", "A second captain message cannot steer the resumed wake");
    state = await read();
    assert.equal(state.stream.wakeId, wakeId, "The resumed wake keeps its identity");

    restartedWake.release();
    await visible.wait();
    state = await read();
    assert.equal(state.stream.busy, true);
    assert.equal(state.stream.wakeId, undefined);
    assert.equal(state.stream.input, corrected.clientId, "The captain turn belongs to the latest queued input");
    assert.equal(state.stream.partialText.includes(progress) || JSON.stringify(state.stream).includes(progress), true, "The captain turn streams visibly");
    assert.deepEqual(state.stream.activeTools.map((tool) => tool.name), ["bash"], "Only the captain turn's tool is visible");
    assert(!JSON.stringify(state.stream).includes(restartedWake.url), "No wake trace in the captain turn");
    assert.equal(state.messages.find((m) => m.text === question)?.delivery, undefined, "The captain message is delivered once its own run starts");
    visible.release();
    await until(async () => { const { messages, stream } = await read(); return !stream.busy && messages.some((m) => m.role === "assistant" && m.text.includes(answer)); }, "the captain reply");
    const { messages } = await read();
    assert(!messages.filter((m) => !m.fleetWake).some((m) => [restartedWake.url, wake.url, `${gateServer.url.href}tick`].some((url) => JSON.stringify(m).includes(url))), "No wake activity leaks into visible chat");
    assert.deepEqual(messages.filter((m) => m.role === "user" && !m.fleetWake).map((m) => m.text), [question, correction]);
    console.log("PASS: A captain message queued before a restart stays isolated from the resumed wake and follows up after it.");
  } finally {
    fleet.kill();
    await fleet.exited;
    for (const { release } of gates.values()) release.resolve();
    gateServer.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}
