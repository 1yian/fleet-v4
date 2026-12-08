import type { Card } from "./types.ts";

export type CardStatus = Card["state"] | "captain" | "snoozed" | "declared-wait";

export const CARD_STATUS_LABELS: Record<CardStatus, string> = {
  running: "Running",
  queued: "Queued",
  waiting: "Waiting on dependencies",
  "declared-wait": "Waiting",
  held: "Needs mate attention",
  captain: "Waiting on captain",
  snoozed: "Snoozed",
  done: "Done",
  canceled: "Canceled",
};

export function cardStatus(card: Pick<Card, "state" | "holder" | "snoozeUntil">, now = Date.now()): CardStatus {
  if (card.state !== "held" || card.holder !== "captain") return card.state;
  return card.snoozeUntil !== null && card.snoozeUntil > now ? "snoozed" : "captain";
}

// Attention comes before progress; deferred and closed cards never mask active work.
export const STATUS_URGENCY: Record<CardStatus, number> = {
  captain: 7,
  held: 6,
  running: 5,
  queued: 4,
  waiting: 3,
  "declared-wait": 3,
  snoozed: 2,
  done: 1,
  canceled: 0,
};
