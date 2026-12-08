import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AssistantEntry, type ConversationView, type EntryId, type EntryRecord, type LiveState } from "@earendil-works/pi-durable";
import type { GenerativeUiSpec } from "../board/types.ts";
import type { CardStore } from "../board/store.ts";
import { hasFleetInvocation } from "../axi/chatActions.ts";
import type { ChatToolTrace } from "./runtime.ts";

export type ChatTurnBlock =
  | { readonly type: "text"; readonly text: string; readonly version?: 1; readonly turnId?: string; readonly partId?: string; readonly seq?: number; readonly kind?: "text"; readonly payload?: string; readonly fallbackText?: string }
  | { readonly type: "visual"; version: 1; turnId: string; partId: string; seq: number; kind: "visual"; payload: GenerativeUiSpec; fallbackText: string }
  | { readonly type: "card"; readonly text: string; readonly cardId: string }
  | { readonly type: "tools"; readonly callId: string };

const thinkingFrom = (m?: AssistantMessage) =>
  m?.content.flatMap((b) => (b.type === "thinking" && b.thinking ? [b.thinking] : [])).join("\n\n") ?? "";

export function generationSnapshot(view: ConversationView) {
  const live = view.docs["pi.live"] as LiveState | undefined;
  const msg = live?.generation?.message;
  return {
    partialText: msg?.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("") ?? "",
    partialThinking: thinkingFrom(msg),
    thinkingActive: Boolean(msg?.content.length && msg.content[msg.content.length - 1]?.type === "thinking"),
    hasGeneration: Boolean(live?.generation),
  };
}

export class ChatTurnStream {
  private readonly rounds = new Map<number, string>();
  private lastEntry: number;
  private latestPartialThinking = "";
  private stickyPartialText = "";

  constructor(initial: ConversationView) {
    this.lastEntry = initial.entries.at(-1)?.id ?? 0;
  }

  private record(entry: EntryRecord): void {
    const msg = entry.model?.[0];
    if (AssistantEntry.is(entry) && msg?.role === "assistant") {
      const thinking = thinkingFrom(msg);
      if (thinking) this.rounds.set(entry.id, thinking);
      this.stickyPartialText = msg.content.some(b => b.type === "toolCall") ? ""
        : msg.content.flatMap(b => b.type === "text" ? [b.text] : []).join("");
    }
  }

  update(view: ConversationView) {
    for (const entry of view.entries) {
      if (entry.id <= this.lastEntry) continue;
      this.record(entry);
      this.lastEntry = entry.id;
    }
    const snap = generationSnapshot(view);
    if (snap.partialThinking) this.latestPartialThinking = snap.partialThinking;
    if (snap.partialText) this.stickyPartialText = snap.partialText;
    else if (snap.hasGeneration && snap.thinkingActive) this.stickyPartialText = "";

    const parts = [...this.rounds.values()];
    if (snap.partialThinking && snap.partialThinking !== parts.at(-1)) parts.push(snap.partialThinking);
    return {
      partialText: snap.partialText || (!snap.hasGeneration ? this.stickyPartialText : ""),
      partialThinking: parts.join("\n\n"),
      thinkingActive: snap.thinkingActive,
    };
  }

  finish(answer?: EntryRecord): string {
    if (answer) this.record(answer);
    const committed = [...this.rounds.values()];
    if (!answer && this.latestPartialThinking && !committed.includes(this.latestPartialThinking)) committed.push(this.latestPartialThinking);
    return committed.join("\n\n").trim();
  }
}

function visualFallback(spec: GenerativeUiSpec): string {
  function describe(value: unknown): string {
    if (value === null) return "missing";
    if (Array.isArray(value)) return value.map(describe).join("; ");
    if (typeof value === "object") return Object.entries(value).filter(([k]) => !["stateKey","type","layout"].includes(k)).map(([k,v]) => k + ": " + describe(v)).join(", ");
    return String(value);
  }
  return describe(spec);
}

export function turnTranscript(blocks?: ChatTurnBlock[]): string {
  return blocks?.flatMap(b => b.type === "visual" ? [b.fallbackText] : b.type === "text" ? [b.text] : []).join("\n\n") ?? "";
}

export class ChatTurnActivity {
  private latestEntry: EntryId | undefined;
  private readonly rounds = new Map<EntryId, ChatTurnBlock[]>();

  private readonly ordered: ChatTurnBlock[] = [];
  private readonly turnId = crypto.randomUUID();
  private visualCount = 0;

  private textPart(text: string, seq: number): ChatTurnBlock {
    return { type: "text", text, version: 1, turnId: this.turnId, partId: this.turnId + ":" + seq,
      seq, kind: "text", payload: text, fallbackText: text };
  }

  visual(spec: GenerativeUiSpec): void {
    if (this.visualCount >= 12) throw new Error("At most 12 visuals per turn");
    const seq = this.ordered.length;
    this.ordered.push({ type: "visual", kind: "visual", version: 1, turnId: this.turnId,
      partId: this.turnId + ":" + seq, seq, payload: spec, fallbackText: visualFallback(spec) });
    this.visualCount++;
  }

  constructor(lastEntry: EntryId | undefined, private readonly clean: (text: string) => string) {
    this.latestEntry = lastEntry;
  }

  observe(entries: readonly EntryRecord[]): void {
    for (const entry of entries) {
      if (this.latestEntry !== undefined && entry.id <= this.latestEntry) continue;
      this.latestEntry = entry.id;
      const msg = entry.model?.[0];
      if (msg?.role !== "assistant" || !msg.content.some((b) => b.type === "toolCall")) continue;
      const blocks: ChatTurnBlock[] = [];
      for (const b of msg.content) {
        if (b.type === "text" && b.text.trim()) blocks.push(this.textPart(this.clean(b.text), this.ordered.length + blocks.length));
        if (b.type === "toolCall" && (b.name === "bash" || b.name === "codemode")) blocks.push({ type: "tools", callId: b.id });
      }
      this.rounds.set(entry.id, blocks);
      this.ordered.push(...blocks);
    }
  }

  blocks(tools: ChatToolTrace[], answer?: { id?: EntryId; text: string }): ChatTurnBlock[] | undefined {
    const active = new Set(tools.filter((tool) => tool.name === "bash" && hasFleetInvocation(tool.input)).map((tool) => tool.parentCallId ?? tool.id));
    if (!active.size && !this.visualCount) return undefined;
    const out = this.ordered.filter((b) => b.type !== "tools" || active.has(b.callId));
    if (answer?.text && (answer.id === undefined || !this.rounds.has(answer.id))) out.push(this.textPart(answer.text, this.ordered.length));
    return out;
  }
}

export const WAKE_COALESCE_MS = 3_000;

export class MateTurns {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly scheduled = new Set<string>();
  private readonly retryAfter = new Map<string, number>();
  private readonly lastWakeAt = new Map<string, number>();

  constructor(private readonly minWakeGapMs = 15_000, private readonly coalesceMs = WAKE_COALESCE_MS) {}

  async drain(): Promise<void> {
    while (this.tails.size) await Promise.all(this.tails.values());
  }

  run<T>(mate: string, turn: () => Promise<T>): Promise<T> {
    const result = (this.tails.get(mate) ?? Promise.resolve()).then(turn);
    const tail = result.then(() => {}, () => {}).finally(() => { if (this.tails.get(mate) === tail) this.tails.delete(mate); });
    this.tails.set(mate, tail);
    return result;
  }

  poll(store: CardStore, mates: ReadonlySet<string>, deliver: (mate: string, id: number, notes: string[]) => Promise<void>, onError: (mate: string, err: unknown) => void, pipelineActive?: (id: string) => boolean): void {
    const now = Date.now();
    for (const { mate, earliestAt, hasBatch } of store.pendingWakesByMate()) {
      if (!mates.has(mate) || this.scheduled.has(mate) || (this.retryAfter.get(mate) ?? 0) > now) continue;
      if (!hasBatch && now - earliestAt < this.coalesceMs) continue;
      const last = this.lastWakeAt.get(mate);
      if (last !== undefined && now - last < this.minWakeGapMs) continue;
      this.scheduled.add(mate);
      void this.run(mate, async () => {
        const batch = store.nextWakeBatch(mate, pipelineActive);
        if (!batch) return;
        await deliver(mate, batch.id, batch.notes);
        store.acknowledgeWakeBatch(mate, batch.id, batch.notes);
        this.lastWakeAt.set(mate, Date.now());
        this.retryAfter.delete(mate);
      })
        .catch((err: unknown) => { this.retryAfter.set(mate, Date.now() + 60_000); onError(mate, err); })
        .finally(() => this.scheduled.delete(mate));
    }
  }
}
