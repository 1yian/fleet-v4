import type { HostConfig } from "../config/schema.ts";
import { runOnHost, shellQuote } from "../runner/hosts.ts";

export async function checkpointWorktree(host: HostConfig | undefined, cwd: string, branch: string): Promise<string> {
  // Never stage into the wrong worktree, or convert an interrupted Git operation into a WIP.
  const command = [
    `test "$(git symbolic-ref -q HEAD)" = ${shellQuote(`refs/heads/${branch}`)} || exit 2`,
    'dirty=$(git status --porcelain) || exit 1; [ -n "$dirty" ] || exit 0',
    'for op in MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD rebase-apply rebase-merge; do test ! -e "$(git rev-parse --git-path "$op")" || exit 3; done',
    'conflicts=$(git ls-files -u) && test -z "$conflicts" || exit 3',
    `git add -A && git -c user.name='Fleet Runner' -c user.email=runner@example.invalid commit -qm ${shellQuote(`WIP: checkpoint ${branch}`)} && dirty=$(git status --porcelain) && test -z "$dirty" && git rev-parse --short HEAD`,
  ].join("\n");
  const r = await runOnHost(host, `sh -c ${shellQuote(command)}`, { cwd });
  if (!r.ok) throw new Error(`WIP checkpoint failed on ${branch} (exit ${r.exitCode}); inspect the preserved worktree.`);
  return r.stdout.trim();
}

// Include metadata for dirty files: porcelain alone stays ' M' across successive edits.
export async function progressSignature(host: HostConfig | undefined, cwd: string): Promise<string> {
  const metadata = `while (<STDIN>) { chomp; my @s = lstat($_); print $_, "\\0", join(":", @s[1,2,7,9,10]), "\\0"; }`;
  const command = ["git rev-parse HEAD", "git diff --cached --raw --no-abbrev | git hash-object --stdin", `git ls-files -z --modified --deleted --others --exclude-standard | perl -0e ${shellQuote(metadata)} | git hash-object --stdin`].join(" && ");
  const r = await runOnHost(host, `bash -o pipefail -c ${shellQuote(command)}`, { cwd });
  if (!r.ok) throw new Error("Cannot sample worktree");
  return r.stdout;
}

export function monitorWorker(sample: () => Promise<string>, flag: () => void, interval = 60_000, threshold = 30 * 60_000) {
  let last: string | undefined, since = Date.now(), flagged = false, busy = false, stopped = false;
  const poll = async () => {
    if (busy) return;
    busy = true;
    try {
      const signature = await sample();
      if (stopped) return;
      if (signature !== last) { last = signature; since = Date.now(); flagged = false; }
      else if (!flagged && Date.now() - since >= threshold) { flag(); flagged = true; }
    } catch { last = undefined; } finally { busy = false; }
  };
  void poll();
  const timer = setInterval(() => void poll(), interval);
  return () => { stopped = true; clearInterval(timer); };
}
