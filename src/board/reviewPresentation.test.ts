import { expect, test } from "bun:test";
import { boardReviewProgress } from "./reviewPresentation.ts";
import type { Entry } from "./types.ts";

const builder = { id: "c-85", createdBy: "firstmate", branchFrom: null, state: "held" } as const;
const review = { id: "c-105", createdBy: "system:review", branchFrom: builder.id, state: "held" } as const;

function entry(cardId: string, kind: Entry["kind"], text: string, meta: Entry["meta"] = null): Entry {
  return { id: text, cardId, kind, text, meta, internal: false, by: "system:review", createdAt: 100 };
}

test("review progress follows the latest assignment and typed verdict, not the held state", () => {
  const builderEntries = [entry(builder.id, "verify", "Review findings", { round: { verdict: { code: "findings" } } })];
  const reviewEntries = [entry(review.id, "status", "Assigned first-head to model"), entry(review.id, "escalation", "Review findings at first-head")];
  const entries = (id: string) => id === builder.id ? builderEntries : reviewEntries;
  const progress = () => boardReviewProgress([builder, review], entries)[review.id];

  expect(progress()).toBe("findings");
  reviewEntries.push(entry(review.id, "status", "Assigned new-head to model"));
  expect(progress()).toBe("reviewing");
  builderEntries.push(entry(builder.id, "verify", "Review clear", { round: { verdict: { code: "clear" } } }));
  reviewEntries.push(entry(review.id, "escalation", "Review clear at new-head"));
  expect(progress()).toBe("clear");

  reviewEntries.push(entry(review.id, "status", "Assigned proof read to model"));
  expect(progress()).toBe("reviewing");
  reviewEntries.push(entry(review.id, "escalation", "Review open: timed out"));
  expect(progress()).toBe("blocked");
  expect(boardReviewProgress([builder, { ...review, state: "done" }], entries)).toEqual({});
});
