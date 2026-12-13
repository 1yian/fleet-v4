import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";
import { findChromeBinary } from "./cdp.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

if (process.argv[2] !== "--fixture") {
  const home = mkdtempSync(join(process.cwd(), ".fleet-repeat-decisions-"));
  try {
    const child = Bun.spawn([process.execPath, import.meta.filename, "--fixture", ...process.argv.slice(2)], {
      env: { ...process.env, HOME: home, FLEET_HOME: home, CHROME_PATH: findChromeBinary() }, stdout: "inherit", stderr: "inherit",
    });
    process.exitCode = await child.exited;
  } finally { rmSync(home, { recursive: true, force: true }); }
  process.exit(process.exitCode ?? 0);
}

const home = process.env.FLEET_HOME!;
assert(home === process.env.HOME && home.startsWith(join(process.cwd(), ".fleet-repeat-decisions-")));
const { createFleetInstance } = await import("../src/cli.ts");
const { startFleetHttpServer } = await import("../src/server/http.ts");
const requests: unknown[] = [];
let repeatChoice = "prior_1", onRepeatRequest: (() => void) | undefined;
const runtime = await createFleetInstance({ fleetHome: home, startScheduler: false, beforeStart: (instance) => {
  installFauxE2eProviders(instance.router.models, { repeatChoice: (state) => { requests.push(state); onRepeatRequest?.(); return repeatChoice; } });
} });
const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
const url = `http://127.0.0.1:${server.port}`;
const mate = "firstmate", token = runtime.mintAxiToken({ role: "mate", mateId: mate });
const cli = async (...args: string[]) => {
  const cmd = Bun.spawn([process.execPath, "src/cli.ts", ...args], {
    env: { ...process.env, FLEET_API_URL: url, FLEET_AXI_TOKEN: token }, stdout: "pipe", stderr: "inherit",
  });
  const output = await new Response(cmd.stdout).text();
  assert.equal(await cmd.exited, 0, output);
  console.log(output.trim());
  return output;
};

try {
  const initiative = runtime.cards.createInitiative({ mate, title: "Enable voice input in Fleet" });
  const makeCard = (title: string, pr: number, project?: string) => {
    const card = runtime.cards.create({ mate, title, body: title, holder: mate, state: "held", initiativeId: initiative.id, project });
    return runtime.cards.updateExecution(card.id, { branchName: `voice-${pr}`, prUrl: `https://github.com/example/fleet/pull/${pr}` })!;
  };
  const actions = JSON.stringify([{ id: "approve", label: "Approve as is", effect: "approve" }, { id: "reject", label: "Reject" }]);
  const firstTitle = "Ready to land?", secondTitle = "Approve live voice dictation (PR #88)";
  const first = makeCard(firstTitle, 83, "fleet"), second = makeCard("Review live voice dictation", 88);
  const firstSummary = "Batch transcription starts after submitting a recording.", secondSummary = "Dictation inserts words in the editor live.";
  const hiddenText = "private-canvas@example.com", hiddenProp = "private-openui@example.com";
  const tsx = `export default function App() { return <p>{/* "${hiddenText}" */}Transcribes only after the recording ends.</p>; }`;
  const openui = `root = Col([Badge("PR #88", "brand"), Text("Streams words during recording."), Tabs([TabItem("${hiddenProp}", "Details", [])])])`;
  const firstEmit = ["card", "ask", first.id, "--title", firstTitle, "--summary", firstSummary, "--tsx", tsx, "--actions", actions];
  const secondEmit = ["card", "ask", second.id, "--title", secondTitle, "--summary", secondSummary, "--openui", openui, "--actions", actions];
  runtime.cards.addEntry(first.id, { by: "captain", kind: "decision", text: "Approve as is" });
  const replacementPr = "https://github.com/example/fleet/pull/84";
  runtime.cards.updateExecution(first.id, { prUrl: replacementPr });
  assert.match(await cli(...firstEmit), /status: surfaced/u, "A pre-upgrade approval must not inherit a later PR");
  const approve = async (id: string, reply?: string, uiState?: Record<string, unknown>) => {
    const response = await fetch(`${url}/api/cards/${id}/resolve`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ promptId: runtime.cards.get(id)?.cardUi?.promptId, actionId: "approve", reply, uiState }) });
    assert.equal(response.status, 200);
    const { card } = await response.json();
    assert.equal(card.state, "held");
    assert.equal(card.holder, mate);
  };
  await approve(first.id);
  assert.match(await cli(...secondEmit), /status: surfaced/u);
  assert.equal(requests.length, 0, "An unrelated approval must not be offered to the classifier");

  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, chromiumSandbox: process.env.FLEET_WORKER_SANDBOX !== "1" });
  try {
    const page = await browser.newPage({ viewport: { width: 1250, height: 850 }, reducedMotion: "reduce" });
    await page.goto(url);
    await page.getByRole("navigation", { name: "Main navigation" }).getByRole("button", { name: /^Inbox\b/u }).click();
    await page.getByRole("tab", { name: "Needs you (1)" }).waitFor();
    const secondArticle = page.getByRole("article", { name: secondTitle, exact: true });
    await secondArticle.getByRole("button", { name: "Open", exact: true }).click();
    await secondArticle.getByRole("button", { name: "Approve as is" }).waitFor();
    if (process.argv.includes("--shots")) {
      mkdirSync("artifacts", { recursive: true });
      await page.screenshot({ path: "artifacts/repeat-decisions-inbox.png", animations: "disabled" });
    }
  } finally { await browser.close(); }

  assert.match(await cli(...firstEmit), new RegExp(`Bounced by repeat-decision gate: captain already decided this in ${first.id}`, "u"));
  await approve(second.id);
  assert.match(await cli("card", "close", second.id, "--result", "Captain approved live dictation."), /status: done/u);
  assert.match(await cli(...secondEmit), new RegExp(`Bounced by repeat-decision gate: captain already decided this in ${second.id}`, "u"));
  type Target = { cardId: string; prUrl: string | null; branch: string | null };
  type Details = { consequences: string | null; recommendation: string | null; actions: Array<{ label: string; effect: string }> };
  type Request = {
    newCard: Target & Details & { visualText: string; visualHash: string | null; summaryHash: string; blockedTargets: Target[] };
    previousDecisions: Array<Target & Details & { decision: string; state: string; summary: string | null; summaryHash: string | null; visualText: string | null; visualHash: string | null; contextKnown: boolean; blockedTargets: Target[] }>;
  };
  const [canvasRequest, openuiRequest] = requests as Request[];
  assert.equal(requests.length, 2);
  for (const [request, card, pr, state, summary, visible, hidden] of [
    [canvasRequest!, first, replacementPr, "held", firstSummary, "Transcribes only after the recording ends.", hiddenText],
    [openuiRequest!, second, second.prUrl, "done", secondSummary, "Streams words during recording.", hiddenProp],
  ] as const) {
    assert.equal(request.newCard.cardId, card.id);
    assert.equal(request.newCard.prUrl, pr);
    assert.equal(request.newCard.branch, card.branchName);
    assert(request.newCard.visualText.includes(visible));
    assert.match(request.newCard.visualHash ?? "", /^[a-f0-9]{64}$/u);
    assert.equal(request.previousDecisions[0]?.visualHash, request.newCard.visualHash);
    assert.deepEqual(request.previousDecisions.map(({ cardId, state, summary }) => ({ cardId, state, summary })), [{ cardId: card.id, state, summary }]);
    assert(request.previousDecisions[0]!.visualText!.includes(visible));
    assert(!JSON.stringify(request).includes(hidden));
  }

  runtime.cards.updateExecution(first.id, { prUrl: "https://github.com/example/fleet/pull/85" });
  assert.match(await cli(...firstEmit), /status: surfaced/u, "Approval must not follow the same held card and branch to another PR");
  assert.equal(requests.length, 2);

  await approve(first.id);
  assert.match(await cli("card", "create", "--ask", "--blocks", first.id, ...firstEmit.slice(3)), new RegExp(`Bounced by repeat-decision gate: captain already decided this in ${first.id}`, "u"));
  const linked = (requests as Request[]).at(-1)!;
  assert.equal(linked.newCard.cardId, first.id);
  assert.equal(linked.newCard.prUrl, "https://github.com/example/fleet/pull/85");
  assert.equal(linked.newCard.branch, first.branchName);
  assert(linked.newCard.visualText.includes("Transcribes only after the recording ends."));
  assert.deepEqual(linked.previousDecisions.map(({ cardId, summary }) => ({ cardId, summary })), [{ cardId: first.id, summary: firstSummary }]);

  const checklistPrefix = "Confirm that production remains healthy. ".repeat(120);
  for (const [flag, checklist] of [
    ["--openui", (last: string) => `root = Col([Text(${JSON.stringify(checklistPrefix)}), Text(${JSON.stringify(last)})])`],
    ["--html", (last: string) => `<p>${checklistPrefix}</p><p hidden>Internal marker</p><p>${last}</p>`],
    ["--tsx", (last: string) => `const migrationRisk = ${JSON.stringify(last)}; export default function App() { return <><p>Migration risk:</p><p>{migrationRisk}</p></>; }`],
  ] as const) {
    const emit = ["card", "ask", first.id, "--title", firstTitle, "--summary", firstSummary, "--actions", actions, flag];
    assert.match(await cli(...emit, checklist("No migration"), "--force-ask"), /status: surfaced/u);
    await approve(first.id);
    assert.match(await cli(...emit, checklist("No migration")), /Bounced by repeat-decision gate/u);
    assert.match(await cli(...emit, checklist("Destructive migration required")), /status: surfaced/u);
  }

  const summaryReview = makeCard("Review the release checklist", 91, "fleet");
  const summaryEmit = ["card", "ask", summaryReview.id, "--title", "Review the release checklist", "--actions", actions, "--html", "<p>Confirm release readiness</p>", "--summary"];
  assert.match(await cli(...summaryEmit, `${checklistPrefix}No migration`), /status: surfaced/u);
  await approve(summaryReview.id);
  assert.match(await cli(...summaryEmit, `${checklistPrefix}No migration`), /Bounced by repeat-decision gate/u);
  const summaryRequest = (requests as Request[]).at(-1)!;
  assert.match(summaryRequest.newCard.summaryHash, /^[a-f0-9]{64}$/u);
  assert.equal(summaryRequest.previousDecisions[0]?.summaryHash, summaryRequest.newCard.summaryHash);
  const beforeChangedSummary = requests.length;
  assert.match(await cli(...summaryEmit, `${checklistPrefix}Destructive migration required`), /status: surfaced/u);
  assert.equal(requests.length, beforeChangedSummary, "A changed summary suffix must disqualify the prior decision before classification");

  const outageReview = makeCard("Schedule database maintenance", 95, "fleet");
  const maintenance = ["card", "ask", outageReview.id, "--title", "Schedule database maintenance", "--summary", "Apply the database update on Friday."];
  const askMaintenance = (consequences: string, recommendation: string, choices: string) => cli(...maintenance, "--consequences", consequences, "--recommendation", recommendation, "--actions", choices);
  assert.match(await askMaintenance("No downtime", "Deploy Friday", actions), /status: surfaced/u);
  const approvalCondition = "Do not deploy until backups are verified.";
  const longApproval = `${"The deployment checklist and rollout owner are confirmed. ".repeat(6)}${approvalCondition}`;
  await approve(outageReview.id, longApproval);
  for (const [consequences, recommendation, choices] of [
    ["Requires a two-hour outage", "Deploy Friday", actions],
    ["No downtime", "Wait until Monday", actions],
    ["No downtime", "Deploy Friday", actions.replace("Approve as is", "Approve staging only")],
    ["No downtime", "Deploy Friday", actions.replace('"effect":"approve"', '"effect":"decline"')],
  ] as const) {
    assert.match(await askMaintenance(consequences, recommendation, choices), /status: surfaced/u, "Changing a decision-relevant field must surface a new ask");
  }
  const maintenanceBounce = await askMaintenance("No downtime", "Deploy Friday", actions);
  assert.match(maintenanceBounce, /Bounced by repeat-decision gate/u);
  assert(maintenanceBounce.includes(`Approve as is: ${longApproval}`), "The bounce must preserve the full captain decision and its condition");
  const maintenanceRequest = (requests as Request[]).at(-1)!;
  for (const question of [maintenanceRequest.newCard, maintenanceRequest.previousDecisions[0]!]) {
    assert.equal(question.consequences, "No downtime");
    assert.equal(question.recommendation, "Deploy Friday");
    assert.deepEqual(question.actions.map(({ label, effect }) => ({ label, effect })), [{ label: "Approve as is", effect: "approve" }, { label: "Reject", effect: "reply" }]);
  }
  assert(!maintenanceRequest.previousDecisions[0]!.decision.includes(approvalCondition), "The classifier receives only an excerpt of the decision");

  const dependent = runtime.cards.create({ mate, title: "Adopt the team approval workflow", body: "Adopt a policy", initiativeId: initiative.id });
  const policy = ["--title", "Which approval workflow should all teams use?", "--summary", "Choose a shared process for all teams.", "--actions", actions];
  const plan = runtime.cards.create({ mate, title: "Adopt a workflow", body: "Settle a policy", initiativeId: initiative.id, project: "fleet", state: "held", holder: mate });
  runtime.cards.addEntry(plan.id, { by: "captain", kind: "answer", text: "All teams should use the shared workflow." });
  assert.match(await cli("card", "ask", plan.id, ...policy), /Bounced by repeat-decision gate/u, "A same-card legacy workflow answer remains eligible");
  const legacy = (requests as Request[]).at(-1)!;
  assert.deepEqual(legacy.previousDecisions.map(({ cardId, prUrl, branch, summary }) => ({ cardId, prUrl, branch, summary })), [{ cardId: plan.id, prUrl: null, branch: null, summary: null }]);
  const legacyVisual = ["card", "ask", plan.id, ...policy, "--html", "<p>All teams should use the shared workflow.</p>"];
  assert.match(await cli(...legacyVisual), /Bounced by repeat-decision gate/u, "A specific legacy answer can match a PR-less visual ask");
  const legacyVisualRequest = (requests as Request[]).at(-1)!;
  assert.equal(legacyVisualRequest.newCard.visualText, "All teams should use the shared workflow.");
  assert.deepEqual(legacyVisualRequest.previousDecisions.map(({ contextKnown, visualHash, visualText }) => ({ contextKnown, visualHash, visualText })), [{ contextKnown: false, visualHash: null, visualText: null }]);
  repeatChoice = "unclear";
  assert.match(await cli(...legacyVisual), /status: surfaced/u, "Uncertain legacy visual matches must surface");
  repeatChoice = "prior_1";
  const firstBlocked = makeCard("Deploy API", 92), secondBlocked = makeCard("Deploy dashboard", 93);
  const pairAsk = ["--title", "Approve the coordinated release?", "--summary", "Both deployments must ship together.", "--actions", actions, "--html", "<p>Deploy API and dashboard together.</p>"];
  const pairSource = await cli("card", "create", "--ask", "--blocks", `${firstBlocked.id},${secondBlocked.id}`, ...pairAsk);
  assert.match(pairSource, /status: surfaced/u);
  const pairId = pairSource.match(/^card: (\S+)$/mu)?.[1];
  assert(pairId, pairSource);
  runtime.cards.updateExecution(secondBlocked.id, { prUrl: "https://github.com/example/fleet/pull/94" });
  await approve(pairId, longApproval);
  assert.match(await cli("card", "close", pairId, "--result", "Captain approved the coordinated release."), /status: done/u);
  assert.match(await cli("card", "create", "--ask", "--blocks", `${firstBlocked.id},${secondBlocked.id}`, ...pairAsk), /status: surfaced/u, "Even a second target's replacement PR must surface, including if changed before approval");
  runtime.cards.updateExecution(secondBlocked.id, { prUrl: secondBlocked.prUrl });
  assert.match(await cli("card", "create", "--ask", "--blocks", `${firstBlocked.id},${secondBlocked.id}`, ...pairAsk, "--consequences", "Requires a two-hour outage"), /status: surfaced/u, "A changed consequence must also surface for a linked ask");
  const pairBounce = await cli("card", "create", "--ask", "--blocks", secondBlocked.id, "--blocks", firstBlocked.id, ...pairAsk);
  assert.match(pairBounce, new RegExp(`Bounced by repeat-decision gate: captain already decided this in ${pairId}`, "u"));
  assert(pairBounce.includes(`Approve as is: ${longApproval}`), "A linked bounce must also preserve the full captain decision");
  const pair = (requests as Request[]).at(-1)!;
  const expectedTargets = [firstBlocked, secondBlocked].map(({ id, prUrl, branchName }) => ({ cardId: id, prUrl, branch: branchName }));
  assert.deepEqual(pair.newCard.blockedTargets, expectedTargets);
  assert.deepEqual(pair.previousDecisions.map(({ cardId, state, blockedTargets }) => ({ cardId, state, blockedTargets })), [{ cardId: pairId, state: "done", blockedTargets: expectedTargets }]);
  assert.match(await cli("card", "create", "--ask", "--blocks", firstBlocked.id, ...pairAsk), /status: surfaced/u, "A subset must not reuse the pair’s approval");
  assert.match(await cli("card", "ask", plan.id, ...policy, "--force-ask"), /status: surfaced/u);
  await approve(plan.id);
  runtime.cards.updateExecution(plan.id, { branchName: "shared-workflow" });
  assert.match(await cli("card", "ask", plan.id, ...policy), /Bounced by repeat-decision gate/u, "Provisioning a branch does not invalidate a prior plan decision");
  const provisioned = (requests as Request[]).at(-1)!;
  assert.equal(provisioned.newCard.branch, "shared-workflow");
  assert.equal(provisioned.previousDecisions[0]?.branch, null);
  const ownDecisionCount = requests.length;
  const sourceOutput = await cli("card", "create", "--ask", "--blocks", dependent.id, "--initiative", initiative.id, ...policy);
  assert.match(sourceOutput, /status: surfaced/u, "An identical question for a different card must surface");
  assert.equal(requests.length, ownDecisionCount);
  const source = sourceOutput.match(/^card: (\S+)$/mu)?.[1];
  assert(source, sourceOutput);
  await approve(source);
  assert.match(await cli("card", "close", source, "--result", "Captain chose the shared workflow."), /status: done/u);
  assert.match(await cli("card", "create", "--ask", "--blocks", dependent.id, "--initiative", initiative.id, ...policy), new RegExp(`Bounced by repeat-decision gate: captain already decided this in ${source}`, "u"));
  const linkedRequestCount = requests.length;
  assert.deepEqual((requests as Request[]).at(-1)!.previousDecisions.map(({ cardId }) => cardId), [source]);
  for (const id of [first.id, second.id, source, dependent.id]) {
    const response = await fetch(`${url}/api/cards/${id}/summary`);
    assert.equal(response.status, 200);
    const { entries } = await response.json();
    assert.equal(entries.some((entry: { kind: string }) => entry.kind === "decision"), id !== dependent.id, "Only the answered cards contain their captain decisions");
    assert(!JSON.stringify(entries).includes("repeatQuestion"), `Classifier context leaked into the entry history of ${id}`);
  }
  runtime.cards.addEntry(dependent.id, { by: "captain", kind: "decision", text: `[Captain chat anchor: #1]\nCaptain answered (${source} - Which approval workflow should all teams use?): Approve as is` });
  assert.match(await cli("card", "ask", dependent.id, ...policy), /status: surfaced/u, "Forwarded decisions, including legacy copies, do not answer the dependent card’s own ask");
  assert.equal(requests.length, linkedRequestCount);
  const directRace = makeCard("Review the rollout", 96, "fleet");
  const rolloutAsk = ["--title", "Approve the rollout?", "--summary", "Roll out the update to the first region.", "--actions", actions];
  const directAsk = ["card", "ask", directRace.id, ...rolloutAsk];
  assert.match(await cli(...directAsk), /status: surfaced/u);
  await approve(directRace.id);
  const directReplacement = "https://github.com/example/fleet/pull/97";
  onRepeatRequest = () => { runtime.cards.updateExecution(directRace.id, { prUrl: directReplacement }); };
  assert.match(await cli(...directAsk), /status: surfaced/u, "A direct match for the PR replaced during classification must not bounce");
  onRepeatRequest = undefined;
  assert.equal((requests as Request[]).at(-1)!.newCard.prUrl, directRace.prUrl);
  await approve(directRace.id);
  assert.match(await cli(...directAsk), /Bounced by repeat-decision gate/u);
  assert.equal((requests as Request[]).at(-1)!.newCard.prUrl, directReplacement);

  const api = makeCard("Roll out the API", 98), dashboard = makeCard("Roll out the dashboard", 99, "fleet");
  const linkedRace = ["card", "create", "--ask", "--blocks", `${api.id},${dashboard.id}`, ...rolloutAsk];
  const surfacedId = (output: string) => {
    assert.match(output, /status: surfaced/u);
    const id = output.match(/^card: (\S+)$/mu)?.[1];
    assert(id, output);
    return id;
  };
  const earlierAsk = surfacedId(await cli(...linkedRace));
  await approve(earlierAsk);
  assert.match(await cli("card", "close", earlierAsk, "--result", "Captain approved the original rollout."), /status: done/u);
  runtime.cards.queue(dashboard.id);
  const worker = runtime.cards.claimCard(dashboard.id);
  assert(worker);
  const linkedReplacement = "https://github.com/example/fleet/pull/100";
  onRepeatRequest = () => { runtime.cards.recordWorkerReport(worker.id, worker.epoch, { status: "in-review", summary: "Review the replacement dashboard PR", pr: linkedReplacement }); };
  const refreshedAsk = surfacedId(await cli(...linkedRace));
  onRepeatRequest = undefined;
  assert.equal((requests as Request[]).at(-1)!.newCard.blockedTargets.find(({ cardId }) => cardId === dashboard.id)?.prUrl, dashboard.prUrl);
  const linkedSummary = await fetch(`${url}/api/cards/${dashboard.id}/summary`);
  assert.equal(linkedSummary.status, 200);
  const { card: linkedDashboard } = await linkedSummary.json();
  assert.equal(linkedDashboard.prUrl, linkedReplacement);
  assert(linkedDashboard.needs.includes(refreshedAsk), "The replacement PR's card must wait for the fresh approval");
  await approve(refreshedAsk);
  assert.match(await cli(...linkedRace), new RegExp(`Bounced by repeat-decision gate: captain already decided this in ${refreshedAsk}`, "u"));

  const interactive = makeCard("Review the deployment environment", 101, "fleet");
  const deploymentForm = '$target = "staging"\nroot = Col([TextInput($target, "Deployment target")])';
  const interactiveAsk = ["--title", "Approve the deployment environment?", "--summary", "Confirm the selected deployment environment.", "--openui", deploymentForm, "--actions", actions];
  assert.match(await cli("card", "ask", interactive.id, ...interactiveAsk), /status: surfaced/u);
  const staging = { target: "staging-west-private" }, production = { target: "production-east-private" };
  await approve(interactive.id, undefined, staging);
  const saved = await fetch(`${url}/api/cards/${interactive.id}/ui-state`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ patch: production }) });
  assert.equal(saved.status, 200);
  const beforeInteractive = requests.length;
  assert.match(await cli("card", "ask", interactive.id, ...interactiveAsk), /status: surfaced/u, "An approval with staging selected cannot suppress an ask with production selected");
  const interactiveSummary = await fetch(`${url}/api/cards/${interactive.id}/summary`);
  assert.equal(interactiveSummary.status, 200);
  assert.deepEqual((await interactiveSummary.json()).card.cardUi.uiState, {}, "A replacement prompt does not inherit the previous prompt's form values");
  await approve(interactive.id, undefined, production);
  assert.match(await cli("card", "create", "--ask", "--blocks", interactive.id, ...interactiveAsk), /status: surfaced/u, "An ask without saved state cannot reuse an approval made with saved or submitted state");
  assert.equal(requests.length, beforeInteractive, "Stateful asks and approvals must stay out of the classifier");
  console.log("Verified approval identity, in-flight PR replacement, interactive state, repeat bounces, visual context, and public decision history.");
} finally {
  server.stop(true);
  await runtime.stop();
  runtime.cards.close();
}
