import type { Card, VerifySummary } from "../board/types.ts";
import type { HostConfig, RepoConfig } from "../config/schema.ts";
import type { DecisionLayer } from "../decisions/decide.ts";
import { validateVerdict, type ReviewVerdict } from "./reviewVerdict.ts";
import type { SecretScrubber } from "../security/secretScrubber.ts";
import { parseKeyValues, resolveRemotePathExpr, runOnHost, shellQuote } from "./hosts.ts";
import type { HostSemaphore } from "./semaphore.ts";
import { readReviewChange } from "./reviewChange.ts";

export interface VerificationOutcome {
  readonly verify: VerifySummary;
  readonly needsProof?: string;
  readonly readyToMerge: boolean;
  readonly needsCaptainMerge: boolean;
  readonly reason: string;
}

export interface LandingOutcome {
  readonly status: "merged" | "behind" | "conflict" | "failed";
  readonly message: string;
  readonly rebaseCycles: number;
}

export interface RebaseOutcome {
  readonly status: "rebased" | "conflict" | "failed";
  readonly message: string;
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
    if (repoLandingLocks.get(repoId) === current) repoLandingLocks.delete(repoId);
  }
}

export type ReviewChange = Awaited<ReturnType<typeof readReviewChange>>;
export type ReviewRound = { proofAccepted?: boolean; verdict: ReviewVerdict; model: string; round: number; base: string; fingerprint: string };

export async function runInternalVerification(opts: {
  readonly card: Card;
  readonly repo: RepoConfig;
  readonly host?: HostConfig;
  readonly worktreePath: string;
  readonly evidence?: string;
  readonly review: (change: ReviewChange) => Promise<ReviewRound>;
  readonly semaphore: HostSemaphore;
  readonly decisions: DecisionLayer;
  readonly scrubber: SecretScrubber;
}): Promise<VerificationOutcome> {
  const checks: Array<{ command: string; ok: boolean; durationMs: number; outputTail: string }> = [];

  for (const command of opts.repo.verifyCommands) {
    const result = await opts.semaphore.run(async () => {
      const res = await runOnHost(opts.host, command, { cwd: opts.worktreePath, timeoutMs: 180_000 });
      const combined = opts.scrubber.scrubText([res.stdout, res.stderr].filter(Boolean).join("\n").trim());
      return { command, ok: res.ok, durationMs: res.durationMs, outputTail: combined.slice(-1600) };
    });
    checks.push(result);
    if (!result.ok) {
      return {
        verify: { status: "failed", checks, reviewRounds: 0, reviewVerdict: "skipped", updatedAt: Date.now() },
        readyToMerge: false,
        needsCaptainMerge: false,
        reason: `Check failed: ${command}`,
      };
    }
  }

  const failure = (reason: string): VerificationOutcome => ({
    verify: { status: "failed", checks, reviewRounds: 0, reviewNotes: reason, updatedAt: Date.now() },
    readyToMerge: false, needsCaptainMerge: false, reason,
  });
  let diffData: Awaited<ReturnType<typeof readReviewChange>>;
  try {
    diffData = await readReviewChange(opts.worktreePath, opts.repo.baseBranch, opts.host);
  } catch (err) {
    return failure(opts.scrubber.scrubText(String(err)));
  }
  if (!diffData.files.length) {
    return {
      verify: { status: "failed", checks, reviewRounds: 0, reviewVerdict: "skipped", updatedAt: Date.now() },
      readyToMerge: false,
      needsCaptainMerge: false,
      reason: "Worker produced no code changes to merge.",
    };
  }
  const rigor = opts.card.rigor ?? opts.repo.rigor;
  if (rigor !== "quick" && !opts.evidence?.trim()) return failure("Builder must report verification evidence before landing.");
  let review: Partial<VerifySummary> = { reviewRounds: 0, reviewVerdict: "skipped" };
  if (rigor === "careful") {
    let round: ReviewRound;
    try {
      if (opts.repo.maxReviewRounds === 0) return failure("Independent review disabled; no verdict.");
      round = await opts.review(diffData);
      validateVerdict(round.verdict, diffData.head);
    } catch (err) {
      return failure(`Independent review incomplete: ${opts.scrubber.scrubText(String(err))}`);
    }
    const { verdict } = round;
    review = {
      reviewRounds: round.round,
      reviewerModel: round.model,
      verdict,
      reviewNotes: verdict.note,
      proofAccepted: round.proofAccepted,
      reviewVerdict: verdict.code === "clear" ? "approved" : "changes_requested",
    };
    if (verdict.code !== "clear") {
      return { ...failure(`Review ${verdict.code}: ${verdict.note}`), verify: { status: "failed", checks, reviewRounds: round.round, ...review, updatedAt: Date.now() } };
    }
    if (!round.proofAccepted) {
      return {
        ...failure("Awaiting live proof and independent proof read."),
        needsProof: diffData.head,
        verify: { status: "running", checks, verifiedHead: diffData.head, reviewRounds: round.round, ...review, updatedAt: Date.now() },
      };
    }
  }
  let breakingVerdict: VerifySummary["breakingVerdict"];
  let needsCaptainMerge = opts.repo.mergePolicy === "ask_always";
  if (opts.repo.mergePolicy === "ask_on_breaking") {
    const gate = await opts.decisions.screenBreakingChange(`${JSON.stringify(diffData.files)}\n\n${diffData.diff.slice(0, 4000)}`, review.reviewNotes ?? opts.evidence ?? "");
    breakingVerdict = gate.value;
    needsCaptainMerge = gate.value !== "non_breaking";
  }

  return {
    verify: { status: "passed", checks, verifiedHead: diffData.head, reviewRounds: 0, ...review, breakingVerdict, updatedAt: Date.now() },
    readyToMerge: !needsCaptainMerge,
    needsCaptainMerge,
    reason: needsCaptainMerge
      ? opts.repo.mergePolicy === "ask_always"
        ? "Repo merge_policy is ask_always."
        : `Breaking-change gate returned ${breakingVerdict ?? "unclear"}.`
      : "Verification passed and eligible for landing.",
  };
}

export async function rebaseWorktreeOntoBase(opts: {
  readonly repo: RepoConfig;
  readonly host?: HostConfig;
  readonly worktreePath: string;
}): Promise<RebaseOutcome> {
  return withRepoLandingLock(opts.repo.id, async () => {
    const base = opts.repo.baseBranch || "main";
    const script = [
      `REPO=${resolveRemotePathExpr(opts.repo.path)}`,
      `WT=${shellQuote(opts.worktreePath)}`,
      `BASE=${shellQuote(base)}`,
      'if git -C "$REPO" remote get-url origin >/dev/null 2>&1; then git -C "$REPO" fetch origin "$BASE" >/dev/null 2>&1 || true; fi',
      'TARGET="$BASE"',
      'if git -C "$REPO" rev-parse --verify "origin/$BASE" >/dev/null 2>&1; then if git -C "$REPO" merge-base --is-ancestor "$BASE" "origin/$BASE" >/dev/null 2>&1; then TARGET="origin/$BASE"; fi; fi',
      'if git -C "$WT" rebase "$TARGET" >/dev/null 2>&1; then echo "REBASE_STATUS=rebased"; echo "REBASE_MSG=Rebased cleanly onto $TARGET."; exit 0; fi',
      'git -C "$WT" rebase --abort >/dev/null 2>&1 || true',
      'echo "REBASE_STATUS=conflict"; echo "REBASE_MSG=Rebase conflict against $TARGET."',
    ].join("\n");
    const res = await runOnHost(opts.host, script, { timeoutMs: 60_000 });
    const kv = parseKeyValues(res.stdout);
    const raw = kv["REBASE_STATUS"];
    const status: RebaseOutcome["status"] = raw === "rebased" || raw === "conflict" ? raw : "failed";
    return { status, message: kv["REBASE_MSG"] || res.stderr.trim() || res.stdout.trim() || "Rebase failed." };
  });
}

export async function landBranchOnBase(opts: {
  readonly repo: RepoConfig;
  readonly host?: HostConfig;
  readonly worktreePath: string;
  readonly branchName: string;
  readonly verifiedHead: string;
}): Promise<LandingOutcome> {
  return withRepoLandingLock(opts.repo.id, async () => {
    const base = opts.repo.baseBranch || "main";
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(opts.verifiedHead)) throw new Error("Missing verified commit.");
    const script = [
      `REPO=${resolveRemotePathExpr(opts.repo.path)}`,
      `WT=${shellQuote(opts.worktreePath)}`,
      `BASE=${shellQuote(base)}`,
      `BRANCH=${shellQuote(opts.branchName)}`,
      `HEAD_SHA=${shellQuote(opts.verifiedHead)}`,
      'fail() { echo "LAND_STATUS=failed"; echo "LAND_MSG=$1"; exit 0; }',
      'behind() { echo "LAND_STATUS=behind"; echo "LAND_MSG=$1"; exit 0; }',
      '[ "$(git -C "$WT" rev-parse HEAD)" = "$HEAD_SHA" ] && [ "$(git -C "$REPO" rev-parse "refs/heads/$BRANCH")" = "$HEAD_SHA" ] || fail "Branch changed since verification; re-review the current head."',
      'if git -C "$REPO" remote get-url origin >/dev/null 2>&1; then git -C "$REPO" fetch origin "$BASE" || fail "Cannot confirm remote base."; git -C "$REPO" merge-base --is-ancestor FETCH_HEAD "$HEAD_SHA" || behind "Remote base advanced; rebase and re-verify."; fi',
      'git -C "$REPO" checkout "$BASE" || fail "Could not checkout base."',
      'git -C "$REPO" merge-base --is-ancestor HEAD "$HEAD_SHA" || behind "Local base advanced; rebase and re-verify."',
      'git -C "$REPO" merge --ff-only "$HEAD_SHA" || fail "Fast-forward landing failed."',
      'echo "LAND_STATUS=merged"; echo "LAND_MSG=Landed verified $HEAD_SHA onto $BASE."',
    ].join("\n");

    const res = await runOnHost(opts.host, script, { timeoutMs: 60_000 });
    const kv = parseKeyValues(res.stdout);
    const rawStatus = kv["LAND_STATUS"];
    const status: LandingOutcome["status"] = rawStatus === "merged" || rawStatus === "behind" || rawStatus === "conflict" ? rawStatus : "failed";
    return {
      status,
      message: kv["LAND_MSG"] || res.stderr.trim() || res.stdout.trim() || "Landing failed.",
      rebaseCycles: Number(kv["LAND_CYCLES"] || "0") || 0,
    };
  });
}
