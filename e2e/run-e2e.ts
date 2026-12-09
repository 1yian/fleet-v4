import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { decode } from "@toon-format/toon";
import { readReport } from "../src/board/reports.ts";
import { reviewBuilderId } from "../src/board/reviewPresentation.ts";
import { readEvidence, type Card, type Entry } from "../src/board/types.ts";
import { visualError } from "../src/board/visualCatalog.ts";
import { createFleetInstance } from "../src/cli.ts";
import { ConfigStore } from "../src/config/store.ts";
import { routeFindings } from "../src/harness/reviewHandoff.ts";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createCodingTools } from "@earendil-works/pi-durable/tools";
import { runReviewRound } from "../src/harness/reviewRound.ts";
import { ReviewWorkerTools } from "../src/harness/reviewWorker.ts";
import { MateTurns } from "../src/harness/turnState.ts";
import { restoreCheckpointCommit } from "../src/harness/workerWorktree.ts";
import { readReviewChange } from "../src/runner/reviewChange.ts";
import { reviewExec } from "../src/runner/reviewSandbox.ts";
import { validateVerdict } from "../src/runner/reviewVerdict.ts";
import { landBranchOnBase, rebaseWorktreeOntoBase, runInternalVerification } from "../src/runner/verify.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { shellQuote } from "../src/runner/hosts.ts";
import { createGitFixture } from "../test-support/gitFixture.ts";
import { CdpPage, findChromeBinary } from "./cdp.ts";
import { installFauxE2eProviders, isMultiplyTask } from "./fauxModels.ts";
import { verifyMateRestart } from "./mate-restart.ts";
import { verifyPullBlockers, verifyPullRebase } from "./pr-delivery.ts";

const LIVE = process.argv.includes("--live") || process.env["FLEET_E2E_LIVE"] === "1";
const SHOTS = process.argv.includes("--shots") || process.env["FLEET_E2E_SHOTS"] === "1";
const SANDBOX = LIVE || !process.argv.includes("--no-sandbox");

const fixtureChild = process.argv.includes("--fixture-child");
const linuxHost = process.platform === "linux" && !fixtureChild && process.env.FLEET_WORKER_SANDBOX !== "1";
const fixture = createGitFixture(linuxHost && /^\/tmp(?:\/|$)/u.test(realpathSync(tmpdir())) ? "/var/tmp" : tmpdir());
const E2E_ROOT = fixture.root;
const gitHelper = join(E2E_ROOT, "gitFixture.ts");
copyFileSync(resolve(import.meta.dirname, "../test-support/gitFixture.ts"), gitHelper);
const fixtureCommit = (message: string) => [process.execPath, gitHelper, E2E_ROOT, message].map(shellQuote).join(" ");
const workerCommit = fixtureCommit("feat: add multiply helper");
const multiplyTask = {
  title: "Add multiply helper with test",
  body: `In src/math.ts, export a new function multiply(a: number, b: number): number that returns a * b. Add a test for multiply in src/math.test.ts, run bun test to confirm it passes, and commit with: ${workerCommit}. Keep it minimal.`,
};
const E2E_HOME = join(E2E_ROOT, "fleet-home");
const E2E_REPO = join(E2E_ROOT, "personal-demo-app");
const REVIEW_REPO = join(E2E_ROOT, "review-loop-repo");
const REVIEW_WT = join(E2E_ROOT, "review-loop-wt");
const CHROME_PROFILE = join(E2E_ROOT, "chrome-profile");
const SHOTS_DIR = LIVE && SHOTS
  ? mkdtempSync(join(tmpdir(), "fleet-v4-live-shots-"))
  : resolve(process.env["FLEET_SHOTS_DIR"] ?? join(import.meta.dirname, "screenshots"));
const LOOPBACK = "127.0.0.1";
let baseUrl: string;

function assert(cond: unknown, msg: string): asserts cond {
  if (cond) return;
  process.exitCode = 1;
  throw new Error(`E2E ASSERTION FAILED: ${msg}`);
}

const cardRow = (id: string) => `li[data-card-id=${JSON.stringify(id)}]`;
// A card header can also contain an expand/collapse button for reviewer children.
const cardButton = (row: string) => `${row} > div > button[title]`;

async function runCmd(cmd: string[], cwd?: string, env?: Record<string, string | undefined>): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(cmd, { cwd, env: env ?? process.env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

function commit(cwd: string, file: string, message: string) {
  fixture.git(cwd, "add", file);
  fixture.git(cwd, "commit", "-qm", message);
}

async function setupDemoRepo(): Promise<void> {
  mkdirSync(join(E2E_REPO, "src"), { recursive: true });
  mkdirSync(join(E2E_REPO, "node_modules", "cow-marker"), { recursive: true });
  writeFileSync(join(E2E_REPO, "package.json"), JSON.stringify({ name: "demo-app", version: "1.0.0", scripts: { test: "bun test" } }, null, 2));
  writeFileSync(join(E2E_REPO, "src", "math.ts"), "export function add(a: number, b: number): number {\n  return a + b;\n}\n");
  writeFileSync(join(E2E_REPO, "src", "math.test.ts"), 'import { expect, test } from "bun:test";\nimport { add } from "./math.ts";\ntest("add works", () => {\n  expect(add(2, 3)).toBe(5);\n});\n');
  writeFileSync(join(E2E_REPO, "node_modules", "cow-marker", "ok.txt"), "prewarmed-deps\n");
  writeFileSync(join(E2E_REPO, ".gitignore"), "node_modules/\n.env.local\n");

  fixture.init(E2E_REPO);
  commit(E2E_REPO, "-A", "initial commit");
  writeFileSync(join(E2E_REPO, "UNCOMMITTED_PERSONAL_FILE.txt"), "do not touch my checkout\n");
}

async function setupReviewRepo(): Promise<void> {
  mkdirSync(REVIEW_REPO, { recursive: true });
  writeFileSync(join(REVIEW_REPO, "base.txt"), "base\n", "utf8");
  fixture.init(REVIEW_REPO);
  fixture.git(REVIEW_REPO, "config", "user.name", "Fleet E2E");
  fixture.git(REVIEW_REPO, "config", "user.email", "e2e@example.invalid");
  commit(REVIEW_REPO, "base.txt", "base");
  fixture.worktree(REVIEW_REPO, REVIEW_WT, "fleet/review-builder");
  writeFileSync(join(REVIEW_WT, "feature.ts"), `export const payload = "${"x".repeat(70_000)}end-marker";\n`, "utf8");
  commit(REVIEW_WT, "feature.ts", "add large feature");
}

async function verifyFluidPlacement() {
  const root = join(E2E_ROOT, 'placement');
  const bin = process.env.FLEET_FIXTURE_BIN!, path = join(root,'project'), remote = join(root,'remote');
  for (const p of [bin,path,remote]) mkdirSync(p,{recursive:true});
  const offline = join(remote,'offline');
  writeFileSync(join(bin,'ssh'), `#!/bin/sh\nwhile [ "$#" -gt 0 ] && [ "$1" != placement-peer ]; do shift; done\n[ "$#" -gt 0 ] && [ ! -f ${shellQuote(offline)} ] || exit 255\nshift\nexec /bin/sh -c "$*"\n`,{mode:0o755});
  fixture.init(path);
  writeFileSync(join(path,'base'),'base'); writeFileSync(join(path,'.gitignore'),'.startup\ncache/\n'); commit(path,'-A','base');
  const runtime = await createFleetInstance({fleetHome:join(root,'fleet'),startScheduler:false});
  try {
    const local = runtime.configStore.getLocalHost();
    runtime.configStore.upsertHost({...local,id:'peer',label:'Peer',sshTarget:'placement-peer',fleetHome:remote});
    runtime.secretStore.set('fluid','PLACEMENT_ENV','fixture-value');
    const {repo} = await runtime.addOrCloneRepo({source:path,id:'fluid',sandbox:false,cowPaths:['cache'],startupScript:'test "$PLACEMENT_ENV" = fixture-value && mkdir -p cache && touch cache/ready && printf started > .startup'});
    const dispatch = async (branchFrom?:string) => {
      const card = await runtime.dispatchCard({mate:'firstmate',title:'Placement proof',body:'Trivial task',project:repo.id,branchFrom});
      await runtime.runWorkerCard(runtime.cards.claimCard(card.id)!);
      const current = runtime.cards.get(card.id)!;
      assert(current.worktreePath && existsSync(join(current.worktreePath,'.startup')), `Missing provision/startup: ${runtime.cards.listEntries(card.id).map(e=>e.text)}`);
      assert(runtime.cards.listEntries(card.id).some(e=>e.by==='system:placement' && e.text.includes('fallback')), 'Missing fallback reason');
      return current;
    };
    writeFileSync(offline,'offline');
    const parent = await dispatch();
    assert(parent.host===local.id,'Offline peer received work');
    writeFileSync(join(parent.worktreePath!,'parent'),'parent'); commit(parent.worktreePath!,'parent','Parent feature');
    const parentHead = fixture.git(parent.worktreePath!,'rev-parse','HEAD');
    rmSync(offline);
    const busy = runtime.cards.create({mate:'firstmate',title:'Active local worker',project:repo.id,body:'Busy',host:local.id});
    runtime.cards.claimCard(busy.id);
    const probe = await runtime.probeHostById('peer');
    assert(probe.reachable, `Fake SSH peer did not come online: ${probe.error}`);
    const child = await dispatch(parent.id);
    assert(child.host==='peer' && child.worktreePath!.startsWith(remote+'/') && fixture.git(child.worktreePath!,'rev-parse','HEAD')===parentHead,`Child did not continue on idle peer: ${child.host}, ${child.worktreePath}, ${runtime.cards.listEntries(child.id).map(e=>e.text)}`);
    assert(existsSync(join(remote,'repos',repo.id,'cache','ready')), 'Replica did not retain a warm cache');
    writeFileSync(offline,'offline');
    runtime.cards.queue(child.id);
    await runtime.runWorkerCard(runtime.cards.claimCard(child.id)!);
    const resumed = runtime.cards.get(child.id)!;
    assert(resumed.host === local.id && resumed.worktreePath && fixture.git(resumed.worktreePath,'rev-parse','HEAD') === parentHead,'Offline worker did not resume from its managed checkpoint');
    installFauxE2eProviders(runtime.router.models);
    const classified = await runtime.dispatchCard({mate:'firstmate',project:repo.id,title:'Classifier placement',body:'Trivial task'});
    assert(classified.host === local.id && runtime.cards.listEntries(classified.id).some(e=>e.by==='system:placement' && e.text.includes('Selected by')), 'Configured decision model did not place card at dispatch');
    console.log('PASS: Classifier and fallback placement, offline exclusion, load balancing, remote startup and cache, cross-machine parent HEAD, and checkpoint failover.');
  } finally { await runtime.stop(); runtime.cards.close(); rmSync(join(bin,'ssh')); }
}

async function verifyHostCheckGate(): Promise<void> {
  const path = join(E2E_ROOT, "host-check-repo");
  mkdirSync(path);
  fixture.init(path);
  writeFileSync(join(path, "base.txt"), "base\n");
  commit(path, "base.txt", "base");
  const localCheck = "git diff --check HEAD^ HEAD";
  const hostChecks = ['test -r "$FLEET_E2E_HOST_INPUT"', 'grep -qx base "$FLEET_E2E_HOST_INPUT"'] as const;
  const task = "Add change despite unavailable host verification";
  const unavailable = "Host verification input is unavailable to this worker";
  const openRuntime = () => createFleetInstance({
    fleetHome: join(E2E_ROOT, "host-check-fleet"), startScheduler: false, peerDiscovery: false, pollIntervalMs: 600_000,
    beforeStart: inst => installFauxE2eProviders(inst.router.models, {
      scenario: (text, round, { systemText, lastToolResult }) => {
        if (!text.includes(task)) return;
        const bash = (command: string) => fauxAssistantMessage([fauxToolCall("bash", { command })], { stopReason: "toolUse" });
        if (round === 0) {
          if (text.startsWith("Resuming Card") && text.includes(`Latest update (system:host-check): ${hostChecks[1]}: fail`)) {
            return bash('fleet-worker report --status blocked --summary "Received the current host failure" --needs "Correct the host input"');
          }
          const confined = SANDBOX ? 'test "$FLEET_WORKER_SANDBOX" = 1 || exit 2; ' : "";
          return bash(`${confined}if ${hostChecks[0]} || ${hostChecks[1]}; then exit 0; fi; printf '%s\\n' ${shellQuote(unavailable)}; exit 1`);
        }
        if (round === 1 && lastToolResult.includes(unavailable)) {
          if (!systemText.includes("A sandbox limitation on verification is not a blocker for implementation.")) {
            return bash(`fleet-worker report --status blocked --summary ${shellQuote(unavailable)} --needs "Run host verification"`);
          }
          return bash(`printf 'change\\n' > change.txt && ${fixtureCommit("Add change")} && ${localCheck} && printf 'Local check passed\\n'`);
        }
        if (round === 2 && lastToolResult.includes("Local check passed")) {
          const checks = `${localCheck}=pass; ${hostChecks[0]}=not-runnable-in-sandbox; ${hostChecks[1]}`;
          return bash(`fleet-worker report --status done --summary "Committed change; verification needs the host" --commit "$(git rev-parse HEAD)" --checks ${shellQuote(checks)} --evidence ${shellQuote(unavailable)}`);
        }
        return fauxAssistantMessage(`Unexpected host-check fixture result at round ${round}: ${lastToolResult}`);
      },
    }),
  });
  let runtime = await openRuntime();
  let server = startFleetHttpServer(runtime, { host: LOOPBACK, port: 0 });
  try {
    runtime.configStore.update({ host: LOOPBACK, port: server.port });
    await runtime.start();
    const repo = runtime.configStore.upsertRepo({
      id: "host-check-repo", name: "Host Checks", source: path, path,
      hostId: runtime.configStore.getLocalHost().id, baseBranch: "main", delivery: "direct", mergePolicy: "auto", rigor: "standard",
      mergeMethod: "squash", sandbox: SANDBOX, cowPaths: [], startupScript: "", review_reviewer_per_round: "same", maxReviewRounds: 3,
    });
    const mate = runtime.mintAxiToken({ role: "mate", mateId: "firstmate" });
    const baseHead = fixture.git(path, "rev-parse", "HEAD");
    runtime.cards.mergeQueue.admit({ project: repo.id, id: `origin/main@${baseHead}`, kind: "upstream", phase: "blocked", head: baseHead, approval: null });
    for (const result of ["fail", "not-runnable-in-sandbox"] as const) {
      const branchName = `fleet/host-check-${result}`;
      const worktreePath = join(E2E_ROOT, `host-check-${result}`);
      fixture.worktree(path, worktreePath, branchName);
      const card = runtime.cards.create({ mate: "firstmate", title: result === "fail" ? "Failing diff check" : task, body: `Add change.txt containing change, and verify with ${localCheck}, ${hostChecks.join(", ")}.`, project: repo.id });
      runtime.cards.updateExecution(card.id, { branchName, worktreePath });
      const claimed = runtime.cards.claimCard(card.id)!;
      const command = result === "fail" ? "git diff --check main HEAD" : hostChecks[0];
      const attach = async (hostCommand: string, ...flags: string[]) => {
        const run = await runCmd(["/bin/sh", "-c", hostCommand], worktreePath, { ...process.env, FLEET_E2E_HOST_INPUT: join(path, "base.txt") });
        assert(run.exitCode === 0, `${hostCommand}: ${run.stderr}`);
        const reply = await runtime.executeAxi(mate, ["evidence", card.id, "--summary", "Host check exited zero", "--kind", "checks", "--command", hostCommand, ...flags]);
        assert(reply.exitCode === 0, reply.stdout);
      };
      const merge = () => runtime.executeAxi(mate, ["merge", card.id]);
      if (result === "fail") {
        writeFileSync(join(worktreePath, "change.txt"), "change\n");
        commit(worktreePath, "change.txt", "Add change");
        await attach(command, "--result", "pass");
        fixture.git(worktreePath, "commit", "--allow-empty", "-m", "Advance HEAD");
        await attach(command);
        await attach("git diff --check", "--result", "pass");
        const worker = runtime.mintAxiToken({ role: "worker", mateId: "firstmate", cardId: card.id, convId: "host-check-builder", epoch: claimed.epoch });
        const report = await runtime.executeAxi(worker, ["report", "--status", "done", "--summary", "Diff check failed", "--commit", fixture.git(worktreePath, "rev-parse", "HEAD"), "--checks", `${command}=fail`]);
        assert(report.exitCode === 0, report.stdout);
      } else {
        await runtime.runWorkerCard(claimed);
        const entries = runtime.cards.listEntries(card.id);
        const report = entries.map(readReport).findLast(Boolean);
        assert(report?.status === "done", `Worker should report done after unavailable verification: ${entries.map(e => e.text).join("\n")}`);
        assert(fixture.git(worktreePath, "show", "HEAD:change.txt") === "change", "Worker must commit the requested file");
        assert(report.commit === fixture.git(worktreePath, "rev-parse", "HEAD"), "Done report must identify the worker commit");
        assert(JSON.stringify(report.checks?.map(c => [c.command, c.result])) === JSON.stringify([[localCheck, "pass"], [hostChecks[0], "not-runnable-in-sandbox"], [hostChecks[1], "blocked"]]), "Done report must list the passing check and each host check separately");
      }
      const head = fixture.git(worktreePath, "rev-parse", "HEAD");
      const waiting = await merge();
      const waitReason = `Awaiting mate host checks at ${head}: `;
      if (result === "fail") {
        assert(waiting.stdout.includes(`Builder reported a failing check: ${command}`), `Stale, untyped, or wrong-command host evidence cleared a failure: ${waiting.stdout}`);
      } else {
        const { message } = decode(waiting.stdout) as { message: string };
        assert(message.includes(`${waitReason}${hostChecks.join("; ")}.`), message);
        assert(runtime.cards.get(card.id)?.holder === "firstmate" && runtime.cards.get(card.id)?.verify?.status === "running", "Unrun checks must wait with the mate instead of failing verification");
        await attach(hostChecks[1], "--result", "pass");
        const partial = await merge();
        const partialMessage = (decode(partial.stdout) as { message: string }).message;
        assert(partialMessage.includes(`${waitReason}${command}.`), partialMessage);
      }
      await attach(command, "--result", "pass");
      const cleared = await merge();
      assert(cleared.stdout.includes("Waiting in merge queue.") && runtime.cards.get(card.id)?.holder === "merge-queue", cleared.stdout);
      const history = (await runtime.executeAxi(mate, ["card", card.id, "--full"])).stdout;
      const { entries } = decode(history) as { entries: { report?: { checks?: { command: string; result: string }[] }; evidence?: { command?: string; result?: string } }[] };
      assert(entries.some(e => e.report?.checks?.some(c => c.command === command && c.result === result)) &&
        entries.some(e => e.evidence?.command === command && e.evidence.result === "pass"), `Card history must retain the builder and host results: ${history}`);
    }
    const marker = join(E2E_ROOT, "host-starts");
    const input = join(E2E_ROOT, "host-input");
    const auto = runtime.configStore.upsertRepo({ ...repo, id: "automatic", hostChecks: hostChecks.map(command => ({ command })), startupScript: `test -z "$(git branch --show-current)" && ln -s ${shellQuote(input)} "$FLEET_E2E_HOST_INPUT" && echo "Checking $FLEET_E2E_HOST_INPUT" && echo started >> ${shellQuote(marker)} && sleep 3` });
    runtime.secretStore.set(auto.id, "FLEET_E2E_HOST_INPUT", ".host-only-input");
    const until = async (predicate: () => boolean, what: string) => {
      const deadline = Date.now() + 45_000;
      while (!predicate() && Date.now() < deadline) await Bun.sleep(50);
      assert(predicate(), what);
    };
    for (const restart of [false, true]) {
      writeFileSync(input, restart ? "base\n" : "wrong\n");
      const card = runtime.cards.create({ mate: "firstmate", title: task, body: "Add change.txt containing change.", project: auto.id });
      const worktreePath = join(E2E_ROOT, card.id);
      const branchName = `fleet/${card.id}`;
      fixture.worktree(path, worktreePath, branchName);
      runtime.cards.updateExecution(card.id, { branchName, worktreePath });
      if (!restart) runtime.cards.addEntry(card.id, { by: "system:landing-rebase", kind: "status", text: "Resolve the PR conflict and report the updated head.", meta: { head: baseHead } });
      const run = runtime.runWorkerCard(runtime.cards.claimCard(card.id)!);
      if (restart) {
        await until(() => existsSync(marker) && readFileSync(marker, "utf8").trim().split("\n").length === 3, "Host command did not start before restart");
        server.stop(true);
        await runtime.stop();
        await run;
        runtime.cards.close();
        runtime = await openRuntime();
        server = startFleetHttpServer(runtime, { host: LOOPBACK, port: 0 });
        runtime.configStore.update({ host: LOOPBACK, port: server.port });
        await runtime.start();
        await until(() => runtime.cards.get(card.id)?.state === "done", "Recovered merge gate did not land the card");
        assert(readFileSync(marker, "utf8").trim().split("\n").length === 4, "Restart replayed an already running host command");
        assert(fixture.git(path, "show", "main:change.txt") === "change", "Host-verified change did not land");
      } else {
        await run;
        assert(runtime.cards.get(card.id)?.state === "queued" && runtime.cards.get(card.id)?.holder === "worker", `Failed check did not return to builder: ${runtime.cards.listEntries(card.id).map(e => e.text).join("\n")}`);
      }
      if (!restart) {
        await runtime.runWorkerCard(runtime.cards.claimCard(card.id)!);
        const response = runtime.cards.listEntries(card.id).findLast(e => e.kind === "report");
        assert(response?.text === "Received the current host failure", `Resumed worker did not receive the current check failure: ${response?.text}`);
      }
      const entries = runtime.cards.listEntries(card.id);
      const head = entries.map(readReport).findLast(r => r?.status === "done")?.commit;
      const results = entries.filter(e => e.by === "system:host-check").map(readEvidence).filter(e => e !== undefined);
      assert(results.length === 2 && results.every(e => e.head === head && typeof e.durationMs === "number" && e.durationMs >= 3000), "Expected timed host evidence for both commands at the reported head");
      const last = results[1]!;
      assert(last.result === (restart ? "pass" : "fail") && last.exitCode === (restart ? 0 : 1), "Unexpected host verdict");
      const log = readFileSync(join(runtime.configStore.evidenceDir, card.id, last.files[0]!.id), "utf8");
      assert(log.includes("Checking [REDACTED:FLEET_E2E_HOST_INPUT]") && !log.includes(".host-only-input"), "Expected full scrubbed host log attachment");
    }
    const dependency = "fleet-host-check-cache-fixture";
    writeFileSync(join(path, ".gitignore"), "node_modules/\n");
    const vendor = join(path, "vendor");
    mkdirSync(vendor);
    writeFileSync(join(vendor, "package.json"), JSON.stringify({ name: dependency, version: "1.0.0" }));
    writeFileSync(join(vendor, "index.js"), 'module.exports = "cold install";\n');
    writeFileSync(join(path, "package.json"), JSON.stringify({ dependencies: { [dependency]: "file:./vendor" } }));
    const locked = await runCmd(["bun", "install", "--lockfile-only"], path);
    assert(locked.exitCode === 0, locked.stderr);
    fixture.git(path, "add", ".gitignore", "package.json", "vendor", "bun.lock");
    fixture.git(path, "commit", "-qm", "Declare offline host-check dependency");
    const managed = runtime.configStore.managedRepoPath("cached", repo.hostId);
    fixture.clone(path, managed);
    const cacheCheck = `bun --no-install -e ${shellQuote(`console.log(require("${dependency}"))`)}`;
    const cached = runtime.configStore.upsertRepo({ ...repo, id: "cached", path: managed, cowPaths: ["node_modules"], hostChecks: [{ command: cacheCheck }] });
    for (const warm of [true, false]) {
      const card = runtime.cards.create({ mate: "firstmate", title: "Verify cached dependencies", body: "Run the dependency check on the host.", project: cached.id });
      const branchName = `fleet/${card.id}`;
      const worktreePath = join(runtime.configStore.workspacesDir, card.id);
      fixture.worktree(managed, worktreePath, branchName);
      if (warm) {
        const cache = join(worktreePath, "node_modules", dependency);
        mkdirSync(cache, { recursive: true });
        writeFileSync(join(cache, "index.js"), 'module.exports = "worker cache";\n');
      }
      writeFileSync(join(worktreePath, "verify-cache.txt"), String(warm));
      commit(worktreePath, "verify-cache.txt", "Verify cached dependencies");
      const head = fixture.git(worktreePath, "rev-parse", "HEAD");
      runtime.cards.updateExecution(card.id, { branchName, worktreePath });
      const claimed = runtime.cards.claimCard(card.id)!;
      const worker = runtime.mintAxiToken({ role: "worker", mateId: "firstmate", cardId: card.id, convId: "cache-check-builder", epoch: claimed.epoch });
      const report = await runtime.executeAxi(worker, ["report", "--status", "done", "--summary", "Dependency check needs the host", "--commit", head, "--checks", `${cacheCheck}=blocked`]);
      assert(report.exitCode === 0, report.stdout);
      const merge = await runtime.executeAxi(runtime.mintAxiToken({ role: "mate", mateId: "firstmate" }), ["merge", card.id]);
      const entries = runtime.cards.listEntries(card.id);
      const check = entries.filter(e => e.by === "system:host-check").map(readEvidence).find(e => e?.command === cacheCheck);
      assert(check?.head === head && check.result === "pass", `Host dependency check did not pass: ${merge.stdout}\n${entries.map(e => e.text).join("\n")}`);
      const log = readFileSync(join(runtime.configStore.evidenceDir, card.id, check.files[0]!.id), "utf8");
      assert(log.trimEnd().split("\n").at(-1) === (warm ? "worker cache" : "cold install"), `Expected the cached dependency's output: ${log}`);
    }
    const retry = runtime.cards.create({ mate: "firstmate", title: "Retry a failed host dependency check", body: "Land only with passing host evidence.", project: cached.id });
    const retryPath = join(runtime.configStore.workspacesDir, retry.id);
    const retryBranch = `fleet/${retry.id}`;
    fixture.worktree(managed, retryPath, retryBranch);
    const before = fixture.git(managed, "rev-parse", "main");
    writeFileSync(join(retryPath, "retry.txt"), "retry\n");
    commit(retryPath, "retry.txt", "Exercise host retry");
    const candidate = fixture.git(retryPath, "rev-parse", "HEAD");
    runtime.cards.updateExecution(retry.id, { branchName: retryBranch, worktreePath: retryPath });
    const submit = async (checks: string) => {
      const claim = runtime.cards.claimCard(retry.id)!;
      const token = runtime.mintAxiToken({ role: "worker", mateId: "firstmate", cardId: retry.id, convId: "retry-builder", epoch: claim.epoch });
      const reply = await runtime.executeAxi(token, ["report", "--status", "done", "--summary", "Dependency check retry", "--commit", candidate, "--checks", checks]);
      assert(reply.exitCode === 0, reply.stdout);
    };
    const retryMate = runtime.mintAxiToken({ role: "mate", mateId: "firstmate" });
    const retryMerge = () => runtime.executeAxi(retryMate, ["merge", retry.id]);
    const moduleDir = join(retryPath, "node_modules", dependency);
    mkdirSync(moduleDir, { recursive: true });
    writeFileSync(join(moduleDir, "index.js"), 'throw Error("dependency unavailable");\n');
    await submit(`${cacheCheck}=blocked`);
    await retryMerge();
    assert(runtime.cards.listEntries(retry.id).map(readEvidence).some(e => e?.head === candidate && e.command === cacheCheck && e.result === "fail"), "Expected runner failure at the retry candidate");
    await submit(`${cacheCheck}=pass`);
    await retryMerge();
    assert(runtime.cards.get(retry.id)?.verify?.status === "failed" && fixture.git(managed, "rev-parse", "main") === before, "Builder retry overrode a failing host check");
    writeFileSync(join(moduleDir, "index.js"), 'module.exports = "dependency restored";\n');
    const rerun = await runCmd(["/bin/sh", "-c", cacheCheck], retryPath);
    assert(rerun.exitCode === 0 && rerun.stdout.trim() === "dependency restored", rerun.stderr);
    const attached = await runtime.executeAxi(retryMate, ["evidence", retry.id, "--summary", rerun.stdout.trim(), "--kind", "checks", "--command", cacheCheck, "--result", "pass"]);
    assert(attached.exitCode === 0 && attached.stdout.includes(candidate), attached.stdout);
    await submit(`${localCheck}=pass`);
    const landed = await retryMerge();
    assert(runtime.cards.get(retry.id)?.state === "done" && fixture.git(managed, "rev-parse", "main") === candidate, landed.stdout);
    console.log("PASS: Host checks retain manual fallback, survive restart, reuse worker dependencies, install on cold checkouts, and require a same-head host pass after failure.");
  } finally {
    server.stop(true);
    await runtime.stop();
    runtime.cards.close();
  }
}

async function screenshotWithFixturePaths(page: CdpPage, name: string): Promise<void> {
  if (!SHOTS) return;
  const roots = [...new Set([E2E_ROOT, realpathSync(E2E_ROOT)])];
  const maskedCount = await page.eval<number>(`(() => {
    const replace = (text) => ${JSON.stringify(roots)}.reduce((value, root) => value.replaceAll(root, '/tmp/fleet-demo'), text);
    const changes = [];
    const mask = (element, key) => {
      const original = element[key];
      const masked = replace(original);
      if (masked === original) return;
      element[key] = masked;
      changes.push(() => { if (element[key] === masked) element[key] = original; });
    };
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node; (node = walker.nextNode()); ) mask(node, 'data');
    for (const input of document.querySelectorAll('input')) {
      const value = replace(input.value);
      if (value === input.value) continue;
      // Keep React's controlled input untouched while capturing the stand-in.
      const placeholder = input.cloneNode();
      placeholder.value = value;
      input.replaceWith(placeholder);
      changes.push(() => placeholder.replaceWith(input));
    }
    window.restoreFleetFixturePaths = () => changes.forEach(restore => restore());
    return changes.length;
  })()`);
  try {
    assert(maskedCount > 0, `Expected a fixture path in ${name}`);
    await page.screenshot(join(SHOTS_DIR, name));
  } finally {
    await page.eval("window.restoreFleetFixturePaths(); delete window.restoreFleetFixturePaths");
  }
}

async function apiJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...init?.headers },
  });
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(`${path} failed (${res.status}): ${data.error ?? JSON.stringify(data)}`);
  return data;
}

async function launchFastFixture(): Promise<void> {
  // Exercise real discovery against fixture inputs, not the operator's SSH config or tailnet.
  const home = join(E2E_ROOT, "fixture-home");
  const bin = join(E2E_ROOT, "bin");
  mkdirSync(join(home, ".ssh"), { recursive: true });
  mkdirSync(bin);
  writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Fleet E2E\n\temail = e2e@example.invalid\n");
  writeFileSync(join(home, ".ssh", "config"), "Host test-vm\n  HostName test-vm.example.invalid\n");
  const status = JSON.stringify({
    Peer: { demo: { HostName: "build-box", OS: "linux", Online: true, TailscaleIPs: ["192.0.2.10"] } },
  });
  writeFileSync(join(bin, "tailscale"), `#!/bin/sh\nprintf '%s\\n' '${status}'\n`, { mode: 0o755 });
  // Bun resolves the home directory at process startup.
  const child = Bun.spawn([process.execPath, import.meta.path, ...process.argv.slice(2), "--fixture-child"], {
    env: {
      HOME: home,
      ...(process.argv.some(arg => arg.endsWith("-only")) ? {} : { CHROME_PATH: findChromeBinary() }),
      FLEET_FIXTURE_BIN: bin,
      PATH: `${bin}:${process.env["PATH"] ?? "/usr/bin:/bin"}`,
      TMPDIR: E2E_ROOT,
      GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
      FLEET_E2E_SHOTS: SHOTS ? "1" : "0",
      FLEET_SHOTS_DIR: SHOTS_DIR,
    },
    stdout: "inherit", stderr: "inherit",
  });
  process.exitCode = await child.exited;
}

async function run(): Promise<void> {
  if (!LIVE) {
    const config = new ConfigStore(E2E_HOME);
    config.update({ hosts: [{ ...config.getLocalHost(), id: "laptop", label: "Laptop (local)" }] });
  }
  mkdirSync(E2E_HOME, { recursive: true });
  if (SHOTS) {
    mkdirSync(SHOTS_DIR, { recursive: true });
    console.log(`Screenshots: ${SHOTS_DIR}`);
  }

  console.log(`[1/8] Booting demo repos, Fleet v4 server & Chrome (${LIVE ? "live" : "fast"}${SHOTS ? "+shots" : ""}${SANDBOX ? "" : ", unsandboxed fixtures"})...`);
  const webDistDir = join(E2E_ROOT, "web-dist");
  const build = await runCmd([process.execPath, "run", "build:web", "--outDir", webDistDir], resolve(import.meta.dirname, ".."));
  assert(build.exitCode === 0, `Web build failed (${build.exitCode}):\n${build.stdout}${build.stderr}`);
  const demoRepoReady = setupDemoRepo();
  const reviewRepoReady = setupReviewRepo();
  const skillDir = realpathSync(resolve(import.meta.dirname, "../prompts/skills/principles"));
  const principle = shellQuote(join(skillDir, "prove-it-works.md"));
  const skillRead = `grep -Fxq '# Prove It Works' ${principle}`;
  const skillCheck = [skillRead, "fleet skill principles prove-it-works.md | grep -Fxq '# Prove It Works'", ...(SANDBOX ? [`test "$FLEET_WORKER_SANDBOX" = 1 && ! (: >> ${principle})`] : [])].join(" && ");
  let multiplyWorkerPrompt: string | undefined;
  const runtime = await createFleetInstance({
    // Fast mode runs discovery against the subprocess's fixture home and PATH.
    fleetHome: E2E_HOME,
    startScheduler: false,
    pollIntervalMs: LIVE ? 1_000 : 5,
    wakeCoalesceMs: LIVE ? 3_000 : 5,
    minWakeGapMs: LIVE ? 15_000 : 5,
    beforeStart: (inst) => {
      if (!LIVE) installFauxE2eProviders(inst.router.models, {
        workerCommit: `${skillCheck} && ${workerCommit}`,
        scenario: (task, _, { systemText: prompt }) => {
          if (isMultiplyTask(task)) multiplyWorkerPrompt = prompt;
          return undefined;
        },
      });
    },
  });
  const server = startFleetHttpServer(runtime, { host: LOOPBACK, port: 0, webDistDir });
  baseUrl = `http://${LOOPBACK}:${server.port}`;
  runtime.configStore.update({ host: LOOPBACK, port: server.port });
  const pagePromise = CdpPage.launch({ userDataDir: CHROME_PROFILE, captureShots: SHOTS, sandbox: SANDBOX }).then(async (page) => {
    await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    if (!LIVE) {
      await page.send("Network.enable");
      await page.send("Network.setBlockedURLs", { urls: ["https://fonts.googleapis.com/*", "https://fonts.gstatic.com/*"] });
    }
    return page;
  });
  await Promise.all([runtime.start(), demoRepoReady]);
  let page: CdpPage | null = null;
  let pageClosePromise: Promise<void> | null = null;

  try {
    page = await pagePromise;
    await page.goto(baseUrl);
    await page.waitForSelector('textarea[placeholder*="Message First Mate"]');
    await page.screenshot(join(SHOTS_DIR, "01-empty-chat.png"));
    await page.clickText("aside button", "Inbox");
    await page.waitForText("Nothing waiting on you");

    const { repo: approvalRepo } = await apiJson<{ repo: { id: string; path: string } }>("/api/repos", {
      method: "POST",
      body: JSON.stringify({ id: "approval-demo", name: "Approval Demo", source: E2E_REPO, baseBranch: "main", mergePolicy: "ask_always", sandbox: SANDBOX, cloneManaged: true }),
    });
    fixture.git(approvalRepo.path, "config", "user.name", "Fleet E2E");
    fixture.git(approvalRepo.path, "config", "user.email", "e2e@example.invalid");
    const beforeApproval = fixture.git(approvalRepo.path, "rev-parse", "main");
    const { card: approvalTask } = await apiJson<{ card: Card }>("/api/cards", {
      method: "POST",
      body: JSON.stringify({ mate: "firstmate", project: approvalRepo.id, ...multiplyTask }),
    });
    await page.waitForText("Needs you (1)", LIVE ? 180_000 : 20_000);
    await page.waitForText("Waiting on captain");
    await page.waitForText("Review: Independent review not run");
    await page.waitForText("Checks: bun test: pass");
    const { inbox } = await apiJson<{ inbox: Card[] }>("/api/bootstrap");
    const approval = inbox.find(card => card.id === approvalTask.id);
    assert(approval?.holder === "captain" && approval.title === multiplyTask.title && approval.verify?.status === "passed", "Verified work must appear in the captain inbox on its original card");
    assert(approval.cardUi?.actions[0]?.label === "Approve & merge" && approval.cardUi.actions[0].isDefault && approval.cardUi.actions[1]?.label === "Not now", "Expected a default merge action and a deferral action");
    assert(fixture.git(approvalRepo.path, "rev-parse", "main") === beforeApproval, "Work must not land before captain approval");
    await page.screenshot(join(SHOTS_DIR, "03b-merge-approval.png"));
    await page.clickText("main button", "Not now");
    await page.clickText("main button", "Park (no timer)");
    await page.clickText("main button", "Snoozed (1)");
    await page.clickText("main button", "Bring back now");
    await page.clickText("main button", "Needs you (1)");
    let enteredQueue = false;
    let resumedBuilder = false;
    const unsubscribe = runtime.bus.subscribe(({ type, data }) => {
      if ((data.card as Card | undefined)?.id !== approvalTask.id) return;
      if (type === "card.held" && data.holder === "merge-queue") enteredQueue = true;
      if (type === "card.queued" || type === "card.claimed") resumedBuilder = true;
    });
    try {
      await page.clickText("main button", "Approve & merge");
      await page.waitFor(`fetch('/api/cards/${approvalTask.id}/summary').then(r => r.json()).then(({ card }) => card.state === 'done' && card.verify?.status === 'merged')`, "approved card to land");
    } finally { unsubscribe(); }
    assert(enteredQueue && !resumedBuilder && fixture.git(approvalRepo.path, "rev-parse", "main") === approval.verify.verifiedHead, "Approval must land the verified commit through the merge queue without resuming the builder");
    await page.waitForText("Nothing waiting on you");
    console.log("   PASS: ask_always surfaces verified work directly in Inbox; deferral preserves it and approval lands it through the queue.");

    const landedHead = fixture.git(approvalRepo.path, "rev-parse", "main");
    const revisedTask = runtime.cards.create({ mate: "firstmate", project: approvalRepo.id, rigor: "quick", title: "Add release notes", body: "Record the multiply helper in the release notes.", state: "held", holder: "firstmate" });
    const revisedWorktree = join(E2E_ROOT, "revised-approval");
    const revisedBranch = `fleet/${revisedTask.id}`;
    fixture.worktree(approvalRepo.path, revisedWorktree, revisedBranch);
    runtime.cards.updateExecution(revisedTask.id, { branchName: revisedBranch, worktreePath: revisedWorktree });
    writeFileSync(join(revisedWorktree, "notes.txt"), "Added a multiply helper.\n");
    commit(revisedWorktree, "notes.txt", "Add release notes");
    const firstHead = fixture.git(revisedWorktree, "rev-parse", "HEAD");
    const mate = runtime.mintAxiToken({ role: "mate", mateId: "firstmate" });
    const merge = await runtime.executeAxi(mate, ["merge", revisedTask.id]);
    assert(merge.stdout.includes("waiting on captain approval in the inbox"), merge.stdout);
    const emitted = await runtime.executeAxi(mate, ["emit", "--card", revisedTask.id, "--title", "Land release notes", "--summary", "Release notes verified and ready to land.", "--force-ask", "--actions", JSON.stringify([
      { id: "merge", label: "Approve release notes", style: "primary", isDefault: true, effect: "approve" },
      { id: "decline", label: "Decline", style: "secondary", declines: true, effect: "decline" },
    ])]);
    assert(emitted.stdout.includes("status: surfaced"), emitted.stdout);
    const firstPromptId = runtime.cards.get(revisedTask.id)?.cardUi?.promptId;
    assert(firstPromptId, "The mate-authored approval must have its own prompt ID");
    const blockId = `origin/main@${landedHead}`;
    runtime.cards.mergeQueue.admit({ project: approvalRepo.id, id: blockId, kind: "upstream", phase: "blocked", head: landedHead, approval: null });
    await page.waitForText("Needs you (1)");
    await page.clickText("main button", "Approve release notes");
    await page.waitFor(`fetch('/api/cards/${revisedTask.id}/summary').then(r => r.json()).then(({ card }) => card.holder === 'merge-queue')`, "mate-authored inbox approval to enter the queue");
    await page.waitForText("Nothing waiting on you");
    assert(runtime.cards.listEntries(revisedTask.id).some(e => e.by === "captain" && e.kind === "decision" && e.meta?.mergeApprovalHead === firstHead), "Approval history must identify the exact approved commit");

    fixture.git(revisedWorktree, "commit", "--amend", "-qm", "Document the multiply helper");
    const revisedHead = fixture.git(revisedWorktree, "rev-parse", "HEAD");
    assert(revisedHead !== firstHead && fixture.git(revisedWorktree, "rev-parse", "HEAD^{tree}") === fixture.git(revisedWorktree, "rev-parse", `${firstHead}^{tree}`), "The amended commit must change the SHA without changing the patch");
    runtime.cards.mergeQueue.remove(approvalRepo.id, blockId);
    await page.waitForText("Needs you (1)");
    const { inbox: revisedInbox } = await apiJson<{ inbox: Card[] }>("/api/bootstrap");
    const newApproval = revisedInbox.find(card => card.id === revisedTask.id);
    assert(newApproval?.verify?.verifiedHead === revisedHead && newApproval.cardUi?.mergeApprovalHead === revisedHead && fixture.git(approvalRepo.path, "rev-parse", "main") === landedHead, "A new HEAD must show a new approval prompt without landing either revision");
    const stale = await apiJson<{ card: Card }>(`/api/cards/${revisedTask.id}/resolve`, {
      method: "POST", body: JSON.stringify({ promptId: firstPromptId, actionId: "merge" }),
    });
    assert(stale.card.holder === "captain" && stale.card.cardUi?.promptId === newApproval.cardUi?.promptId && stale.card.cardUi?.promptId !== firstPromptId, "Replaying the superseded approval must not resolve the new prompt");
    await page.screenshot(join(SHOTS_DIR, "03c-renewed-merge-approval.png"));
    await page.clickText("main button", "Approve & merge");
    await page.waitFor(`fetch('/api/cards/${revisedTask.id}/summary').then(r => r.json()).then(({ card }) => card.state === 'done' && card.verify?.status === 'merged')`, "newly approved head to land");
    assert(fixture.git(approvalRepo.path, "rev-parse", "main") === revisedHead, "Only the newly approved SHA should land");
    await page.waitForText("Nothing waiting on you");
    console.log("   PASS: Mate-authored inbox approval queues the exact commit; an amended SHA needs fresh approval even with the same patch.");

    const secretPlain = "sk-live-fleetdemo-9876543210xyz";
    const secretB64 = Buffer.from(secretPlain).toString("base64");

    const decisionCard = runtime.cards.create({
      mate: "firstmate",
      title: "Connect build-box for heavy builds",
      body: "Route Linux container and heavy Rust builds to build-box over Tailscale SSH?",
      state: "held",
      holder: "captain",
      cardUi: {
        summary: "build-box is online on Tailscale and has spare cores for heavy builds.",
        recommendation: "Connect build-box and keep the laptop for iOS / macOS work.",
        consequences: "Web app and Linux tasks run remotely over SSH without heating your laptop.",
        actions: [
          { id: "approve", label: "Connect build-box", style: "primary", isDefault: true, declines: false, effect: "approve" },
          { id: "decline", label: "Stay local only", style: "danger", isDefault: false, declines: true, effect: "decline" },
        ],
        uiState: {},
      },
    });

    const lanesReadyPromise = apiJson("/api/lanes", {
      method: "POST",
      body: JSON.stringify({
        id: "engineering",
        name: "Engineering",
        description: "Core product engineering lane",
        allowedRepos: ["demo-app"],
        charter: "# Engineering\n\nShip clean, verified code in **demo-app**.",
      }),
    }).then(() =>
      apiJson("/api/lanes", {
        method: "POST",
        body: JSON.stringify({
          id: "quality",
          name: "Quality",
          parentMateId: "engineering",
          description: "Verification & release lane",
          allowedRepos: ["demo-app"],
          charter: "# Quality\n\nVerify builds before landing.",
        }),
      }),
    );

    const codemodePromise = lanesReadyPromise.then(async () => {
      const cmReply = await runtime.sendChatMessage(
        "engineering",
        'Call the codemode tool once with JS that runs `const r = await tools.bash({ command: "fleet cards" }); return { exitCode: r.exitCode, len: r.output.length };` and reply with the result.',
      );
      assert(
        (cmReply.tools ?? []).some((t) => t.name === "codemode" && t.status === "done") && cmReply.text.length > 0,
        `Expected Mate to execute codemode tool; got tools=${(cmReply.tools ?? []).map((t) => `${t.name}:${t.status}`).join(",")}`,
      );
      console.log("   PASS: QuickJS codemode verified.");
    });

    const repoReadyPromise = (async () => {
      const [repoRes, peersRes] = await Promise.all([
        apiJson<{ repo: { id: string; path: string; source: string }; freshlyCloned: boolean }>("/api/repos", {
          method: "POST",
          body: JSON.stringify({
            id: "demo-app",
            name: "Demo App",
            source: E2E_REPO,
            baseBranch: "main",
            mergePolicy: "ask_on_breaking",
            sandbox: SANDBOX,
            cowPaths: ["node_modules"],
            startupScript: `echo "RAW_CHECK=$DEMO_API_TOKEN"\necho "B64_CHECK=$(printf '%s' "$DEMO_API_TOKEN" | base64)"\necho "HYDRATED=ok" > .env.local`,
            maxReviewRounds: 1,
            cloneManaged: true,
          }),
        }),
        apiJson<{ peers: Array<{ id: string; online: boolean }> }>("/api/hosts/discover"),
        apiJson("/api/secrets", {
          method: "POST",
          body: JSON.stringify({ scope: "demo-app", name: "DEMO_API_TOKEN", value: secretPlain }),
        }),
      ]);

      const managedPath = repoRes.repo.path;
      assert(repoRes.freshlyCloned, "Repo should be freshly cloned into Fleet's managed workspace");
      assert(managedPath !== E2E_REPO && managedPath.includes("/repos/demo-app"), `Expected managed clone path, got: ${managedPath}`);
      assert(!existsSync(join(managedPath, "UNCOMMITTED_PERSONAL_FILE.txt")), "Managed clone must not inherit uncommitted personal files");
      fixture.git(managedPath, "config", "user.name", "Fleet E2E");
      fixture.git(managedPath, "config", "user.email", "e2e@example.invalid");

      const safetyCard = runtime.cards.create({
        mate: "firstmate",
        title: "Confirm safety change: Demo App",
        body: "Requested to change merge policy to auto for Demo App.",
        state: "held",
        holder: "captain",
        cardUi: {
          summary: "Requested to change merge policy to auto for Demo App.",
          recommendation: "Approve only if this repo genuinely requires auto-merge.",
          actions: [
            { id: "approve", label: "Approve change", style: "primary", isDefault: true, declines: false, effect: "approve" },
            { id: "decline", label: "Keep current policy", style: "secondary", isDefault: false, declines: true, effect: "decline" },
          ],
          uiState: {},
          pendingChange: { kind: "update_repo", repoId: "demo-app", patch: { mergePolicy: "auto" } },
        },
      });
      const safetyPromptId = safetyCard.cardUi?.promptId;

      const startupPromise = apiJson<{ result: { ok: boolean; scrubbedOutput: string; redactionCount: number } }>("/api/repos/demo-app/test-startup", { method: "POST" });
      const safetyPromise = (async () => {
        await apiJson(`/api/cards/${safetyCard.id}/resolve`, { method: "POST", body: JSON.stringify({ promptId: safetyPromptId, actionId: "approve" }) });
        await apiJson(`/api/cards/${safetyCard.id}/resolve`, { method: "POST", body: JSON.stringify({ promptId: safetyPromptId, actionId: "approve" }) });
        assert(runtime.configStore.getRepo("demo-app")?.mergePolicy === "auto", "Safety approval must apply mergePolicy=auto");
        assert(runtime.cards.listEntries(safetyCard.id, true).filter((e) => e.kind === "decision").length === 1, "Duplicate resolve should be idempotent");
      })();
      const sshProbePromise = (async () => {
        if (!LIVE) {
          assert(peersRes.peers.length === 2 && peersRes.peers.every((p) => p.online && ["build-box", "test-vm"].includes(p.id)),
            "Fast E2E discovery must use only the fixture peers");
          return;
        }
        const sshTarget = process.env["FLEET_E2E_SSH_TARGET"];
        if (!sshTarget) return;
        const hostRes = await apiJson<{ probe: { reachable: boolean } }>("/api/hosts", {
          method: "POST",
          body: JSON.stringify({ id: "build-box", label: "Build box", sshTarget, bootstrap: false }),
        });
        assert(hostRes.probe.reachable, "The configured live E2E SSH target must be reachable");
      })();

      return { managedPath, peersCount: peersRes.peers.length, startupPromise, safetyPromise, sshProbePromise };
    })();

    const repoAndWorkerPromise = (async () => {
      const { managedPath, peersCount, startupPromise, safetyPromise, sshProbePromise } = await repoReadyPromise;
      await safetyPromise;
      const created = await apiJson<{ card: { id: string; title: string } }>("/api/cards", {
        method: "POST",
        body: JSON.stringify({
          mate: "firstmate",
          project: "demo-app",
          ...multiplyTask,
        }),
      });
      const workerCardId = created.card.id;
      let finalCardState = runtime.cards.get(workerCardId)?.state ?? "";
      let notesAtDoneReport: string[] | undefined;
      const workerDonePromise = finalCardState === "done"
        ? Promise.resolve()
        : new Promise<void>((resolveDone, rejectDone) => {
            const timer = setTimeout(() => {
              unsub();
              rejectDone(new Error(`Worker timed out in state=${runtime.cards.get(workerCardId)?.state} holder=${runtime.cards.get(workerCardId)?.holder} entries=${JSON.stringify(runtime.cards.listEntries(workerCardId).map((e) => `${e.by}:${e.kind}:${e.text}`))}`));
            }, LIVE ? 180_000 : 15_000);
            const check = () => {
              const c = runtime.cards.get(workerCardId);
              if (!c) return;
              finalCardState = c.state;
              if (c.state === "done" || (c.state === "held" && c.holder === "captain")) {
                clearTimeout(timer);
                unsub();
                resolveDone();
              }
            };
            const unsub = runtime.bus.subscribe(({ type, data }) => {
              if (type === "entry.posted" && data.cardId === workerCardId && readReport(data.entry as Entry)?.status === "done") {
                notesAtDoneReport = runtime.cards.nextWakeBatch("firstmate")?.notes ?? [];
              }
              check();
            });
            check();
          });

      const [startupRes] = await Promise.all([startupPromise, sshProbePromise, workerDonePromise]);
      if (!LIVE) {
        assert(multiplyWorkerPrompt !== undefined, "Faux provider must receive the multiply worker's request");
        const skills = /<skills>\n([\s\S]*?)\n<\/skills>/u.exec(multiplyWorkerPrompt)?.[1];
        assert(skills?.includes(`  ${skillDir}/SKILL.md`), "Worker prompt must list the bundled principles skill");
        console.log("   PASS: Worker model request lists the bundled principles skill.");
      }
      assert(startupRes.result.ok, "Startup script should pass");
      assert(!startupRes.result.scrubbedOutput.includes(secretPlain), "Raw secret leaked");
      assert(!startupRes.result.scrubbedOutput.includes(secretB64), "Base64 secret leaked");
      assert(startupRes.result.redactionCount >= 2, `Expected >=2 redactions, got ${startupRes.result.redactionCount}`);
      console.log(`   PASS: Managed clone, scrubber (${startupRes.result.redactionCount} leaks), ${peersCount} peers, safety approval & lanes.`);

      const t0 = performance.now();
      const detailAfter = await apiJson<{
        card: { state: string; conversationId: string | null; verify: { status: string; verifiedHead?: string } | null };
        entries: Array<{ text: string }>;
      }>(`/api/cards/${workerCardId}/summary`);
      const summaryMs = performance.now() - t0;
      assert(summaryMs < 50, `Fast card summary should be <50ms, took ${summaryMs.toFixed(2)}ms`);

      const prov = detailAfter.entries.find((e) => e.text.includes("Provisioned worktree"));
      assert(prov !== undefined && prov.text.includes("CoW: node_modules"), "Worktree should CoW-seed node_modules from source");
      assert(detailAfter.card.verify !== null && (detailAfter.card.verify.status === "passed" || detailAfter.card.verify.status === "merged"), `Verification must pass, got ${JSON.stringify(detailAfter.card.verify)}`);
      assert(detailAfter.card.conversationId !== null, "Worker card should have durable conversationId");
      assert(finalCardState === "done", `Expected worker card done, got ${finalCardState}`);
      assert(notesAtDoneReport && !notesAtDoneReport.some(note => note.includes(`${workerCardId} done:`)), "The worker's done report must not wake First Mate");
      const mate = runtime.mintAxiToken({ role: "mate", mateId: "firstmate" });
      const merge = await runtime.executeAxi(mate, ["merge", workerCardId]);
      assert(merge.exitCode === 0 && merge.stdout.includes("already landed (no-op)"), `Manual merge after automatic landing should be a no-op: ${merge.stdout}`);
      assert(readFileSync(join(managedPath, "src", "math.ts"), "utf8").includes("multiply"), "Fleet managed clone should contain landed multiply()");
      assert(!readFileSync(join(E2E_REPO, "src", "math.ts"), "utf8").includes("multiply"), "Personal checkout MUST remain untouched!");
      assert(existsSync(join(E2E_REPO, "UNCOMMITTED_PERSONAL_FILE.txt")), "Personal uncommitted file MUST remain intact!");
      console.log(`   PASS: Worker landed onto managed clone (summary ${summaryMs.toFixed(2)}ms) with personal checkout untouched.`);
      return workerCardId;
    })();

    const dagAndInitiativesPromise = (async () => {
      const depA = runtime.cards.create({ mate: "firstmate", title: "OAuth token rotation", body: "Add refresh token rotation and revocation storage for OAuth login.", state: "held", holder: "firstmate" });
      const depB = runtime.cards.create({ mate: "firstmate", title: "OAuth session middleware", body: "Validate rotated OAuth access tokens on protected API routes.", state: "held", holder: "firstmate" });
      const joinCard = runtime.cards.create({ mate: "firstmate", title: "OAuth rollout verification", body: "Verify OAuth token rotation and session middleware end to end.", needs: [depA.id] });
      assert(joinCard.state === "waiting", `Join card should start waiting, got ${joinCard.state}`);

      const [addNeedRes, cycleRes] = await Promise.all([
        fetch(`${baseUrl}/api/cards/${encodeURIComponent(joinCard.id)}/needs`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ needs: [depB.id] }),
        }),
        fetch(`${baseUrl}/api/cards/${encodeURIComponent(depA.id)}/needs`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ needs: [joinCard.id] }),
        }),
      ]);
      assert(addNeedRes.ok, "POST /api/cards/:id/needs should succeed");
      const addedNeedData = (await addNeedRes.json()) as { card: { needs: string[]; state: string } };
      assert(addedNeedData.card.needs.includes(depA.id) && addedNeedData.card.needs.includes(depB.id), "needs must merge cleanly");
      assert(cycleRes.status === 400, `Cycle dependency must be rejected with 400, got ${cycleRes.status}`);

      const soloCard = runtime.cards.create({ mate: "firstmate", title: "Update README badge", body: "Fix broken CI status badge link in README.", state: "held", holder: "firstmate" });
      const clusterRes = await apiJson<{ created: number; assigned: number; initiatives: Array<{ id: string; title: string }> }>(
        "/api/dreamer/cluster",
        { method: "POST", body: JSON.stringify({ mate: "firstmate" }) },
      );
      const oauthInit = clusterRes.initiatives.find((i) => i.title === "OAuth rollout") ?? clusterRes.initiatives[0];
      const groupedCount = oauthInit ? runtime.cards.list({ mate: "firstmate" }).filter((c) => c.initiativeId === oauthInit.id).length : 0;
      assert(oauthInit && groupedCount >= 2, `Dreaming must cluster related OAuth cards, got ${JSON.stringify(clusterRes)} (grouped=${groupedCount})`);

      runtime.cards.closeCard(depA.id, "Rotation implemented", "firstmate");
      assert(runtime.cards.get(joinCard.id)?.state === "waiting", "Join card must stay waiting while depB is open");
      runtime.cards.closeCard(depB.id, "Middleware implemented", "firstmate");
      const unlockedJoin = runtime.cards.get(joinCard.id)!;
      assert(unlockedJoin.state === "held" && unlockedJoin.holder === "firstmate", `Join card must unlock to held/firstmate, got ${unlockedJoin.state}/${unlockedJoin.holder}`);

      const cancelPrereq = runtime.cards.create({ mate: "firstmate", title: "Draft legacy migration", body: "Temporary prerequisite to test cancel wake.", state: "held", holder: "firstmate" });
      const cancelDep = runtime.cards.create({ mate: "firstmate", title: "Run legacy migration", body: "Depends on draft legacy migration.", needs: [cancelPrereq.id] });
      assert(cancelDep.state === "waiting", "Dependent card should wait on prereq");
      const cancelResult = runtime.cards.cancelCard(cancelPrereq.id, "Obsolete approach", "captain");
      assert(cancelResult?.impactedDependents.some((d) => d.id === cancelDep.id), "Canceling prerequisite must wake waiting dependents");
      assert(runtime.cards.get(cancelDep.id)?.state === "held", "Impacted dependent must move to held");
      runtime.cards.cancelCard(cancelDep.id, "Cleanup", "captain");
      runtime.cards.cancelCard(soloCard.id, "Cleanup", "captain");
      console.log(`   PASS: DAG, cycle guard, safe cancel & Dreaming Initiative "${oauthInit.title}" (${groupedCount} cards).`);
      return oauthInit;
    })();

    const axiAndDreamerPromise = (async () => {
      const mateTools = runtime.getRegisteredTools("mate");
      const workerTools = runtime.getRegisteredTools("worker");
      const dreamerTools = runtime.getRegisteredTools("dreamer");
      assert(JSON.stringify([...mateTools].sort()) === JSON.stringify(["bash", "codemode", "edit", "read", "web_fetch", "write", "zoom"]), `Unexpected Mate tools: ${mateTools.join(", ")}`);
      assert(JSON.stringify([...workerTools].sort()) === JSON.stringify(["bash", "codemode", "edit", "read", "web_fetch", "write"]), `Unexpected Worker tools: ${workerTools.join(", ")}`);
      assert(JSON.stringify([...dreamerTools].sort()) === JSON.stringify(["bash", "codemode", "read", "web_fetch"]), `Unexpected Dreamer tools: ${dreamerTools.join(", ")}`);

      const runShim = (role: "mate" | "worker" | "dreamer", bin: string, args: string[], token: string) =>
        runCmd([join(runtime.configStore.shimsDir, role, bin), ...args], undefined, {
          ...process.env,
          FLEET_API_URL: baseUrl,
          FLEET_AXI_TOKEN: token,
          FLEET_HOME: E2E_HOME,
        });

      const opTok = runtime.getOperatorToken();
      const axiWorkerCard = runtime.cards.create({ mate: "firstmate", title: "AXI worker scope check", body: "Verify worker AXI token isolation.", state: "running", holder: "worker", createdBy: "firstmate" });
      const workerTok = runtime.mintAxiToken({ role: "worker", cardId: axiWorkerCard.id, mateId: "firstmate", convId: "axi-test-conv", epoch: axiWorkerCard.epoch });
      const dreamerTok = runtime.mintAxiToken({ role: "dreamer", convId: "axi-dreamer-conv" });

      const [verMate, mateHome, badFlag, wHome, wEscalate, wUi, dHome, dMut, dreamRes] = await Promise.all([
        runShim("mate", "fleet", ["--version"], ""),
        runShim("mate", "fleet", [], opTok),
        runShim("mate", "fleet", ["cards", "--bogus"], opTok),
        runShim("worker", "fleet-worker", [], workerTok),
        runShim("mate", "fleet", ["dispatch", "--body", "sneaky"], workerTok),
        runShim("worker", "fleet-worker", ["ui", "--spec", JSON.stringify({ blocks: [{ type: "metrics", items: [{ label: "AXI", value: "OK" }] }] })], workerTok),
        runShim("dreamer", "fleet-dreamer", [], dreamerTok),
        runShim("dreamer", "fleet-dreamer", ["dispatch", "--body", "nope"], dreamerTok),
        runtime.runProactiveDreamer("heartbeat"),
      ]);
      assert(verMate.exitCode === 0 && verMate.stdout.trim() === "0.1.0", `Expected fast-path version 0.1.0, got ${verMate.stdout}`);
      assert(mateHome.exitCode === 0 && mateHome.stdout.includes("pulse:") && mateHome.stdout.includes("bin:"), `Expected TOON Mate home, got: ${mateHome.stdout}`);
      assert(badFlag.exitCode === 2 && badFlag.stdout.includes("unknown flag --bogus") && badFlag.stdout.includes("usage:"), `Expected exit 2 + inline help, got code=${badFlag.exitCode}`);
      assert(wHome.exitCode === 0 && wHome.stdout.includes(axiWorkerCard.id), `Expected worker home view for ${axiWorkerCard.id}`);
      assert(wEscalate.exitCode === 2 && wEscalate.stdout.includes("unknown command 'dispatch'"), "Worker token must NOT execute Mate dispatch");
      assert(wUi.exitCode === 0 && runtime.cards.get(axiWorkerCard.id)?.cardUi?.spec?.blocks?.length === 1, `Worker UI attach failed: ${wUi.stdout}`);
      const wHandoff = await runShim("worker", "fleet-worker", ["handoff", "--summary", "Blocked on test token", "--recommendation", "Provide key"], workerTok);
      assert(wHandoff.exitCode === 0 && runtime.cards.get(axiWorkerCard.id)?.state === "held", `Worker handoff failed: ${wHandoff.stdout}`);
      assert(dHome.exitCode === 0 && dHome.stdout.includes("pulse:"), `Dreamer home failed: ${dHome.stdout}`);
      assert(dMut.exitCode === 2 && dMut.stdout.includes("unknown command 'dispatch'"), "Dreamer must be read-only");
      runtime.cards.cancelCard(axiWorkerCard.id, "E2E cleanup", "firstmate");

      assert(dreamRes.checkpoint.content.trim().length > 20 && existsSync(dreamRes.checkpoint.path), "Proactive Dreamer must save a real checkpoint markdown file");
      assert(runtime.dreaming.isHeartbeatDue(dreamRes.checkpoint.createdAt + 3 * 60 * 60_000 + 1_000), "Heartbeat should be due after 3 hours");
      assert(!runtime.dreaming.isHeartbeatDue(dreamRes.checkpoint.createdAt + 60_000), "Heartbeat must not re-fire before 3 hours");
      const tomorrow3am = new Date(Date.now() + 24 * 60 * 60_000);
      tomorrow3am.setHours(3, 5, 0, 0);
      assert(runtime.dreaming.isNightlyDue(tomorrow3am), "Nightly dream should be due at 3am next day");
      assert(runtime.dreaming.shouldDeliverWake("Unique P1 alert: repo check"), "First alert should pass wake dedup");
      assert(!runtime.dreaming.shouldDeliverWake("Unique P1 alert: repo check"), "Identical repeated alert must be suppressed");
      console.log("   PASS: Scoped Pi tools, role AXIs, Proactive Dreamer & schedule/dedup verified.");
    })();

    const workerCardId = await repoAndWorkerPromise;
    const reviewed = await (async () => {
      await reviewRepoReady;
      const fullChange = await readReviewChange(REVIEW_WT, "main");
      assert(fullChange.diff.includes("end-marker"), "readReviewChange must inspect full >70KB patch without truncation");
      writeFileSync(join(REVIEW_WT, "dirty.tmp"), "dirty", "utf8");
      let dirtyFailed = false;
      try { await readReviewChange(REVIEW_WT, "main"); } catch { dirtyFailed = true; }
      assert(dirtyFailed, "readReviewChange must reject uncommitted worktree changes");
      rmSync(join(REVIEW_WT, "dirty.tmp"));

      writeFileSync(join(REVIEW_WT, "wip.tmp"), "wip\n", "utf8");
      fixture.git(REVIEW_WT, "add", "wip.tmp");
      fixture.git(REVIEW_WT, "commit", "-m", "WIP: checkpoint fleet/review-builder");
      let wipFailed = false;
      try { await readReviewChange(REVIEW_WT, "main"); } catch (err) { wipFailed = String(err).includes("WIP checkpoint"); }
      assert(wipFailed, "readReviewChange must reject branches containing WIP checkpoint commits");
      assert(await restoreCheckpointCommit(undefined, REVIEW_WT, "fleet/review-builder"), "restoreCheckpointCommit must unwrap HEAD WIP checkpoint");
      assert(existsSync(join(REVIEW_WT, "wip.tmp")), "restoreCheckpointCommit must preserve rescued working files");
      rmSync(join(REVIEW_WT, "wip.tmp"));

      assert(visualError({ blocks: [{ type: "diagram", nodes: ["a"], edges: [] }] }), "visualError must reject removed diagram block");
      assert(visualError({ blocks: [{ type: "entity", kind: "card", id: "c-1" }] }), "visualError must reject removed entity block");
      assert(!visualError({ blocks: [
        { type: "metrics", items: [{ label: "Open", value: 2, tone: "good" }] },
        { type: "table", columns: ["A"], rows: [["1"]] },
        { type: "chart", items: [{ label: "A", value: 1 }] },
        { type: "code", code: "ok()" },
        { type: "diff", hunks: "+ok()" },
        { type: "options", options: [{ id: "a", label: "A" }] },
      ] }), "visualError must accept the 6 core visual primitives");

      const sampleFinding = { id: "F1", severity: "warning" as const, action: "auto-fix" as const, file: "feature.ts", line: 1, text: "Trim payload size." };
      const clearSample = { head: fullChange.head, code: "clear" as const, risk: "low" as const, note: "Verified full diff.", findings: [] };
      for (const bad of [
        undefined,
        { ...clearSample, head: "0".repeat(40) },
        { ...clearSample, code: "findings" },
        { ...clearSample, findings: [sampleFinding] },
        { ...clearSample, findings: [{ ...sampleFinding, severity: "info", action: "ask-user" }] },
      ]) {
        let threw = false;
        try { validateVerdict(bad, fullChange.head); } catch { threw = true; }
        assert(threw, `validateVerdict must reject invalid verdict: ${JSON.stringify(bad)}`);
      }
      assert(validateVerdict({ ...clearSample, findings: [{ ...sampleFinding, severity: "info", action: "no-op" }] }, fullChange.head).code === "clear", "clear verdict should allow info/no-op");

      const carefulRepo = runtime.configStore.upsertRepo({
        id: "review-loop-repo",
        name: "Review Loop Repo",
        source: REVIEW_REPO,
        path: REVIEW_REPO,
        hostId: runtime.configStore.getLocalHost().id,
        baseBranch: "main",
        delivery: "direct", mergeMethod: "squash", mergePolicy: "auto",
        rigor: "careful",
        review_reviewer_per_round: "same",
        sandbox: SANDBOX,
        cowPaths: ["node_modules"],
        startupScript: "",
        maxReviewRounds: 3,
      });
      const reviewBuilder = runtime.cards.create({
        mate: "firstmate",
        title: "Careful review execution",
        body: "Implement feature.ts and prove it works live.",
        project: carefulRepo.id,
        rigor: "careful",
        state: "held",
      });
      // Keep this decision independent of the other fixtures' captain decisions.
      runtime.cards.assignCardInitiative(reviewBuilder.id, null);
      const boundBuilder = runtime.cards.updateExecution(reviewBuilder.id, { worktreePath: REVIEW_WT, branchName: "fleet/review-builder" })!;

      for (const badReview of [async () => { throw new Error("timeout"); }, async () => null, async () => ({ verdict: { ...clearSample, head: "0".repeat(40) } })]) {
        const failRes = await runInternalVerification({
          card: boundBuilder,
          repo: carefulRepo,
          worktreePath: REVIEW_WT,
          report: { evidence: "Verified locally." },
          review: badReview as never,
          decisions: runtime.decisions,
          scrubber: runtime.scrubber,
        });
        assert(failRes.verify.status === "failed" && !failRes.readyToMerge && !failRes.needsCaptainMerge, "Failed/missing reviewer must fail closed");
      }

      const askVerdict = validateVerdict({
        head: fullChange.head,
        code: "findings",
        risk: "medium",
        note: "Needs captain choice before auto-fix.",
        findings: [
          sampleFinding,
          { id: "F2", severity: "warning", action: "ask-user", file: "feature.ts", line: 1, text: "Keep 70KB payload limit?" },
        ],
      }, fullChange.head);
      const askVerify = { status: "failed" as const, verifiedHead: fullChange.head, reviewRounds: 1, reviewerModel: "test/reviewer", verdict: askVerdict, reviewNotes: askVerdict.note, updatedAt: Date.now() };
      const uiPreviewCard = runtime.cards.create({
        mate: "firstmate",
        title: "Careful review builder task",
        body: "Implement feature.ts and prove it works live.",
        project: carefulRepo.id,
        rigor: "careful",
        state: "held",
      });
      runtime.cards.updateExecution(uiPreviewCard.id, { worktreePath: REVIEW_WT, branchName: "fleet/review-builder", verify: askVerify });

      assert(routeFindings(runtime.cards, boundBuilder, askVerify), "routeFindings should hand review questions to the mate");
      assert(runtime.cards.get(boundBuilder.id)?.holder === "firstmate", "Builder must be held by its mate first");
      assert(!runtime.cards.list().some((c) => c.branchFrom === boundBuilder.id), "System must not create a decision child");
      const reviewMate = runtime.mintAxiToken({ role: "mate", mateId: "firstmate" });
      const surfaced = await runtime.executeAxi(reviewMate, ["emit", "--card", boundBuilder.id, "--review-finding", "F2", "--title", "Upload size", "--summary", "Should we accept larger uploads?", "--recommendation", "Keep the current limit.", "--actions", JSON.stringify([
        { id: "as-built", label: "Keep the current limit", isDefault: true, effect: "decline" },
        { id: "raise-limit", label: "Double the upload limit", effect: "reply" },
      ])]);
      assert(surfaced.stdout.includes("status: surfaced"), `Mate failed to emit decision: ${surfaced.stdout}`);
      const question = runtime.cards.get(boundBuilder.id)!;
      assert(question.holder === "captain" && question.cardUi?.summary === "Should we accept larger uploads?", "Captain sees a mate-authored question on the builder card");
      await runtime.resolveCaptainCard(question.id, { promptId: question.cardUi!.promptId, actionId: "as-built" });
      assert(runtime.cards.listEntries(boundBuilder.id).some((e) => e.by === "captain" && e.meta?.["reviewDisposition"] === "declined"), "As-built choice should be recorded as a review decline");
      const resumedBuilder = runtime.cards.get(boundBuilder.id);
      assert(resumedBuilder?.state === "queued" && resumedBuilder.holder === reviewBuilder.mate && resumedBuilder.attempts === 0, "Builder should re-queue with reset attempts after captain answer");
      runtime.cards.hold(boundBuilder.id, "firstmate", { initiatedBy: "firstmate" });

      const rTools = new ReviewWorkerTools((s) => s);
      let revTurn = 0;
      const mockConv = {
        id: 9001,
        configure: async ({ maxTurns }: { maxTurns: number | null }) => {
          assert(maxTurns === null, "Reused review conversations should not retain a turn cap");
        },
        submit: async ({ content }: { content: string }) => ({
          wait: async () => {
            const a = rTools.assignments.get("9001")!;
            assert(JSON.stringify(content).includes(`${skillDir}/SKILL.md`), "Reviewer prompt must list the bundled principles skill");
            const skillOut = await reviewExec(a.host, a.launch, skillRead);
            assert(skillOut.ok, `Reviewer sandbox could not read the bundled principle: ${skillOut.stderr}`);
            revTurn++;
            const diffOut = await rTools.execute("9001", ["read", "diff", "feature.ts"]);
            assert(diffOut.exitCode === 0, `fleet-review read diff failed: ${diffOut.stdout}`);
            const v = revTurn === 1
              ? { head: a.head, code: "findings", risk: "medium", note: "Fix payload.", findings: [sampleFinding] }
              : { head: a.head, code: "clear", risk: "low", note: revTurn === 2 ? "Patch clean; needs live proof." : "Live proof accepted.", findings: [] };
            const vOut = await rTools.execute("9001", ["verdict", JSON.stringify(v)]);
            assert(vOut.exitCode === 0, `fleet-review verdict failed: ${vOut.stdout}`);
            return { status: "done" };
          },
        }),
      };
      const coding = createCodingTools();
      const mockHarness = {
        createConversation: async (p: { agent: { extensions: { name: string }[] } }) => {
          assert(p.agent.extensions.some(e => e.name === coding.name), "Reviewer needs sandboxed coding tools");
          return mockConv;
        },
        conversation: async () => mockConv,
      };
      const runMockReview = async (change?: Awaited<ReturnType<typeof readReviewChange>>) => runReviewRound({
        extensions: [coding], removedTools: (coding.tools ?? []).filter(t => t.name === "write" || t.name === "edit"), attachmentsDir: runtime.configStore.attachmentsDir,
        cards: runtime.cards,
        builder: runtime.cards.get(boundBuilder.id)!,
        tools: rTools,
        fresh: false,
        maxRounds: 3,
        host: runtime.configStore.getLocalHost(),
        router: { resolveReviewer: async () => ({ provider: "test", modelId: "reviewer-1", thinkingLevel: "low" }) } as never,
        harness: mockHarness as never,
        scrub: (s) => s,
        change: change ?? (await readReviewChange(REVIEW_WT, "main")),
      });

      const round1 = await runMockReview(fullChange);
      assert(round1.verdict.code === "findings", "Round 1 should return findings");
      writeFileSync(join(REVIEW_WT, "feature.ts"), 'export const payload = "clean-fix";\n', "utf8");
      commit(REVIEW_WT, "feature.ts", "apply fix");
      const fixChange = await readReviewChange(REVIEW_WT, "main");
      const round2 = await runMockReview(fixChange);
      assert(round2.verdict.code === "clear" && !round2.proofAccepted, "Round 2 clear verdict must require live proof before proofAccepted");
      runtime.cards.queue(boundBuilder.id);
      const proofBuilder = runtime.cards.claimCard(boundBuilder.id)!;
      runtime.cards.recordWorkerReport(proofBuilder.id, proofBuilder.epoch, {
        status: "done", summary: "Live proof complete", commit: round2.verdict.head,
        evidence: "Executed feature.ts and observed clean-fix output.",
      });
      const round3 = await runMockReview(fixChange);
      assert(round3.verdict.code === "clear" && round3.proofAccepted === true, "Round 3 must accept head-bound live proof");

      const singlePassCard = runtime.cards.create({
        mate: "firstmate",
        title: "Single-pass review with builder proof",
        body: "Verify review + proof completes in one round when builder reports evidence.",
        project: carefulRepo.id,
        rigor: "careful",
        state: "queued",
      });
      const claimedSingle = runtime.cards.claimCard(singlePassCard.id)!;
      runtime.cards.updateExecution(claimedSingle.id, { worktreePath: REVIEW_WT, branchName: "fleet/review-builder" });
      runtime.cards.recordWorkerReport(claimedSingle.id, claimedSingle.epoch, {
        status: "done",
        summary: "Implemented and verified",
        commit: fixChange.head,
        checks: [{ command: "bun run e2e", result: "pass" }],
        evidence: "Verified feature.ts output directly.",
      });
      const singleRound = await runReviewRound({
        extensions: [coding], removedTools: (coding.tools ?? []).filter(t => t.name === "write" || t.name === "edit"), attachmentsDir: runtime.configStore.attachmentsDir,
        cards: runtime.cards,
        builder: runtime.cards.get(claimedSingle.id)!,
        tools: rTools,
        fresh: false,
        maxRounds: 3,
        host: runtime.configStore.getLocalHost(),
        router: { resolveReviewer: async () => ({ provider: "test", modelId: "reviewer-1", thinkingLevel: "low" }) } as never,
        harness: mockHarness as never,
        scrub: (s) => s,
        change: fixChange,
      });
      assert(singleRound.round === 1 && singleRound.verdict.code === "clear" && singleRound.proofAccepted === true, "Careful review with builder proof must clear and accept proof in a single round");
      runtime.cards.closeCard(singlePassCard.id, "Verified single-pass review", "system:landing");

      const badLand = await landBranchOnBase({ repo: carefulRepo, worktreePath: REVIEW_WT, branchName: "fleet/review-builder", verifiedHead: "0".repeat(40) });
      assert(badLand.status === "failed" && badLand.message.includes("changed"), `landBranchOnBase must refuse unverified head: ${JSON.stringify(badLand)}`);

      writeFileSync(join(REVIEW_REPO, "other.txt"), "main moved forward\n", "utf8");
      commit(REVIEW_REPO, "other.txt", "advance main");
      const behindLand = await landBranchOnBase({ repo: carefulRepo, worktreePath: REVIEW_WT, branchName: "fleet/review-builder", verifiedHead: round3.verdict.head });
      assert(behindLand.status === "behind", `Expected behind when main advances, got ${JSON.stringify(behindLand)}`);
      const rebased = await rebaseWorktreeOntoBase({ repo: carefulRepo, worktreePath: REVIEW_WT });
      assert(rebased.status === "rebased", `Expected clean rebase, got ${JSON.stringify(rebased)}`);
      const carriedRound = await runMockReview();
      assert(carriedRound.round === round3.round && carriedRound.proofAccepted === true && carriedRound.verdict.head === fixture.git(REVIEW_WT, "rev-parse", "HEAD"), "Identical rebased patch should carry clear verdict + proofAccepted");
      const finalLand = await landBranchOnBase({ repo: carefulRepo, worktreePath: REVIEW_WT, branchName: "fleet/review-builder", verifiedHead: carriedRound.verdict.head });
      assert(finalLand.status === "merged", `Expected merged after rebase + re-verify, got ${JSON.stringify(finalLand)}`);

      const orphanParent = runtime.cards.create({ mate: "firstmate", title: "Cancel child cleanup", body: "Verify review child closes on cancel", project: carefulRepo.id, state: "held" });
      const orphanReview = runtime.cards.create({ mate: "firstmate", branchFrom: orphanParent.id, title: "Review: Cancel child cleanup", body: "review", createdBy: "system:review", state: "held" });
      runtime.cards.cancelCard(orphanParent.id, "Done testing", "captain");
      assert(runtime.cards.get(orphanReview.id)?.state === "canceled", "Canceling builder card must cancel open system:review child");
      runtime.cards.closeCard(boundBuilder.id, "Landed in E2E", "system:landing");
      const review = runtime.cards.list().find((card) => reviewBuilderId(card) === boundBuilder.id);
      assert(review?.state === "done", "Live proof acceptance must close the reviewer card");
      console.log("   PASS: Careful review loop, live proof, fingerprint carryover, rebase-and-reverify & child cleanup verified.");
      return { builder: boundBuilder, review, preview: uiPreviewCard };
    })();

    page = await pagePromise;
    await page.goto(baseUrl);
    await page.waitForSelector('textarea[placeholder*="Message First Mate"]');

    const chatPrompt =
      "Check Fleet status by running `fleet status`, then give me a tight 2-sentence status summary and run `fleet ui --spec ...` with a metrics tile row for our machines and projects.";
    await page.fill('textarea[placeholder*="Message First Mate"]', chatPrompt);
    await page.waitFor<boolean>(
      `(() => {
        if (document.body.innerText.includes("Check Fleet status by running")) return true;
        const ta = document.querySelector('textarea[placeholder*="Message First Mate"]');
        const btn = document.querySelector('button[aria-label="Send message"]');
        if (ta && btn && !btn.disabled && ta.value.includes("Check Fleet status by running")) {
          btn.click();
          return true;
        }
        return false;
      })()`,
      "Submit First Mate prompt",
      LIVE ? 30_000 : 10_000,
    );

    await page.waitFor<boolean>(
      `(() => {
        const text = document.body.innerText;
        const idx = text.indexOf("Check Fleet status by running");
        if (idx < 0) return false;
        const after = text.slice(idx);
        return (after.includes("step") || after.includes("steps") || after.includes("Thought")) &&
          !document.querySelector('button[aria-label="Send message"] svg.animate-spin');
      })()`,
      "First Mate response with activity drawer",
      LIVE ? 90_000 : 15_000,
    );
    const bodyAfterChat = await page.eval<string>("document.body.innerText");
    assert(!bodyAfterChat.includes("bun run dev"), "First Mate MUST NOT tell user to run bun run dev");
    if (!LIVE) assert(bodyAfterChat.includes("Fleet Overview") && bodyAfterChat.includes("1 online"), "Generative UI metrics tiles must render inside chat");

    await page.clickText("button", /step|Thought/);
    await page.eval(`(() => {
      const b = [...document.querySelectorAll("button")].find((el) => /fleet status|\\$ fleet/.test(el.textContent || "") && el.getBoundingClientRect().width > 0);
      if (b) b.click();
    })()`);
    await page.screenshot(join(SHOTS_DIR, "02-chat-activity-and-ui.png"));
    console.log("   PASS: First Mate chat, activity drawer & Generative UI verified.");

    const mateWakePromise = (async () => {
      const wakeCard = runtime.cards.create({
        mate: "firstmate",
        title: "Verify wake delivery",
        body: "Confirm First Mate wakes up automatically when a card lands in its court.",
        state: "running",
        holder: "worker:wake",
        createdBy: "firstmate",
      });
      runtime.cards.hold(wakeCard.id, "firstmate", {
        reason: "Worker handed off wake test card. Reply with a brief acknowledgment and close it.",
        by: "worker:wake",
      });
      const wakeDeadline = Date.now() + (LIVE ? 90_000 : 15_000);
      let wakes: Array<{ mate: string; notes: readonly string[] }> = [];
      while (Date.now() < wakeDeadline) {
        wakes = runtime.cards.listRecentWakes(40);
        if (wakes.some((w) => w.mate === "firstmate" && w.notes.some((n) => n.includes(wakeCard.id)))) break;
        await Bun.sleep(LIVE ? 1_000 : 5);
      }
      assert(
        wakes.some((w) => w.mate === "firstmate" && w.notes.some((n) => n.includes(wakeCard.id))),
        "First Mate MUST automatically wake and record wake_log when a card lands in its court!",
      );
      console.log("   PASS: Durable Mate wake-up verified.");
    })();

    const recoveryChecksPromise = (async () => {
      const chaseMate = "recovery-lane";
      const chaseCard = runtime.cards.create({ mate: chaseMate, title: "Verify recovery escalation", body: "Stays held until chased.", state: "held", holder: chaseMate, createdBy: "captain" });
      runtime.cards.enqueueStaleChases({ baseMs: 1_000, maxIntervalMs: 8_000, maxCount: 2, now: chaseCard.updatedAt + 5_000 });
      const initBatch = runtime.cards.nextWakeBatch(chaseMate);
      assert(initBatch && initBatch.notes.length === 1, "Undelivered initial wake must pause chasing");
      runtime.cards.acknowledgeWakeBatch(chaseMate, initBatch.id, initBatch.notes);
      const deliveredAt = Date.now();
      runtime.cards.enqueueStaleChases({ baseMs: 1_000, maxIntervalMs: 8_000, maxCount: 2, now: deliveredAt + 500 });
      assert(runtime.cards.nextWakeBatch(chaseMate) === null, "Chase #1 must not fire before baseMs");
      runtime.cards.enqueueStaleChases({ baseMs: 1_000, maxIntervalMs: 8_000, maxCount: 2, now: deliveredAt + 1_100 });
      const b1 = runtime.cards.nextWakeBatch(chaseMate);
      assert(b1 && b1.notes.length === 1, "Chase #1 should fire at baseMs");
      runtime.cards.acknowledgeWakeBatch(chaseMate, b1.id, b1.notes);
      const d1 = Date.now();
      runtime.cards.enqueueStaleChases({ baseMs: 1_000, maxIntervalMs: 8_000, maxCount: 2, now: d1 + 1_500 });
      assert(runtime.cards.nextWakeBatch(chaseMate) === null, "Chase #2 must respect 2x exponential backoff");
      runtime.cards.enqueueStaleChases({ baseMs: 1_000, maxIntervalMs: 8_000, maxCount: 2, now: d1 + 2_100 });
      const b2 = runtime.cards.nextWakeBatch(chaseMate);
      assert(b2 && b2.notes.length === 1, "Chase #2 should fire at 2*baseMs");
      runtime.cards.acknowledgeWakeBatch(chaseMate, b2.id, b2.notes);
      runtime.cards.enqueueStaleChases({ baseMs: 1_000, maxIntervalMs: 8_000, maxCount: 2, now: Date.now() + 4_100 });
      const stalled = runtime.cards.get(chaseCard.id)!;
      assert(stalled.state === "held" && stalled.holder === "firstmate", `Expected First Mate stall card at cap, got ${stalled.state}/${stalled.holder}`);
      runtime.cards.cancelCard(chaseCard.id, "Cleanup", "captain");

      const coalesceMate = "coalesce-lane";
      const c1 = runtime.cards.create({ mate: coalesceMate, title: "Burst A", body: "A", state: "held", holder: coalesceMate, createdBy: "captain" });
      const c2 = runtime.cards.create({ mate: coalesceMate, title: "Burst B", body: "B", state: "held", holder: coalesceMate, createdBy: "captain" });
      const deliveredBatches: string[][] = [];
      const batchCount = () => deliveredBatches.length;
      const testTurns = new MateTurns(1_000, 10);
      testTurns.poll(runtime.cards, new Set([coalesceMate]), async (_m, _id, notes) => { deliveredBatches.push(notes); }, () => {});
      assert(batchCount() === 0, "Coalesce window must hold wakes before 10ms");
      await Bun.sleep(15);
      testTurns.poll(runtime.cards, new Set([coalesceMate]), async (_m, _id, notes) => { deliveredBatches.push(notes); }, () => {});
      await Bun.sleep(5);
      assert(batchCount() === 1 && deliveredBatches[0]!.length === 2, `Expected 1 coalesced batch of 2 notes, got ${JSON.stringify(deliveredBatches)}`);
      runtime.cards.cancelCard(c1.id, "Cleanup", "captain");
      runtime.cards.cancelCard(c2.id, "Cleanup", "captain");

      const demoRepo = runtime.configStore.getRepo("demo-app")!;
      const noopCard = runtime.cards.create({ mate: "firstmate", title: "No-op verify check", body: "Check empty diff guard", project: "demo-app", state: "held" });
      const emptyVer = await runInternalVerification({
        card: noopCard,
        repo: { ...demoRepo, mergePolicy: "auto" },
        worktreePath: demoRepo.path,
        review: async () => { throw new Error("Empty diff should not start a review."); },
        decisions: runtime.decisions,
        scrubber: runtime.scrubber,
      });
      assert(!emptyVer.readyToMerge && emptyVer.reason.includes("no code changes"), `Empty diff must not auto-merge: ${JSON.stringify(emptyVer)}`);
      runtime.cards.cancelCard(noopCard.id, "Cleanup", "captain");
    })();

    const [oauthInit] = await Promise.all([dagAndInitiativesPromise, repoReadyPromise, lanesReadyPromise]);

    await page.clickText("aside button", "Engineering");
    await page.waitForText("Lane configuration");
    await page.waitForText("Ship clean, verified code");
    await page.screenshot(join(SHOTS_DIR, "02c-lane-view.png"));

    await page.waitForText(oauthInit.title);
    await page.clickText("aside button", "OAuth rollout verification");
    await page.waitForText("Needs (2)");
    await page.waitForSelector('select[aria-label="Card initiative"]');
    await page.screenshot(join(SHOTS_DIR, "02d-initiatives-and-deps.png"));

    const verdictButton = cardButton(`aside ${cardRow(reviewed.preview.id)}`);
    await page.clickSelector(verdictButton);
    await page.waitForSelector(`${verdictButton}[aria-current="page"]`);
    await page.waitForText("verdict: findings");
    await page.waitForText("feature.ts:1");
    await page.waitForText("rigor: careful");
    await page.screenshot(join(SHOTS_DIR, "10-review-verdict.png"));

    await page.clickText("aside button", "Inbox");
    await page.waitForText("Needs you (1)");
    await page.waitForText(decisionCard.title);
    await page.screenshot(join(SHOTS_DIR, "03-inbox.png"));

    await page.clickText("button", "Not now");
    await page.clickText("button", "In 1 hour");
    await page.waitForText("Snoozed (1)");
    await page.clickText("button", "Snoozed (1)");
    await page.clickText("button", "Bring back now");
    await page.clickText("button", "Needs you (1)");
    await page.clickText("main button", "Connect build-box");
    await page.waitForText("Nothing waiting on you");

    await page.clickText("button", "Settings");
    await page.waitForText("Health & Readiness");
    await page.screenshot(join(SHOTS_DIR, "04-settings-general.png"));

    await page.clickText("nav button", "Projects");
    await page.clickText("main button", "Demo App");
    await page.waitForText("DEMO_API_TOKEN");
    await page.selectOption('select[aria-label="Review rigor"]', "careful");
    await page.selectOption('select[aria-label="Reviewer session"]', "fresh");
    await page.fill('input[aria-label="Max review rounds"]', "6");
    await page.clickText("button", "Save changes");
    await page.waitForText("Project updated.");
    assert(runtime.configStore.getRepo("demo-app")?.rigor === "careful", "Expected demo-app rigor saved as careful");
    assert(runtime.configStore.getRepo("demo-app")?.maxReviewRounds === 6, "Expected project review cap saved as six");
    assert(runtime.configStore.getRepo("demo-app")?.review_reviewer_per_round === "fresh", "Expected demo-app reviewer cadence saved as fresh");
    await screenshotWithFixturePaths(page, "05-settings-projects.png");
    await page.selectOption('select[aria-label="Review rigor"]', "standard");
    await page.selectOption('select[aria-label="Reviewer session"]', "same");
    await page.clickText("button", "Save changes");
    await page.waitForText("Project updated.");
    assert(runtime.configStore.getRepo("demo-app")?.rigor === "standard", "Expected demo-app rigor restored to standard");

    await page.clickText("nav button", "Machines");
    await page.waitForText("Connected machines");
    await page.screenshot(join(SHOTS_DIR, "06-settings-machines.png"));

    if (SHOTS) {
      await page.clickText("nav button", "Lanes & Memory");
      await page.waitForText("New lane name");
      await page.screenshot(join(SHOTS_DIR, "06b-settings-lanes.png"));
    }
    await page.clickText("nav button", "Models");
    await page.waitForText("Connected model accounts");
    await page.screenshot(join(SHOTS_DIR, "07-settings-models.png"));

    const history = (project: string) => Array.from({ length: 11 }, (_, i) => runtime.cards.create({
      mate: "firstmate", project, title: `${project} closed ${i}`, body: "Sidebar history fixture", state: i % 2 ? "canceled" : "done",
    }));
    const primaryProject = "sidebar-primary";
    const primaryHistory = history(primaryProject);
    const secondaryHistory = history("sidebar-secondary");
    const projectButton = (id: string) => `button[data-project-id="${id}"][data-mate-id="firstmate"]`;
    const projectGroup = (id: string) => `aside li:has(> div > ${projectButton(id)})`;
    const showOlder = (page: CdpPage, id: string) => page.clickText(`${projectGroup(id)} li > button:not([inert] *)`, /^\s*Show older…\s*$/);
    const satisfied = primaryHistory[0]!;
    const blockedBy = primaryHistory[1]!;
    const open = runtime.cards.create({ mate: "firstmate", project: blockedBy.project, title: "Sidebar open task", body: "Sidebar dependency fixture", state: "held", needs: [satisfied.id, blockedBy.id] });
    const rows = (ids: string[]) => `document.querySelectorAll(${JSON.stringify(ids.map((id) => `aside [data-card-id="${id}"]`).join(","))})`;
    const primary = rows(primaryHistory.map((card) => card.id));
    const secondary = rows(secondaryHistory.map((card) => card.id));
    const options = 'aside button[aria-label="Workspace options"]';
    const toggle = 'aside [role="menuitemcheckbox"]';
    await page.waitForSelector(`aside [data-card-id="${open.id}"]`);
    assert(await page.eval(`${primary}.length === 0 && ${secondary}.length === 0`), "Closed cards must be hidden by default");
    const reviewRow = cardRow(reviewed.review.id);
    const builderRow = `aside ${cardRow(reviewed.builder.id)}`;
    assert(await page.eval(`!document.querySelector(${JSON.stringify(`aside ${reviewRow}`)})`), "Closed review rows must also be hidden by default");
    await page.screenshot(join(SHOTS_DIR, "closed-sidebar-before.png"));
    const dependency = (id: string) => `aside [data-card-id="${open.id}"] button[aria-label^="Open prerequisite ${id}:"]`;
    assert(await page.eval(`!document.querySelector(${JSON.stringify(dependency(satisfied.id))})`), "Satisfied prerequisites must be hidden");
    await page.clickSelector(dependency(blockedBy.id));
    await page.waitForText(blockedBy.title);
    await page.clickSelector(options);
    await page.clickText(`${toggle}[aria-checked="false"]`, "Show closed cards");
    await page.waitFor(`${primary}.length === 10 && ${secondary}.length === 10`, "ten closed cards per project");
    await page.screenshot(join(SHOTS_DIR, "closed-sidebar-after.png"));
    await showOlder(page, primaryProject);
    await page.waitFor(`${primary}.length === 11 && ${secondary}.length === 10`, "older history only in the selected project");
    await page.screenshot(join(SHOTS_DIR, "closed-sidebar-expanded.png"));
    await page.eval("window.sidebarBeforeReload = true");
    await page.reload();
    await page.waitFor(`!window.sidebarBeforeReload && ${primary}.length === 10`, "closed cards preference restored after reload");
    await page.clickSelector(options);
    await page.clickText(`${toggle}[aria-checked="true"]`, "Show closed cards");
    await page.waitFor(`${primary}.length === 0 && ${secondary}.length === 0`, "closed cards hidden again");
    await page.clickSelector(options);
    await page.clickText(`${toggle}[aria-checked="false"]`, "Show closed cards");
    await page.waitFor(`${primary}.length === 10`, "closed cards visible again");
    const demoProject = projectButton("demo-app");
    const demoGroup = projectGroup("demo-app");
    const nestedReviewRow = `${builderRow} ${reviewRow}`;
    await page.waitForSelector(`${builderRow} ul:not([inert]) > ${reviewRow}`);
    assert(await page.eval(`document.querySelectorAll(${JSON.stringify(`aside ${reviewRow}`)}).length === 1`), "The review must appear only under its builder");
    await page.clickSelector(`${builderRow} > div > button[aria-expanded="true"]`);
    await page.waitForSelector(`${builderRow} ul[inert] > ${reviewRow}`);
    await page.clickSelector(`${builderRow} > div > button[aria-expanded="false"]`);
    await page.waitForSelector(`${builderRow} ul:not([inert]) > ${reviewRow}`);
    await page.clickSelector(cardButton(nestedReviewRow));
    await page.waitForSelector(`${cardButton(nestedReviewRow)}[aria-current="page"]`);
    const reviewLinks = 'main nav[aria-label="Related review cards"] button';
    await page.clickText(reviewLinks, `Builder: ${reviewed.builder.id}`);
    await page.waitForSelector(`${cardButton(builderRow)}[aria-current="page"]`);

    const traceButton = cardButton(`${demoGroup} ${cardRow(workerCardId)}`);
    const hasTrace = `Boolean(document.querySelector(${JSON.stringify(traceButton)}))`;
    const demoHistoryCount = runtime.cards.list().filter((card) => card.mate === "firstmate" && card.project === "demo-app" && !reviewBuilderId(card) && (card.state === "done" || card.state === "canceled")).length;
    for (let shown = 10; shown < demoHistoryCount && !(await page.eval<boolean>(hasTrace)); shown += 10) {
      await showOlder(page, "demo-app");
    }
    await page.clickSelector(traceButton);
    await page.waitForSelector(`${traceButton}[aria-current="page"]`);
    const transcript = 'main [aria-label="Worker transcript"]';
    await page.waitForSelector(transcript);
    await page.waitForSelector(`${transcript} section`);
    if (SHOTS) {
      await page.waitForText("Worktree:");
      await screenshotWithFixturePaths(page, "02b-worker-trace.png");
    }

    await page.clickSelector(`aside ${demoProject}`);
    await page.waitForSelector(`aside ${demoProject}[aria-current="page"]`);
    await page.waitForText("Project configuration");
    if (SHOTS) {
      await page.screenshot(join(SHOTS_DIR, "06c-project.png"));
      const prereq = runtime.cards.create({ mate: "firstmate", project: "demo-app", title: "Draft release notes", body: "Summarize changes for the release.", state: "held", holder: "firstmate" });
      const dependent = runtime.cards.create({ mate: "firstmate", project: "demo-app", title: "Publish release notes", body: "Publish the approved draft.", needs: [prereq.id] });
      await page.clickSelector(options);
      await page.clickText(`${toggle}[aria-checked="true"]`, "Show closed cards");
      await page.clickSelector(`aside ${demoProject}`);
      await page.waitForText("Project configuration");
      await page.waitForText(dependent.title);
      await page.screenshot(join(SHOTS_DIR, "project-detail.png"));
      await page.clickText("aside button", dependent.title);
      await page.waitForText("Waiting on dependencies");
      await page.screenshot(join(SHOTS_DIR, "dependency-sidebar.png"));
      runtime.cards.cancelCard(dependent.id, "Screenshot complete", "captain");
      runtime.cards.cancelCard(prereq.id, "Screenshot complete", "captain");
    }

    const home = 'aside nav[aria-label="Main navigation"] button:first-child';
    await page.clickText(home, /^\s*Home/);
    await page.waitForSelector(`${home}[aria-current="page"]`);
    await page.clickText('aside nav[aria-label="Main navigation"] button', /^\s*Inbox/);
    const paletteTrigger = 'aside button[aria-label="Open command palette"]';
    const palette = 'dialog[open] input[role="combobox"]';
    await page.eval(`document.querySelector(${JSON.stringify(paletteTrigger)}).focus()`);
    await page.clickSelector(paletteTrigger);
    await page.waitForSelector(`${palette}:focus`);
    if (SHOTS) await page.screenshot(join(SHOTS_DIR, "06d-command-palette.png"));
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
    await page.waitForSelector(`${palette}[aria-activedescendant="fleet-command-inbox"]`);
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await page.waitForSelector(`${paletteTrigger}:focus`);
    await page.clickSelector(paletteTrigger);
    await page.waitForSelector(`${palette}:focus`);
    await page.fill(palette, "Home");
    await page.pressEnter(palette);
    await page.waitForSelector(`${home}[aria-current="page"]`);
    await page.clickSelector('button[title*="Switch to light mode"]');
    await page.waitForSelector("html:not(.dark)");
    await page.screenshot(join(SHOTS_DIR, "08-light-mode.png"));
    await page.clickSelector('button[title*="Switch to dark mode"]');
    await page.waitForSelector("html.dark");
    await page.setViewport(390, 844, SHOTS ? 2 : 1);
    const mobileNav = 'button[aria-label="Open navigation"]';
    await page.waitFor(`document.querySelector(${JSON.stringify(mobileNav)}).getBoundingClientRect().width >= 44`, "mobile navigation target");
    await page.screenshot(join(SHOTS_DIR, "09-mobile.png"));
    await page.eval(`document.querySelector(${JSON.stringify(mobileNav)}).focus()`);
    await page.clickSelector(mobileNav);
    await page.waitForSelector('dialog[open] button[aria-label="Close navigation"]:focus');
    if (SHOTS) await page.screenshot(join(SHOTS_DIR, "09b-mobile-navigation.png"));
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await page.waitForSelector(`${mobileNav}:focus[aria-expanded="false"]`);

    assert(page.errors.length === 0, `Browser page errors encountered: ${page.errors.join("; ")}`);
    pageClosePromise = page.close();
    page = null;
    await Promise.all([axiAndDreamerPromise, mateWakePromise, codemodePromise, recoveryChecksPromise]);
    console.log("   PASS: Full UI flow (Trace, Lane, Initiatives, Verdict, Nested Review, Inbox/Snooze, Settings, Light/Mobile) zero errors.");

    runtime.cards.enqueueSystemWake("firstmate", "dream.alert", "Alert v1");
    runtime.cards.enqueueSystemWake("firstmate", "dream.alert", "Alert v2");
    const sysBatch = runtime.cards.nextWakeBatch("firstmate");
    assert(sysBatch && sysBatch.notes.filter((n) => n.startsWith("Alert v")).length === 1 && sysBatch.notes.includes("Alert v2"), "System wakes of same type must coalesce");
    if (sysBatch) runtime.cards.acknowledgeWakeBatch("firstmate", sysBatch.id, sysBatch.notes);

    await runtime.stop();

    if (!LIVE) {
      const autoHome = join(E2E_ROOT, "auto-compact-dream-home");
      const autoEvents: Array<{ type: string; data: Record<string, unknown> }> = [];
      const autoRt = await createFleetInstance({
        fleetHome: autoHome,
        peerDiscovery: false,
        startScheduler: false,
        wakeCoalesceMs: 5,
        minWakeGapMs: 5,
        cacheColdMs: 25,
        coldCompactMinTokens: 24_000,
        dreamEveryNTurns: 2,
        dreamEveryNCards: 2,
        beforeStart: (inst) => {
          installFauxE2eProviders(inst.router.models, { workerCommit });
          inst.bus.subscribe((e) => { autoEvents.push({ type: e.type, data: e.data }); });
        },
      });
      await autoRt.start();
      await autoRt.sendChatMessage("firstmate", "Trigger high-context compaction");
      assert(autoEvents.some((e) => e.type === "mate.compacted" && e.data["reason"] === "tokens"), "256K+ context must auto-compact mate conversation");
      assert(autoRt.optchat.getSummary("firstmate").foldedThrough > 0 || autoRt.optchat.getSummary("firstmate").totalRecords > 0, "OptChat archive must track folded records");
      await autoRt.sendChatMessage("firstmate", "Trigger cold-cache compaction");
      await new Promise((r) => setTimeout(r, 35));
      await autoRt.sendChatMessage("firstmate", "Follow-up after cache went cold");
      assert(autoEvents.some((e) => e.type === "mate.compacted" && e.data["reason"] === "cache_cold"), "Cold cache must auto-compact mate conversation");
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline && !autoRt.dreaming.readScope("global").summary.includes("Prefer E2E tests")) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert(autoRt.dreaming.readScope("global").summary.includes("Prefer E2E tests"), "Continuous dreaming must populate memory_summary.md automatically");
      assert(autoRt.dreaming.readScope("global").handbook.includes("Prefer E2E tests"), "Continuous dreaming must populate MEMORY.md automatically");

      const chatBeforeWakes = autoRt.getChatHistory("firstmate").length;
      const autoMateToken = autoRt.mintAxiToken({ role: "mate", mateId: "firstmate" });
      const removedWait = await autoRt.executeAxi(autoMateToken, ["wait", "c-1", "--on", "captain"]);
      assert(removedWait.exitCode === 2 && removedWait.stdout.includes("unknown command 'wait'"), "fleet wait must be removed");
      const removedTrigger = await autoRt.executeAxi(autoMateToken, ["trigger", "ls"]);
      assert(removedTrigger.exitCode === 2 && removedTrigger.stdout.includes("unknown command 'trigger'"), "fleet trigger must be removed");

      const directEscCard = autoRt.cards.create({ mate: "firstmate", title: "Direct escalate card", body: "Needs captain input", project: "demo-app", state: "held", holder: "firstmate" });
      const escRes = await autoRt.executeAxi(autoMateToken, ["escalate", directEscCard.id, "--summary", "Which option should we ship?"]);
      assert(escRes.exitCode === 0 && escRes.stdout.includes("holder: captain"), `First Mate escalate must move card to captain inbox: ${escRes.stdout}`);
      assert(autoRt.cards.listInbox("active").some((c) => c.id === directEscCard.id), "Escalated card must appear in captain inbox");
      assert(autoRt.getChatHistory("firstmate").length === chatBeforeWakes, "Escalating to inbox must not duplicate a chat message");
      autoRt.cards.cancelCard(directEscCard.id, "Cleanup", "captain");

      const blockedA = autoRt.cards.create({ mate: "firstmate", title: "Blocked task A", body: "Needs dealership", project: "demo-app", state: "held", holder: "firstmate" });
      const blockedB = autoRt.cards.create({ mate: "firstmate", title: "Blocked task B", body: "Also needs dealership", project: "demo-app", state: "held", holder: "firstmate" });
      const sharedEmit = await autoRt.executeAxi(autoMateToken, ["emit", "--blocks", `${blockedA.id},${blockedB.id}`, "--title", "Which dealership?", "--summary", "Both seller tasks need the dealership name.", "--force-ask"]);
      assert(sharedEmit.exitCode === 0 && sharedEmit.stdout.includes("status: surfaced"), `Shared decision emit failed: ${sharedEmit.stdout}`);
      const decisionId = /card:\s*(c-\d+)/u.exec(sharedEmit.stdout)?.[1];
      assert(decisionId, `Expected decision card id in emit output: ${sharedEmit.stdout}`);
      assert(autoRt.cards.listInbox("active").some((c) => c.id === decisionId), "Shared decision card must appear in captain inbox");
      assert(autoRt.cards.get(blockedA.id)?.state === "waiting" && autoRt.cards.get(blockedA.id)?.needs.includes(decisionId), "Blocked task A must wait on decision card");
      assert(autoRt.cards.get(blockedB.id)?.state === "waiting" && autoRt.cards.get(blockedB.id)?.needs.includes(decisionId), "Blocked task B must wait on decision card");
      assert(autoRt.getChatHistory("firstmate").length === chatBeforeWakes, "Emitting inbox decision must not duplicate a chat message");
      await autoRt.resolveCaptainCard(decisionId, { promptId: autoRt.cards.get(decisionId)?.cardUi?.promptId, reply: "Santa Barbara Honda" });
      assert(autoRt.cards.get(decisionId)?.state === "done", "Shared decision card must close once captain answers");
      assert(autoRt.cards.get(blockedA.id)?.state === "queued" && autoRt.cards.listEntries(blockedA.id).some((e) => e.by === "captain" && e.text.includes("Santa Barbara Honda")), "Blocked task A must receive captain answer and unblock");
      assert(autoRt.cards.get(blockedB.id)?.state === "queued" && autoRt.cards.listEntries(blockedB.id).some((e) => e.by === "captain" && e.text.includes("Santa Barbara Honda")), "Blocked task B must receive captain answer and unblock");
      autoRt.cards.cancelCard(blockedA.id, "Cleanup", "captain");
      autoRt.cards.cancelCard(blockedB.id, "Cleanup", "captain");

      const landedCard = autoRt.cards.create({ mate: "firstmate", title: "Quiet landing check", body: "Verify landing wakes stay quiet", project: "demo-app", state: "running" });
      autoRt.cards.closeCard(landedCard.id, "Merged cleanly", "system:landing");
      assert(autoRt.cards.nextWakeBatch("firstmate") === null, "Routine system:landing close must enqueue a quiet wake only");

      autoRt.cards.enqueueSystemWake("firstmate", "housekeeping.check", "Routine housekeeping check");
      const silentDeadline = Date.now() + 2_000;
      while (Date.now() < silentDeadline && !autoEvents.some((e) => e.type === "mate.wake_silent")) {
        autoRt["tick"]();
        await new Promise((r) => setTimeout(r, 15));
      }
      assert(autoEvents.some((e) => e.type === "mate.wake_silent"), "FLEET_SILENT wake must emit mate.wake_silent");
      assert(autoRt.getChatHistory("firstmate").length === chatBeforeWakes, "Silent wake must add zero messages to captain chat history");

      autoRt.cards.enqueueSystemWake("firstmate", "decision.needed", "Important escalation needing captain");
      const escalateDeadline = Date.now() + 2_000;
      while (Date.now() < escalateDeadline && autoRt.getChatHistory("firstmate").length === chatBeforeWakes) {
        autoRt["tick"]();
        await new Promise((r) => setTimeout(r, 15));
      }
      const afterWakeHistory = autoRt.getChatHistory("firstmate").slice(chatBeforeWakes);
      assert(afterWakeHistory.length === 1 && afterWakeHistory[0]?.role === "assistant", "Non-silent wake must append only the assistant message and hide the internal wake prompt");
      assert(!autoRt.getChatHistory("firstmate").some((m) => m.role === "system" && m.id.startsWith("fleet-wake-")), "Chat history must never contain internal fleet-wake-* system messages");

      await autoRt.stop();
      console.log("   PASS: Auto-compaction, continuous Dreaming, unified inbox escalation & silent wakes verified.");
    }

    const remoteCard = runtime.cards.create({ mate: "firstmate", title: "Remote host task", body: "Runs on build-box", project: "demo-app", host: "build-box", state: "queued" });
    const claimedRemote = runtime.cards.claimNextQueued([runtime.configStore.getLocalHost().id, "build-box"], 1_000);
    assert(claimedRemote?.id === remoteCard.id && claimedRemote.state === "running" && claimedRemote.attempts === 1, "Enabled remote host card must be claimable");
    assert(runtime.cards.renewLease(remoteCard.id, -1_000), "Lease renewal should update lease_until");
    assert(runtime.reapExpiredLeases() === 1 && runtime.cards.get(remoteCard.id)?.state === "queued", "First expired lease should re-queue card");
    const claimed2 = runtime.cards.claimCard(remoteCard.id, 60_000)!;
    assert(claimed2.attempts === 2, "Second claim should increment attempts");
    runtime.cards.suspendWorker(remoteCard.id, claimed2.epoch);
    assert(runtime.reapExpiredLeases(Date.now() + 86_400_000) === 0, "Suspended claim must survive downtime");
    runtime.cards.renewLease(remoteCard.id, -1_000);
    assert(runtime.reapExpiredLeases() === 1, "True lease expiry must still requeue");
    const claimed3 = runtime.cards.claimCard(remoteCard.id, -1_000)!;
    assert(claimed3.attempts === 3 && runtime.reapExpiredLeases() === 1, "Expired lease at attempt cap must be reaped");
    const heldAfterCap = runtime.cards.get(remoteCard.id)!;
    assert(heldAfterCap.state === "held" && heldAfterCap.holder === "firstmate", `Expected held/firstmate after 3 attempts, got ${heldAfterCap.state}/${heldAfterCap.holder}`);
    runtime.cards.cancelCard(remoteCard.id, "Cleanup", "captain");

    const parkCard = runtime.cards.create({ mate: "firstmate", title: "Survive restart test", body: "Verify graceful shutdown parks running claim without burning attempts", project: "demo-app", state: "queued" });
    assert(runtime.cards.claimNextQueued([runtime.configStore.getLocalHost().id], 60_000, [parkCard.id]) === null, "claimNextQueued must exclude active/merge-gated card IDs");
    const claimedPark = runtime.cards.claimCard(parkCard.id, 60_000)!;
    assert(claimedPark.attempts === 1 && claimedPark.state === "running", "Park card claimed cleanly");
    runtime.cards.suspendWorker(parkCard.id, claimedPark.epoch, "Checkpointed before daemon restart");
    assert(runtime.cards.get(parkCard.id)?.leaseUntil === null && runtime.cards.get(parkCard.id)?.state === "running", "Suspended worker must have null lease and remain running");

    server.stop(true);
    runtime.cards.close();

    const restarted = await createFleetInstance({ fleetHome: E2E_HOME, peerDiscovery: false, startScheduler: false });
    try {
      const parkedBeforeStart = restarted.cards.get(parkCard.id)!;
      assert(parkedBeforeStart.state === "running" && parkedBeforeStart.attempts === 1 && parkedBeforeStart.leaseUntil === null, "Parked card must persist across daemon stop without consuming retries");
      assert(!restarted.cards.listEntries(parkCard.id).some((e) => e.text.includes("Harness is closed")), "Graceful shutdown must not log Harness is closed error");
      restarted.cards.cancelCard(parkCard.id, "Cleanup after restart check", "captain");
    } finally {
      await restarted.stop();
      restarted.cards.close();
    }

    await pageClosePromise;
  } finally {
    await (pageClosePromise ?? (page ? page.close() : pagePromise.then((p) => p.close()))).catch(() => {});
    server.stop(true);
    await runtime.stop().catch(() => {});
    try { runtime.cards.close(); } catch {}
  }
}

try {
  if (!LIVE && !fixtureChild) await launchFastFixture();
  else if (process.argv.includes("--mate-restart-only")) await verifyMateRestart(E2E_ROOT);
  else if (process.argv.includes("--host-evidence-only")) await verifyHostCheckGate();
  else {
    const startedAt = performance.now();
    if (!LIVE) await verifyFluidPlacement();
    if (!process.argv.includes("--placement-only")) {
      await verifyMateRestart(E2E_ROOT);
      await verifyHostCheckGate();
      await run();
      await verifyPullBlockers();
      await verifyPullRebase();
      if (!process.exitCode) {
        const elapsed = (performance.now() - startedAt) / 1000;
        console.log(`[8/8] ALL E2E ASSERTIONS PASSED WITH ZERO PAGE ERRORS in ${elapsed.toFixed(2)}s!`);
      }
    }
  }
} catch (err) {
  console.error(err);
  process.exitCode = 1;
} finally {
  fixture.close();
}
process.exit(process.exitCode ?? 0);
