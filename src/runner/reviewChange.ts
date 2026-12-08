import { createHash } from "node:crypto";
import type { HostConfig } from "../config/schema.ts";
import { runOnHost, shellQuote } from "./hosts.ts";

export async function readReviewChange(worktree: string, baseBranch: string, host?: HostConfig, rebaseTarget?: string) {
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
  let base = baseRaw.trim();
  // Landing can fetch upstream without advancing the local base branch. Once
  // the builder incorporates that commit, don't review its changes as builder work.
  if (rebaseTarget && rebaseTarget !== base) {
    const [targetInHead, targetAfterBase] = await Promise.all([
      git(["merge-base", head, rebaseTarget]),
      git(["merge-base", base, rebaseTarget]),
    ]);
    if (targetInHead.trim() === rebaseTarget && targetAfterBase.trim() === base) base = rebaseTarget;
  }
  const [diff, names, subjects] = await Promise.all([
    git(["diff", "--no-ext-diff", "--no-textconv", "--full-index", "--binary", base, head, "--"]),
    git(["diff", "--name-only", "-z", base, head, "--"]),
    git(["log", "--format=%s", `${base}..${head}`]),
  ]);
  if (subjects.split("\n").some((line) => line.startsWith("WIP: checkpoint "))) {
    throw new Error("Branch contains a WIP checkpoint commit; squash or reword it into clean commits before review.");
  }
  const fingerprint = createHash("sha256").update(names).update("\0").update(diff).digest("hex");
  return { base, head, diff, fingerprint, files: names.split("\0").filter(Boolean) };
}
