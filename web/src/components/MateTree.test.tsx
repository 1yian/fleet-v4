import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Card, Initiative } from "../types.ts";
import { MateTree } from "./MateTree.tsx";

const card = (id: string, project: string | null, state: Card["state"], updatedAt: number, needs: string[] = []): Card => ({
  id, title: id, project, state, updatedAt, needs, mate: "firstmate", holder: "firstmate", createdAt: 0,
  initiativeId: null, initiativeSource: "auto", host: null, runningSince: null, snoozeUntil: null, verify: null,
  branchFrom: null, searchDescription: "", body: "", conversationId: null, worktreePath: null, branchName: null,
  prUrl: null, directResume: false, cardUi: null, attachments: [], epoch: 0, attempts: 0, leaseUntil: null,
  result: "", createdBy: "firstmate", kindSource: null, entryCount: 0, wait: null,
});

function render(cards: Card[], showClosed: boolean, initiatives: Initiative[] = []) {
  return renderToStaticMarkup(<MateTree cards={cards} lanes={[]} repos={[]} hosts={[]} localHostId="" initiatives={initiatives} triggers={[]}
    prefs={{}} save={() => {}} view={{ kind: "inbox" }} onSelect={() => {}} showClosed={showClosed} />);
}

test("renders the workspace rows without a First Mate wrapper or its saved collapse state", () => {
  const markup = renderToStaticMarkup(<MateTree
    lanes={[{ id: "ship", name: "Shipping", parentMateId: "firstmate", description: "", tier: "orchestrator", allowedRepos: [] }]}
    cards={[card("assigned", "fleet", "queued", 0), card("unassigned", null, "queued", 0)]}
    repos={[]} hosts={[]} localHostId="" initiatives={[]} triggers={[]}
    prefs={{ "mate:firstmate": false }} save={() => {}} view={{ kind: "lane", laneId: "ship" }} onSelect={() => {}} showClosed={false} />);
  const tree = markup.split("</nav>")[0]!;
  expect(tree).toContain('<ul class="space-y-0.5"><li>');
  expect(tree).not.toContain("First Mate");
  expect(tree).not.toContain("inert");
  expect(tree).toContain('aria-current="page" title="Shipping"');
  expect(tree).toContain('title="fleet ·');
  expect(tree).toContain('title="No project ·');
});

const history = ["one", "two"].flatMap((project) => Array.from({ length: 11 }, (_, i) =>
  card(`${project}-${i}`, project, i % 2 ? "canceled" : "done", i)));
const historyCards = [card("open", "one", "held", 0, ["one-0", "one-1"]), ...history];

test("turning closed cards off removes history rows but keeps canceled prerequisite links", () => {
  const markup = render(historyCards, false);
  expect(markup.match(/data-card-id="[^"]+"/g)).toEqual(['data-card-id="open"']);
  expect(markup).not.toContain("Show older…");
  expect(markup).not.toContain("one-0");
  expect(markup).toContain("Blocked by");
  expect(markup).toContain('aria-label="Open prerequisite one-1: one-1 (canceled)"');
});

test("turning closed cards on shows ten dimmed history rows per project, newest first", () => {
  const markup = render(historyCards, true);
  const ids = [...markup.matchAll(/data-card-id="([^"]+)"/g)].map((match) => match[1]);
  expect(ids).toEqual(["open", ...["one", "two"].flatMap((project) => Array.from({ length: 10 }, (_, i) => `${project}-${10 - i}`))]);
  expect(markup.match(/Show older…/g)).toHaveLength(2);
  expect(markup.match(/opacity-65/g)).toHaveLength(20);
  expect(markup).not.toContain("Open prerequisite one-0");
  expect(markup).toContain('aria-label="Open prerequisite one-1: one-1 (canceled)"');
});

test("completing an open prerequisite removes the connector and all dependency text", () => {
  const prerequisite = card("c-10", "one", "queued", 0);
  const dependent = card("c-11", "one", "waiting", 0, [prerequisite.id]);
  const before = render([prerequisite, dependent], true);
  expect(before.match(/data-dependency-rail=/g)).toHaveLength(2);
  expect(before).toContain("Starts after c-10");

  const after = render([{ ...prerequisite, state: "done" }, dependent], true);
  expect(after.match(/data-card-id="[^"]+"/g)).toEqual(['data-card-id="c-11"', 'data-card-id="c-10"']);
  expect(after).not.toContain("data-dependency-rail");
  expect(after).not.toContain("Starts after");
  expect(after).not.toContain("Open prerequisite");
  expect(after).not.toContain("needs c-10");
});

test("an unmet prerequisite outside the project gets a badge but no rail", () => {
  const markup = render([card("c-10", "one", "queued", 0), card("c-11", "two", "waiting", 0, ["c-10", "c-12"]),
    card("c-12", "two", "done", 0)], false);
  expect(markup).toContain('aria-label="Open prerequisite c-10: c-10"');
  expect(markup).not.toContain("Starts after");
  expect(markup).not.toContain("c-12");
  expect(markup).not.toContain("data-dependency-rail");
});

test("renders one row per card across initiative and dependency placements", () => {
  const initiative = { id: "release", mate: "firstmate", title: "Release", summary: "", createdAt: 0, updatedAt: 0 };
  const prerequisite = { ...card("c-52", "one", "held", 2), initiativeId: initiative.id, title: "Sign-in" };
  const sameGroup = { ...card("c-53", "one", "waiting", 0, [prerequisite.id]), initiativeId: initiative.id };
  const otherGroup = { ...card("c-54", "one", "waiting", 0, [prerequisite.id]), createdAt: -1 };
  const stale = { ...prerequisite, project: "old project", initiativeId: null, title: "Old title", updatedAt: 1 };

  for (const input of [[prerequisite, sameGroup, otherGroup], [prerequisite, stale, sameGroup, otherGroup]]) {
    const markup = render(input, false, [initiative]);
    expect(markup.match(/data-card-id="[^"]+"/g)).toEqual(['data-card-id="c-54"', 'data-card-id="c-52"', 'data-card-id="c-53"']);
    expect(markup).not.toContain("Old title");
    expect(markup).toContain('aria-label="Open prerequisite c-52: Sign-in"');
    expect(markup.match(/data-dependency-rail=/g)).toHaveLength(2);
    expect(markup).toContain("Starts after Sign-in");
  }
});

test("a declared wait replaces the mate-attention glyph and shows its reason", () => {
  const held = card("c-52", "one", "held", 0);
  expect(render([held], false)).toContain('aria-label="Needs mate attention"');
  const at = Date.now();
  const markup = render([{ ...held, wait: { declaredBy: "firstmate", reason: "merge queue", at, until: at + 60_000 } }], false);
  expect(markup).toContain('aria-label="Waiting"><title>Waiting</title><circle cx="7" cy="7" r="5"></circle></svg>');
  expect(markup).toContain('class="truncate">waiting: merge queue');
  expect(markup).not.toContain("Needs mate attention");
});
