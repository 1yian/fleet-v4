import { describe, expect, test } from "bun:test";
import { cardStatus } from "./cardStatus.ts";
import { navigationTree } from "./navigationTree.ts";
import type { Card, LaneConfig } from "./types.ts";

const lane = (id: string, parentMateId?: string): LaneConfig => ({
  id, name: id, parentMateId, description: "", tier: "orchestrator", allowedRepos: [],
});
const card = (state: Card["state"], holder = "ship", mate = "ship", snoozeUntil: number | null = null) => ({
  id: `${state}-${holder}`, initiativeId: "release", title: state, mate, state, holder, snoozeUntil,
  needs: [], project: null, host: null, runningSince: null,
});
const release = { id: "release", mate: "ship", title: "Release", summary: "", createdAt: 0, updatedAt: 0 };

describe("card status rollups", () => {
  test("distinguishes mate handback, captain attention, and an active snooze", () => {
    expect(cardStatus(card("held"), 10)).toBe("held");
    expect(cardStatus(card("held", "captain", "ship", 20), 10)).toBe("snoozed");
    expect(cardStatus(card("held", "captain", "ship", 20), 20)).toBe("captain");
    expect(cardStatus(card("held", "captain"), 10)).toBe("captain");
  });

  test("propagates the most urgent card through initiatives and nested lanes", () => {
    const lanes = [lane("platform"), lane("ship", "platform"), lane("empty")];
    const cards = [card("running"), card("held"), card("held", "captain"), card("queued", "platform", "platform")];
    for (const order of [cards, cards.toReversed()]) {
      const root = navigationTree(lanes, order, [release], false);
      const [platform, empty] = root.children;
      const ship = platform?.children[0];
      expect([root.status, platform?.status, ship?.status, ship?.children[0]?.status]).toEqual(Array(4).fill("captain"));
      expect(empty?.status).toBeUndefined();
      expect(root.cardCount).toBe(4);
    }
  });

  test("snoozed and closed cards do not take priority over active work", () => {
    const cards = [card("done"), card("canceled"), card("held", "captain", "ship", Date.now() + 60_000), card("running")];
    expect(navigationTree([], cards, [], true).status).toBe("running");
    expect(navigationTree([], cards.slice(0, 3), [], true).status).toBe("snoozed");
    expect(navigationTree([], cards.slice(0, 2), [], true).status).toBe("done");
    const hidden = navigationTree([], cards.slice(0, 2), [], false);
    expect(hidden.status).toBeUndefined();
    expect(hidden.cardCount).toBe(0);
  });
});
