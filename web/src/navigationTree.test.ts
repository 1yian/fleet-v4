import { describe, expect, test } from "bun:test";
import { cardStatus } from "./cardStatus.ts";
import { navigationTree } from "./navigationTree.ts";
import type { Card, LaneConfig } from "./types.ts";

const lane = (id: string, parentMateId?: string): LaneConfig => ({
  id, name: id, parentMateId, description: "", tier: "orchestrator", allowedRepos: [],
});
const card = (state: Card["state"], holder = "ship", mate = "ship", snoozeUntil: number | null = null, project: string | null = null) => ({
  id: `${state}-${holder}`, initiativeId: "release", title: state, mate, state, holder, snoozeUntil, wait: null,
  needs: [] as string[], project, host: null, runningSince: null, createdAt: 0, updatedAt: 0, verify: null, createdBy: mate, branchFrom: null as string | null,
});
const release = { id: "release", mate: "ship", title: "Release", summary: "", createdAt: 0, updatedAt: 0 };
const fleet = { id: "fleet-v4", name: "Fleet", hostId: "laptop" };
const app = { id: "app", name: "App", hostId: "remote" };
const unused = { id: "unused", name: "Unused", hostId: "" };

const groups = (mate: ReturnType<typeof navigationTree>) => mate.children.filter((n) => n.project);

describe("project navigation", () => {
  test("puts lanes and First Mate's project groups directly under the workspace root", () => {
    const homeCard = card("running", "firstmate", "firstmate", null, fleet.id);
    const unassigned = card("queued", "firstmate", "firstmate");
    const laneCard = card("held", "ship", "ship", null, fleet.id);
    const root = navigationTree([lane("ship", "firstmate"), lane("empty")], [homeCard, unassigned, laneCard], [], [fleet]);
    const [ship, empty, project, noProject] = root.children;
    expect(root.key).toBe("workspace");
    expect(root.children.map((n) => n.title)).toEqual(["ship", "empty", "Fleet", "No project"]);
    expect([ship?.lane?.id, empty?.lane?.id]).toEqual(["ship", "empty"]);
    expect(ship?.children[0]?.project).toMatchObject({ mateId: "ship", id: fleet.id });
    expect(ship?.children[0]?.children[0]?.card).toEqual(laneCard);
    expect(project?.project).toMatchObject({ mateId: "firstmate", id: fleet.id });
    expect(project?.children[0]?.card).toEqual(homeCard);
    expect(noProject?.project).toMatchObject({ mateId: "firstmate", id: null });
    expect(noProject?.children[0]?.card).toEqual(unassigned);
    expect(ship?.status).toBe("held");
    expect(project?.status).toBe("running");
  });

  test("nests lanes then projects, grouping only buckets with multiple visible initiative cards", () => {
    const parentCard = card("running", "ship", "ship", null, fleet.id);
    const dependent = { ...card("waiting", "ship", "ship", null, app.id), needs: [parentCard.id] };
    const noProject = card("held");
    const otherFleetCard = card("queued", "ship", "ship", null, fleet.id);
    const root = navigationTree([lane("parent"), lane("ship", "parent")], [
      noProject, parentCard, dependent, otherFleetCard, card("queued", "firstmate", "firstmate", null, fleet.id),
    ], [release], [fleet, app, unused]);
    const ship = root.children[0]!.children[0]!;
    expect(ship.lane?.id).toBe("ship");
    expect(groups(root).map((n) => n.title)).toEqual(["Fleet"]);
    const projectGroups = groups(ship);
    expect(projectGroups.map((n) => n.title)).toEqual(["App", "Fleet", "No project"]);
    expect(projectGroups.map((n) => n.project?.id)).toEqual([app.id, fleet.id, null]);
    expect(projectGroups[1]?.project?.hostId).toBe("laptop");
    const [appRow, fleetRow, unassignedRow] = projectGroups.map((n) => n.children[0]);
    expect(appRow?.card).toEqual(dependent);
    expect(appRow?.prerequisites?.map((n) => n.id)).toEqual([parentCard.id]);
    expect(fleetRow?.initiative).toEqual(release);
    expect(fleetRow?.children.map((n) => n.card)).toEqual([parentCard, otherFleetCard]);
    expect(unassignedRow?.card).toEqual(noProject);
    expect(root.cardCount).toBe(5);
  });

  test("shows a legacy singleton directly under its project, not as an initiative row", () => {
    const lone = card("held", "ship", "ship", null, fleet.id);
    const rows = groups(navigationTree([], [lone], [release], [fleet]))[0]?.children;
    expect(rows).toHaveLength(1);
    expect(rows?.[0]?.initiative).toBeUndefined();
    expect(rows?.[0]?.card).toEqual(lone);
  });

  test("only groups a mixed initiative when its closed card is shown", () => {
    const open = card("held", "ship", "ship", null, fleet.id);
    const done = card("done", "ship", "ship", null, fleet.id);
    const rows = (showClosed: boolean) => groups(navigationTree([], [open, done], [release], [fleet], showClosed))[0]!.children;
    expect(rows(false).map((n) => n.card)).toEqual([open]);
    expect(rows(true)).toHaveLength(1);
    expect(rows(true)[0]?.initiative).toEqual(release);
    expect(rows(true)[0]?.children.map((n) => n.card)).toEqual([open, done]);
  });

  test("groups closed-only initiatives only when history is shown", () => {
    const done = card("done", "ship", "ship", null, fleet.id);
    const canceled = { ...card("canceled", "ship", "ship", null, fleet.id), updatedAt: 1 };
    const tree = (showClosed: boolean) => navigationTree([], [done, canceled], [release], [fleet], showClosed);
    expect(tree(false).children).toEqual([]);
    const rows = groups(tree(true))[0]!.children;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.initiative).toEqual(release);
    expect(rows[0]?.children.map((n) => n.card)).toEqual([canceled, done]);
  });

  test("puts closed cards in their own lane and project, including missing and unassigned projects", () => {
    const open = card("running", "ship", "ship", null, fleet.id);
    const older = { ...card("done", "ship", "ship", null, fleet.id), updatedAt: 20, createdAt: 10 };
    const newer = { ...card("canceled", "ship", "ship", null, app.id), updatedAt: 30, needs: [older.id] };
    const unassigned = { ...card("done", "unassigned"), updatedAt: 20 };
    const missingProject = card("done", "firstmate", "firstmate", null, "missing");
    const cards = [older, open, newer, unassigned, missingProject,
      card("queued", "firstmate", "firstmate", null, fleet.id), card("held", "firstmate", "firstmate")];
    for (const input of [cards, cards.toReversed()]) {
      const root = navigationTree([lane("ship")], input, [release], [fleet, app], true);
      expect(root.children.map((n) => n.title)).toEqual(["ship", "Fleet", "missing", "No project"]);
      const [ship, , missing] = root.children;
      expect(ship?.children.map((n) => n.title)).toEqual(["App", "Fleet", "No project"]);
      const [laneApp, laneFleet, noProject] = ship!.children;
      expect(laneFleet?.children.map((n) => n.title)).toEqual(["Release"]);
      expect([ship?.closedCount, laneFleet?.cardCount, laneFleet?.closedCount]).toEqual([3, 2, 1]);
      const history = [laneApp?.children[0], laneFleet?.children[0]?.children[1], missing?.children[0], noProject?.children.at(-1)];
      expect(history.map((n) => n?.card)).toEqual([newer, older, missingProject, unassigned]);
      expect(history.every((n) => n && !n.children.length && !n.railFrom && !n.railTo)).toBe(true);
    }
  });

  test("appends ungrouped history to its project in update order, without rails", () => {
    const cards = [
      { ...card("done", "ship", "ship", null, fleet.id), initiativeId: null, createdAt: 5, updatedAt: 10, needs: ["canceled-ship"] },
      { ...card("canceled", "ship", "ship", null, fleet.id), initiativeId: null, createdAt: 1, updatedAt: 20 },
      card("running", "ship", "ship", null, fleet.id),
      card("done", "other", "ship", null, app.id),
    ];
    const shown = navigationTree([], cards, [release], [fleet, app], true);
    expect(shown.children.map((n) => n.title)).toEqual(["App", "Fleet"]);
    const rows = shown.children[1]!.children;
    expect(rows.map((n) => n.card?.id)).toEqual(["running-ship", "canceled-ship", "done-ship"]);
    expect(rows.every((n) => !n.railFrom && !n.railTo)).toBe(true);
  });

  test("keeps cards for a missing project in a named bucket, separate from No project", () => {
    const root = navigationTree([], [card("held", "firstmate", "firstmate", null, "missing"), card("queued")], [], []);
    expect(groups(root).map((n) => [n.title, n.cardCount])).toEqual([["missing", 1], ["No project", 1]]);
  });
});

describe("sidebar dependencies", () => {
  const task = (id: string, state: Card["state"], needs: string[] = [], override: Partial<Card> = {}) => ({
    ...card(state, "firstmate", "firstmate", null, fleet.id), id, initiativeId: null, title: `Title of ${id}`, needs, ...override,
  });
  const tree = (cards: ReturnType<typeof task>[], showClosed = false) => navigationTree([], cards, [{ ...release, mate: "firstmate" }], [fleet], showClosed);
  const build = (cards: ReturnType<typeof task>[]) => tree(cards).children[0]!.children;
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

  test("keeps a linear open chain contiguous on one rail", () => {
    const rows = build([task("a", "running"), task("b", "waiting", ["a"]), task("c", "waiting", ["b"]),
      task("independent", "held", [], { holder: "captain" })]);
    expect(ids(rows)).toEqual(["a", "b", "c", "independent"]);
    expect(rows.slice(0, 3).map((n) => [n.railFrom, n.railTo])).toEqual([[undefined, "b"], ["a", "c"], ["b", undefined]]);
  });

  test("drops satisfied needs from mixed chains and orders fully unblocked cards independently", () => {
    const cards = [task("a", "running"), task("b", "waiting", ["a", "done"]), task("later", "queued", [], { createdAt: 2 }),
      task("ready", "queued", ["done"], { createdAt: 1 }), task("done", "done")];
    for (const showClosed of [false, true]) {
      const rows = tree(cards, showClosed).children[0]!.children;
      expect(ids(rows)).toEqual(showClosed ? ["a", "b", "ready", "later", "done"] : ["a", "b", "ready", "later"]);
      expect(rows[1]?.railFrom).toBe("a");
      expect(rows[1]?.prerequisites?.map((n) => n.id)).toEqual(["a"]);
      expect(rows[2]?.prerequisites).toEqual([]);
      expect(rows.slice(2).every((n) => !n.railFrom && !n.railTo)).toBe(true);
    }
  });

  test("labels forks, cross-project needs and initiative boundaries instead of drawing misleading rails", () => {
    const cards = [task("a", "queued"), task("b", "waiting", ["a"]), task("c", "waiting", ["a"]),
      task("d", "waiting", ["a"], { initiativeId: "release" }), task("e", "waiting", ["a"], { project: "other" }),
      task("f", "queued", [], { initiativeId: "release", createdAt: 1 })];
    const root = navigationTree([], cards, [{ ...release, mate: "firstmate" }], [fleet]);
    const [project, other] = root.children;
    expect(project?.children[0]?.card?.id).toBe("a");
    expect(project?.children.find((n) => n.initiative)?.children.map((n) => n.card?.id)).toEqual(["d", "f"]);
    const deps = [...project!.children.slice(1).flatMap((n) => n.initiative ? n.children : [n]), other!.children[0]!];
    expect(deps.filter((n) => n.card?.id !== "f").map((n) => [n.railFrom, n.prerequisites?.[0]?.id])).toEqual(Array(4).fill([undefined, "a"]));
  });

  test("retains canceled, failed and missing prerequisites without rail links", () => {
    const cards = [task("no", "canceled"), task("failed", "held", [], { verify: { status: "failed", reviewRounds: 1, updatedAt: 1 } }),
      task("a", "held", ["no"]), task("b", "waiting", ["failed"]), task("c", "waiting", ["missing"]), task("d", "queued")];
    const root = tree(cards);
    const rows = root.children[0]!.children;
    expect(rows.find((n) => n.card?.id === "a")?.prerequisites?.[0]).toEqual({ id: "no", title: "Title of no", exists: true, problem: "canceled" });
    expect(rows.find((n) => n.card?.id === "b")?.prerequisites?.[0]?.problem).toBe("failed");
    expect(rows.find((n) => n.card?.id === "c")?.prerequisites?.[0]?.exists).toBe(false);
    expect(rows.some((n) => n.railFrom || n.railTo)).toBe(false);
    expect(ids(rows)).not.toContain("no");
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
    expect(cardStatus(card("held"), 10, new Set(["ship"]))).toBe("held");
    expect(cardStatus(card("held", "captain", "ship", 20), 10)).toBe("snoozed");
    expect(cardStatus(card("held", "captain", "ship", 20), 20)).toBe("captain");
    expect(cardStatus(card("held", "captain"), 10)).toBe("captain");
  });

  test("only First Mate and actual lane holders can need mate attention", () => {
    const lanes = new Set(["ship", "parent"]);
    expect(cardStatus(card("held", "firstmate"), 10, lanes)).toBe("held");
    expect(cardStatus(card("held", "parent"), 10, lanes)).toBe("held");
    for (const holder of ["reviewer", "worker", "merge-queue", "unknown"]) {
      expect(cardStatus(card("held", holder, holder), 10, lanes)).toBe("on-hold");
    }
  });

  test("nested review statuses follow round progress and only flag pending questions with a mate", () => {
    const builder = { ...card("running", "worker", "ship", null, fleet.id), id: "c-85" };
    const review = { ...card("held", "reviewer", "ship", null, fleet.id), id: "c-105", createdBy: "system:review", branchFrom: builder.id };
    const verify: NonNullable<Card["verify"]> = { status: "running", updatedAt: 1, reviewRounds: 1, awaitingReviewAnswers: true,
      verdict: { code: "findings", head: "a".repeat(40), risk: "low", note: "Decision needed", findings: [
        { id: "f1", action: "ask-user", severity: "warning", file: "build.ts", line: 1, text: "Which default?" },
      ] } };
    const lanes = new Set(["ship"]);
    const withMate = { state: "held", holder: "ship", verify } as const;
    expect(cardStatus(review, 10, lanes, withMate)).toBe("review-mate");
    expect(cardStatus(review, 10, lanes, withMate, "reviewing")).toBe("reviewing");
    expect(cardStatus(review, 10, lanes, withMate, "clear")).toBe("review-passed");
    expect(cardStatus(review, 10, lanes, { ...withMate, verify: { ...verify, awaitingReviewAnswers: false } })).toBe("review-builder");
    expect(cardStatus(review, 10, lanes, { ...withMate, holder: "worker" })).toBe("review-builder");
    expect(cardStatus({ ...review, state: "done" }, 10, lanes, withMate)).toBe("done");
    expect(cardStatus({ ...review, state: "canceled" }, 10, lanes, withMate)).toBe("canceled");

    const tree = navigationTree([lane("ship")], [review, builder], [release], [fleet], false, { [review.id]: "reviewing" });
    const project = tree.children[0]!.children[0]!;
    const [row] = project.children;
    expect(row?.card?.id).toBe(builder.id); // The review does not create a phantom initiative.
    expect(row?.status).toBe("running");
    expect(row?.children.map((child) => [child.card?.id, child.status])).toEqual([[review.id, "reviewing"]]);
    expect(project.cardCount).toBe(2);
  });

  test("propagates the most urgent card through initiatives and nested lanes", () => {
    const lanes = [lane("platform"), lane("ship", "platform"), lane("empty")];
    const cards = [card("running"), card("held"), card("held", "captain"), card("queued", "platform", "platform")].map((c) => ({ ...c, project: fleet.id }));
    for (const order of [cards, cards.toReversed()]) {
      const root = navigationTree(lanes, order, [release], [fleet]);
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
    const closed = navigationTree([], cards.slice(0, 2), [], [], true);
    expect(closed.status).toBe("done");
    expect(closed.cardCount).toBe(2);
    expect(closed.closedCount).toBe(2);
  });
});
