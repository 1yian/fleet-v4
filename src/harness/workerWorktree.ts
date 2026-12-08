import type { HostConfig } from "../config/schema.ts";
import { runOnHost, shellQuote } from "../runner/hosts.ts";

export async function checkpointWorktree(host: HostConfig | undefined, cwd: string, branch: string): Promise<string> {
  // A conflicted index cannot be stashed. Save the working files in a recovery
  // ref using a *separate* index; keep the original conflict stages and Git's
  // operation metadata alongside it. Never abort until the snapshot is pinned.
  const command = [
    'set -eu; umask 077',
    'unset GIT_DIR GIT_COMMON_DIR GIT_WORK_TREE GIT_INDEX_FILE',
    'test "$(git rev-parse --show-toplevel)" = "$(pwd -P)" || exit 2',
    `expected=${shellQuote(`refs/heads/${branch}`)}`,
    'admin=$(git rev-parse --absolute-git-dir); op=; state=',
    'for dir in rebase-merge rebase-apply; do if [ -d "$admin/$dir" ]; then op=rebase; state=$dir; break; fi; done',
    'if [ "$op" = rebase ]; then test "$(cat "$admin/$state/head-name")" = "$expected" || exit 2; else test "$(git symbolic-ref -q HEAD)" = "$expected" || exit 2; if [ -f "$admin/MERGE_HEAD" ]; then op=merge; fi; fi',
    `if [ -n "$op" ]; then
      save=$(mktemp -d "$admin/fleet-checkpoint.XXXXXXXX")
      head=$(git rev-parse HEAD)
      for file in index "$state" MERGE_HEAD MERGE_MSG MERGE_MODE MERGE_AUTOSTASH ORIG_HEAD; do
        if [ -n "$file" ] && [ -e "$admin/$file" ]; then cp -R "$admin/$file" "$save/"; fi
      done
      git status --porcelain=v1 -z > "$save/status"
      tree=$(export GIT_INDEX_FILE="$save/snapshot-index"; git read-tree HEAD && git add -A && git write-tree) || exit 1
      snapshot=$(git commit-tree "$tree" -p "$head" -m "Interrupted $op on $expected")
      ref="refs/fleet/checkpoints/$(basename "$save")"
      git update-ref "$ref" "$snapshot" ''
      if ! git "$op" --abort; then echo "$op abort failed; recovery: $ref and $save" >&2; exit 1; fi
      printf 'Aborted interrupted %s at %s; working files saved at %s, index and operation state at %s.\\n' "$op" "$head" "$ref" "$save"
    fi`,
    'test "$(git symbolic-ref -q HEAD)" = "$expected" || exit 2',
    'dirty=$(git status --porcelain) || exit 1; [ -n "$dirty" ] || exit 0',
    'for ref in MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD; do if git rev-parse --verify --quiet "$ref" >/dev/null; then exit 3; fi; done',
    'for op in rebase-apply rebase-merge; do test ! -e "$admin/$op" || exit 3; done',
    'conflicts=$(git ls-files -u) && test -z "$conflicts" || exit 3',
    `git add -A && git commit -qm ${shellQuote(`WIP: checkpoint ${branch}`)} && dirty=$(git status --porcelain) && test -z "$dirty" && echo "Checkpointed uncommitted work at $(git rev-parse --short HEAD)."`,
  ].join("\n");
  const r = await runOnHost(host, `sh -c ${shellQuote(command)}`, { cwd });
  if (!r.ok) throw new Error(`WIP checkpoint failed on ${branch} (exit ${r.exitCode}); inspect the preserved worktree. ${r.stderr.trim()}`);
  return r.stdout.trim();
}

export async function restoreCheckpointCommit(host: HostConfig | undefined, cwd: string, branch: string): Promise<boolean> {
  const command = [
    "set -eu",
    "unset GIT_DIR GIT_COMMON_DIR GIT_WORK_TREE GIT_INDEX_FILE",
    `test "$(git symbolic-ref -q HEAD)" = ${shellQuote(`refs/heads/${branch}`)} || exit 0`,
    'msg=$(git log -1 --format=%s HEAD 2>/dev/null || true)',
    'case "$msg" in "WIP: checkpoint "*) git rev-parse --verify HEAD~1 >/dev/null 2>&1 && git reset --mixed -q HEAD~1 && echo restored ;; esac',
  ].join("\n");
  const r = await runOnHost(host, `sh -c ${shellQuote(command)}`, { cwd });
  return r.ok && r.stdout.trim() === "restored";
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
