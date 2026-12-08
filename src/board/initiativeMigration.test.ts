import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "./bus.ts";
import { CardStore } from "./store.ts";

test("startup migration clears legacy singleton initiatives once per board", () => {
  const home = mkdtempSync(join(tmpdir(), "fleet-init-migration-"));
  mkdirSync(join(home, "board"));
  const bus = new EventBus();
  let cards = new CardStore(home, bus);
  try {
    const legacy = cards.upsertInitiative({ mate: "m", title: "Legacy singleton" });
    const single = cards.create({ mate: "m", title: "Keep me", body: "Retain card", initiativeId: legacy.id });
    const open = cards.create({ mate: "m", title: "Open card", body: "" });
    const closed = cards.create({ mate: "m", title: "Canceled card", body: "", state: "canceled" });
    const pair = cards.createInitiativeWithCards({ mate: "m", title: "Keep group" }, [open.id, closed.id], "manual")!;
    const path = cards.dbPath;
    cards.close();
    const db = new Database(path);
    try { db.run("PRAGMA user_version = 0"); } finally { db.close(); }

    cards = new CardStore(home, bus);
    expect(cards.get(single.id)).toMatchObject({ title: "Keep me", body: "Retain card", initiativeId: null });
    expect(cards.listInitiatives().map(i => i.id)).toEqual([pair.id]);
    expect(cards.get(closed.id)?.initiativeId).toBe(pair.id);
    expect(cards.get(open.id)?.initiativeSource).toBe("manual");

    cards.assignCardInitiative(closed.id, null);
    cards.close();
    cards = new CardStore(home, bus);
    // Later undersized groups are handled by reconcile, not a repeat of the migration.
    expect(cards.get(open.id)?.initiativeId).toBe(pair.id);
  } finally {
    cards.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("creating an initiative requires two distinct valid card IDs", () => {
  const home = mkdtempSync(join(tmpdir(), "fleet-init-create-"));
  mkdirSync(join(home, "board"));
  const cards = new CardStore(home, new EventBus());
  try {
    const card = cards.create({ mate: "m", title: "First", body: "" });
    const otherMate = cards.create({ mate: "another", title: "Second", body: "" });
    const group = { mate: "m", title: "Group" };
    for (const ids of [[], [card.id], [card.id, card.id], [card.id, otherMate.id], [card.id, "missing"]]) {
      expect(cards.createInitiativeWithCards(group, ids, "manual")).toBeNull();
    }
    expect(cards.listInitiatives()).toEqual([]);
    expect(cards.get(card.id)?.initiativeId).toBeNull();
  } finally {
    cards.close();
    rmSync(home, { recursive: true, force: true });
  }
});
