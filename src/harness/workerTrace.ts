import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation, ConversationView, EntryRecord, LiveState } from "@earendil-works/pi-durable";
import type { SecretScrubber } from "../security/secretScrubber.ts";
import { hasFleetInvocation } from "../axi/chatActions.ts";
import { generationSnapshot } from "./turnState.ts";
import type { ChatMessage, ChatToolTrace, LiveStreamState } from "./runtime.ts";

type Owner = { cardId: string; conversationId: string; mateId: string };
export type WorkerUpdate = Owner & { reset: boolean; earlier: number | null; messages: ChatMessage[]; stream: LiveStreamState };
const PAGE_SIZE = 20;

function row(entry: EntryRecord, owner: Owner, scrubber: SecretScrubber): ChatMessage[] {
  const msg = entry.model?.[0];
  if (!msg || msg.role === "system") return [];
  const clean = (t: string) => scrubber.scrubText(t);
  const text = typeof msg.content === "string" ? msg.content : msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
  const base = { id: String(entry.id), mateId: owner.mateId, ts: msg.timestamp };
  if (msg.role === "toolResult") {
    const nested = (msg.details as { fleetTools?: ChatToolTrace[] } | undefined)?.fleetTools ?? [];
    const details = msg.details;
    const patch =
      details && typeof details === "object" && "patch" in details && typeof details.patch === "string" ? clean(details.patch) : undefined;
    const data = entry.data;
    const diagnostics =
      data && typeof data === "object" && "diagnostics" in data && Array.isArray(data.diagnostics) ? data.diagnostics : [];
    const exit = diagnostics.find((d) => d && typeof d === "object" && "code" in d && d.code === "exit_code");
    const failedCode =
      exit &&
      typeof exit === "object" &&
      "message" in exit &&
      typeof exit.message === "string" &&
      exit.message.match(/^Command exited with code (-?\d+)$/)?.[1];
    const exitCode = msg.toolName !== "bash" ? undefined : !msg.isError ? 0 : failedCode ? Number(failedCode) : undefined;
    return [
      {
        ...base,
        role: "assistant",
        text: "",
        tools: [
          {
            patch,
            exitCode,
            durationMs: msg.durationMs,
            id: msg.toolCallId,
            name: clean(msg.toolName),
            summary: clean(msg.toolName),
            input: "",
            output: clean(text),
            status: msg.isError ? "error" : "done",
            startedAt: msg.timestamp,
          },
          ...nested.map((t) => ({ ...t, input: clean(t.input), output: clean(t.output) })),
        ],
      },
    ];
  }
  if (msg.role === "user") return [{ ...base, role: "user", text: clean(text) }];
  return msg.content.flatMap<ChatMessage>((b, i) => {
    const part = { ...base, id: `${base.id}:${i}`, role: "assistant" as const, text: "" };
    if (b.type === "text") return [{ ...part, text: clean(b.text) }];
    if (b.type === "thinking") return [{ ...part, thinking: clean(b.thinking), durationMs: msg.durationMs }];
    if (b.type !== "toolCall") return [];
    const input =
      b.name === "bash" && typeof b.arguments.command === "string"
        ? clean(b.arguments.command)
        : clean(JSON.stringify(b.arguments, (_key, v: unknown) => (typeof v === "string" ? clean(v) : v), 2));
    return [
      {
        ...part,
        tools: [
          {
            id: b.id,
            name: clean(b.name),
            summary: clean(b.name),
            input,
            output: "",
            status: "running",
            startedAt: msg.timestamp + (msg.durationMs ?? 0),
          },
        ],
      },
    ];
  });
}

export async function olderWorkerTrace(conv: Conversation, owner: Owner, through: number, scrubber: SecretScrubber) {
  const page = await conv.entries({ maxEntryId: through as EntryRecord["id"] }, PAGE_SIZE + 1, undefined, BACKGROUND_CONTEXT);
  return {
    ...owner,
    earlier: page.items[PAGE_SIZE]?.id ?? null,
    messages: page.items
      .slice(0, PAGE_SIZE)
      .reverse()
      .flatMap((e) => row(e, owner, scrubber)),
  };
}

export async function watchWorkerTrace(conv: Conversation, owner: Owner, scrubber: SecretScrubber, publish: (event: WorkerUpdate) => void) {
  const watch = await conv.watch(BACKGROUND_CONTEXT, { min: PAGE_SIZE });
  let newest = 0;
  const update = (view: ConversationView, initial = false) => {
    const reset = initial || Number(view.before ?? 0) > newest;
    const snapshot = generationSnapshot(view);
    const live = view.docs["pi.live"] as LiveState | undefined;
    const messages = view.entries.filter((e) => reset || e.id > newest).flatMap((e) => row(e, owner, scrubber));
    newest = view.entries.at(-1)?.id ?? newest;
    publish({
      ...owner,
      reset,
      earlier: view.before ?? null,
      messages,
      stream: {
        mateId: owner.mateId,
        busy: Boolean(live?.run || live?.generation),
        partialText: scrubber.scrubText(snapshot.partialText),
        partialThinking: scrubber.scrubText(snapshot.partialThinking),
        thinkingActive: snapshot.thinkingActive,
        startedAt: live?.generation?.message?.timestamp,
        activeTools: [
          ...(live?.tools ?? [])
            .filter((s) => s.status !== "done")
            .map((s) => ({
              id: s.callId,
              name: scrubber.scrubText(s.name),
              summary: scrubber.scrubText(s.name),
              status: "running" as const,
              startedAt: 0,
              input: "",
              output: scrubber.scrubText(s.output ?? ""),
            })),
          ...(live?.nestedTools ?? []).flatMap((s): ChatToolTrace[] => {
            if (s.name !== "bash" || typeof s.arguments.command !== "string") return [];
            const input = scrubber.scrubText(s.arguments.command);
            if (!hasFleetInvocation(input)) return [];
            return [
              {
                id: s.callId,
                parentCallId: s.parentCallId,
                name: "bash",
                summary: "Shell command",
                input,
                output: scrubber.scrubText(s.output || s.summary?.error || ""),
                status: s.status === "done" ? (s.summary?.isError ? "error" : "done") : "running",
                startedAt: 0,
              },
            ];
          }),
        ],
      },
    });
  };
  update(watch.value, true);
  watch.start(async (call) => {
    if (call.kind === "value") update(call.value);
  });
  return watch;
}
