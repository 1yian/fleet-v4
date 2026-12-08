import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { expandHome } from "../config/store.ts";

const exec = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await exec("git", ["-C", expandHome(cwd), ...args], { timeout: 120_000 })).stdout.trim();
export const privateStore = (worktree: string): string => join(dirname(worktree), ".git-stores", basename(worktree));

export async function createPrivateWorktree(repo: string, worktree: string, branch: string, start: string, parent?: string): Promise<void> {
  const store = privateStore(worktree);
  if (existsSync(store)) {
    await git(store, "worktree", "prune", "--expire=now");
  } else {
    mkdirSync(dirname(store), { recursive: true });
    const temp = mkdtempSync(`${store}.`);
    try {
      await git(repo, "clone", "-q", "--mirror", "--shared", "--ref-format=reftable", "--", ".", temp);
      await git(temp, "config", "--unset", "remote.origin.mirror");
      await git(temp, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
      const origin = await git(repo, "remote", "get-url", "origin").catch(() => repo);
      await git(temp, "remote", "set-url", "origin", origin);
      renameSync(temp, store);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  }
  if (parent && existsSync(privateStore(parent))) {
    await git(store, "fetch", "--no-tags", privateStore(parent), `refs/heads/${start}`);
    start = "FETCH_HEAD";
  }
  if (await git(store, "show-ref", "--verify", `refs/heads/${branch}`).then(() => true, () => false)) {
    await git(store, "worktree", "add", "-q", worktree, branch);
  } else {
    await git(store, "worktree", "add", "-q", "-b", branch, worktree, start);
  }
}

export async function publishPrivateBranch(repo: string, worktree: string, branch: string, head: string): Promise<void> {
  const store = privateStore(worktree);
  if (!existsSync(store)) return;
  if (branch !== `fleet/${basename(worktree)}` || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(head)) throw Error("Invalid private branch publication.");
  const ref = `refs/heads/${branch}`;
  if (await git(store, "rev-parse", "--verify", ref) !== head) throw Error(`Private branch ${branch} changed since verification.`);
  const old = await git(repo, "rev-parse", "--verify", "--quiet", ref).catch(() => "");
  await git(repo, "fetch", "-q", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", store, head);
  await git(repo, "update-ref", "--no-deref", ref, head, old);
}
