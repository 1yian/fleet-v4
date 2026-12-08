// bun e2e/escalation-ladder.ts — real runtime, worker conversation and git; offline model.
import assert from "node:assert/strict";
import { createGitFixture } from "../test-support/gitFixture.ts";
import { shellQuote } from "../src/runner/hosts.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFleetInstance } from "../src/cli.ts";
import { RepoConfigSchema } from "../src/config/schema.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

const fixture = createGitFixture();
const { root, git } = fixture;
const workerCommit = ["bun", join(import.meta.dirname, "../test-support/gitFixture.ts"), root, "Choose CSV"].map(shellQuote).join(" ");
writeFileSync(join(root, "fleet.yaml"), JSON.stringify({ piAuthPath: join(root, "auth.json"), piTiersPath: join(root, "tiers.json"),
  lanes: [{ id: "delivery", name: "Delivery", parentMateId: "engineering" }, { id: "engineering", name: "Engineering" }] }));
const runtime = await createFleetInstance({ fleetHome: root, peerDiscovery: false, startScheduler: false, pollIntervalMs: 600_000,
  beforeStart: inst => installFauxE2eProviders(inst.router.models, { workerCommit, breakingChoice: "breaking" }) });
const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
const { cards } = runtime;
try {
  await runtime.start();
  const execute = runtime.executeAxi.bind(runtime);
  runtime.executeAxi = async (token, args) => {
    const result = await execute(token, args);
    console.log(`AXI ${JSON.stringify(args)} exit=${result.exitCode}\n${result.stdout}`);
    return result;
  };
  const axi = async (mateId: string, ...args: string[]) => {
    const res = await runtime.executeAxi(runtime.mintAxiToken({ role: "mate", mateId }), args);
    assert.equal(res.exitCode, 0);
    assert.doesNotMatch(res.stdout, /status: failed/);
  };
  for (const mergePolicy of ["ask_always", "ask_on_breaking"] as const) {
    console.log(`\nPolicy: ${mergePolicy}`);
    const path = join(root, mergePolicy), wt = path + "-wt", branch = "fleet/builder", base = "fixture-base";
    mkdirSync(path);
    fixture.init(path, base);
    git(path, "config", "user.name", "Fixture");
    git(path, "config", "user.email", "fixture@localhost");
    git(path, "commit", "--allow-empty", "-m", "Base");
    const initial = git(path, "rev-parse", base);
    fixture.worktree(path, wt, branch);
    runtime.configStore.upsertRepo(RepoConfigSchema.parse({ id: mergePolicy, name: mergePolicy, path, baseBranch: base, mergePolicy, sandbox: false, rigor: "standard" }));
    const { id } = cards.create({ mate: "delivery", title: "Escalation proof: choose export format", body: "Implement the chosen export format", project: mergePolicy });
    cards.updateExecution(id, { branchName: branch, worktreePath: wt });
    const card = () => cards.get(id)!;
    const held = (holder: string) => {
      console.log(`${id} state=${card().state} holder=${card().holder}`);
      assert.equal(card().state, "held"); assert.equal(card().holder, holder);
    };
    const wake = (mate: string, note: string) => {
      const batch = cards.nextWakeBatch(mate)!;
      console.log(`wake ${mate}: ${JSON.stringify(batch?.notes)}`);
      assert(batch?.notes.some(n => n.includes(note)));
      cards.acknowledgeWakeBatch(mate, batch.id, batch.notes);
    };
    const climb = async (from: string, to: string) => { await axi(from, "escalate", id); held(to); };
    const emit = async (summary: string) => {
      await axi("firstmate", "emit", "--card", id, "--title", "Builder decision", "--summary", summary);
      held("captain");
    };
    const answer = async (actionId: string) => {
      assert(card().cardUi?.actions.some(a => a.id === actionId));
      await runtime.resolveCaptainCard(id, { promptId: card().cardUi?.promptId, actionId });
      const entry = cards.listEntries(id).findLast(e => e.by === "captain" && e.kind === "decision");
      console.log(`history ${id}: ${JSON.stringify(entry)}`);
      assert.equal(entry?.meta?.actionId, actionId);
    };
    await runtime.runWorkerCard(cards.claimCard(id)!);
    held("delivery");
    const conv = card().conversationId;
    if (!card().cardUi) console.log(cards.listEntries(id).map(e => [e.kind, e.text]));
    assert(conv); assert.deepEqual(card().cardUi?.actions.map(a => a.id), ["csv", "json"]);
    wake("delivery", "Choose an export format");
    if (mergePolicy === "ask_always") {
      // Drive the scheduler's chase pass with a synthetic clock, including delivery of the reminder.
      const chase = (now: number) => cards.enqueueStaleChases({ baseMs: 100, maxCount: 1, now });
      chase(Date.now() + 101); held("delivery"); wake("delivery", "reminder #1");
      chase(Date.now() + 1000); held("engineering"); wake("engineering", "across 1 reminders");
    } else await climb("delivery", "engineering");
    await climb("engineering", "firstmate"); await emit("Which format should the builder implement?");
    await answer("csv");
    const until = Date.now() + 30_000;
    // The held state is visible before the resumed worker finishes its WIP checkpoint.
    while (runtime["activeWorkers"].has(id) && Date.now() < until) await Bun.sleep(20);
    assert(!runtime["activeWorkers"].has(id), "resumed worker did not settle");
    held("delivery"); assert.equal(card().conversationId, conv);
    assert.equal(git(wt, "show", "HEAD:format.txt"), "CSV");
    console.log(`resumed conversation ${conv}: committed format.txt=CSV; verify=${JSON.stringify(card().verify)}`);
    assert.equal(card().verify?.status, "passed");
    if (mergePolicy === "ask_on_breaking") assert.equal(card().verify?.breakingVerdict, "breaking");
    assert.equal(git(path, "rev-parse", base), initial);
    wake("delivery", `${id} ready to merge; project requires captain approval`);
    await climb("delivery", "engineering"); await climb("engineering", "firstmate");
    await emit("Approve landing the verified change?"); await answer("merge");
    const head = git(path, "rev-parse", base);
    console.log(`landed ${id}: ${card().state}/${card().verify?.status} ${initial} -> ${head}`);
    assert.equal(card().state, "done", cards.listEntries(id).slice(-5).map(e => e.text).join("\n")); assert.equal(card().verify?.status, "merged");
    assert.notEqual(head, initial); assert.equal(card().verify?.verifiedHead, head); assert.equal(git(path, "show", `${base}:format.txt`), "CSV");
  }
  console.log("PASS: both builders resumed and landed only after captain merge approval.");
} finally {
  await runtime.stop(); await server.stop(true); cards.close(); fixture.close();
}
