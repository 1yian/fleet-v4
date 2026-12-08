import { expect, test } from "bun:test";
import type { ReviewRound } from "../runner/verify.ts";
import { findingsStreak, runReviewRound } from "./reviewRound.ts";

function round(code: ReviewRound["verdict"]["code"], head = "old", base = "main"): ReviewRound {
  return { round: 4, model: "test", base, fingerprint: "old patch", proofAccepted: code === "clear", verdict: { code, head, findings: [], note: "test", risk: "low" } };
}
function review(history: ReviewRound[], head: string, base: string, fingerprint: string) {
  return runReviewRound({ builder: { id: "builder" }, maxRounds: 2, change: { head, base, fingerprint },
    cards: { listEntries: () => history.map((r) => ({ kind: "verify", by: "system:review", meta: { round: r } })), addEntry: () => {}, list: () => { throw new Error("review requested"); } },
  } as unknown as Parameters<typeof runReviewRound>[0]);
}

test("accepted proof on the assigned head or an identical rebased patch survives the cap", async () => {
  const clear = round("clear");
  expect(await review([clear], "old", "advanced", "different")).toEqual(clear);
  expect(await review([clear], "rebased", "advanced", "old patch")).toMatchObject({ proofAccepted: true, verdict: { code: "clear", head: "rebased" } });
  await expect(review([clear], "rebased", "advanced", "different")).rejects.toThrow("review requested");
});

test("accepted host proof does not carry to a different head even for an identical patch", async () => {
  const clear = { ...round("clear"), proofAuthor: "mate:firstmate", proofEntryId: "proof-entry" };
  expect(await review([clear], "old", "main", "old patch")).toEqual(clear);
  expect(await review([clear], "rebased", "main", "old patch")).toMatchObject({ proofAccepted: false, verdict: { code: "clear", head: "rebased" } });
});

test("budget counts consecutive code findings, not lifetime rounds, proof reads or base deltas", async () => {
  const findings = [round("findings"), round("findings", "fix")];
  await expect(review(findings, "fix2", "main", "new patch")).rejects.toThrow("Reached max review rounds (2)");
  await expect(review(findings, "rebased", "advanced", "new patch")).rejects.toThrow("review requested");
  expect(findingsStreak([...findings, round("clear"), round("findings"), round("findings", "rebased", "advanced")])).toBe(0);
  await expect(review([...findings, round("clear"), round("findings", "new")], "fix", "main", "new patch")).rejects.toThrow("review requested");
});
