import type { HostConfig } from "../config/schema.ts";
import { runOnHost, shellQuote as q } from "./hosts.ts";

/** The private worktree ref survives a host restart independently of verdicts. */
export async function prepareReviewCopy(host: HostConfig | undefined, builder: string, head: string) {
  if (!builder || !/^[a-f0-9]{40,64}$/u.test(head)) throw new Error("Invalid review copy assignment.");
  const copy = `${builder}.review`;
  const git = `git -c core.hooksPath=/dev/null -C ${q(copy)}`;
  const ref = "refs/worktree/fleet-assigned";
  const res = await runOnHost(host, `set -eu
if [ -e ${q(copy)} ] || [ -L ${q(copy)} ]; then
  [ ! -L ${q(copy)} ] && [ -f ${q(`${copy}/.git`)} ] || exit 1
  [ "$(${git} rev-parse --path-format=absolute --git-common-dir)" = "$(git -C ${q(builder)} rev-parse --path-format=absolute --git-common-dir)" ] || exit 1
  assigned=$(${git} rev-parse --verify ${ref})
  current=$(${git} rev-parse HEAD)
  [ "$assigned" = "$current" ] && ! ${git} symbolic-ref -q HEAD || exit 1
  dirty=$(${git} status --porcelain --ignored --untracked-files=all --ignore-submodules=none)
  [ -z "$dirty" ] || exit 1
  ${git} checkout --detach --no-overwrite-ignore ${head}
else
  git -c core.hooksPath=/dev/null -C ${q(builder)} worktree add --detach ${q(copy)} ${head}
fi
${git} update-ref ${ref} ${head}`);
  if (!res.ok) throw new Error(`Cannot prepare review copy ${copy}; inspect for edits or unexpected commits. ${res.stderr.trim()}`);
  return copy;
}
