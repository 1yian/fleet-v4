import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AssistantEntry, type ConversationView, type EntryRecord, type LiveState } from "@earendil-works/pi-durable";

function thinkingFrom(message?: AssistantMessage): string {
  return message?.content.flatMap((b) => (b.type === "thinking" && b.thinking ? [b.thinking] : [])).join("\n\n") ?? "";
}

function isThinkingBlockActive(message?: AssistantMessage): boolean {
  if (!message?.content.length) return false;
  const last = message.content[message.content.length - 1];
  return last?.type === "thinking";
}

export function generationSnapshot(view: ConversationView) {
  const live = view.docs["pi.live"] as LiveState | undefined;
  const message = live?.generation?.message;
  return {
    partialText: message?.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("") ?? "",
    partialThinking: thinkingFrom(message),
    thinkingActive: isThinkingBlockActive(message),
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
    const message = entry.model?.[0];
    if (AssistantEntry.is(entry) && message?.role === "assistant") {
      const thinking = thinkingFrom(message);
      if (thinking) this.rounds.set(entry.id, thinking);
      const hasToolCalls = message.content.some((b) => b.type === "toolCall");
      if (hasToolCalls) {
        this.stickyPartialText = "";
      }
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
    if (snapshot.partialText) {
      this.stickyPartialText = snapshot.partialText;
    } else if (snapshot.hasGeneration && snapshot.thinkingActive) {
      this.stickyPartialText = "";
    }

    const committed = [...this.rounds.values()];
    const lastCommitted = committed[committed.length - 1];
    const parts = [...committed];
    if (snapshot.partialThinking && snapshot.partialThinking !== lastCommitted) {
      parts.push(snapshot.partialThinking);
    }

    return {
      partialText: snapshot.partialText || (!snapshot.hasGeneration ? this.stickyPartialText : ""),
      partialThinking: parts.join("\n\n"),
      thinkingActive: snapshot.thinkingActive,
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
