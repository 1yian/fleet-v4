import type { HostConfig } from "../config/schema.ts";
import { resolveRemotePathExpr, runOnHost, shellQuote as q } from "./hosts.ts";

export interface ReviewLaunch { os: string; copy: string; gitDir: string; scratch: string; protectedPaths: string[] }

export function reviewerProtectedPaths(home: string, fleetHome: string): string[] {
  return [...new Set([
    ...[".fleet-v4/secrets", ".fleet-secrets", ".ssh", ".aws", ".gnupg", ".pi/agent", ".pi/agent/auth.json", ".config/gh", ".git-credentials", "Library/Keychains"].map(p => `${home}/${p}`),
    `${fleetHome}/secrets`, "/Library/Keychains", "/System/Library/Keychains",
  ])];
}

/** Construct argv on the runner, never from reviewer-provided paths/options. */
export function reviewLaunchArgs({ os, copy, gitDir, scratch, protectedPaths }: ReviewLaunch, command: string): string[] {
  if (!protectedPaths.length || ![copy, gitDir, scratch, ...protectedPaths].every(p => p.startsWith("/") && [...p].every(c => c.charCodeAt(0) >= 32))) throw new Error("Invalid review launch paths");
  const env = ["/usr/bin/env", "-i", "PATH=/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin", `HOME=${scratch}`, `TMPDIR=${scratch}`, "GIT_OPTIONAL_LOCKS=0", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "/bin/sh", "-c", command];
  if (os === "Darwin") {
    const sub = (p: string) => `(subpath ${JSON.stringify(p)})`;
    const profile = ["(version 1)", "(allow default)", "(deny network*)",
      "(deny job-creation)", "(deny appleevent-send)", "(deny file-link)",
      '(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd") (global-name-prefix "com.apple.securityd.") (global-name "com.apple.security.agent"))',
      '(deny mach-lookup (global-name "com.apple.coreservices.launchservicesd") (global-name "com.apple.coreservices.appleevents") (global-name-prefix "com.apple.lsd."))',
      '(deny process-exec (literal "/usr/bin/open") (literal "/bin/launchctl") (literal "/usr/bin/osascript"))',
      `(deny file-read* ${protectedPaths.map(sub).join(" ")})`,
      "(deny file-write*)", `(allow file-write* ${sub(scratch)} (literal "/dev/null"))`,
      `(deny file-write* ${sub(copy)} ${sub(gitDir)})`].join("\n");
    return ["/usr/bin/sandbox-exec", "-p", profile, ...env];
  }
  if (os !== "Linux") throw new Error(`Unsupported reviewer sandbox: ${os}`);
  const systemMounts = ["/usr", "/bin", "/lib", "/lib64", "/etc/ld.so.cache"];
  const within = (p: string, dir: string) => p === dir || p.startsWith(`${dir}/`);
  if ([...systemMounts, copy, gitDir, scratch].some(m => protectedPaths.some(p => within(p, m) || within(m, p)))) throw new Error("Protected path overlaps review mount");
  return ["bwrap", "--unshare-all", "--die-with-parent", "--new-session", ...systemMounts.flatMap(p => ["--ro-bind-try", p, p]), "--dev", "/dev", "--proc", "/proc", "--ro-bind", copy, copy, "--ro-bind", gitDir, gitDir, "--bind", scratch, scratch, "--remount-ro", "/", "--chdir", copy, ...env];
}

export async function prepareReviewLaunch(host: HostConfig, copy: string, extraProtected: string[] = []): Promise<ReviewLaunch> {
  const result = await runOnHost(host, `set -eu; cd ${q(copy)}; uname -s; pwd -P; common=$(git rev-parse --path-format=absolute --git-common-dir); (cd "$common" && pwd -P); (cd "$HOME" && pwd -P); printf '%s\\n' ${resolveRemotePathExpr(host.fleetHome || "~/.fleet-v4")}; cd "$(mktemp -d)"; pwd -P`);
  const [os, canonical, gitDir, home, fleetHome, scratch] = result.stdout.trim().split("\n");
  if (!result.ok || !os || !canonical || !gitDir || !home || !fleetHome || !scratch) throw new Error("Cannot resolve reviewer launch paths");
  try {
    const paths = [...reviewerProtectedPaths(home, fleetHome), ...extraProtected];
    // Seatbelt matches resolved filesystem paths. Protect symlink targets as well.
    const resolved = await runOnHost(host, `set -eu; for p in ${paths.map(q).join(" ")}; do if [ -e "$p" ]; then realpath "$p"; fi; done`);
    if (!resolved.ok) throw new Error("Cannot resolve protected reviewer paths");
    const launch = { os, copy: canonical, gitDir, scratch, protectedPaths: [...new Set([...paths, ...resolved.stdout.split("\n").filter(Boolean)])] };
    // Open existing files for append without writing data; failed confinement
    // cannot corrupt the checkout.
    const probe = await reviewExec(host, launch, `set -eu; test -r .git; test -r ${q(`${gitDir}/HEAD`)}; touch "$TMPDIR/probe"; rm "$TMPDIR/probe"; if (: >> .git) || (: >> ${q(`${gitDir}/HEAD`)}); then exit 1; fi`);
    if (!probe.ok) throw new Error(`Reviewer sandbox preflight failed: exit ${probe.exitCode}${probe.signalCode ? ` (${probe.signalCode})` : ""}; stderr: ${probe.stderr.trim() || "(empty)"}`);
    return launch;
  } catch (error) {
    await runOnHost(host, `rmdir -- ${q(scratch)}`);
    throw error;
  }
}

export const reviewExec = (host: HostConfig, launch: ReviewLaunch, command: string) => runOnHost(host, `cd ${q(launch.copy)} && exec ${reviewLaunchArgs(launch, command).map(q).join(" ")}`);
