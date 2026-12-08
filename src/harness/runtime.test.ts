import { expect, spyOn, test } from "bun:test";
import { createGitFixture } from "../../test-support/gitFixture.ts";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InputSubmissionDraft } from "@earendil-works/pi-durable";
import { readEvidence } from "../board/types.ts";
import { createFleetInstance } from "../cli.ts";
import { RepoConfigSchema } from "../config/schema.ts";
import type { DecisionQuestion } from "../decisions/decide.ts";
import { latestWorkerReport, type ReportStatus, type WorkerReport } from "../board/reports.ts";
import { installFauxE2eProviders } from "../../e2e/fauxModels.ts";
import { ReviewWorkerTools } from "./reviewWorker.ts";
import { readReviewChange } from "../runner/reviewChange.ts";
import { routeFindings } from "./reviewHandoff.ts";
import type { VerifySummary } from "../board/types.ts";

test("unavailable peer discovery produces a diagnostic instead of failing the instance", async () => {
  const root = mkdtempSync(join(tmpdir(), "fleet-no-peers-"));
  const runtime = await createFleetInstance({ fleetHome: root, startScheduler: false,
    peerDiscovery: () => { throw new Error("EPERM reading SSH config"); },
  });
  try {
    const report = await runtime.runDiagnostics();
    expect(report.discoveredPeers).toEqual([]);
    expect(report.issues).toContainEqual(expect.objectContaining({ id: "peer-discovery", detail: "EPERM reading SSH config" }));
    expect(runtime.discoverPeers()).toEqual([]);
  } finally {
    runtime.cards.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a legacy captain parent chases to First Mate, who can return the decision with guidance", async () => {
  const root = mkdtempSync(join(tmpdir(), "fleet-return-"));
  let runtime: Awaited<ReturnType<typeof createFleetInstance>> | undefined;
  try {
    writeFileSync(join(root, "fleet.yaml"), JSON.stringify({ piAuthPath: join(root, "auth.json"), piTiersPath: join(root, "tiers.json"),
      lanes: [{ id: "delivery", name: "Delivery", parentMateId: "captain" }],
    }));
    runtime = await createFleetInstance({ fleetHome: root, startScheduler: false });
    const { cards } = runtime;
    const card = cards.create({ mate: "delivery", title: "Export format", body: "" });
    cards.enqueueStaleChases({ maxCount: 0, baseMs: 1, now: Date.now() + 1000 });
    expect(cards.get(card.id)?.holder).toBe("firstmate");
    const owner = runtime.mintAxiToken({ role: "mate", mateId: card.mate });
    const parent = runtime.mintAxiToken({ role: "mate", mateId: "firstmate" });
    const guidance = "Keep spreadsheet downloads.";
    const args = ["return", card.id, "--summary", guidance];
    expect((await runtime.executeAxi(owner, args)).exitCode).not.toBe(0);
    expect((await runtime.executeAxi(parent, ["return", card.id])).exitCode).not.toBe(0);
    expect((await runtime.executeAxi(parent, args)).exitCode).toBe(0);
    expect(cards.get(card.id)?.holder).toBe(card.mate);
    expect(cards.nextWakeBatch(card.mate)?.notes).toContainEqual(expect.stringContaining(guidance));
    expect(cards.listEntries(card.id)).toContainEqual(expect.objectContaining({ by: "firstmate", text: guidance }));
  } finally {
    runtime?.cards.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test.each(["firstmate", "delivery"])('%s requests captain confirmation before relaxing project safety', async (mateId) => {
  const root = mkdtempSync(join(tmpdir(), "fleet-safety-change-"));
  const runtime = await createFleetInstance({ fleetHome: root, startScheduler: false, peerDiscovery: false });
  try {
    runtime.configStore.upsertRepo(RepoConfigSchema.parse({ id: "app", name: "App", path: root, mergePolicy: "ask_always" }));
    const mate = runtime.mintAxiToken({ role: "mate", mateId });
    const reply = await runtime.executeAxi(mate, ["setup", "update-repo", "--id", "app", "--merge-policy", "auto"]);
    expect(reply.exitCode).toBe(0);
    expect(reply.stdout).toContain("status: pending");
    const card = runtime.cards.list()[0]!;
    expect(card).toMatchObject({ project: "app", holder: mateId === "firstmate" ? "captain" : mateId });
    expect(reply.stdout).toContain(mateId === "firstmate" ? "Requested captain confirmation" : `fleet escalate ${card.id}`);
    expect(card.cardUi?.pendingChange?.patch.mergePolicy).toBe("auto");
    expect(runtime.configStore.getRepo("app")?.mergePolicy).toBe("ask_always");
  } finally {
    runtime.cards.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("the mate can surface a single review choice and settle the rest without re-asking", async () => {
  const root = mkdtempSync(join(tmpdir(), "fleet-mate-review-"));
  let runtime: Awaited<ReturnType<typeof createFleetInstance>> | undefined;
  try {
    writeFileSync(join(root, "fleet.yaml"), JSON.stringify({ piAuthPath: join(root, "auth.json"), piTiersPath: join(root, "tiers.json") }));
    runtime = await createFleetInstance({ fleetHome: root, startScheduler: false });
    const { cards } = runtime;
    runtime.configStore.upsertLane({ id: "engineering", name: "Engineering", description: "", tier: "orchestrator", allowedRepos: [] });
    runtime.configStore.upsertLane({ id: "delivery", name: "Delivery", description: "", tier: "orchestrator", allowedRepos: [], parentMateId: "engineering" });
    const parent = runtime.mintAxiToken({ role: "mate", mateId: "engineering" });
    const builder = cards.create({ mate: "delivery", title: "Builder", body: "Update exports", state: "running" });
    const head = "a".repeat(40);
    const finding = { severity: "warning", action: "ask-user", file: "src/export.ts", line: 7, text: "Raw reviewer output" } as const;
    const verify: VerifySummary = { status: "failed", reviewRounds: 1, updatedAt: Date.now(), verdict: {
      head, code: "findings", risk: "medium", note: "Review findings", findings: [
        { ...finding, id: "format" }, { ...finding, id: "time" }, { ...finding, id: "name" }, { ...finding, id: "empty", action: "auto-fix" },
      ],
    } };
    cards.addEntry(builder.id, { by: "system:review", kind: "verify", text: "Review history marker" });
    expect(routeFindings(cards, builder, verify)).toBe(true);
    expect(cards.list({ holder: "captain" })).toEqual([]);
    expect(cards.list()).toHaveLength(1);
    const mate = runtime.mintAxiToken({ role: "mate", mateId: builder.mate });
    const other = runtime.mintAxiToken({ role: "mate", mateId: "firstmate" });
    const ask = ["emit", "--card", builder.id, "--review-finding", "format", "--title", "Export format", "--summary", "Should downloads stay in spreadsheet format?", "--recommendation", "Keep spreadsheet downloads.", "--actions", JSON.stringify([
      { id: "as-built", label: "Keep spreadsheet downloads", isDefault: true, effect: "decline" },
      { id: "pdf", label: "Switch downloads to PDF", effect: "reply" },
    ])];
    expect((await runtime.executeAxi(mate, ["merge", builder.id])).stdout).toContain("Waiting for delivery to handle review questions");
    expect((await runtime.executeAxi(other, ask)).stdout).toContain("status: failed");
    expect((await runtime.executeAxi(mate, ask)).stdout).toContain("Only First Mate");
    expect((await runtime.executeAxi(other, ["escalate", builder.id])).exitCode).not.toBe(0);
    expect((await runtime.executeAxi(mate, ["escalate", builder.id, "--summary", "Unresolved export format"])).exitCode).toBe(0);
    expect(cards.get(builder.id)?.holder).toBe("engineering");
    expect((await runtime.executeAxi(other, ask)).stdout).toContain("status: failed");
    expect((await runtime.executeAxi(parent, ["escalate", builder.id])).exitCode).toBe(0);
    expect(cards.get(builder.id)?.holder).toBe("firstmate");
    expect((await runtime.executeAxi(other, ask)).stdout).toContain("status: surfaced");
    const question = cards.get(builder.id)!;
    expect(question).toMatchObject({ holder: "captain", cardUi: { summary: "Should downloads stay in spreadsheet format?" } });
    expect((await runtime.executeAxi(mate, ask)).stdout).toContain("status: failed");
    await runtime.resolveCaptainCard(builder.id, { promptId: "stale", actionId: "as-built" });
    expect(cards.get(builder.id)?.holder).toBe("captain");
    await runtime.resolveCaptainCard(builder.id, { promptId: question.cardUi!.promptId, actionId: "as-built" });
    expect(cards.get(builder.id)).toMatchObject({ state: "held", holder: builder.mate, cardUi: { actions: [] } });
    expect(cards.listEntries(builder.id)).toContainEqual(expect.objectContaining({ by: "captain", kind: "answer", meta: { reviewIds: ["format"], head, reviewDisposition: "declined" } }));
    expect((await runtime.executeAxi(mate, ["review", builder.id, "--finding", "format", "--fix", "Switch to PDF"])).exitCode).not.toBe(0);
    expect((await runtime.executeAxi(mate, ["review", builder.id, "--finding", "time", "--fix", "Use the timezone from the charter"])).exitCode).toBe(0);
    expect((await runtime.executeAxi(mate, ["review", builder.id, "--finding", "name", "--decline", "The captain wants names unchanged"])).exitCode).toBe(0);
    expect(cards.get(builder.id)).toMatchObject({ state: "queued", attempts: 0, verify: { awaitingReviewAnswers: false } });
    expect(cards.nextWakeBatch(builder.mate)).toBeNull();
    const directive = cards.listEntries(builder.id).find((e) => e.by === "system:review-fix")!.text;
    for (const text of ["Review history marker", "Keep spreadsheet downloads", "Use the timezone from the charter", "The captain wants names unchanged", '"id":"empty"']) expect(directive).toContain(text);
    const repeated = { ...verify, verdict: { ...verify.verdict!, findings: [{ ...finding, id: "format" }, { ...finding, id: "name", action: "auto-fix" as const }] } };
    expect(routeFindings(cards, cards.get(builder.id)!, repeated)).toBe(false);
    expect(cards.listEntries(builder.id).filter((e) => e.by === "system:review-fix")).toHaveLength(1);
  } finally {
    runtime?.cards.close();
    rmSync(root, { recursive: true, force: true });
  }
});

function fixture(f: ReturnType<typeof createGitFixture>) {
  const { root, git } = f;
  const path = join(root, "repo");
  const worktreePath = join(root, "worktree");
  const baseBranch = "fixture-base";
  const branchName = "fleet/builder";
  mkdirSync(path);
  f.init(path, baseBranch);
  git(path, "config", "user.name", "Fleet Test");
  git(path, "config", "user.email", "test@example.invalid");
  git(path, "commit", "--allow-empty", "-m", "Base commit");
  const base = git(path, "rev-parse", "HEAD");
  f.worktree(path, worktreePath, branchName);
  writeFileSync(join(worktreePath, "change.txt"), "Builder change\n");
  git(worktreePath, "add", "change.txt");
  git(worktreePath, "commit", "-m", "Builder change");

  writeFileSync(join(root, "fleet.yaml"), JSON.stringify({ piAuthPath: join(root, "auth.json"), piTiersPath: join(root, "tiers.json") }));
  return { path, worktreePath, baseBranch, branchName, base };
}

// Seed an already-delivered report without inducing a new wake in gate fixtures.
function seedBuilderReport(cards: Awaited<ReturnType<typeof createFleetInstance>>["cards"], cardId: string, fields: Pick<WorkerReport, "commit" | "evidence"> = {}) {
  const card = cards.get(cardId)!;
  cards.addEntry(cardId, {
    by: `worker:${cardId}`, kind: "report", text: "Builder checks completed",
    meta: { report: { ...fields, status: "done", stateAfter: card.state, epoch: card.epoch, checks: [{ command: "git diff --check", result: "pass" }] } },
  });
}

for (const scenario of ["code", "proof", "missing conversation"] as const) test(`restart during independent review: ${scenario}`, async () => {
  const f = createGitFixture();
  const { root, git } = f;
  const { path, worktreePath, branchName, baseBranch } = fixture(f);
  const reopen = () => createFleetInstance({ fleetHome: root, startScheduler: false });
  let rt = await reopen();
  try {
    const repo = RepoConfigSchema.parse({ id: "fixture", name: "Fixture", path, baseBranch, mergePolicy: "auto", rigor: "careful", review_reviewer_per_round: "fresh" });
    rt.configStore.upsertRepo(repo);
    const builder = rt.cards.create({ mate: "firstmate", state: "held", holder: "firstmate", project: repo.id, title: "Builder", body: "Add change" });
    rt.cards.updateExecution(builder.id, { worktreePath, branchName });
    const change = await readReviewChange(worktreePath, baseBranch);
    const verdict = { code: "clear", risk: "low", note: "OK", findings: [], head: change.head };
    if (scenario === "proof") rt.cards.addEntry(builder.id, { by: "system:review", kind: "verify", text: "Code clear", meta: { round: { base: change.base, fingerprint: change.fingerprint, round: 1, model: "test/model", verdict } } });
    seedBuilderReport(rt.cards, builder.id, { commit: change.head, evidence: "ran live" });
    const started = Promise.withResolvers<void>();
    const waiting = Promise.withResolvers<never>();
    const inputs: { requestId: string; content: string }[] = [];
    const submitVerdict = async (id: string) => expect((await rt["reviewTools"].execute(id, ["verdict", JSON.stringify(verdict)])).exitCode).toBe(0);
    const model = async () => ({ provider: "test", modelId: "model", family: "other", thinkingLevel: "low", tier: "default" } as const);
    rt.router.resolveReviewer = model;
    rt["harness"] = {
      createConversation: async () => ({ id: 42, submit: async (input: typeof inputs[number]) => ({ wait: async () => {
        inputs.push(input);
        if (scenario === "proof") await submitVerdict("42"); // Tool committed before the durable turn settled.
        started.resolve();
        return waiting.promise;
      } }) }),
      close: async () => waiting.reject(new Error("Harness is closed")),
    } as never;
    const token = rt.mintAxiToken({ role: "mate", mateId: builder.mate });
    const reply = rt.executeAxi(token, ["merge", builder.id]);
    await started.promise;
    expect(rt.cards.enqueueStaleChases({ baseMs: 1, now: Date.now() + 60_000 })).toBe(0);
    await rt.stop();
    await reply;
    expect(rt.cards.pendingWakesByMate()).toEqual([]);
    expect(rt.cards.get(builder.id)?.verify).toBeNull();
    rt.cards.close();

    rt = await reopen();
    rt.router.resolveReviewer = model;
    const restored = (id: number) => ({ id, configure: async (change: unknown) => { expect(change).toEqual({ maxTurns: null }); }, submit: async (input: typeof inputs[number]) => ({ wait: async () => {
      inputs.push(input);
      if (scenario !== "proof") await submitVerdict(String(id));
      return { status: "done" };
    } }) });
    rt["harness"] = {
      conversation: async (id: number) => { expect(id).toBe(42); return scenario === "missing conversation" ? undefined : restored(id); },
      createConversation: async () => { expect(scenario).toBe("missing conversation"); return restored(43); },
    } as never;
    rt["resumeMergeGates"](); // The same startup hook used before harness.resume(), without running the scheduler.
    await Promise.all(rt["mergeGates"].values());
    expect(inputs).toHaveLength(2);
    if (scenario !== "missing conversation") expect(inputs[1]).toEqual(inputs[0]);
    const card = rt.cards.get(builder.id)!;
    expect(card.verify?.reviewRounds).toBe(1);
    expect(card.state).toBe(scenario === "proof" ? "done" : "queued");
    if (scenario === "proof") expect(git(path, "rev-parse", baseBranch)).toBe(change.head);
    expect(rt.cards.pendingWakesByMate()).toEqual([]);
    expect(rt.cards.gateCheckpoints("merge").size + rt.cards.gateCheckpoints("review").size).toBe(0);
  } finally {
    rt.cards.close();
    f.close();
  }
});

test.each(["land", "landing failure", "missing proof"] as const)("careful merge with a legacy review card: %s", async outcome => {
  const f = createGitFixture();
  const { root, git } = f;
  const { path, worktreePath, branchName, baseBranch, base } = fixture(f);
  const rt = await createFleetInstance({ fleetHome: root, startScheduler: false });
  try {
    const repo = RepoConfigSchema.parse({ id: "fixture", name: "Fixture", path, baseBranch, mergePolicy: "auto", rigor: "careful" });
    rt.configStore.upsertRepo(repo);
    const builder = rt.cards.create({ mate: "firstmate", project: repo.id, title: "Builder", body: "Add change" });
    rt.cards.updateExecution(builder.id, { branchName, worktreePath });
    // Existing installations can have a review child still held by its mate.
    const review = rt.cards.create({ mate: builder.mate, branchFrom: builder.id, project: repo.id, state: "held", createdBy: "system:review", title: "Review", body: "Independent review" });
    const head = git(worktreePath, "rev-parse", "HEAD");
    const prompts: string[] = [];
    const conversation = { id: 42, configure: async (change: unknown) => { expect(change).toEqual({ maxTurns: null }); }, submit: async ({ content }: { content: string }) => ({ wait: async () => {
      prompts.push(content);
      const verdict = { code: "clear", risk: "low", note: "OK", findings: [], head };
      expect((await rt["reviewTools"].execute("42", ["verdict", JSON.stringify(verdict)])).exitCode).toBe(0);
      return { status: "done" };
    } }) };
    rt.router.resolveReviewer = async () => ({ provider: "test", modelId: "model", family: "other", thinkingLevel: "low", tier: "default" });
    rt["harness"] = { createConversation: async () => conversation, conversation: async () => conversation } as never;

    expect(rt.cards.claimCard(builder.id)).not.toBeNull();
    seedBuilderReport(rt.cards, builder.id, { commit: head });
    expect(await rt["runMergeGate"](builder.id, { allowRunning: true })).toMatchObject({ status: "pending", message: expect.stringContaining("live proof") });
    expect(rt.cards.get(review.id)).toMatchObject({ state: "held", holder: "reviewer", kindSource: "host:review" });
    expect(rt.cards.get(builder.id)).toMatchObject({ state: "queued", holder: "worker", verify: { verdict: { code: "clear", head } } });
    expect(rt.cards.listEntries(builder.id)).toContainEqual(expect.objectContaining({ by: "system:review-fix", meta: { proofHead: head } }));
    expect(git(path, "rev-parse", baseBranch)).toBe(base);

    expect(rt.cards.claimCard(builder.id)).not.toBeNull();
    seedBuilderReport(rt.cards, builder.id, { commit: head, ...(outcome !== "missing proof" ? { evidence: "Opened change.txt and confirmed the builder's change." } : {}) });
    if (outcome === "landing failure") writeFileSync(join(path, "change.txt"), "Local file blocks landing\n");
    const result = await rt["runMergeGate"](builder.id, { allowRunning: true });
    if (outcome === "land") {
      expect(result.status).toBe("merged");
      expect(rt.cards.get(builder.id)).toMatchObject({ state: "done", verify: { status: "merged", verifiedHead: head, proofAccepted: true } });
      expect(git(path, "rev-parse", baseBranch)).toBe(head);
    } else {
      expect(result.status).toBe("failed");
      expect(rt.cards.get(builder.id)).toMatchObject({ state: "held", holder: builder.mate });
      const actor = outcome === "landing failure" ? "system:landing" : "system:review";
      expect(rt.cards.listEntries(builder.id)).toContainEqual(expect.objectContaining({ by: actor, kind: "escalation" }));
      expect(git(path, "rev-parse", baseBranch)).toBe(base);
    }
    expect(prompts[0]).toContain("Independent review");
    if (outcome === "missing proof") expect(prompts).toHaveLength(1);
    else expect(prompts[1]).toContain("Independent live-proof review");
  } finally {
    rt.cards.close();
    f.close();
  }
});

test("restart after git fast-forward reconciles the landing instead of failing empty-diff verification", async () => {
  const f = createGitFixture();
  const { root, git } = f;
  const { path, worktreePath, branchName, baseBranch } = fixture(f);
  const runtime = await createFleetInstance({ fleetHome: root, startScheduler: false });
  try {
    const repo = RepoConfigSchema.parse({ id: "fixture", name: "Fixture", path, baseBranch });
    runtime.configStore.upsertRepo(repo);
    const card = runtime.cards.create({ mate: "firstmate", title: "Land", body: "Land the change", project: repo.id, state: "held", holder: "firstmate" });
    const head = git(worktreePath, "rev-parse", "HEAD");
    runtime.cards.updateExecution(card.id, { branchName, worktreePath, verify: { status: "landing", verifiedHead: head, reviewRounds: 0, updatedAt: Date.now() } });
    runtime.cards.checkpointGate(card.id, "merge", { epoch: card.epoch, state: card.state, holder: card.holder, options: {} });
    git(path, "merge", "--ff-only", head);
    runtime["resumeMergeGates"]();
    await Promise.all(runtime["mergeGates"].values());
    expect(runtime.cards.get(card.id)).toMatchObject({ state: "done", verify: { status: "merged", verifiedHead: head } });
    expect(runtime.cards.gateCheckpoints("merge").size).toBe(0);
  } finally {
    runtime.cards.close();
    f.close();
  }
});

test("standard fleet merge uses typed report fields, not prose", async () => {
  const f = createGitFixture();
  const { root, git } = f;
  let runtime: Awaited<ReturnType<typeof createFleetInstance>> | undefined;
  try {
    const { path, worktreePath, baseBranch, branchName, base } = fixture(f);
    runtime = await createFleetInstance({ fleetHome: root, startScheduler: false });
    const repo = RepoConfigSchema.parse({ id: "fixture", name: "Fixture", path, baseBranch, mergePolicy: "ask_always", rigor: "standard" });
    runtime.configStore.upsertRepo(repo);
    const card = runtime.cards.create({ mate: "firstmate", title: "Builder task", body: "Add change.txt", project: repo.id });
    runtime.cards.updateExecution(card.id, { branchName, worktreePath });
    const claimed = runtime.cards.claimCard(card.id)!;
    const worker = runtime.mintAxiToken({ role: "worker", mateId: card.mate, cardId: card.id, convId: "worker-test", epoch: claimed.epoch });
    const mate = runtime.mintAxiToken({ role: "mate", mateId: card.mate });
    expect((await runtime.executeAxi(worker, ["handoff", "--summary", "Verified: all tests passed."])).exitCode).toBe(0);
    expect(latestWorkerReport(runtime.cards.listEntries(card.id), claimed.epoch)?.report.status).toBe("done");
    expect((await runtime.executeAxi(mate, ["merge", card.id])).stdout).toContain("Verification evidence is required");

    for (const [commit, result, expected] of [
      [base, "pass", "does not match current HEAD"],
      [git(worktreePath, "rev-parse", "HEAD"), "fail", "failing check: git diff --check"],
      [git(worktreePath, "rev-parse", "HEAD"), "pass", "firstmate notified to request captain approval"],
    ] as const) {
      runtime.cards.queue(card.id);
      const next = runtime.cards.claimCard(card.id)!;
      const token = runtime.mintAxiToken({ role: "worker", mateId: card.mate, cardId: card.id, convId: "worker-test", epoch: next.epoch });
      expect((await runtime.executeAxi(token, ["report", "--status", "done", "--summary", "Implemented change", "--commit", commit, "--checks", `git diff --check=${result} bun test=pass`])).exitCode).toBe(0);
      const recorded = latestWorkerReport(runtime.cards.listEntries(card.id), next.epoch)?.report;
      expect(recorded).toMatchObject({ commit, checks: [{ command: "git diff --check", result }, { command: "bun test", result: "pass" }] });
      runtime.cards.addEntry(card.id, { by: `worker:${card.id}`, kind: "reply", text: "This prose is not verification evidence." });
      expect((await runtime.executeAxi(mate, ["merge", card.id])).stdout).toContain(expected);
    }
    expect(runtime.cards.get(card.id)?.verify?.status).toBe("passed");
    expect(git(path, "rev-parse", baseBranch)).toBe(base);
  } finally {
    runtime?.cards.close();
    f.close();
  }
});

function fixtureReviewer(runtime: Awaited<ReturnType<typeof createFleetInstance>>, assignedHead: () => string, verdict: (round: number) => "clear" | "blocked" = () => "clear") {
  const tools = new ReviewWorkerTools((s) => s);
  const prompts: InputSubmissionDraft["content"][] = [];
  const conv = {
    id: 42,
    configure: async () => {},
    submit: async ({ content }: InputSubmissionDraft) => {
      prompts.push(content);
      return { wait: async () => {
        const result = await tools.execute("42", ["verdict", JSON.stringify({ head: assignedHead(), code: verdict(prompts.length), risk: "low", note: "Fixture verdict", findings: [] })]);
        expect(result.exitCode).toBe(0);
        return { status: "done" };
      } };
    },
  };
  Object.assign(runtime, { reviewTools: tools, harness: { createConversation: async () => conv, conversation: async () => conv } });
  spyOn(runtime.router, "resolveReviewer").mockResolvedValue({ provider: "test", modelId: "reviewer", thinkingLevel: "low", tier: "default", family: "other" });
  return prompts;
}

test.each(["closed", "merged", "no-checks", "ci-fix"])("PR delivery uses reviewed branch and queue: %s", async scenario => {
  const root = mkdtempSync(join(tmpdir(), "fleet-pr-"));
  const oldPath = process.env.PATH;
  const { path, worktreePath, branchName, baseBranch, base } = fixture(root);
  const rt = await createFleetInstance({ fleetHome: root, startScheduler: false });
  try {
    git(root, "init", "--bare", "origin");
    git(join(root, "origin"), "config", "user.name", "Test GitHub");
    git(join(root, "origin"), "config", "user.email", "test@example.invalid");
    git(path, "remote", "add", "origin", join(root, "origin"));
    git(path, "push", "origin", baseBranch);
    const head = git(worktreePath, "rev-parse", "HEAD");
    const url = "https://github.com/example/fixture/pull/1";
    // Fake GitHub's merger writes only to the isolated bare origin. The
    // managed clone must learn about that commit through upstream sync.
    writeFileSync(join(root, "gh"), `#!/bin/sh
set -eu
cd "$(dirname "$0")"
case "$*" in
  "auth status") ;;
  "repo view "*) echo example/fixture ;;
  "pr --repo example/fixture list "*) ;;
  "pr --repo example/fixture create "*) printf '%s' "$*" > body; echo ${url} ;;
  "pr --repo example/fixture edit "*) ;;
  "pr view "*)
    ci=$(cat ci)
    test "$ci" != OUTAGE || exit 1
    rollup='[]'
    if test "$ci" != EMPTY; then rollup=$(printf '[{"state":"%s","context":"build"}]' "$ci"); fi
    printf '{"headRefName":"${branchName}","baseRefName":"${baseBranch}","isCrossRepository":false,"headRefOid":"%s","state":"%s","mergeStateStatus":"%s","statusCheckRollup":%s}\\n' "$(git --git-dir=origin rev-parse refs/heads/${branchName})" "$(cat state)" "$(cat protection)" "$rollup" ;;
  "pr merge ${url} --squash --match-head-commit ${head}") squash=$(git --git-dir=origin commit-tree ${head}^{tree} -p ${base} -m 'GitHub squash'); git --git-dir=origin update-ref refs/heads/${baseBranch} "$squash" ${base}; echo MERGED > state ;;
  *) exit 1 ;;
esac\n`, { mode: 0o700 });
    process.env.PATH = root + ":" + oldPath;
    writeFileSync(join(root, "state"), "OPEN");
    writeFileSync(join(root, "ci"), "EMPTY");
    writeFileSync(join(root, "protection"), "CLEAN");
    const repo = RepoConfigSchema.parse({ id: "fixture", name: "Fixture", path, baseBranch, delivery: "pr", mergePolicy: scenario === "merged" ? "ask_always" : "auto", rigor: scenario === "merged" ? "careful" : "standard" });
    rt.configStore.upsertRepo(repo);
    const card = rt.cards.create({ mate: "firstmate", title: "Title", body: "Task summary", project: repo.id });
    rt.cards.updateExecution(card.id, { branchName, worktreePath });
    fixtureReviewer(rt, () => git(worktreePath, "rev-parse", "HEAD"));
    rt.cards.claimCard(card.id);
    seedBuilderReport(rt.cards, card.id, { commit: head, evidence: "Tests green" });
    expect(await rt["runMergeGate"](card.id, { allowRunning: true })).toMatchObject({ status: "pending" });
    if (scenario === "merged") {
      expect(rt.cards.get(card.id)?.prUrl).toBeNull(); // waiting for careful live proof
      rt.cards.claimCard(card.id);
      seedBuilderReport(rt.cards, card.id, { commit: head, evidence: "Tests green; exercised the fixture." });
      await rt["runMergeGate"](card.id, { allowRunning: true });
      expect(rt.cards.get(card.id)).toMatchObject({ prUrl: url, holder: card.mate, verify: { proofAccepted: true } });
      expect(rt.cards.mergeQueue.list(repo.id)).toHaveLength(0);
      rt.cards.hold(card.id, "captain", { by: "firstmate" });
      await rt.resolveCaptainCard(card.id, { actionId: "merge" });
    }
    const body = readFileSync(join(root, "body"), "utf8");
    for (const s of ["Title", "Task summary", "Tests green", card.id]) expect(body).toContain(s);
    expect(body).not.toContain("Fixture verdict");
    expect(rt.cards.get(card.id)).toMatchObject({ prUrl: url, holder: "merge-queue", verify: { verdict: { code: "clear" }, pull: { ci: "pending" } } });
    expect(git(path, "rev-parse", baseBranch)).toBe(base);
    expect(readFileSync(join(root, "state"), "utf8")).toBe("OPEN"); // empty rollup just after publish is not green
    writeFileSync(join(root, "ci"), "OUTAGE");
    await rt["drainQueue"](repo);
    expect(rt.cards.get(card.id)?.holder).toBe("merge-queue");
    writeFileSync(join(root, "ci"), scenario === "ci-fix" ? "FAILURE" : "SUCCESS");
    if (scenario === "merged") {
      writeFileSync(join(root, "protection"), "BLOCKED");
      await rt["drainQueue"](repo);
      expect(rt.cards.get(card.id)?.verify?.pull?.waitingForApproval).toBe(true);
      expect(readFileSync(join(root, "state"), "utf8")).toBe("OPEN");
      writeFileSync(join(root, "protection"), "CLEAN");
      const next = rt.cards.create({ mate: "firstmate", title: "Wait for builder", body: "Reconcile", project: repo.id });
      rt.cards.mergeQueue.admit({ project: repo.id, id: next.id, phase: "builder", kind: "card", head, approval: null });
    }
    if (scenario === "no-checks") {
      // An unprotected project may legitimately have no checks. Simulate a
      // restart/poll after the head's durable registration grace has elapsed.
      const verify = rt.cards.get(card.id)!.verify!;
      rt.cards.updateExecution(card.id, { verify: { ...verify, pull: { ...verify.pull!, publishedAt: Date.now() - 300_000 } } });
      writeFileSync(join(root, "ci"), "EMPTY");
      git(join(root, "origin"), "config", "receive.denyDeletes", "true");
    }
    if (scenario === "closed") writeFileSync(join(root, "state"), "CLOSED");
    await rt["drainQueue"](repo);
    if (scenario === "merged" || scenario === "no-checks") {
      await rt["drainQueue"](repo);
      expect(rt.cards.get(card.id)).toMatchObject({ state: "done", verify: { pull: { state: "merged" } } });
      expect(git(path, "rev-parse", baseBranch)).not.toBe(head);
      expect(git(path, "log", "-1", "--format=%s", baseBranch)).toBe("GitHub squash");
      if (scenario === "merged") expect(git(path, "ls-remote", "origin", branchName)).toBe("");
      else expect(rt.cards.listEntries(card.id)).toContainEqual(expect.objectContaining({ text: expect.stringContaining("check remote branch cleanup") }));
    } else if (scenario === "closed") {
      expect(rt.cards.get(card.id)).toMatchObject({ state: "held", holder: card.mate, verify: { pull: { state: "closed" } } });
    } else {
      expect(rt.cards.get(card.id)).toMatchObject({ state: "queued", holder: "worker", verify: { pull: { ci: "failed" } } });
      expect(rt.cards.listEntries(card.id)).toContainEqual(expect.objectContaining({ by: "system:review-fix", text: expect.stringContaining("build") }));
      git(worktreePath, "commit", "--amend", "-qm", "Rewritten fix");
      const rewritten = git(worktreePath, "rev-parse", "HEAD");
      expect(rewritten).not.toBe(head);
      for (let i = 0; i < 2; i++) {
        rt.cards.claimCard(card.id);
        seedBuilderReport(rt.cards, card.id, { commit: rewritten, evidence: "Tests green" });
        await rt["runMergeGate"](card.id, { allowRunning: true });
      }
      expect(rt.cards.get(card.id)).toMatchObject({ state: "held", holder: card.mate });
      expect(rt.cards.listEntries(card.id)).toContainEqual(expect.objectContaining({ text: expect.stringContaining("CI fix limit reached") }));
      expect(git(join(root, "origin"), "rev-parse", branchName)).toBe(rewritten);
    }
  } finally {
    process.env.PATH = oldPath;
    rt.cards.close();
    rmSync(root, { recursive: true, force: true });
  }
});

async function evidenceFixture(run: (f: {
  root: string; worktreePath: string; cardId: string; head: string;
  git: ReturnType<typeof createGitFixture>["git"];
  runtime: Awaited<ReturnType<typeof createFleetInstance>>; worker: string; mate: string;
}) => Promise<void>) {
  const f = createGitFixture();
  const { root, git } = f;
  let runtime: Awaited<ReturnType<typeof createFleetInstance>> | undefined;
  try {
    const { path, worktreePath, baseBranch, branchName, base } = fixture(f);
    const head = git(worktreePath, "rev-parse", "HEAD");
    runtime = await createFleetInstance({ fleetHome: root, startScheduler: false });
    const repo = RepoConfigSchema.parse({ id: "fixture", name: "Fixture", path, baseBranch, mergePolicy: "ask_always", rigor: "careful" });
    runtime.configStore.upsertRepo(repo);
    const card = runtime.cards.create({ mate: "firstmate", title: "Builder task", body: "Add change.txt", project: repo.id });
    runtime.cards.updateExecution(card.id, { branchName, worktreePath });
    const claimed = runtime.cards.claimCard(card.id)!;
    const worker = runtime.mintAxiToken({ role: "worker", mateId: card.mate, cardId: card.id, convId: "worker-test", epoch: claimed.epoch });
    const mate = runtime.mintAxiToken({ role: "mate", mateId: card.mate });
    await run({ root, git, worktreePath, head, cardId: card.id, runtime, worker, mate });
    expect(git(path, "rev-parse", baseBranch)).toBe(base);
  } finally {
    runtime?.cards.close();
    f.close();
  }
}

test("same-head host evidence is attributed, scrubbed, and reviewed before the merge gate clears", async () => {
  await evidenceFixture(async ({ root, runtime, worker, mate, cardId, head }) => {
    const prompts = fixtureReviewer(runtime, () => head);
    const sample = "sample-secret-fixture-value";
    runtime.secretStore.set("fixture", "FIXTURE", sample);
    const log = join(root, `${sample},run.log`);
    const screenshot = join(root, "run.png");
    writeFileSync(log, `PASS: change.txt read live. Hidden value: ${sample}`);
    // 1px PNG with a tEXt comment containing the sample secret.
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAAI3RFWHRjb21tZW50AHNhbXBsZS1zZWNyZXQtZml4dHVyZS12YWx1ZXULU8MAAAAMSURBVHicY/jPwAAAAwEBAMn+ku8AAAAASUVORK5CYII=", "base64");
    expect(png.includes(sample)).toBe(true);
    writeFileSync(screenshot, png);
    const args = ["evidence", cardId, "--summary", `Host E2E passed: opened change.txt. ${sample}`, "--file", log, "--file", screenshot, "--host", "p620", "--command", `test-live ${sample}`];

    expect(await runtime.executeAxi(worker, args)).toMatchObject({ exitCode: 1, stdout: expect.stringContaining("Only mates and the captain") });
    expect(runtime.cards.listEntries(cardId).filter((e) => e.kind === "evidence")).toEqual([]);
    expect(await runtime.executeAxi(mate, args)).toMatchObject({ exitCode: 0, stdout: expect.stringContaining(head) });
    const entry = runtime.cards.listEntries(cardId).find((e) => e.kind === "evidence")!;
    const evidence = readEvidence(entry)!;
    expect(entry.by).toBe("mate:firstmate");
    expect(evidence).toMatchObject({ kind: "live-proof", head, host: "p620", command: "test-live [REDACTED:FIXTURE]" });
    expect(evidence.files.map(({ name, mime }) => [name, mime])).toEqual([["[REDACTED:FIXTURE],run.log", "text/plain"], ["run.png", "image/png"]]);
    expect(JSON.stringify(entry)).not.toContain(sample);
    for (const file of evidence.files) expect(readFileSync(join(runtime.configStore.evidenceDir, cardId, file.id)).includes(sample)).toBe(false);
    const cardView = (await runtime.executeAxi(mate, ["card", cardId])).stdout;
    expect(cardView).toContain("live-proof");
    expect(cardView).toContain("mate:firstmate");
    expect(cardView).toContain(head);

    runtime.cards.hold(cardId, "firstmate");
    const merge = await runtime.executeAxi(mate, ["merge", cardId]);
    expect(merge.stdout).toContain("firstmate notified to request captain approval");
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContainEqual(expect.objectContaining({ type: "text", text: expect.stringContaining("Live proof attributed to mate:firstmate") }));
    expect(prompts[1]).toContainEqual(expect.objectContaining({ type: "text", text: expect.stringContaining("PASS: change.txt read live.") }));
    expect(prompts[1]).toContainEqual(expect.objectContaining({ type: "image", mimeType: "image/png" }));
    expect(runtime.cards.get(cardId)?.verify).toMatchObject({ status: "passed", verifiedHead: head, proofAccepted: true });
  });
});

test("stale live proof and same-head checks do not satisfy the live proof gate", async () => {
  await evidenceFixture(async ({ git, worktreePath, runtime, worker, mate, cardId, head }) => {
    expect((await runtime.executeAxi(mate, ["evidence", cardId, "--summary", "Host proof at old head"])).exitCode).toBe(0);
    git(worktreePath, "commit", "--allow-empty", "-m", "Move HEAD without changing the patch");
    const newHead = git(worktreePath, "rev-parse", "HEAD");
    expect(newHead).not.toBe(head);
    const prompts = fixtureReviewer(runtime, () => newHead, (round) => round === 2 ? "blocked" : "clear");
    expect((await runtime.executeAxi(mate, ["evidence", cardId, "--summary", "Tests passed", "--kind", "checks"])).exitCode).toBe(0);
    expect((await runtime.executeAxi(worker, ["handoff", "--summary", "Checks passed; cannot run live proof in sandbox.", "--checks", "bun test=pass"])).exitCode).toBe(0);
    const merge = await runtime.executeAxi(mate, ["merge", cardId]);
    expect(merge.stdout).toContain("Awaiting live proof");
    expect(prompts).toHaveLength(1);
    expect(runtime.cards.get(cardId)?.verify).toMatchObject({ status: "running", verifiedHead: newHead, proofAccepted: false });

    runtime.cards.hold(cardId, "firstmate");
    expect((await runtime.executeAxi(mate, ["evidence", cardId, "--summary", "Ran an incomplete live check"])).exitCode).toBe(0);
    expect((await runtime.executeAxi(mate, ["merge", cardId])).stdout).toContain("Review blocked");
    expect(runtime.cards.get(cardId)?.verify?.status).toBe("failed");
    expect((await runtime.executeAxi(mate, ["merge", cardId])).stdout).toContain("Review blocked");
    expect(prompts).toHaveLength(2);

    expect((await runtime.executeAxi(mate, ["evidence", cardId, "--summary", "Confirmed change.txt contents in a live run"])).exitCode).toBe(0);
    expect((await runtime.executeAxi(mate, ["merge", cardId])).stdout).toContain("firstmate notified to request captain approval");
    expect(prompts).toHaveLength(3);
    expect(runtime.cards.get(cardId)?.verify).toMatchObject({ status: "passed", verifiedHead: newHead, proofAccepted: true });
  });
});

test("declined builder releases its slot; unsafe upstream wakes once and can retry with unrelated edits", async () => {
  const f = createGitFixture();
  const { root, git } = f;
  const { path, worktreePath, baseBranch } = fixture(f);
  const rt = await createFleetInstance({ fleetHome: root, startScheduler: false });
  try {
    const repo = RepoConfigSchema.parse({ id: "fixture", name: "Fixture", path, baseBranch });
    rt.configStore.upsertRepo(repo);
    const queue = rt.cards.mergeQueue;
    const head = git(worktreePath, "rev-parse", "HEAD");
    const card = rt.cards.create({ project: repo.id, mate: "firstmate", title: "Builder", body: "Change" });
    rt.cards.hold(card.id, card.mate, { by: card.mate, cardUi: {
      summary: "Land?", uiState: {}, actions: [
        { id: "merge", label: "Merge", effect: "merge", style: "primary", declines: false, isDefault: true },
        { id: "decline", label: "Decline", effect: "decline", style: "danger", declines: true, isDefault: false },
      ],
    } });
    queue.admit({ project: repo.id, id: card.id, kind: "card", head, phase: "builder", approval: null });
    const upstream = { project: repo.id, id: "origin/" + baseBranch + "@" + head, kind: "upstream", head, phase: "ready", approval: null } as const;
    await rt["drainQueue"](repo);
    expect(queue.list(repo.id)[0]?.phase).toBe("pending");

    rt.cards.hold(card.id, "captain", { by: "firstmate" });
    await rt["drainQueue"](repo);
    expect(queue.list(repo.id)[0]).toMatchObject({ id: card.id, phase: "pending" });
    await rt.resolveCaptainCard(card.id, { actionId: "decline" });
    expect(rt.cards.get(card.id)).toMatchObject({ state: "held", holder: card.mate });
    writeFileSync(join(path, "notes"), "tracked"); git(path, "add", "notes"); git(path, "commit", "-m", "Notes");
    const localHead = git(path, "rev-parse", "HEAD");
    git(path, "switch", "-c", "captain-side");
    writeFileSync(join(path, "notes"), "unsaved notes");
    writeFileSync(join(path, "change.txt"), "captain draft");
    queue.admit(upstream);
    await rt["drainQueue"](repo);
    await rt["drainQueue"](repo);
    expect(queue.list(repo.id)).toEqual([{ ...upstream, phase: "blocked" }]);
    expect(git(path, "rev-parse", baseBranch)).toBe(localHead);
    expect(readFileSync(join(path, "change.txt"), "utf8")).toBe("captain draft");
    expect(rt.cards.nextWakeBatch("firstmate")?.notes.filter(n => n.includes(upstream.id))).toHaveLength(1);

    renameSync(join(path, "change.txt"), join(path, "my-draft.txt"));
    git(path, "switch", "captain-side");
    expect(rt.manageQueue(repo.id, upstream.id, "retry")).toBe(true);
    await rt["drainQueue"](repo);
    expect(queue.list(repo.id)).toEqual([]);
    expect(git(path, "branch", "--show-current")).toBe(baseBranch);
    expect(git(path, "show", "HEAD:change.txt")).toBe("Builder change");
    expect(readFileSync(join(path, "my-draft.txt"), "utf8")).toBe("captain draft");
    expect(readFileSync(join(path, "notes"), "utf8")).toBe("unsaved notes");
  } finally { rt.cards.close(); f.close(); }
});

test("project queue reserves the builder's place, permits captain edits, and resumes an interrupted landing", async () => {
  const f = createGitFixture();
  const { root, git } = f;
  const {path,worktreePath,baseBranch,branchName} = fixture(f);
  const reopen = () => createFleetInstance({fleetHome:root,startScheduler:false});
  let rt = await reopen();
  try {
    const repo = RepoConfigSchema.parse({id:"fixture",name:"Fixture",path,baseBranch,mergePolicy:"auto",rigor:"quick"});
    rt.configStore.upsertRepo(repo);
    const make = (wt:string, branch:string) => {
      const c = rt.cards.create({project:repo.id,mate:"firstmate",title:branch,body:"Change",state:"held",holder:"firstmate"});
      rt.cards.updateExecution(c.id,{worktreePath:wt,branchName:branch});
      return c.id;
    };
    const head = make(worktreePath,branchName);
    const original = await readReviewChange(worktreePath,baseBranch);
    rt.cards.updateExecution(head,{rigor:"careful"});
    rt.cards.addEntry(head,{by:"system:review",kind:"verify",text:"Original review",meta:{round:{
      round:1, model:"test/model", base:original.base, fingerprint:original.fingerprint, proofAccepted:true,
      verdict:{code:"clear",risk:"low",head:original.head,note:"OK",findings:[]}
    }}});
    seedBuilderReport(rt.cards, head, { commit: original.head });
    git(path,"commit","--allow-empty","-m","Local advance");
    expect((await rt["runMergeGate"](head)).status).toBe("pending");
    const add = async (name:string) => {
      const wt = join(root,name);
      f.worktree(path,wt,name);
      writeFileSync(join(wt,name),name); git(wt,"add",name); git(wt,"commit","-m",name);
      const id = make(wt,name);
      expect((await rt["runMergeGate"](id)).status).toBe("pending");
      return id;
    };
    const second = await add("second"), removed = await add("removed");
    const ids = () => rt.cards.mergeQueue.list(repo.id).map(r => r.id);
    expect(ids()).toEqual([head,second,removed]);
    const mate = rt.mintAxiToken({ role: "mate", mateId: "firstmate" });
    const inspection = await rt.executeAxi(mate, ["queue", repo.id]);
    expect(inspection.exitCode).toBe(0);
    expect(inspection.stdout.indexOf(head)).toBeLessThan(inspection.stdout.indexOf(second));
    expect(inspection.stdout).toContain(second);
    expect(rt.manageQueue(repo.id,second,"up")).toBe(false);
    const queueAction = (action: string, id: string) => rt.executeAxi(mate, ["queue", action, repo.id, id]);
    expect((await queueAction("up", removed)).exitCode).toBe(0);
    expect(ids()).toEqual([head,removed,second]);
    expect((await queueAction("down", removed)).exitCode).toBe(0);
    expect(ids()).toEqual([head,second,removed]);
    expect((await queueAction("yield", second)).exitCode).toBe(0);
    expect(ids()).toEqual([head,removed,second]);
    expect(rt.manageQueue(repo.id,removed,"remove")).toBe(true);
    expect(rt.cards.get(removed)?.holder).toBe("firstmate");

    const origin = join(root,"origin");
    f.clone(path,origin); git(origin,"config","user.name","Fixture"); git(origin,"config","user.email","fleet@example.invalid");
    git(path,"remote","add","origin",origin);
    writeFileSync(join(origin,"upstream"),"incoming"); git(origin,"add","upstream"); git(origin,"commit","-m","Incoming change");
    await rt["observeUpstream"](repo);
    expect(rt.cards.mergeQueue.list(repo.id).map(r=>r.kind)).toEqual(["card","card","upstream"]);

    const rebase = async (id:string,wt:string) => {
      expect(rt.cards.claimCard(id)?.state).toBe("running");
      git(wt,"rebase",baseBranch);
      return rt["runMergeGate"](id,{allowRunning:true});
    };
    expect(rt.cards.claimCard(head)?.state).toBe("running");
    git(worktreePath,"rebase",baseBranch);
    writeFileSync(join(worktreePath,"resolution"),"updated patch"); git(worktreePath,"add","resolution"); git(worktreePath,"commit","--amend","--no-edit");
    const reviewed = git(worktreePath,"rev-parse","HEAD");
    const prompts:string[] = [];
    rt.router.resolveReviewer = async () => ({provider:"test",modelId:"model",family:"other",thinkingLevel:"low",tier:"default"} as const);
    const reviewer = {id:42, configure: async (change: unknown) => { expect(change).toEqual({ maxTurns: null }); }, submit:async ({content}:{content:string})=>({wait:async ()=>{
      prompts.push(content);
      const verdict = {code:"clear",risk:"low",head:reviewed,note:"OK",findings:[]};
      expect((await rt["reviewTools"].execute("42",["verdict",JSON.stringify(verdict)])).exitCode).toBe(0);
      return {status:"done"};
    }})};
    rt["harness"] = {createConversation:async()=>reviewer,conversation:async()=>reviewer} as never;
    seedBuilderReport(rt.cards, head, { commit: reviewed });
    expect((await rt["runMergeGate"](head,{allowRunning:true})).status).toBe("pending");
    expect(prompts[0]).toContain(`Read changes since ${original.head}`);
    expect(ids()[0]).toBe(second);
    expect(rt.cards.mergeQueue.list(repo.id).at(-1)).toMatchObject({ id: head, phase: "pending" });
    rt.cards.claimCard(head);
    seedBuilderReport(rt.cards, head, { commit: reviewed, evidence: "exercised the resolution" });
    expect((await rt["runMergeGate"](head,{allowRunning:true})).status).toBe("merged");
    expect(prompts[1]).toContain("Independent live-proof review");
    expect(rt.cards.get(second)?.holder).toBe("merge-queue");
    await rt["drainQueue"](repo);
    expect(rt.cards.get(second)?.holder).toBe("worker");
    // Lose the process between the Git ref change and card.done.
    spyOn(rt.cards,"closeCard").mockImplementationOnce(() => { throw Error("power loss"); });
    await expect(rebase(second,join(root,"second"))).rejects.toThrow("power loss");
    expect(git(path,"rev-parse","HEAD")).toBe(git(join(root,"second"),"rev-parse","HEAD"));
    git(path,"commit","--allow-empty","-m","External commit during restart");
    rt.cards.close();
    rt = await reopen();
    expect(ids()[0]).toBe(second);
    await rt["drainQueue"](repo);
    expect(ids()).toEqual([]);
    expect(rt.cards.get(second)?.state).toBe("done");
    expect(git(path,"show","HEAD:second")).toBe("second");
    expect(git(path,"show","HEAD:upstream")).toBe("incoming");
    expect(git(path,"show","HEAD:change.txt")).toBe("Builder change");
  } finally { rt.cards.close(); f.close(); }
}, 30_000);

test.each(["review fix", "non-rebase grace", "rebase timeout", "mate yield"] as const)("queue lands a ready follower while the builder is still busy: %s", async (scenario) => {
  const f = createGitFixture();
  const { root, git } = f;
  const { path, worktreePath, baseBranch, branchName } = fixture(f);
  const rt = await createFleetInstance({ fleetHome: root, startScheduler: false });
  try {
    const repo = RepoConfigSchema.parse({ id: "fixture", name: "Fixture", path, baseBranch, mergePolicy: "auto", rigor: "quick" });
    rt.configStore.upsertRepo(repo);
    const queue = rt.cards.mergeQueue;
    const make = (wt: string, branch: string) => {
      const c = rt.cards.create({ project: repo.id, mate: "firstmate", title: branch, body: "Change", state: "held", holder: "firstmate" });
      rt.cards.updateExecution(c.id, { worktreePath: wt, branchName: branch });
      return c.id;
    };
    const builder = make(worktreePath, branchName);
    git(path, "commit", "--allow-empty", "-m", "Advance base");
    expect((await rt["runMergeGate"](builder)).status).toBe("pending");
    const slot = queue.list(repo.id)[0]!;
    expect(slot).toMatchObject({ id: builder, phase: "builder" });
    const rebase = rt.cards.listEntries(builder).findLast(e => e.by === "system:landing-rebase")!;
    // Model a non-mechanical assignment (for example a conflicting rebase).
    const assignedAt = scenario === "non-rebase grace"
      ? rt.cards.addEntry(builder, { by: rebase.by, kind: "status", text: rebase.text, meta: { ...rebase.meta, mechanical: false } }).createdAt
      : rebase.createdAt;
    expect(rt.cards.claimCard(builder)?.state).toBe("running");

    const followerWorktree = join(root, "follower");
    f.worktree(path, followerWorktree, "follower");
    writeFileSync(join(followerWorktree, "follower.txt"), "Ready to land");
    git(followerWorktree, "add", "follower.txt");
    git(followerWorktree, "commit", "-m", "Follower");
    const follower = make(followerWorktree, "follower");
    expect((await rt["runMergeGate"](follower)).status).toBe("pending");
    expect(queue.list(repo.id).map(r => r.phase)).toEqual(["builder", "ready"]);

    if (scenario === "review fix") {
      rt.cards.addEntry(builder, { by: "system:review-fix", kind: "status", text: "Apply the review findings." });
      await rt["drainQueue"](repo);
    } else if (scenario === "mate yield") {
      const stranger = rt.mintAxiToken({ role: "mate", mateId: "other" });
      const mate = rt.mintAxiToken({ role: "mate", mateId: "firstmate" });
      const args = ["queue", "yield", repo.id, builder];
      expect((await rt.executeAxi(stranger, args)).exitCode).toBe(1);
      expect((await rt.executeAxi(mate, args)).exitCode).toBe(0);
      await rt["drainQueue"](repo);
    } else {
      const deadline = assignedAt + (scenario === "rebase timeout" ? 10 : 2) * 60_000;
      const now = spyOn(Date, "now").mockReturnValue(deadline - 1);
      try {
        await rt["drainQueue"](repo);
        expect(queue.list(repo.id).map(r => r.phase)).toEqual(["builder", "ready"]);
        now.mockReturnValue(deadline);
        await rt["drainQueue"](repo);
      } finally { now.mockRestore(); }
    }
    expect(rt.cards.get(builder)?.state).toBe("running");
    expect(rt.cards.get(follower)?.state).toBe("done");
    expect(git(path, "show", "HEAD:follower.txt")).toBe("Ready to land");
    expect(queue.list(repo.id)).toEqual([{ ...slot, phase: "pending" }]);
    // No implicit re-admission while the builder keeps working.
    await rt["drainQueue"](repo);
    expect(queue.list(repo.id)).toEqual([{ ...slot, phase: "pending" }]);
    git(worktreePath, "rebase", baseBranch);
    expect((await rt["runMergeGate"](builder, { allowRunning: true })).status).toBe("merged");
    expect(git(path, "show", "HEAD:change.txt")).toBe("Builder change");
    expect(queue.list(repo.id)).toEqual([]);
  } finally { rt.cards.close(); f.close(); }
}, 20_000);

test.each(["upstream", "local base and missing conversation", "captain approval", "conflict", "rebase cap"] as const)("landing rebase: %s", async (scenario) => {
  const f = createGitFixture();
  const { root, git } = f;
  let runtime: Awaited<ReturnType<typeof createFleetInstance>> | undefined;
  try {
    const origin = join(root, "origin");
    const path = join(root, "repo");
    const worktreePath = join(root, "worktree");
    const baseBranch = "fixture-base";
    const branchName = "fleet/builder";
    const missing = scenario === "local base and missing conversation";
    const captainApproval = scenario === "captain approval";
    const conflict = scenario === "conflict";
    const capped = scenario === "rebase cap";
    const careful = scenario === "upstream";
    const initUser = (cwd: string) => {
      git(cwd, "config", "user.name", "Fleet Test");
      git(cwd, "config", "user.email", "test@example.invalid");
    };
    const commitFile = (cwd: string, file: string, content: string) => {
      writeFileSync(join(cwd, file), content);
      git(cwd, "add", file);
      git(cwd, "commit", "-m", `Update ${file}`);
      return git(cwd, "rev-parse", "HEAD");
    };
    mkdirSync(origin);
    f.init(origin, baseBranch);
    initUser(origin);
    commitFile(origin, "task.txt", "Original\n");
    f.clone(origin, path);
    initUser(path);
    f.worktree(path, worktreePath, branchName);
    const before = commitFile(worktreePath, "task.txt", "Builder\n");
    const change = await readReviewChange(worktreePath, baseBranch);
    const advanced = commitFile(missing ? path : origin, conflict ? "task.txt" : "upstream.txt", "New base work\n");

    writeFileSync(join(root, "fleet.yaml"), JSON.stringify({ piAuthPath: join(root, "auth.json"), piTiersPath: join(root, "tiers.json") }));
    const fleet = runtime = await createFleetInstance({ fleetHome: root, startScheduler: false });
    const repo = RepoConfigSchema.parse({ id: "fixture", name: "Fixture", path, baseBranch, mergePolicy: captainApproval ? "ask_always" : "auto", rigor: careful ? "careful" : "standard" });
    fleet.configStore.upsertRepo(repo);
    const card = fleet.cards.create({ mate: "firstmate", title: "Builder task", body: "Update task.txt", project: repo.id });
    fleet.cards.updateExecution(card.id, { branchName, worktreePath, conversationId: "42" });
    fleet.cards.claimCard(card.id);
    seedBuilderReport(fleet.cards, card.id, { commit: before });
    if (careful) {
      fleet.cards.addEntry(card.id, { by: "system:review", kind: "verify", text: "Clear before base moved.", meta: {
        round: { verdict: { code: "clear", head: before, risk: "low", note: "Clear", findings: [] }, proofAccepted: true, round: 1, base: change.base, fingerprint: change.fingerprint, model: "fixture/reviewer" },
      } });
      fleet.cards.hold(card.id, card.mate, { by: "system:landing", initiatedBy: card.mate });
      fleet.cards.setWait(card.id, card.mate, { reason: `upstream ${baseBranch} moved; rebase pending` });
    }

    spyOn(fleet.router, "resolve").mockResolvedValue({ provider: "openai", modelId: "fixture", thinkingLevel: "off", tier: "default", family: "openai" });
    spyOn(fleet.decisions, "classifyTaskTier").mockResolvedValue({ value: "standard" } as never);
    const prompts: string[] = [];
    const conversation = {
      id: missing ? 43 : 42,
      configure: async () => {},
      watch: async () => ({ value: { entries: [] }, start() {}, async stop() {} }),
      submit: async ({ content }: { content: string }) => {
        prompts.push(content);
        return { wait: async () => {
          const running = fleet.cards.get(card.id)!;
          const worker = fleet.mintAxiToken({ role: "worker", mateId: card.mate, cardId: card.id, convId: String(conversation.id), epoch: running.epoch });
          if (conflict) {
            expect(() => git(worktreePath, "rebase", advanced)).toThrow();
            git(worktreePath, "rebase", "--abort");
            expect((await fleet.executeAxi(worker, ["report", "--status", "blocked", "--summary", "Cannot safely reconcile task.txt with upstream."])).exitCode).toBe(0);
          } else {
            if (!capped) {
              git(worktreePath, "rebase", advanced);
              git(worktreePath, "diff", "--check", advanced);
            }
            expect((await fleet.executeAxi(worker, ["report", "--status", "done", "--summary", "Checked candidate", "--commit", git(worktreePath, "rev-parse", "HEAD"), "--checks", "git diff --check=pass"])).exitCode).toBe(0);
          }
          return { status: "done", type: "input" };
        } };
      },
      commit: async () => ({ model: [{ content: [{ type: "text", text: "Checks passed." }] }] }),
    };
    const lookup = { conversation: async (id: number) => id === 42 && !missing ? conversation : undefined,
      createConversation: async ({ agent }: { agent: { cwd: string } }) => {
        expect(missing).toBe(true);
        expect(agent.cwd).toBe(worktreePath);
        return conversation;
      },
    };
    fleet["harness"] = lookup as never;
    const lookupSpy = spyOn(lookup, "conversation");
    const configureSpy = spyOn(conversation, "configure");
    const createSpy = spyOn(lookup, "createConversation");
    expect(await fleet["runMergeGate"](card.id, { allowRunning: true })).toMatchObject({ status: "pending" });
    if (captainApproval) {
      expect(fleet.cards.get(card.id)).toMatchObject({ state: "held", holder: card.mate });
      const batch = fleet.cards.nextWakeBatch(card.mate)!;
      expect(batch.notes).toContainEqual(expect.stringContaining("project requires captain approval"));
      fleet.cards.acknowledgeWakeBatch(card.mate, batch.id, batch.notes);
      const mate = fleet.mintAxiToken({ role: "mate", mateId: card.mate });
      const emit = await fleet.executeAxi(mate, ["emit", "--card", card.id, "--title", "Merge builder change", "--summary", "Verification passed; approve landing?"]);
      expect(emit.stdout).toContain("status: surfaced");
      await fleet.resolveCaptainCard(card.id, { actionId: "merge" });
      const decision = fleet.cards.nextWakeBatch(card.mate)!;
      expect(decision.notes).toEqual([`${card.id} captain decision: Merge into ${baseBranch}`]);
      fleet.cards.acknowledgeWakeBatch(card.mate, decision.id, decision.notes);
    }
    expect(fleet.cards.get(card.id)).toMatchObject({ state: "queued", holder: "worker", wait: null, worktreePath, conversationId: "42" });
    expect(fleet.cards.pendingWakesByMate()).toEqual([]);
    expect(git(worktreePath, "rev-parse", "HEAD")).toBe(before);
    expect(git(worktreePath, "rev-parse", `${advanced}^{commit}`)).toBe(advanced);
    expect(await fleet["runMergeGate"](card.id)).toMatchObject({ status: "pending", message: expect.stringContaining("Builder work queued") });

    const attempts = capped ? 3 : 1;
    for (let i = 0; i < attempts; i++) {
      const claimed = fleet.cards.claimNextQueued()!;
      expect(claimed.id).toBe(card.id);
      await fleet.runWorkerCard(claimed);
    }
    expect(lookupSpy).toHaveBeenCalledWith(42, expect.anything());
    expect(configureSpy).toHaveBeenCalledTimes(missing ? 0 : attempts);
    expect(createSpy).toHaveBeenCalledTimes(missing ? 1 : 0);
    expect(prompts).toHaveLength(attempts);
    for (const prompt of prompts) {
      expect(prompt).toContain(`Rebase your branch onto the new base commit ${advanced}`);
      expect(prompt).toContain("Resolve any conflicts preserving both");
      expect(prompt).toContain("Re-run the relevant checks");
      expect(prompt).toContain("fleet-worker report --status done");
    }
    if (missing) expect(prompts[0]).toContain(card.body);
    if (conflict || capped) {
      expect(fleet.cards.mergeQueue.list(repo.id)).toEqual([]);
      expect(fleet.cards.get(card.id)).toMatchObject({ state: "held", holder: card.mate });
      const wake = fleet.cards.nextWakeBatch(card.mate)!;
      expect(wake.notes).toContainEqual(expect.stringContaining(conflict ? "Cannot safely reconcile task.txt" : "Builder could not reconcile the same base after 3 attempts"));
      fleet.cards.acknowledgeWakeBatch(card.mate, wake.id, wake.notes);
      expect(fleet.cards.nextWakeBatch(card.mate)).toBeNull();
      expect(git(path, "rev-parse", baseBranch)).toBe(advanced);
    } else {
      const landed = git(path, "rev-parse", baseBranch);
      expect(fleet.cards.get(card.id)).toMatchObject({ state: "done", conversationId: missing ? "43" : "42", verify: { status: "merged", verifiedHead: landed } });
      expect(git(path, "rev-parse", `${landed}^`)).toBe(advanced);
      expect(git(path, "show", `${landed}:task.txt`)).toBe("Builder");
      expect(git(path, "show", `${landed}:upstream.txt`)).toBe("New base work");
      expect(fleet.cards.nextWakeBatch(card.mate)).toBeNull();
      expect(fleet.cards.pendingWakesByMate()).toEqual([]);
      if (careful) expect(fleet.cards.listEntries(card.id).some((e) => e.text.includes("carried clear verdict"))).toBe(true);
    }
  } finally {
    runtime?.cards.close();
    f.close();
  }
});

test("missing a report nudges the same conversation, then records a synthetic stopped report", async () => {
  const f = createGitFixture();
  const { root, git } = f;
  let runtime: Awaited<ReturnType<typeof createFleetInstance>> | undefined;
  try {
    const path = join(root, "repo");
    mkdirSync(path);
    f.init(path);
    git(path, "-c", "user.name=Fleet Test", "-c", "user.email=test@fleet.local", "commit", "--allow-empty", "-m", "Base");
    writeFileSync(join(root, "fleet.yaml"), JSON.stringify({ piAuthPath: join(root, "auth.json"), piTiersPath: join(root, "tiers.json") }));
    runtime = await createFleetInstance({
      fleetHome: root, startScheduler: false, pollIntervalMs: 60_000,
      beforeStart: (inst) => installFauxE2eProviders(inst.router.models),
    });
    runtime.configStore.upsertRepo(RepoConfigSchema.parse({ id: "fixture", name: "Fixture", path, baseBranch: "main" }));
    // Skip unrelated host discovery (including the operator's SSH config).
    const diagnostics = spyOn(runtime.diagnostics, "run").mockResolvedValueOnce(undefined as never);
    try { await runtime.start(); } finally { diagnostics.mockRestore(); }
    const card = runtime.cards.create({ mate: "firstmate", title: "No handoff fixture", body: "Only return a plain reply", project: "fixture" });
    const claimed = runtime.cards.claimCard(card.id)!;
    await runtime.runWorkerCard(claimed);
    const live = runtime.cards.get(card.id)!;
    const entries = runtime.cards.listEntries(card.id);
    expect(live).toMatchObject({ state: "held", holder: "firstmate", attempts: 1, epoch: claimed.epoch });
    expect(live.conversationId).not.toBeNull();
    expect(entries.flatMap((entry) => entry.meta?.continuation ?? [])).toEqual([1, 2, 3]);
    expect(latestWorkerReport(entries, live.epoch)).toMatchObject({
      entry: { by: "system:runner", text: "OK" }, report: { status: "stopped", stateAfter: "held" },
    });
    expect(runtime.cards.nextWakeBatch(card.mate)?.notes).toEqual([expect.stringContaining(`${card.id} stopped: OK (card now held)`)]);
  } finally {
    await runtime?.stop();
    runtime?.cards.close();
    f.close();
  }
}, 15_000);

test("worker decisions stay with their mate and First Mate gets the matched prior answer on emit", async () => {
  const root = mkdtempSync(join(tmpdir(), "fleet-repeat-decision-"));
  let runtime: Awaited<ReturnType<typeof createFleetInstance>> | undefined;
  try {
    writeFileSync(join(root, "fleet.yaml"), JSON.stringify({ piAuthPath: join(root, "auth.json"), piTiersPath: join(root, "tiers.json") }));
    runtime = await createFleetInstance({ fleetHome: root, startScheduler: false });
    const { cards } = runtime;
    const builder = cards.create({ mate: "engineering", project: "fixture", title: "Choose cache policy", body: "Apply an approved cache policy" });
    const prior = cards.create({ mate: "firstmate", project: "fixture", branchFrom: builder.id, title: "Cache policy", body: "Should the cache be retained?", state: "done" });
    cards.addEntry(prior.id, { by: "captain", kind: "decision", text: "Keep the cache" });
    const other = cards.create({ mate: "firstmate", project: "fixture", title: "Release day", body: "Which day?", state: "done" });
    cards.addEntry(other.id, { by: "captain", kind: "decision", text: "Release Tuesday" });
    const claimed = cards.claimCard(builder.id)!;
    const worker = runtime.mintAxiToken({ role: "worker", cardId: builder.id, mateId: builder.mate, convId: "decision-worker", epoch: claimed.epoch });
    const lane = runtime.mintAxiToken({ role: "mate", mateId: builder.mate });
    const firstmate = runtime.mintAxiToken({ role: "mate", mateId: "firstmate" });
    const classify = spyOn(runtime.decisions, "decide").mockImplementation(async <T extends string>(q: DecisionQuestion<T>) => {
      expect(q.id).toBe("repeat-decision");
      expect(q.state.previousDecisions).toEqual([
        expect.objectContaining({ key: "prior_1", cardId: other.id }),
        expect.objectContaining({ key: "prior_2", cardId: prior.id }),
      ]);
      expect(q.criteria).toHaveProperty("prior_2");
      return { value: "prior_2" as T, outcome: "answered", source: "test", latencyMs: 0 };
    });
    const report = await runtime.executeAxi(worker, ["report", "--status", "needs-decision", "--summary", "Choose a cache policy", "--needs", "Retain or remove the cache?"]);
    expect(report.exitCode).toBe(0);
    expect(cards.get(builder.id)).toMatchObject({ state: "held", holder: "engineering" });
    expect(classify).not.toHaveBeenCalled();

    const emit = ["emit", "--title", "Cache policy", "--summary", "Should we retain the cache?"];
    expect((await runtime.executeAxi(lane, [...emit, "--card", builder.id])).stdout).toContain("Only First Mate emits");
    expect((await runtime.executeAxi(lane, ["escalate", builder.id, "--summary", "Retain the cache?"])).exitCode).toBe(0);
    expect(cards.get(builder.id)).toMatchObject({ state: "held", holder: "firstmate" });
    expect(classify).not.toHaveBeenCalled();
    for (const args of [emit, [...emit, "--card", builder.id]]) {
      const response = await runtime.executeAxi(firstmate, args);
      expect(response.stdout).toContain(`captain already decided this in ${prior.id}`);
      expect(response.stdout).toContain("Keep the cache");
      expect(response.stdout).not.toContain("Release Tuesday");
    }
    expect(classify).toHaveBeenCalledTimes(2);
    expect(cards.list({ holder: "captain" })).toHaveLength(0);
    expect(cards.get(builder.id)).toMatchObject({ state: "held", holder: "firstmate" });
    const override = await runtime.executeAxi(firstmate, [...emit, "--card", builder.id, "--force-ask"]);
    expect(override.stdout).toContain("surfaced to captain");
    expect(classify).toHaveBeenCalledTimes(2);
    expect(cards.get(builder.id)).toMatchObject({ state: "held", holder: "captain" });
  } finally {
    runtime?.cards.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("reports map all statuses, batch quiet lines, and wake once when a pause expires", async () => {
  const root = mkdtempSync(join(tmpdir(), "fleet-report-status-"));
  let runtime: Awaited<ReturnType<typeof createFleetInstance>> | undefined;
  try {
    writeFileSync(join(root, "fleet.yaml"), JSON.stringify({ piAuthPath: join(root, "auth.json"), piTiersPath: join(root, "tiers.json") }));
    runtime = await createFleetInstance({ fleetHome: root, startScheduler: false });
    const { cards } = runtime;
    const expected = {
      working: ["running", false], note: ["running", false], resolved: ["running", false], "in-review": ["running", false],
      paused: ["held", false], merged: ["held", false], done: ["held", true], blocked: ["held", true],
      "needs-decision": ["held", true], failed: ["held", true], stopped: ["held", true],
    } as const satisfies Record<ReportStatus, readonly [string, boolean]>;
    const expires = Date.now() + 60_000;
    let pausedId = "";
    for (const status of Object.keys(expected) as ReportStatus[]) {
      const [state, wakes] = expected[status];
      const card = cards.create({ mate: status, title: status, body: "Status fixture", state: "queued" });
      const claimed = cards.claimCard(card.id)!;
      const worker = runtime.mintAxiToken({ role: "worker", mateId: card.mate, cardId: card.id, convId: `conv-${status}`, epoch: claimed.epoch });
      const args = ["report", "--status", status, "--summary", "Observed\n  one thing", "--needs", "A follow-up",
        "--pr", "https://github.com/fleet/project/pull/42", "--commit", "a".repeat(40), "--reply-to", "e-example"];
      if (status === "paused") {
        pausedId = card.id;
        for (const invalid of [[], ["--until", "tomorrow"], ["--until", new Date(0).toISOString()], ["--until", new Date(Date.now() + 90_000_000).toISOString()]]) {
          expect((await runtime.executeAxi(worker, [...args, ...invalid])).exitCode).toBe(2);
        }
        args.push("--until", new Date(expires).toISOString());
      }
      const res = await runtime.executeAxi(worker, args);
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain(`Reported ${status}. ${card.id} is now ${state}.`);
      expect(cards.get(card.id)).toMatchObject({ state, holder: card.mate, wait: status === "paused" ? expect.objectContaining({ until: expires }) : null });
      expect(cards.pendingWakesByMate().some((wake) => wake.mate === card.mate)).toBe(wakes);
      if (state === "held") expect((await runtime.executeAxi(worker, args)).exitCode).toBe(1);
      if (wakes) expect(cards.nextWakeBatch(card.mate)?.notes).toEqual([
        `[fleet] ${card.id} ${status}: Observed one thing (aaaaaaaaaaaa) (https://github.com/fleet/project/pull/42) (card now held) (needs A follow-up) (replies e-example)`,
      ]);
    }
    expect(cards.nextWakeBatch("paused")).toBeNull();
    cards.enqueueStaleChases({ now: expires - 1 });
    expect(cards.nextWakeBatch("paused")).toBeNull();
    cards.enqueueStaleChases({ now: expires });
    cards.enqueueStaleChases({ now: expires });
    expect(cards.get(pausedId)).toMatchObject({ state: "held", wait: null });
    expect(cards.nextWakeBatch("paused")?.notes).toEqual([
      expect.stringContaining(`${pausedId} paused: Observed one thing`),
      expect.stringContaining(`${pausedId} paused-expired: Observed one thing`),
    ]);
  } finally {
    runtime?.cards.close();
    rmSync(root, { recursive: true, force: true });
  }
});
