import { existsSync, mkdirSync, rmSync } from "node:fs";
import { platform } from "node:os";
import { join, resolve } from "node:path";
import type { RepoConfig } from "../config/schema.ts";
import { expandHome } from "../config/store.ts";
import type { SecretScrubber } from "../security/secretScrubber.ts";
import type { SecretStore } from "../security/secretStore.ts";

export interface ProvisionedWorktree {
  readonly worktreePath: string;
  readonly branchName: string;
  readonly repoPath: string;
  readonly baseBranch: string;
  readonly cowCloned: readonly string[];
  readonly startupLog: string;
  readonly startupOk: boolean;
  readonly startupDurationMs: number;
}

export interface StartupScriptResult {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly durationMs: number;
  readonly scrubbedOutput: string;
  readonly redactionCount: number;
}

function runGit(cwd: string, args: readonly string[]): { readonly ok: boolean; readonly stdout: string; readonly stderr: string } {
  const res = Bun.spawnSync(["git", "-C", cwd, ...args]);
  return {
    ok: res.exitCode === 0,
    stdout: res.stdout.toString().trim(),
    stderr: res.stderr.toString().trim(),
  };
}

function cowCopyDir(src: string, dest: string): boolean {
  if (!existsSync(src) || existsSync(dest)) return false;
  const os = platform();
  if (os === "darwin") {
    const res = Bun.spawnSync(["cp", "-cR", src, dest]);
    return res.exitCode === 0;
  }
  const res = Bun.spawnSync(["cp", "--reflink=auto", "-a", src, dest]);
  return res.exitCode === 0;
}

export async function runStartupScript(
  worktreePath: string,
  repo: RepoConfig,
  secretStore: SecretStore,
  scrubber: SecretScrubber,
  timeoutMs = 90_000,
): Promise<StartupScriptResult> {
  const script = repo.startupScript.trim();
  if (!script) {
    return { ok: true, exitCode: 0, durationMs: 0, scrubbedOutput: "", redactionCount: 0 };
  }

  const started = Date.now();
  const secretsEnv = secretStore.getEnvForRepo(repo.id);
  const proc = Bun.spawn(["/bin/sh", "-c", script], {
    cwd: worktreePath,
    env: {
      ...process.env,
      ...secretsEnv,
      FLEET_REPO_ID: repo.id,
      FLEET_WORKTREE: worktreePath,
    },
    stdout: "pipe",
    stderr: "pipe",
  });

  const timer = setTimeout(() => {
    try {
      proc.kill("SIGKILL");
    } catch {}
  }, timeoutMs);

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);

  const combined = [stdout, stderr].filter(Boolean).join("\n").trim();
  const scrubbed = scrubber.scrub(combined);
  return {
    ok: exitCode === 0,
    exitCode,
    durationMs: Date.now() - started,
    scrubbedOutput: scrubbed.text.slice(-8000),
    redactionCount: scrubbed.redacted,
  };
}

export async function provisionWorktree(opts: {
  readonly workspacesDir: string;
  readonly cardId: string;
  readonly repo: RepoConfig;
  readonly branchFromRef?: string | null;
  readonly secretStore: SecretStore;
  readonly scrubber: SecretScrubber;
}): Promise<ProvisionedWorktree> {
  const repoPath = expandHome(opts.repo.path);
  if (!existsSync(repoPath)) {
    throw new Error(`Repo path does not exist: ${repoPath}`);
  }

  mkdirSync(opts.workspacesDir, { recursive: true });
  const worktreePath = resolve(opts.workspacesDir, opts.cardId);
  const branchName = `fleet/${opts.cardId}`;
  const startRef = opts.branchFromRef || opts.repo.baseBranch || "main";

  if (!existsSync(worktreePath)) {
    const branchExists = runGit(repoPath, ["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`]).ok;
    const args = branchExists
      ? ["worktree", "add", worktreePath, branchName]
      : ["worktree", "add", "-b", branchName, worktreePath, startRef];
    const addRes = runGit(repoPath, args);
    if (!addRes.ok) {
      const fallbackArgs = branchExists
        ? ["worktree", "add", "--force", worktreePath, branchName]
        : ["worktree", "add", "-b", branchName, worktreePath, "HEAD"];
      const retry = runGit(repoPath, fallbackArgs);
      if (!retry.ok) {
        throw new Error(`git worktree add failed: ${retry.stderr || addRes.stderr}`);
      }
    }
  }

  const cowCloned: string[] = [];
  for (const relPath of opts.repo.cowPaths) {
    const cleanRel = relPath.replace(/^\/+/u, "");
    if (!cleanRel || cleanRel.includes("..")) continue;
    const src = join(repoPath, cleanRel);
    const dest = join(worktreePath, cleanRel);
    if (cowCopyDir(src, dest)) {
      cowCloned.push(cleanRel);
    }
  }

  const startup = await runStartupScript(worktreePath, opts.repo, opts.secretStore, opts.scrubber);

  return {
    worktreePath,
    branchName,
    repoPath,
    baseBranch: opts.repo.baseBranch,
    cowCloned,
    startupLog: startup.scrubbedOutput,
    startupOk: startup.ok,
    startupDurationMs: startup.durationMs,
  };
}

export function cleanupWorktree(repoPath: string, worktreePath: string): void {
  const resolvedRepo = expandHome(repoPath);
  if (existsSync(resolvedRepo) && existsSync(worktreePath)) {
    runGit(resolvedRepo, ["worktree", "remove", "--force", worktreePath]);
    runGit(resolvedRepo, ["worktree", "prune"]);
  }
  if (existsSync(worktreePath)) {
    rmSync(worktreePath, { recursive: true, force: true });
  }
}

export function getWorktreeDiff(worktreePath: string, baseBranch = "main"): {
  readonly stat: string;
  readonly diff: string;
  readonly files: readonly string[];
  readonly dirty: boolean;
} {
  if (!existsSync(worktreePath)) {
    return { stat: "", diff: "", files: [], dirty: false };
  }
  const status = runGit(worktreePath, ["status", "--porcelain"]);
  const base = runGit(worktreePath, ["merge-base", "HEAD", baseBranch]);
  const ref = base.ok && base.stdout ? base.stdout : "HEAD";
  const diffRes = runGit(worktreePath, ["diff", ref]);
  const statRes = runGit(worktreePath, ["diff", "--stat", ref]);
  const filesRes = runGit(worktreePath, ["diff", "--name-only", ref]);
  const files = filesRes.stdout
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    stat: statRes.stdout,
    diff: diffRes.stdout.slice(0, 60_000),
    files,
    dirty: status.stdout.length > 0,
  };
}
