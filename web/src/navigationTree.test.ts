import { describe, expect, test } from "bun:test";
import { cardStatus } from "./cardStatus.ts";
import { navigationTree } from "./navigationTree.ts";
import type { Card, LaneConfig } from "./types.ts";

const lane = (id: string, parentMateId?: string): LaneConfig => ({
  id, name: id, parentMateId, description: "", tier: "orchestrator", allowedRepos: [],
});
const card = (state: Card["state"], holder = "ship", mate = "ship", snoozeUntil: number | null = null, project: string | null = null) => ({
  id: `${state}-${holder}`, initiativeId: "release", title: state, mate, state, holder, snoozeUntil,
  needs: [] as string[], project, host: null, runningSince: null,
});
const release = { id: "release", mate: "ship", title: "Release", summary: "", createdAt: 0, updatedAt: 0 };
const fleet = { id: "fleet-v4", name: "Fleet", hostId: "maverick" };
const cleo = { id: "cleo", name: "Cleo", hostId: "remote" };
const unused = { id: "unused", name: "Unused", hostId: "" };

const groups = (mate: ReturnType<typeof navigationTree>) => mate.children.filter((n) => n.project);

describe("project navigation", () => {
  test("nests lanes then projects, splitting initiatives without duplicating cards or dropping needs", () => {
    const parentCard = card("running", "ship", "ship", null, fleet.id);
    const dependent = { ...card("waiting", "ship", "ship", null, cleo.id), needs: [parentCard.id] };
    const noProject = card("held");
    const root = navigationTree([lane("parent"), lane("ship", "parent")], [
      noProject, parentCard, dependent, card("queued", "firstmate", "firstmate", null, fleet.id),
    ], [release], [fleet, cleo, unused], false);
    const ship = root.children[0]!.children[0]!;
    expect(ship.lane?.id).toBe("ship");
    expect(groups(root).map((n) => n.title)).toEqual(["Fleet"]);
    const projectGroups = groups(ship);
    expect(projectGroups.map((n) => n.title)).toEqual(["Cleo", "Fleet", "No project"]);
    expect(projectGroups.map((n) => n.project?.id)).toEqual([cleo.id, fleet.id, null]);
    expect(projectGroups[1]?.project?.hostId).toBe("maverick");
    expect(projectGroups.map((n) => n.children[0]?.children[0]?.card)).toEqual([dependent, parentCard, noProject]);
    expect(new Set([groups(root)[0]?.key, ...projectGroups.map((n) => n.key)]).size).toBe(4);
    expect(new Set(projectGroups.map((n) => n.children[0]?.key)).size).toBe(3);
    expect(root.cardCount).toBe(4);
  });

  test("hides closed-only groups, but counts and rolls them up when shown", () => {
    const cards = [card("running", "ship", "ship", null, fleet.id), card("done", "ship", "ship", null, cleo.id), card("canceled")];
    const build = (closed: boolean) => groups(navigationTree([], cards, [], [fleet, cleo], closed));
    expect(build(false).map((n) => n.title)).toEqual(["Fleet"]);
    expect(build(true).map((n) => [n.title, n.status, n.cardCount, n.closedCount])).toEqual([
      ["Cleo", "done", 1, 1], ["Fleet", "running", 1, 0], ["No project", "canceled", 1, 1],
    ]);
  });

  test("keeps cards for a missing project in a named bucket, separate from No project", () => {
    const root = navigationTree([], [card("held", "firstmate", "firstmate", null, "missing"), card("queued")], [], [], false);
    expect(groups(root).map((n) => [n.title, n.cardCount])).toEqual([["missing", 1], ["No project", 1]]);
  });
});

describe("card status rollups", () => {
  test("distinguishes mate handback, captain attention, and an active snooze", () => {
    expect(cardStatus(card("held"), 10)).toBe("held");
    expect(cardStatus(card("held", "captain", "ship", 20), 10)).toBe("snoozed");
    expect(cardStatus(card("held", "captain", "ship", 20), 20)).toBe("captain");
    expect(cardStatus(card("held", "captain"), 10)).toBe("captain");
  });

  test("propagates the most urgent card through initiatives and nested lanes", () => {
    const lanes = [lane("platform"), lane("ship", "platform"), lane("empty")];
    const cards = [card("running"), card("held"), card("held", "captain"), card("queued", "platform", "platform")].map((c) => ({ ...c, project: fleet.id }));
    for (const order of [cards, cards.toReversed()]) {
      const root = navigationTree(lanes, order, [release], [fleet], false);
      const [platform, empty] = root.children;
      const ship = platform?.children[0];
      const project = ship?.children[0];
      expect([root.status, platform?.status, ship?.status, project?.status, project?.children[0]?.status]).toEqual(Array(5).fill("captain"));
      expect(empty?.status).toBeUndefined();
      expect(root.cardCount).toBe(4);
    }
  });

  test("snoozed and closed cards do not take priority over active work", () => {
    const cards = [card("done"), card("canceled"), card("held", "captain", "ship", Date.now() + 60_000), card("running")];
    expect(navigationTree([], cards, [], [], true).status).toBe("running");
    expect(navigationTree([], cards.slice(0, 3), [], [], true).status).toBe("snoozed");
    expect(navigationTree([], cards.slice(0, 2), [], [], true).status).toBe("done");
    const hidden = navigationTree([], cards.slice(0, 2), [], [], false);
    expect(hidden.status).toBeUndefined();
    expect(hidden.cardCount).toBe(0);
  });
});
