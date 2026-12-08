import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../board/bus.ts";
import { CardStore } from "../board/store.ts";
import { DecisionLayer } from "../decisions/decide.ts";
import type { ModelRouter } from "../router/modelRouter.ts";
import type { SecretScrubber } from "../security/secretScrubber.ts";
import { DreamingService } from "./dreaming.ts";
import { InitiativeGrouping } from "./initiativeGrouping.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });
function fixture(choice: string, replies: Array<string | (() => string)> = []) {
  const home = mkdtempSync(join(tmpdir(), "fleet-group-"));
  mkdirSync(join(home, "board"));
  const bus = new EventBus();
  const cards = new CardStore(home, bus);
  cleanup.push(() => { cards.close(); rmSync(home, { recursive: true, force: true }); });
  const router = {
    useTypeSafe: true, recordUsage() {},
    models: { getModelOfType: () => choice === "unavailable" ? null : ({}), checkAuth: () => true, classify: () => ({ stopReason: "stop", answers: { choice: { type: "choice", choice, confidence: 0.95 } } }) },
    completeText: () => {
      const reply = replies.shift();
      return { text: typeof reply === "function" ? reply() : reply ?? "", selection: { provider: "test", modelId: "test" } };
    },
  } as unknown as ModelRouter;
  const scrubber = { scrubText: (s: string) => s } as SecretScrubber;
  const grouping = new InitiativeGrouping(cards, new DecisionLayer(router), router, bus, scrubber);
  const dream = new DreamingService({ cards, router, bus, scrubber, memoryDir: home });
  const create = (title = "A task") => cards.create({ title, mate: "m", body: title });
  const wait = (type: string, matches: (data: Record<string, unknown>) => boolean = () => true) => new Promise<Record<string, unknown>>(resolve => {
    const off = bus.subscribe(event => { if (event.type === type && matches(event.data)) { off(); resolve(event.data); } });
  });
  return { cards, bus, grouping, dream, create, wait };
}

for (const choice of ["init-test", "none", "unclear", "unavailable"]) {
  test(`card.created: ${choice}`, async () => {
    const fallback = choice === "unclear" || choice === "unavailable";
    const f = fixture(choice, fallback ? ["init-test"] : []);
    f.cards.upsertInitiative({ id: "init-test", title: "Existing", mate: "m" });
    for (const title of ["One", "Two"]) f.cards.assignCardInitiative(f.create(title).id, "init-test");
    cleanup.push(f.grouping.start());
    const decision = f.wait("initiative.decision");
    const card = f.create();
    expect(card.initiativeId).toBeNull();
    const event = await decision;
    expect(event.cardId).toBe(card.id);
    expect(event.method).toBe(fallback ? "llm" : "classifier");
    const id = f.cards.get(card.id)!.initiativeId;
    expect(id).toBe(choice === "none" ? null : "init-test");
  });
}

test("card.created leaves the first card ungrouped, then pairs it when a related card arrives", async () => {
  const f = fixture("pair-0", ['{"title":"OAuth rollout","summary":"Ship OAuth"}']);
  cleanup.push(f.grouping.start());
  const first = f.create("Build OAuth callback");
  await f.grouping.enqueue(first.id);
  expect(f.cards.get(first.id)?.initiativeId).toBeNull();
  expect(f.cards.listInitiatives()).toEqual([]);
  const second = f.create("Document OAuth rollout");
  const decision = await f.wait("initiative.decision", data => data.cardId === second.id);
  const [initiative] = f.cards.listInitiatives();
  expect(decision.initiativeId).toBe(initiative?.id);
  expect(initiative?.title).toBe("OAuth rollout");
  expect(f.cards.list({ initiativeId: initiative!.id }).map(c => c.id).sort()).toEqual([first.id, second.id].sort());
});

test("related-card search leaves unmatched cards ungrouped and excludes manual unassignments", async () => {
  const f = fixture("none");
  const first = f.create("OAuth rollout");
  const second = f.create("Clean up CSS");
  await f.grouping.enqueue(second.id);
  expect(f.cards.listInitiatives()).toEqual([]);
  expect(f.cards.list({ initiativeId: null }).map(c => c.id).sort()).toEqual([first.id, second.id].sort());

  const blocked = fixture("pair-0", ['{"title":"OAuth","summary":"Ship OAuth"}']);
  const locked = blocked.create("OAuth rollout");
  blocked.cards.assignCardInitiative(locked.id, null);
  await blocked.grouping.enqueue(blocked.create("OAuth callback").id);
  expect(blocked.cards.listInitiatives()).toEqual([]);
  expect(blocked.cards.get(locked.id)?.initiativeSource).toBe("manual");
});

test("does not create a pair if its peer is manually unassigned during naming", async () => {
  const replies: Array<() => string> = [];
  const f = fixture("pair-0", replies);
  const peer = f.create("OAuth rollout");
  const incoming = f.create("OAuth callback");
  replies.push(() => {
    f.cards.assignCardInitiative(peer.id, null);
    return '{"title":"OAuth","summary":"Ship OAuth"}';
  });
  await f.grouping.enqueue(incoming.id);
  expect(f.cards.listInitiatives()).toEqual([]);
  expect(f.cards.get(incoming.id)?.initiativeId).toBeNull();
  expect(f.cards.get(peer.id)).toMatchObject({ initiativeId: null, initiativeSource: "manual" });
});

test("startup backfill inherits dependency and skips manually cleared and closed cards", async () => {
  const f = fixture("none");
  const initiative = f.cards.upsertInitiative({ title: "Parent", mate: "m" });
  const parent = f.create();
  f.cards.assignCardInitiative(parent.id, initiative.id);
  f.cards.assignCardInitiative(f.create().id, initiative.id);
  const manual = f.create();
  f.cards.assignCardInitiative(manual.id, null);
  f.cards.create({ title: "closed", mate: "m", body: "", state: "done" });
  const child = f.cards.create({ title: "child", mate: "m", body: "", needs: [parent.id] });
  const decision = f.wait("initiative.decision");
  cleanup.push(f.grouping.start());
  expect(await decision).toMatchObject({ cardId: child.id, method: "dependency", initiativeId: initiative.id });
  expect(f.cards.get(child.id)?.initiativeSource).toBe("auto");
  expect(f.bus.recent().filter(e => e.type === "initiative.decision")).toHaveLength(1);
});

test("recluster merges, splits and renames but cannot move manual cards even if set during inference", async () => {
  const replies: string[] = [];
  const f = fixture("none", replies);
  const old = f.cards.upsertInitiative({ title: "Old", mate: "m" });
  const dest = f.cards.upsertInitiative({ title: "Target", mate: "m" });
  const [locked, moving, a, b] = [f.create(), f.create(), f.create(), f.create()] as const;
  const pinned = f.create();
  f.cards.assignCardInitiative(pinned.id, dest.id);
  for (const c of [moving, a, b]) f.cards.assignCardInitiative(c.id, old.id, "auto");
  replies.push(JSON.stringify({ assign: [locked, moving].map(c => ({ cardId: c.id, initiativeId: dest.id })), create: [{ title: "Split", summary: "Split goal", cardIds: [a.id, b.id, pinned.id] }], rename: [{ id: dest.id, title: "Better" }], retire: [old.id] }));
  const pass = f.dream.clusterInitiatives();
  f.cards.assignCardInitiative(locked.id, null);
  expect((await pass).assigned).toBe(3);
  expect(f.cards.get(locked.id)?.initiativeId).toBeNull();
  expect(f.cards.get(pinned.id)?.initiativeId).toBe(dest.id);
  expect(f.cards.get(moving.id)?.initiativeId).toBe(dest.id);
  expect(f.cards.getInitiative(dest.id)?.title).toBe("Better");
  expect(f.cards.getInitiative(old.id)).toBeNull();
});

test("reconcile cleans up even without a model plan, counting closed cards and leaving valid manual assignments alone", async () => {
  const f = fixture("none");
  const pair = f.cards.upsertInitiative({ mate: "m", title: "Full pair" });
  const auto = f.cards.upsertInitiative({ mate: "m", title: "Auto singleton" });
  const manual = f.cards.upsertInitiative({ mate: "m", title: "Manual singleton" });
  f.cards.upsertInitiative({ mate: "empty", title: "Empty" });
  const open = f.create();
  const done = f.cards.create({ title: "closed", mate: "m", body: "", state: "done" });
  const autoCard = f.create();
  const manualCard = f.create();
  f.cards.assignCardInitiative(open.id, pair.id);
  f.cards.assignCardInitiative(done.id, pair.id, "auto");
  f.cards.assignCardInitiative(autoCard.id, auto.id, "auto");
  f.cards.assignCardInitiative(manualCard.id, manual.id);
  expect((await f.dream.clusterInitiatives()).initiatives.map(i => i.id)).toEqual([pair.id]);
  expect(f.cards.get(open.id)).toMatchObject({ initiativeId: pair.id, initiativeSource: "manual" });
  expect(f.cards.get(done.id)?.initiativeId).toBe(pair.id);
  expect(f.cards.get(autoCard.id)?.initiativeId).toBeNull();
  expect(f.cards.get(manualCard.id)?.initiativeId).toBeNull();
});

test("reconcile dissolves groups that lose their second card during the pass and rejects singleton proposals", async () => {
  const replies: string[] = [];
  const f = fixture("none", replies);
  const pinned = f.create();
  const moving = f.create();
  const other = f.create();
  const oneOff = f.create();
  const origin = f.cards.createInitiativeWithCards({ mate: "m", title: "Origin" }, [pinned.id, moving.id], "auto")!;
  f.cards.assignCardInitiative(pinned.id, origin.id);
  replies.push(JSON.stringify({ create: [
    { title: "New pair", cardIds: [moving.id, other.id] }, { title: "No pair", cardIds: [oneOff.id, oneOff.id] },
  ] }));
  const result = await f.dream.clusterInitiatives("m");
  expect(result.created).toBe(1);
  expect(result.initiatives.map(i => i.title)).toEqual(["New pair"]);
  expect(f.cards.get(pinned.id)?.initiativeId).toBeNull();
  expect(f.cards.get(oneOff.id)?.initiativeId).toBeNull();
});

test("invalid proposal and missing cluster plan surface diagnostics", async () => {
  const f = fixture("pair-0");
  f.create();
  const card = f.create();
  await f.grouping.enqueue(card.id);
  await f.dream.clusterInitiatives();
  expect(f.bus.recent().filter(e => e.type === "initiative.error").map(e => e.data)).toMatchObject([{ cardId: card.id }, { operation: "cluster", mate: "m" }]);
});
