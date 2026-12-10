import { createContext } from "react";
import type { Card } from "./types.ts";

export type CardStatus = Card["state"] | "captain" | "snoozed" | "on-hold" | "in-review" | "ready-to-merge";

export const CARD_STATUS_LABELS: Record<CardStatus, string> = {
  running: "Running", "in-review": "In review", "ready-to-merge": "Ready to merge", queued: "Queued", waiting: "Waiting on dependencies",
  "on-hold": "On hold", held: "Needs mate attention", captain: "Waiting on captain", snoozed: "Snoozed",
  watching: "Watching", done: "Done", canceled: "Canceled",
};

export const STATUS_URGENCY: Record<CardStatus, number> = {
  captain: 11, held: 10, "ready-to-merge": 9, "in-review": 8, running: 7, queued: 6, waiting: 5, "on-hold": 4, watching: 3, snoozed: 2, done: 1, canceled: 0,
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
