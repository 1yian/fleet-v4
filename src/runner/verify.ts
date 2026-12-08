import type { Card, VerifySummary } from "../board/types.ts";
import type { HostConfig, RepoConfig } from "../config/schema.ts";
import type { DecisionLayer } from "../decisions/decide.ts";
import type { ModelFamily, ModelRouter } from "../router/modelRouter.ts";
import type { SecretScrubber } from "../security/secretScrubber.ts";
import { parseKeyValues, resolveRemotePathExpr, runOnHost, shellQuote } from "./hosts.ts";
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
    if (repoLandingLocks.get(repoId) === current) repoLandingLocks.delete(repoId);
  }
}

function providerFamily(provider?: string): ModelFamily | undefined {
  if (!provider) return undefined;
  if (provider.startsWith("anthropic") || provider.includes("claude")) return "anthropic";
  if (provider.startsWith("openai")) return "openai";
  if (provider.startsWith("xai")) return "xai";
  return "other";
}

export async function runInternalVerification(opts: {
  readonly card: Card;
  readonly repo: RepoConfig;
  readonly host?: HostConfig;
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

  const diffData = await getWorktreeDiff(opts.worktreePath, opts.repo.baseBranch, opts.host);
  if (diffData.diff.trim().length === 0 && diffData.files.length === 0 && !diffData.dirty) {
    return {
      verify: { status: "failed", checks, reviewRounds: 0, reviewVerdict: "skipped", updatedAt: Date.now() },
      readyToMerge: false,
      needsCaptainMerge: false,
      reason: "Worker produced no code changes to merge.",
    };
  }
  let reviewVerdict: VerifySummary["reviewVerdict"] = "skipped";
  let reviewNotes = "";
  let reviewerModel: string | undefined;
  let reviewRounds = 0;

  if (opts.repo.maxReviewRounds > 0 && diffData.diff.trim().length > 0) {
    const reviewPrompt = [
      "You are an independent cross-model code reviewer for Fleet.",
      `Card: ${opts.card.title}`,
      `Intent: ${opts.card.body.slice(0, 1200)}`,
      `Diff stat:\n${diffData.stat}`,
      `Diff:\n${opts.scrubber.scrubText(diffData.diff.slice(0, 14_000))}`,
      'Return JSON only: {"verdict": "approved" | "changes_requested", "notes": "concise findings"}',
    ].join("\n\n");
    try {
      const res = await opts.router.completeText("reviewer", {
        prompt: reviewPrompt,
        timeoutMs: 45_000,
        excludeFamily: providerFamily(opts.builderProvider),
      });
      if (res) {
        reviewRounds = 1;
        reviewerModel = `${res.selection.provider}/${res.selection.modelId}`;
        const match = /\{[\s\S]*\}/u.exec(res.text);
        if (match) {
          const parsed = JSON.parse(match[0]) as { verdict?: string; notes?: string };
          reviewVerdict = parsed.verdict === "changes_requested" ? "changes_requested" : "approved";
          reviewNotes = (parsed.notes ?? "").slice(0, 1000);
        } else {
          reviewVerdict = "approved";
          reviewNotes = res.text.slice(0, 600);
        }
      }
    } catch (err) {
      reviewNotes = err instanceof Error ? `Review skipped: ${err.message}` : "Review skipped";
    }
  }

  if (reviewVerdict === "changes_requested") {
    return {
      verify: { status: "failed", checks, reviewRounds, reviewerModel, reviewVerdict, reviewNotes, updatedAt: Date.now() },
      readyToMerge: false,
      needsCaptainMerge: false,
      reason: `Independent review requested changes: ${reviewNotes}`,
    };
  }

  let breakingVerdict: VerifySummary["breakingVerdict"];
  let needsCaptainMerge = opts.repo.mergePolicy === "ask_always";
  if (opts.repo.mergePolicy === "ask_on_breaking") {
    const gate = await opts.decisions.screenBreakingChange(`${diffData.stat}\n\n${diffData.diff.slice(0, 4000)}`, reviewNotes);
    breakingVerdict = gate.value;
    needsCaptainMerge = gate.value !== "non_breaking";
  }

  return {
    verify: { status: "passed", checks, reviewRounds, reviewerModel, reviewVerdict, reviewNotes, breakingVerdict, updatedAt: Date.now() },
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
  readonly host?: HostConfig;
  readonly worktreePath: string;
  readonly branchName: string;
  readonly maxRebaseCycles?: number;
}): Promise<LandingOutcome> {
  return withRepoLandingLock(opts.repo.id, async () => {
    const base = opts.repo.baseBranch || "main";
    const maxCycles = opts.maxRebaseCycles ?? 5;
    const script = [
      `REPO=${resolveRemotePathExpr(opts.repo.path)}`,
      `WT=${shellQuote(opts.worktreePath)}`,
      `BASE=${shellQuote(base)}`,
      `BRANCH=${shellQuote(opts.branchName)}`,
      `for cycle in $(seq 0 ${maxCycles - 1}); do`,
      '  if git -C "$REPO" remote get-url origin >/dev/null 2>&1; then git -C "$REPO" fetch origin "$BASE" >/dev/null 2>&1 || true; fi',
      '  TARGET="$BASE"; if git -C "$WT" rev-parse --verify "origin/$BASE" >/dev/null 2>&1; then TARGET="origin/$BASE"; fi',
      '  BEHIND=$(git -C "$WT" rev-list --count "HEAD..$TARGET" 2>/dev/null || echo 0)',
      '  if [ "$BEHIND" -gt 0 ]; then',
      '    if ! git -C "$WT" rebase "$TARGET" >/dev/null 2>&1; then git -C "$WT" rebase --abort >/dev/null 2>&1 || true; echo "LAND_STATUS=conflict"; echo "LAND_CYCLES=$((cycle + 1))"; echo "LAND_MSG=Rebase conflict against $TARGET on cycle $((cycle + 1))."; exit 0; fi',
      "  fi",
      '  if ! git -C "$REPO" checkout "$BASE" >/dev/null 2>&1; then echo "LAND_STATUS=failed"; echo "LAND_CYCLES=$cycle"; echo "LAND_MSG=Could not checkout $BASE."; exit 0; fi',
      '  if git -C "$REPO" merge --ff-only "$BRANCH" >/dev/null 2>&1; then echo "LAND_STATUS=merged"; echo "LAND_CYCLES=$cycle"; echo "LAND_MSG=Fast-forward landed $BRANCH onto $BASE (cycles: $cycle)."; exit 0; fi',
      '  if git -C "$REPO" merge --no-ff -m "Merge $BRANCH into $BASE" "$BRANCH" >/dev/null 2>&1; then echo "LAND_STATUS=merged"; echo "LAND_CYCLES=$cycle"; echo "LAND_MSG=Landed $BRANCH onto $BASE."; exit 0; fi',
      '  git -C "$REPO" merge --abort >/dev/null 2>&1 || true',
      "done",
      `echo "LAND_STATUS=failed"; echo "LAND_CYCLES=${maxCycles}"; echo "LAND_MSG=Exceeded max rebase landing cycles (${maxCycles}) on $BASE."`,
    ].join("\n");

    const res = await runOnHost(opts.host, script, { timeoutMs: 60_000 });
    const kv = parseKeyValues(res.stdout);
    const rawStatus = kv["LAND_STATUS"];
    const status: LandingOutcome["status"] = rawStatus === "merged" || rawStatus === "conflict" ? rawStatus : "failed";
    return {
      status,
      message: kv["LAND_MSG"] || res.stderr.trim() || res.stdout.trim() || "Landing failed.",
      rebaseCycles: Number(kv["LAND_CYCLES"] || "0") || 0,
    };
  });
}
