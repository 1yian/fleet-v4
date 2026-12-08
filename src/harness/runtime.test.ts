import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFleetInstance } from "../cli.ts";
import { RepoConfigSchema } from "../config/schema.ts";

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
