import { createContext } from "react";
import { reviewBuilderId, type MergeItem, type ReviewProgress } from "../../src/board/types.ts";
import type { Card } from "./types.ts";

export type CardStatus = Card["state"] | "captain" | "snoozed" | "on-hold" | "reviewing" | "review-builder" | "review-mate" | "review-passed" | "review-blocked";

export const CARD_STATUS_LABELS: Record<CardStatus, string> = {
  running: "Running", queued: "Queued", waiting: "Waiting on dependencies", "on-hold": "On hold", held: "Needs mate attention",
  captain: "Waiting on captain", snoozed: "Snoozed", done: "Done", canceled: "Canceled",
  reviewing: "Reviewing", "review-builder": "Waiting on builder", "review-mate": "Waiting on First Mate", "review-passed": "Passed", "review-blocked": "Review blocked",
};

export const STATUS_URGENCY: Record<CardStatus, number> = {
  captain: 7, held: 6, "review-mate": 6, running: 5, reviewing: 5, queued: 4, waiting: 3, "on-hold": 3,
  "review-builder": 3, "review-blocked": 3, snoozed: 2, done: 1, "review-passed": 1, canceled: 0,
};

export const isMateHolder = (holder: string, laneIds?: ReadonlySet<string>) => holder === "firstmate" || laneIds?.has(holder) === true;

export function cardStatus(card: Pick<Card, "state" | "holder" | "snoozeUntil" | "createdBy" | "branchFrom">, now = Date.now(), laneIds?: ReadonlySet<string>, builder?: Pick<Card, "state" | "holder" | "verify">, progress?: ReviewProgress): CardStatus {
  if (card.state === "done" || card.state === "canceled") return card.state;
  if (reviewBuilderId(card)) {
    const verdict = builder?.verify?.verdict, phase = progress ?? verdict?.code;
    if (phase === "clear") return "review-passed";
    if (phase === "blocked") return "review-blocked";
    if (phase === "findings") {
      if (builder?.state === "held" && isMateHolder(builder.holder, laneIds) && builder.verify?.awaitingReviewAnswers && verdict?.findings.some((f) => f.action === "ask-user")) return "review-mate";
      return builder?.state === "held" && builder.verify?.status === "failed" ? "review-blocked" : "review-builder";
    }
    return "reviewing";
  }
  if (card.state !== "held") return card.state;
  if (card.holder === "captain") return card.snoozeUntil !== null && card.snoozeUntil > now ? "snoozed" : "captain";
  return isMateHolder(card.holder, laneIds) ? "held" : "on-hold";
}

export function boardCardStatus(cards: readonly Card[], laneIds: ReadonlySet<string>, progress?: Readonly<Record<string, ReviewProgress>>) {
  const byId = new Map(cards.map((c) => [c.id, c]));
  return (card: Card) => {
    const bId = reviewBuilderId(card);
    return cardStatus(card, Date.now(), laneIds, bId ? byId.get(bId) : undefined, progress?.[card.id]);
  };
}

export const BoardCardStatus = createContext<(card: Card) => CardStatus>((card) => cardStatus(card));

export function queueStatus(card: Pick<Card, "id" | "project" | "state" | "holder" | "verify">, rows: readonly MergeItem[] = []) {
  if (card.state === "done" || card.state === "canceled") return;
  const project = rows.filter((r) => r.project === card.project);
  const item = project.find((r) => r.kind === "card" && r.id === card.id);
  if (!item) return;
  if (item.phase === "pending") return card.state === "held" ? undefined : ({ label: "Merge queue · Pending", status: "queued" } as const);
  if (item.phase === "ready" && card.holder === "merge-queue" && card.verify?.status === "landing") return { label: "Landing", status: "running" } as const;
  return { label: `In merge queue · #${project.filter((r) => r.phase !== "pending").indexOf(item) + 1}`, status: "queued" } as const;
}
