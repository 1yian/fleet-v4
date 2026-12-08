import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { formatReportEvidence, isUnrunCheck, type WorkerReport } from "../board/reports.ts";
import type { Card, VerifySummary } from "../board/types.ts";
import type { HostConfig, RepoConfig } from "../config/schema.ts";
import type { DecisionLayer } from "../decisions/decide.ts";
import { validateVerdict, type ReviewVerdict } from "./reviewVerdict.ts";
import type { SecretScrubber } from "../security/secretScrubber.ts";
import { landingPreflight } from "./landingPreflight.ts";
import { parseKeyValues, resolveRemotePathExpr, runOnHost, shellQuote } from "./hosts.ts";
import { readReviewChange } from "./reviewChange.ts";

export interface VerificationOutcome {
  readonly verify: VerifySummary;
  readonly needsProof?: string;
  readonly failedHostCheck?: { head: string; command: string };
  readonly needsHostChecks?: { head: string; commands: string[] };
  readonly readyToMerge: boolean;
  readonly needsCaptainMerge: boolean;
  readonly reason: string;
  readonly fingerprint?: string;
}

export interface LandingOutcome {
  readonly status: "merged" | "behind" | "conflict" | "failed";
  readonly message: string;
  readonly rebaseTarget?: string;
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
export type ReviewRound = { proofAccepted?: boolean; proofAuthor?: string; proofEntryId?: string; verdict: ReviewVerdict; model: string; round: number; base: string; fingerprint: string };

export async function runInternalVerification(opts: {
  readonly card: Card;
  readonly repo: RepoConfig;
  readonly host?: HostConfig;
  readonly worktreePath: string;
  readonly report?: Pick<WorkerReport, "commit" | "checks" | "evidence">;
  readonly rebaseTarget?: string;
  readonly hostEvidence?: (head: string) => {
    readonly liveProof?: string;
    readonly missing: readonly string[];
    readonly failed?: string;
    readonly checks: ReadonlyMap<string, { readonly result: "pass" | "fail"; readonly text: string; readonly by: string }>;
  };
  readonly onMateRebase?: (range: { candidate: string; head: string; base: string }) => void;
  readonly onCandidate?: (change: ReviewChange) => void;
  readonly deltaHead?: string;
  readonly expectedHead?: string;
  readonly review: (change: ReviewChange) => Promise<ReviewRound>;
  readonly decisions: DecisionLayer;
  readonly scrubber: SecretScrubber;
}): Promise<VerificationOutcome> {
  const failure = (reason: string): VerificationOutcome => ({
    verify: { status: "failed", reviewRounds: 0, reviewNotes: reason, updatedAt: Date.now() },
    readyToMerge: false, needsCaptainMerge: false, reason,
  });
  let diffData: Awaited<ReturnType<typeof readReviewChange>>;
  try {
    diffData = await readReviewChange(opts.worktreePath, opts.repo.baseBranch, opts.host, opts.rebaseTarget);
  } catch (err) {
    return failure(opts.scrubber.scrubText(String(err)));
  }
  if (opts.expectedHead && diffData.head !== opts.expectedHead) return failure("Branch changed since the mechanical rebase; refusing to review a different HEAD.");
  opts.onCandidate?.(diffData);
  if (!diffData.files.length) {
    return {
      verify: { status: "failed", reviewRounds: 0, reviewVerdict: "skipped", updatedAt: Date.now() },
      readyToMerge: false,
      needsCaptainMerge: false,
      reason: "Worker produced no code changes to merge.",
    };
  }
  const rigor = opts.card.rigor ?? opts.repo.rigor;
  const { evidence, checks, commit } = opts.report ?? {};
  let delta = diffData.head === opts.deltaHead;
  const host = opts.hostEvidence?.(diffData.head);
  if (!delta && commit && commit !== diffData.head) {
    const required = [...(checks ?? []).map(check => check.command), ...opts.repo.fastChecks ?? []];
    const confirmed = required.length && required.every(command => {
      const check = host?.checks.get(command);
      return check?.by === `mate:${opts.card.mate}` && check.result === "pass";
    });
    const upstream = diffData.base === opts.rebaseTarget ? diffData.base : opts.repo.baseBranch;
    const before = confirmed && await runOnHost(opts.host, [
      `old=$(git merge-base ${shellQuote(commit)} ${shellQuote(upstream)})`,
      `test "$old" != ${shellQuote(diffData.base)}`,
      `git merge-base --is-ancestor "$old" ${shellQuote(diffData.base)}`,
      'echo "$old"',
    ].join(" && "), { cwd: opts.worktreePath });
    if (!opts.onMateRebase || !before || !before.ok) return failure(`Reported commit ${commit} does not match current HEAD ${diffData.head}. Report for the current HEAD or, after rebasing onto a newer base, attach passing mate host evidence for every check.`);
    opts.onMateRebase({ candidate: diffData.head, head: commit, base: before.stdout.trim() });
    delta = true;
  }
  const hostChecks = Array.from(host?.checks.values() ?? []);
  if (host?.failed) return { ...failure(`Host reported a failing check: ${host.failed}.`), failedHostCheck: { head: diffData.head, command: host.failed } };
  const blocked = new Set(host?.missing);
  for (const check of checks ?? []) {
    if (check.result === "pass") continue;
    const result = host?.checks.get(check.command)?.result;
    if (result === "pass") continue;
    if (!isUnrunCheck(check)) return failure(`Builder reported a failing check: ${check.command}.`);
    blocked.add(check.command);
  }
  if (blocked.size) {
    return {
      verify: { status: "running", reviewRounds: 0, updatedAt: Date.now() },
      needsHostChecks: { head: diffData.head, commands: [...blocked] }, readyToMerge: false, needsCaptainMerge: false,
      reason: `Awaiting mate host checks at ${diffData.head}: ${Array.from(blocked).join("; ")}. Attach each result with fleet evidence ${opts.card.id} --command "<exact command>" --result <pass-or-fail> --summary "<observed result>", then retry fleet merge.`,
    };
  }
  if (!delta && rigor !== "quick" && !evidence?.trim() && !host?.liveProof && !checks?.some((check) => check.result === "pass") && !hostChecks.some((check) => check.result === "pass")) {
    return failure("Verification evidence is required: report builder checks or attach same-head host live proof.");
  }
  let review: Partial<VerifySummary> = { reviewRounds: 0, reviewVerdict: "skipped" };
  if (delta || rigor === "careful" || opts.repo.delivery === "pr" || opts.card.verify?.pull) {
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
      return { ...failure(`Review ${verdict.code}: ${verdict.note}`), verify: { status: "failed", reviewRounds: round.round, ...review, updatedAt: Date.now() } };
    }
    if (!delta && rigor === "careful" && !round.proofAccepted) {
      return {
        ...failure("Awaiting live proof and independent proof read."),
        needsProof: diffData.head,
        verify: { status: "running", verifiedHead: diffData.head, reviewRounds: round.round, ...review, updatedAt: Date.now() },
      };
    }
  }
  let breakingVerdict: VerifySummary["breakingVerdict"];
  let needsCaptainMerge = opts.repo.mergePolicy === "ask_always";
  if (opts.repo.mergePolicy === "ask_on_breaking") {
    const context = [review.reviewNotes, formatReportEvidence({ evidence, checks, commit }), ...hostChecks.map((check) => check.text), host?.liveProof].filter(Boolean).join("\n");
    const gate = await opts.decisions.screenBreakingChange(`${JSON.stringify(diffData.files)}\n\n${diffData.diff.slice(0, 4000)}`, context);
    breakingVerdict = gate.value;
    needsCaptainMerge = gate.value !== "non_breaking";
  }

  return {
    verify: { status: "passed", verifiedHead: diffData.head, fingerprint: diffData.fingerprint, reviewRounds: 0, ...review, breakingVerdict, updatedAt: Date.now() },
    readyToMerge: !needsCaptainMerge,
    needsCaptainMerge,
    fingerprint: diffData.fingerprint,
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
    if (!opts.host?.sshTarget) {
      const gitConfig = existsSync(join(opts.repo.path, ".git", "config")) ? readFileSync(join(opts.repo.path, ".git", "config"), "utf8") : "";
      let target = base;
      if (gitConfig.includes('[remote "origin"]')) {
        await runLocalGit(opts.repo.path, ["fetch", "-q", "origin", base]);
        const remoteRef = readGitRefLocal(opts.repo.path, `refs/remotes/origin/${base}`)
          ?? (await runLocalGit(opts.repo.path, ["rev-parse", "--verify", `origin/${base}`])).stdout.trim();
        if (remoteRef) {
          const anc = await runLocalGit(opts.repo.path, ["merge-base", "--is-ancestor", base, `origin/${base}`]);
          if (anc.exitCode === 0) target = `origin/${base}`;
        }
      }
      const rb = await runLocalGit(opts.worktreePath, ["rebase", "-q", target]);
      if (rb.exitCode === 0) return { status: "rebased", message: `Rebased cleanly onto ${target}.` };
      await runLocalGit(opts.worktreePath, ["rebase", "--abort"]);
      const detail = rb.stderr.trim();
      return { status: "conflict", message: `Rebase conflict against ${target}.${detail ? `\n${detail}` : ""}` };
    }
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

async function runLocalGit(cwd: string, args: readonly string[]): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  const proc = Bun.spawn(["git", "-C", cwd, ...args], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { exitCode, stdout, stderr };
}

function readGitRefLocal(repoPath: string, ref: string): string | null {
  try {
    const p = join(repoPath, ".git", ref);
    if (!existsSync(p)) return null;
    const val = readFileSync(p, "utf8").trim();
    return /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(val) ? val : null;
  } catch {
    return null;
  }
}

export async function publishLandedBase(repo: RepoConfig, host?: HostConfig): Promise<string | null> {
  if (!repo.publishToOrigin) return null;
  const ref = `refs/heads/${repo.baseBranch}`;
  const pushed = await runOnHost(host, `GIT_TERMINAL_PROMPT=0 git -C ${resolveRemotePathExpr(repo.path)} push origin ${shellQuote(ref + ":" + ref)}`, {timeoutMs: 60_000});
  return pushed.ok ? null : `Landed locally on ${repo.baseBranch}, but push to origin failed. Inspect the remote and publish the local base before continuing.`;
}

export async function landBranchOnBase(opts: {
  readonly repo: RepoConfig;
  readonly host?: HostConfig;
  readonly worktreePath: string;
  readonly branchName: string;
  readonly verifiedHead: string;
  readonly queued?: boolean;
  readonly transferred?: boolean;
}): Promise<LandingOutcome> {
  return withRepoLandingLock(opts.repo.id, async () => {
    const base = opts.repo.baseBranch || "main";
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(opts.verifiedHead)) throw new Error("Missing verified commit.");
    const script = [
      landingPreflight(opts.repo.path),
      // Queued landings use Git's non-forcing checkout/merge so unrelated edits survive.
      opts.queued ? ':' : 'git -C "$REPO" diff --quiet HEAD -- || setup "Managed checkout has tracked changes."',
      `WT=${shellQuote(opts.worktreePath)}`,
      `BASE=${shellQuote(base)}`,
      `BRANCH=${shellQuote(opts.branchName)}`,
      `HEAD_SHA=${shellQuote(opts.verifiedHead)}`,
      'fail() { echo "LAND_STATUS=failed"; echo "LAND_MSG=$1"; exit 0; }',
      'behind() { echo "LAND_STATUS=behind"; echo "LAND_MSG=$1"; echo "LAND_REBASE_TARGET=$2"; exit 0; }',
      (opts.transferred ? '' : '[ "$(git -C "$WT" rev-parse HEAD)" = "$HEAD_SHA" ] && ') + '[ "$(cat "$REPO/.git/refs/heads/$BRANCH" 2>/dev/null || git -C "$REPO" rev-parse "refs/heads/$BRANCH")" = "$HEAD_SHA" ] || fail "Branch changed since verification; re-review the current head."',
      opts.queued ? ':' : 'if git -C "$REPO" remote get-url origin >/dev/null 2>&1; then git -C "$REPO" fetch origin "$BASE" || fail "Cannot confirm remote base."; REMOTE_HEAD=$(git -C "$REPO" rev-parse --verify FETCH_HEAD) || fail "Cannot confirm fetched remote base."; git -C "$REPO" merge-base --is-ancestor "$REMOTE_HEAD" "$HEAD_SHA" || behind "Remote base advanced; rebase and re-verify." "$REMOTE_HEAD"; fi',
      '[ "$(cat "$REPO/.git/HEAD" 2>/dev/null)" = "ref: refs/heads/$BASE" ] || git -C "$REPO" checkout --no-overwrite-ignore "$BASE" || fail "Could not checkout base."',
      'LOCAL_HEAD=$(git -C "$REPO" rev-parse --verify HEAD) || fail "Cannot confirm local base."',
      opts.queued ? 'if git -C "$REPO" merge-base --is-ancestor "$HEAD_SHA" "$LOCAL_HEAD"; then echo LAND_STATUS=merged; echo "LAND_MSG=Confirmed verified $HEAD_SHA already landed onto $BASE."; exit 0; fi' : ':',
      'git -C "$REPO" merge-base --is-ancestor "$LOCAL_HEAD" "$HEAD_SHA" || behind "Local base advanced; rebase and re-verify." "$LOCAL_HEAD"',
      'git -C "$REPO" merge --ff-only --no-overwrite-ignore "$HEAD_SHA" || fail "Fast-forward landing failed."',
      'echo "LAND_STATUS=merged"; echo "LAND_MSG=Landed verified $HEAD_SHA onto $BASE."',
    ].join("\n");

    const res = await runOnHost(opts.host, script, { timeoutMs: 60_000 });
    const kv = parseKeyValues(res.stdout);
    const rawStatus = kv["LAND_STATUS"];

    const status: LandingOutcome["status"] = rawStatus === "merged" || rawStatus === "behind" || rawStatus === "conflict" ? rawStatus : "failed";
    return {
      status,
      message: [kv["REPAIR"], kv["SETUP"] || kv["LAND_MSG"] || res.stderr.trim() || res.stdout.trim() || "Landing failed."].filter(Boolean).join(" "),
      rebaseTarget: kv["LAND_REBASE_TARGET"],
    };
  });
}
