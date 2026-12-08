import type { HostConfig } from "../config/schema.ts";
import { runOnHost, shellQuote as q } from "./hosts.ts";

export interface ReviewLaunch { os: string; copy: string; gitDir: string; scratch: string }

/** Construct argv on the runner, never from reviewer-provided paths/options. */
export function reviewLaunchArgs({ os, copy, gitDir, scratch }: ReviewLaunch, command: string): string[] {
  if (![copy, gitDir, scratch].every(p => p.startsWith("/") && [...p].every(c => c.charCodeAt(0) >= 32))) throw new Error("Invalid review launch paths");
  const env = ["/usr/bin/env", "-i", "PATH=/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin", `HOME=${scratch}`, `TMPDIR=${scratch}`, "GIT_OPTIONAL_LOCKS=0", "/bin/sh", "-c", command];
  if (os === "Darwin") {
    const sub = (p: string) => `(subpath ${JSON.stringify(p)})`;
    const profile = ["(version 1)", "(allow default)", "(deny network*)", "(deny file-read-data)",
      `(allow file-read-data ${[copy, gitDir, scratch, "/bin", "/sbin", "/usr", "/System", "/Library/Developer", "/opt/homebrew", "/private/etc", "/dev"].map(sub).join(" ")})`,
      "(deny file-write*)", `(allow file-write* ${sub(scratch)} (literal "/dev/null"))`,
      `(deny file-write* ${sub(copy)} ${sub(gitDir)})`].join("\n");
    return ["/usr/bin/sandbox-exec", "-p", profile, ...env];
  }
  if (os !== "Linux") throw new Error(`Unsupported reviewer sandbox: ${os}`);
  return ["bwrap", "--unshare-all", "--die-with-parent", "--new-session", ...["/usr", "/bin", "/lib", "/lib64", "/etc"].flatMap(p => ["--ro-bind-try", p, p]), "--dev", "/dev", "--proc", "/proc", "--ro-bind", copy, copy, "--ro-bind", gitDir, gitDir, "--bind", scratch, scratch, "--chdir", copy, ...env];
}

export async function prepareReviewLaunch(host: HostConfig, copy: string): Promise<ReviewLaunch> {
  const result = await runOnHost(host, `set -eu; cd ${q(copy)}; uname -s; pwd -P; common=$(git rev-parse --path-format=absolute --git-common-dir); (cd "$common" && pwd -P); cd "$(mktemp -d)"; pwd -P`);
  const [os, canonical, gitDir, scratch] = result.stdout.trim().split("\n");
  if (!result.ok || !os || !canonical || !gitDir || !scratch) throw new Error("Cannot resolve reviewer launch paths");
  const launch = { os, copy: canonical, gitDir, scratch };
  // Host-side acceptance test before exposing the session. Open existing files for
  // append without writing data; failed confinement cannot corrupt the checkout.
  const probe = await reviewExec(host, launch, `set -eu; test -r .git; test -r ${q(`${gitDir}/HEAD`)}; touch "$TMPDIR/probe"; rm "$TMPDIR/probe"; if (: >> .git) || (: >> ${q(`${gitDir}/HEAD`)}); then exit 1; fi`);
  if (!probe.ok) {
    await runOnHost(host, `rmdir -- ${q(scratch)}`);
    throw new Error(`Reviewer sandbox preflight failed: ${probe.stderr.trim()}`);
  }
  return launch;
}

export const reviewExec = (host: HostConfig, launch: ReviewLaunch, command: string) => runOnHost(host, `cd ${q(launch.copy)} && exec ${reviewLaunchArgs(launch, command).map(q).join(" ")}`);
