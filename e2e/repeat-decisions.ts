import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { findChromeBinary } from "./cdp.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

if (process.argv[2] !== "--fixture") {
  const home = mkdtempSync(join(tmpdir(), "fleet-repeat-decisions-"));
  try {
    const child = Bun.spawn([process.execPath, import.meta.filename, "--fixture", ...process.argv.slice(2)], {
      env: { ...process.env, HOME: home, FLEET_HOME: home, CHROME_PATH: findChromeBinary() }, stdout: "inherit", stderr: "inherit",
    });
    process.exitCode = await child.exited;
  } finally { rmSync(home, { recursive: true, force: true }); }
  process.exit(process.exitCode ?? 0);
}

const home = process.env.FLEET_HOME!;
assert(home === process.env.HOME && home.startsWith(join(tmpdir(), "fleet-repeat-decisions-")));
const { createFleetInstance } = await import("../src/cli.ts");
const { startFleetHttpServer } = await import("../src/server/http.ts");
const requests: unknown[] = [];
const runtime = await createFleetInstance({ fleetHome: home, startScheduler: false, beforeStart: (instance) => {
  installFauxE2eProviders(instance.router.models, { repeatChoice: (state) => { requests.push(state); return "prior_1"; } });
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
  const makeCard = (title: string, pr: number) => {
    const card = runtime.cards.create({ mate, title, body: title, holder: mate, state: "held", initiativeId: initiative.id });
    return runtime.cards.updateExecution(card.id, { branchName: `voice-${pr}`, prUrl: `https://github.com/example/fleet/pull/${pr}` })!;
  };
  const actions = JSON.stringify([{ id: "approve", label: "Approve as is", effect: "approve" }, { id: "decline", label: "Not yet" }]);
  const first = makeCard("Review finished-clip voice input", 83), second = makeCard("Review live voice dictation", 88);
  const firstTitle = "Approve finished-clip voice input (PR #83)", secondTitle = "Approve live voice dictation (PR #88)";
  const firstEmit = ["emit", "--card", first.id, "--title", firstTitle, "--tsx", 'export default function App() { return <p>Transcribes only after the recording ends.</p>; }', "--actions", actions];
  const secondEmit = ["emit", "--card", second.id, "--title", secondTitle, "--openui", 'root = Col([Badge("PR #88", "brand"), Text("Streams words during recording.")])', "--actions", actions];
  assert.match(await cli(...firstEmit), /status: surfaced/u);
  const approve = async (id: string) => {
    const response = await fetch(`${url}/api/cards/${id}/resolve`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ actionId: "approve" }) });
    assert.equal(response.status, 200);
    const { card } = await response.json();
    assert.equal(card.state, "done");
    console.log(`Captain approved ${id}; state: ${card.state}`);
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
    await page.getByRole("article", { name: secondTitle, exact: true }).getByRole("button", { name: "Approve as is" }).waitFor();
    if (process.argv.includes("--shots")) {
      mkdirSync("artifacts", { recursive: true });
      await page.screenshot({ path: "artifacts/repeat-decisions-inbox.png" });
    }
  } finally { await browser.close(); }

  assert.match(await cli(...firstEmit), new RegExp(`Bounced by repeat-decision gate: captain already decided this in ${first.id}`, "u"));
  await approve(second.id);
  assert.match(await cli(...secondEmit), new RegExp(`Bounced by repeat-decision gate: captain already decided this in ${second.id}`, "u"));
  const [canvas, openui] = requests as Array<{ newCard: { cardId: string; prUrl: string; branch: string; visualText: string }; previousDecisions: Array<{ cardId: string; state: string; summary: string }> }>;
  assert.equal(requests.length, 2);
  for (const [request, card, question, visible] of [
    [canvas!, first, firstTitle, "Transcribes only after the recording ends."],
    [openui!, second, secondTitle, "Streams words during recording."],
  ] as const) {
    assert.equal(request.newCard.cardId, card.id);
    assert.equal(request.newCard.prUrl, card.prUrl);
    assert.equal(request.newCard.branch, card.branchName);
    assert(request.newCard.visualText.includes(visible));
    assert.deepEqual(request.previousDecisions.map(({ cardId, state, summary }) => ({ cardId, state, summary })), [{ cardId: card.id, state: "done", summary: question }]);
  }
  console.log("Verified separate approvals in one initiative, repeat bounces, and OpenUI/Canvas classifier context.");
} finally {
  server.stop(true);
  await runtime.stop();
  runtime.cards.close();
}
