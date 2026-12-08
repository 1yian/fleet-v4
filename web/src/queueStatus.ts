import type { MergeItem } from "../../src/board/mergeQueue.ts";
import type { Card } from "./types.ts";

export function queueStatus(card: Pick<Card, "id" | "project" | "state" | "holder" | "verify">, rows: readonly MergeItem[] = []) {
  if (card.state === "done" || card.state === "canceled") return;
  const project = rows.filter(row => row.project === card.project);
  const item = project.find(row => row.kind === "card" && row.id === card.id);
  if (!item) return;
  if (item.phase === "pending") {
    // A yielded card can require human input before it is eligible again.
    if (card.state === "held") return;
    return { label: "Merge queue · Pending", status: "queued" } as const;
  }
  if (item.phase === "ready" && card.holder === "merge-queue" && card.verify?.status === "landing") {
    return { label: "Landing", status: "running" } as const;
  }
  const position = project.filter(row => row.phase !== "pending").indexOf(item) + 1;
  return { label: `In merge queue · #${position}`, status: "queued" } as const;
}
