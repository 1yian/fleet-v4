import { createContext } from "react";
import type { Card } from "./types.ts";

export type CardStatus = Card["state"] | "captain" | "snoozed" | "on-hold" | "in-review" | "ready-to-merge";

export const CARD_STATUS_LABELS: Record<CardStatus, string> = {
  running: "Running", "in-review": "In review", "ready-to-merge": "Ready to merge", queued: "Queued", waiting: "Waiting on dependencies",
  "on-hold": "On hold", held: "Needs mate attention", captain: "Waiting on captain", snoozed: "Snoozed",
  watching: "Watching", done: "Done", canceled: "Canceled",
};

export const STATUS_URGENCY: Record<CardStatus, number> = {
  watching: 2, captain: 7, "ready-to-merge": 6, held: 6, "in-review": 5, running: 5, queued: 4, waiting: 3, "on-hold": 3, snoozed: 2, done: 1, canceled: 0,
};

export const isMateHolder = (holder: string, laneIds?: ReadonlySet<string>) => holder === "firstmate" || laneIds?.has(holder) === true;

export function cardStatus(card: Pick<Card, "state" | "holder" | "snoozeUntil" | "workerStatus">, now = Date.now(), laneIds?: ReadonlySet<string>): CardStatus {
  if (card.state === "done" || card.state === "canceled") return card.state;
  if (card.state === "running") return card.workerStatus === "in-review" ? "in-review" : "running";
  if (card.state !== "held") return card.state;
  if (card.holder === "captain") return card.snoozeUntil !== null && card.snoozeUntil > now ? "snoozed" : "captain";
  if (card.workerStatus === "ready-to-merge") return "ready-to-merge";
  return isMateHolder(card.holder, laneIds) ? "held" : "on-hold";
}

export function boardCardStatus(_cards: readonly Card[], laneIds: ReadonlySet<string>) {
  return (card: Card) => cardStatus(card, Date.now(), laneIds);
}

export const BoardCardStatus = createContext<(card: Card) => CardStatus>((card) => cardStatus(card));
