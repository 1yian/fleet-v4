import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../board/bus.ts";
import { CardStore, REVIEW_QUESTION_REMINDER_MS } from "../board/store.ts";
import type { VerifySummary } from "../board/types.ts";
import { HostConfigSchema } from "../config/schema.ts";
import { holdVerificationFailure, recordReviewAnswer, routeFindings } from "./reviewHandoff.ts";
import { runReviewRound } from "./reviewRound.ts";
import { ReviewWorkerTools } from "./reviewWorker.ts";

let home: string;
let cards: CardStore;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "fleet-review-test-"));
  mkdirSync(join(home, "board"));
  cards = new CardStore(home, new EventBus());
});

afterEach(() => {
  cards.close();
  rmSync(home, { recursive: true, force: true });
});

const reviewFinding = { id: "F1", action: "ask-user", severity: "warning", file: "src/a.ts", line: 1, text: "Keep the current default? " + "Context. ".repeat(200) };

function startReview(code: "blocked" | "findings" | "clear" | null = null, builder = cards.create({ mate: "firstmate", title: "Builder", body: "Implement change", project: "fleet-v4", state: "running" })) {
  const head = "a".repeat(40);
  const tools = new ReviewWorkerTools((s) => s);
  cards.recordWorkerReport(builder.id, builder.epoch, {
    status: "in-review", summary: "Patch ready", commit: head, evidence: "Verified the expected behavior",
    checks: [{ command: "bun test", result: "pass" }],
  });
  cards.addEntry(builder.id, { by: `worker:${builder.id}`, kind: "reply", text: "Untyped claim to ignore" });
  const conv = {
    id: 42,
    submit: async ({ content }: { content: string }) => {
      if (builder.state === "running") expect(content).toContain(`Commit: ${head}\nbun test: pass\nVerified the expected behavior`);
      expect(content).not.toContain("Untyped claim to ignore");
      const child = cards.list().find((c) => c.branchFrom === builder.id);
      expect(child).toMatchObject({ state: "held", holder: "reviewer", kindSource: "host:review", project: builder.project, conversationId: "42" });
      expect(cards.pendingWakesByMate()).toEqual([]);
      if (builder.state === "running") expect(cards.enqueueStaleChases({ baseMs: 1, now: Date.now() + 60_000 })).toBe(0);
      expect(cards.pendingWakesByMate()).toEqual([]);
      return {
        wait: async () => {
          if (code) {
            const result = await tools.execute("42", ["verdict", JSON.stringify({ head, code, risk: code === "clear" ? "low" : "high", note: "Review evidence", findings: code === "findings" ? [reviewFinding] : [] })]);
            expect(result.exitCode).toBe(0);
          }
          return { status: "done" };
        },
      };
    },
  };
  return runReviewRound({
    cards, builder, tools, fresh: true, maxRounds: 3, scrub: (s) => s,
    host: HostConfigSchema.parse({ id: "local", label: "Local" }),
    change: { head, base: "b".repeat(40), diff: "", fingerprint: "patch", files: [] },
    router: { resolveReviewer: async () => ({ provider: "test", modelId: "reviewer", thinkingLevel: "low" }) } as never,
    harness: { createConversation: async () => conv } as never,
  });
}

test("starting a review is silent; a blocked verdict wakes only the mate", async () => {
  const round = await startReview("blocked");
  expect(round.verdict.code).toBe("blocked");
  expect(cards.pendingWakesByMate()).toEqual([]);
  holdVerificationFailure(cards, cards.get("c-1")!, { status: "failed", reviewRounds: 1, verdict: round.verdict, updatedAt: Date.now() }, round.verdict.note);
  expect(cards.list({ holder: "reviewer", state: "held" })).toHaveLength(1);
  expect(cards.pendingWakesByMate().map(({ mate }) => mate)).toEqual(["firstmate"]);
  expect(cards.nextWakeBatch("firstmate")?.notes).toEqual([expect.stringContaining("c-1 in-review: Patch ready"), "c-1 review blocked at aaaaaaa · high risk"]);
});

test("code clear awaiting the independent proof read is history only", async () => {
  const round = await startReview("clear");
  expect(round.proofAccepted).toBe(false);
  expect(cards.listEntries("c-1").at(-1)?.meta?.round).toEqual(round);
  expect(cards.nextWakeBatch("firstmate")).toBeNull();
});

test("a review turn without a verdict still wakes only the mate", async () => {
  await expect(startReview(null).catch((err: Error) => {
    holdVerificationFailure(cards, cards.get("c-1")!, { status: "failed", reviewRounds: 0, updatedAt: Date.now() }, err.message);
    throw err;
  })).rejects.toThrow("Review turn ended without a completed typed verdict");
  expect(cards.list({ holder: "reviewer", state: "held" })).toHaveLength(1);
  expect(cards.pendingWakesByMate().map(({ mate }) => mate)).toEqual(["firstmate"]);
  expect(cards.nextWakeBatch("firstmate")?.notes).toEqual([expect.stringContaining("c-1 in-review: Patch ready"), expect.stringContaining("Review turn ended without a completed typed verdict")]);
});

test("ask-user findings wake the mate once; the two-hour backstop never escalates", async () => {
  const builder = cards.create({ mate: "delivery", title: "Builder", body: "Implement change", state: "running" });
  const { verdict } = await startReview("findings", builder);
  expect(cards.pendingWakesByMate()).toEqual([]);
  expect(routeFindings(cards, builder, { status: "failed", verdict, reviewRounds: 1, updatedAt: Date.now() })).toBe(true);
  expect(cards.list({ holder: "captain" })).toEqual([]);
  expect(cards.get(builder.id)).toMatchObject({ state: "held", holder: "delivery" });
  expect(cards.pendingWakesByMate().map(({ mate }) => mate)).toEqual(["delivery"]);
  const wake = cards.nextWakeBatch("delivery")!;
  expect(wake.notes).toEqual([expect.stringContaining("c-1 in-review: Patch ready"), expect.stringContaining(JSON.stringify(verdict.findings))]);
  cards.acknowledgeWakeBatch("delivery", wake.id, wake.notes);
  const now = cards.listRecentWakes()[0]!.deliveredAt;
  expect(cards.enqueueStaleChases({ baseMs: 1, maxCount: 0, now: now + REVIEW_QUESTION_REMINDER_MS - 1 })).toBe(0);
  for (let i = 1; i <= 5; i++) {
    expect(cards.enqueueStaleChases({ baseMs: 1, maxCount: 0, now: now + i * REVIEW_QUESTION_REMINDER_MS })).toBe(1);
    expect(cards.pendingWakesByMate().map(({ mate }) => mate)).toEqual(["delivery"]);
    const reminder = cards.nextWakeBatch("delivery")!;
    expect(reminder.notes).toEqual([expect.stringContaining("Review questions still need your judgment")]);
    expect(cards.enqueueStaleChases({ now: now + (i + 1) * REVIEW_QUESTION_REMINDER_MS })).toBe(0);
    cards.acknowledgeWakeBatch("delivery", reminder.id, reminder.notes);
  }
  expect(cards.list({ holder: "captain" })).toEqual([]);
});

test("a recorded as-built decision allows re-review without a new commit", async () => {
  const builder = cards.create({ mate: "firstmate", title: "Builder", body: "Implement change", state: "held" });
  const round = await startReview("findings", builder);
  const verify: VerifySummary = { status: "failed", verdict: round.verdict, reviewRounds: 1, updatedAt: Date.now() };
  expect(routeFindings(cards, builder, verify)).toBe(true);
  const wake = cards.nextWakeBatch(builder.mate)!;
  cards.acknowledgeWakeBatch(builder.mate, wake.id, wake.notes);
  expect(recordReviewAnswer(cards, cards.get(builder.id)!, "F1", builder.mate, true, "Keep the current default")).toBe(true);
  const reviewed = await startReview("clear", cards.get(builder.id)!);
  expect(reviewed.verdict.code).toBe("clear");
  expect(reviewed.verdict.head).toBe(round.verdict.head);
});

test("legacy review cards migrate without disabling ordinary stale chases", () => {
  const builder = cards.create({ mate: "firstmate", title: "Builder", body: "", project: "fleet-v4", state: "held" });
  const child = cards.create({ mate: builder.mate, title: "Review: Builder", body: "", branchFrom: builder.id, createdBy: "system:review" });
  const dbPath = cards.dbPath;
  cards.close();
  const db = new Database(dbPath);
  db.run("ALTER TABLE cards DROP COLUMN kind_source");
  db.run("DELETE FROM mate_inbox");
  db.close();
  cards = new CardStore(home, new EventBus());

  expect(cards.get(child.id)).toMatchObject({ holder: "reviewer", kindSource: "host:review", project: builder.project });
  expect(cards.enqueueStaleChases({ baseMs: 1, now: Date.now() + 60_000 })).toBe(1);
  expect(cards.pendingWakesByMate().map(({ mate }) => mate)).toEqual(["firstmate"]);
  expect(cards.nextWakeBatch("firstmate")?.notes).toEqual([expect.stringContaining(`${builder.id} Builder - reminder`)]);
});
