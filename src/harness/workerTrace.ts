import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation, ConversationView, EntryRecord, LiveState } from "@earendil-works/pi-durable";
import type { SecretScrubber } from "../security/secretScrubber.ts";
import { hasFleetInvocation } from "../axi/chatActions.ts";
import { generationSnapshot } from "./turnState.ts";
import type { ChatMessage, ChatToolTrace, LiveStreamState } from "./runtime.ts";

type Owner = { cardId: string; conversationId: string; mateId: string };
export type WorkerUpdate = Owner & { reset: boolean; earlier: number | null; messages: ChatMessage[]; stream: LiveStreamState };
const PAGE_SIZE = 20;

function summarizeTool(name: string, args: Record<string, unknown>): string {
  if (name === "bash" && typeof args["command"] === "string") {
    const first = args["command"].trim().split("\n")[0] ?? "";
    return first ? `$ ${first.slice(0, 72)}` : "bash";
  }
  return name === "fleet_handoff" ? "Hand off card" : name;
}

function row(entry: EntryRecord, owner: Owner, scrubber: SecretScrubber): ChatMessage[] {
  const msg = entry.model?.[0];
  if (!msg || msg.role === "system") return [];
  const clean = (t: string) => scrubber.scrubText(t);
  const text = typeof msg.content === "string" ? msg.content : msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
  const base = { id: String(entry.id), mateId: owner.mateId, ts: msg.timestamp };
  if (msg.role === "toolResult") {
    const nested = (msg.details as { fleetTools?: ChatToolTrace[] } | undefined)?.fleetTools ?? [];
    return [{ ...base, role: "assistant", text: "", tools: [{ id: msg.toolCallId, name: clean(msg.toolName), summary: clean(msg.toolName), input: "", output: clean(text), status: msg.isError ? "error" : "done", startedAt: msg.timestamp }, ...nested.map((t) => ({ ...t, input: clean(t.input), output: clean(t.output) }))] }];
  }
  if (msg.role === "user") return [{ ...base, role: "user", text: clean(text) }];
  const tools = msg.content.flatMap((b): ChatToolTrace[] => {
    if (b.type !== "toolCall") return [];
    const shell = b.name === "bash" && typeof b.arguments.command === "string" ? clean(b.arguments.command) : undefined;
    return [{ id: b.id, name: clean(b.name), summary: clean(summarizeTool(b.name, shell === undefined ? b.arguments : { command: shell })),
      input: shell ?? clean(JSON.stringify(b.arguments, null, 2)), output: "", status: "running", startedAt: msg.timestamp }];
  });
  return [{ ...base, startedAt: msg.timestamp, role: "assistant", text: clean(text), tools, thinking: clean(msg.content.flatMap((b) => (b.type === "thinking" ? [b.thinking] : [])).join("\n\n")) }];
}

export async function olderWorkerTrace(conv: Conversation, owner: Owner, through: number, scrubber: SecretScrubber) {
  const page = await conv.entries({ maxEntryId: through as EntryRecord["id"] }, PAGE_SIZE + 1, undefined, BACKGROUND_CONTEXT);
  return { ...owner, earlier: page.items[PAGE_SIZE]?.id ?? null, messages: page.items.slice(0, PAGE_SIZE).reverse().flatMap((e) => row(e, owner, scrubber)) };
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
      ...owner, reset, earlier: view.before ?? null, messages,
      stream: {
        mateId: owner.mateId, busy: Boolean(live?.run || live?.generation),
        partialText: scrubber.scrubText(snapshot.partialText), partialThinking: scrubber.scrubText(snapshot.partialThinking),
        thinkingActive: snapshot.thinkingActive, startedAt: live?.generation?.message?.timestamp,
        activeTools: [
          ...(live?.tools ?? []).filter((s) => s.status !== "done").map((s) => ({ id: s.callId, name: scrubber.scrubText(s.name), summary: scrubber.scrubText(s.name), status: "running" as const, startedAt: 0, input: "", output: scrubber.scrubText(s.output ?? "") })),
          ...(live?.nestedTools ?? []).flatMap((s): ChatToolTrace[] => {
            if (s.name !== "bash" || typeof s.arguments.command !== "string") return [];
            const input = scrubber.scrubText(s.arguments.command);
            if (!hasFleetInvocation(input)) return [];
            return [{ id: s.callId, parentCallId: s.parentCallId, name: "bash", summary: "Shell command", input,
              output: scrubber.scrubText(s.output || s.summary?.error || ""), status: s.status === "done" ? s.summary?.isError ? "error" : "done" : "running", startedAt: 0 }];
          }),
        ],
      },
    });
  };
  update(watch.value, true);
  watch.start(async (call) => { if (call.kind === "value") update(call.value); });
  return watch;
}
