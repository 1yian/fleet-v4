import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAxi, type AxiBackend } from "../axi/engine.ts";
import { FleetRuntime } from "../harness/runtime.ts";
import { routeFindings } from "../harness/reviewHandoff.ts";
import { reviewSummary, type ReviewVerdict } from "../runner/reviewVerdict.ts";
import { EventBus } from "./bus.ts";
import { CardStore } from "./store.ts";

let home: string;
let cards: CardStore;
const mate = "firstmate";
const base = { mate, title: "Builder", body: "" };
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "fleet-wakes-"));
  mkdirSync(join(home, "board"));
  cards = new CardStore(home, new EventBus());
});
afterEach(() => { cards.close(); rmSync(home, { recursive: true, force: true }); });
function drain() {
  const batch = cards.nextWakeBatch(mate);
  if (!batch) return [];
  cards.acknowledgeWakeBatch(mate, batch.id, batch.notes);
  return batch.notes;
}

test("decisions move from lane to parent to First Mate; only First Mate emits", () => {
  cards.close();
  cards = new CardStore(home, new EventBus(), undefined, undefined, id => id === "build" ? "delivery" : "firstmate");
  const { id } = cards.create({ ...base, mate: "build" });
  for (const by of ["system:board", "worker:c-1", "delivery"]) {
    expect(() => cards.create({ ...base, holder: "captain", createdBy: by })).toThrow("Only First Mate");
    expect(() => cards.hold(id, "captain", { by })).toThrow("Only First Mate");
  }
  expect(() => cards.hold(id, "captain", { by: mate })).toThrow("one level");
  expect(() => cards.hold(id, mate, { by: "build" })).toThrow("one level");
  cards.enqueueStaleChases({ baseMs: 1, maxCount: 0, now: Date.now() + 1000 });
  expect(cards.get(id)?.holder).toBe("delivery");
  expect(cards.hold(id, "build", { by: "delivery" })?.holder).toBe("build");
  cards.hold(id, "delivery", { by: "build" });
  cards.hold(id, mate, { by: "delivery" });
  expect(() => cards.hold(id, "delivery", { by: mate })).toThrow("never down");
  expect(() => cards.hold(id, "captain", { by: "system:chase" })).toThrow("Only First Mate");
  expect(cards.hold(id, "captain", { by: mate })?.mate).toBe("build");
});

test.each(["system:review", "system:verify", "system:landing", "system:runner", "system:lease", "system:board", "board", "captain"])("%s can hand a held card back to its owning mate", by => {
  cards.close();
  cards = new CardStore(home, new EventBus(), undefined, undefined, id => id === "build" ? "delivery" : "firstmate");
  const card = cards.create({ ...base, mate: "build" });
  cards.hold(card.id, "delivery", { by: "build" });
  cards.hold(card.id, mate, { by: "delivery" });
  expect(() => cards.hold(card.id, "delivery", { by })).toThrow("never down");
  if (by !== "captain") expect(() => cards.hold(card.id, "captain", { by })).toThrow("Only First Mate");
  expect(cards.hold(card.id, card.mate, { by })?.holder).toBe(card.mate);
});

test("only review tracking cards can be held by a reviewer", () => {
  const builder = cards.create(base);
  expect(() => cards.hold(builder.id, "reviewer", { by: "system:review" })).toThrow("never down");
});

test("only actionable held cards are chased", () => {
  const need = cards.create({ ...base, state: "queued" });
  cards.create({ ...base, needs: [need.id], state: "held" });
  const parent = cards.create(base);
  cards.create({ ...base, holder: "captain", branchFrom: parent.id });
  const pipeline = cards.create(base);
  cards.claimCard(need.id);
  const actionable = cards.create(base);
  cards.enqueueStaleChases({ now: Date.now() + 3_600_000, pipelineActive: id => id === pipeline.id });
  expect(drain()).toEqual([expect.stringContaining(`${actionable.id} Builder - reminder`)]);
});

test("declared wait persists and releases exactly one deadline backstop", () => {
  const { id } = cards.create(base);
  const { wait } = cards.setWait(id, mate, { reason: "upstream" });
  cards.close(); cards = new CardStore(home, new EventBus());
  expect(cards.get(id)?.wait).toEqual(wait);
  const tick = (now: number) => cards.enqueueStaleChases({ now });
  tick(wait!.until - 1);
  expect(drain()).toEqual([]);
  tick(wait!.until); tick(wait!.until);
  expect(drain()).toEqual([`${id} still waiting on upstream after 4h`]);
  expect(cards.get(id)?.wait).toBeNull();
});

test("mate-only AXI wait supports deadline, clear, and idempotent linked trigger", async () => {
  const { id } = cards.create(base);
  const backend = { setWait: cards.setWait.bind(cards) } as AxiBackend;
  const args = ["wait", id, "--on", "release", "--trigger", "t-3", "--until", "2h"];
  const principal = { role: "mate", mateId: mate } as const;
  expect((await runAxi({ role: "worker", cardId: id, mateId: mate, convId: "1", epoch: 1 }, backend, args)).exitCode).not.toBe(0);
  expect((await runAxi(principal, backend, args)).exitCode).toBe(0);
  const wait = cards.get(id)!.wait!;
  expect(wait).toMatchObject({ reason: "release", trigger: "t-3", declaredBy: mate });
  expect(Math.abs(wait.until - wait.at - 7_200_000)).toBeLessThan(1000);
  cards.fireWaitTrigger("other"); expect(drain()).toEqual([]);
  cards.fireWaitTrigger("t-3"); cards.fireWaitTrigger("t-3");
  expect(drain()).toEqual([expect.stringContaining("trigger fired")]);
  expect((await runAxi(principal, backend, args)).exitCode).toBe(0);
  expect((await runAxi(principal, backend, ["wait", id, "--clear"])).exitCode).toBe(0);
  expect(cards.get(id)?.wait).toBeNull();
  expect(drain()).toHaveLength(1);
});

test("worker, captain and verification activity release waits with one notice", async () => {
  const { id } = cards.create(base);
  const wait = () => cards.setWait(id, mate, { reason: "gate" });
  for (const by of [`worker:${id}`, "captain"]) {
    wait(); cards.addEntry(id, { by, kind: "reply", text: "updated" });
    expect(cards.get(id)?.wait).toBeNull(); expect(drain()).toHaveLength(1);
  }
  wait(); cards.updateExecution(id, { verify: { status: "failed", reviewRounds: 0, updatedAt: Date.now() } });
  cards.hold(id, mate, { by: "system:verify", reason: "Evidence missing" });
  expect(cards.get(id)?.wait).toBeNull(); expect(drain()).toEqual([expect.stringContaining("Evidence missing")]);
  cards.hold(id, "captain", { by: mate });
  wait();
  await FleetRuntime.prototype.resolveCaptainCard.call({ cards } as FleetRuntime, id, { reply: "retry" });
  expect(cards.get(id)?.wait).toBeNull();
  expect(drain()).toEqual([`${id} captain decision: Reply: retry`]);
});

test("batch deduplication preserves distinct card events; closure suppresses even a retry batch", () => {
  const { id } = cards.create(base);
  for (const note of ["result 1", "result 1", "result 2"]) cards.enqueueSystemWake(mate, "review.ready", note, { cardId: id });
  expect(cards.nextWakeBatch(mate)?.notes).toEqual(["result 1", "result 2"]);
  cards.closeCard(id, "landed"); expect(drain()).toEqual([]);
  const canceled = cards.create(base);
  cards.enqueueSystemWake(mate, "card.dependency_canceled", "dependency canceled", { cardId: canceled.id });
  cards.cancelCard(canceled.id, "obsolete"); expect(drain()).toEqual([]);
  cards.enqueueSystemWake(mate, "card.reopened", "reopened", { cardId: id }); expect(drain()).toEqual(["reopened"]);
});

test("review auto-fix stays silent; question and clear notes belong to the builder", () => {
  const builder = cards.create(base);
  const finding = { severity: "warning", action: "auto-fix", id: "f1", file: "a", line: 1, text: "details" } as const;
  const v: ReviewVerdict = { head: "2c3e436".padEnd(40, "0"), code: "findings", risk: "low", note: "note", findings: [finding] };
  const verify = { status: "failed", reviewRounds: 1, updatedAt: Date.now(), verdict: v } as const;
  expect(routeFindings(cards, builder, verify)).toBe(true); expect(drain()).toEqual([]);
  v.findings = [{ ...finding, action: "ask-user" }];
  cards.hold(builder.id, mate, { by: mate });
  cards.setWait(builder.id, mate, { reason: "Waiting for review" });
  const escalated = cards.hold(builder.id, "captain", { by: mate })!;
  expect(routeFindings(cards, escalated, verify)).toBe(true);
  expect(cards.list({ holder: "captain" })).toEqual([]);
  expect(cards.get(builder.id)).toMatchObject({ state: "held", holder: mate, wait: null });
  expect(drain()).toEqual([expect.stringContaining(`${builder.id}: Review questions for your judgment`)]);
  expect(reviewSummary({ ...v, code: "clear", findings: [{ ...finding, severity: "info", action: "no-op" }] })).toBe("review clear at 2c3e436 · low risk · 1 info note");
});
