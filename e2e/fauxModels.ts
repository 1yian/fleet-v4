import {
  createAssistantMessageEventStream,
  createProvider,
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
  fauxToolCall,
  getSystemMessageText,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type ClassifierModel,
  type Message,
  type Model,
  type MutableModels,
  type TranscriptContext,
} from "@earendil-works/pi-ai";

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function extractUserText(msg: Message | undefined): string {
  if (!msg || msg.role !== "user") return "";
  if (typeof msg.content === "string") return msg.content;
  return msg.content
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text)
    .join("\n");
}

type Scenario = (userText: string, toolResults: number, context: { systemText: string; lastToolResult: string }) => AssistantMessage | undefined;

export function isMultiplyTask(userText: string): boolean {
  return /^Card #c-\d+: Add multiply helper with test\n/u.test(userText);
}

function decideAssistantMessage(context: TranscriptContext, model: Model<Api>, workerCommit: string, scenario?: Scenario): AssistantMessage {
  const sysText = context.messages
    .filter((m) => m.role === "system")
    .map((m) => getSystemMessageText(m))
    .join("\n");

  let lastUserIdx = -1;
  for (let i = context.messages.length - 1; i >= 0; i--) {
    if (context.messages[i]?.role === "user") {
      lastUserIdx = i;
      break;
    }
  }
  const userText = extractUserText(lastUserIdx >= 0 ? context.messages[lastUserIdx] : undefined);
  const toolResultsSinceUser = lastUserIdx >= 0
    ? context.messages.slice(lastUserIdx + 1).filter((m) => m.role === "toolResult").length
    : 0;

  let msg: AssistantMessage;

  const lastToolResult = context.messages.findLast(m => m.role === "toolResult")?.content
    .map(b => b.type === "text" ? b.text : "").join("\n") ?? "";
  const scripted = scenario?.(userText, toolResultsSinceUser, { systemText: sysText, lastToolResult });
  if (scripted) msg = scripted;
  else if (userText.includes("Check Fleet status by running")) {
    if (toolResultsSinceUser === 0) {
      const spec = JSON.stringify({
        title: "Fleet Overview",
        blocks: [
          {
            type: "metrics",
            items: [
              { label: "Machines", value: "1 online", tone: "good" },
              { label: "Projects", value: "1 ready", tone: "info" },
            ],
          },
        ],
      });
      msg = fauxAssistantMessage(
        [
          fauxThinking("Checking live Fleet status and rendering overview metrics tiles."),
          fauxToolCall("bash", { command: "fleet status" }),
          fauxToolCall("bash", { command: `fleet ui --spec '${spec}'` }),
        ],
        { stopReason: "toolUse" },
      );
    } else {
      msg = fauxAssistantMessage(
        "Fleet is healthy with the demo machine online and Demo App cloned cleanly. Ready to dispatch work whenever you are.",
      );
    }
  } else if (userText.includes("Escalation proof: choose export format")) {
    msg = fauxAssistantMessage([fauxToolCall("bash", {
      command: `fleet-worker handoff --summary 'Choose an export format' --actions '[{"id":"csv","label":"Use CSV","effect":"reply"},{"id":"json","label":"Use JSON","effect":"reply"}]'`,
    })], { stopReason: "toolUse" });
  } else if (userText.includes("Captain answered: Use CSV")) {
    msg = toolResultsSinceUser === 0
      ? fauxAssistantMessage([fauxToolCall("bash", { command: `printf 'CSV\\n' > format.txt && ${workerCommit} && git diff --check HEAD^ HEAD` })], { stopReason: "toolUse" })
      : fauxAssistantMessage([fauxToolCall("bash", {
          command: 'fleet-worker report --status done --summary "Committed CSV selection" --commit "$(git rev-parse HEAD)" --checks "git diff --check HEAD^ HEAD=pass"',
        })], { stopReason: "toolUse" });
  } else if (userText.includes("Call the codemode tool once")) {
    if (toolResultsSinceUser === 0) {
      msg = fauxAssistantMessage(
        [
          fauxToolCall("codemode", {
            code: 'const r = await tools.bash({ command: "fleet cards" }); return { exitCode: r.exitCode, len: r.output.length };',
          }),
        ],
        { stopReason: "toolUse" },
      );
    } else {
      msg = fauxAssistantMessage("Executed codemode bash call for fleet cards with exit code 0.");
    }
  } else if (userText.includes("Fleet inbox for firstmate") || userText.includes("Background board update for firstmate")) {
    msg = fauxAssistantMessage(userText.includes("Routine housekeeping") ? "FLEET_SILENT" : "Acknowledged wake notification and reviewed open cards.");
  } else if (isMultiplyTask(userText)) {
    if (toolResultsSinceUser === 0) {
      msg = fauxAssistantMessage(
        [
          fauxThinking("Adding multiply helper and test in the sandboxed worktree."),
          fauxToolCall("write", {
            path: "src/math.ts",
            content:
              "export function add(a: number, b: number): number {\n  return a + b;\n}\n\nexport function multiply(a: number, b: number): number {\n  return a * b;\n}\n",
          }),
          fauxToolCall("write", {
            path: "src/math.test.ts",
            content:
              'import { expect, test } from "bun:test";\nimport { add, multiply } from "./math.ts";\ntest("add works", () => {\n  expect(add(2, 3)).toBe(5);\n});\ntest("multiply works", () => {\n  expect(multiply(3, 4)).toBe(12);\n});\n',
          }),
        ],
        { stopReason: "toolUse" },
      );
    } else if (toolResultsSinceUser <= 2) {
      msg = fauxAssistantMessage(
        [fauxToolCall("bash", { command: `bun test && ${workerCommit} && echo 'Multiply verification and commit completed'` })],
        { stopReason: "toolUse" },
      );
    } else if (!lastToolResult.includes("Multiply verification and commit completed")) {
      msg = fauxAssistantMessage(`Multiply verification or commit failed: ${lastToolResult}`);
    } else {
      msg = fauxAssistantMessage([
        fauxToolCall("bash", { command: 'fleet-worker report --status done --summary "Added multiply and a regression test" --commit "$(git rev-parse HEAD)" --checks "bun test=pass"' }),
      ], { stopReason: "toolUse" });
    }
  } else if (userText.includes("OAuth token rotation")) {
    let ids: string[] = [];
    try {
      const payload = JSON.parse(userText) as {
        cards?: Array<{ id?: string; title?: string; initiativeId?: string | null }>;
        ungrouped_cards?: Array<{ id?: string; title?: string }>;
      };
      const list = payload.cards ?? payload.ungrouped_cards ?? [];
      ids = list.filter((c) => (c.title ?? "").toLowerCase().includes("oauth") && c.id).map((c) => c.id!);
    } catch {
      ids = [...userText.matchAll(/\b(c-\d+)\b[^\n]*OAuth/giu)].map((m) => m[1]!);
    }
    msg = fauxAssistantMessage(
      JSON.stringify({
        assign: [],
        create: [
          {
            title: "OAuth rollout",
            summary: "OAuth token rotation, middleware, and end-to-end verification.",
            cardIds: ids,
          },
        ],
        rename: [],
        retire: [],
      }),
    );
  } else if (sysText.includes("Memory Extraction (Phase 1)")) {
    msg = fauxAssistantMessage(
      JSON.stringify({
        rollout_summary: "Captain prefers simple, E2E-verified code without unit tests.",
        items: [{ category: "preference", fact: "Prefer E2E tests over unit tests and avoid hard guards.", evidence: "chat" }],
      }),
    );
  } else if (sysText.includes("Memory Consolidation (Phase 2)")) {
    msg = fauxAssistantMessage(
      JSON.stringify({
        memory_summary: "v1\n\n# Global Memory Summary\n\n- Prefer E2E tests over unit tests and avoid hard guards.\n",
        memory_handbook: "# Global Memory Handbook\n\n## Preferences & Autonomy\n- Prefer E2E tests over unit tests and avoid hard guards.\n",
        changes_summary: "Added captain preference for E2E verification.",
      }),
    );
  } else if (userText.includes("Trigger high-context compaction")) {
    msg = {
      ...fauxAssistantMessage("Handled high-context request."),
      usage: { input: 200_000, output: 500, cacheRead: 60_000, cacheWrite: 0, totalTokens: 260_500, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
  } else if (userText.includes("Trigger cold-cache compaction")) {
    msg = {
      ...fauxAssistantMessage("Handled cold-cache request."),
      usage: { input: 30_000, output: 200, cacheRead: 0, cacheWrite: 0, totalTokens: 30_200, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
  } else if (sysText.includes("Proactive Dreamer") || userText.includes("heartbeat") || userText.includes("Proactive Dreamer")) {
    if (toolResultsSinceUser === 0) {
      msg = fauxAssistantMessage([fauxToolCall("bash", { command: "fleet-dreamer status" })], { stopReason: "toolUse" });
    } else {
      msg = fauxAssistantMessage(
        "# Heartbeat Checkpoint\n\n## What I Checked and What Is Next\n- Checked Fleet board via fleet-dreamer status; no urgent escalations.",
      );
    }
  } else {
    msg = fauxAssistantMessage([fauxText("OK")]);
  }

  return {
    ...msg,
    api: model.api,
    provider: model.provider,
    model: model.id,
    timestamp: Date.now(),
  };
}

function streamInstant(model: Model<Api>, context: TranscriptContext, workerCommit: string, scenario?: Scenario): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  queueMicrotask(() => {
    const message = decideAssistantMessage(context, model, workerCommit, scenario);
    const partial: AssistantMessage = { ...message, content: [] };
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
        (partial.content[i] as { type: "text"; text: string }).text = block.text;
        stream.push({ type: "text_delta", contentIndex: i, delta: block.text, partial: { ...partial } });
        stream.push({ type: "text_end", contentIndex: i, content: block.text, partial: { ...partial } });
      } else if (block.type === "toolCall") {
        const raw = JSON.stringify(block.arguments);
        partial.content = [...partial.content, { ...block }];
        stream.push({ type: "toolcall_start", contentIndex: i, partial: { ...partial } });
        stream.push({ type: "toolcall_delta", contentIndex: i, delta: raw, partial: { ...partial } });
        stream.push({ type: "toolcall_end", contentIndex: i, toolCall: block, partial: { ...partial } });
      }
    }
    const reason = message.stopReason === "toolUse" ? "toolUse" : "stop";
    stream.push({ type: "done", reason, message });
    stream.end(message);
  });
  return stream;
}

function makeChatModels(provider: string, api: Api, ids: readonly string[]): Model<Api>[] {
  return ids.map((id) => ({
    id,
    name: id,
    api,
    provider,
    baseUrl: "http://127.0.0.1:0",
    reasoning: true,
    input: ["text"],
    cost: ZERO_COST,
    contextWindow: 200_000,
    maxTokens: 16_384,
  }));
}

export function installFauxE2eProviders(models: MutableModels, { workerCommit = "false", breakingChoice = "non_breaking", scenario }: { workerCommit?: string; breakingChoice?: "breaking" | "non_breaking"; scenario?: Scenario } = {}): void {
  const stream = (model: Model<Api>, context: TranscriptContext) => streamInstant(model, context, workerCommit, scenario);
  models.clearProviders();
  const auth = {
    apiKey: {
      name: "E2E Local",
      check: async () => ({ source: "E2E Local", type: "api_key" as const }),
      resolve: async () => ({ auth: { apiKey: "e2e-local" }, source: "E2E Local" }),
    },
    oauth: {
      name: "E2E OAuth",
      login: async () => ({ type: "oauth" as const, access: "e2e", refresh: "e2e", expires: Date.now() + 86_400_000 }),
      refresh: async (credential: { type: "oauth"; access: string; refresh: string; expires: number }) => ({ ...credential, expires: Date.now() + 86_400_000 }),
      toAuth: async () => ({ apiKey: "e2e-local" }),
    },
  };

  models.setProvider(
    createProvider({
      id: "anthropic",
      name: "Anthropic (E2E)",
      auth,
      models: makeChatModels("anthropic", "anthropic-messages", ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-4-5"]),
      api: { stream, streamSimple: stream },
    }),
  );

  models.setProvider(
    createProvider({
      id: "openai-codex",
      name: "OpenAI Codex (E2E)",
      auth,
      models: makeChatModels("openai-codex", "openai-codex-responses", ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra"]),
      api: { stream, streamSimple: stream },
    }),
  );

  const jevModel: ClassifierModel<"typesafe-system-one"> = {
    type: "classifier",
    id: "jev-latest",
    name: "Jev (E2E)",
    api: "typesafe-system-one",
    provider: "typesafe",
    baseUrl: "http://127.0.0.1:0",
    input: ["text"],
    cost: ZERO_COST,
    contextWindow: 32_768,
  };

  models.setProvider(
    createProvider({
      id: "typesafe",
      name: "TypeSafe (E2E)",
      auth,
      models: [jevModel],
      classifiers: {
        "typesafe-system-one": {
          classify: async (model, ctx) => {
            const q = ctx.questions["choice"];
            const criteriaKeys = q?.type === "choice" ? Object.keys(q.criteria) : [];
            const choice = criteriaKeys.includes("non_breaking")
              ? breakingChoice
              : criteriaKeys.includes("standard")
                ? "standard"
                : criteriaKeys.includes("new") ? "new" : (criteriaKeys[0] ?? "standard");
            return {
              api: model.api,
              provider: model.provider,
              model: model.id,
              answers: { choice: { type: "choice", choice, confidence: 0.99, probabilities: { [choice]: 0.99 } } },
              stopReason: "stop",
              timestamp: Date.now(),
            };
          },
        },
      },
    }),
  );
}
