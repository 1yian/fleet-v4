import { posix } from "node:path";
import { agent, PROTOCOL_VERSION, RequestError, type AgentContext, type SessionConfigOption } from "@agentclientprotocol/sdk";
import { BACKGROUND_CONTEXT as background } from "@earendil-works/chord/context";
import { AssistantEntry, createRegistry, defineExtension, defineTool, GenerationTask, Harness, hook, section } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import { reviewTiers, type ModelRouter } from "../router/modelRouter.ts";

type Tier = typeof reviewTiers[number];
interface Gate {
  client: AgentContext;
  sessionId: string;
  cwd: string;
  scrub: (text: string) => string;
  signal: AbortSignal;
}

function gateTools({ client, sessionId, cwd, scrub, signal }: Gate) {
  const output = (text: string, isError = false) => ({ output: [{ type: "text" as const, text: scrub(text) }], isError });
  const options = { cancellationSignal: signal, stopWaitingOnCancel: true };
  return [
    defineTool({
      name: "read", description: "Read a text file in the gate checkout. Offset is a 1-based line number.",
      parameters: obj({ path: str(), offset: opt(num()), limit: opt(num()) }), replay: "safe",
      execute: async ({ path, offset, limit }) => {
        const result = await client.request("fs/read_text_file", { sessionId, path: posix.resolve(cwd, path), line: offset, limit: limit ?? 2000 }, options);
        return output(result.content);
      },
    }),
    defineTool({
      name: "write", description: "Write a complete text file in the gate checkout. For targeted edits use bash.",
      parameters: obj({ path: str(), content: str() }),
      execute: async ({ path, content }) => {
        await client.request("fs/write_text_file", { sessionId, path: posix.resolve(cwd, path), content }, options);
        return output("Written");
      },
    }),
    defineTool({
      name: "bash", description: "Run a non-interactive command in the no-mistakes worktree. Returns exit code and the last 50 KiB of output.",
      parameters: obj({ command: str() }),
      execute: async ({ command }, _api, context) => {
        const terminal = await client.createTerminal({ sessionId, cwd, command: "/bin/bash", args: ["-c", command], outputByteLimit: 50 * 1024 }, options);
        const abort = context.abortSignal ? AbortSignal.any([signal, context.abortSignal]) : signal;
        const kill = () => { void terminal.kill().catch(() => {}); };
        abort.addEventListener("abort", kill, { once: true });
        try {
          abort.throwIfAborted();
          const exit = await terminal.waitForExit();
          const result = await terminal.currentOutput();
          return output(`Exit ${exit.exitCode ?? exit.signal}${result.truncated ? " (truncated)" : ""}\n${result.output}`, exit.exitCode !== 0);
        } finally {
          abort.removeEventListener("abort", kill);
          await terminal.release();
        }
      },
    }),
  ];
}

async function runGate(router: ModelRouter, gate: Gate, tier: Tier, prompt: string) {
  const { client, sessionId, cwd, scrub, signal } = gate;
  const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const ext = defineExtension({
    name: "no-mistakes",
    sections: [section("role", () => `You are the no-mistakes ${tier === "reviewer" ? "reviewer" : "fixer"}. Work in the gate checkout ${cwd}. Follow the supplied prompt and final output contract. Do not act as a Fleet operator or start another review.`)],
    tools: gateTools(gate),
    hooks: [hook(GenerationTask, {
      afterResponse: (message) => {
        const u = message.usage;
        usage.inputTokens += u.input; usage.outputTokens += u.output;
        usage.cacheReadTokens += u.cacheRead; usage.cacheWriteTokens += u.cacheWrite;
        router.recordUsage(message.provider, { inputTokens: u.input, outputTokens: u.output, cacheReadTokens: u.cacheRead, costUsd: u.cost.total }, tier);
      },
    })],
  });
  const registry = createRegistry();
  registry.install(ext);
  const harness = await Harness.open(new MemoryStorage(), { models: router.models, registry, settings: { afterFailedRun: "continue", stream: { timeoutMs: 120_000 } } }, background);
  harness.resume();
  try {
    const tried = new Set<string>();
    let conv;
    while (!signal.aborted) {
      const route = await router.resolve(tier, { excludeModels: tried });
      if (!route) throw new RequestError(-32000, `No available Fleet account for tier/${tier}. Check the tier and connected accounts.`);
      tried.add(`${route.provider}/${route.modelId}`);
      const config = { cwd, model: { provider: route.provider, modelId: route.modelId }, thinkingLevel: route.thinkingLevel, extensions: [ext] };
      if (!conv) conv = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: config }, background);
      else await conv.configure(config, background);
      signal.throwIfAborted();
      const input = await conv.submit({ type: "input", content: tried.size === 1 ? scrub(prompt) : "Continue the same task after model failover. Preserve completed work and the original output contract." }, background);
      const conversation = conv;
      const abort = () => { void conversation.abort(background).catch(() => {}); };
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      const settled = await input.wait(background).finally(() => signal.removeEventListener("abort", abort));
      if (settled.status === "unanswered" && (settled.reason === "model_error" || settled.reason === "run_failed")) continue;
      if (settled.status !== "done" || settled.type !== "input") throw new Error("Review interrupted");
      const message = (await conv.commit((tx) => tx.entry(AssistantEntry, settled.answer), background))?.model?.[0];
      if (message?.role !== "assistant" || message.stopReason !== "stop") throw new Error("Review returned no final answer");
      const text = message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("");
      if (!text.trim()) throw new Error("Empty review");
      signal.throwIfAborted();
      const size = router.models.getModel(route.provider, route.modelId)!.contextWindow;
      await client.notify("session/update", { sessionId, update: { sessionUpdate: "usage_update", used: message.usage.input, size, _meta: { usage } } });
      await client.notify("session/update", { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: scrub(text) } } });
      return;
    }
  } finally { await harness.close(background); }
}

export function reviewAgent(router: ModelRouter, scrub: Gate["scrub"]) {
  const sessionId = crypto.randomUUID(), cancel = new AbortController();
  let cwd = "", tier: Tier = "reviewer", started = false;
  const configOptions = (): SessionConfigOption[] => [{
    id: "model", name: "Fleet tier", category: "model", type: "select", currentValue: `tier/${tier}`,
    options: reviewTiers.map((name) => ({ value: `tier/${name}`, name })),
  }];
  return agent()
    .onRequest("initialize", ({ params }) => {
      const caps = params.clientCapabilities;
      if (!caps?.terminal || !caps.fs?.readTextFile || !caps.fs.writeTextFile) throw RequestError.invalidParams(undefined, "Fleet review requires ACP filesystem and terminal support");
      return { protocolVersion: PROTOCOL_VERSION, agentCapabilities: {}, authMethods: [] };
    })
    .onRequest("session/new", ({ params }) => {
      if (cwd || !posix.isAbsolute(params.cwd)) throw RequestError.invalidParams();
      cwd = params.cwd;
      return { sessionId, configOptions: configOptions() };
    })
    .onRequest("session/set_config_option", ({ params }) => {
      const selected = reviewTiers.find((name) => params.value === `tier/${name}`);
      if (params.sessionId !== sessionId || started || params.configId !== "model" || !selected) throw RequestError.invalidParams();
      tier = selected;
      return { configOptions: configOptions() };
    })
    .onNotification("session/cancel", ({ params }) => { if (params.sessionId === sessionId) cancel.abort(); })
    .onRequest("session/prompt", async ({ client, params, signal }) => {
      const prompt = params.prompt.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
      if (!cwd || params.sessionId !== sessionId || started || !prompt.trim()) throw RequestError.invalidParams();
      started = true;
      const active = AbortSignal.any([signal, cancel.signal]);
      try { await runGate(router, { client, sessionId, cwd, scrub, signal: active }, tier, prompt); }
      catch (error) {
        if (!active.aborted) throw error instanceof RequestError ? error : RequestError.internalError(undefined, "Fleet review failed");
      }
      return { stopReason: active.aborted ? "cancelled" : "end_turn" };
    });
}
