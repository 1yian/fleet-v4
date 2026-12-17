import { openUiText } from "../ui/openIntelligentUi.tsx";
import { displayCardRefs } from "./cardIds.ts";
import type { Card } from "./types.ts";

const previewLimit = 4096;
function firstPreviewLine(title: string, source?: string) {
  for (const [raw] of source?.matchAll(/[^\n]+/gu) ?? []) {
    const line = raw.trim().slice(0, 2 * previewLimit).replace(/^#+\s+/u, "").replaceAll(/\[([^\]]+)\]\([^)]+\)/gu, "$1").replaceAll(/\*\*|__|`/gu, "");
    if (line && line.toLowerCase() !== title.trim().toLowerCase()) return line;
  }
}

export function cardPreview({ title, body, cardUi }: Pick<Card, "title" | "body" | "cardUi">) {
  const line = firstPreviewLine(title, cardUi?.summary)
    ?? (cardUi?.openui ? firstPreviewLine(title, openUiText(cardUi.openui, cardUi.uiState)) : undefined)
    ?? firstPreviewLine(title, body);
  return line && displayCardRefs(line).slice(0, previewLimit).replace(/[\uD800-\uDBFF]$/u, "");
}

export function createCardSnapshotter() {
  const previews = new Map<string, { updatedAt: number; preview?: string }>();
  return (card: Card) => {
    const { id, title, state, project, host, holder, needs, workerStatus, createdAt, updatedAt, snoozeUntil, prUrl, watch, cardUi } = card;
    const row = {
      id, title, state, project, host, holder, needs, workerStatus, createdAt, updatedAt, snoozeUntil, prUrl,
      watch: watch && { endsAt: watch.endsAt, timeoutAt: watch.timeoutAt, live: watch.live },
    };
    if (state === "held" && holder === "captain") return { ...row, body: card.body, cardUi, attachments: card.attachments };
    let cached = previews.get(id);
    if (cached?.updatedAt !== updatedAt) {
      cached = { updatedAt, preview: cardPreview(card) };
      previews.set(id, cached);
    }
    return { ...row, browserHandoff: cardUi?.browserHandoff, preview: cached.preview };
  };
}

export type CardSnapshot = ReturnType<ReturnType<typeof createCardSnapshotter>>;
export type DecisionCard = Extract<CardSnapshot, { body: string }>;
