import type { Card, Entry } from "./types.ts";
import type { ReviewRound } from "../runner/verify.ts";

export type ReviewProgress = "reviewing" | ReviewRound["verdict"]["code"];

export function reviewBuilderId(card: Pick<Card, "createdBy" | "branchFrom">): string | null {
  return card.createdBy === "system:review" ? card.branchFrom : null;
}

// A review tracking card stays held by the reviewer across rounds. Expose only
// the current phase, not its transcript or earlier verdicts, in the board payload.
export function boardReviewProgress(
  cards: readonly Pick<Card, "id" | "createdBy" | "branchFrom" | "state">[], listEntries: (id: string) => readonly Entry[],
): Record<string, ReviewProgress> {
  const progress: Record<string, ReviewProgress> = {};
  for (const card of cards) {
    const builderId = reviewBuilderId(card);
    if (!builderId || card.state === "done" || card.state === "canceled") continue;
    const latest = listEntries(card.id).findLast((entry) => entry.by === "system:review" &&
      (entry.kind === "escalation" || (entry.kind === "status" && entry.text.startsWith("Assigned "))));
    if (latest?.kind === "status") progress[card.id] = "reviewing";
    else if (latest?.text.startsWith("Review open:")) progress[card.id] = "blocked";
    else {
      const round = listEntries(builderId).findLast((entry) => entry.by === "system:review" && entry.kind === "verify" && entry.meta?.round)?.meta?.round as ReviewRound | undefined;
      if (round?.verdict) progress[card.id] = round.verdict.code;
    }
  }
  return progress;
}
