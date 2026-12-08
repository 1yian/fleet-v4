import type { HostConfig, RepoConfig } from "../config/schema.ts";
import { landingPreflight } from "./landingPreflight.ts";
import { parseKeyValues, runOnHost, shellQuote } from "./hosts.ts";

// Snapshot an immutable commit. Later fetches must not move a queued target.
export async function upstreamCandidate(repo: RepoConfig, host?: HostConfig): Promise<{ head: string | null; state: string }> {
  const base = shellQuote(repo.baseBranch || 'main');
  const result = await runOnHost(host, `set -e
    git remote get-url origin >/dev/null 2>&1 || { echo 'skipped: no origin remote'; exit 0; }
    GIT_TERMINAL_PROMPT=0 git fetch -q --no-write-fetch-head origin ${shellQuote(`+refs/heads/${repo.baseBranch || 'main'}:refs/remotes/origin/${repo.baseBranch || 'main'}`)} || exit 1
    sha=$(git rev-parse --verify refs/remotes/origin/${base}) || exit 1
    local_head=$(git rev-parse --verify refs/heads/${base})
    if [ "$sha" = "$local_head" ]; then echo 'already current';
    elif git merge-base --is-ancestor "$sha" "$local_head"; then echo "local ahead ($local_head; origin $sha)";
    else echo "$sha"; fi`, { cwd: repo.path, timeoutMs: 60_000 });
  if (!result.ok) throw Error('Cannot confirm origin base.');
  const state = result.stdout.trim();
  return /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(state) ? { head: state, state: `queued origin ${state}` } : { head: null, state };
}

export async function applyUpstream(repo: RepoConfig, host: HostConfig | undefined, sha: string): Promise<void> {
  // Already applied is success after a restart. Use Git's non-forcing checkout
  // and fast-forward so unrelated local edits need not block the project.
  const base = shellQuote(repo.baseBranch || 'main');
  const result = await runOnHost(host, `${landingPreflight(repo.path)}
    git merge-base --is-ancestor ${shellQuote(sha)} refs/heads/${base} && exit 0
    local_head=$(git rev-parse refs/heads/${base}) || exit 1
    echo "LOCAL_HEAD=$local_head"
    target=${shellQuote(sha)}
    if ! git merge-base --is-ancestor "$local_head" "$target"; then
      ${repo.delivery === "pr" ? "exit 1 # PR clones must fast-forward only" : ""}
      # Merge in the object database first. On conflict leave the checkout and index untouched.
      tree=$(git merge-tree --write-tree "$local_head" "$target") || exit 1
      target=$(git commit-tree "$tree" -p "$local_head" -p "$target" -m 'Integrate queued upstream changes') || exit 1
    fi
    test "$(git symbolic-ref -q HEAD)" = refs/heads/${base} || git checkout -q --no-overwrite-ignore ${base} || exit 1
    git merge -q --ff-only --no-overwrite-ignore "$target"`, { cwd: repo.path, timeoutMs: 60_000 });
  if (!result.ok) {
    const kv = parseKeyValues(result.stdout);
    const detail = [kv["REPAIR"], kv["SETUP"] || "Check for conflicts or a busy checkout, then retry the upstream item."].filter(Boolean).join(" ");
    throw Error(`Cannot safely integrate origin ${sha} into ${repo.baseBranch} (${kv["LOCAL_HEAD"] || "unknown local commit"}). ${detail}`);
  }
}
