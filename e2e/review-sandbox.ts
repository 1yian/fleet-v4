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
    // Positive control: an offline host or missing curl must not pass the network test.
    const connect = '/usr/bin/curl -q --noproxy "*" --max-time 5 -s -o /dev/null http://1.1.1.1/';
    await run(connect);
    const res = await reviewExec(host, launch, `set -eu
      denied() { if "$@" >/dev/null 2>&1; then echo "Unexpected success: $1" >&2; exit 1; fi; }
      test "$(cat file)" = evidence; test "$(git rev-parse HEAD)" = ${q(head)}; echo ok > "$TMPDIR/out"
      denied cat ${q(credential)}; denied ln ${q(credential)} "$TMPDIR/alias"
      denied touch forbidden; denied git update-ref refs/heads/forbidden HEAD
      test -x /usr/bin/curl; denied ${connect}
      printf '[credential]\\nhelper = store\\n' > "$HOME/.gitconfig"
      echo 'https://fixture:dummy@review.invalid' > "$HOME/.git-credentials"
      export GIT_TERMINAL_PROMPT=0
      printf 'protocol=https\\nhost=review.invalid\\n\\n' | denied git credential fill
      ${launch.os === "Darwin" ? `test -x /usr/bin/security; denied /usr/bin/security find-generic-password
      # Only an exec error counts, never a launched tool's exit status.
      /usr/bin/perl -e '
        for my $tool (@ARGV) {
          my $status = system { $tool } $tool, "--help";
          next if $status == -1 && ($!{EPERM} || $!{EACCES});
          die "Expected exec denial: $tool (" . ($status == -1 ? "$!" : "wait status $status") . ")\\n";
        }
      ' /usr/bin/open /bin/launchctl /usr/bin/osascript` : ""}`);
    if (!res.ok) throw new Error(`Reviewer proof failed (exit ${res.exitCode}): ${res.stderr}`);
    await run(`test ! -e ${q(`${copy}/forbidden`)} && ! git -C ${q(repo)} show-ref --verify --quiet refs/heads/forbidden`);
    console.log(`PASS ${launch.os}: read file and detached HEAD, wrote scratch, denied credential read/link, Git credential lookup, network and checkout/git-ref writes.${launch.os === "Darwin" ? " Keychain and launcher probes denied." : ""}`);
  } finally { await run(`rm -rf -- ${q(launch.scratch)}`); }
} finally { await run(`rm -rf -- ${q(root)}`); }
