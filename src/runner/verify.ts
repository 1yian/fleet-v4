import type { Card, VerifySummary } from "../board/types.ts";
import type { RepoConfig } from "../config/schema.ts";
import { expandHome } from "../config/store.ts";
import type { DecisionLayer } from "../decisions/decide.ts";
import type { ModelRouter } from "../router/modelRouter.ts";
import type { SecretScrubber } from "../security/secretScrubber.ts";
import type { HostSemaphore } from "./semaphore.ts";
import { getWorktreeDiff } from "./worktree.ts";

export interface VerificationOutcome {
  readonly verify: VerifySummary;
  readonly readyToMerge: boolean;
  readonly needsCaptainMerge: boolean;
  readonly reason: string;
}

export interface LandingOutcome {
  readonly status: "merged" | "conflict" | "failed";
  readonly message: string;
  readonly rebaseCycles: number;
}

const repoLandingLocks = new Map<string, Promise<void>>();

async function withRepoLandingLock<T>(repoId: string, fn: () => Promise<T>): Promise<T> {
  const prev = repoLandingLocks.get(repoId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((r) => {
    release = r;
  });
  repoLandingLocks.set(repoId, current);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (repoLandingLocks.get(repoId) === current) {
      repoLandingLocks.delete(repoId);
    }
  }
}

export async function runInternalVerification(opts: {
  readonly card: Card;
  readonly repo: RepoConfig;
  readonly worktreePath: string;
  readonly builderProvider?: string;
  readonly semaphore: HostSemaphore;
  readonly router: ModelRouter;
  readonly decisions: DecisionLayer;
  readonly scrubber: SecretScrubber;
}): Promise<VerificationOutcome> {
  const checks: Array<{ command: string; ok: boolean; durationMs: number; outputTail: string }> = [];

  for (const command of opts.repo.verifyCommands) {
    const result = await opts.semaphore.run(async () => {
      const started = Date.now();
      const proc = Bun.spawn(["/bin/sh", "-c", command], {
        cwd: opts.worktreePath,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      const combined = opts.scrubber.scrubText([stdout, stderr].filter(Boolean).join("\n").trim());
      return {
        command,
        ok: exitCode === 0,
        durationMs: Date.now() - started,
        outputTail: combined.slice(-1600),
      };
    });
    checks.push(result);
    if (!result.ok) {
      const verify: VerifySummary = {
        status: "failed",
        checks,
        reviewRounds: 0,
        reviewVerdict: "skipped",
        updatedAt: Date.now(),
      };
      return {
        verify,
        readyToMerge: false,
        needsCaptainMerge: false,
        reason: `Check failed: ${command}`,
      };
    }
  }

  const diffData = getWorktreeDiff(opts.worktreePath, opts.repo.baseBranch);
  let reviewVerdict: VerifySummary["reviewVerdict"] = "skipped";
  let reviewNotes = "";
  let reviewerModelName: string | undefined;
  let reviewRounds = 0;

  if (opts.repo.maxReviewRounds > 0 && diffData.diff.trim().length > 0) {
    const reviewerSel = await opts.router.resolveReviewer(opts.builderProvider);
    const reviewerModel = reviewerSel ? opts.router.models.getModel(reviewerSel.provider, reviewerSel.modelId) : undefined;
    if (reviewerSel && reviewerModel) {
      reviewRounds = 1;
      reviewerModelName = `${reviewerSel.provider}/${reviewerSel.modelId}`;
      const reviewPrompt = [
        "You are an independent cross-model code reviewer for Fleet.",
        `Card: ${opts.card.title}`,
        `Intent: ${opts.card.body.slice(0, 1200)}`,
        `Diff stat:\n${diffData.stat}`,
        `Diff:\n${opts.scrubber.scrubText(diffData.diff.slice(0, 14_000))}`,
        'Return JSON only: {"verdict": "approved" | "changes_requested", "notes": "concise findings"}',
      ].join("\n\n");
      try {
        const res = await opts.router.models.completeSimple(
          reviewerModel,
          { messages: [{ role: "user", content: reviewPrompt, timestamp: Date.now() }] },
          { signal: AbortSignal.timeout(45_000) },
        );
        if (res.usage) {
          opts.router.recordUsage(reviewerSel.provider, {
            inputTokens: res.usage.input,
            outputTokens: res.usage.output,
            cacheReadTokens: res.usage.cacheRead,
            costUsd: res.usage.cost?.total,
          });
        }
        const text = res.content
          .filter((b): b is { type: "text"; text: string } => b.type === "text")
          .map((b) => b.text)
          .join("")
          .trim();
        const match = /\{[\s\S]*\}/u.exec(text);
        if (match) {
          const parsed = JSON.parse(match[0]) as { verdict?: string; notes?: string };
          reviewVerdict = parsed.verdict === "changes_requested" ? "changes_requested" : "approved";
          reviewNotes = (parsed.notes ?? "").slice(0, 1000);
        } else {
          reviewVerdict = "approved";
          reviewNotes = text.slice(0, 600);
        }
      } catch (err) {
        reviewVerdict = "skipped";
        reviewNotes = err instanceof Error ? `Review skipped: ${err.message}` : "Review skipped";
      }
    }
  }

  if (reviewVerdict === "changes_requested") {
    const verify: VerifySummary = {
      status: "failed",
      checks,
      reviewRounds,
      reviewerModel: reviewerModelName,
      reviewVerdict,
      reviewNotes,
      updatedAt: Date.now(),
    };
    return {
      verify,
      readyToMerge: false,
      needsCaptainMerge: false,
      reason: `Independent review requested changes: ${reviewNotes}`,
    };
  }

  let breakingVerdict: VerifySummary["breakingVerdict"];
  let needsCaptainMerge = false;

  if (opts.repo.mergePolicy === "ask_always") {
    needsCaptainMerge = true;
  } else if (opts.repo.mergePolicy === "ask_on_breaking") {
    const gate = await opts.decisions.screenBreakingChange(
      `${diffData.stat}\n\n${diffData.diff.slice(0, 4000)}`,
      reviewNotes,
    );
    breakingVerdict = gate.value;
    needsCaptainMerge = gate.value !== "non_breaking";
  }

  const verify: VerifySummary = {
    status: "passed",
    checks,
    reviewRounds,
    reviewerModel: reviewerModelName,
    reviewVerdict,
    reviewNotes,
    breakingVerdict,
    updatedAt: Date.now(),
  };

  return {
    verify,
    readyToMerge: !needsCaptainMerge,
    needsCaptainMerge,
    reason: needsCaptainMerge
      ? opts.repo.mergePolicy === "ask_always"
        ? "Repo merge_policy is ask_always."
        : `Breaking-change gate returned ${breakingVerdict ?? "unclear"}.`
      : "Verification passed and eligible for landing.",
  };
}

export async function landBranchOnBase(opts: {
  readonly repo: RepoConfig;
  readonly worktreePath: string;
  readonly branchName: string;
  readonly maxRebaseCycles?: number;
}): Promise<LandingOutcome> {
  return withRepoLandingLock(opts.repo.id, async () => {
    const repoPath = expandHome(opts.repo.path);
    const base = opts.repo.baseBranch || "main";
    const maxCycles = opts.maxRebaseCycles ?? 5;

    for (let cycle = 0; cycle < maxCycles; cycle += 1) {
      const hasOrigin = Bun.spawnSync(["git", "-C", repoPath, "remote", "get-url", "origin"]).exitCode === 0;
      if (hasOrigin) {
        Bun.spawnSync(["git", "-C", repoPath, "fetch", "origin", base]);
      }

      const targetRef = hasOrigin && Bun.spawnSync(["git", "-C", opts.worktreePath, "rev-parse", "--verify", `origin/${base}`]).exitCode === 0
        ? `origin/${base}`
        : base;

      const behindRes = Bun.spawnSync(["git", "-C", opts.worktreePath, "rev-list", "--count", `HEAD..${targetRef}`]);
      const behindCount = Number.parseInt(behindRes.stdout.toString().trim() || "0", 10);

      if (behindCount > 0) {
        const rebase = Bun.spawnSync(["git", "-C", opts.worktreePath, "rebase", targetRef]);
        if (rebase.exitCode !== 0) {
          Bun.spawnSync(["git", "-C", opts.worktreePath, "rebase", "--abort"]);
          return {
            status: "conflict",
            message: `Rebase conflict against ${targetRef} on cycle ${cycle + 1}.`,
            rebaseCycles: cycle + 1,
          };
        }
      }

      const checkout = Bun.spawnSync(["git", "-C", repoPath, "checkout", base]);
      if (checkout.exitCode !== 0) {
        return {
          status: "failed",
          message: `Could not checkout ${base}: ${checkout.stderr.toString().trim()}`,
          rebaseCycles: cycle,
        };
      }

      const merge = Bun.spawnSync(["git", "-C", repoPath, "merge", "--ff-only", opts.branchName]);
      if (merge.exitCode === 0) {
        return {
          status: "merged",
          message: `Fast-forward landed ${opts.branchName} onto ${base} (cycles: ${cycle}).`,
          rebaseCycles: cycle,
        };
      }

      const nonFfMerge = Bun.spawnSync([
        "git",
        "-C",
        repoPath,
        "merge",
        "--no-ff",
        "-m",
        `Merge ${opts.branchName} into ${base}`,
        opts.branchName,
      ]);
      if (nonFfMerge.exitCode === 0) {
        return {
          status: "merged",
          message: `Landed ${opts.branchName} onto ${base}.`,
          rebaseCycles: cycle,
        };
      }
      Bun.spawnSync(["git", "-C", repoPath, "merge", "--abort"]);
    }

    return {
      status: "failed",
      message: `Exceeded max rebase landing cycles (${maxCycles}) on ${base}.`,
      rebaseCycles: maxCycles,
    };
  });
}
