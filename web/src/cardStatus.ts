import { reviewBuilderId, type ReviewProgress } from "../../src/board/reviewPresentation.ts";
import type { Card } from "./types.ts";

export type CardStatus = Card["state"] | "captain" | "snoozed" | "declared-wait" | "on-hold"
  | "reviewing" | "review-builder" | "review-mate" | "review-passed" | "review-blocked";

export const CARD_STATUS_LABELS: Record<CardStatus, string> = {
  running: "Running",
  queued: "Queued",
  waiting: "Waiting on dependencies",
  "declared-wait": "Waiting",
  "on-hold": "On hold",
  held: "Needs mate attention",
  captain: "Waiting on captain",
  snoozed: "Snoozed",
  done: "Done",
  canceled: "Canceled",
  reviewing: "Reviewing",
  "review-builder": "Waiting on builder",
  "review-mate": "Waiting on First Mate",
  "review-passed": "Passed",
  "review-blocked": "Review blocked",
};

type StatusCard = Pick<Card, "state" | "holder" | "snoozeUntil"> & Partial<Pick<Card, "createdBy" | "branchFrom">>;
type Builder = Pick<Card, "state" | "holder" | "verify">;

export const isMateHolder = (holder: string, laneIds?: ReadonlySet<string>) => holder === "firstmate" || laneIds?.has(holder) === true;

export function cardStatus(card: StatusCard, now = Date.now(), laneIds?: ReadonlySet<string>, builder?: Builder, progress?: ReviewProgress): CardStatus {
  if (card.state === "done" || card.state === "canceled") return card.state;
  if (card.createdBy === "system:review" && card.branchFrom) {
    const verdict = builder?.verify?.verdict;
    const phase = progress ?? verdict?.code;
    if (phase === "clear") return "review-passed";
    if (phase === "blocked") return "review-blocked";
    if (phase === "findings") {
      if (builder?.state === "held" && isMateHolder(builder.holder, laneIds) && builder.verify?.awaitingReviewAnswers &&
          verdict?.findings.some((f) => f.action === "ask-user")) return "review-mate";
      return builder?.state === "held" && builder.verify?.status === "failed" ? "review-blocked" : "review-builder";
    }
    return "reviewing";
  }
  if (card.state !== "held") return card.state;
  if (card.holder === "captain") return card.snoozeUntil !== null && card.snoozeUntil > now ? "snoozed" : "captain";
  return isMateHolder(card.holder, laneIds) ? "held" : "on-hold";
}

export function boardCardStatus(cards: readonly Card[], laneIds: ReadonlySet<string>, progress?: Readonly<Record<string, ReviewProgress>>) {
  const byId = new Map(cards.map((card) => [card.id, card]));
  return (card: Card) => {
    const builderId = reviewBuilderId(card);
    return cardStatus(card, Date.now(), laneIds, builderId ? byId.get(builderId) : undefined, progress?.[card.id]);
  };
}

// Attention comes before progress; deferred and closed cards never mask active work.
export const STATUS_URGENCY: Record<CardStatus, number> = {
  captain: 7,
  held: 6,
  "review-mate": 6,
  running: 5,
  reviewing: 5,
  queued: 4,
  waiting: 3,
  "declared-wait": 3,
  "on-hold": 3,
  "review-builder": 3,
  "review-blocked": 3,
  snoozed: 2,
  done: 1,
  "review-passed": 1,
  canceled: 0,
};
