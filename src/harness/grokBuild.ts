import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import { contentText, createAssistantMessageEventStream, type AssistantMessage, type Model, type Models, type Context } from "@earendil-works/pi-ai";
import { z } from "zod";
import { dependencies } from "../../package.json";
import type { HostConfig } from "../config/schema.ts";
import { GROK_BUILD } from "../router/grokBuild.ts";
import type { GrokRequest } from "../runner/grokAgent.ts";
import { buildHostShellInvocation, resolveRemotePathExpr, shellQuote } from "../runner/hosts.ts";

const tool = z.object({ type: z.literal("tool"), id: z.string(), name: z.string(), status: z.enum(["running", "completed", "error"]) });
const event = z.discriminatedUnion("type", [
  tool,
  z.object({ type: z.literal("ready") }),
  z.object({ type: z.literal("agent"), id: z.string().min(1) }),
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("result"), status: z.literal("finished"), text: z.string().optional(), usage: z.object({
    inputTokens: z.number(), outputTokens: z.number(), cacheReadTokens: z.number(), cacheWriteTokens: z.number(), totalTokens: z.number(),
  }).optional() }),
]);

export interface GrokBinding {
  host: HostConfig;
  env: Record<string, string>;
  authorize: () => Promise<Omit<GrokRequest, "prompt">>;
  remember: (agentId: string) => void;
  progress: (activity?: z.infer<typeof tool>) => void;
  scrub: (text: string) => string;
}

const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const grokModel = (id: string): Model<string> => ({
  provider: GROK_BUILD, id, name: id, api: GROK_BUILD, baseUrl: "https://api.cursor.com", input: ["text"], reasoning: false,
  contextWindow: Number.MAX_SAFE_INTEGER, maxTokens: Number.MAX_SAFE_INTEGER, cost,
});

function agentInvocation({ host, env }: GrokBinding) {
  const runner = new URL("../runner/grokAgent.ts", import.meta.url);
  if (!host.sshTarget) return { argv: [Bun.which("bun", { PATH: process.env.PATH }) ?? process.execPath, "--no-env-file", Bun.fileURLToPath(runner)], env, stdin: undefined };
  const source = readFileSync(runner, "utf8").replace('"@cursor/sdk"', `"@cursor/sdk@${dependencies["@cursor/sdk"]}"`);
  const command = `cd "$HOME" && export PATH=${resolveRemotePathExpr(host.fleetHome)}/shims/worker:"$HOME/.bun/bin:$HOME/.local/bin:$PATH" && exec bun --no-env-file -e ${shellQuote(source)}`;
  return buildHostShellInvocation(host, command, { env });
}

async function runLocalAgent(binding: GrokBinding, prompt: string, signal: AbortSignal, write: (text: string) => void) {
  const { argv, stdin, env } = agentInvocation(binding);
  signal.throwIfAborted();
  const proc = spawn(argv[0]!, argv.slice(1), { env, stdio: ["pipe", "pipe", "ignore"] });
  const exited = new Promise<number | null>(resolve => {
    proc.once("error", () => resolve(null));
    proc.once("close", resolve);
  });
  const lines = createInterface({ input: proc.stdout });
  let kill: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    if (kill) return;
    kill = setTimeout(() => proc.kill(), 8000);
    proc.stdin.end();
  };
  proc.stdin.on("error", cancel);
  if (stdin) proc.stdin.write(stdin);
  signal.addEventListener("abort", cancel, { once: true });
  const timeout = setTimeout(cancel, 90_000);
  const heartbeat = setInterval(() => {
    try { binding.progress(); } catch { cancel(); }
  }, 10_000);
  let request: GrokRequest | undefined, result: Extract<z.infer<typeof event>, { type: "result" }> | undefined, lastText = "";
  try {
    for await (const line of lines) {
      if (kill || !line.startsWith("fleet:")) continue;
      const msg = event.parse(JSON.parse(line.slice(6)));
      if (msg.type === "ready" && !request) {
        const allowed = await Promise.race([binding.authorize(), exited.then(() => null)]);
        if (kill || !allowed) break;
        request = { ...allowed, prompt };
        clearTimeout(timeout);
        proc.stdin.write(`${JSON.stringify(request)}\n`);
      } else if (request) {
        const scrub = (text: string) => binding.scrub(text.replaceAll(request!.apiKey, "[redacted]"));
        if (msg.type === "agent") binding.remember(msg.id);
        if (msg.type === "tool") binding.progress({ ...msg, name: scrub(msg.name) });
        if (msg.type === "text") { write(scrub(msg.text)); lastText = msg.text; }
        if (msg.type === "result") {
          if (msg.text && msg.text !== lastText) write(scrub(msg.text));
          result = msg;
        }
      }
    }
    if (await exited !== 0 || !result) throw Error("Grok Build did not finish");
    return result.usage;
  } finally {
    signal.removeEventListener("abort", cancel);
    clearInterval(heartbeat);
    clearTimeout(timeout);
    cancel();
    await exited;
    clearTimeout(kill);
  }
}

export function withGrokBuild(models: Models, bind: (session: string, model: string) => GrokBinding): Models {
  const views: Pick<Models, "getModel" | "streamSimple"> = {
    getModel: (provider, id) => provider === GROK_BUILD ? grokModel(id) : models.getModel(provider, id),
    streamSimple: (model, ctx, opts) => {
      if (model.provider !== GROK_BUILD) return models.streamSimple(model, ctx, opts);
      if (!opts?.sessionId || !opts.signal) throw Error("Grok Build requires an active worker");
      return stream(bind(opts.sessionId, model.id), model.id, ctx, opts.signal);
    },
  };
  return Object.assign(Object.create(models), views);
}

function stream(binding: GrokBinding, model: string, context: Context, signal: AbortSignal) {
  const events = createAssistantMessageEventStream();
  const partial: AssistantMessage = {
    role: "assistant", model, api: GROK_BUILD, provider: GROK_BUILD, timestamp: Date.now(), content: [], stopReason: "stop",
    usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } },
  };
  const users = context.messages.slice(context.messages.findLastIndex(m => m.role === "assistant") + 1).filter(m => m.role === "user");
  const prompt = users.map(m => contentText(m.content)).join("\n\n");
  events.push({ type: "start", partial });
  const addText = (text: string) => {
    const contentIndex = partial.content.length;
    const block = { type: "text" as const, text: "" };
    partial.content.push(block);
    events.push({ type: "text_start", contentIndex, partial });
    block.text = text;
    events.push({ type: "text_delta", contentIndex, delta: text, partial });
    events.push({ type: "text_end", contentIndex, content: text, partial });
  };
  void runLocalAgent(binding, prompt || "Continue the interrupted card from the latest checkpoint.", signal, addText).then(usage => {
    if (usage) Object.assign(partial.usage, { input: usage.inputTokens, output: usage.outputTokens, cacheRead: usage.cacheReadTokens, cacheWrite: usage.cacheWriteTokens, totalTokens: usage.totalTokens });
    events.push({ type: "done", reason: "stop", message: partial });
  }, () => {
    partial.stopReason = signal.aborted ? "aborted" : "error";
    partial.errorMessage = signal.aborted ? "Grok Build stopped" : "Grok Build failed. Check the worker machine and the project's sign-in and team model in Settings > Models.";
    events.push({ type: "error", reason: partial.stopReason, error: partial });
  });
  return events;
}
