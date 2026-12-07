import { existsSync, mkdirSync, rmSync } from "node:fs";
import { platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { HostConfig, RepoConfig } from "../config/schema.ts";
import { expandHome } from "../config/store.ts";
import type { SecretScrubber } from "../security/secretScrubber.ts";
import type { SecretStore } from "../security/secretStore.ts";
import { resolveRemotePathExpr, runOnHost, runOnHostSync, shellQuote } from "./hosts.ts";

export interface ManagedCloneResult {
  readonly ok: boolean;
  readonly managedPath: string;
  readonly cloneOrigin: string;
  readonly baseBranch: string;
  readonly freshlyCloned: boolean;
  readonly error?: string;
}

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

function isGitRemoteUrl(raw: string): boolean {
  return /^(?:https?:\/\/|ssh:\/\/|git@|git:\/\/)/iu.test(raw.trim());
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
  mkdirSync(dirname(dest), { recursive: true });
  const os = platform();
  if (os === "darwin") {
    const res = Bun.spawnSync(["cp", "-cR", src, dest]);
    return res.exitCode === 0;
  }
  const res = Bun.spawnSync(["cp", "--reflink=auto", "-a", src, dest]);
  return res.exitCode === 0;
}

export async function ensureManagedClone(opts: {
  readonly repo: RepoConfig;
  readonly host?: HostConfig;
  readonly managedPath: string;
}): Promise<ManagedCloneResult> {
  const source = (opts.repo.source || opts.repo.path).trim();
  const baseBranch = opts.repo.baseBranch || "main";

  if (opts.host?.sshTarget) {
    const managedExpr = resolveRemotePathExpr(opts.managedPath);
    const sourceIsUrl = isGitRemoteUrl(source);
    const sourceExpr = sourceIsUrl ? shellQuote(source) : resolveRemotePathExpr(source);
    const script = [
      `TARGET=${managedExpr}`,
      `SRC=${sourceExpr}`,
      'mkdir -p "$(dirname "$TARGET")"',
      'ORIGIN="$SRC"',
      sourceIsUrl
        ? 'true'
        : 'if [ -d "$SRC/.git" ]; then FOUND_REM=$(git -C "$SRC" remote get-url origin 2>/dev/null || true); if [ -n "$FOUND_REM" ]; then ORIGIN="$FOUND_REM"; fi; fi',
      'FRESH=0',
      'if [ ! -d "$TARGET/.git" ]; then',
      '  rm -rf "$TARGET"',
      '  if ! git clone "$ORIGIN" "$TARGET" >/dev/null 2>&1; then',
      '    if [ "$ORIGIN" != "$SRC" ] && [ -d "$SRC/.git" ]; then',
      '      git clone "$SRC" "$TARGET"',
      '      ORIGIN="$SRC"',
      "    else",
      '      echo "Clone failed for $ORIGIN" >&2',
      "      exit 1",
      "    fi",
      "  fi",
      "  FRESH=1",
      "else",
      '  git -C "$TARGET" fetch --prune origin >/dev/null 2>&1 || true',
      "fi",
      'BASE=$(git -C "$TARGET" symbolic-ref refs/remotes/origin/HEAD 2>/dev/null | sed "s@^refs/remotes/origin/@@" || true)',
      `if [ -z "$BASE" ]; then BASE=${shellQuote(baseBranch)}; fi`,
      'echo "MANAGED_PATH=$(cd "$TARGET" && pwd)"',
      'echo "CLONE_ORIGIN=$ORIGIN"',
      'echo "BASE_BRANCH=$BASE"',
      'echo "FRESH=$FRESH"',
    ].join("\n");

    const res = await runOnHost(opts.host, script, { timeoutMs: 180_000 });
    if (!res.ok) {
      return {
        ok: false,
        managedPath: opts.managedPath,
        cloneOrigin: source,
        baseBranch,
        freshlyCloned: false,
        error: (res.stderr || res.stdout || "Remote clone failed").trim().slice(0, 400),
      };
    }
    let managedPath = opts.managedPath;
    let cloneOrigin = source;
    let detectedBase = baseBranch;
    let freshlyCloned = false;
    for (const line of res.stdout.split("\n")) {
      if (line.startsWith("MANAGED_PATH=")) managedPath = line.slice("MANAGED_PATH=".length).trim();
      else if (line.startsWith("CLONE_ORIGIN=")) cloneOrigin = line.slice("CLONE_ORIGIN=".length).trim();
      else if (line.startsWith("BASE_BRANCH=")) detectedBase = line.slice("BASE_BRANCH=".length).trim() || baseBranch;
      else if (line.startsWith("FRESH=")) freshlyCloned = line.slice("FRESH=".length).trim() === "1";
    }
    return {
      ok: true,
      managedPath,
      cloneOrigin,
      baseBranch: detectedBase,
      freshlyCloned,
    };
  }

  const targetPath = expandHome(opts.managedPath);
  mkdirSync(dirname(targetPath), { recursive: true });
  let cloneOrigin = source;
  if (!isGitRemoteUrl(source)) {
    const resolvedSrc = expandHome(source);
    if (existsSync(join(resolvedSrc, ".git"))) {
      const rem = runGit(resolvedSrc, ["remote", "get-url", "origin"]);
      if (rem.ok && rem.stdout) {
        cloneOrigin = rem.stdout;
      } else {
        cloneOrigin = resolvedSrc;
      }
    } else {
      cloneOrigin = resolvedSrc;
    }
  }

  let freshlyCloned = false;
  if (!existsSync(join(targetPath, ".git"))) {
    if (existsSync(targetPath)) {
      rmSync(targetPath, { recursive: true, force: true });
    }
    const cloneRes = Bun.spawnSync(["git", "clone", cloneOrigin, targetPath]);
    if (cloneRes.exitCode !== 0) {
      const resolvedSrc = !isGitRemoteUrl(source) ? expandHome(source) : "";
      if (resolvedSrc && cloneOrigin !== resolvedSrc && existsSync(join(resolvedSrc, ".git"))) {
        const fallback = Bun.spawnSync(["git", "clone", resolvedSrc, targetPath]);
        if (fallback.exitCode !== 0) {
          return {
            ok: false,
            managedPath: targetPath,
            cloneOrigin: resolvedSrc,
            baseBranch,
            freshlyCloned: false,
            error: fallback.stderr.toString().trim() || cloneRes.stderr.toString().trim(),
          };
        }
        cloneOrigin = resolvedSrc;
      } else {
        return {
          ok: false,
          managedPath: targetPath,
          cloneOrigin,
          baseBranch,
          freshlyCloned: false,
          error: cloneRes.stderr.toString().trim() || `git clone exited with ${cloneRes.exitCode}`,
        };
      }
    }
    freshlyCloned = true;
  } else {
    runGit(targetPath, ["fetch", "--prune", "origin"]);
  }

  const headRef = runGit(targetPath, ["symbolic-ref", "refs/remotes/origin/HEAD"]);
  const detectedBase =
    headRef.ok && headRef.stdout
      ? headRef.stdout.replace(/^refs\/remotes\/origin\//u, "")
      : baseBranch;

  return {
    ok: true,
    managedPath: targetPath,
    cloneOrigin,
    baseBranch: detectedBase,
    freshlyCloned,
  };
}

export async function runStartupScript(
  worktreePath: string,
  repo: RepoConfig,
  secretStore: SecretStore,
  scrubber: SecretScrubber,
  timeoutMs = 90_000,
  host?: HostConfig,
): Promise<StartupScriptResult> {
  const script = repo.startupScript.trim();
  if (!script) {
    return { ok: true, exitCode: 0, durationMs: 0, scrubbedOutput: "", redactionCount: 0 };
  }

  const started = Date.now();
  const secretsEnv = secretStore.getEnvForRepo(repo.id);
  const fullEnv = {
    ...secretsEnv,
    FLEET_REPO_ID: repo.id,
    FLEET_WORKTREE: worktreePath,
  };

  if (host?.sshTarget) {
    const res = await runOnHost(host, script, {
      cwd: worktreePath,
      env: fullEnv,
      timeoutMs,
    });
    const combined = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
    const scrubbed = scrubber.scrub(combined);
    return {
      ok: res.ok,
      exitCode: res.exitCode,
      durationMs: res.durationMs,
      scrubbedOutput: scrubbed.text.slice(-8000),
      redactionCount: scrubbed.redacted,
    };
  }

  const proc = Bun.spawn(["/bin/sh", "-c", script], {
    cwd: worktreePath,
    env: {
      ...process.env,
      ...fullEnv,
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
  readonly host?: HostConfig;
  readonly branchFromRef?: string | null;
  readonly secretStore: SecretStore;
  readonly scrubber: SecretScrubber;
}): Promise<ProvisionedWorktree> {
  const branchName = `fleet/${opts.cardId}`;
  const startRef = opts.branchFromRef || opts.repo.baseBranch || "main";
  const cacheSeedSource = opts.repo.source && !isGitRemoteUrl(opts.repo.source) ? opts.repo.source : null;

  if (opts.host?.sshTarget) {
    const remoteFleetExpr = resolveRemotePathExpr(opts.host.fleetHome || "~/.fleet-v4");
    const remoteRepoExpr = resolveRemotePathExpr(opts.repo.path);
    const seedExpr = cacheSeedSource ? resolveRemotePathExpr(cacheSeedSource) : '""';
    const cowLines = opts.repo.cowPaths
      .map((p) => p.replace(/^\/+/u, ""))
      .filter((p) => p && !p.includes(".."))
      .map((rel) => {
        const q = shellQuote(rel);
        return `SRC_CACHE=""; if [ -e "$REPO/${rel}" ]; then SRC_CACHE="$REPO/${rel}"; elif [ -n "$SEED" ] && [ -e "$SEED/${rel}" ]; then SRC_CACHE="$SEED/${rel}"; fi; if [ -n "$SRC_CACHE" ] && [ ! -e "$WT/${rel}" ]; then mkdir -p "$(dirname "$WT/${rel}")"; if [ "$(uname -s)" = "Darwin" ]; then cp -cR "$SRC_CACHE" "$WT/${rel}" && echo "COW=${q}"; else cp --reflink=auto -a "$SRC_CACHE" "$WT/${rel}" && echo "COW=${q}"; fi; fi`;
      });

    const script = [
      `REPO=${remoteRepoExpr}`,
      `SEED=${seedExpr}`,
      `if [ ! -d "$REPO" ]; then echo "Repo path does not exist on ${opts.host.id}: $REPO" >&2; exit 2; fi`,
      'git -C "$REPO" fetch --prune origin >/dev/null 2>&1 || true',
      `WS_ROOT=${remoteFleetExpr}/workspaces`,
      'mkdir -p "$WS_ROOT"',
      `WT="$WS_ROOT/${opts.cardId}"`,
      `if [ ! -d "$WT" ]; then`,
      `  if git -C "$REPO" show-ref --verify --quiet refs/heads/${shellQuote(branchName)}; then`,
      `    git -C "$REPO" worktree add "$WT" ${shellQuote(branchName)} || git -C "$REPO" worktree add --force "$WT" ${shellQuote(branchName)}`,
      "  else",
      `    git -C "$REPO" worktree add -b ${shellQuote(branchName)} "$WT" ${shellQuote(`origin/${startRef}`)} 2>/dev/null || git -C "$REPO" worktree add -b ${shellQuote(branchName)} "$WT" ${shellQuote(startRef)} || git -C "$REPO" worktree add -b ${shellQuote(branchName)} "$WT" HEAD`,
      "  fi",
      "fi",
      ...cowLines,
      'echo "WORKTREE_PATH=$(cd "$WT" && pwd)"',
      'echo "REPO_PATH=$(cd "$REPO" && pwd)"',
    ].join("\n");

    const res = await runOnHost(opts.host, script, { timeoutMs: 60_000 });
    if (!res.ok) {
      throw new Error(`Remote worktree provision failed on ${opts.host.id}: ${(res.stderr || res.stdout).trim()}`);
    }
    let remoteWorktreePath = "";
    let remoteRepoPath = opts.repo.path;
    const cowCloned: string[] = [];
    for (const line of res.stdout.split("\n")) {
      if (line.startsWith("WORKTREE_PATH=")) remoteWorktreePath = line.slice("WORKTREE_PATH=".length).trim();
      else if (line.startsWith("REPO_PATH=")) remoteRepoPath = line.slice("REPO_PATH=".length).trim();
      else if (line.startsWith("COW=")) cowCloned.push(line.slice("COW=".length).replaceAll("'", "").trim());
    }
    if (!remoteWorktreePath) {
      throw new Error(`Remote worktree path was not returned by ${opts.host.id}.`);
    }

    const startup = await runStartupScript(
      remoteWorktreePath,
      opts.repo,
      opts.secretStore,
      opts.scrubber,
      90_000,
      opts.host,
    );

    return {
      worktreePath: remoteWorktreePath,
      branchName,
      repoPath: remoteRepoPath,
      baseBranch: opts.repo.baseBranch,
      cowCloned,
      startupLog: startup.scrubbedOutput,
      startupOk: startup.ok,
      startupDurationMs: startup.durationMs,
    };
  }

  const repoPath = expandHome(opts.repo.path);
  if (!existsSync(repoPath)) {
    throw new Error(`Repo path does not exist: ${repoPath}`);
  }
  runGit(repoPath, ["fetch", "--prune", "origin"]);

  mkdirSync(opts.workspacesDir, { recursive: true });
  const worktreePath = resolve(opts.workspacesDir, opts.cardId);

  if (!existsSync(worktreePath)) {
    const branchExists = runGit(repoPath, ["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`]).ok;
    const hasOriginRef =
      !opts.branchFromRef &&
      runGit(repoPath, ["rev-parse", "--verify", "--quiet", `origin/${startRef}`]).ok;
    const refToUse = hasOriginRef ? `origin/${startRef}` : startRef;
    const args = branchExists
      ? ["worktree", "add", worktreePath, branchName]
      : ["worktree", "add", "-b", branchName, worktreePath, refToUse];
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

  const resolvedSeed = cacheSeedSource ? expandHome(cacheSeedSource) : null;
  const cowCloned: string[] = [];
  for (const relPath of opts.repo.cowPaths) {
    const cleanRel = relPath.replace(/^\/+/u, "");
    if (!cleanRel || cleanRel.includes("..")) continue;
    const fromManaged = join(repoPath, cleanRel);
    const fromSeed = resolvedSeed ? join(resolvedSeed, cleanRel) : null;
    const src = existsSync(fromManaged) ? fromManaged : fromSeed && existsSync(fromSeed) ? fromSeed : null;
    const dest = join(worktreePath, cleanRel);
    if (src && cowCopyDir(src, dest)) {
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

export function cleanupWorktree(repoPath: string, worktreePath: string, host?: HostConfig): void {
  if (host?.sshTarget) {
    const script = [
      `REPO=${resolveRemotePathExpr(repoPath)}`,
      `WT=${shellQuote(worktreePath)}`,
      'if [ -d "$REPO" ] && [ -d "$WT" ]; then git -C "$REPO" worktree remove --force "$WT" || true; git -C "$REPO" worktree prune || true; fi',
      'rm -rf "$WT"',
    ].join("\n");
    runOnHostSync(host, script);
    return;
  }

  const resolvedRepo = expandHome(repoPath);
  if (existsSync(resolvedRepo) && existsSync(worktreePath)) {
    runGit(resolvedRepo, ["worktree", "remove", "--force", worktreePath]);
    runGit(resolvedRepo, ["worktree", "prune"]);
  }
  if (existsSync(worktreePath)) {
    rmSync(worktreePath, { recursive: true, force: true });
  }
}

export function getWorktreeDiff(
  worktreePath: string,
  baseBranch = "main",
  host?: HostConfig,
): {
  readonly stat: string;
  readonly diff: string;
  readonly files: readonly string[];
  readonly dirty: boolean;
} {
  if (host?.sshTarget) {
    const wt = shellQuote(worktreePath);
    const baseQ = shellQuote(baseBranch);
    const status = runOnHostSync(host, `git -C ${wt} status --porcelain`);
    const base = runOnHostSync(host, `git -C ${wt} merge-base HEAD ${baseQ}`);
    const ref = base.ok && base.stdout.trim() ? base.stdout.trim() : "HEAD";
    const diffRes = runOnHostSync(host, `git -C ${wt} diff ${shellQuote(ref)}`);
    const statRes = runOnHostSync(host, `git -C ${wt} diff --stat ${shellQuote(ref)}`);
    const filesRes = runOnHostSync(host, `git -C ${wt} diff --name-only ${shellQuote(ref)}`);
    const files = filesRes.stdout
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    return {
      stat: statRes.stdout.trim(),
      diff: diffRes.stdout.slice(0, 60_000),
      files,
      dirty: status.stdout.trim().length > 0,
    };
  }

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
