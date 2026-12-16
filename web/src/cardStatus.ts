import type { Card } from "./types.ts";

export type CardStatus = Card["state"] | "captain" | "snoozed" | "on-hold" | "in-review" | "ready-to-merge";

export const CARD_STATUS_LABELS: Record<CardStatus, string> = {
  running: "Running", "in-review": "In review", "ready-to-merge": "Ready to merge", queued: "Queued", waiting: "Waiting on dependencies",
  "on-hold": "On hold", held: "Needs mate attention", captain: "Waiting on captain", snoozed: "Snoozed",
  watching: "Watching", done: "Done", canceled: "Canceled",
};

export function cardStatus(card: Pick<Card, "state" | "holder" | "snoozeUntil" | "workerStatus">, now = Date.now()): CardStatus {
  if (card.state === "done" || card.state === "canceled") return card.state;
  if (card.state === "running") return card.workerStatus === "in-review" ? "in-review" : "running";
  if (card.state !== "held") return card.state;
  if (card.holder === "captain") return card.snoozeUntil !== null && card.snoozeUntil > now ? "snoozed" : "captain";
  if (card.workerStatus === "ready-to-merge") return "ready-to-merge";
  return card.holder === "firstmate" ? "held" : "on-hold";
}
