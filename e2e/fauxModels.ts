import {
  createAssistantMessageEventStream, createProvider, fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall, getSystemMessageText,
  type Api, type AssistantMessage, type AssistantMessageEventStream, type ClassifierModel, type Message, type Model, type MutableModels, type SimpleStreamOptions, type TranscriptContext,
} from "@earendil-works/pi-ai";

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
export const extractUserText = (msg?: Message) => {
  if (!msg || msg.role !== "user") return "";
  if (typeof msg.content === "string") return msg.content;
  const blocks = msg.content.flatMap((b) => b.type === "text" ? [b.text] : []);
  return (blocks.length > 1 && blocks[0]?.startsWith("Fleet snapshot UTC ") ? blocks.slice(1) : blocks).join("\n");
};
type Scenario = (userText: string, toolResults: number, context: { systemText: string; lastToolResult: string; provider: string; messages: readonly Message[]; reasoning?: string; signal?: AbortSignal }) => AssistantMessage | undefined;
export const isMultiplyTask = (userText: string) => /^Card #\d+: Add multiply helper with test\n/u.test(userText);

function decideAssistantMessage(context: TranscriptContext, model: Model<Api>, workerCommit: string, scenario?: Scenario): AssistantMessage {
  const sysText = context.messages.filter((m) => m.role === "system").map(getSystemMessageText).join("\n");
  const lastUserIdx = context.messages.findLastIndex((m) => m.role === "user");
  const userText = extractUserText(lastUserIdx >= 0 ? context.messages[lastUserIdx] : undefined);
  const toolResults = lastUserIdx >= 0 ? context.messages.slice(lastUserIdx + 1).filter((m) => m.role === "toolResult").length : 0;
  const lastToolResult = context.messages.findLast((m) => m.role === "toolResult")?.content.map((b) => (b.type === "text" ? b.text : "")).join("\n") ?? "";
  let msg = scenario?.(userText, toolResults, { systemText: sysText, lastToolResult, provider: model.provider, messages: context.messages });
  if (!msg) {
    if (sysText.includes("Proactive Dreamer") || userText.includes("Proactive Dreamer")) {
      msg = toolResults === 0
        ? fauxAssistantMessage([fauxToolCall("bash", { command: "fleet-dreamer status" })], { stopReason: "toolUse" })
        : fauxAssistantMessage("# Heartbeat Checkpoint\n\n## What I Checked and What Is Next\n- Checked Fleet board via fleet-dreamer status; no urgent escalations.");
    } else if (userText.includes("Check Fleet status by running")) {
      const openui = `root = Col([Title("Fleet Overview", "md"), Row([Badge("1 online"), Badge("1 ready")]), Markdown("Fleet is healthy with the demo machine online and Demo App cloned cleanly.")])`;
      msg = toolResults === 0
        ? fauxAssistantMessage([fauxThinking("Checking live Fleet status and rendering overview metrics tiles."), fauxToolCall("bash", { command: "fleet status" })], { stopReason: "toolUse" })
        : fauxAssistantMessage(openui);
    } else if (userText.includes("Call the codemode tool once")) {
      msg = toolResults === 0
        ? fauxAssistantMessage([fauxToolCall("codemode", { code: 'const r = await tools.bash({ command: "fleet card list" }); return { exitCode: r.exitCode, len: r.output.length };' })], { stopReason: "toolUse" })
        : fauxAssistantMessage("Executed codemode bash call for fleet card list with exit code 0.");
    } else if (userText.includes("Fleet inbox for firstmate") || userText.includes("Background board update for firstmate")) {
      msg = userText.includes("Routine housekeeping") ? fauxAssistantMessage([fauxToolCall("yield", {})], { stopReason: "toolUse" }) : fauxAssistantMessage("Acknowledged wake notification and reviewed open cards.");
    } else if (isMultiplyTask(userText)) {
      if (toolResults === 0) {
        msg = fauxAssistantMessage([
          fauxThinking("Adding multiply helper and test in the worktree."),
          fauxToolCall("write", { path: "src/math.ts", content: "export function add(a: number, b: number): number {\n  return a + b;\n}\n\nexport function multiply(a: number, b: number): number {\n  return a * b;\n}\n" }),
          fauxToolCall("write", { path: "src/math.test.ts", content: 'import { expect, test } from "bun:test";\nimport { add, multiply } from "./math.ts";\ntest("add works", () => {\n  expect(add(2, 3)).toBe(5);\n});\ntest("multiply works", () => {\n  expect(multiply(3, 4)).toBe(12);\n});\n' }),
        ], { stopReason: "toolUse" });
      } else if (toolResults <= 2) {
        msg = fauxAssistantMessage([fauxToolCall("bash", { command: `bun test && ${workerCommit} && fleet-worker report --status in-review --summary "Tests passed; landing to main" && managed="$(git rev-parse --git-common-dir)/.." && git -C "$managed" merge --ff-only "$(git rev-parse HEAD)" && echo 'Multiply verification and merge completed'` })], { stopReason: "toolUse" });
      } else if (!lastToolResult.includes("Multiply verification and merge completed")) {
        msg = fauxAssistantMessage(`Multiply verification or merge failed: ${lastToolResult}`);
      } else {
        msg = fauxAssistantMessage([fauxToolCall("bash", { command: 'fleet-worker report --status merged --summary "Added multiply, tested, and merged to main" --commit "$(git rev-parse HEAD)" --evidence "bun test passed"' })], { stopReason: "toolUse" });
      }
    } else if (userText.includes("OAuth token rotation")) {
      let ids: string[] = [];
      try {
        const p = JSON.parse(userText) as { cards?: Array<{ id?: string; title?: string }>; ungrouped_cards?: Array<{ id?: string; title?: string }> };
        ids = (p.cards ?? p.ungrouped_cards ?? []).filter((c) => (c.title ?? "").toLowerCase().includes("oauth") && c.id).map((c) => c.id!);
      } catch { ids = [...userText.matchAll(/(#\d+)\b[^\n]*OAuth/giu)].map((m) => m[1]!); }
      msg = fauxAssistantMessage(JSON.stringify({ assign: [], create: [{ title: "OAuth rollout", summary: "OAuth token rotation, middleware, and end-to-end verification.", cardIds: ids }], rename: [], retire: [] }));
    } else if (sysText.includes("Memory Extraction (Phase 1)")) {
      msg = fauxAssistantMessage(JSON.stringify({ rollout_summary: "Captain prefers simple, E2E-verified code without unit tests.", items: [{ category: "preference", fact: "Prefer E2E tests over unit tests and avoid hard guards.", evidence: "chat" }] }));
    } else if (sysText.includes("Memory Consolidation (Phase 2)")) {
      msg = fauxAssistantMessage(JSON.stringify({ memory_summary: "v1\n\n# Global Memory Summary\n\n- Prefer E2E tests over unit tests and avoid hard guards.\n", memory_handbook: "# Global Memory Handbook\n\n## Preferences & Autonomy\n- Prefer E2E tests over unit tests and avoid hard guards.\n", changes_summary: "Added captain preference for E2E verification." }));
    } else if (userText.includes("Trigger high-context compaction")) {
      msg = { ...fauxAssistantMessage("Handled high-context request."), usage: { input: 200_000, output: 500, cacheRead: 60_000, cacheWrite: 0, totalTokens: 260_500, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    } else if (userText.includes("Trigger base-prompt turn")) {
      msg = { ...fauxAssistantMessage("Handled base prompt turn."), usage: { input: 45_000, output: 200, cacheRead: 0, cacheWrite: 0, totalTokens: 45_200, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    } else if (userText.includes("Trigger small-growth uncached turn")) {
      msg = { ...fauxAssistantMessage("Handled small uncached turn."), usage: { input: 48_000, output: 200, cacheRead: 0, cacheWrite: 0, totalTokens: 48_200, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    } else if (userText.includes("Trigger cold-cache compaction")) {
      msg = { ...fauxAssistantMessage("Handled cold-cache request."), usage: { input: 30_000, output: 200, cacheRead: 45_000, cacheWrite: 0, totalTokens: 75_200, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    } else msg = fauxAssistantMessage([fauxText("OK")]);
  }
  return { ...msg, api: model.api, provider: model.provider, model: model.id, timestamp: Date.now() };
}

function streamInstant(model: Model<Api>, context: TranscriptContext, workerCommit: string, scenario?: Scenario, textChunks?: (text: string) => AsyncIterable<string>): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  queueMicrotask(async () => {
    const message = decideAssistantMessage(context, model, workerCommit, scenario), partial: AssistantMessage = { ...message, content: [] };
    if (message.stopReason === "error") {
      stream.push({ type: "error", reason: message.stopReason, error: message });
      stream.end(message);
      return;
    }
    stream.push({ type: "start", partial: { ...partial } });
    for (let i = 0; i < message.content.length; i++) {
      const block = message.content[i]!;
      if (block.type === "thinking") {
        partial.content = [...partial.content, { type: "thinking", thinking: "" }];
        stream.push({ type: "thinking_start", contentIndex: i, partial: { ...partial } });
        (partial.content[i] as { type: "thinking"; thinking: string }).thinking = block.thinking;
        stream.push({ type: "thinking_delta", contentIndex: i, delta: block.thinking, partial: { ...partial } });
        stream.push({ type: "thinking_end", contentIndex: i, content: block.thinking, partial: { ...partial } });
      } else if (block.type === "text") {
        partial.content = [...partial.content, { type: "text", text: "" }];
        stream.push({ type: "text_start", contentIndex: i, partial: { ...partial } });
        const current = partial.content[i] as { type: "text"; text: string };
        for await (const delta of textChunks?.(block.text) ?? [block.text]) {
          current.text += delta;
          stream.push({ type: "text_delta", contentIndex: i, delta, partial: { ...partial, content: [...partial.content.slice(0, i), { ...current }] } });
        }
        stream.push({ type: "text_end", contentIndex: i, content: block.text, partial: { ...partial } });
      } else if (block.type === "toolCall") {
        partial.content = [...partial.content, { ...block }];
        stream.push({ type: "toolcall_start", contentIndex: i, partial: { ...partial } });
        stream.push({ type: "toolcall_delta", contentIndex: i, delta: JSON.stringify(block.arguments), partial: { ...partial } });
        stream.push({ type: "toolcall_end", contentIndex: i, toolCall: block, partial: { ...partial } });
      }
    }
    stream.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message });
    stream.end(message);
  });
  return stream;
}

const makeChatModels = (provider: string, api: Api, ids: readonly string[]): Model<Api>[] =>
  ids.map((id) => ({ id, name: id, api, provider, baseUrl: "http://127.0.0.1:0", reasoning: true, input: ["text"], cost: ZERO_COST, contextWindow: 200_000, maxTokens: 16_384 }));

export function installFauxE2eProviders(models: MutableModels, { workerCommit = "false", wakeChoice = "wake", staleChoice = "dropped", repeatChoice, iconChoice, scenario, textChunks, screenGate }: { workerCommit?: string; wakeChoice?: "wake" | "ignore" | "unclear"; staleChoice?: "dropped" | "waiting" | "unclear"; repeatChoice?: (state: unknown) => string; iconChoice?: (state: unknown) => string; scenario?: Scenario; textChunks?: (text: string) => AsyncIterable<string>; screenGate?: () => Promise<void> } = {}): void {
  const stream = (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) => streamInstant(model, context, workerCommit, (text, round, ctx) => scenario?.(text, round, { ...ctx, reasoning: options?.reasoning, signal: options?.signal }), textChunks);
  models.clearProviders();
  const auth = {
    apiKey: { name: "E2E Local", check: async () => ({ source: "E2E Local", type: "api_key" as const }), resolve: async () => ({ auth: { apiKey: "e2e-local" }, source: "E2E Local" }) },
    oauth: { name: "E2E OAuth", login: async () => ({ type: "oauth" as const, access: "e2e", refresh: "e2e", expires: Date.now() + 86_400_000 }), refresh: async (c: { type: "oauth"; access: string; refresh: string; expires: number }) => ({ ...c, expires: Date.now() + 86_400_000 }), toAuth: async () => ({ apiKey: "e2e-local" }) },
  };
  models.setProvider(createProvider({ id: "anthropic", name: "Anthropic (E2E)", auth, models: makeChatModels("anthropic", "anthropic-messages", ["claude-sonnet-5-6", "claude-opus-5-6", "claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5", "claude-haiku-4-5"]), api: { stream, streamSimple: stream } }));
  models.setProvider(createProvider({ id: "openai-codex", name: "OpenAI Codex (E2E)", auth, models: makeChatModels("openai-codex", "openai-codex-responses", ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.3-astra", "gpt-6.1-terra"]), api: { stream, streamSimple: stream } }));
  models.setProvider(createProvider({ id: "google-vertex", name: "Vertex (E2E)", auth, models: makeChatModels("google-vertex", "google-vertex", ["gemini-4-neon"]), api: { stream, streamSimple: stream } }));
  const jevModel: ClassifierModel<"typesafe-system-one"> = { type: "classifier", id: "jev-latest", name: "Jev (E2E)", api: "typesafe-system-one", provider: "typesafe", baseUrl: "http://127.0.0.1:0", input: ["text"], cost: ZERO_COST, contextWindow: 32_768 };
  models.setProvider(createProvider({
    id: "typesafe", name: "TypeSafe (E2E)", auth, models: [jevModel],
    classifiers: {
      "typesafe-system-one": {
        classify: async (model, ctx) => {
          const q = ctx.questions["choice"], keys = q?.type === "choice" ? Object.keys(q.criteria) : [];
          const stateStr = JSON.stringify(ctx.state ?? "");
          const task = ctx.state?.["task"];
          let choice: string, confidence = 0.99;
          if (typeof task === "string") {
            if (keys.toSorted().join(",") !== "deep,default,quick,visual") throw new Error("Jev must choose from exactly the worker tiers");
            if (task.startsWith("Restyle the landing page")) choice = "visual";
            else if (task.startsWith("Trace intermittent deadlocks")) choice = "deep";
            else if (task.startsWith("Fix a typo")) { choice = "quick"; if (task.includes("maybe")) confidence = 0.59; }
            else choice = "default";
          } else if (keys.includes("approve") && keys.includes("reply") && keys.includes("view") && keys.includes("task")) {
            choice = iconChoice?.(ctx.state) ?? "view";
          } else if (keys.includes("ignore") && keys.includes("wake")) { await screenGate?.(); choice = stateStr.includes("Routine noise") ? "ignore" : wakeChoice; }
          else if (keys.includes("dropped") && keys.includes("waiting")) choice = staleChoice;
          else choice = keys.includes("new") ? (repeatChoice?.(ctx.state) ?? "new") : (keys[0] ?? "");
          return { api: model.api, provider: model.provider, model: model.id, answers: { choice: { type: "choice", choice, confidence, probabilities: { [choice]: confidence } } }, stopReason: "stop", timestamp: Date.now() };
        },
      },
    },
  }));
}
