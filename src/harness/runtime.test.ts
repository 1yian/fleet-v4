import { expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFleetInstance } from "../cli.ts";
import { RepoConfigSchema } from "../config/schema.ts";
import { readReviewChange } from "../runner/reviewChange.ts";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();

test("standard fleet merge accepts a worker handoff as verification evidence", async () => {
  const root = mkdtempSync(join(tmpdir(), "fleet-merge-evidence-"));
  let runtime: Awaited<ReturnType<typeof createFleetInstance>> | undefined;
  try {
    const path = join(root, "repo");
    const worktreePath = join(root, "worktree");
    const baseBranch = "fixture-base";
    const branchName = "fleet/fixture";
    mkdirSync(path);
    git(path, "init", "-b", baseBranch);
    git(path, "config", "user.name", "Fleet Test");
    git(path, "config", "user.email", "test@fleet.local");
    git(path, "commit", "--allow-empty", "-m", "Base commit");
    const base = git(path, "rev-parse", "HEAD");
    git(path, "worktree", "add", "-b", branchName, worktreePath);
    writeFileSync(join(worktreePath, "change.txt"), "Builder change\n");
    git(worktreePath, "add", "change.txt");
    git(worktreePath, "commit", "-m", "Builder change");

    writeFileSync(join(root, "fleet.yaml"), JSON.stringify({ piAuthPath: join(root, "auth.json"), piTiersPath: join(root, "tiers.json") }));
    runtime = await createFleetInstance({ fleetHome: root, startScheduler: false });
    const repo = RepoConfigSchema.parse({ id: "fixture", name: "Fixture", path, baseBranch, mergePolicy: "ask_always", rigor: "standard" });
    runtime.configStore.upsertRepo(repo);
    const card = runtime.cards.create({ mate: "firstmate", title: "Builder task", body: "Add change.txt", project: repo.id });
    runtime.cards.updateExecution(card.id, { branchName, worktreePath });
    const claimed = runtime.cards.claimCard(card.id)!;
    const worker = runtime.mintAxiToken({ role: "worker", mateId: card.mate, cardId: card.id, convId: "worker-test", epoch: claimed.epoch });
    const mate = runtime.mintAxiToken({ role: "mate", mateId: card.mate });
    const summary = "Verified with git diff --check; no whitespace errors.";
    expect((await runtime.executeAxi(worker, ["handoff", "--summary", summary])).exitCode).toBe(0);
    expect(runtime.cards.listEntries(card.id)).toContainEqual(expect.objectContaining({ by: `worker:${card.id}`, kind: "escalation", text: summary }));

    const merge = await runtime.executeAxi(mate, ["merge", card.id]);
    expect(merge.stdout).toContain("verified green; waiting on captain merge approval");
    expect(runtime.cards.get(card.id)?.verify?.status).toBe("passed");
    expect(git(path, "rev-parse", baseBranch)).toBe(base);
  } finally {
    runtime?.cards.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test.each(["upstream", "local base and missing conversation", "captain approval", "conflict", "rebase cap"] as const)("landing rebase: %s", async (scenario) => {
  const root = mkdtempSync(join(tmpdir(), "fleet-landing-rebase-"));
  let runtime: Awaited<ReturnType<typeof createFleetInstance>> | undefined;
  try {
    const origin = join(root, "origin");
    const path = join(root, "repo");
    const worktreePath = join(root, "worktree");
    const baseBranch = "fixture-base";
    const branchName = "fleet/fixture";
    const missing = scenario === "local base and missing conversation";
    const captainApproval = scenario === "captain approval";
    const conflict = scenario === "conflict";
    const capped = scenario === "rebase cap";
    const careful = scenario === "upstream";
    const initUser = (cwd: string) => {
      git(cwd, "config", "user.name", "Fleet Test");
      git(cwd, "config", "user.email", "test@fleet.local");
    };
    const commitFile = (cwd: string, file: string, content: string) => {
      writeFileSync(join(cwd, file), content);
      git(cwd, "add", file);
      git(cwd, "commit", "-m", `Update ${file}`);
      return git(cwd, "rev-parse", "HEAD");
    };
    git(root, "init", "-b", baseBranch, origin);
    initUser(origin);
    const base = commitFile(origin, "task.txt", "Original\n");
    git(root, "clone", origin, path);
    initUser(path);
    git(path, "worktree", "add", "-b", branchName, worktreePath);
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
    fleet.cards.addEntry(card.id, { by: `worker:${card.id}`, kind: "reply", text: "Initial checks passed." });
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
          if (conflict) {
            expect(() => git(worktreePath, "rebase", advanced)).toThrow();
            git(worktreePath, "rebase", "--abort");
            const running = fleet.cards.get(card.id)!;
            const worker = fleet.mintAxiToken({ role: "worker", mateId: card.mate, cardId: card.id, convId: String(conversation.id), epoch: running.epoch });
            expect((await fleet.executeAxi(worker, ["handoff", "--summary", "Cannot safely reconcile task.txt with upstream."])).exitCode).toBe(0);
          } else if (!capped) {
            git(worktreePath, "rebase", advanced);
            git(worktreePath, "diff", "--check", advanced);
          }
          return { status: "done", type: "input" };
        } };
      },
      commit: async () => ({ model: [{ content: [{ type: "text", text: "Checks passed.\nFLEET_DONE" }] }] }),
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
      expect(fleet.cards.get(card.id)).toMatchObject({ state: "held", holder: "captain" });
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
      expect(prompt).toContain("fleet-worker handoff");
    }
    if (missing) expect(prompts[0]).toContain(card.body);
    if (conflict || capped) {
      expect(fleet.cards.get(card.id)).toMatchObject({ state: "held", holder: card.mate });
      const wake = fleet.cards.nextWakeBatch(card.mate)!;
      expect(wake.notes).toHaveLength(1);
      expect(wake.notes[0]).toContain(conflict ? "Cannot safely reconcile task.txt" : "Exceeded 3 rebase-and-reverify landing cycles");
      fleet.cards.acknowledgeWakeBatch(card.mate, wake.id, wake.notes);
      expect(fleet.cards.nextWakeBatch(card.mate)).toBeNull();
      expect(git(path, "rev-parse", baseBranch)).toBe(base);
    } else {
      const landed = git(path, "rev-parse", baseBranch);
      expect(fleet.cards.get(card.id)).toMatchObject({ state: "done", conversationId: missing ? "43" : "42", verify: { status: "merged", verifiedHead: landed } });
      expect(git(path, "rev-parse", `${landed}^`)).toBe(advanced);
      expect(git(path, "show", `${landed}:task.txt`)).toBe("Builder");
      expect(git(path, "show", `${landed}:upstream.txt`)).toBe("New base work");
      expect(fleet.cards.pendingWakesByMate()).toEqual([]);
      if (careful) expect(fleet.cards.listEntries(card.id).some((e) => e.text.includes("carried clear verdict"))).toBe(true);
    }
  } finally {
    runtime?.cards.close();
    rmSync(root, { recursive: true, force: true });
  }
});
