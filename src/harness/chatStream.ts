import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AssistantEntry, type ConversationView, type EntryRecord, type LiveState } from "@earendil-works/pi-durable";

function thinkingFrom(message?: AssistantMessage): string {
  return message?.content.flatMap((b) => (b.type === "thinking" && b.thinking ? [b.thinking] : [])).join("\n\n") ?? "";
}

export function generationSnapshot(view: ConversationView) {
  const live = view.docs["pi.live"] as LiveState | undefined;
  const message = live?.generation?.message;
  return {
    partialText: message?.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("") ?? "",
    partialThinking: thinkingFrom(message),
  };
}

export class ChatTurnStream {
  private readonly rounds = new Map<number, string>();
  private lastEntry: number;
  private latestPartialThinking = "";

  constructor(initial: ConversationView) {
    this.lastEntry = initial.entries.at(-1)?.id ?? 0;
  }

  private record(entry: EntryRecord): void {
    const message = entry.model?.[0];
    if (AssistantEntry.is(entry) && message?.role === "assistant") {
      const thinking = thinkingFrom(message);
      if (thinking) this.rounds.set(entry.id, thinking);
    }
  }

  update(view: ConversationView) {
    for (const entry of view.entries) {
      if (entry.id <= this.lastEntry) continue;
      this.record(entry);
      this.lastEntry = entry.id;
    }
    const snapshot = generationSnapshot(view);
    if (snapshot.partialThinking) this.latestPartialThinking = snapshot.partialThinking;
    return {
      ...snapshot,
      partialThinking: [...this.rounds.values(), snapshot.partialThinking].filter(Boolean).join("\n\n"),
    };
  }

  finish(answer?: EntryRecord): string {
    if (answer) this.record(answer);
    const committed = [...this.rounds.values()];
    if (!answer && this.latestPartialThinking && !committed.includes(this.latestPartialThinking)) {
      committed.push(this.latestPartialThinking);
    }
    return committed.join("\n\n").trim();
  }
}
