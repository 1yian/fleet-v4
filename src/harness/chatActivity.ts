import type { EntryId, EntryRecord } from "@earendil-works/pi-durable";

export type ChatTurnBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "card"; readonly text: string; readonly cardId: string };

type CardBlock = Extract<ChatTurnBlock, { type: "card" }>;

export class ChatTurnActivity {
  private latestEntry: EntryId | undefined;
  private readonly rounds = new Map<EntryId, ChatTurnBlock[]>();
  private readonly unplaced: CardBlock[] = [];
  private hasActivity = false;

  constructor(
    lastEntry: EntryId | undefined,
    private readonly clean: (text: string) => string,
  ) {
    this.latestEntry = lastEntry;
  }

  observe(entries: readonly EntryRecord[]): void {
    for (const entry of entries) {
      if (this.latestEntry !== undefined && entry.id <= this.latestEntry) continue;
      this.latestEntry = entry.id;
      const message = entry.model?.[0];
      if (message?.role !== "assistant" || !message.content.some((block) => block.type === "toolCall")) continue;
      const text = this.clean(
        message.content
          .flatMap((block) => (block.type === "text" ? [block.text] : []))
          .join("\n")
          .trim(),
      );
      this.rounds.set(entry.id, text ? [{ type: "text", text }] : []);
    }
  }

  addCard(card: CardBlock): void {
    this.hasActivity = true;
    const latestRound = [...this.rounds.values()].at(-1);
    (latestRound ?? this.unplaced).push(card);
  }

  blocks(answer?: { id?: EntryId; text: string }): ChatTurnBlock[] | undefined {
    if (!this.hasActivity) return undefined;
    const blocks: ChatTurnBlock[] = [...this.unplaced, ...[...this.rounds.values()].flat()];
    if (answer?.text && (answer.id === undefined || !this.rounds.has(answer.id))) {
      blocks.push({ type: "text", text: answer.text });
    }
    return blocks;
  }
}
