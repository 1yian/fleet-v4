import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { navigationTree } from "../../web/src/navigationTree.ts";
import { createFleetInstance } from "../cli.ts";
import { RepoConfigSchema } from "../config/schema.ts";
import { routeFindings } from "./reviewHandoff.ts";

let home: string;
let runtime: Awaited<ReturnType<typeof createFleetInstance>>;
const mate = "firstmate";
const fleet = "fleet-v4";
const other = "demo-app";
const open = () => createFleetInstance({ fleetHome: home, startScheduler: false, peerDiscovery: false });

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "fleet-decision-projects-"));
  writeFileSync(join(home, "fleet.yaml"), JSON.stringify({ piAuthPath: join(home, "auth.json"), piTiersPath: join(home, "tiers.json") }));
  runtime = await open();
  for (const [id, name] of [[fleet, "Fleet v4"], [other, "Demo App"]] as const) {
    runtime.configStore.upsertRepo(RepoConfigSchema.parse({ id, name, path: join(home, id) }));
  }
});

afterEach(() => {
  runtime.cards.close();
  rmSync(home, { recursive: true, force: true });
});

const run = (args: string[], mateId = mate) => runtime.executeAxi(runtime.mintAxiToken({ role: "mate", mateId }), args);
const task = (title: string, project = fleet, initiativeId?: string) => runtime.cards.create({ mate, title, body: "Implement change", project, initiativeId });
const surfaced = (stdout: string) => {
  expect(stdout).toContain("card:");
  return runtime.cards.get(/^card: (\S+)$/mu.exec(stdout)![1]!)!;
};
const emit = async (title: string, summary: string, ...args: string[]) => surfaced((await run(["emit", "--title", title, "--summary", summary, ...args])).stdout);

test("emit accepts an explicit project, inherits a referenced card, and never moves an existing builder", async () => {
  const builder = task("Visual replies");
  runtime.cards.hold(builder.id, mate);
  expect(await emit("Milestone proof", "Ready", "--project", other)).toMatchObject({ project: other, state: "held", holder: "captain", kindSource: "mate:emit" });
  expect(await emit("Visual replies: build plan", `Plan for ${builder.id}`)).toMatchObject({ project: fleet, kindSource: "mate:emit" });
  expect(await emit("Milestone proof", "Ready", "--card", builder.id)).toMatchObject({ id: builder.id, project: fleet, kindSource: null });
  expect((await run(["emit", "--title", "Test", "--summary", "Test", "--card", builder.id, "--project", other])).stdout).toContain("already belongs to project");
  expect((await run(["emit", "--title", "Test", "--summary", "Test", "--project", "typo"])).stdout).toContain("Unknown project");
});

test("emit infers from initiative or the mate's most recent related touch, not unrelated activity", async () => {
  const initiative = runtime.cards.upsertInitiative({ mate, title: "Sidebar organization" });
  const first = task("Visual replies setup", fleet, initiative.id);
  const newer = task("Visual replies prototype", other);
  const unrelated = task("Build dashboard", other);
  expect(await emit("Choose a layout", "Which layout?", "--initiative", initiative.id)).toMatchObject({ project: fleet, initiativeId: initiative.id });
  expect(await emit("Choose a layout", "For Sidebar organization")).toMatchObject({ project: fleet, initiativeId: initiative.id });
  await run(["card", first.id]);
  await run(["card", newer.id]);
  await run(["card", unrelated.id]);
  await run(["card", first.id], "other-mate");
  expect(await emit("Visual replies: build plan", "Which layout?")).toMatchObject({ project: other });
  expect(await emit("Accounts", "Which account should we use?")).toMatchObject({ project: null });
  await run(["card", first.id]);
  expect(await emit("Visual replies: build plan", "Which layout?")).toMatchObject({ project: fleet });
});

test("project safety decisions stay standalone and apply only after approval", async () => {
  const change = ["setup", "update-repo", "--id", fleet, "--merge-policy", "auto"];
  const declined = surfaced((await run(change)).stdout);
  expect(declined).toMatchObject({ project: fleet, kindSource: "mate:emit", holder: "captain" });
  expect((await runtime.resolveCaptainCard(declined.id, { actionId: "decline" }))?.state).toBe("canceled");
  expect(runtime.configStore.getRepo(fleet)?.mergePolicy).toBe("ask_on_breaking");
  const approved = surfaced((await run(change)).stdout);
  expect((await runtime.resolveCaptainCard(approved.id, { actionId: "approve" }))?.state).toBe("done");
  expect(runtime.configStore.getRepo(fleet)?.mergePolicy).toBe("auto");
});

test("new review questions surface on the original builder with its project", async () => {
  const builder = task("Add sidebar grouping");
  const routed = routeFindings(runtime.cards, builder, {
    status: "failed", reviewRounds: 1, updatedAt: 0,
    verdict: { head: "a".repeat(40), code: "findings", risk: "low", note: "One choice", findings: [{ id: "f1", file: "ui.ts", line: 1, severity: "warning", text: "Leave old labels?", action: "ask-user" }] },
  });
  expect(routed).toBe(true);
  expect(runtime.cards.listInbox()).toEqual([]);
  const question = await emit("Sidebar review", "Leave the old labels?", "--card", builder.id, "--review-finding", "f1", "--recommendation", "Keep as built", "--actions", JSON.stringify([
    { id: "keep", label: "Keep as built", effect: "decline", isDefault: true },
    { id: "change", label: "Change labels", effect: "reply" },
  ]));
  expect(question).toMatchObject({ id: builder.id, project: fleet, holder: "captain", cardUi: { reviewQuestion: { findingId: "f1" } } });
  expect(runtime.cards.list()).toHaveLength(1);
});

test("startup backfills clearly attributed legacy decisions and the sidebar keeps global cards separate", async () => {
  const builder = task("Build sidebar");
  task("Visual replies");
  const legacy = (title: string, body: string, extras: Partial<Parameters<typeof runtime.cards.create>[0]> = {}) =>
    runtime.cards.create({ mate, title, body, state: "held", holder: "captain", cardUi: { actions: [], uiState: {} }, ...extras });
  const named = legacy("How should landed Fleet changes go live?", "Choose a release policy", { state: "done" });
  const linked = legacy("Sidebar question", `See ${builder.id}.`);
  const byTaskTitle = legacy("Visual replies: build plan", "Choose a layout");
  const review = legacy("Review questions", "Please decide", { branchFrom: builder.id });
  const safety = legacy("Confirm safety change: old project name", "Requested a change", { cardUi: { actions: [], uiState: {}, pendingChange: { kind: "update_repo", repoId: fleet, patch: { sandbox: false } } } });
  const titled = legacy("Confirm safety change: Fleet v4", "Requested a change");
  const global = legacy("Machines and accounts", "Choose the default machine and model account");
  const ambiguous = legacy("Where should this live?", "Compare Fleet v4 and Demo App");
  const plainTask = runtime.cards.create({ mate, title: "Compare notes for Fleet v4", body: "Write a summary" });
  const dbPath = runtime.cards.dbPath;
  runtime.cards.close();
  // Current routing no longer lets the system create captain-held review children.
  const db = new Database(dbPath);
  db.run("UPDATE cards SET created_by = 'system:review-question' WHERE id = ?", [review.id]);
  db.close();
  runtime = await open();

  for (const card of [named, linked, byTaskTitle, review, safety, titled]) {
    expect(runtime.cards.get(card.id)).toMatchObject({ project: fleet, state: card.state, updatedAt: card.updatedAt });
  }
  const groups = navigationTree([], runtime.cards.list(), [], runtime.configStore.get().repos, true).children;
  expect(groups.map(g => [g.title, g.cardCount])).toEqual([["Fleet v4", 8], ["No project", 3]]);
  expect(groups[1]!.children.map(c => c.card?.id).sort()).toEqual([global.id, ambiguous.id, plainTask.id].sort());
});
