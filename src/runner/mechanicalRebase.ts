import type { HostConfig, RepoConfig } from "../config/schema.ts";
import { runOnHost, shellQuote } from "./hosts.ts";
import { readReviewChange } from "./reviewChange.ts";

/** Operates only on the verified, private card branch. Never fetch or update another ref. */
export async function mechanicalRebase(repo: RepoConfig, host: HostConfig | undefined, cwd: string, branch: string, head: string, target: string) {
  const run = (command: string) => runOnHost(host, command, { cwd });
  const before = await readReviewChange(cwd, target, host);
  const branchRef = await run('git symbolic-ref HEAD');
  if (before.head !== head || branch === repo.baseBranch || branchRef.stdout.trim() !== `refs/heads/${branch}`) throw Error("Worktree no longer matches queued branch and HEAD.");
  const inRebase = async () => (await run('test -d "$(git rev-parse --git-path rebase-merge)" || test -d "$(git rev-parse --git-path rebase-apply)"')).ok;
  if (await inRebase()) throw Error("Existing rebase in worktree; refusing to overwrite it.");
  // Keep cleanup in the same host process as Git (also on SSH disconnect).
  const rb = await run([
    'cleanup() { if test -d "$(git rev-parse --git-path rebase-merge)" || test -d "$(git rev-parse --git-path rebase-apply)"; then git rebase --abort || exit 1; fi; }',
    'trap cleanup EXIT; trap "exit 1" HUP INT TERM',
    `git -c rebase.updateRefs=false rebase --no-autostash ${shellQuote(target)} >&2 && exit 0`,
    'files=$(git diff --name-only --diff-filter=U) && test -n "$files" || exit 1',
    'printf "%s\\n" "$files"; exit 42',
  ].join('\n'));
  if (rb.exitCode === 42) return { issue: `Rebase conflicts: ${rb.stdout.trim()}` } as const;
  if (!rb.ok) throw Error(`Git rebase failed: ${rb.stderr}`);
  const candidate = (await run('git rev-parse HEAD')).stdout.trim();
  for (const check of repo.fastChecks ?? []) {
    const result = await runOnHost(host, `cd ${shellQuote(cwd)} && (${check})`, { isolatedCheck: true, timeoutMs: 120_000 });
    if (!result.ok) {
      const rolledBack = await run(`test "$(git symbolic-ref HEAD)" = ${shellQuote(`refs/heads/${branch}`)} && test "$(git rev-parse HEAD)" = ${shellQuote(candidate)} && git reset --keep ${shellQuote(head)}`);
      if (!rolledBack.ok) throw Error('Fast check failed; cannot safely restore the original card HEAD.');
      return { issue: `Fast check failed: ${check}\n${(result.stderr || result.stdout).slice(-2000)}` } as const;
    }
  }
  const after = await readReviewChange(cwd, target, host);
  if (after.head !== candidate || after.base !== target) throw Error('Fast checks changed the rebased HEAD.');
  return { before, after } as const;
}
