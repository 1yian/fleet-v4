import type { Card } from "./types.ts";

export function firstPreviewLine(title: string, source?: string) {
  for (const raw of source?.split("\n") ?? []) {
    const line = raw.trim().replace(/^#+\s+/u, "").replaceAll(/\[([^\]]+)\]\([^)]+\)/gu, "$1").replaceAll(/\*\*|__|`/gu, "");
    if (line && line.toLowerCase() !== title.trim().toLowerCase()) return line;
  }
}

export function previewInputs({ title, body, cardUi }: Card) {
  const summary = firstPreviewLine(title, cardUi?.summary);
  return {
    preview: summary || firstPreviewLine(title, body),
    previewUi: !summary && cardUi?.openui ? { openui: cardUi.openui, uiState: cardUi.uiState } : undefined,
  };
}

export function snapshotCard(card: Card) {
  const { id, title, state, project, host, holder, needs, workerStatus, createdAt, updatedAt, snoozeUntil, prUrl, watch, cardUi } = card;
  if (state === "held" && holder === "captain") return card;
  return {
    id, title, state, project, host, holder, needs, workerStatus, createdAt, updatedAt, snoozeUntil, prUrl,
    watch: watch && { endsAt: watch.endsAt, timeoutAt: watch.timeoutAt, live: watch.live },
    browserHandoff: cardUi?.browserHandoff, ...previewInputs(card),
  };
}

export type CardSnapshot = ReturnType<typeof snapshotCard>;
