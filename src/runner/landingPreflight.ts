import { resolveRemotePathExpr } from "./hosts.ts";

// Run in the same shell as the landing, locally or via SSH. Validate the
// metadata location *before* attempting repairs; never repair a bare source
// repo, parent checkout, or linked worktree mistaken for the managed clone.
export function landingPreflight(path: string): string {
  return `REPO=${resolveRemotePathExpr(path)}
unset GIT_DIR GIT_COMMON_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_CONFIG GIT_CONFIG_COUNT GIT_CONFIG_PARAMETERS
setup() { echo "SETUP=Managed repo setup issue: $1"; exit 1; }
[ -d "$REPO/.git" ] && [ ! -L "$REPO/.git" ] || setup "Expected a managed checkout with a local .git directory."
common=$(git -C "$REPO" rev-parse --path-format=absolute --git-common-dir) && [ "$common" = "$(cd "$REPO/.git" && pwd -P)" ] || setup "Unexpected Git common directory."
[ -f "$REPO/.git/config" ] && [ ! -L "$REPO/.git/config" ] || setup "Expected a local config file."
if [ "$(git -C "$REPO" config --local --bool core.bare)" = true ]; then
  git -C "$REPO" config --local core.bare false || setup "Cannot repair core.bare."
  echo "REPAIR=Repaired core.bare=true."
fi
top=$(git -C "$REPO" rev-parse --show-toplevel) && [ "$top" = "$(cd "$REPO" && pwd -P)" ] || setup "Not the expected non-bare working tree."
git -C "$REPO" rev-parse --verify 'HEAD^{commit}' >/dev/null || setup "Unreadable HEAD."
git -C "$REPO" worktree prune --expire now || setup "Cannot prune stale worktrees."
refs=$(git -C "$REPO" for-each-ref --format='%(refname)' refs/heads/fleet) || setup "Cannot inspect branches."
if printf '%s\\n' "$refs" | grep -q '^refs/heads/fleet/fixture'; then setup "Unexpected fleet/fixture* branch; inspect it before landing."; fi`;
}
