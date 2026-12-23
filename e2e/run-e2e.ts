import { expectedCardLabel } from "./expectedCardLabel.ts";
import { chatCopyText } from "../src/harness/chatTranscript.ts";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { decode as decodeToon } from "@toon-format/toon";
import { skillsFor } from "../src/axi/skills.ts";
import { latestWorkerReport, readReport, type Entry } from "../src/board/types.ts";
import { createFleetInstance } from "../src/cli.ts";
import { ConfigStore } from "../src/config/store.ts";
import { INITIATIVE_CLUSTER_WINDOW_MS, PROACTIVE_INTERVAL_MS } from "../src/memory/dreaming.ts";
import { shellQuote } from "../src/runner/hosts.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { createGitFixture } from "../test-support/gitFixture.ts";
import { installReviewFixture } from "../test-support/reviewFixture.ts";
import { CdpPage, findChromeBinary } from "./cdp.ts";
import { installFauxE2eProviders, isMultiplyTask } from "./fauxModels.ts";
import { aggregateCommand } from "./aggregate-command.ts";
import { verifyBashPolicy } from "./bash-policy.ts";
import { verifyDeployWatch } from "./deploy-watch.ts";
import { verifyTriggers } from "./triggers.ts";
import { verifyMateRestart } from "./mate-restart.ts";

const LIVE = process.argv.includes("--live") || process.env["FLEET_E2E_LIVE"] === "1";
const SHOTS = process.argv.includes("--shots") || process.env["FLEET_E2E_SHOTS"] === "1";
const fixtureChild = process.env["FLEET_E2E_FIXTURE_CHILD"] === "1";
const REPO_ROOT = resolve(import.meta.dirname, "..");
const fixture = createGitFixture();
const E2E_ROOT = fixture.root;
const E2E_HOME = join(E2E_ROOT, "fleet-home");
const E2E_REPO = join(E2E_ROOT, "demo-app");
const SHOTS_DIR = join(REPO_ROOT, "e2e", "screenshots");
const workerCommit = `${shellQuote(process.execPath)} ${shellQuote(resolve(REPO_ROOT, "test-support", "gitFixture.ts"))} ${shellQuote(fixture.root)} "Apply worker changes"`;
const FAST_E2E_PEERS = [
  { id: "build-box", label: "Build Box", sshTarget: "build-box.tailnet", source: "tailscale" as const, os: "linux", online: true, ip: "100.64.0.21" },
  { id: "test-vm", label: "Test VM", sshTarget: "test-vm.tailnet", source: "ssh_config" as const, os: "linux", online: true, ip: null },
];
let baseUrl = "";

function assert(cond: unknown, msg: string): asserts cond { if (!cond) throw new Error(`E2E ASSERTION FAILED: ${msg}`); }
const commit = (dir: string, file: string, message: string) => { fixture.git(dir, "add", file); fixture.git(dir, "commit", "-m", message); };
async function until(check: () => boolean, what: string, ms = 15_000) {
  for (const end = Date.now() + ms; Date.now() < end; ) { if (check()) return; await Bun.sleep(20); }
  throw new Error(`Timed out waiting for ${what}`);
}

async function runCmd(cmd: string[], cwd?: string, env?: Record<string, string | undefined>) {
  const proc = Bun.spawn(cmd, { cwd, env: env ?? process.env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { exitCode, stdout, stderr };
}

async function setupDemoRepo() {
  mkdirSync(join(E2E_REPO, "src"), { recursive: true }); mkdirSync(join(E2E_REPO, "node_modules", ".demo-cache"), { recursive: true });
  writeFileSync(join(E2E_REPO, "package.json"), JSON.stringify({ name: "demo-app", version: "0.1.0", type: "module" }, null, 2));
  writeFileSync(join(E2E_REPO, "src", "math.ts"), "export function add(a: number, b: number): number {\n  return a + b;\n}\n");
  writeFileSync(join(E2E_REPO, "src", "math.test.ts"), 'import { expect, test } from "bun:test";\nimport { add } from "./math.ts";\ntest("add works", () => {\n  expect(add(2, 3)).toBe(5);\n});\n');
  writeFileSync(join(E2E_REPO, "node_modules", ".demo-cache", "marker.txt"), "cached-dep\n");
  fixture.init(E2E_REPO); fixture.git(E2E_REPO, "add", "package.json", "src/math.ts", "src/math.test.ts"); fixture.git(E2E_REPO, "commit", "-m", "initial commit");
  writeFileSync(join(E2E_REPO, "UNCOMMITTED_PERSONAL_FILE.txt"), "personal local scratch file - Fleet MUST NEVER touch this!\n");
}

async function verifyFluidPlacement() {
  const dir = join(E2E_ROOT, "placement"), bin = join(dir, "bin"), remote = join(dir, "remote"), src = join(dir, "src"), home = join(dir, "fleet");
  const prevPath = process.env["PATH"] ?? "";
  mkdirSync(bin, { recursive: true }); mkdirSync(join(src, "node_modules"), { recursive: true });
  writeFileSync(join(src, "README.md"), "placement\n"); writeFileSync(join(src, "node_modules", "cached.txt"), "ok\n");
  fixture.init(src); commit(src, "README.md", "init");
  const uploadRelease = Promise.withResolvers<void>(), workerRelease = Promise.withResolvers<void>();
  let uploading = false, executing = false;
  const handoffGate = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    if (new URL(req.url).pathname === "/upload") {
      uploading = true;
      await uploadRelease.promise;
      return new Response("Obsolete upload failed", { status: 503 });
    }
    executing = true;
    await workerRelease.promise;
    return new Response("ok");
  } });
  const handoffUrl = `http://127.0.0.1:${handoffGate.port}`;
  writeFileSync(join(bin, "ssh"), `#!/bin/sh\nwhile [ $# -gt 0 ]; do case "$1" in -o) shift 2 ;; --) shift; break ;; *) break ;; esac; done\nhost="$1"; shift\n[ "$host" = "offline.test" ] && exit 255\ncase "$1" in *before-upload.txt*) curl -fsS ${handoffUrl}/upload >/dev/null || exit 1 ;; esac\nexport REVIEW_HOME=${shellQuote(remote)}\nexec /bin/sh -c "$1"\n`);
  chmodSync(join(bin, "ssh"), 0o755); process.env["PATH"] = `${bin}:${prevPath}`;
  const chats = join(home, "harness", "chats"), legacy = join(chats, "firstmate.json"), retired = join(chats, "retired.json");
  const oldMessage = { id: "legacy-message", clientId: "1".repeat(32), ts: 1234, role: "user", text: "Saved before the upgrade" };
  const oldTranscript = JSON.stringify([oldMessage]);
  mkdirSync(chats, { recursive: true });
  writeFileSync(legacy, oldTranscript, { mode: 0o600 }); writeFileSync(retired, oldTranscript);
  const runtime = await createFleetInstance({ fleetHome: home, peerDiscovery: () => [], startScheduler: false, pollIntervalMs: 600_000 });
  let server!: ReturnType<typeof startFleetHttpServer>;
  let entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), gateHits = 0;
  const gate = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() { gateHits++; entered.resolve(); await release.promise; return new Response("ok"); } });
  let restarted: Awaited<ReturnType<typeof createFleetInstance>> | null = null, restartedServer: ReturnType<typeof startFleetHttpServer> | null = null;
  let nextPlacement = "", remotePrompt = "", remoteZoom = "", movedCheck = "";
  const placementEntered = Promise.withResolvers<void>(), placementRelease = Promise.withResolvers<void>();
  let pausePlacement = false;
  const originalHandoff = "Remote handoff before upload", correctedHandoff = "Use the corrected remote handoff instead", lateReply = "Keep this running-card note on the card";
  try {
    assert(readFileSync(legacy, "utf8") === oldTranscript, "Constructing an offline runtime must not migrate chat");
    installFauxE2eProviders(runtime.router.models, {
      workerCommit,
      scenario: (user, tools, ctx) => {
        if (user.includes(originalHandoff) || user.includes(correctedHandoff)) {
          remotePrompt = user;
          if (tools === 0) {
            const id = Number(/call captain_zoom\((\d+), 1\) before acting/u.exec(user)?.[1] ?? -1);
            return fauxAssistantMessage([fauxToolCall("captain_zoom", { id, n: 1 })], { stopReason: "toolUse" });
          }
          if (tools > 1) return fauxAssistantMessage("Finished the staged correction.");
          remoteZoom = ctx.lastToolResult;
          const path = /^- (\S+\/corrected-upload\.txt) \(/mu.exec(user)?.[1] ?? "";
          return fauxAssistantMessage([fauxToolCall("bash", { command: `curl -fsS ${handoffUrl}/worker && test "$(cat ${shellQuote(path)})" = "corrected file bytes" && fleet-worker report --status done --summary "Used the staged correction"` })], { stopReason: "toolUse" });
        }
        if (user.includes("Only run on the peer")) {
          const path = "nested/result.txt";
          if (!tools) return fauxAssistantMessage([fauxToolCall("write", { path, content: "original" })], { stopReason: "toolUse" });
          if (tools === 1) return fauxAssistantMessage([fauxToolCall("edit", { path, edits: [{ oldText: "original", newText: "edited" }] })], { stopReason: "toolUse" });
          if (tools === 2) return fauxAssistantMessage([fauxToolCall("bash", { command: 'ln -s "../.fleet-skills/$(basename "$PWD")/principles" link' })], { stopReason: "toolUse" });
          if (tools === 3) return fauxAssistantMessage([fauxToolCall("write", { path: "link/missing/overwrite", content: "blocked" })], { stopReason: "toolUse" });
          if (tools === 4 && ctx.lastToolResult.includes("skills are read-only")) return fauxAssistantMessage([fauxToolCall("bash", { command: 'test -f link/SKILL.md && test ! -e link/missing && test "$(cat nested/result.txt)" = edited && no-mistakes axi run --intent fixture && fleet-worker report --status done --summary "Remote path checks passed"' })], { stopReason: "toolUse" });
          return fauxAssistantMessage("Finished remote path checks.");
        }
        if (user.includes("Continue using this worktree") && tools === 0)
          return fauxAssistantMessage([fauxToolCall("bash", { command: 'test -f done.txt && fleet-worker report --status done --summary "Resumed pinned work"' })], { stopReason: "toolUse" });
        if (user.includes("Hold tool across offline restart") && tools === 0)
          return fauxAssistantMessage([fauxToolCall("bash", { command: `echo offline-edit >> README.md && curl -fsS ${gate.url.href}` })], { stopReason: "toolUse" });
        if (user.includes("Card #") && tools === 0)
          return fauxAssistantMessage([fauxToolCall("bash", { command: `${user.includes("Moved checkpoint recovery") ? movedCheck : ""}test "$(cat .startup)" = "ssh-secret-ok" && test -n "$FLEET_API_URL" && test -n "$FLEET_AXI_TOKEN" && test -f node_modules/cached.txt && git rev-parse --abbrev-ref HEAD > done.txt && ${workerCommit} && no-mistakes axi run --intent fixture && fleet-worker report --status done --summary "ready" --commit "$(git rev-parse HEAD)"` })], { stopReason: "toolUse" });
      },
    });
    const prevDecide = runtime.decisions.decide.bind(runtime.decisions);
    const tierDecisions: Array<{ value: string; outcome: string; fallbackCalls: number }> = [];
    runtime.decisions.decide = (async (req: Parameters<typeof prevDecide>[0]) => {
      if (req.id === "worker-placement" && nextPlacement) {
        if (pausePlacement) { placementEntered.resolve(); await placementRelease.promise; }
        return { value: nextPlacement, confidence: 0.99, outcome: "answered", source: "jev/jev-latest", abstained: false, latencyMs: 1 } as never;
      }
      const calls = runtime.decisions.getStats().fallbackCalls, answer = await prevDecide(req);
      if (req.id === "task-tier") tierDecisions.push({ value: answer.value, outcome: answer.outcome, fallbackCalls: runtime.decisions.getStats().fallbackCalls - calls });
      return answer;
    }) as typeof prevDecide;
    await runtime.start(() => {
      assert(!existsSync(legacy) && readFileSync(retired, "utf8") === oldTranscript, "First Mate migrates before HTTP serves and leaves retired chat files intact");
      for (const name of ["history.sqlite", "history.sqlite-wal"]) assert((statSync(join(chats, name)).mode & 0o777) === 0o600, `${name} must be private`);
      server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
    }, "manual");
    const historyUrl = new URL("api/chats/firstmate", server.url);
    const migrated = await (await fetch(historyUrl)).json() as { messages: unknown[] };
    const receipt = await (await fetch(`${historyUrl.href}/messages/receipt/${oldMessage.clientId}`)).json() as { stored: boolean };
    assert(JSON.stringify(migrated.messages) === oldTranscript && receipt.stored, "History and receipts reflect the migrated transcript");
    console.log("PASS: First Mate history and receipts open on a private migrated transcript; retired history remains intact.");
    const local = runtime.configStore.getLocalHost();
    const { repo } = await runtime.addOrCloneRepo({ id: "app", name: "App", source: src, cowPaths: ["node_modules"], startupScript: "true\nprintf '%s' \"$REMOTE_TEST_SECRET\" > .startup" });
    runtime.secretStore.set(repo.id, "REMOTE_TEST_SECRET", "ssh-secret-ok");
    runtime.configStore.upsertHost({ id: "offline", label: "Offline", sshTarget: "offline.test", fleetHome: join(dir, "offline"), enabled: true, tags: ["ssh"], maxConcurrentWorkers: 4, heavyCommandSlots: 2 });
    const runPlaced = async (title: string, extra?: { branchFrom?: string }) => {
      const card = await runtime.dispatchCard({ project: repo.id, title, body: title, branchFrom: extra?.branchFrom ?? null });
      const claimed = runtime.cards.claimCard(card.id);
      assert(claimed, `Expected a queued card for ${title}, got ${runtime.cards.get(card.id)?.state}`);
      await runtime.runWorkerCard(claimed); return runtime.cards.get(card.id)!;
    };
    const workerRoute = (id: string) => runtime.cards.listEntries(id).findLast((e) => e.by === "system:runner" && e.meta?.tier)?.meta;
    const expectRoute = (card: Awaited<ReturnType<typeof runPlaced>>, tier: string, model: string, outcome: "answered" | "abstained" = "answered") => {
      const route = workerRoute(card.id), decision = tierDecisions.at(-1);
      assert(route?.tier === tier && route.model === model, `Expected "${card.title}" to run on ${tier} / ${model}, got ${route?.tier} / ${route?.model}`);
      assert(decision?.value === (outcome === "answered" ? tier : "default") && decision.outcome === outcome && decision.fallbackCalls === 0, `Expected "${card.title}" tier decision ${outcome} without fallback, got ${JSON.stringify(decision)}`);
    };
    const parent = await runPlaced("Validate missing environment variables in the backup CLI");
    expectRoute(parent, "default", "openai-codex/gpt-6.3-astra");
    expectRoute(await runPlaced("Restyle the landing page and verify the mobile layout with screenshots"), "visual", "anthropic/claude-opus-5-6");
    expectRoute(await runPlaced("Fix a typo in README.md"), "quick", "openai-codex/gpt-6.1-terra");
    expectRoute(await runPlaced("Trace intermittent deadlocks across the job queue and database"), "deep", "anthropic/claude-opus-5-6");
    expectRoute(await runPlaced("Fix a typo, or maybe rewrite the docs"), "default", "openai-codex/gpt-6.3-astra", "abstained");
    const token = runtime.mintAxiToken({ role: "mate", mateId: "firstmate" });
    const models = await runtime.executeAxi(token, ["models"]);
    assert(models.exitCode === 0 && models.stdout.includes("Visual") && models.stdout.includes("claude/claude-opus-5-6:high") && models.stdout.includes("claude/claude-sonnet-5-6:high") && models.stdout.includes("Background"), "fleet models must expose Visual and Background chains");
    console.log("PASS: Jev routes ordinary, visual, trivial and hard cards to default, visual, quick and deep; low confidence uses default; fleet models lists Visual & Background.");
    assert(parent.host === local.id && parent.state === "held", `Offline peer received work or report failed: host=${parent.host} state=${parent.state}`);
    const parentHead = fixture.git(parent.worktreePath!, "rev-parse", "HEAD");
    const moved = await runPlaced("Moved checkpoint recovery"), movedPath = moved.worktreePath!, movedBranch = moved.branchName!;
    writeFileSync(join(movedPath, "wip.txt"), "checkpoint only\n");
    fixture.git(movedPath, "add", "-A"); fixture.git(movedPath, "commit", "-qm", `WIP: checkpoint ${movedBranch}`);
    const wip = fixture.git(movedPath, "rev-parse", "HEAD");
    fixture.git(repo.path, "update-ref", `refs/fleet-managed/${moved.id}`, wip);
    fixture.git(repo.path, "worktree", "remove", "--force", movedPath);
    fixture.git(repo.path, "branch", "-f", movedBranch, `${wip}~1`);
    runtime.cards.updateExecution(moved.id, { conversationId: null });
    movedCheck = `test "$(git -C ${shellQuote(repo.path)} rev-parse refs/fleet-managed/${moved.id})" = ${shellQuote(wip)} && test -f wip.txt && git status --porcelain | grep -q wip.txt && touch moved-ok.txt && `;
    runtime.cards.queue(moved.id);
    const reclaimed = runtime.cards.claimCard(moved.id);
    assert(reclaimed, "Moved card could not be claimed");
    await runtime.runWorkerCard(reclaimed);
    const recovered = runtime.cards.get(moved.id)!;
    movedCheck = "";
    assert(recovered.state === "held" && !!recovered.worktreePath && readFileSync(join(recovered.worktreePath, "wip.txt"), "utf8") === "checkpoint only\n" && existsSync(join(recovered.worktreePath, "moved-ok.txt")), `Moved card did not recover its checkpoint-only edit: state=${recovered.state}`);
    console.log("PASS: A moved card keeps its WIP checkpoint snapshot until the restored worktree is published, and the edit survives the handoff.");
    const surviving = await runPlaced("Surviving branch recovery");
    writeFileSync(join(surviving.worktreePath!, "branch-only.txt"), "kept\n");
    fixture.git(surviving.worktreePath!, "add", "-A"); fixture.git(surviving.worktreePath!, "commit", "-qm", "branch only work");
    fixture.git(repo.path, "worktree", "remove", "--force", surviving.worktreePath!);
    try { fixture.git(repo.path, "update-ref", "-d", `refs/fleet-managed/${surviving.id}`); } catch {}
    runtime.cards.updateExecution(surviving.id, { conversationId: null });
    runtime.cards.queue(surviving.id);
    const resurrected = runtime.cards.claimCard(surviving.id);
    assert(resurrected, "Surviving-branch card could not be claimed");
    await runtime.runWorkerCard(resurrected);
    const survived = runtime.cards.get(surviving.id)!;
    assert(survived.state === "held" && !!survived.worktreePath && readFileSync(join(survived.worktreePath, "branch-only.txt"), "utf8") === "kept\n", `A missing worktree with no snapshot did not recover its branch-only commit: state=${survived.state}`);
    console.log("PASS: A missing local worktree with no snapshot is rebuilt from its surviving branch.");
    const lost = await runPlaced("Lost recovery sources"), lostPath = lost.worktreePath!;
    fixture.git(repo.path, "worktree", "remove", "--force", lostPath);
    fixture.git(repo.path, "branch", "-D", lost.branchName!);
    try { fixture.git(repo.path, "update-ref", "-d", `refs/fleet-managed/${lost.id}`); } catch {}
    runtime.cards.updateExecution(lost.id, { conversationId: null });
    runtime.cards.queue(lost.id);
    const lostClaim = runtime.cards.claimCard(lost.id);
    assert(lostClaim, "Lost-source card could not be claimed");
    await runtime.runWorkerCard(lostClaim);
    const abandoned = runtime.cards.get(lost.id)!;
    assert(abandoned.state !== "held" && !existsSync(lostPath), `A card with no branch and no checkpoint started from the base: state=${abandoned.state}`);
    runtime.cards.cancelCard(lost.id, "done", "captain");
    console.log("PASS: A card that lost both its branch and its checkpoint does not restart from the base.");
    runtime.configStore.upsertHost({ id: "peer", label: "Peer", sshTarget: "peer.test", fleetHome: remote, enabled: true, tags: ["ssh"], maxConcurrentWorkers: 4, heavyCommandSlots: 2 });
    const boot = await runtime.bootstrapHostById("peer");
    assert(!boot.error, boot.error ?? "Review bootstrap failed");
    assert(boot.reachable && boot.shimsInstalled, `Peer bootstrap failed: ${JSON.stringify(boot)}`);
    const reviewRoot = join(remote, "review-fixture"), unready = join(reviewRoot, "missing-agent");
    mkdirSync(reviewRoot, { recursive: true }); writeFileSync(unready, "");
    nextPlacement = "peer";
    const skipped = await runPlaced("Peer without a runnable reviewer");
    const skippedHead = fixture.git(skipped.worktreePath!, "rev-parse", "HEAD"), skippedReport = runtime.cards.listEntries(skipped.id).findLast((entry) => readReport(entry)?.status === "done");
    assert(skipped.host === local.id && skipped.state === "held" && !skipped.worktreePath!.startsWith(`${remote}/`) && skippedReport?.text === "ready" && readReport(skippedReport)?.commit === skippedHead, `Review-unready peer was not excluded or the local worker did not report done: host=${skipped.host} state=${skipped.state}`);
    rmSync(unready); runtime.cards.cancelCard(skipped.id, "done", "captain");
    const pin = async (id: string, enabled = true) => {
      const result = await runtime.executeAxi(token, ["setup", "update-repo", "--id", repo.id, "--host-id", id, "--pin-machine=" + enabled]);
      assert(result.exitCode === 0, result.stdout);
    };
    await pin("offline");
    const waiting = await runPlaced("Only run on the offline machine");
    assert(waiting.state === "queued" && !waiting.worktreePath && runtime.cards.listEntries(waiting.id).some(e => e.text.includes("Waiting for pinned machine offline")), "Offline pin must wait without spilling to local or peer");
    runtime.cards.cancelCard(waiting.id, "done", "captain");
    const peer = runtime.configStore.getHost("peer");
    runtime.configStore.upsertHost({ ...peer, allowedProjects: ["drivecentric"] });
    await pin("peer", false);
    nextPlacement = "peer";
    const excluded = await runPlaced("Preferred peer reserved for another project");
    assert(excluded.host === local.id && excluded.state === "held", "An unpinned project must skip a restricted peer");
    runtime.cards.cancelCard(excluded.id, "done", "captain");
    await pin("peer");
    const conflict = await runPlaced("Pin cannot override the machine restriction");
    assert(conflict.state === "queued" && !conflict.worktreePath, "A conflicting pin must not run on either machine");
    runtime.cards.cancelCard(conflict.id, "done", "captain");
    runtime.configStore.upsertHost({ ...peer, allowedProjects: [repo.id] });
    nextPlacement = local.id;
    const strict = await runPlaced("Only run on the peer");
    assert(strict.host === "peer" && strict.state === "held" && strict.worktreePath?.startsWith(remote + "/"), "Pinned work must use the specified peer despite local availability");
    assert(runtime.cards.listEntries(strict.id).some(e => e.text === "Remote path checks passed"), "SSH worktree must support nested writes and edits but not writes through symlinks into skills");
    runtime.cards.cancelCard(strict.id, "done", "captain");
    await pin(local.id, false);
    const readDisk = runtime.availableDiskBytes;
    runtime.availableDiskBytes = () => 9 * 1024 ** 3;
    const overflow = await runPlaced("Avoid a full local machine");
    assert(overflow.host === "peer" && overflow.state === "held", "Disk pressure must route unpinned work away from local");
    runtime.cards.cancelCard(overflow.id, "done", "captain");
    runtime.availableDiskBytes = readDisk;
    console.log("PASS: Strict machine placement waits for an offline target, uses its pinned SSH peer and routes around a full local machine.");
    const blocker = runtime.cards.create({ mate: "firstmate", project: repo.id, title: "Busy local", body: "Busy local", host: local.id, state: "running" });
    nextPlacement = "peer";
    const child = await runPlaced("Child work", { branchFrom: parent.id });
    assert(child.host === "peer" && child.state === "held" && child.worktreePath!.startsWith(`${remote}/`) && fixture.git(child.worktreePath!, "rev-list", "--count", `${parentHead}..HEAD`) === "1", `Child did not complete and report on idle peer: host=${child.host} state=${child.state}`);
    const gatePath = fixture.git(child.worktreePath!, "remote", "get-url", "--push", "no-mistakes");
    const childHead = fixture.git(child.worktreePath!, "rev-parse", "HEAD");
    assert(gatePath.startsWith(join(remote, "review-fixture") + "/") && childHead !== parentHead && fixture.git(gatePath, "rev-parse", child.branchName!) === childHead && fixture.git(gatePath, "show", `${childHead}:done.txt`) === child.branchName, "Remote worker did not send its committed implementation to review on its own machine");
    assert(readFileSync(join(gatePath, "runs"), "utf8").trim() === `${strict.worktreePath}\n${overflow.worktreePath}\n${child.worktreePath}`, "Review did not run in all three SSH worktrees");
    fixture.git(child.worktreePath!, "update-ref", "refs/remotes/no-mistakes/keep", childHead); fixture.git(child.worktreePath!, "config", "remote.no-mistakes.tagOpt", "--no-tags");
    fixture.git(child.worktreePath!, "remote", "set-url", "no-mistakes", "ssh://other.invalid/old-gate");
    renameSync(join(gatePath, "registered"), join(gatePath, "lost-registration"));
    runtime.cards.cancelCard(blocker.id, "done", "captain");
    nextPlacement = local.id;
    const pinned = await runPlaced("Pinned work before captain reply");
    assert(pinned.host === local.id && pinned.worktreePath, "The reply fixture must have a bound local worktree");
    runtime.configStore.upsertHost({ ...local, maxConcurrentWorkers: 1 });
    pausePlacement = true;
    const choosing = runPlaced("Unbound work while captain replies");
    try {
      let enteredPlacement = false;
      void placementEntered.promise.then(() => { enteredPlacement = true; });
      await until(() => enteredPlacement, "unbound placement decision");
      runtime.cards.queue(pinned.id);
      const response = await fetch(new URL(`api/cards/${pinned.id}/messages`, server.url), {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: "Continue using this worktree" }),
      });
      assert(response.ok && runtime.cards.get(pinned.id)?.state === "running", "Captain reply must claim the pinned card while placement is pending");
    } finally { pausePlacement = false; placementRelease.resolve(); }
    const alternate = await choosing;
    assert(alternate.host === "peer" && alternate.state === "held", "Unbound placement must reserve the free peer instead of requeueing");
    await until(() => runtime.cards.get(pinned.id)?.state === "held", "pinned worker report");
    const resumedPinned = runtime.cards.get(pinned.id)!;
    const report = latestWorkerReport(runtime.cards.listEntries(pinned.id), resumedPinned.epoch);
    assert(resumedPinned.epoch > pinned.epoch && report?.report.status === "done" && report.entry.text === "Resumed pinned work", "The captain reply must run in the new worker epoch");
    assert(resumedPinned.host === pinned.host && resumedPinned.worktreePath === pinned.worktreePath, "The captain reply must stay pinned to its host and worktree");
    runtime.cards.cancelCard(pinned.id, "done", "captain");
    runtime.configStore.upsertHost(local);
    console.log("PASS: Captain reply keeps its worktree and unbound placement selects the remaining free host.");
    nextPlacement = "peer";
    const handoffCard = await runPlaced("Remote attachment handoff");
    assert(fixture.git(child.worktreePath!, "remote", "get-url", "no-mistakes") === gatePath && readFileSync(join(gatePath, "registered"), "utf8") === "init\n", "Missing registration on the SSH replica was not repaired");
    assert(fixture.git(child.worktreePath!, "rev-parse", "refs/remotes/no-mistakes/keep") === childHead && fixture.git(child.worktreePath!, "config", "remote.no-mistakes.tagOpt") === "--no-tags", "Repair lost unrelated state on the SSH replica remote");
    console.log("PASS: Remote worker pushed to its machine-local review gate; inherited SSH remote and missing registration repaired.");
    assert(handoffCard.host === "peer" && handoffCard.state === "held", "Attachment scenario must start with a held remote card");
    const origin = `http://127.0.0.1:${server.port}`;
    const upload = async (name: string, text: string) => {
      const form = new FormData(); form.set("file", new File([text], name, { type: "text/plain" }));
      const res = await fetch(`${origin}/api/attachments`, { method: "POST", headers: { Origin: origin }, body: form });
      assert(res.status === 201, `Upload failed: ${res.status}`);
      return await res.json() as { id: string; path: string };
    };
    const beforeFile = await upload("before-upload.txt", "obsolete file bytes"), correctedFile = await upload("corrected-upload.txt", "corrected file bytes");
    const reply = async (text: string, attachments?: string[]) => {
      const res = await fetch(`${origin}/api/cards/${handoffCard.id}/reply`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text, attachments }) });
      assert(res.ok, `Card reply failed: ${res.status}`);
      return (await res.json() as { entry: Entry }).entry;
    };
    assert((await runtime.executeAxi(token, ["card", "return", handoffCard.id, "--summary", `${originalHandoff}\n\nAttached files:\n- ${beforeFile.path} (text/plain)`])).exitCode === 0, "Remote handoff return failed");
    const remoteRun = runtime.runWorkerCard(runtime.cards.claimCard(handoffCard.id)!);
    try {
      await until(() => uploading, "original attachment upload").catch(() => {
        throw new Error(`Original attachment upload did not start: ${JSON.stringify(runtime.cards.listEntries(handoffCard.id).slice(-5))} ${remotePrompt}`);
      });
      const correction = await reply(correctedHandoff, [correctedFile.id]);
      const anchor = correction.meta?.answerAnchor;
      assert(typeof anchor === "number", "Reply during upload must receive an exact archive anchor");
      uploadRelease.resolve();
      await until(() => executing, "worker execution after upload");
      assert(remotePrompt.includes(correctedHandoff) && !remotePrompt.includes(originalHandoff) && !remotePrompt.includes(correctedFile.path), `Worker received stale or unstaged handoff: ${remotePrompt}`);
      assert(remoteZoom.includes(`${anchor}+1|user: From card ${expectedCardLabel(handoffCard.id)} · ${handoffCard.title}\n${correctedHandoff}`), `Worker did not zoom the correction: ${remoteZoom}`);
      const lastArchiveId = runtime.optchat.latestId("firstmate");
      const lateEntry = await reply(lateReply);
      assert(lateEntry.text === lateReply && lateEntry.meta?.answerAnchor === undefined && runtime.optchat.latestId("firstmate") === lastArchiveId, "Post-submission reply must stay on the card, not in OptChat");
    } finally { uploadRelease.resolve(); workerRelease.resolve(); await remoteRun; }
    assert(runtime.cards.listEntries(handoffCard.id).some((entry) => readReport(entry)?.status === "done" && entry.text === "Used the staged correction"), "Remote worker could not read the staged correction bytes");
    console.log("PASS: An obsolete SSH upload failure does not prevent staging and zooming the correction; a post-submit reply stays on the card.");
    runtime.configStore.upsertHost({ ...runtime.configStore.getHost("peer"), sshTarget: "offline.test" });
    nextPlacement = "";
    runtime.cards.queue(child.id);
    const resumed = runtime.cards.claimCard(child.id)!; await runtime.runWorkerCard(resumed);
    const afterResume = runtime.cards.get(child.id)!;
    assert(afterResume.state === "queued" && afterResume.host === child.host && afterResume.worktreePath === child.worktreePath && afterResume.conversationId === child.conversationId, "Offline worktree owner must retain queued work");
    runtime.configStore.upsertHost({ ...runtime.configStore.getHost("peer"), sshTarget: "peer.test" });
    nextPlacement = local.id;
    const claim = runtime.cards.claimCard(child.id)!;
    const first = runtime.runWorkerCard(claim), duplicate = runtime.runWorkerCard(claim);
    await Promise.all([first, duplicate]);
    const returned = runtime.cards.get(child.id)!;
    assert(first === duplicate && returned.host === child.host && returned.conversationId === child.conversationId && returned.worktreePath === child.worktreePath, "Repeated start must join the returned worker on its original host");
    runtime.cards.queue(child.id);
    const inflight = runtime.cards.claimCard(child.id)!;
    const inflightRun = runtime.runWorkerCard(inflight, "Hold tool across offline restart");
    await entered.promise;
    server.stop(true);
    const stopping = runtime.stop();
    await Bun.sleep(20);
    release.resolve();
    await stopping;
    runtime.cards.close();
    await inflightRun;
    mkdirSync(legacy);
    restarted = await createFleetInstance({ fleetHome: home, peerDiscovery: () => [], startScheduler: false, pollIntervalMs: 600_000 });
    restartedServer = startFleetHttpServer(restarted, { host: "127.0.0.1", port: 0 });
    restarted.configStore.upsertHost({ ...restarted.configStore.getHost("peer"), sshTarget: "offline.test" });
    let offlineWorkerCalls = 0;
    installFauxE2eProviders(restarted.router.models, {
      workerCommit,
      scenario: (user, tools) => {
        if (user.includes("Hold tool across offline restart")) {
          offlineWorkerCalls++;
          return fauxAssistantMessage("Unexpected resumed offline worker turn.");
        }
        if (user.includes("Resume after offline owner returns") && tools === 0)
          return fauxAssistantMessage([fauxToolCall("bash", { command: 'test "$(tail -n 1 README.md)" = "offline-edit" && ! git diff --quiet -- README.md && fleet-worker report --status done --summary "restored after offline restart"' })], { stopReason: "toolUse" });
      },
    });
    gateHits = 0;
    const queued = Promise.withResolvers<void>();
    const unsubscribe = restarted.bus.subscribe(e => { if (e.type === "card.queued" && e.data.cardId === child.id) queued.resolve(); });
    await restarted.start(undefined, "manual");
    await queued.promise;
    unsubscribe();
    assert(restarted.getChatHistory("firstmate")[0]?.text === oldMessage.text, "A leftover legacy path must not displace the durable transcript");
    await Bun.sleep(150);
    const offlineRestarted = restarted.cards.get(child.id)!;
    assert(offlineRestarted.state === "queued" && offlineRestarted.host === child.host && offlineRestarted.worktreePath === child.worktreePath && offlineRestarted.conversationId === child.conversationId, "Restart with offline owner must abort and re-queue without losing pin");
    assert(gateHits === 0 && offlineWorkerCalls === 0, `Offline owner durable submission must not run in background (gateHits=${gateHits}, offlineWorkerCalls=${offlineWorkerCalls})`);
    restarted.configStore.upsertHost({ ...restarted.configStore.getHost("peer"), sshTarget: "peer.test" });
    const returnedAfterRestart = restarted.cards.claimCard(child.id)!;
    await restarted.runWorkerCard(returnedAfterRestart, "Resume after offline owner returns");
    const finalChild = restarted.cards.get(child.id)!;
    assert(finalChild.state === "held" && finalChild.host === child.host && finalChild.worktreePath === child.worktreePath && finalChild.conversationId === child.conversationId && gateHits === 0 && offlineWorkerCalls === 0, "Worker must resume once on its original host and restore uncommitted edits after offline restart");
    console.log("PASS: Classifier placement, offline exclusion, remote SSH env/shim/startup/cache, cross-machine parent HEAD & pinned return after offline retry and restart.");
  } finally { uploadRelease.resolve(); workerRelease.resolve(); handoffGate.stop(true); release.resolve(); gate.stop(true); server?.stop(true); restartedServer?.stop(true); process.env["PATH"] = prevPath; await runtime.stop().catch(() => {}); try { runtime.cards.close(); } catch {} await restarted?.stop().catch(() => {}); try { restarted?.cards.close(); } catch {} }
}

async function verifyJarvisCore() {
  const dir = join(E2E_ROOT, "jarvis-core"), repoSrc = join(dir, "repo"), home = join(dir, "fleet");
  mkdirSync(repoSrc, { recursive: true }); writeFileSync(join(repoSrc, "app.txt"), "v1\n");
  fixture.init(repoSrc); commit(repoSrc, "app.txt", "init");

  const events: Array<{ type: string; data: Record<string, unknown> }> = [];
  let capturedCaptainZoomText = "", dreamerRun = 0, dreamerSawCharter = false, dreamerCaptainZoom = "", dreamerSelfZoom = "", dreamerHistoryInSys = false, synthesisSawCharter = false, resumedPrompt = "";
  let captainIdForDreamer = 0, dispatchBrowse = "", resumedZoom = "", directZoom = "";
  const exactCaptainPhrase = "Ship the Jarvis refactor using exact verbatim captain intent #42!";
  const dispatchAck = "I have your Jarvis refactor instructions.";
  const cardAnswer = "Use the deploy helper from the pilot branch.";
  const answerAck = "I have your pilot branch decision.";
  const unrelatedMessage = "Separately, update the name of the weekly digest.";
  const unrelatedAck = "I have your digest request.";
  const ordinaryReply = "Use the backup deploy helper from the staging branch.";
  const ordinaryAck = "I have your staging branch reply.";
  const queuedReply = "Use the deploy helper from the canary branch instead.";
  const claimedReply = "Use the deploy helper from the hotfix branch instead.";
  const expiringReply = "Try the deploy helper from the preview branch.";
  const postHoldCorrection = "The preview branch was removed. Use the stable deploy helper.";
  const postHoldAck = "I have your stable deploy instructions.";
  const archiveLog = join(home, "harness", "optchat", "firstmate", "log.jsonl");
  const laterInstruction = "Use the new namespace for the deploy smoke check.";
  const laterAck = "I have your namespace instruction.";
  const directAnswer = "Use the rollback script from the release branch.";
  const directAck = "I have your release branch decision.";
  const queuedLegacyTitle = "Legacy queued rollout worker", queuedLegacyAnswer = "Captain answered (original-rollout - Rollout region): Deploy in Dublin";
  let queuedLegacyPrompt = "", exportPrompt = "", dreamerCardText = "";
  const dreamerCharterText = "Monitor Core Repo nightly; never track personal medical notes.";
  const runtime = await createFleetInstance({
    fleetHome: home, peerDiscovery: () => [], startScheduler: false, pollIntervalMs: 600_000, wakeCoalesceMs: 5, minWakeGapMs: 5, optchatBudget: 350, staleCardThresholdMs: 600_000,
    beforeStart: (inst) => {
      installFauxE2eProviders(inst.router.models, {
        workerCommit,
        scenario: (user, tools, ctx) => {
          if (ctx.systemText.includes("Memory Extraction (Phase 1)")) {
            if (user.includes(dreamerCharterText)) synthesisSawCharter = true;
            return undefined;
          }
          if (ctx.systemText.includes("Proactive Dreamer")) {
            dreamerCardText = user;
            if (ctx.systemText.includes(dreamerCharterText)) dreamerSawCharter = true;
            if (dreamerRun === 1) {
              if (tools === 0) return fauxAssistantMessage([fauxToolCall("captain_zoom", { id: captainIdForDreamer, n: 1 })], { stopReason: "toolUse" });
              dreamerCaptainZoom = ctx.lastToolResult;
              return fauxAssistantMessage("# Heartbeat | Run 1\n\n## Findings\n- Verified trail alpha-99 from captain chat.");
            }
            if (dreamerRun === 2) {
              if (ctx.systemText.includes("OptChat dreamer run history")) dreamerHistoryInSys = true;
              if (tools === 0) return fauxAssistantMessage([fauxToolCall("zoom", { id: 0, n: 1 })], { stopReason: "toolUse" });
              dreamerSelfZoom = ctx.lastToolResult;
              return fauxAssistantMessage("# Heartbeat | Run 2\n\n## Summary\n- Confirmed prior run trail via zoom.");
            }
          }
          if (user.includes("Investigate export formats first.")) {
            return fauxAssistantMessage([fauxToolCall("bash", { command: 'fleet-worker report --status needs-decision --summary "**Findings:** Rows are available.\n**Options:** CSV for editing or PDF for print.\n**Trade-off:** PDF drops cell formulas.\n**Evidence:** bench/export-pdf-48ms.txt\n**Recommendation:** CSV.\n**Files:** app.txt" --needs "Which format?"' })], { stopReason: "toolUse" });
          }
          if (user.includes("Add a retry.")) {
            exportPrompt = user;
            return fauxAssistantMessage([fauxToolCall("bash", { command: 'fleet-worker report --status needs-decision --summary "Review finding: retries need a limit" --needs "Which limit?"' })], { stopReason: "toolUse" });
          }
          if (user.includes("Use the approved export format.") || user.includes("Apply the fix.")) {
            exportPrompt = user;
            return fauxAssistantMessage([fauxToolCall("bash", { command: 'fleet-worker report --status done --summary "Received the export plan"' })], { stopReason: "toolUse" });
          }
          if (user === exactCaptainPhrase) return fauxAssistantMessage(dispatchAck);
          if (user === unrelatedMessage) return fauxAssistantMessage(unrelatedAck);
          if (user === laterInstruction) return fauxAssistantMessage(laterAck);
          if (user === postHoldCorrection) return fauxAssistantMessage(postHoldAck);
          if (user.startsWith("Captain message from card ") && user.endsWith(ordinaryReply)) return fauxAssistantMessage(ordinaryAck);
          if (user.startsWith("Captain message from card ") && user.endsWith(cardAnswer)) {
            rmdirSync(archiveLog);
            renameSync(`${archiveLog}.bak`, archiveLog);
            return fauxAssistantMessage(answerAck);
          }
          if (user.startsWith("Captain message from card ") && user.endsWith(directAnswer)) return fauxAssistantMessage(directAck);
          if (user.includes("Continue with the release rollback script.")) {
            if (tools === 0) {
              const id = Number(/call captain_zoom\((\d+), 1\) before acting/u.exec(user)?.[1] ?? 0);
              return fauxAssistantMessage([fauxToolCall("captain_zoom", { id, n: 1 })], { stopReason: "toolUse" });
            }
            directZoom = ctx.lastToolResult;
            return fauxAssistantMessage([fauxToolCall("bash", { command: 'fleet-worker report --status done --summary "Read the release answer"' })], { stopReason: "toolUse" });
          }
          if (user.includes(queuedLegacyTitle)) {
            queuedLegacyPrompt = user;
            return fauxAssistantMessage([fauxToolCall("bash", { command: 'fleet-worker report --status done --summary "Recorded the rollout region"' })], { stopReason: "toolUse" });
          }
          if (user.includes("Blocked worker resume test") && !user.includes("Task:\nVerify return resumes worker")) {
            resumedPrompt = user;
            if (tools === 0) {
              const id = Number(/call captain_zoom\((\d+), 1\) before acting/u.exec(user)?.[1] ?? 0);
              return fauxAssistantMessage([fauxToolCall("captain_zoom", { id, n: 1 })], { stopReason: "toolUse" });
            }
            resumedZoom = ctx.lastToolResult;
            const command = user.includes("Run the smoke check now.")
              ? `echo v3 > app.txt && ${workerCommit} && fleet-worker report --status merged --summary "Smoke check complete" --commit "$(git rev-parse HEAD)"`
              : 'fleet-worker report --status blocked --summary "Read deploy instructions and need a follow-up"';
            return fauxAssistantMessage([fauxToolCall("bash", { command })], { stopReason: "toolUse" });
          }
          if (user.includes("Verify return resumes worker")) {
            return fauxAssistantMessage([fauxToolCall("bash", { command: 'fleet-worker report --status blocked --summary "Need deploy helper files"' })], { stopReason: "toolUse" });
          }
          if (user.includes("Verify captain_zoom and ready-to-merge")) {
            if (tools === 0) {
              const anchorMatch = /Captain chat anchor:\s*#(\d+)/u.exec(user);
              const anchorId = anchorMatch ? Number(anchorMatch[1]) : 0;
              return fauxAssistantMessage([fauxToolCall("captain_zoom", { id: anchorId, n: 1 })], { stopReason: "toolUse" });
            }
            if (tools === 1) {
              capturedCaptainZoomText = ctx.lastToolResult;
              return fauxAssistantMessage([fauxToolCall("captain_zoom", {})], { stopReason: "toolUse" });
            }
            if (tools === 2) {
              dispatchBrowse = ctx.lastToolResult;
              return fauxAssistantMessage([fauxToolCall("bash", { command: 'fleet-worker report --status in-review --summary "Running no-mistakes validation"' })], { stopReason: "toolUse" });
            }
            return fauxAssistantMessage([fauxToolCall("bash", { command: `echo v2 > app.txt && ${workerCommit} && fleet-worker report --status ready-to-merge --summary "Verified and ready for mate merge" --commit "$(git rev-parse HEAD)" --pr "https://github.com/1yian/fleet-v4/pull/999" --evidence "tests clean"` })], { stopReason: "toolUse" });
          }
          if (user.includes("Approved - rebase and merge")) {
            return fauxAssistantMessage([fauxToolCall("bash", { command: 'fleet-worker report --status merged --summary "Merged cleanly after mate approval" --commit "$(git rev-parse HEAD)" --pr "https://github.com/1yian/fleet-v4/pull/999"' })], { stopReason: "toolUse" });
          }
          return undefined;
        },
      });
      inst.bus.subscribe((e) => events.push({ type: e.type, data: e.data }));
    },
  });
  const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
  const jarvisUrl = `http://127.0.0.1:${server.port}`;
  try {
    await runtime.start(undefined, "manual");
    const { repo } = await runtime.addOrCloneRepo({ id: "core-repo", name: "Core Repo", source: repoSrc });

    for (let i = 0; i < 6; i++) runtime.optchat.append("firstmate", i % 2 === 0 ? "user" : "talk", `Message ${i}: ${"context ".repeat(20)} secret-anchor-${i}`);
    const post = (path: string, body: Record<string, unknown>) => fetch(`${jarvisUrl}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    assert((await post("/api/chats/firstmate/messages", { text: exactCaptainPhrase })).ok, "Captain chat request failed");
    await until(() => runtime.getChatHistory("firstmate").some((m) => chatCopyText(m) === dispatchAck), "First Mate dispatch acknowledgement");
    const captainId = runtime.optchat.latestId("firstmate") - 1;
    const latest = runtime.optchat.zoom("firstmate", captainId + 1, 1);
    assert(latest === `${captainId + 1}+1|talk: ${dispatchAck}`, `Expected a First Mate reply after the captain message: ${latest}`);
    captainIdForDreamer = captainId;
    const folded = await runtime.optchat.fold("firstmate");
    assert(folded.totalRecords >= 7 && folded.foldedCount > 0, `Expected OptChat folding, got ${JSON.stringify(folded)}`);
    const view = runtime.optchat.renderView("firstmate");
    assert(view.includes("+"), `Expected folded sawtooth OptChat view: ${view}`);
    const zoomed = runtime.optchat.zoom("firstmate", captainId, 1);
    assert(zoomed.includes(exactCaptainPhrase), `Expected verbatim zoom(${captainId}, 1): ${zoomed}`);
    const dated = runtime.optchat.date("firstmate", captainId);
    assert(dated.includes("T") && dated.endsWith("Z"), `Expected ISO date for message ${captainId}: ${dated}`);

    const cardA = await runtime.dispatchCard({ project: repo.id, title: "Jarvis worker task", body: "Verify captain_zoom and ready-to-merge" });
    assert(cardA.captainMsgId === captainId, `Expected auto-stamped captainMsgId=${captainId}, got ${cardA.captainMsgId}`);
    const depCard = await runtime.dispatchCard({ project: repo.id, title: "Dependent task", body: "Runs after cardA merges", needs: [cardA.id] });
    assert(depCard.state === "waiting", "Dependent card must wait until cardA merges");

    const tok1 = runtime.mintAxiToken({ role: "worker", cardId: cardA.id, mateId: "firstmate", convId: "conv-a", epoch: cardA.epoch });
    const removedLock = await runtime.executeAxi(tok1, ["lock", "acquire"]);
    assert(removedLock.exitCode === 2 && removedLock.stdout.includes("unknown command 'lock'"), `Expected removed merge lock CLI to be rejected: ${removedLock.stdout}`);

    const claimedA = runtime.cards.claimCard(cardA.id)!;
    await runtime.runWorkerCard(claimedA);
    assert(capturedCaptainZoomText.includes(`${captainId}+1|user: ${exactCaptainPhrase}`), `Worker captain_zoom did not receive verbatim captain text: ${capturedCaptainZoomText}`);
    assert(dispatchBrowse.includes(`Dispatch anchor: #${captainId}\n`), `Worker browse did not show the captain dispatch anchor: ${dispatchBrowse}`);
    console.log(`  Dispatch after First Mate reply #${captainId + 1}: worker zoom and Dispatch anchor both point to captain #${captainId}`);
    const readyA = runtime.cards.get(cardA.id)!;
    assert(readyA.state === "held" && readyA.holder === "firstmate" && readyA.workerStatus === "ready-to-merge" && readyA.prUrl === "https://github.com/1yian/fleet-v4/pull/999", `Expected ready-to-merge hold for firstmate: ${JSON.stringify(readyA)}`);
    assert(runtime.cards.get(depCard.id)?.state === "waiting", "Dependent card must remain waiting until mate approves merge");
    const readyWake = runtime.cards.dequeueWakes("firstmate");
    assert(Boolean(readyWake?.terminal && readyWake.notes.some((n) => n.includes(expectedCardLabel(cardA.id)) && n.includes("ready-to-merge"))), `Expected terminal ready-to-merge wake for firstmate: ${JSON.stringify(readyWake)}`);
    if (readyWake) runtime.cards.ackWakes("firstmate", readyWake.batchId, readyWake.notes);
    const opTok = runtime.getOperatorToken();
    const approveRes = await runtime.executeAxi(opTok, ["card", "return", cardA.id, "--approve", "--summary", "Approved - rebase and merge"]);
    assert(approveRes.exitCode === 0 && runtime.cards.get(cardA.id)?.state === "queued" && runtime.cards.get(cardA.id)?.workerStatus === null, `Expected mate approval to re-queue ready-to-merge card: ${approveRes.stdout}`);
    await runtime.runWorkerCard(runtime.cards.claimCard(cardA.id)!);
    assert(runtime.cards.get(cardA.id)?.state === "done" && runtime.cards.get(cardA.id)?.workerStatus === null, `Expected worker merged report to close cardA, got ${runtime.cards.get(cardA.id)?.state}`);
    assert(runtime.cards.get(depCard.id)?.state === "queued", `Expected dependent card to unlock on merged report, got ${runtime.cards.get(depCard.id)?.state}`);
    runtime.cards.cancelCard(depCard.id, "Cleanup", "captain");

    runtime.cards.enqueueSystemWake("firstmate", "routine.noise", "Routine noise ping that can be ignored", {}, { terminal: false });
    await runtime["tick"]();
    await until(() => events.some((e) => e.type === "wake.screened_ignored"), "Jev wake screening ignore event");
    const staleCard = runtime.cards.create({ mate: "firstmate", title: "Forgotten held card", body: "Should be resurfaced by Jev stale sweep", state: "held", holder: "firstmate", createdBy: "captain" });
    for (let b = runtime.cards.dequeueWakes("firstmate"); b; b = runtime.cards.dequeueWakes("firstmate")) runtime.cards.ackWakes("firstmate", b.batchId);
    await Bun.sleep(20);
    const resurfaced = await runtime.sweepStaleHeldCards(5);
    const resurfacedBatch = runtime.cards.dequeueWakes("firstmate");
    assert(resurfaced >= 1 && resurfacedBatch?.notes.some((n) => n.includes(expectedCardLabel(staleCard.id))), `Expected Jev stale sweep to resurface held card (resurfaced=${resurfaced})`);
    assert((await runtime.sweepStaleHeldCards(5)) === 0, "Pending stale wake should not double-enqueue");
    if (resurfacedBatch) runtime.cards.ackWakes("firstmate", resurfacedBatch.batchId, resurfacedBatch.notes);
    runtime.cards.cancelCard(staleCard.id, "Cleanup", "captain");

    const quietCard = runtime.cards.create({ mate: "firstmate", title: "Quiet progress source", body: "Emits routine progress notes", createdBy: "captain" });
    for (let b = runtime.cards.dequeueWakes("firstmate"); b; b = runtime.cards.dequeueWakes("firstmate")) runtime.cards.ackWakes("firstmate", b.batchId);
    const quietNotes = Array.from({ length: 22 }, (_, i) => `Quiet progress ${String(i).padStart(2, "0")}`);
    for (const note of quietNotes) runtime.cards.addEntry(quietCard.id, { by: "worker", kind: "status", text: note }, { mate: "firstmate", note, quiet: true });
    runtime.cards.enqueueSystemWake("firstmate", "routine.trigger", "Ordinary trigger behind quiet progress", {}, { terminal: true });
    const mixedBatch = runtime.cards.dequeueWakes("firstmate");
    assert(JSON.stringify(mixedBatch?.notes) === JSON.stringify([...quietNotes.slice(0, 19), "Ordinary trigger behind quiet progress"]), `A quiet prefix must not block the oldest ordinary wake, and notes stay in sequence order: ${JSON.stringify(mixedBatch?.notes)}`);
    runtime.cards.ackWakes("firstmate", mixedBatch!.batchId);
    runtime.cards.enqueueSystemWake("firstmate", "routine.trigger.drain", "Drain trigger", {}, { terminal: true });
    const drainBatch = runtime.cards.dequeueWakes("firstmate");
    assert(JSON.stringify(drainBatch?.notes) === JSON.stringify([...quietNotes.slice(19), "Drain trigger"]), "Remaining quiet notes ride along with the next ordinary wake");
    runtime.cards.ackWakes("firstmate", drainBatch!.batchId);
    runtime.cards.cancelCard(quietCard.id, "Cleanup", "captain");

    const dispatch = await runtime.executeAxi(opTok, ["card", "create", "--dispatch", "--title", "Dispatch proof", "--body", "Verify dispatch output"]);
    assert(dispatch.exitCode === 0 && dispatch.stdout.includes("status: dispatched") && dispatch.stdout.includes("Dispatch proof"), "Expected CLI dispatch confirmation");

    const blockCard = runtime.cards.create({ mate: "firstmate", project: repo.id, title: "Blocked worker resume test", body: "Verify return resumes worker" });
    await runtime.runWorkerCard(runtime.cards.claimCard(blockCard.id)!);
    const heldBlock = runtime.cards.get(blockCard.id)!;
    assert(heldBlock.state === "held" && heldBlock.holder === "firstmate" && Boolean(heldBlock.conversationId), `Expected blocked card held by firstmate: ${JSON.stringify(heldBlock)}`);
    const origConvId = heldBlock.conversationId, origWorktree = heldBlock.worktreePath;
    runtime.cards.hold(blockCard.id, "captain", { by: "firstmate", reason: "Which branch has the deploy helper?" });
    renameSync(archiveLog, `${archiveLog}.bak`);
    mkdirSync(archiveLog);
    assert((await post(`/api/cards/${blockCard.id}/resolve`, { promptId: runtime.cards.get(blockCard.id)?.cardUi?.promptId, reply: cardAnswer })).ok, "Captain card reply failed during archive outage");
    await until(() => runtime.getChatHistory("firstmate").some((m) => chatCopyText(m) === answerAck), "First Mate card answer acknowledgement");
    const answerId = runtime.optchat.latestId("firstmate") - 1;
    assert(runtime.optchat.zoom("firstmate", answerId + 1, 1) === `${answerId + 1}+1|talk: ${answerAck}`, "First Mate acknowledgement must follow the archived answer");
    assert((await post("/api/chats/firstmate/messages", { text: unrelatedMessage })).ok, "Unrelated captain request failed");
    await until(() => runtime.getChatHistory("firstmate").some((m) => chatCopyText(m) === unrelatedAck), "First Mate acknowledgement of unrelated request");
    const unrelatedId = runtime.optchat.latestId("firstmate") - 1;
    assert(unrelatedId > answerId && runtime.optchat.zoom("firstmate", unrelatedId, 1) === `${unrelatedId}+1|user: ${unrelatedMessage}`, "Expected a newer unrelated captain entry in the archive");
    const retRes = await runtime.executeAxi(opTok, ["card", "return", blockCard.id, "--summary", "Copied deploy files to /tmp/deploy-helper; continue."]);
    assert(retRes.exitCode === 0 && runtime.cards.get(blockCard.id)?.state === "queued" && runtime.cards.get(blockCard.id)?.holder === "worker", `Expected fleet card return to re-queue worker card: ${retRes.stdout}`);
    const returnNote = runtime.cards.listEntries(blockCard.id).at(-1)?.text;
    assert(returnNote === `[Captain chat anchor: #${answerId}]\nCopied deploy files to /tmp/deploy-helper; continue.`, `Expected return guidance to point at the card answer: ${returnNote}`);
    const resumedClaim = runtime.cards.claimCard(blockCard.id)!;
    runtime.cards.suspendWorker(blockCard.id, resumedClaim.epoch);
    await runtime.runWorkerCard(resumedClaim);
    const resumedBlock = runtime.cards.get(blockCard.id)!;
    assert(resumedBlock.state === "held" && resumedBlock.holder === "firstmate" && resumedBlock.conversationId === origConvId && resumedBlock.worktreePath === origWorktree && resumedPrompt.includes("Worker suspended by daemon shutdown."), `Worker did not resume in place and park again: state=${resumedBlock.state} conv=${resumedBlock.conversationId}/${origConvId}`);
    assert(resumedPrompt.includes(`call captain_zoom(${answerId}, 1) before acting`) && !resumedPrompt.includes(cardAnswer), `Shutdown resume must point to the exact answer without replaying it: ${resumedPrompt}`);
    assert(resumedZoom.includes(`${answerId}+1|user: From card ${expectedCardLabel(blockCard.id)} · ${blockCard.title}\n${cardAnswer}`), `Resumed worker did not receive the exact captain answer: ${resumedZoom}`);
    console.log(`  Return after unrelated captain message #${unrelatedId}: worker zoom still points to card answer #${answerId}`);

    assert((await post(`/api/cards/${blockCard.id}/reply`, { text: ordinaryReply })).ok, "Ordinary card reply failed");
    await until(() => runtime.getChatHistory("firstmate").some((m) => chatCopyText(m) === ordinaryAck), "First Mate ordinary reply acknowledgement");
    const ordinaryId = runtime.optchat.latestId("firstmate") - 1;
    const digestAcks = runtime.getChatHistory("firstmate").filter((m) => chatCopyText(m) === unrelatedAck).length;
    assert((await post("/api/chats/firstmate/messages", { text: unrelatedMessage })).ok, "Second unrelated captain request failed");
    await until(() => runtime.getChatHistory("firstmate").filter((m) => chatCopyText(m) === unrelatedAck).length > digestAcks, "Second unrelated request acknowledgement");
    resumedZoom = "";
    assert((await runtime.executeAxi(opTok, ["card", "return", blockCard.id, "--summary", "Try the backup helper."])).exitCode === 0, "Return after ordinary reply failed");
    await runtime.runWorkerCard(runtime.cards.claimCard(blockCard.id)!);
    assert(resumedZoom.includes(`${ordinaryId}+1|user: From card ${expectedCardLabel(blockCard.id)} · ${blockCard.title}\n${ordinaryReply}`), `Ordinary reply was not the worker's exact zoom target: ${resumedZoom}`);
    assert(runtime.cards.get(blockCard.id)?.state === "held", "Worker did not park on its follow-up question");

    assert((await runtime.executeAxi(opTok, ["card", "return", blockCard.id, "--summary", "Check the deploy helper again."])).exitCode === 0, "Return before queued reply failed");
    assert(runtime.cards.get(blockCard.id)?.state === "queued" && runtime.cards.get(blockCard.id)?.holder === "worker", "Expected the card to be queued with the worker before replying");
    assert((await post(`/api/cards/${blockCard.id}/reply`, { text: queuedReply })).ok, "Queued card reply failed");
    const queuedId = runtime.optchat.latestId("firstmate");
    assert(runtime.optchat.zoom("firstmate", queuedId, 1) === `${queuedId}+1|user: From card ${expectedCardLabel(blockCard.id)} · ${blockCard.title}\n${queuedReply}`, "Queued reply was not archived verbatim");
    assert(!runtime.getChatHistory("firstmate").some((m) => chatCopyText(m) === queuedReply), "Queued reply should not be projected into First Mate chat");
    assert((await post("/api/chats/firstmate/messages", { text: unrelatedMessage })).ok, "Unrelated request after queued reply failed");
    await until(() => runtime.getChatHistory("firstmate").filter((m) => chatCopyText(m) === unrelatedAck).length === digestAcks + 2, "Unrelated request acknowledgement after queued reply");
    const missingConvId = String(Number.MAX_SAFE_INTEGER);
    runtime.cards.updateExecution(blockCard.id, { conversationId: missingConvId });
    resumedPrompt = resumedZoom = "";
    await runtime.runWorkerCard(runtime.cards.claimCard(blockCard.id)!);
    const rebuilt = runtime.cards.get(blockCard.id);
    assert(rebuilt?.state === "held" && rebuilt.conversationId && rebuilt.conversationId !== missingConvId && rebuilt.worktreePath === origWorktree, "Expected a new conversation on the same worktree after using the queued reply");
    assert(resumedPrompt.includes("Last transcript update: Check the deploy helper again.") && !resumedPrompt.includes(queuedReply), `Rebuilt worker prompt must keep mate guidance without replaying the reply: ${resumedPrompt}`);
    assert(resumedZoom.includes(`${queuedId}+1|user: From card ${expectedCardLabel(blockCard.id)} · ${blockCard.title}\n${queuedReply}`), `Queued reply was not the rebuilt worker's exact zoom target: ${resumedZoom}`);

    assert((await runtime.executeAxi(opTok, ["card", "return", blockCard.id, "--summary", "Check the final helper."])).exitCode === 0, "Return before claimed reply failed");
    const claimed = runtime.cards.claimCard(blockCard.id)!;
    assert(claimed.state === "running" && claimed.holder === "worker", "Expected a claimed worker handoff before replying");
    assert((await post(`/api/cards/${blockCard.id}/reply`, { text: claimedReply })).ok, "Claimed card reply failed");
    const claimedEntry = runtime.cards.listEntries(blockCard.id).find((entry) => entry.text === claimedReply);
    const claimedId = claimedEntry?.meta?.answerAnchor;
    assert(typeof claimedId === "number" && runtime.optchat.zoom("firstmate", claimedId, 1) === `${claimedId}+1|user: From card ${expectedCardLabel(blockCard.id)} · ${blockCard.title}\n${claimedReply}`, "Claimed reply was not bound to its verbatim archive entry");
    assert((await post("/api/chats/firstmate/messages", { text: unrelatedMessage })).ok, "Unrelated request after claimed reply failed");
    await until(() => runtime.getChatHistory("firstmate").filter((m) => chatCopyText(m) === unrelatedAck).length === digestAcks + 3, "Unrelated request acknowledgement after claimed reply");
    resumedZoom = "";
    assert(runtime.cards.renewLease(blockCard.id, -1_000) && runtime.reapExpiredLeases() === 1 && runtime.cards.get(blockCard.id)?.state === "queued", "First expired attempt should requeue the handoff");
    await runtime.runWorkerCard(runtime.cards.claimCard(blockCard.id)!);
    assert(resumedZoom.includes(`${claimedId}+1|user: From card ${expectedCardLabel(blockCard.id)} · ${blockCard.title}\n${claimedReply}`), `Claimed reply was not the exact zoom target after retry: ${resumedZoom}`);
    assert(!runtime.getChatHistory("firstmate").some((m) => chatCopyText(m) === claimedReply), "Claimed reply should not be projected into First Mate chat");

    assert((await runtime.executeAxi(opTok, ["card", "return", blockCard.id, "--summary", "Try the preview helper."])).exitCode === 0, "Return before lease exhaustion failed");
    assert((await post(`/api/cards/${blockCard.id}/reply`, { text: expiringReply })).ok, "Reply before lease exhaustion failed");
    const expiringId = runtime.optchat.latestId("firstmate");
    assert(runtime.optchat.zoom("firstmate", expiringId, 1) === `${expiringId}+1|user: From card ${expectedCardLabel(blockCard.id)} · ${blockCard.title}\n${expiringReply}`, "Reply before lease exhaustion was not archived");
    for (const expectedState of ["queued", "queued", "held"]) {
      assert(runtime.cards.claimCard(blockCard.id, -1_000) && runtime.reapExpiredLeases() === 1 && runtime.cards.get(blockCard.id)?.state === expectedState, `Expired lease should move the card to ${expectedState}`);
    }
    assert((await post("/api/chats/firstmate/messages", { text: postHoldCorrection })).ok, "Correction after lease exhaustion failed");
    await until(() => runtime.getChatHistory("firstmate").some((m) => chatCopyText(m) === postHoldAck), "First Mate acknowledgement of correction after lease exhaustion");
    const postHoldId = runtime.optchat.latestId("firstmate") - 1;
    const afterHoldSummary = "Check the stable helper.";
    assert((await runtime.executeAxi(opTok, ["card", "return", blockCard.id, "--summary", afterHoldSummary])).exitCode === 0, "Return after terminal lease hold failed");
    assert(runtime.cards.listEntries(blockCard.id).at(-1)?.text === `[Captain chat anchor: #${postHoldId}]\n${afterHoldSummary}`, "Return after terminal lease hold should point to the new captain correction");
    resumedZoom = "";
    await runtime.runWorkerCard(runtime.cards.claimCard(blockCard.id)!);
    assert(resumedZoom.includes(`${postHoldId}+1|user: ${postHoldCorrection}`), `Worker zoomed a spent answer after terminal lease hold: ${resumedZoom}`);
    console.log(`  Retry kept claimed reply #${claimedId}; terminal lease hold retired reply #${expiringId} in favor of correction #${postHoldId}`);

    assert((await runtime.executeAxi(opTok, ["card", "return", blockCard.id, "--summary", "Run the smoke check now."])).exitCode === 0, "Independent return failed");
    assert(runtime.cards.get(blockCard.id)?.state === "queued", "Expected the card to wait for claim before correcting the instruction");
    assert((await post("/api/chats/firstmate/messages", { text: laterInstruction })).ok, "New captain instruction failed");
    await until(() => runtime.getChatHistory("firstmate").some((m) => chatCopyText(m) === laterAck), "New captain instruction acknowledgement");
    const laterId = runtime.optchat.latestId("firstmate") - 1;
    resumedZoom = "";
    await runtime.runWorkerCard(runtime.cards.claimCard(blockCard.id)!);
    assert(resumedZoom.includes(`${laterId}+1|user: ${laterInstruction}`), `Independent return did not follow the captain correction sent after return: ${resumedZoom}`);
    assert(runtime.cards.get(blockCard.id)?.state === "done", "Worker did not finish after the independent return");
    console.log(`  Held reply #${ordinaryId}, queued reply #${queuedId}, and claimed reply #${claimedId} are used once; independent return reads captain correction #${laterId}`);

    const directCard = await runtime.dispatchCard({ project: repo.id, title: "Direct answer resume test", body: "Verify return resumes worker" });
    await runtime.runWorkerCard(runtime.cards.claimCard(directCard.id)!);
    runtime.cards.hold(directCard.id, "captain", { by: "firstmate", reason: "Which branch has the rollback script?" });
    assert((await post(`/api/cards/${directCard.id}/resolve`, { promptId: runtime.cards.get(directCard.id)?.cardUi?.promptId, reply: directAnswer })).ok, "Captain card reply for direct resume failed");
    await until(() => runtime.getChatHistory("firstmate").some((m) => chatCopyText(m) === directAck), "First Mate direct answer acknowledgement");
    const directAnswerId = runtime.optchat.latestId("firstmate") - 1;
    assert(runtime.cards.get(directCard.id)?.state === "held" && runtime.cards.get(directCard.id)?.holder === "firstmate" && directZoom === "", "Answer must not resume an existing worker conversation");
    const routed = await runtime.executeAxi(opTok, ["card", "return", directCard.id, "--summary", "Continue with the release rollback script."]);
    assert(routed.exitCode === 0, routed.stdout);
    await runtime.runWorkerCard(runtime.cards.claimCard(directCard.id)!);
    assert(runtime.cards.get(directCard.id)?.state === "held" && runtime.cards.listEntries(directCard.id).some((e) => e.text === "Read the release answer" && readReport(e)?.status === "done"), "Worker completes only after explicit return");
    const publicAnswerEntries = runtime.cards.listEntries(directCard.id, false).filter((entry) => entry.by === "captain");
    assert(publicAnswerEntries.length === 1 && publicAnswerEntries[0]?.kind === "decision" && publicAnswerEntries[0].text === directAnswer, `Expected one public captain decision: ${JSON.stringify(publicAnswerEntries)}`);
    assert(directZoom.includes(`${directAnswerId}+1|user: From card ${expectedCardLabel(directCard.id)} · ${directCard.title}\n${directAnswer}`), `Explicit return did not give the worker the exact card answer: ${directZoom}`);
    console.log(`  Explicit return: worker zoom points to captain's card answer #${directAnswerId}, not the acknowledgement`);

    const queuedLegacy = runtime.cards.create({ mate: "firstmate", project: repo.id, title: queuedLegacyTitle, body: "Deploy in the region selected by the captain." });
    runtime.cards.addEntry(queuedLegacy.id, { by: "captain", kind: "decision", text: queuedLegacyAnswer, meta: { answerSourceEntryId: "legacy-rollout-answer", answerAnchor: directAnswerId } }, null);
    await runtime.runWorkerCard(runtime.cards.claimCard(queuedLegacy.id)!);
    assert(queuedLegacyPrompt.includes(queuedLegacyAnswer), `An already-routed legacy answer must reach the newly claimed worker: ${queuedLegacyPrompt}`);

    const legacyCard = runtime.cards.create({ mate: "firstmate", project: repo.id, title: "Legacy dispatch anchor", body: "Verify captain_zoom and ready-to-merge", captainMsgId: captainId + 1 });
    capturedCaptainZoomText = "";
    dispatchBrowse = "";
    await runtime.runWorkerCard(runtime.cards.claimCard(legacyCard.id)!);
    assert(capturedCaptainZoomText.includes(`${captainId}+1|user: ${exactCaptainPhrase}`), `Legacy dispatch prompt did not point to the preceding captain message: ${capturedCaptainZoomText}`);
    assert(dispatchBrowse.includes(`Dispatch anchor: #${captainId}\n`), `Legacy browse did not show the corrected dispatch anchor: ${dispatchBrowse}`);
    assert(runtime.cards.get(legacyCard.id)?.captainMsgId === captainId + 1, "Reading the legacy dispatch anchor must not rewrite it");
    runtime.cards.cancelCard(legacyCard.id, "Cleanup", "captain");

    const exportPlan = 'root = Col([RadioGroup($f, ["csv", "pdf"], "File type", "pills"), Markdown($f == "pdf" ? "Send a print-ready document for card c-42" : "Export editable rows"), Table(["Option", "Trade-off", "Evidence"], [["CSV", "Keeps editable cells", "Benchmark 12ms"], ["PDF", "Drops cell formulas", "bench/export-pdf-48ms.txt"]]), Image("/api/attachments/review/bench.png", "Benchmark chart"), Button("Build", @ToAssistant("Build my export"))])\n$f = "csv"';
    for (const route of ["dispatch", "return"]) {
      const start = route === "dispatch" ? ["--ask", "--openui", exportPlan] : ["--dispatch", "--body", "Investigate export formats first."];
      const created = await runtime.executeAxi(opTok, ["card", "create", "--project", repo.id, "--title", "Export orders", ...start]);
      assert(created.exitCode === 0, created.stdout);
      const result = decodeToon(created.stdout);
      assert(result && typeof result === "object" && "card" in result && typeof result.card === "string" && result.card, created.stdout);
      assert(/^#\d+$/u.test(result.card), created.stdout);
      const id = `c-${result.card.slice(1)}`;
      if (route === "return") {
        await runtime.runWorkerCard(runtime.cards.claimCard(id)!);
        const report = await runtime.executeAxi(opTok, ["card", "get", id, "--full"]);
        assert(report.stdout.includes("needs-decision") && report.stdout.includes("**Files:** app.txt") && report.stdout.includes("PDF drops cell formulas") && report.stdout.includes("bench/export-pdf-48ms.txt"), report.stdout);
        const ask = await runtime.executeAxi(opTok, ["card", "ask", id, "--openui", exportPlan]);
        assert(ask.exitCode === 0, ask.stdout);
      }
      const plan = runtime.cards.get(id)!;
      assert((await post(`/api/cards/${id}/resolve`, { promptId: plan.cardUi?.promptId, reply: "Build my export", uiState: { $f: "pdf" } })).ok, "Captain could not approve export plan");
      const brief = "Use the approved export format. Continue from card c-43.";
      const build = await runtime.executeAxi(opTok, route === "dispatch" ? ["card", "dispatch", id, "--body", brief] : ["card", "return", id, "--build-plan", "--summary", brief]);
      assert(build.exitCode === 0, build.stdout);
      const update = await runtime.executeAxi(opTok, ["card", "update", id, "--openui", 'root = Title("Later review")']);
      assert(update.exitCode === 0, update.stdout);
      exportPrompt = "";
      await runtime.runWorkerCard(runtime.cards.claimCard(id)!);
      assert(exportPrompt.includes("File type") && exportPrompt.includes("Send a print-ready document for card #42") && exportPrompt.includes("Continue from card #43.") && exportPrompt.includes('"$f":"pdf"'), `Missing approved plan on ${route}: ${exportPrompt}`);
      assert(exportPrompt.includes("PDF | Drops cell formulas | bench/export-pdf-48ms.txt") && exportPrompt.includes("/api/attachments/review/bench.png"), `Missing trade-off row or evidence reference on ${route}: ${exportPrompt}`);
      assert(!/Export editable rows|Later review|RadioGroup\(/u.test(exportPrompt), `Expected only the approved, evaluated plan on ${route}: ${exportPrompt}`);
      const built = runtime.cards.get(id)!;
      assert(built.state === "held" && built.holder === "firstmate", `Expected the worker report to hold the card for First Mate on ${route}: ${built.state}/${built.holder}`);
      exportPrompt = "";
      const followUp = await runtime.executeAxi(opTok, ["card", "return", id, "--summary", "Add a retry."]);
      assert(followUp.exitCode === 0, followUp.stdout);
      await runtime.runWorkerCard(runtime.cards.claimCard(id)!);
      assert(exportPrompt.includes("Add a retry.") && !/Approved plan|Later review|Drops cell formulas/u.test(exportPrompt), `Ordinary return must not replay a plan on ${route}: ${exportPrompt}`);
      const reviewPlan = 'root = Col([RadioGroup($r, ["three", "five"], "Retry limit", "pills"), Button("Decide", @ToAssistant("Decide review"))])\n$r = "three"';
      const reviewAsk = await runtime.executeAxi(opTok, ["card", "ask", id, "--openui", reviewPlan]);
      assert(reviewAsk.exitCode === 0, reviewAsk.stdout);
      const review = runtime.cards.get(id)!;
      assert((await post(`/api/cards/${id}/resolve`, { promptId: review.cardUi?.promptId, reply: "Decide review", uiState: { $r: "five" } })).ok, "Captain could not answer the review question");
      exportPrompt = "";
      const reviewReturn = await runtime.executeAxi(opTok, ["card", "return", id, "--summary", "Apply the fix."]);
      assert(reviewReturn.exitCode === 0, reviewReturn.stdout);
      await runtime.runWorkerCard(runtime.cards.claimCard(id)!);
      assert(exportPrompt.includes("Apply the fix.") && !/Approved plan|Retry limit|Later review|Drops cell formulas/u.test(exportPrompt), `A review return must not replay or replace the build plan on ${route}: ${exportPrompt}`);
      const locked = runtime.cards.get(id)!.plan;
      assert(locked?.uiState["$f"] === "pdf" && locked.openui === exportPlan && !locked.pending, `Review decision or later visual must not replace the approved plan on ${route}`);
      if (route === "return") assert(built.conversationId === plan.conversationId && built.worktreePath === plan.worktreePath, "Plan approval must resume the investigating worker");
      console.log(`  Plan ${route}: worker received the selected print-ready label and PDF state, not the default or later review`);
    }

    const badCharter = await fetch(`${jarvisUrl}/api/charters/nonexistent`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: "nope" }) });
    assert(badCharter.status === 404, `Expected 404 for unknown charter PUT, got ${badCharter.status}`);
    const putDreamer = await fetch(`${jarvisUrl}/api/charters/dreamer`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: dreamerCharterText }) });
    assert(putDreamer.status === 200, `Failed to save dreamer charter: ${putDreamer.status}`);
    const getDreamer = (await (await fetch(`${jarvisUrl}/api/charters/dreamer`)).json()) as { charter: string };
    assert(getDreamer.charter === dreamerCharterText, `Unexpected dreamer charter: ${getDreamer.charter}`);
    const dreamCard = runtime.cards.create({ mate: "firstmate", title: "Follow up on card c-42", body: "Verify the export", state: "held", holder: "firstmate" });
    dreamerRun = 1;
    await runtime.runProactiveDreamer("heartbeat");
    assert(dreamerCardText.includes("Follow up on card #42") && runtime.cards.get(dreamCard.id)?.title === "Follow up on card c-42", "Dreamer sees the displayed label without rewriting the card");
    assert(dreamerSawCharter, "Dreamer must receive custom charter in system prompt");
    assert(dreamerCaptainZoom.includes(exactCaptainPhrase), `Dreamer captain_zoom did not receive verbatim captain text: ${dreamerCaptainZoom}`);
    assert(runtime.optchat.latestId("dreamer") >= 0, "Dreamer run must append checkpoint to dreamer OptChat");
    dreamerRun = 2;
    await runtime.runProactiveDreamer("heartbeat");
    assert(dreamerHistoryInSys, "Dreamer must receive its folded OptChat <history> on subsequent runs");
    assert(dreamerSelfZoom.includes("alpha-99"), `Dreamer zoom(0, 1) did not return Run 1 checkpoint verbatim: ${dreamerSelfZoom}`);
    await runtime.dreamMate("firstmate");
    assert(synthesisSawCharter, "Memory synthesis must receive Dreamer custom instructions");

    console.log("PASS: Real OptChat folding/zoom, captain_zoom + auto-stamped anchors, Dreamer zoom/captain_zoom/charter, ready-to-merge mate approval + in-review/merged, Jev wake/stale screening & CLI dispatch.");
  } finally { server.stop(true); await runtime.stop(); runtime.cards.close(); }
}

async function screenshotWithFixturePaths(page: CdpPage, name: string) {
  await page.eval(`(() => {
    const root = ${JSON.stringify(E2E_ROOT)}, changes = [];
    const replace = (v) => (v && v.includes(root) ? v.split(root).join('~/.fleet-v4') : v);
    const mask = (el, k) => { const orig = el[k], m = replace(orig); if (m === orig) return; el[k] = m; changes.push(() => { if (el[k] === m) el[k] = orig; }); };
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n; (n = walker.nextNode()); ) mask(n, 'nodeValue');
    for (const input of document.querySelectorAll('input')) { const v = replace(input.value); if (v === input.value) continue; const p = input.cloneNode(); p.value = v; input.replaceWith(p); changes.push(() => p.replaceWith(input)); }
    window.__restoreMaskedPaths = () => { for (const fn of changes.reverse()) fn(); delete window.__restoreMaskedPaths; };
  })()`);
  try { await page.screenshot(join(SHOTS_DIR, name)); } finally { await page.eval("window.__restoreMaskedPaths?.()"); }
}

async function apiJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${baseUrl}${path}`, { ...init, headers: { "Content-Type": "application/json", ...init?.headers } });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text}`);
  return JSON.parse(text) as T;
}

async function launchFastFixture(webBuilt: boolean) {
  const home = join(E2E_ROOT, "fixture-home"), bin = join(home, "bin");
  mkdirSync(join(home, ".ssh"), { recursive: true });
  installReviewFixture(bin);
  writeFileSync(join(home, ".profile"), 'export PATH="$HOME/bin:$PATH"\n');
  writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Fleet E2E\n\temail = e2e@example.invalid\n");
  writeFileSync(join(home, ".ssh", "config"), "Host test-vm\n  HostName test-vm.example.invalid\n");
  writeFileSync(join(bin, "tailscale"), `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify({ Peer: { demo: { HostName: "build-box", OS: "linux", Online: true, TailscaleIPs: ["192.0.2.10"] } } })}'\n`, { mode: 0o755 });
  const proc = Bun.spawn(aggregateCommand(process.argv.slice(2), webBuilt), {
    cwd: REPO_ROOT, stdout: "inherit", stderr: "inherit",
    env: { HOME: home, ...(process.argv.some((a) => a.endsWith("-only")) ? {} : { CHROME_PATH: findChromeBinary() }), PATH: `${bin}:${process.env["PATH"] ?? "/usr/bin:/bin"}`, TMPDIR: E2E_ROOT, GIT_CONFIG_GLOBAL: join(home, ".gitconfig"), GIT_CONFIG_NOSYSTEM: "1", FLEET_E2E_FIXTURE_CHILD: "1", FLEET_E2E_SHOTS: SHOTS ? "1" : "0" },
  });
  const code = await proc.exited;
  if (code !== 0) process.exitCode = code;
}

async function run(webBuilt: boolean) {
  if (SHOTS) { mkdirSync(SHOTS_DIR, { recursive: true }); console.log(`Screenshots: ${SHOTS_DIR}`); }
  console.log(`[1/6] Booting demo repo, Fleet v4 server & Chrome (${LIVE ? "live" : "fast"}${SHOTS ? "+shots" : ""})...`);
  const [build] = await Promise.all([webBuilt ? undefined : runCmd(["bun", "run", "build:web"], REPO_ROOT), setupDemoRepo()]);
  if (build) assert(build.exitCode === 0, `Web build failed (${build.exitCode}):\n${build.stdout}${build.stderr}`);

  const piTiersPath = join(E2E_ROOT, "pi-tiers.json");
  const initialPiTiers = {
    cooldowns: { rateLimitSeconds: 120, serverErrorSeconds: 15, usageLimitSeconds: 3600, authSeconds: 3600 },
    accounts: { claude: ["anthropic"] },
    tiers: {
      compact: { description: "OptChat compactor.", chain: ["openai-codex/gpt-6.1-terra:low", "openai-codex/gpt-5.6-terra:low", "anthropic/claude-haiku-4-5:low"] },
      "nm-default": { description: "no-mistakes pipeline duties.", chain: ["claude/claude-sonnet-5-5:medium"] },
      reviewer: { description: "no-mistakes reviewer: a different lab than the Claude-heavy implementers.", chain: ["openai-codex/gpt-6.2-sol:low", "claude/claude-opus-5-5:low"] },
    },
    rules: [
      {
        name: "cnp",
        allowProviders: ["vertex-claude", "google-vertex"],
        match: { cwdPrefix: ["~/cnp"], gitRemote: "github\\.com[:/]centerpoint-energy/" },
        tiers: { reviewer: ["google-vertex/gemini-4-argon:high", "vertex-claude/claude-opus-5-5:medium"] },
      },
    ],
    override: "^Model override:\\s*(\\S+)(?:\\s+(\\S+))?",
  };
  if (!LIVE) {
    writeFileSync(piTiersPath, `${JSON.stringify(initialPiTiers, null, 2)}\n`);
    new ConfigStore(E2E_HOME).update({ piTiersPath });
  }
  let multiplyWorkerPrompt = "";
  const skillDir = skillsFor("worker").find((s) => s.name === "principles")!.dir;
  const runtime = await createFleetInstance({
    fleetHome: E2E_HOME, peerDiscovery: LIVE ? undefined : () => FAST_E2E_PEERS, startScheduler: false, pollIntervalMs: 40, wakeCoalesceMs: 10, minWakeGapMs: 10,
    beforeStart: LIVE ? undefined : (inst) => {
      installFauxE2eProviders(inst.router.models, {
        workerCommit,
        scenario: (user, _tools, ctx) => { if (isMultiplyTask(user)) multiplyWorkerPrompt = ctx.systemText; return undefined; },
      });
    },
  });
  const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0, webDistDir: resolve(REPO_ROOT, "web", "dist") });
  baseUrl = `http://127.0.0.1:${server.port}`;
  const pagePromise = CdpPage.launch({ userDataDir: join(E2E_ROOT, "chrome-profile"), captureShots: SHOTS });
  let browserPage: CdpPage | null = null, pageClosePromise: Promise<void> | null = null;
  const cardRow = (id: string) => `[data-card-id="${id}"]`, cardButton = (row: string) => `${row} > div > button:first-child`;

  try {
    await runtime.start();
    const secretPlain = "sk-fleet-e2e-SUPERSECRET-99887766", secretB64 = Buffer.from(secretPlain).toString("base64");
    const multiplyTask = { title: "Add multiply helper with test", body: "In src/math.ts, add `export function multiply(a: number, b: number): number { return a * b; }`, add a bun test in src/math.test.ts, run `bun test`, commit, merge to main, and report merged." };
    const decisionCard = runtime.cards.create({
      mate: "firstmate", title: "Connect remote build machine?", body: "Detected build-box on Tailscale with 16 cores. Connect it as an SSH worker host?", state: "held", holder: "captain",
      cardUi: { summary: "build-box is online on Tailscale and has spare cores for heavy builds.", openui: 'root = Col([Markdown("Connect build-box and keep the laptop for iOS work."), Button("Connect build-box", @ToAssistant("Connect build-box")), Button("Stay local only", @ToAssistant("Stay local only"))])', uiState: {} },
    });
    const codemodePromise = (async () => {
      const cmReply = await runtime.sendChatMessage("firstmate", 'Call the codemode tool once with JS that runs `const r = await tools.bash({ command: "fleet card list" }); return { exitCode: r.exitCode, len: r.output.length };` and reply with the result.');
      assert((cmReply.tools ?? []).some((t) => t.name === "codemode" && t.status === "done") && cmReply.text.length > 0, "Expected Mate to execute codemode tool");
      console.log("   PASS: QuickJS codemode verified.");
    })();

    const repoReadyPromise = (async () => {
      const [repoRes, peersRes] = await Promise.all([
        apiJson<{ repo: { id: string; path: string; source: string }; freshlyCloned: boolean }>("/api/repos", { method: "POST", body: JSON.stringify({ id: "demo-app", name: "Demo App", source: E2E_REPO, baseBranch: "main", cowPaths: ["node_modules"], startupScript: `echo "RAW_CHECK=$DEMO_API_TOKEN"\necho "B64_CHECK=$(printf '%s' "$DEMO_API_TOKEN" | base64)"\necho "HYDRATED=ok" > .env.local`, cloneManaged: true }) }),
        apiJson<{ peers: Array<{ id: string; online: boolean }> }>("/api/hosts/discover"),
        apiJson("/api/secrets", { method: "POST", body: JSON.stringify({ scope: "demo-app", name: "DEMO_API_TOKEN", value: secretPlain }) }),
      ]);
      const managedPath = repoRes.repo.path;
      assert(repoRes.freshlyCloned && managedPath !== E2E_REPO && managedPath.includes("/repos/demo-app") && !existsSync(join(managedPath, "UNCOMMITTED_PERSONAL_FILE.txt")), `Managed clone check failed: ${managedPath}`);
      fixture.git(managedPath, "config", "user.name", "Fleet E2E"); fixture.git(managedPath, "config", "user.email", "e2e@example.invalid");
      const startupPromise = apiJson<{ result: { ok: boolean; scrubbedOutput: string; redactionCount: number } }>("/api/repos/demo-app/test-startup", { method: "POST" });
      if (!LIVE) assert(peersRes.peers.length === 2 && peersRes.peers.every((p) => p.online && ["build-box", "test-vm"].includes(p.id)), "Fast E2E discovery must use fixture peers");
      return { managedPath, peersCount: peersRes.peers.length, startupPromise };
    })();

    const repoAndWorkerPromise = (async () => {
      const { managedPath, peersCount, startupPromise } = await repoReadyPromise;
      const workerCardId = (await apiJson<{ card: { id: string } }>("/api/cards", { method: "POST", body: JSON.stringify({ project: "demo-app", ...multiplyTask }) })).card.id;
      let sawInReview = false;
      const workerDonePromise = new Promise<void>((resolveDone, rejectDone) => {
        const timer = setTimeout(() => { unsub(); rejectDone(new Error(`Worker timed out in state=${runtime.cards.get(workerCardId)?.state}`)); }, LIVE ? 180_000 : 15_000);
        const check = () => {
          const c = runtime.cards.get(workerCardId);
          if (!c) return;
          if (c.workerStatus === "in-review") sawInReview = true;
          if (c.state === "done") { clearTimeout(timer); unsub(); resolveDone(); }
        };
        const unsub = runtime.bus.subscribe(({ type, data }) => { if (type === "card.entry" && data.cardId === workerCardId && readReport(data.entry as Entry)?.status === "in-review") sawInReview = true; check(); });
        check();
      });
      const [startupRes] = await Promise.all([startupPromise, workerDonePromise]);
      if (!LIVE) {
        assert(multiplyWorkerPrompt && /<skills>\n([\s\S]*?)\n<\/skills>/u.exec(multiplyWorkerPrompt)?.[1]?.includes(`  ${skillDir}/SKILL.md`), "Worker prompt must list bundled principles skill");
        assert(sawInReview, "Expected worker to report in-review before merging");
      }
      assert(startupRes.result.ok && !startupRes.result.scrubbedOutput.includes(secretPlain) && !startupRes.result.scrubbedOutput.includes(secretB64) && startupRes.result.redactionCount >= 2, "Startup/scrubber check failed");
      const t0 = performance.now();
      const detailAfter = await apiJson<{ card: { state: string; conversationId: string | null }; entries: Array<{ text: string }> }>(`/api/cards/${workerCardId}/summary`);
      const summaryMs = performance.now() - t0;
      assert(summaryMs < 50 && detailAfter.entries.some((e) => e.text.includes("Provisioned worktree") && e.text.includes("CoW: node_modules")), `Summary/CoW failed (${summaryMs.toFixed(2)}ms)`);
      assert(detailAfter.card.state === "done" && detailAfter.card.conversationId, "Worker delivery state failed");
      assert(readFileSync(join(managedPath, "src", "math.ts"), "utf8").includes("multiply") && !readFileSync(join(E2E_REPO, "src", "math.ts"), "utf8").includes("multiply") && existsSync(join(E2E_REPO, "UNCOMMITTED_PERSONAL_FILE.txt")), "Managed clone / personal checkout isolation failed");
      console.log(`   PASS: Managed clone, scrubber (${startupRes.result.redactionCount} leaks), ${peersCount} peers & worker-owned delivery onto managed clone (${summaryMs.toFixed(2)}ms).`);
      return workerCardId;
    })();

    const dagAndInitiativesPromise = (async () => {
      const depA = runtime.cards.create({ mate: "firstmate", title: "OAuth token rotation", body: "Add refresh token rotation and revocation storage for OAuth login.", state: "held", holder: "firstmate" });
      const depB = runtime.cards.create({ mate: "firstmate", title: "OAuth session middleware", body: "Validate rotated OAuth access tokens on protected API routes.", state: "held", holder: "firstmate" });
      const joinCard = runtime.cards.create({ mate: "firstmate", title: "OAuth rollout verification", body: "Verify OAuth token rotation and session middleware end to end.", needs: [depA.id] });
      assert(joinCard.state === "waiting", "Join card should start waiting");
      const [addNeedRes, cycleRes] = await Promise.all([
        fetch(`${baseUrl}/api/cards/${encodeURIComponent(joinCard.id)}/needs`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ needs: [depB.id] }) }),
        fetch(`${baseUrl}/api/cards/${encodeURIComponent(depA.id)}/needs`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ needs: [joinCard.id] }) }),
      ]);
      assert(addNeedRes.ok && cycleRes.status === 400, "Needs/cycle check failed");
      const added = (await addNeedRes.json()) as { card: { needs: string[] } };
      assert(added.card.needs.includes(depA.id) && added.card.needs.includes(depB.id), "Needs merge failed");
      const soloCard = runtime.cards.create({ mate: "firstmate", title: "Update README badge", body: "Fix broken CI status badge link in README.", state: "held", holder: "firstmate" });
      const clusterRes = await apiJson<{ initiatives: Array<{ id: string; title: string }> }>("/api/dreamer/cluster", { method: "POST", body: "{}" });
      const oauthInit = clusterRes.initiatives.find((i) => i.title === "OAuth rollout") ?? clusterRes.initiatives[0];
      const groupedCount = oauthInit ? runtime.cards.list({ mate: "firstmate" }).filter((c) => c.initiativeId === oauthInit.id).length : 0;
      assert(oauthInit && groupedCount >= 2, "Dreaming must cluster OAuth cards");
      assert(runtime.cards.assignCardInitiative(joinCard.id, oauthInit.id)?.initiativeId === oauthInit.id, "Verification card must join the OAuth initiative");
      runtime.cards.closeCard(depA.id, "Rotation implemented", "firstmate");
      assert(runtime.cards.get(joinCard.id)?.state === "waiting", "Join card must stay waiting");
      runtime.cards.closeCard(depB.id, "Middleware implemented", "firstmate");
      assert(runtime.cards.get(joinCard.id)?.state === "held" && runtime.cards.get(joinCard.id)?.holder === "firstmate", "Join card must unlock");
      const cancelPrereq = runtime.cards.create({ mate: "firstmate", title: "Draft legacy migration", body: "Temporary prerequisite to test cancel wake.", state: "held", holder: "firstmate" });
      const cancelDep = runtime.cards.create({ mate: "firstmate", title: "Run legacy migration", body: "Depends on draft legacy migration.", needs: [cancelPrereq.id] });
      assert(cancelDep.state === "waiting" && runtime.cards.cancelCard(cancelPrereq.id, "Obsolete approach", "captain")?.impactedDependents.some((d) => d.id === cancelDep.id) && runtime.cards.get(cancelDep.id)?.state === "held", "Cancel wake failed");
      runtime.cards.cancelCard(cancelDep.id, "Cleanup", "captain"); runtime.cards.cancelCard(soloCard.id, "Cleanup", "captain");
      console.log(`   PASS: DAG, cycle guard, safe cancel & Dreaming Initiative "${oauthInit.title}" (${groupedCount} cards).`);
    })();

    const axiAndDreamerPromise = (async () => {
      assert(JSON.stringify([...runtime.getRegisteredTools("mate")].sort()) === JSON.stringify(["bash", "codemode", "date", "edit", "read", "web_fetch", "write", "yield", "zoom"]), `Unexpected Mate tools: ${runtime.getRegisteredTools("mate")}`);
      assert(JSON.stringify([...runtime.getRegisteredTools("worker")].sort()) === JSON.stringify(["bash", "captain_date", "captain_zoom", "codemode", "edit", "read", "web_fetch", "write"]), `Unexpected Worker tools: ${runtime.getRegisteredTools("worker")}`);
      assert(JSON.stringify([...runtime.getRegisteredTools("dreamer")].sort()) === JSON.stringify(["bash", "captain_date", "captain_zoom", "codemode", "date", "read", "web_fetch", "zoom"]), `Unexpected Dreamer tools: ${runtime.getRegisteredTools("dreamer")}`);
      const runShim = (role: "mate" | "worker" | "dreamer", bin: string, args: string[], token: string) => runCmd([join(runtime.configStore.shimsDir, role, bin), ...args], undefined, { ...process.env, FLEET_API_URL: baseUrl, FLEET_AXI_TOKEN: token, FLEET_HOME: E2E_HOME });
      const opTok = runtime.getOperatorToken(), axiWorkerCard = runtime.cards.create({ mate: "firstmate", title: "AXI worker scope check", body: "Verify worker AXI token isolation.", state: "running", holder: "worker", createdBy: "firstmate" });
      const workerTok = runtime.mintAxiToken({ role: "worker", cardId: axiWorkerCard.id, mateId: "firstmate", convId: "axi-test-conv", epoch: axiWorkerCard.epoch }), dreamerTok = runtime.mintAxiToken({ role: "dreamer", convId: "axi-dreamer-conv" });
      const [verMate, mateHome, badFlag, retiredUi, cardHelp, wHome, wModels, wUi, dHome, dMut, dreamRes] = await Promise.all([
        runShim("mate", "fleet", ["--version"], ""), runShim("mate", "fleet", [], opTok), runShim("mate", "fleet", ["card", "list", "--bogus"], opTok),
        runShim("mate", "fleet", ["ui"], opTok), runShim("mate", "fleet", ["card", "create", "--help"], opTok),
        runShim("worker", "fleet-worker", [], workerTok), runShim("mate", "fleet", ["models"], workerTok),
        runShim("worker", "fleet-worker", ["ui", "--openui", 'root = Col([Metrics([Metric("AXI", "OK", null, "good")])])'], workerTok),
        runShim("dreamer", "fleet-dreamer", [], dreamerTok), runShim("dreamer", "fleet-dreamer", ["card", "create", "--body", "nope"], dreamerTok), runtime.runProactiveDreamer("heartbeat"),
      ]);
      assert(verMate.exitCode === 0 && verMate.stdout.trim() === "0.2.0" && mateHome.exitCode === 0 && mateHome.stdout.includes("pulse:") && mateHome.stdout.includes("bin:"), "Mate AXI failed");
      assert(retiredUi.exitCode === 2 && cardHelp.stdout.includes("--openui"), "OpenUI must be authored through card commands");
      assert(badFlag.exitCode === 2 && badFlag.stdout.includes("unknown flag --bogus") && badFlag.stdout.includes("usage:"), "Bad flag help failed");
      assert(wHome.exitCode === 0 && wHome.stdout.includes(expectedCardLabel(axiWorkerCard.id)) && wModels.exitCode === 2 && wModels.stdout.includes("unknown command") && wUi.exitCode === 2 && !runtime.cards.get(axiWorkerCard.id)?.cardUi?.openui, "Worker AXI failed");
      assert(dHome.exitCode === 0 && dMut.exitCode === 2 && dreamRes.checkpoint.content.includes("Heartbeat Checkpoint"), "Dreamer AXI/run failed");
      runtime.cards.cancelCard(axiWorkerCard.id, "Cleanup", "captain");
      console.log("   PASS: Role-scoped AXI, registered tools (including captain_zoom) & Proactive Dreamer verified.");
    })();

    const page = await pagePromise;
    browserPage = page;
    if (SHOTS) await page.setViewport(1440, 900, 2);
    await page.send("Network.enable");
    await page.send("Network.setBlockedURLs", { urls: ["https://fonts.googleapis.com/*", "https://fonts.gstatic.com/*"] });
    await page.goto(baseUrl); await page.waitForSelector('textarea[placeholder*="Message First Mate"]');
    await page.fill('textarea[placeholder*="Message First Mate"]', "Check Fleet status by running `fleet status`, then give me a tight 2-sentence status summary with an OpenUI status tile row for our machines and projects.");
    await page.waitFor<boolean>(`(() => { if (Array.from(document.querySelectorAll(".fleet-user-message")).some((el) => el.textContent?.includes("Check Fleet status by running"))) return true; const ta = document.querySelector('textarea[placeholder*="Message First Mate"]'), btn = document.querySelector('button[aria-label="Send message"]'); if (ta && btn && !btn.disabled && ta.value.includes("Check Fleet status by running")) { btn.click(); return false; } return false; })()`, "Submit First Mate prompt", LIVE ? 30_000 : 10_000);
    await page.waitFor<boolean>(`(() => { const t = document.body.innerText, i = t.indexOf("Check Fleet status by running"); if (i < 0) return false; const a = t.slice(i); return ${LIVE ? '(a.length > 160 && !document.querySelector(\'button[aria-label="Stop response"]\'))' : 'a.includes("Fleet is healthy") && a.includes("Fleet Overview")'}; })()`, "First Mate response", LIVE ? 90_000 : 15_000);
    const bodyAfterChat = await page.eval<string>("document.body.innerText");
    assert(!bodyAfterChat.includes("bun run dev"), "First Mate MUST NOT tell user to run bun run dev");
    if (!LIVE) assert(bodyAfterChat.includes("Fleet Overview") && bodyAfterChat.includes("1 online"), "Generative UI metrics must render");
    await page.screenshot(join(SHOTS_DIR, "02-chat-activity-and-ui.png"));
    console.log("   PASS: First Mate chat & Generative UI verified.");

    const mateWakePromise = (async () => {
      const wakeCard = runtime.cards.create({ mate: "firstmate", title: "Verify wake delivery", body: "Confirm First Mate wakes up automatically when a card lands in its court.", state: "running", holder: "worker", createdBy: "firstmate" });
      const other = runtime.cards.create({ mate: "firstmate", title: "Verify burst delivery", body: "Coalesce with the next wake", state: "held", createdBy: "captain" });
      runtime.cards.hold(wakeCard.id, "firstmate", { reason: "Worker handed off wake test card. Reply with a brief acknowledgment and close it.", by: "worker" });
      const d = Date.now() + (LIVE ? 90_000 : 15_000);
      let wakes: Array<{ mate: string; notes: readonly string[] }> = [];
      while (Date.now() < d) { wakes = runtime.cards.listRecentWakes(40); if (wakes.some((w) => w.mate === "firstmate" && w.notes.some((n) => n.includes(expectedCardLabel(wakeCard.id))))) break; await Bun.sleep(LIVE ? 1_000 : 5); }
      assert(wakes.some((w) => w.mate === "firstmate" && w.notes.some((n) => n.includes(expectedCardLabel(wakeCard.id)))), "First Mate MUST wake and record wake_log");
      assert(wakes.some(w => w.notes.some(n => n.includes(expectedCardLabel(wakeCard.id))) && w.notes.some(n => n.includes(expectedCardLabel(other.id)))), "Expected one coalesced burst");
      runtime.cards.cancelCard(other.id, "Cleanup", "captain");
      console.log("   PASS: Durable First Mate wake-up and coalescing verified.");
    })();

    const [, workerCardId] = await Promise.all([dagAndInitiativesPromise, repoAndWorkerPromise]);
    await page.waitForText("OAuth rollout verification");
    await page.clickText("aside button", "OAuth rollout verification");
    await page.waitFor('document.querySelector("main header h1")?.textContent === "OAuth rollout verification"', "Card chat view");
    await page.screenshot(join(SHOTS_DIR, "02d-initiatives-and-deps.png"));
    await page.clickText("aside button", "Inbox"); await page.waitForText("Needs you (1)"); await page.waitForText(decisionCard.title); await page.screenshot(join(SHOTS_DIR, "03-inbox.png"));
    for (const label of ["Not now", "In 1 hour"]) await page.clickText("button", label);
    await page.waitForText("Snoozed (1)");
    for (const label of ["Snoozed (1)", "Bring back now", "Needs you (1)"]) await page.clickText("button", label);
    await page.clickText("main article h3", "Connect remote build machine?");
    await page.clickText('[role="dialog"] button', "Connect build-box"); await page.waitForText("Nothing waiting on you");
    await page.clickText("button", "Settings"); await page.waitForText("Health & Readiness"); await page.screenshot(join(SHOTS_DIR, "04-settings-general.png"));
    await page.clickText("nav button", "Projects"); await page.clickText("main button", "Demo App"); await page.waitForText("DEMO_API_TOKEN");
    await page.clickText("button", "Save changes"); await page.waitForText("Project updated.");
    await screenshotWithFixturePaths(page, "05-settings-projects.png");
    await page.clickText("nav button", "Machines"); await page.waitForText("Connected machines"); await page.screenshot(join(SHOTS_DIR, "06-settings-machines.png"));
    await page.clickText("nav button", "Memory"); await page.waitForText("Dreamer instructions");
    await page.clickText("main button", "Edit instructions");
    await page.fill('textarea[aria-label="Dreamer instructions"]', "Focus on Demo App PRs and CI; never track personal finances.");
    await page.clickText("main button", "Save instructions");
    await page.waitForText("Instructions saved.");
    await page.waitForText("Focus on Demo App PRs and CI");
    if (SHOTS) await page.screenshot(join(SHOTS_DIR, "06b-settings-memory.png"));
    await page.clickText("nav button", "Models"); await page.waitForText("Connected model accounts"); await page.waitForText("Fast classifier (Jev)"); await page.screenshot(join(SHOTS_DIR, "07-settings-models.png"));
    if (!LIVE) {
      const firstMateCard = 'article[data-tier="orchestrator"]';
      const quickCard = 'article[data-tier="quick"]';
      const visualCard = 'article[data-tier="visual"]';
      const reviewerCard = 'article[data-tier="reviewer"]';
      const backgroundCard = 'article[data-tier="background"]';
      const descriptions = [
        ["quick", "Small, bounded chore"],
        ["default", "Typical feature"],
        ["deep", "Complex architecture"],
        ["visual", "Work whose acceptance depends on visual quality"],
        ["reviewer", "Code review by no-mistakes before a PR opens."],
      ];
      for (const [tier, description] of descriptions) {
        assert(await page.eval(`document.querySelector('article[data-tier="${tier}"]')?.textContent?.includes(${JSON.stringify(description)})`), `Settings must show description for ${tier}`);
      }

      const initialPiRaw = readFileSync(piTiersPath, "utf8");
      await page.clickText(`${reviewerCard} button`, "Edit");
      const reviewerAccount = (step: number) => page.eval<string>(`document.querySelector('${reviewerCard} [role="combobox"][aria-label="Account ${step}"]')?.textContent.trim()`);
      assert(await reviewerAccount(1) === "Automatic", "Reviewer Sol account must read Automatic");
      assert(await reviewerAccount(2) === "Automatic", "Reviewer Claude Opus account must read Automatic");
      await page.clickText(`${reviewerCard} button`, "Save chain");
      await page.waitFor(`!document.querySelector('${reviewerCard} [role="combobox"][aria-label="Account 1"]')`, "Reviewer unchanged save closed editor");
      assert(readFileSync(piTiersPath, "utf8") === initialPiRaw && !existsSync(`${piTiersPath}.bak`), "Saving Reviewer unchanged must keep pi tiers.json byte-identical");

      await page.clickText(`${reviewerCard} button`, "Edit");
      await page.clickSelector(`${reviewerCard} button[aria-label="Move step 2 earlier"]`);
      await page.selectOption(`${reviewerCard} [role="combobox"][aria-label="Reasoning effort 1"]`, "Medium");
      await page.clickText(`${reviewerCard} button`, "Save chain");
      await page.waitFor(`document.querySelector('${reviewerCard} ol li')?.textContent?.includes('Claude Opus 5.5') && document.querySelector('${reviewerCard} ol li')?.textContent?.includes('Medium effort')`, "Reviewer edit saved");
      const savedPiDoc = JSON.parse(readFileSync(piTiersPath, "utf8")) as Record<string, unknown>;
      const savedPiTiers = savedPiDoc["tiers"] as Record<string, { description?: string; chain?: string[] }>;
      assert(JSON.stringify(savedPiTiers["reviewer"]?.chain) === JSON.stringify(["claude/claude-opus-5-5:medium", "openai-codex/gpt-6.2-sol:low"]), `Reviewer chain must save to pi tiers.json: ${JSON.stringify(savedPiTiers["reviewer"])}`);
      assert(savedPiTiers["reviewer"]?.description === initialPiTiers.tiers.reviewer.description, "Reviewer description in pi tiers.json must be preserved");
      assert(JSON.stringify(savedPiTiers["nm-default"]) === JSON.stringify(initialPiTiers.tiers["nm-default"]) && JSON.stringify(savedPiDoc["rules"]) === JSON.stringify(initialPiTiers.rules) && JSON.stringify(savedPiDoc["cooldowns"]) === JSON.stringify(initialPiTiers.cooldowns) && savedPiDoc["override"] === initialPiTiers.override, "Other keys, tiers, and cnp rule in pi tiers.json must remain untouched");
      assert(existsSync(`${piTiersPath}.bak`) && JSON.stringify(JSON.parse(readFileSync(`${piTiersPath}.bak`, "utf8"))) === JSON.stringify(initialPiTiers), "Backup of pi tiers.json must contain previous contents");
      assert(!runtime.configStore.get().tiers["reviewer"], "Reviewer edits must not write to fleet.yaml");
      const collidingPin = await fetch(`${baseUrl}/api/models/reviewer`, { method: "PUT", headers: { "Content-Type": "application/json", Origin: baseUrl }, body: JSON.stringify({ chain: ["claude@claude/claude-opus-5-5:low"] }) });
      assert(collidingPin.status === 422 && JSON.stringify((JSON.parse(readFileSync(piTiersPath, "utf8")) as { tiers: Record<string, { chain: string[] }> }).tiers["reviewer"]?.chain) === JSON.stringify(["claude/claude-opus-5-5:medium", "openai-codex/gpt-6.2-sol:low"]), `Pin that collides with a Pi alias must be rejected without changing pi tiers.json: ${collidingPin.status}`);

      await page.reload();
      await page.waitForSelector('aside nav[aria-label="Main navigation"] button');
      await page.clickText("aside button", "Settings");
      await page.clickText("nav button", "Models");
      await page.waitForText("Connected model accounts");
      await page.waitFor(`document.querySelector('${reviewerCard} ol li')?.textContent?.includes('Claude Opus 5.5') && document.querySelector('${reviewerCard} ol li')?.textContent?.includes('Medium effort')`, "Reviewer edit persists after reload");

      await page.clickText(`${reviewerCard} button`, "Edit");
      await page.clickText(`${reviewerCard} button`, "Reset to default");
      await page.waitFor(`document.querySelector('${reviewerCard} ol li')?.textContent?.includes('Claude Sonnet 5.6') && document.querySelector('${reviewerCard} ol li')?.textContent?.includes('Low effort')`, "Reviewer reset to default");
      const resetPiDoc = JSON.parse(readFileSync(piTiersPath, "utf8")) as { tiers: Record<string, { chain: string[] }>; rules: unknown };
      assert(JSON.stringify(resetPiDoc.tiers["reviewer"]?.chain) === JSON.stringify(["claude/claude-sonnet-5-6:low", "openai-codex/gpt-6.2-sol:low", "google-vertex/gemini-4-neon:low"]) && JSON.stringify(resetPiDoc.rules) === JSON.stringify(initialPiTiers.rules), "Reviewer reset must restore default chain in pi tiers.json while preserving cnp rule");

      await page.clickText(`${reviewerCard} button`, "Edit");
      await page.selectOption(`${reviewerCard} [role="combobox"][aria-label="Account 1"]`, "anthropic");
      await page.clickText(`${reviewerCard} button`, "Save chain");
      await page.waitFor(`!document.querySelector('${reviewerCard} [role="combobox"][aria-label="Account 2"]')`, "Reviewer pin saved");
      const pinnedPiDoc = JSON.parse(readFileSync(piTiersPath, "utf8")) as { tiers: Record<string, { chain: string[] }> };
      assert(JSON.stringify(pinnedPiDoc.tiers["reviewer"]?.chain) === JSON.stringify(["anthropic/claude-sonnet-5-6:low", "openai-codex/gpt-6.2-sol:low", "google-vertex/gemini-4-neon:low"]), `Reviewer pinned account must save exact account in pi tiers.json: ${JSON.stringify(pinnedPiDoc.tiers["reviewer"]?.chain)}`);
      await page.clickText(`${reviewerCard} button`, "Edit");
      assert(await reviewerAccount(2) === "Automatic", "Unpinned Sol row must stay Automatic alongside pinned row");
      assert(await reviewerAccount(1) === "anthropic", "Genuinely pinned Reviewer account must show that account");
      await page.clickText(`${reviewerCard} button`, "Reset to default");
      await page.waitFor(`!document.querySelector('${reviewerCard} [role="combobox"][aria-label="Account 1"]')`, "Reviewer pin reset to default");

      await page.clickText(`${reviewerCard} button`, "Edit");
      await page.clickText(`${reviewerCard} button`, "Add model");
      await page.fill(`${reviewerCard} input[aria-label="Search models"]`, "Astra");
      await page.clickText(`${reviewerCard} [aria-label="Available models"] button`, "GPT 6.2 Astra");
      assert(await reviewerAccount(4) === "Automatic", "Newly added non-alias model in Reviewer must default to Automatic");
      await page.clickSelector(`${reviewerCard} button[aria-label="Remove step 4"]`);
      await page.clickText(`${reviewerCard} button`, "Add model");
      await page.fill(`${reviewerCard} input[aria-label="Search models"]`, "Sonnet");
      await page.clickText(`${reviewerCard} [aria-label="Available models"] button`, "Claude Sonnet 5.5");
      for (const step of [4, 3, 2]) await page.clickSelector(`${reviewerCard} button[aria-label="Move step ${step} earlier"]`);
      await page.clickText(`${reviewerCard} button`, "Save chain");
      await page.waitFor(`document.querySelector('${reviewerCard} ol li')?.textContent?.includes('Claude Sonnet 5.5')`, "Reviewer add+reorder saved");
      const addedPiDoc = JSON.parse(readFileSync(piTiersPath, "utf8")) as { tiers: Record<string, { chain: string[] }> };
      assert(addedPiDoc.tiers["reviewer"]?.chain[0] === "claude/claude-sonnet-5-5:low", `Unpinned Anthropic model must save using the claude alias in pi tiers.json: ${JSON.stringify(addedPiDoc.tiers["reviewer"]?.chain)}`);

      await page.clickText(`${firstMateCard} button`, "Edit");
      await page.clickText(`${firstMateCard} button`, "Add model");
      await page.fill(`${firstMateCard} input[aria-label="Search models"]`, "Astra");
      await page.clickText(`${firstMateCard} [aria-label="Available models"] button`, "GPT 6.2 Astra");
      await page.waitFor(`document.activeElement?.matches('${firstMateCard} button') && document.activeElement.textContent.trim() === 'Add model'`, "Focus returns to Add model after picking");
      await page.eval(`document.querySelector('${firstMateCard} button[aria-label^="Reorder GPT 6.2 Astra"]').focus()`);
      await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 });
      await page.clickText(`${firstMateCard} button`, "Save chain");
      await page.waitFor(`document.querySelector('${firstMateCard}')?.textContent?.includes('GPT 6.2 Astra') && document.querySelector('${firstMateCard}')?.textContent?.includes('fleet.yaml')`, "First Mate edit saved");

      await page.clickText(`${visualCard} button`, "Edit");
      await page.selectOption(`${visualCard} [role="combobox"][aria-label="Reasoning effort 1"]`, "Medium");
      await page.clickText(`${visualCard} button`, "Save chain");
      await page.waitFor(`document.querySelector('${visualCard}')?.textContent?.includes('Medium effort')`, "Visual effort saved");

      await page.clickText(`${quickCard} button`, "Edit");
      await page.selectOption(`${quickCard} [role="combobox"][aria-label="Reasoning effort 1"]`, "Medium");
      await page.clickText(`${quickCard} button`, "Save chain");
      await page.waitFor(`document.querySelector('${quickCard}')?.textContent?.includes('fleet.yaml') && document.querySelector('${quickCard} ol li')?.textContent?.includes('Medium effort')`, "Quick override saved with Medium effort on step 1");
      await page.clickText(`${quickCard} button`, "Edit");
      await page.clickText(`${quickCard} button`, "Reset to default");
      await page.waitFor(`!document.querySelector('${quickCard}')?.textContent?.includes('fleet.yaml')`, "Quick reset to default");

      const longLabel = "Overnight-batch-crew-work-with-a-very-long-account-label".padEnd(64, "-");
      const codexName = (await runtime.router.getAccountStatuses()).find((acc) => acc.id === "openai-codex")?.name ?? "openai-codex";
      runtime.router.accounts.patch("openai-codex", { name: longLabel });
      runtime.bus.publish("account.renamed", { id: "openai-codex" });

      await page.clickText(`${backgroundCard} button`, "Edit");
      await page.clickSelector(`${backgroundCard} button[aria-label="Move step 2 earlier"]`);
      await page.clickText(`${backgroundCard} button`, "Save chain");
      await page.waitFor(`document.querySelector('${backgroundCard}')?.textContent?.includes('fleet.yaml')`, "Background reorder saved");

      await page.setViewport(390, 844, SHOTS ? 2 : 1);
      await page.clickText(`${quickCard} button`, "Edit");
      await page.selectOption(`${quickCard} [role="combobox"][aria-label="Account 1"]`, `${longLabel} (openai-codex)`);
      await page.clickText(`${quickCard} button`, "Save chain");
      await page.waitFor(`[...document.querySelectorAll('${quickCard} li span[title]')].some((el) => el.title.includes(${JSON.stringify(longLabel)}))`, "Pinned account label shown on phone");
      if (SHOTS) await page.screenshot(join(SHOTS_DIR, "07b-settings-models-phone.png"));
      const phoneFit = await page.eval<{ pageOverflow: boolean; chipOutside: boolean; chipTruncated: boolean; nameWidth: number }>(`(() => {
        const row = document.querySelector('${quickCard} li'), chip = row.querySelector('span[title]'), name = row.querySelector('span.truncate');
        return { pageOverflow: document.documentElement.scrollWidth > window.innerWidth, chipOutside: chip.getBoundingClientRect().right > row.getBoundingClientRect().right + 0.5, chipTruncated: chip.scrollWidth > chip.clientWidth, nameWidth: name.getBoundingClientRect().width };
      })()`);
      assert(!phoneFit.pageOverflow && !phoneFit.chipOutside && phoneFit.chipTruncated && phoneFit.nameWidth >= 80, `Long account label must truncate on a 390px phone: ${JSON.stringify(phoneFit)}`);
      const accountRowLabel = `[...document.querySelectorAll('section h2')].find((h) => h.textContent === 'Connected model accounts').closest('section').querySelector('div[title*=${JSON.stringify(longLabel)}]')`;
      await page.waitFor(`Boolean(${accountRowLabel})`, "Long account label listed under Connected model accounts");
      const accountFit = await page.eval<{ labelTruncated: boolean; labelInside: boolean }>(`(() => {
        const label = ${accountRowLabel}, box = label.closest('section > div:last-child');
        return { labelTruncated: label.scrollWidth > label.clientWidth, labelInside: label.getBoundingClientRect().right <= box.getBoundingClientRect().right + 0.5 };
      })()`);
      assert(accountFit.labelTruncated && accountFit.labelInside, `Connected account label must truncate inside its section on a 390px phone: ${JSON.stringify(accountFit)}`);
      await page.clickText(`${quickCard} button`, "Edit");
      await page.waitFor(`document.querySelector('${quickCard} [role="combobox"][aria-label="Account 1"]')?.textContent.trim() === ${JSON.stringify(`${longLabel} (openai-codex)`)}`, "Pinned account retained after reopening the editor");
      await page.clickText(`${quickCard} button`, "Reset to default");
      await page.waitFor(`!document.querySelector('${quickCard}')?.textContent?.includes('fleet.yaml')`, "Quick pin reset to default");
      runtime.router.accounts.patch("openai-codex", { name: codexName });
      await page.setViewport(1440, 900, SHOTS ? 2 : 1);
    }

    const history = (project: string) => Array.from({ length: 11 }, (_, i) => runtime.cards.create({ mate: "firstmate", project, title: `${project} closed ${i}`, body: "Sidebar history fixture", state: i % 2 ? "canceled" : "done" }));
    const primaryProject = "sidebar-primary", primaryHistory = history(primaryProject), secondaryHistory = history("sidebar-secondary");
    const projectButton = (id: string) => `button[data-project-id="${id}"]`, projectGroup = (id: string) => `aside li:has(> div > ${projectButton(id)})`;
    const showOlder = (p: CdpPage, id: string) => p.clickText(`${projectGroup(id)} li > button:not([inert] *)`, /^\s*Show older…\s*$/);
    const satisfied = primaryHistory[0]!, blockedBy = primaryHistory[1]!;
    const open = runtime.cards.create({ mate: "firstmate", project: blockedBy.project, title: "Sidebar open task", body: "Sidebar dependency fixture", state: "held", needs: [satisfied.id, blockedBy.id] });
    const readyCard = runtime.cards.create({ mate: "firstmate", project: "demo-app", title: "Billing webhook PR", body: "Ready to merge UI proof", state: "queued" });
    const readyClaimed = runtime.cards.claimCard(readyCard.id)!;
    runtime.cards.recordWorkerReport(readyCard.id, readyClaimed.epoch, { status: "ready-to-merge", summary: "Webhook verified and ready to merge", pr: "https://github.com/1yian/fleet-v4/pull/777" });
    await page.waitForSelector(`aside [data-card-id="${readyCard.id}"]`);
    assert(await page.eval(`document.querySelector('aside [data-card-id="${readyCard.id}"]')?.textContent?.includes('Ready to merge')`), "Sidebar must label ready-to-merge card distinctly");
    await page.clickSelector(`aside [data-card-id="${readyCard.id}"] button`);
    await page.waitForSelector('main header [title="Ready to merge"]');
    await page.waitForSelector('main a[href="https://github.com/1yian/fleet-v4/pull/777"]');
    runtime.cards.cancelCard(readyCard.id, "Cleanup", "captain");
    const rows = (ids: string[]) => `document.querySelectorAll(${JSON.stringify(ids.map((id) => `aside [data-card-id="${id}"]`).join(","))})`;
    const primary = rows(primaryHistory.map((c) => c.id)), secondary = rows(secondaryHistory.map((c) => c.id)), options = 'aside button[aria-label="Workspace options"]', toggle = 'aside [role="menuitemcheckbox"]';
    await page.waitForSelector(`aside [data-card-id="${open.id}"]`);
    assert(await page.eval(`${primary}.length === 0 && ${secondary}.length === 0`), "Closed cards must be hidden by default");
    const dependency = (id: string) => `aside [data-card-id="${open.id}"] button[aria-label^="Open prerequisite ${expectedCardLabel(id)}:"]`;
    assert(await page.eval(`!document.querySelector(${JSON.stringify(dependency(satisfied.id))})`), "Satisfied prereqs must be hidden");
    await page.clickSelector(dependency(blockedBy.id)); await page.waitForText(blockedBy.title);
    await page.clickSelector(options); await page.clickText(`${toggle}[aria-checked="false"]`, "Show closed cards");
    await page.waitFor(`${primary}.length === 10 && ${secondary}.length === 10`, "ten closed cards per project");
    await showOlder(page, primaryProject);
    await page.waitFor(`${primary}.length === 11 && ${secondary}.length === 10`, "older history in selected project");
    await page.eval("window.sidebarBeforeReload = true"); await page.reload();
    await page.waitFor(`!window.sidebarBeforeReload && ${primary}.length === 10`, "closed cards preference restored");
    await page.clickSelector(options); await page.clickText(`${toggle}[aria-checked="true"]`, "Show closed cards");
    await page.waitFor(`${primary}.length === 0 && ${secondary}.length === 0`, "closed cards hidden again");
    await page.clickSelector(options); await page.clickText(`${toggle}[aria-checked="false"]`, "Show closed cards");
    await page.waitFor(`${primary}.length === 10`, "closed cards visible again");
    const demoProject = projectButton("demo-app"), demoGroup = projectGroup("demo-app");
    const traceButton = cardButton(`${demoGroup} ${cardRow(workerCardId)}`), hasTrace = `Boolean(document.querySelector(${JSON.stringify(traceButton)}))`;
    const demoHistoryCount = runtime.cards.list().filter((c) => c.project === "demo-app" && (c.state === "done" || c.state === "canceled")).length;
    for (let shown = 10; shown < demoHistoryCount && !(await page.eval<boolean>(hasTrace)); shown += 10) await showOlder(page, "demo-app");
    await page.clickSelector(traceButton); await page.waitForSelector(`${traceButton}[aria-current="page"]`);
    await page.waitForSelector('main .fleet-user-message');
    await page.waitForSelector(`main textarea[placeholder="Message ${expectedCardLabel(workerCardId)}..."]`);
    await page.clickSelector(`aside ${demoProject}`); await page.waitForSelector(`aside ${demoProject}[aria-current="page"]`); await page.waitForText("Project configuration");
    const home = 'aside nav[aria-label="Main navigation"] button:first-child', paletteTrigger = 'aside button[aria-label="Open command palette"]', palette = 'dialog[open] input[role="combobox"]', mobileNav = 'button[aria-label="Open navigation"]';
    await page.clickText(home, /^\s*Home/); await page.waitForSelector(`${home}[aria-current="page"]`);
    await page.clickText('aside nav[aria-label="Main navigation"] button', /^\s*Inbox/);
    await page.eval(`document.querySelector(${JSON.stringify(paletteTrigger)}).focus()`); await page.clickSelector(paletteTrigger); await page.waitForSelector(`${palette}:focus`);
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
    await page.waitForSelector(`${palette}[aria-activedescendant="fleet-command-inbox"]`);
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await page.waitForSelector(`${paletteTrigger}:focus`);
    await page.clickSelector(paletteTrigger); await page.waitForSelector(`${palette}:focus`); await page.fill(palette, "Home"); await page.pressEnter(palette);
    await page.waitForSelector(`${home}[aria-current="page"]`);
    await page.clickSelector('button[title*="Switch to light mode"]'); await page.waitForSelector("html:not(.dark)"); await page.screenshot(join(SHOTS_DIR, "08-light-mode.png"));
    await page.clickSelector('button[title*="Switch to dark mode"]'); await page.waitForSelector("html.dark");
    await page.setViewport(390, 844, SHOTS ? 2 : 1);
    await page.waitFor(`document.querySelector(${JSON.stringify(mobileNav)}).getBoundingClientRect().width >= 44`, "mobile navigation target");
    await page.screenshot(join(SHOTS_DIR, "09-mobile.png"));
    await page.eval(`document.querySelector(${JSON.stringify(mobileNav)}).focus()`); await page.clickSelector(mobileNav);
    await page.waitForSelector('dialog[open] button[aria-label="Close navigation"]:focus');
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await page.waitForSelector(`${mobileNav}:focus[aria-expanded="false"]`);
    assert(page.errors.length === 0, `Browser page errors encountered: ${page.errors.join("; ")}`);
    pageClosePromise = page.close(); browserPage = null;
    await Promise.all([axiAndDreamerPromise, mateWakePromise, codemodePromise]);
    console.log("   PASS: Full UI flow (Trace, Projects, Initiatives, Inbox/Snooze, Settings, Light/Mobile) zero errors.");

    runtime.cards.enqueueSystemWake("firstmate", "dream.alert", "Alert v1", {}, { terminal: true });
    runtime.cards.enqueueSystemWake("firstmate", "dream.alert", "Alert v2", {}, { terminal: true });
    const sysBatch = runtime.cards.dequeueWakes("firstmate");
    assert(sysBatch && sysBatch.notes.filter((n) => n.startsWith("Alert v")).length === 1 && sysBatch.notes.includes("Alert v2"), "System wakes must coalesce");
    if (sysBatch) runtime.cards.ackWakes("firstmate", sysBatch.batchId, sysBatch.notes);
    await runtime.stop();

    if (!LIVE) {
      const autoEvents: Array<{ type: string; data: Record<string, unknown> }> = [], modelRequests: Array<{ system: string; provider: string; user: string }> = [];
      const autoRt = await createFleetInstance({
        fleetHome: join(E2E_ROOT, "auto-compact-dream-home"), peerDiscovery: () => [], startScheduler: false, wakeCoalesceMs: 5, minWakeGapMs: 5, cacheColdMs: 25, coldCompactMinTokens: 24_000, dreamEveryNTurns: 2, dreamEveryNCards: 2,
        beforeStart: (inst) => { installFauxE2eProviders(inst.router.models, { workerCommit, scenario: (user, _results, ctx) => { modelRequests.push({ system: ctx.systemText, provider: ctx.provider, user }); return undefined; } }); inst.bus.subscribe((e) => { autoEvents.push({ type: e.type, data: e.data }); }); },
      });
      autoRt.router.applyTiers({ background: { chain: ["google-vertex/gemini-4-neon:low"] } });
      await autoRt.start(undefined, "manual");
      const compact = async (prompt: string) => {
        const done = Promise.withResolvers<void>();
        const unsubscribe = autoRt.bus.subscribe((e) => { if (e.type === "mate.compacted") done.resolve(); });
        const timeout = setTimeout(() => done.reject(new Error("Automatic compaction did not finish")), 5_000);
        try { await Promise.all([autoRt.sendChatMessage("firstmate", prompt), done.promise]); }
        finally { clearTimeout(timeout); unsubscribe(); }
      };
      await compact("Trigger high-context compaction");
      assert(autoEvents.some((e) => e.type === "mate.compacted" && e.data["reason"] === "tokens") && autoRt.optchat.latestId("firstmate") >= 0, "240K+ compaction failed");
      await autoRt.sendChatMessage("firstmate", "Trigger base-prompt turn");
      await Bun.sleep(60);
      assert(!autoEvents.some((e) => e.type === "mate.compacted" && e.data["reason"] === "cache_cold"), "Base prompt alone must not trigger cold-cache compaction");
      await autoRt.sendChatMessage("firstmate", "Trigger small-growth uncached turn");
      await Bun.sleep(60);
      assert(!autoEvents.some((e) => e.type === "mate.compacted" && e.data["reason"] === "cache_cold"), "cacheRead === 0 with small post-base growth must not trigger immediate or idle compaction");
      await compact("Trigger cold-cache compaction");
      await autoRt.sendChatMessage("firstmate", "Follow-up after cache went cold");
      assert(autoEvents.some((e) => e.type === "mate.compacted" && e.data["reason"] === "cache_cold"), "Post-base growth cold cache compaction failed");
      const dl = Date.now() + 3_000;
      while (Date.now() < dl && !autoRt.dreaming.readScope("global").summary.includes("Prefer E2E tests")) await Bun.sleep(20);
      assert(autoRt.dreaming.readScope("global").summary.includes("Prefer E2E tests") && autoRt.dreaming.readScope("global").handbook.includes("Prefer E2E tests"), "Continuous dreaming failed");
      assert(PROACTIVE_INTERVAL_MS === 2 * 60 * 60_000, `Dreamer heartbeat interval must be 2 hours, got ${PROACTIVE_INTERVAL_MS}`);
      const hbBase = autoRt.dreaming.getScheduleState().lastHeartbeatAt;
      assert(!autoRt.dreaming.isHeartbeatDue(hbBase + 60 * 60_000), "Dreamer heartbeat must not fire after 1 hour");
      assert(autoRt.dreaming.isHeartbeatDue(hbBase + 2 * 60 * 60_000), "Dreamer heartbeat must fire after 2 hours");
      const clusterCalls = () => modelRequests.filter((r) => r.system.includes("Organize this mate's cards by shared goal"));
      assert(clusterCalls().length === 0, `Continuous dreaming must not run clusterInitiatives (saw ${clusterCalls().length})`);
      await autoRt.runProactiveDreamer("heartbeat");
      assert(clusterCalls().length === 0, "Proactive Dreamer heartbeat must not run clusterInitiatives");
      const openBound = autoRt.cards.create({ mate: "firstmate", title: "Open bounded card", body: "Stays in clustering", state: "held", holder: "firstmate" });
      autoRt.cards.create({ mate: "firstmate", title: "Old closed card", body: "Outside 7d window", state: "done" });
      await autoRt.dreaming.clusterInitiatives(Date.now() + INITIATIVE_CLUSTER_WINDOW_MS + 60_000);
      const boundedPayloads = clusterCalls().map((r) => r.user);
      assert(boundedPayloads.length === 1 && boundedPayloads[0]!.includes("Open bounded card") && !boundedPayloads[0]!.includes("Old closed card"), `clusterInitiatives must exclude closed cards older than 7d: ${boundedPayloads[0]}`);
      await autoRt.runNightlyDreaming();
      assert(clusterCalls().length === 2, "Nightly dreaming must run clusterInitiatives");
      assert(clusterCalls()[1]!.user.includes("Old closed card"), "Closed cards within the last 7 days must still be included");
      autoRt.cards.cancelCard(openBound.id, "Cleanup", "captain");
      for (const [operation, marker] of [["compaction", "You write OptChat's memory"], ["dreaming", "Memory Extraction (Phase 1)"]] as const) {
        const seen = modelRequests.filter((r) => r.system.includes(marker));
        assert(seen.length >= 1 && seen.every((r) => r.provider === "google-vertex"), `Expected ${operation} to reach the configured Background model: ${JSON.stringify(seen.map((r) => r.provider))}`);
      }
      const migrateHome = join(E2E_ROOT, "migrate-tiers-home");
      mkdirSync(migrateHome, { recursive: true });
      writeFileSync(join(migrateHome, "fleet.yaml"), "tiers:\n  compact:\n    chain:\n      - anthropic/claude-haiku-4-5:low\n  dreaming:\n    chain:\n      - openai-codex/gpt-6.2-sol:medium\n      - anthropic/claude-haiku-4-5:low\n  decisions:\n    useTypeSafe: false\nlanes:\n  - id: memory-lane\n    name: Memory lane\n    tier: dreaming\n");
      const migratedRt = await createFleetInstance({ fleetHome: migrateHome, peerDiscovery: () => [], startScheduler: false });
      try {
        const migCfg = migratedRt.configStore.get().tiers;
        const migStatus = await migratedRt.routingStatus();
        assert(!migCfg["compact"] && !migCfg["dreaming"] && !migCfg["decisions"], `Legacy tier keys must be removed after migration: ${JSON.stringify(migCfg)}`);
        assert(JSON.stringify(migCfg["background"]?.chain) === JSON.stringify(["anthropic/claude-haiku-4-5:low", "openai-codex/gpt-6.2-sol:medium"]) && migCfg["background"]?.useTypeSafe === false, `Unexpected migrated background tier: ${JSON.stringify(migCfg["background"])}`);
        assert(migStatus.migration?.from.includes("compact") && migStatus.migration.from.includes("dreaming") && migStatus.classifier.enabled === false, `Expected migration notice and disabled classifier: ${JSON.stringify(migStatus.migration)}`);
      } finally { await migratedRt.stop(); migratedRt.cards.close(); }
      const chatBeforeWakes = autoRt.getChatHistory("firstmate").length, autoMateToken = autoRt.mintAxiToken({ role: "mate", mateId: "firstmate" });
      assert((await autoRt.executeAxi(autoMateToken, ["wait", "c-1", "--on", "captain"])).exitCode === 2, "Removed wait command must fail");
      const askCard = autoRt.cards.create({ mate: "firstmate", title: "Direct ask card", body: "Needs captain input", project: "demo-app", state: "held", holder: "firstmate" });
      const askResult = await autoRt.executeAxi(autoMateToken, ["card", "ask", askCard.id, "--force-ask", "--summary", "Which option should we ship?"]);
      assert(askResult.exitCode === 0 && askResult.stdout.includes("holder: captain") && autoRt.cards.listInbox("active").some((c) => c.id === askCard.id) && autoRt.getChatHistory("firstmate").length === chatBeforeWakes + 1, "Direct ask failed");
      autoRt.cards.cancelCard(askCard.id, "Cleanup", "captain");
      const blockedA = autoRt.cards.create({ mate: "firstmate", title: "Blocked task A", body: "Needs dealership", project: "demo-app", state: "held", holder: "firstmate" });
      const blockedB = autoRt.cards.create({ mate: "firstmate", title: "Blocked task B", body: "Also needs dealership", project: "demo-app", state: "held", holder: "firstmate" });
      const sharedEmit = await autoRt.executeAxi(autoMateToken, ["card", "create", "--ask", "--blocks", `${blockedA.id},${blockedB.id}`, "--title", "Which dealership?", "--summary", "Both seller tasks need the dealership name.", "--force-ask"]);
      const decisionNumber = /^card: "#(\d+)"$/mu.exec(sharedEmit.stdout)?.[1];
      const decisionId = decisionNumber && `c-${decisionNumber}`;
      assert(sharedEmit.exitCode === 0 && decisionId && autoRt.cards.listInbox("active").some((c) => c.id === decisionId) && autoRt.cards.get(blockedA.id)?.state === "waiting" && autoRt.cards.get(blockedB.id)?.state === "waiting" && autoRt.getChatHistory("firstmate").length === chatBeforeWakes + 2, "Shared ask failed");
      await autoRt.resolveCaptainCard(decisionId, { promptId: autoRt.cards.get(decisionId)?.cardUi?.promptId, reply: "Santa Barbara Honda" });
      assert(autoRt.cards.get(decisionId)?.holder === "firstmate" && autoRt.cards.get(blockedA.id)?.state === "waiting" && autoRt.cards.get(blockedB.id)?.state === "waiting" && !autoRt.cards.listEntries(blockedA.id).some((e) => e.by === "captain"), "Shared answer must stay with First Mate");
      const closedDecision = await autoRt.executeAxi(autoMateToken, ["card", "close", decisionId, "--result", "Santa Barbara Honda"]);
      assert(closedDecision.exitCode === 0 && autoRt.cards.get(blockedA.id)?.state === "queued" && autoRt.cards.get(blockedB.id)?.state === "queued", "Explicit close should unblock both cards");
      autoRt.cards.cancelCard(blockedA.id, "Cleanup", "captain"); autoRt.cards.cancelCard(blockedB.id, "Cleanup", "captain");
      const landedCard = autoRt.cards.create({ mate: "firstmate", title: "Quiet landing check", body: "Verify landing wakes stay quiet", project: "demo-app", state: "running" });
      autoRt.cards.closeCard(landedCard.id, "Merged cleanly", "system:landing");
      assert(autoRt.cards.dequeueWakes("firstmate") === null, "Routine landing close must be quiet");
      await autoRt.stop();
      console.log("   PASS: Auto-compaction, continuous Dreaming, direct Inbox decisions & quiet routine landing verified.");
    }

    const remoteCard = runtime.cards.create({ mate: "firstmate", title: "Remote host task", body: "Runs on build-box", project: "demo-app", host: "build-box", state: "queued" });
    const claimedRemote = runtime.cards.claimNextQueued([runtime.configStore.getLocalHost().id, "build-box"], 1_000);
    assert(claimedRemote?.id === remoteCard.id && claimedRemote.state === "running" && claimedRemote.attempts === 1 && runtime.cards.renewLease(remoteCard.id, -1_000) && runtime.reapExpiredLeases() === 1 && runtime.cards.get(remoteCard.id)?.state === "queued", "First lease reap failed");
    const claimed2 = runtime.cards.claimCard(remoteCard.id, 60_000)!;
    runtime.cards.suspendWorker(remoteCard.id, claimed2.epoch);
    assert(claimed2.attempts === 2 && runtime.reapExpiredLeases(Date.now() + 86_400_000) === 0, "Suspended claim must survive downtime");
    runtime.cards.renewLease(remoteCard.id, -1_000);
    assert(runtime.reapExpiredLeases() === 1 && runtime.cards.claimCard(remoteCard.id, -1_000)!.attempts === 3 && runtime.reapExpiredLeases() === 1 && runtime.cards.get(remoteCard.id)?.state === "held" && runtime.cards.get(remoteCard.id)?.holder === "firstmate", "Attempt cap reap failed");
    runtime.cards.cancelCard(remoteCard.id, "Cleanup", "captain");
    const parkCard = runtime.cards.create({ mate: "firstmate", title: "Survive restart test", body: "Verify graceful shutdown parks running claim without burning attempts", project: "demo-app", state: "queued" });
    assert(runtime.cards.claimNextQueued([runtime.configStore.getLocalHost().id], 60_000, [parkCard.id]) === null, "claimNextQueued exclude failed");
    const claimedPark = runtime.cards.claimCard(parkCard.id, 60_000)!;
    runtime.cards.suspendWorker(parkCard.id, claimedPark.epoch, "Checkpointed before daemon restart");
    assert(claimedPark.attempts === 1 && runtime.cards.get(parkCard.id)?.leaseUntil === null && runtime.cards.get(parkCard.id)?.state === "running", "Suspend park failed");
    server.stop(true); runtime.cards.close();
    const restarted = await createFleetInstance({ fleetHome: E2E_HOME, peerDiscovery: () => [], startScheduler: false });
    try {
      if (!LIVE) {
        const afterRestart = await restarted.routingStatus();
        const orch = afterRestart.tiers.find((t) => t.id === "orchestrator");
        const quick = afterRestart.tiers.find((t) => t.id === "quick");
        const visual = afterRestart.tiers.find((t) => t.id === "visual");
        const reviewer = afterRestart.tiers.find((t) => t.id === "reviewer");
        const bg = afterRestart.tiers.find((t) => t.id === "background");
        assert(orch?.overridden && orch.chain.includes("openai-codex/gpt-6.2-astra:low") && orch.chain.indexOf("openai-codex/gpt-6.2-astra:low") === orch.chain.length - 2, `First Mate add+keyboard reorder must persist across restart: ${JSON.stringify(orch?.chain)}`);
        assert(visual?.overridden && visual.chain[0] === "claude/claude-opus-5-6:medium", "Visual edit must persist across Fleet restart");
        assert(quick && !quick.overridden, "Quick reset must persist across Fleet restart");
        assert(reviewer?.overridden && reviewer.source === "Pi tiers.json" && reviewer.chain[0] === "claude/claude-sonnet-5-5:low", `Reviewer edit in pi tiers.json must persist across Fleet restart: ${JSON.stringify(reviewer)}`);
        assert(bg?.overridden && bg.chain[0] === "openai-codex/gpt-5.6-terra:low", `Background reorder must persist across restart: ${JSON.stringify(bg?.chain)}`);
        console.log("PASS: First Mate, Crew (edit + reset), Reviewer (pi tiers.json), and Background (reorder) persisted across Fleet restart.");
      }
      const parked = restarted.cards.get(parkCard.id)!;
      assert(parked.state === "running" && parked.attempts === 1 && parked.leaseUntil === null && !restarted.cards.listEntries(parkCard.id).some((e) => e.text.includes("Harness is closed")), "Restart recovery check failed");
      restarted.cards.cancelCard(parkCard.id, "Cleanup after restart check", "captain");
    } finally { await restarted.stop(); restarted.cards.close(); }
    await pageClosePromise;
  } finally {
    await (pageClosePromise ?? (browserPage ? browserPage.close() : pagePromise.then((p: CdpPage) => p.close()))).catch(() => {});
    server.stop(true); await runtime.stop().catch(() => {}); try { runtime.cards.close(); } catch {}
  }
}

export async function runAggregate(webBuilt: boolean) {
  try {
    if (process.argv.includes("--voice-only")) await (await import("./voice.ts")).verifyVoice(E2E_HOME);
    else if (!LIVE && !fixtureChild) await launchFastFixture(webBuilt);
    else if (process.argv.includes("--deploy-only")) await verifyDeployWatch(E2E_ROOT, SHOTS);
    else if (process.argv.includes("--triggers-only")) await verifyTriggers(E2E_ROOT);
    else if (process.argv.includes("--bash-policy-only")) await verifyBashPolicy(E2E_ROOT);
    else if (process.argv.includes("--mate-restart-only")) await verifyMateRestart(E2E_ROOT);
    else {
      const startedAt = performance.now();
      if (!LIVE) { await verifyDeployWatch(E2E_ROOT, SHOTS); await verifyTriggers(E2E_ROOT); await verifyBashPolicy(E2E_ROOT); await verifyFluidPlacement(); await verifyJarvisCore(); }
      if (!process.argv.includes("--placement-only")) {
        await verifyMateRestart(E2E_ROOT); await run(webBuilt);
        if (!process.exitCode) console.log(`[6/6] ALL E2E ASSERTIONS PASSED WITH ZERO PAGE ERRORS in ${((performance.now() - startedAt) / 1000).toFixed(2)}s!`);
      }
    }
  } catch (err) { console.error(err); process.exitCode = 1; } finally { fixture.close(); }
  process.exit(process.exitCode ?? 0);
}

if (import.meta.main) await runAggregate(false);
