import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../board/bus.ts";
import { CardStore } from "../board/store.ts";
import { HostConfigSchema } from "../config/schema.ts";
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

function startReview(submitBlockedVerdict: boolean) {
  const builder = cards.create({ mate: "firstmate", title: "Builder", body: "Implement change", project: "fleet-v4", state: "running" });
  const head = "a".repeat(40);
  const tools = new ReviewWorkerTools((s) => s);
  const conv = {
    id: 42,
    submit: async () => {
      const child = cards.list().find((c) => c.branchFrom === builder.id);
      expect(child).toMatchObject({ state: "held", holder: "reviewer", kindSource: "host:review", project: builder.project, conversationId: "42" });
      expect(cards.pendingWakesByMate()).toEqual([]);
      expect(cards.enqueueStaleChases(() => "firstmate", { baseMs: 1, now: Date.now() + 60_000 })).toBe(0);
      expect(cards.pendingWakesByMate()).toEqual([]);
      return {
        wait: async () => {
          if (submitBlockedVerdict) {
            const result = await tools.execute("42", ["verdict", JSON.stringify({ head, code: "blocked", risk: "high", note: "Missing evidence", findings: [] })]);
            expect(result.exitCode).toBe(0);
          }
          return { status: "done" };
        },
      };
    },
  };
  return runReviewRound({
    cards, builder, tools, fresh: false, maxRounds: 3, scrub: (s) => s,
    host: HostConfigSchema.parse({ id: "local", label: "Local" }),
    change: { head, base: "b".repeat(40), diff: "", fingerprint: "patch", files: [] },
    router: { resolveReviewer: async () => ({ provider: "test", modelId: "reviewer", thinkingLevel: "low" }) } as never,
    harness: { createConversation: async () => conv } as never,
  });
}

test("starting a review is silent; a blocked verdict wakes only the mate", async () => {
  const round = await startReview(true);
  expect(round.verdict.code).toBe("blocked");
  expect(cards.list({ holder: "reviewer", state: "held" })).toHaveLength(1);
  expect(cards.pendingWakesByMate().map(({ mate }) => mate)).toEqual(["firstmate"]);
  expect(cards.nextWakeBatch("firstmate")?.notes).toEqual([expect.stringContaining("c-1: Review blocked")]);
});

test("a review turn without a verdict still wakes only the mate", async () => {
  await expect(startReview(false)).rejects.toThrow("Review turn ended without a completed typed verdict");
  expect(cards.list({ holder: "reviewer", state: "held" })).toHaveLength(1);
  expect(cards.pendingWakesByMate().map(({ mate }) => mate)).toEqual(["firstmate"]);
  expect(cards.nextWakeBatch("firstmate")?.notes).toEqual([expect.stringContaining("Review turn ended without a completed typed verdict")]);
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
  expect(cards.enqueueStaleChases(() => null, { baseMs: 1, now: Date.now() + 60_000 })).toBe(1);
  expect(cards.pendingWakesByMate().map(({ mate }) => mate)).toEqual(["firstmate"]);
  expect(cards.nextWakeBatch("firstmate")?.notes).toEqual([expect.stringContaining(`${builder.id} Builder - reminder`)]);
});
