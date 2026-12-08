import { createHash } from "node:crypto";
import type { HostConfig } from "../config/schema.ts";
import { runOnHost, shellQuote } from "./hosts.ts";

export async function readReviewChange(worktree: string, baseBranch: string, host?: HostConfig) {
  const git = async (args: string) => {
    const res = await runOnHost(host, `git -C ${shellQuote(worktree)} ${args}`);
    if (!res.ok) throw new Error(`Cannot inspect review range: ${res.stderr.trim() || `git exited ${res.exitCode}`}`);
    return res.stdout;
  };
  if ((await git("status --porcelain --untracked-files=normal")).trim()) throw new Error("Commit or remove outstanding worktree changes before review.");
  const head = (await git("rev-parse --verify HEAD")).trim();
  const base = (await git(`merge-base ${shellQuote(head)} ${shellQuote(baseBranch)}`)).trim();
  const range = `${shellQuote(base)} ${shellQuote(head)} --`;
  const [diff, names] = await Promise.all([git(`diff --no-ext-diff --no-textconv --full-index --binary ${range}`), git(`diff --name-only -z ${range}`)]);
  const fingerprint = createHash("sha256").update(names).update("\0").update(diff).digest("hex");
  return { base, head, diff, fingerprint, files: names.split("\0").filter(Boolean) };
}
