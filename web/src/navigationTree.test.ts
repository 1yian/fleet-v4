import { describe, expect, test } from "bun:test";
import { cardStatus } from "./cardStatus.ts";
import { navigationTree } from "./navigationTree.ts";
import type { Card, LaneConfig } from "./types.ts";

const lane = (id: string, parentMateId?: string): LaneConfig => ({
  id, name: id, parentMateId, description: "", tier: "orchestrator", allowedRepos: [],
});
const card = (state: Card["state"], holder = "ship", mate = "ship", snoozeUntil: number | null = null, project: string | null = null) => ({
  id: `${state}-${holder}`, initiativeId: "release", title: state, mate, state, holder, snoozeUntil,
  needs: [] as string[], project, host: null, runningSince: null, createdAt: 0, verify: null,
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

describe("sidebar dependencies", () => {
  const task = (id: string, state: Card["state"], needs: string[] = [], override: Partial<Card> = {}) => ({
    ...card(state, "firstmate", "firstmate", null, fleet.id), id, initiativeId: null, title: `Title of ${id}`, needs, ...override,
  });
  const build = (cards: ReturnType<typeof task>[], closed = false) =>
    navigationTree([], cards, [{ ...release, mate: "firstmate" }], [fleet], closed).children[0]!.children;
  const ids = (rows: ReturnType<typeof build>) => rows.map((n) => n.card?.id);

  test("puts prerequisites first, then running, captain attention and oldest ready cards", () => {
    const cards = [task("new", "queued", [], { createdAt: 3 }), task("other", "running", [], { createdAt: 1 }),
      task("old", "queued", [], { createdAt: 2 }), task("prereq", "queued", [], { createdAt: 4 }),
      task("held", "held", [], { holder: "captain" }), task("after", "waiting", ["prereq", "old"], { createdAt: 0 })];
    for (const input of [cards, cards.toReversed()]) {
      const rows = build(input);
      expect(ids(rows)).toEqual(["other", "held", "old", "new", "prereq", "after"]);
      expect(rows.at(-1)?.railFrom).toBeUndefined();
      expect(rows.at(-1)?.prerequisites?.map((n) => n.id)).toEqual(["prereq", "old"]);
    }
  });

  test("keeps a linear chain contiguous on one rail and ignores satisfied needs", () => {
    const cards = [task("a", "running"), task("b", "waiting", ["a", "done"]), task("c", "waiting", ["b"]),
      task("independent", "held", [], { holder: "captain" }), task("done", "done")];
    const rows = build(cards);
    expect(ids(rows)).toEqual(["a", "b", "c", "independent"]);
    expect(rows.slice(0, 3).map((n) => [n.railFrom, n.railTo])).toEqual([[undefined, "b"], ["a", "c"], ["b", undefined]]);
    expect(rows[1]?.prerequisites).toEqual([{ id: "a", title: "Title of a", exists: true, problem: undefined }]);
    expect(ids(build(cards, true))).toEqual(["a", "b", "c", "independent", "done"]);
  });

  test("labels forks, cross-project needs and initiative boundaries instead of drawing misleading rails", () => {
    const cards = [task("a", "queued"), task("b", "waiting", ["a"]), task("c", "waiting", ["a"]),
      task("d", "waiting", ["a"], { initiativeId: "release" }), task("e", "waiting", ["a"], { project: "other" })];
    const root = navigationTree([], cards, [{ ...release, mate: "firstmate" }], [fleet], false);
    const [project, other] = root.children;
    expect(project?.children[0]?.card?.id).toBe("a");
    const deps = [...project!.children.slice(1).flatMap((n) => n.initiative ? n.children : [n]), other!.children[0]!];
    expect(deps.map((n) => [n.railFrom, n.prerequisites?.[0]?.id])).toEqual(Array(4).fill([undefined, "a"]));
  });

  test("retains canceled, failed and missing prerequisites without rail links", () => {
    const cards = [task("no", "canceled"), task("failed", "held", [], { verify: { status: "failed", reviewRounds: 1, updatedAt: 1 } }),
      task("a", "held", ["no"]), task("b", "waiting", ["failed"]), task("c", "waiting", ["missing"]), task("d", "queued")];
    const rows = build(cards);
    expect(rows.find((n) => n.card?.id === "a")?.prerequisites?.[0]?.problem).toBe("canceled");
    expect(rows.find((n) => n.card?.id === "b")?.prerequisites?.[0]?.problem).toBe("failed");
    expect(rows.find((n) => n.card?.id === "c")?.prerequisites?.[0]?.exists).toBe(false);
    expect(rows.some((n) => n.railFrom || n.railTo)).toBe(false);
    expect(ids(build(cards, true)).at(-1)).toBe("no");
  });

  test("preserves every row without claiming rails for cycles (including self needs)", () => {
    const cards = [task("a", "waiting", ["b"]), task("b", "waiting", ["a"]), task("c", "waiting", ["c"]), task("d", "waiting", ["a"]), task("ready", "queued")];
    for (const input of [cards, cards.toReversed()]) {
      const rows = build(input);
      expect(ids(rows)).toEqual(["ready", "a", "b", "c", "d"]);
      expect(rows.some((n) => n.railFrom || n.railTo)).toBe(false);
    }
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
