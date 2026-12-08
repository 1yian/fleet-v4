import { expect, spyOn, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { HostConfigSchema, LaneConfigSchema, RepoConfigSchema } from "../../../src/config/schema.ts";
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
  expect(tree).toContain('title="No project"');
  expect(tree).toContain('aria-label="Collapse Shipping"');
  expect(tree).toContain('+ New trigger');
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

test("a running card shows elapsed time on the title line without secondary text", () => {
  const clock = spyOn(Date, "now").mockReturnValue(15 * 60_000);
  try {
    const running = { ...card("c-52", "one", "running", 0), title: "Visual replies: steps 2-4", runningSince: 0, host: "remote" };
    const markup = render([running], false);
    expect(markup).toMatch(/flex items-baseline[^>]*><span class="[^"]*truncate">Visual replies: steps 2-4<\/span><span [^>]*>.*<span class="sr-only">Running for <\/span>15m<\/span><\/span><\/span><\/button>/);
    expect(markup).toContain('title="c-52 · Visual replies: steps 2-4 · Running · remote · Running for 15m"');
    expect(markup).not.toContain('>remote<');
  } finally {
    clock.mockRestore();
  }
});

test("a declared wait keeps its reason on a second line and the countdown on the title line", () => {
  const held = card("c-52", "one", "held", 0);
  expect(render([held], false)).toContain('aria-label="Needs mate attention"');
  const at = 60_000;
  const clock = spyOn(Date, "now").mockReturnValue(at);
  try {
    const markup = render([{ ...held, wait: { declaredBy: "firstmate", reason: "merge queue", at, until: at + 60_000 } }], false);
    expect(markup).toContain('aria-label="Waiting"><title>Waiting</title><circle cx="7" cy="7" r="5"></circle></svg>');
    expect(markup).toMatch(/>1m left<\/span><\/span><span [^>]*>waiting: merge queue<\/span>/);
    expect(markup).toContain('title="c-52 · c-52 · Waiting · waiting: merge queue"');
    expect(markup).not.toContain("Needs mate attention");
  } finally {
    clock.mockRestore();
  }
});

test("a held card with a verification failure shows the error on a second line", () => {
  const held = { ...card("c-52", "one", "held", 0), verify: { status: "failed" as const, reviewRounds: 0, updatedAt: 0 } };
  const markup = render([held], false);
  expect(markup).toMatch(/>c-52<\/span><\/span><span [^>]*>Verification failed<\/span>/);
  expect(markup).toContain('title="c-52 · c-52 · Needs mate attention · Verification failed"');
});

const lane = LaneConfigSchema.parse({ id: "ship", name: "Shipping" });
const repo = RepoConfigSchema.parse({ id: "fleet", name: "Fleet v4", path: "/fixture" });
const host = HostConfigSchema.parse({ id: "laptop", label: "Laptop (local)" });
const initiative = { id: "release", mate: lane.id, title: "Release", summary: "", createdAt: 0, updatedAt: 0 };

function renderGroups(prefs: Record<string, boolean> = {}) {
  const releaseCard = { ...card("c-1", repo.id, "running", 0), mate: lane.id, initiativeId: initiative.id };
  const cards = [releaseCard, { ...releaseCard, id: "c-2", title: "c-2" }, card("c-3", null, "queued", 0)];
  return renderToStaticMarkup(<MateTree lanes={[lane]} cards={cards} triggers={[]} showClosed={false}
    repos={[repo]} hosts={[host]} localHostId={host.id} initiatives={[initiative]} prefs={prefs} save={() => {}}
    view={{ kind: "project", projectId: repo.id, mateId: lane.id }} onSelect={() => {}} />);
}

test("sidebar groups show their names (and project machine), followed by a trailing chevron", () => {
  const html = renderGroups();
  const buttons = html.match(/<button\b.*?<\/button>/g) ?? [];
  for (const [label, text] of [
    ["Shipping", "Shipping"],
    ["project Fleet v4", "Fleet v4Laptop (local)"],
    ["initiative Release", "Release"],
  ]) {
    const nameIndex = buttons.findIndex((button) => button.replace(/<[^>]+>/g, "") === text);
    expect(nameIndex).toBeGreaterThanOrEqual(0);
    const [name, toggle] = buttons.slice(nameIndex, nameIndex + 2);
    expect(name).not.toContain("<svg");
    expect(toggle).toContain(`aria-label="Collapse ${label}"`);
    expect(toggle).toMatch(/type="button".*aria-expanded="true".*<svg.*lucide-chevron-right.*rotate-90/);
  }
  expect(buttons.find((button) => button.includes(">Fleet v4<"))).toContain('aria-current="page"');
  expect(html).not.toMatch(/Most urgent card|active cards|cards in initiative/);
  expect(html).toContain('role="img" aria-label="Running"');
});

test("collapsed groups expose their state and unrotated chevrons", () => {
  const projectKey = `project:${JSON.stringify([lane.id, repo.id])}`;
  const html = renderGroups({ [`mate:${lane.id}`]: false, [projectKey]: false, [`${projectKey}:initiative:${initiative.id}`]: false });
  const buttons = html.match(/<button\b.*?<\/button>/g) ?? [];
  for (const label of ["Shipping", "project Fleet v4", "initiative Release"]) {
    const toggle = buttons.find((button) => button.includes(`aria-label="Expand ${label}"`));
    expect(toggle).toMatch(/aria-expanded="false".*<svg.*lucide-chevron-right/);
    expect(toggle).not.toContain("rotate-90");
  }
  expect(buttons.find((button) => button.includes(">No project<"))).toMatch(/aria-expanded="true".*>No project<.*lucide-chevron-right.*rotate-90/);
});
