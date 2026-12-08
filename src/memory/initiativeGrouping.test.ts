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
function fixture(choice: string, replies: string[] = []) {
  const home = mkdtempSync(join(tmpdir(), "fleet-group-"));
  mkdirSync(join(home, "board"));
  const bus = new EventBus();
  const cards = new CardStore(home, bus);
  cleanup.push(() => { cards.close(); rmSync(home, { recursive: true, force: true }); });
  const router = {
    models: { getModelOfType: () => choice === "unavailable" ? null : ({}), checkAuth: () => true, classify: () => ({ stopReason: "stop", answers: { choice: { type: "choice", choice, confidence: 0.95 } } }) },
    completeText: () => ({ text: replies.shift() ?? "", selection: { provider: "test", modelId: "test" } }),
  } as unknown as ModelRouter;
  const scrubber = { scrubText: (s: string) => s } as SecretScrubber;
  const grouping = new InitiativeGrouping(cards, new DecisionLayer(router), router, bus, scrubber);
  const dream = new DreamingService({ cards, router, bus, scrubber, memoryDir: home });
  const create = (title = "A task") => cards.create({ title, mate: "m", body: title });
  const wait = (type: string) => new Promise<Record<string, unknown>>(resolve => {
    const off = bus.subscribe(event => { if (event.type === type) { off(); resolve(event.data); } });
  });
  return { cards, bus, grouping, dream, create, wait };
}

for (const choice of ["init-test", "new", "none", "unclear", "unavailable"]) {
  test(`card.created: ${choice}`, async () => {
    const fallback = choice === "unclear" || choice === "unavailable";
    const f = fixture(choice, fallback ? ["init-test"] : ['{"title":"New effort","summary":"New goal"}']);
    f.cards.upsertInitiative({ id: "init-test", title: "Existing", mate: "m" });
    cleanup.push(f.grouping.start());
    const decision = f.wait("initiative.decision");
    const card = f.create();
    expect(card.initiativeId).toBeNull();
    const event = await decision;
    expect(event.cardId).toBe(card.id);
    expect(event.method).toBe(fallback ? "llm" : "classifier");
    const id = f.cards.get(card.id)!.initiativeId;
    if (choice === "new") expect(f.cards.getInitiative(id!)?.title).toBe("New effort");
    else expect(id).toBe(choice === "none" ? null : "init-test");
  });
}

test("startup backfill inherits dependency and skips manually cleared and closed cards", async () => {
  const f = fixture("none");
  const initiative = f.cards.upsertInitiative({ title: "Parent", mate: "m" });
  const parent = f.create();
  f.cards.assignCardInitiative(parent.id, initiative.id);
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

test("invalid proposal and missing cluster plan surface diagnostics", async () => {
  const f = fixture("new");
  const card = f.create();
  await f.grouping.enqueue(card.id);
  await f.dream.clusterInitiatives();
  expect(f.bus.recent().filter(e => e.type === "initiative.error").map(e => e.data)).toMatchObject([{ cardId: card.id }, { operation: "cluster", mate: "m" }]);
});
