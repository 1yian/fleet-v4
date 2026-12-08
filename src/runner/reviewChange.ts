import { createHash } from "node:crypto";
import type { HostConfig } from "../config/schema.ts";
import { runOnHost, shellQuote } from "./hosts.ts";

export async function readReviewChange(worktree: string, baseBranch: string, host?: HostConfig) {
  const git = async (args: readonly string[]) => {
    if (!host?.sshTarget) {
      const proc = Bun.spawn(["git", "-C", worktree, ...args], { stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      if (exitCode !== 0) throw new Error(`Cannot inspect review range: ${stderr.trim() || `git exited ${exitCode}`}`);
      return stdout;
    }
    const res = await runOnHost(host, `git -C ${shellQuote(worktree)} ${args.map(shellQuote).join(" ")}`);
    if (!res.ok) throw new Error(`Cannot inspect review range: ${res.stderr.trim() || `git exited ${res.exitCode}`}`);
    return res.stdout;
  };
  const [status, headRaw, baseRaw] = await Promise.all([
    git(["status", "--porcelain", "--untracked-files=normal"]),
    git(["rev-parse", "--verify", "HEAD"]),
    git(["merge-base", "HEAD", baseBranch]),
  ]);
  if (status.trim()) throw new Error("Commit or remove outstanding worktree changes before review.");
  const head = headRaw.trim();
  const base = baseRaw.trim();
  const [diff, names] = await Promise.all([
    git(["diff", "--no-ext-diff", "--no-textconv", "--full-index", "--binary", base, head, "--"]),
    git(["diff", "--name-only", "-z", base, head, "--"]),
  ]);
  const fingerprint = createHash("sha256").update(names).update("\0").update(diff).digest("hex");
  return { base, head, diff, fingerprint, files: names.split("\0").filter(Boolean) };
}
