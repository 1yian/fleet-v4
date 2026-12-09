import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { formatReportEvidence, isUnrunCheck, type Card, type VerifySummary, type WorkerReport } from "../board/types.ts";
import type { CardStore } from "../board/store.ts";
import type { HostConfig, RepoConfig } from "../config/schema.ts";
import type { DecisionLayer } from "../decisions/decide.ts";
import type { SecretScrubber } from "../security/secretScrubber.ts";
import { parseKeyValues, resolveRemotePathExpr, runOnHost, shellQuote as q } from "./hosts.ts";
import { seedCowPathsScript } from "./worktree.ts";

const nonempty = z.string().trim().min(1);
const verdictSchema = z.strictObject({
  head: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u), code: z.enum(["clear", "findings", "blocked"]),
  findings: z.array(z.strictObject({ id: nonempty, severity: z.enum(["error", "warning", "info"]), file: nonempty, line: z.number().int().positive(), text: nonempty, action: z.enum(["auto-fix", "ask-user", "no-op"]) })),
  risk: z.enum(["low", "medium", "high"]), note: nonempty,
});
export type ReviewVerdict = z.infer<typeof verdictSchema>;

export const reviewSummary = (v: ReviewVerdict) => [`review ${v.code} at ${v.head.slice(0, 7)}`, `${v.risk} risk`, ...(["error", "warning", "info"] as const).flatMap((sev) => { const n = v.findings.filter((f) => f.severity === sev).length; return n ? [`${n} ${sev === "info" ? "info note" : sev}${n === 1 ? "" : "s"}`] : []; })].join(" · ");

export function validateVerdict(raw: unknown, assignedHead: string): ReviewVerdict {
  const v = verdictSchema.parse(raw);
  if (v.head !== assignedHead) throw new Error("Verdict is not for the assigned head.");
  if (new Set(v.findings.map((f) => f.id)).size !== v.findings.length) throw new Error("Finding IDs must be unique.");
  const blocks = v.findings.some((f) => f.severity !== "info" || f.action === "ask-user");
  if ((v.code === "clear" && blocks) || (v.code === "findings" && !blocks)) throw new Error("Code judgment contradicts findings.");
  return v;
}

export async function readReviewChange(worktree: string, baseBranch: string, host?: HostConfig, rebaseTarget?: string) {
  const git = async (args: readonly string[]) => {
    const res = host?.sshTarget ? await runOnHost(host, `git -C ${q(worktree)} ${args.map(q).join(" ")}`) : await (async () => {
      const p = Bun.spawn(["git", "-C", worktree, ...args], { stdout: "pipe", stderr: "pipe" }), [stdout, stderr, exitCode] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      return { ok: exitCode === 0, exitCode, stdout, stderr };
    })();
    if (!res.ok) throw new Error(`Cannot inspect review range: ${res.stderr.trim() || `git exited ${res.exitCode}`}`);
    return res.stdout;
  };
  const [status, headRaw, baseRaw] = await Promise.all([git(["status", "--porcelain", "--untracked-files=normal"]), git(["rev-parse", "--verify", "HEAD"]), git(["merge-base", "HEAD", baseBranch])]);
  if (status.trim()) throw new Error("Commit or remove outstanding worktree changes before review.");
  const head = headRaw.trim();
  let base = baseRaw.trim();
  if (rebaseTarget && rebaseTarget !== base) {
    const [inHead, afterBase] = await Promise.all([git(["merge-base", head, rebaseTarget]), git(["merge-base", base, rebaseTarget])]);
    if (inHead.trim() === rebaseTarget && afterBase.trim() === base) base = rebaseTarget;
  }
  const [diff, names, subjects] = await Promise.all([git(["diff", "--no-ext-diff", "--no-textconv", "--full-index", "--binary", base, head, "--"]), git(["diff", "--name-only", "-z", base, head, "--"]), git(["log", "--format=%s", `${base}..${head}`])]);
  if (subjects.split("\n").some((line) => line.startsWith("WIP: checkpoint "))) throw new Error("Branch contains a WIP checkpoint commit; squash or reword it into clean commits before review.");
  return { base, head, diff, fingerprint: createHash("sha256").update(names).update("\0").update(diff).digest("hex"), files: names.split("\0").filter(Boolean) };
}

export interface VerificationOutcome { readonly verify: VerifySummary; readonly needsProof?: string; readonly failedHostCheck?: { head: string; command: string }; readonly needsHostChecks?: { head: string; commands: string[] }; readonly readyToMerge: boolean; readonly needsCaptainMerge: boolean; readonly reason: string; readonly fingerprint?: string; }
export interface LandingOutcome { readonly status: "merged" | "behind" | "conflict" | "failed"; readonly message: string; readonly rebaseTarget?: string; }
export type ReviewChange = Awaited<ReturnType<typeof readReviewChange>>;
export type ReviewRound = { proofAccepted?: boolean; proofAuthor?: string; proofEntryId?: string; verdict: ReviewVerdict; model: string; round: number; base: string; fingerprint: string };

const repoLandingLocks = new Map<string, Promise<void>>();
async function withRepoLandingLock<T>(repoId: string, fn: () => Promise<T>): Promise<T> {
  const prev = repoLandingLocks.get(repoId) ?? Promise.resolve(), { promise, resolve } = Promise.withResolvers<void>();
  repoLandingLocks.set(repoId, promise);
  await prev;
  try { return await fn(); } finally { resolve(); if (repoLandingLocks.get(repoId) === promise) repoLandingLocks.delete(repoId); }
}

const landingPreflight = (path: string): string => `REPO=${resolveRemotePathExpr(path)}
unset GIT_DIR GIT_COMMON_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_CONFIG GIT_CONFIG_COUNT GIT_CONFIG_PARAMETERS
setup() { echo "SETUP=Managed repo setup issue: $1"; exit 1; }
[ -d "$REPO/.git" ] && [ ! -L "$REPO/.git" ] || setup "Expected a managed checkout with a local .git directory."
common=$(git -C "$REPO" rev-parse --path-format=absolute --git-common-dir) && [ "$common" = "$(cd "$REPO/.git" && pwd -P)" ] || setup "Unexpected Git common directory."
[ -f "$REPO/.git/config" ] && [ ! -L "$REPO/.git/config" ] || setup "Expected a local config file."
if [ "$(git -C "$REPO" config --local --bool core.bare)" = true ]; then git -C "$REPO" config --local core.bare false || setup "Cannot repair core.bare."; echo "REPAIR=Repaired core.bare=true."; fi
top=$(git -C "$REPO" rev-parse --show-toplevel) && [ "$top" = "$(cd "$REPO" && pwd -P)" ] || setup "Not the expected non-bare working tree."
git -C "$REPO" rev-parse --verify 'HEAD^{commit}' >/dev/null || setup "Unreadable HEAD."
git -C "$REPO" worktree prune --expire now || setup "Cannot prune stale worktrees."
refs=$(git -C "$REPO" for-each-ref --format='%(refname)' refs/heads/fleet) || setup "Cannot inspect branches."
if printf '%s\\n' "$refs" | grep -q '^refs/heads/fleet/fixture'; then setup "Unexpected fleet/fixture* branch; inspect it before landing."; fi`;

export async function runInternalVerification(opts: {
  readonly card: Card; readonly repo: RepoConfig; readonly host?: HostConfig; readonly worktreePath: string;
  readonly report?: Pick<WorkerReport, "commit" | "checks" | "evidence">; readonly rebaseTarget?: string;
  readonly hostEvidence?: (head: string) => { readonly liveProof?: string; readonly missing: readonly string[]; readonly failed?: string; readonly checks: ReadonlyMap<string, { readonly result: "pass" | "fail"; readonly text: string; readonly by: string }> };
  readonly onMateRebase?: (range: { candidate: string; head: string; base: string }) => void; readonly onCandidate?: (change: ReviewChange) => void;
  readonly deltaHead?: string; readonly expectedHead?: string; readonly review: (change: ReviewChange) => Promise<ReviewRound>;
  readonly decisions: DecisionLayer; readonly scrubber: SecretScrubber;
}): Promise<VerificationOutcome> {
  const failure = (reason: string): VerificationOutcome => ({ verify: { status: "failed", reviewRounds: 0, reviewNotes: reason, updatedAt: Date.now() }, readyToMerge: false, needsCaptainMerge: false, reason });
  let diffData: ReviewChange;
  try { diffData = await readReviewChange(opts.worktreePath, opts.repo.baseBranch, opts.host, opts.rebaseTarget); } catch (err) { return failure(opts.scrubber.scrubText(String(err))); }
  if (opts.expectedHead && diffData.head !== opts.expectedHead) return failure("Branch changed since the mechanical rebase; refusing to review a different HEAD.");
  opts.onCandidate?.(diffData);
  if (!diffData.files.length) return { verify: { status: "failed", reviewRounds: 0, reviewVerdict: "skipped", updatedAt: Date.now() }, readyToMerge: false, needsCaptainMerge: false, reason: "Worker produced no code changes to merge." };
  const rigor = opts.card.rigor ?? opts.repo.rigor, { evidence, checks, commit } = opts.report ?? {}, host = opts.hostEvidence?.(diffData.head);
  let delta = diffData.head === opts.deltaHead;
  if (!delta && commit && commit !== diffData.head) {
    const required = [...(checks ?? []).map((c) => c.command), ...(opts.repo.fastChecks ?? [])];
    const confirmed = required.length && required.every((cmd) => { const c = host?.checks.get(cmd); return c?.by === `mate:${opts.card.mate}` && c.result === "pass"; });
    const upstream = diffData.base === opts.rebaseTarget ? diffData.base : opts.repo.baseBranch;
    const before = confirmed && await runOnHost(opts.host, `old=$(git merge-base ${q(commit)} ${q(upstream)}) && test "$old" != ${q(diffData.base)} && git merge-base --is-ancestor "$old" ${q(diffData.base)} && echo "$old"`, { cwd: opts.worktreePath });
    if (!opts.onMateRebase || !before || !before.ok) return failure(`Reported commit ${commit} does not match current HEAD ${diffData.head}. Report for the current HEAD or, after rebasing onto a newer base, attach passing mate host evidence for every check.`);
    opts.onMateRebase({ candidate: diffData.head, head: commit, base: before.stdout.trim() });
    delta = true;
  }
  const hostChecks = [...(host?.checks.values() ?? [])];
  if (host?.failed) return { ...failure(`Host reported a failing check: ${host.failed}.`), failedHostCheck: { head: diffData.head, command: host.failed } };
  const blocked = new Set(host?.missing);
  for (const check of checks ?? []) {
    if (check.result === "pass" || host?.checks.get(check.command)?.result === "pass") continue;
    if (!isUnrunCheck(check)) return failure(`Builder reported a failing check: ${check.command}.`);
    blocked.add(check.command);
  }
  if (blocked.size) return { verify: { status: "running", reviewRounds: 0, updatedAt: Date.now() }, needsHostChecks: { head: diffData.head, commands: [...blocked] }, readyToMerge: false, needsCaptainMerge: false, reason: `Awaiting mate host checks at ${diffData.head}: ${[...blocked].join("; ")}. Attach each result with fleet evidence ${opts.card.id} --command "<exact command>" --result <pass-or-fail> --summary "<observed result>", then retry fleet merge.` };
  if (!delta && rigor !== "quick" && !evidence?.trim() && !host?.liveProof && !checks?.some((c) => c.result === "pass") && !hostChecks.some((c) => c.result === "pass")) return failure("Verification evidence is required: report builder checks or attach same-head host live proof.");
  let review: Partial<VerifySummary> = { reviewRounds: 0, reviewVerdict: "skipped" };
  if (delta || rigor === "careful" || opts.repo.delivery === "pr" || opts.card.verify?.pull) {
    let round: ReviewRound;
    try { if (opts.repo.maxReviewRounds === 0) return failure("Independent review disabled; no verdict."); round = await opts.review(diffData); validateVerdict(round.verdict, diffData.head); }
    catch (err) { return failure(`Independent review incomplete: ${opts.scrubber.scrubText(String(err))}`); }
    const { verdict } = round;
    review = { reviewRounds: round.round, reviewerModel: round.model, verdict, reviewNotes: verdict.note, proofAccepted: round.proofAccepted, reviewVerdict: verdict.code === "clear" ? "approved" : "changes_requested" };
    if (verdict.code !== "clear") return { ...failure(`Review ${verdict.code}: ${verdict.note}`), verify: { status: "failed", reviewRounds: round.round, ...review, updatedAt: Date.now() } };
    if (!delta && rigor === "careful" && !round.proofAccepted) return { ...failure("Awaiting live proof and independent proof read."), needsProof: diffData.head, verify: { status: "running", verifiedHead: diffData.head, reviewRounds: round.round, ...review, updatedAt: Date.now() } };
  }
  let breakingVerdict: VerifySummary["breakingVerdict"], needsCaptainMerge = opts.repo.mergePolicy === "ask_always";
  if (opts.repo.mergePolicy === "ask_on_breaking") {
    const gate = await opts.decisions.screenBreakingChange(`${JSON.stringify(diffData.files)}\n\n${diffData.diff.slice(0, 4000)}`, [review.reviewNotes, formatReportEvidence({ evidence, checks, commit }), ...hostChecks.map((c) => c.text), host?.liveProof].filter(Boolean).join("\n"));
    breakingVerdict = gate.value; needsCaptainMerge = gate.value !== "non_breaking";
  }
  return { verify: { status: "passed", verifiedHead: diffData.head, fingerprint: diffData.fingerprint, reviewRounds: 0, ...review, breakingVerdict, updatedAt: Date.now() }, readyToMerge: !needsCaptainMerge, needsCaptainMerge, fingerprint: diffData.fingerprint, reason: needsCaptainMerge ? (opts.repo.mergePolicy === "ask_always" ? "Repo merge_policy is ask_always." : `Breaking-change gate returned ${breakingVerdict ?? "unclear"}.`) : "Verification passed and eligible for landing." };
}

export async function publishLandedBase(repo: RepoConfig, host?: HostConfig): Promise<string | null> {
  if (!repo.publishToOrigin) return null;
  const ref = `refs/heads/${repo.baseBranch}`;
  return (await runOnHost(host, `GIT_TERMINAL_PROMPT=0 git -C ${resolveRemotePathExpr(repo.path)} push origin ${q(`${ref}:${ref}`)}`, { timeoutMs: 60_000 })).ok ? null : `Landed locally on ${repo.baseBranch}, but push to origin failed. Inspect the remote and publish the local base before continuing.`;
}

export const landBranchOnBase = (opts: { readonly repo: RepoConfig; readonly host?: HostConfig; readonly worktreePath: string; readonly branchName: string; readonly verifiedHead: string; readonly queued?: boolean; readonly transferred?: boolean }): Promise<LandingOutcome> =>
  withRepoLandingLock(opts.repo.id, async () => {
    const base = opts.repo.baseBranch || "main";
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(opts.verifiedHead)) throw new Error("Missing verified commit.");
    const res = await runOnHost(opts.host, [
      landingPreflight(opts.repo.path), opts.queued ? ":" : 'git -C "$REPO" diff --quiet HEAD -- || setup "Managed checkout has tracked changes."',
      `WT=${q(opts.worktreePath)}; BASE=${q(base)}; BRANCH=${q(opts.branchName)}; HEAD_SHA=${q(opts.verifiedHead)}`,
      'fail() { echo "LAND_STATUS=failed"; echo "LAND_MSG=$1"; exit 0; }; behind() { echo "LAND_STATUS=behind"; echo "LAND_MSG=$1"; echo "LAND_REBASE_TARGET=$2"; exit 0; }',
      `${opts.transferred ? "" : '[ "$(git -C "$WT" rev-parse HEAD)" = "$HEAD_SHA" ] && '}[ "$(cat "$REPO/.git/refs/heads/$BRANCH" 2>/dev/null || git -C "$REPO" rev-parse "refs/heads/$BRANCH")" = "$HEAD_SHA" ] || fail "Branch changed since verification; re-review the current head."`,
      opts.queued ? ":" : 'if git -C "$REPO" remote get-url origin >/dev/null 2>&1; then git -C "$REPO" fetch origin "$BASE" || fail "Cannot confirm remote base."; REMOTE_HEAD=$(git -C "$REPO" rev-parse --verify FETCH_HEAD) || fail "Cannot confirm fetched remote base."; git -C "$REPO" merge-base --is-ancestor "$REMOTE_HEAD" "$HEAD_SHA" || behind "Remote base advanced; rebase and re-verify." "$REMOTE_HEAD"; fi',
      '[ "$(cat "$REPO/.git/HEAD" 2>/dev/null)" = "ref: refs/heads/$BASE" ] || git -C "$REPO" checkout --no-overwrite-ignore "$BASE" || fail "Could not checkout base."',
      'LOCAL_HEAD=$(git -C "$REPO" rev-parse --verify HEAD) || fail "Cannot confirm local base."',
      opts.queued ? 'if git -C "$REPO" merge-base --is-ancestor "$HEAD_SHA" "$LOCAL_HEAD"; then echo LAND_STATUS=merged; echo "LAND_MSG=Confirmed verified $HEAD_SHA already landed onto $BASE."; exit 0; fi' : ":",
      'git -C "$REPO" merge-base --is-ancestor "$LOCAL_HEAD" "$HEAD_SHA" || behind "Local base advanced; rebase and re-verify." "$LOCAL_HEAD"',
      'git -C "$REPO" merge --ff-only --no-overwrite-ignore "$HEAD_SHA" || fail "Fast-forward landing failed."',
      'echo "LAND_STATUS=merged"; echo "LAND_MSG=Landed verified $HEAD_SHA onto $BASE."',
    ].join("\n"), { timeoutMs: 60_000 });
    const kv = parseKeyValues(res.stdout), raw = kv["LAND_STATUS"];
    return { status: raw === "merged" || raw === "behind" || raw === "conflict" ? raw : "failed", message: [kv["REPAIR"], kv["SETUP"] || kv["LAND_MSG"] || res.stderr.trim() || res.stdout.trim() || "Landing failed."].filter(Boolean).join(" "), rebaseTarget: kv["LAND_REBASE_TARGET"] };
  });

type PendingRebase = NonNullable<VerifySummary["pendingRebase"]>;

export async function mechanicalRebase(repo: RepoConfig, host: HostConfig | undefined, cwd: string, branch: string, head: string, target: string, pending: PendingRebase | undefined, checkpoint: (state: PendingRebase) => void) {
  const run = (command: string) => runOnHost(host, command, { cwd }), current = await readReviewChange(cwd, target, host);
  if (branch === repo.baseBranch || (await run("git symbolic-ref HEAD")).stdout.trim() !== `refs/heads/${branch}`) throw Error("Worktree no longer matches queued branch.");
  let state = pending;
  if (current.head === head) {
    if ((await run('test -d "$(git rev-parse --git-path rebase-merge)" || test -d "$(git rev-parse --git-path rebase-apply)"')).ok) throw Error("Existing rebase in worktree; refusing to overwrite it.");
    const rb = await run(['cleanup() { if test -d "$(git rev-parse --git-path rebase-merge)" || test -d "$(git rev-parse --git-path rebase-apply)"; then git rebase --abort || exit 1; fi; }', 'trap cleanup EXIT; trap "exit 1" HUP INT TERM', `git -c rebase.updateRefs=false rebase --no-autostash ${q(target)} >&2 && { git rev-parse --verify HEAD; exit $?; }`, 'files=$(git diff --name-only --diff-filter=U) && test -n "$files" || exit 1', 'printf "%s\\n" "$files"; exit 42'].join("\n"));
    if (rb.exitCode === 42) return { conflict: true, issue: `Rebase conflicts: ${rb.stdout.trim()}` } as const;
    if (!rb.ok) throw Error(`Git rebase failed: ${rb.stderr}`);
    const candidate = rb.stdout.trim();
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(candidate)) throw Error("Cannot identify rebased candidate.");
    state = { before: { head, base: current.base, fingerprint: current.fingerprint }, candidate, target };
    checkpoint(state);
  } else if (!state || state.before.head !== head || state.candidate !== current.head || state.target !== target || current.base !== target) throw Error("Worktree no longer matches queued HEAD or checkpointed rebase.");
  const { before, candidate } = state;
  for (const check of repo.fastChecks ?? []) {
    const result = await runOnHost(host, `cd ${q(cwd)} && (${check})`, { isolatedCheck: true, timeoutMs: 120_000 });
    if (!result.ok) {
      if (!(await run(`test "$(git symbolic-ref HEAD)" = ${q(`refs/heads/${branch}`)} && test "$(git rev-parse HEAD)" = ${q(candidate)} && git reset --keep ${q(head)}`)).ok) throw Error("Fast check failed; cannot safely restore the original card HEAD.");
      return { issue: `Fast check failed: ${check}\n${(result.stderr || result.stdout).slice(-2000)}` } as const;
    }
  }
  const after = await readReviewChange(cwd, target, host);
  if (after.head !== candidate || after.base !== target) throw Error("Fast checks changed the rebased HEAD.");
  return { before, after } as const;
}

export async function fetchOriginBase(repo: RepoConfig, host?: HostConfig) {
  const base = q(repo.baseBranch || "main"), result = await runOnHost(host, `set -e
    git remote get-url origin >/dev/null 2>&1 || { echo 'STATE=skipped: no origin remote'; exit 0; }
    GIT_TERMINAL_PROMPT=0 git fetch -q --no-write-fetch-head origin ${q(`+refs/heads/${repo.baseBranch || "main"}:refs/remotes/origin/${repo.baseBranch || "main"}`)} || exit 1
    sha=$(git rev-parse --verify refs/remotes/origin/${base}); echo "ORIGIN=$sha"; local_head=$(git rev-parse --verify refs/heads/${base})
    if [ "$sha" = "$local_head" ]; then echo 'STATE=already current'; elif git merge-base --is-ancestor "$sha" "$local_head"; then echo "STATE=local ahead ($local_head; origin $sha)"; else echo "CANDIDATE=$sha"; echo "STATE=queued origin $sha"; fi`, { cwd: repo.path, timeoutMs: 60_000 });
  if (!result.ok) throw Error("Cannot confirm origin base.");
  const s = parseKeyValues(result.stdout);
  return { originHead: s.ORIGIN, candidate: s.CANDIDATE, state: s.STATE! };
}

export async function applyUpstream(repo: RepoConfig, host: HostConfig | undefined, sha: string): Promise<void> {
  const base = q(repo.baseBranch || "main"), result = await runOnHost(host, `${landingPreflight(repo.path)}
    git merge-base --is-ancestor ${q(sha)} refs/heads/${base} && exit 0
    local_head=$(git rev-parse refs/heads/${base}) || exit 1; echo "LOCAL_HEAD=$local_head"; target=${q(sha)}
    if ! git merge-base --is-ancestor "$local_head" "$target"; then ${repo.delivery === "pr" ? "exit 1" : 'tree=$(git merge-tree --write-tree "$local_head" "$target") || exit 1; target=$(git commit-tree "$tree" -p "$local_head" -p "$target" -m "Integrate queued upstream changes") || exit 1'}; fi
    test "$(git symbolic-ref -q HEAD)" = refs/heads/${base} || git checkout -q --no-overwrite-ignore ${base} || exit 1
    git merge -q --ff-only --no-overwrite-ignore "$target"`, { cwd: repo.path, timeoutMs: 60_000 });
  if (!result.ok) { const kv = parseKeyValues(result.stdout); throw Error(`Cannot safely integrate origin ${sha} into ${repo.baseBranch} (${kv["LOCAL_HEAD"] || "unknown local commit"}). ${[kv["REPAIR"], kv["SETUP"] || "Check for conflicts or a busy checkout, then retry the upstream item."].filter(Boolean).join(" ")}`); }
}

const supervisor = readFileSync(new URL("./projectCheck.pl", import.meta.url), "utf8");

export async function runProjectCheck(opts: { cards: CardStore; cardId: string; repo: RepoConfig; host: HostConfig; sourceHost: HostConfig; worktree: string; head: string; rule: NonNullable<RepoConfig["hostChecks"]>[number]; env: Record<string, string>; evidenceDir: string; scrub: (s: string) => string; current: () => boolean }) {
  const { cards, cardId, repo, host, head, rule } = opts, command = rule.command, by = "system:host-check";
  const key = createHash("sha256").update(JSON.stringify([cardId, head, command, host.id])).digest("hex"), dir = resolveRemotePathExpr(join(host.fleetHome, "host-checks", key));
  const source = host.id === opts.sourceHost.id ? resolveRemotePathExpr(opts.worktree) : q(`${opts.sourceHost.sshTarget ?? opts.sourceHost.id}:${opts.worktree}`);
  const script = [
    "rm -rf checkout", `git clone -q --no-checkout -- ${source} checkout`, `git -C checkout checkout -q --detach ${q(head)}`,
    seedCowPathsScript(repo, '"$PWD/checkout"', host.id === opts.sourceHost.id ? opts.worktree : undefined, host.id === (repo.cloneHostId ?? repo.hostId)),
    'cd checkout; export FLEET_WORKTREE="$PWD"', `/bin/sh -ec ${q(repo.startupScript)}`,
    'if [ -f package.json ] && [ ! -d node_modules ]; then if [ -f bun.lock ] || [ -f bun.lockb ]; then bun install --frozen-lockfile; elif [ -f pnpm-lock.yaml ]; then pnpm install --frozen-lockfile; elif [ -f yarn.lock ]; then yarn install --frozen-lockfile; elif [ -f package-lock.json ] || [ -f npm-shrinkwrap.json ]; then npm ci; else npm install; fi; fi',
    `exec /bin/sh -ec ${q(command)}`,
  ].join("\n");
  let phase = cards.listEntries(cardId).findLast((e) => e.by === by && e.meta?.key === key)?.meta?.phase;
  const status = (next: string) => { if (phase !== next) { phase = next; cards.addEntry(cardId, { by, kind: "status", text: `Host check ${next} on ${host.id}: ${command}`, meta: { phase, key, head, command } }); } };
  status("queued");
  while (opts.current()) {
    const poll = await runOnHost(host, `umask 077; mkdir -p ${dir} && cd ${dir} && exec perl -e ${q(supervisor)} ${host.heavyCommandSlots} ${(rule.timeoutMinutes ?? 60) * 60} ${q(script)}`, { env: { ...opts.env, FLEET_REPO_ID: repo.id } });
    if (!opts.current()) return;
    if (!poll.ok) throw Error(`Cannot run host check on ${host.id}: ${opts.scrub(poll.stderr)}`);
    const state = poll.stdout.trim();
    if (state === "queued" || state === "running") { status(state); await Bun.sleep(1000); continue; }
    if (!/^\d+ \d+ \d+$/u.test(state)) throw Error(`Invalid host check result from ${host.id}`);
    const [exitCode, startedAt, durationMs] = state.split(" ").map(Number) as [number, number, number], log = await runOnHost(host, `cat ${dir}/log`);
    if (!opts.current()) return;
    if (!log.ok) throw Error(`Cannot retrieve host check log from ${host.id}`);
    const text = opts.scrub(log.stdout), id = randomUUID(), result = exitCode === 0 ? "pass" : "fail";
    mkdirSync(join(opts.evidenceDir, cardId), { recursive: true, mode: 0o700 });
    writeFileSync(join(opts.evidenceDir, cardId, id), text, { mode: 0o600 });
    cards.addEntry(cardId, { by, kind: "evidence", text: `${command}: ${result} on ${host.id} (exit ${exitCode}, ${durationMs} ms)${exitCode ? `\n${text.slice(-2000)}` : ""}`, meta: { kind: "checks", head, command, host: host.id, result, exitCode, startedAt, durationMs, files: [{ id, name: "host-check.log", mime: "text/plain" }] } });
    await runOnHost(host, `rm -rf ${dir}`);
    return;
  }
}

export const pullBody = (card: Card, evidence: string, fleetUrl: string): string => [
  card.body, evidence && `## Evidence and checks\n${evidence}`,
  ...card.attachments.filter((a) => a.mimeType.startsWith("image/") && /^(?:https?:\/\/|\/api\/attachments\/)/u.test(a.url)).map((a) => new URL(a.url, fleetUrl).href),
  `Fleet card: ${card.id}`,
].filter(Boolean).join("\n\n");

type Published = NonNullable<VerifySummary["pull"]>;
type Check = { name: string; bucket: "pass" | "fail" | "pending" | "skipping" | "cancel"; link: string };
type Snapshot = Pick<Published, "url" | "head" | "state" | "ci"> & { failed: Check[]; approval?: string; rebase?: string; calculating: boolean; key: string };
export class InvalidPull extends Error {}
const PR_FIELDS = "baseRefName,baseRefOid,headRefName,headRefOid,isCrossRepository,state,statusCheckRollup,mergeable,mergeStateStatus,reviewDecision";

export class PullDelivery {
  constructor(private repo: RepoConfig, private host: HostConfig | undefined, private branch: string) { if (!branch.startsWith("fleet/") || branch === repo.baseBranch) throw Error("Unsafe delivery branch."); }
  private command = (cmd: string) => runOnHost(this.host, cmd, { cwd: this.repo.path, env: { GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" } });
  private async run(cmd: string, problem: string) { const r = await this.command(cmd); if (!r.ok) throw Error(problem); return r.stdout.trim(); }
  async publish(head: string, card: Card, body: string, localBranch = this.branch): Promise<Published> {
    if (!/^[a-f0-9]{40,64}$/u.test(head)) throw Error("Invalid verified head.");
    await this.run("gh auth status >/dev/null 2>&1", "Authenticate gh on the project machine.");
    const target = await this.run('gh repo view "$(git remote get-url origin)" --json nameWithOwner --jq .nameWithOwner', "Cannot identify GitHub origin."), gh = `gh pr --repo ${q(target)}`;
    const existing = card.verify?.pull?.url || await this.run(`${gh} list --state all --head ${q(this.branch)} --base ${q(this.repo.baseBranch)} --json url,isCrossRepository --jq ${q('map(select(.isCrossRepository == false))[0].url // empty')}`, "Cannot look up pull request.");
    if (existing && new URL(existing).pathname.split("/").slice(1, 3).join("/").toLowerCase() !== target.toLowerCase()) throw Error("PR does not belong to this origin.");
    const saved = card.verify?.pull, publishedAt = saved?.head === head ? saved.publishedAt : Date.now(), prior = existing ? await this.inspect(existing, publishedAt, head) : undefined;
    if (prior && prior.state !== "open") return { url: prior.url, head: prior.head, state: prior.state, ci: prior.ci, publishedAt };
    const ref = `refs/heads/${this.branch}`;
    if (prior && saved && prior.head !== saved.head && prior.head !== head) throw Error("PR head changed since Fleet published it.");
    await this.run(`test "$(git rev-parse ${q(`refs/heads/${localBranch}`)})" = ${q(head)} && git push ${prior && saved ? q(`--force-with-lease=${ref}:${prior.head}`) : ""} origin ${q(`${head}:${ref}`)}`, "Cannot push verified worker branch; check origin and branch history.");
    if (existing) {
      if (prior?.head !== head || card.verify?.verifiedHead !== head) await this.run(`${gh} edit ${q(existing)} --body ${q(body)}`, "Cannot update PR evidence.");
      return { url: existing, head, publishedAt, state: "open", ci: prior?.head === head ? prior.ci : "pending" };
    }
    return { url: await this.run(`${gh} create --base ${q(this.repo.baseBranch)} --head ${q(this.branch)} --title ${q(card.title)} --body ${q(body)}`, "Cannot open GitHub pull request."), head, publishedAt: Date.now(), state: "open", ci: "pending" };
  }
  async inspect(url: string, publishedAt: number, publishingHead?: string): Promise<Snapshot> {
    if (!/^https:\/\/[\w.-]+\/[\w.-]+\/[\w.-]+\/pull\/\d+$/u.test(url)) throw new InvalidPull("Invalid GitHub pull request URL.");
    const p = JSON.parse(await this.run(`gh pr view ${q(url)} --json ${PR_FIELDS}`, "Cannot read GitHub pull request."));
    if (p.baseRefName !== this.repo.baseBranch || p.headRefName !== this.branch || p.isCrossRepository !== false || !["OPEN", "CLOSED", "MERGED"].includes(p.state)) throw new InvalidPull("Pull request target changed.");
    const checks: Check[] = [], rollup = (p.statusCheckRollup ?? []) as Array<{ state?: string; status?: string; conclusion?: string }>;
    if ((!publishingHead || publishingHead === p.headRefOid) && p.state === "OPEN" && rollup.some((c) => !["SUCCESS", "NEUTRAL", "SKIPPED"].includes(c.state ?? (c.status === "COMPLETED" ? c.conclusion ?? "" : "")))) {
      const r = await this.command(`gh pr checks ${q(url)} --required --json name,bucket,link`);
      if (r.ok) checks.push(...JSON.parse(r.stdout) as Check[]);
      else if (!/^no (?:required )?checks reported on the /u.test(r.stderr)) throw Error(r.stderr.trim() || "Cannot read required GitHub checks.");
    }
    const failed = checks.filter((c) => c.bucket === "fail" || c.bucket === "cancel"), pending = checks.some((c) => c.bucket === "pending") || (rollup.length === 0 && p.mergeStateStatus !== "BLOCKED" && Date.now() - publishedAt < 120_000);
    const rebase = p.mergeable === "CONFLICTING" || ["CONFLICTING", "DIRTY"].includes(p.mergeStateStatus) ? `GitHub PR conflicts with ${this.repo.baseBranch}.` : p.mergeStateStatus === "BEHIND" ? `GitHub PR is behind ${this.repo.baseBranch}.` : undefined;
    const approval = p.reviewDecision === "REVIEW_REQUIRED" ? "This PR needs your approval on GitHub." : p.reviewDecision === "CHANGES_REQUESTED" ? "GitHub requested changes. This PR needs your approval after the changes are addressed." : undefined;
    const ci = failed.length ? "failed" : pending ? "pending" : "passed";
    return { url, state: p.state.toLowerCase(), head: p.headRefOid, failed, approval, rebase, calculating: p.mergeable === "UNKNOWN" || p.mergeStateStatus === "UNKNOWN", ci, key: JSON.stringify([rebase ? p.baseRefOid : null, p.mergeable, p.mergeStateStatus, p.reviewDecision, ci, checks.map((c) => `${c.name}:${c.bucket}`).sort()]) };
  }
  async merge(url: string, head: string): Promise<string | null> { const r = await this.command(`gh pr merge ${q(url)} --${this.repo.mergeMethod} --match-head-commit ${q(head)}`); return r.ok ? null : (r.stderr.trim() || r.stdout.trim() || `gh pr merge exited with status ${r.exitCode}.`); }
  async deleteBranch(head: string) { const ref = `refs/heads/${this.branch}`; await this.run(`remote=$(git ls-remote origin ${q(ref)}) && { test -z "$remote" || git push ${q(`--force-with-lease=${ref}:${head}`)} origin ${q(`:${ref}`)}; }`, "PR merged, but could not clean up its remote branch."); }
}
