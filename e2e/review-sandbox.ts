// bun e2e/review-sandbox.ts [ssh-target] -- no Fleet server or model required.
import { HostConfigSchema } from "../src/config/schema.ts";
import { runOnHost, shellQuote as q } from "../src/runner/hosts.ts";
import { prepareReviewCopy } from "../src/runner/reviewCopy.ts";
import { prepareReviewLaunch, reviewExec } from "../src/runner/reviewSandbox.ts";

const host = HostConfigSchema.parse({ id: "test", label: "Sandbox integration", sshTarget: process.argv[2] ?? null });
const run = async (cmd: string) => {
  const res = await runOnHost(host, cmd);
  if (!res.ok) throw new Error(res.stderr || `Host command exited ${res.exitCode}`);
  return res.stdout.trim();
};
const root = await run('cd "$(mktemp -d)" && pwd -P');
const repo = `${root}/builder`;
try {
  const head = await run(`set -eu; git init -q ${q(repo)}; cd ${q(repo)}; echo evidence >file; git add file; git -c user.name=test -c user.email=test@local commit -qm initial; git rev-parse HEAD`);
  const copy = await prepareReviewCopy(host, repo, head);
  const credential = `${root}/mock credential`;
  await run(`echo fixture > ${q(credential)}`);
  const launch = await prepareReviewLaunch(host, copy, [credential]);
  try {
    const res = await reviewExec(host, launch, `set -eu; test "$(cat file)" = evidence; test "$(git rev-parse HEAD)" = ${q(head)}; echo ok > "$TMPDIR/out"; if cat ${q(credential)} >/dev/null || touch forbidden || git update-ref refs/heads/forbidden HEAD; then exit 1; fi`);
    if (!res.ok) throw new Error(res.stderr);
    await run(`test ! -e ${q(`${copy}/forbidden`)} && ! git -C ${q(repo)} show-ref --verify --quiet refs/heads/forbidden`);
    console.log(`PASS ${launch.os}: read file and detached HEAD, wrote scratch, denied credential read and checkout/git-ref writes.`);
  } finally { await run(`rm -rf -- ${q(launch.scratch)}`); }
} finally { await run(`rm -rf -- ${q(root)}`); }
