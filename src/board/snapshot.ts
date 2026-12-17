import { openUiText } from "../ui/openIntelligentUi.tsx";
import { displayCardRefs } from "./cardIds.ts";
import type { Card } from "./types.ts";

function firstPreviewLine(title: string, source?: string) {
  for (const raw of source?.split("\n") ?? []) {
    const line = raw.trim().replace(/^#+\s+/u, "").replaceAll(/\[([^\]]+)\]\([^)]+\)/gu, "$1").replaceAll(/\*\*|__|`/gu, "");
    if (line && line.toLowerCase() !== title.trim().toLowerCase()) return line;
  }
}

export function cardPreview({ title, body, cardUi }: Pick<Card, "title" | "body" | "cardUi">) {
  const line = firstPreviewLine(title, cardUi?.summary)
    ?? (cardUi?.openui ? firstPreviewLine(title, openUiText(cardUi.openui, cardUi.uiState)) : undefined)
    ?? firstPreviewLine(title, body);
  return line && displayCardRefs(line).slice(0, 4096).replace(/[\uD800-\uDBFF]$/u, "");
}

export function snapshotCard(card: Card) {
  const { id, title, state, project, host, holder, needs, workerStatus, createdAt, updatedAt, snoozeUntil, prUrl, watch, cardUi } = card;
  const row = {
    id, title, state, project, host, holder, needs, workerStatus, createdAt, updatedAt, snoozeUntil, prUrl,
    watch: watch && { endsAt: watch.endsAt, timeoutAt: watch.timeoutAt, live: watch.live },
  };
  if (state === "held" && holder === "captain") return { ...row, body: card.body, cardUi, attachments: card.attachments };
  return { ...row, browserHandoff: cardUi?.browserHandoff, preview: cardPreview(card) };
}

export type DecisionCard = Extract<ReturnType<typeof snapshotCard>, { body: string }>;
export type CardSnapshot = ReturnType<typeof snapshotCard>;
