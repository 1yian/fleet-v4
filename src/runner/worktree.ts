import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expandHome } from "../config/store.ts";
import { createPrivateWorktree, privateStore } from "./privateRefs.ts";
import type { HostConfig, RepoConfig } from "../config/schema.ts";
import type { SecretScrubber } from "../security/secretScrubber.ts";
import type { SecretStore } from "../security/secretStore.ts";
import { parseKeyValues, resolveRemotePathExpr, runOnHost, runOnHostSync, shellQuote } from "./hosts.ts";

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

const isGitRemoteUrl = (raw: string) => /^(?:https?:\/\/|ssh:\/\/|git@|git:\/\/)/iu.test(raw.trim());

export async function ensureManagedClone(opts: {
  readonly repo: RepoConfig;
  readonly host?: HostConfig;
  readonly managedPath: string;
}): Promise<ManagedCloneResult> {
  const source = (opts.repo.source || opts.repo.path).trim();
  const baseBranch = opts.repo.baseBranch || "main";
  const sourceIsUrl = isGitRemoteUrl(source);
  const script = [
    `TARGET=${resolveRemotePathExpr(opts.managedPath)}`,
    `SRC=${sourceIsUrl ? shellQuote(source) : resolveRemotePathExpr(source)}`,
    'mkdir -p "$(dirname "$TARGET")"',
    'ORIGIN="$SRC"',
    sourceIsUrl
      ? "true"
      : 'if [ -d "$SRC/.git" ]; then FOUND_REM=$(git -C "$SRC" remote get-url origin 2>/dev/null || true); if [ -n "$FOUND_REM" ]; then ORIGIN="$FOUND_REM"; fi; fi',
    "FRESH=0",
    'if [ ! -d "$TARGET/.git" ]; then',
    '  rm -rf "$TARGET"',
    '  if ! git clone "$ORIGIN" "$TARGET" >/dev/null 2>&1; then',
    '    if [ "$ORIGIN" != "$SRC" ] && [ -d "$SRC/.git" ]; then git clone "$SRC" "$TARGET" && ORIGIN="$SRC"; else echo "Clone failed for $ORIGIN" >&2; exit 1; fi',
    "  fi",
    "  FRESH=1",
    "fi",
    'BASE=$(git -C "$TARGET" symbolic-ref refs/remotes/origin/HEAD 2>/dev/null | sed "s@^refs/remotes/origin/@@" || true)',
    `if [ -z "$BASE" ]; then BASE=${shellQuote(baseBranch)}; fi`,
    'echo "MANAGED_PATH=$(cd "$TARGET" && pwd)"; echo "CLONE_ORIGIN=$ORIGIN"; echo "BASE_BRANCH=$BASE"; echo "FRESH=$FRESH"',
  ].join("\n");

  const res = await runOnHost(opts.host, script, { timeoutMs: 180_000 });
  if (!res.ok) {
    return {
      ok: false, managedPath: opts.managedPath, cloneOrigin: source, baseBranch, freshlyCloned: false,
      error: (res.stderr || res.stdout || "Clone failed").trim().slice(0, 400),
    };
  }
  const kv = parseKeyValues(res.stdout);
  return {
    ok: true,
    managedPath: kv["MANAGED_PATH"] || opts.managedPath,
    cloneOrigin: kv["CLONE_ORIGIN"] || source,
    baseBranch: kv["BASE_BRANCH"] || baseBranch,
    freshlyCloned: kv["FRESH"] === "1",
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
  if (!script) return { ok: true, exitCode: 0, durationMs: 0, scrubbedOutput: "", redactionCount: 0 };
  const res = await runOnHost(host, script, {
    cwd: worktreePath,
    env: { ...secretStore.getEnvForRepo(repo.id), FLEET_REPO_ID: repo.id, FLEET_WORKTREE: worktreePath },
    timeoutMs,
  });
  const scrubbed = scrubber.scrub([res.stdout, res.stderr].filter(Boolean).join("\n").trim());
  return { ok: res.ok, exitCode: res.exitCode, durationMs: res.durationMs, scrubbedOutput: scrubbed.text.slice(-8000), redactionCount: scrubbed.redacted };
}

export function seedCowPathsScript(repo: RepoConfig, destinationExpr: string, worktree?: string, useRegisteredSource = true): string {
  const paths = repo.cowPaths.map(p => p.replace(/^\/+/u, "")).filter(p => p && !p.split("/").includes(".."));
  if (!paths.length) return "";
  const sources = [worktree, repo.path, useRegisteredSource && repo.source && !isGitRemoteUrl(repo.source) && repo.source].filter((p): p is string => !!p);
  return `(
CACHE_DEST=${destinationExpr}
CACHE_OS=$(uname -s)
for rel in ${paths.map(shellQuote).join(" ")}; do
  dest="$CACHE_DEST/$rel"
  if [ -e "$dest" ] || [ -L "$dest" ]; then continue; fi
  src=
  for root in ${sources.map(p => resolveRemotePathExpr(p)).join(" ")}; do
    if [ -e "$root/$rel" ]; then src="$root/$rel"; break; fi
  done
  [ -n "$src" ] || continue
  mkdir -p "$(dirname "$dest")"
  if [ "$CACHE_OS" = Darwin ]; then cp -cR "$src" "$dest"
  else cp --reflink=auto -a "$src" "$dest"; fi
  printf 'COW=%s\\n' "$rel"
done
)`;
}

export async function provisionWorktree(opts: {
  readonly workspacesDir: string;
  readonly cardId: string;
  readonly repo: RepoConfig;
  readonly host?: HostConfig;
  readonly warmCache?: boolean;
  readonly resumeRef?: string | null;
  readonly branchFromRef?: string | null;
  readonly branchFromWorktree?: string | null;
  readonly secretStore: SecretStore;
  readonly scrubber: SecretScrubber;
}): Promise<ProvisionedWorktree> {
  const branchName = `fleet/${opts.cardId}`;
  const startRef = opts.resumeRef || opts.branchFromRef || `refs/heads/${opts.repo.baseBranch}`;
  const wsRootExpr = opts.host?.sshTarget
    ? `${resolveRemotePathExpr(opts.host.fleetHome || "~/.fleet-v4")}/workspaces`
    : resolveRemotePathExpr(opts.workspacesDir);

  const privateRefs = !opts.host?.sshTarget && process.platform === "linux" && opts.repo.sandbox && !!Bun.which("bwrap");
  if (privateRefs) {
    const wt = join(opts.workspacesDir, opts.cardId);
    if (!existsSync(wt)) await createPrivateWorktree(expandHome(opts.repo.path), wt, branchName, startRef, opts.branchFromWorktree ?? undefined);
  }
  const script = [
    `REPO=${resolveRemotePathExpr(opts.repo.path)}`,
    `if [ ! -d "$REPO" ]; then echo "Repo path does not exist: $REPO" >&2; exit 2; fi`,
    "set -e",
    `WS_ROOT=${wsRootExpr}`,
    'mkdir -p "$WS_ROOT"',
    `WT="$WS_ROOT/${opts.cardId}"`,
    ...(privateRefs ? ['test -d "$WT"'] : [
      'if [ ! -d "$WT" ]; then',
      '  git -C "$REPO" worktree prune',
      `  if git -C "$REPO" show-ref --verify --quiet ${shellQuote("refs/heads/" + branchName)}; then git -C "$REPO" worktree add -q "$WT" ${shellQuote(branchName)}; else git -C "$REPO" worktree add -q -b ${shellQuote(branchName)} "$WT" ${shellQuote(startRef)}; fi`,
      "fi",
    ]),
    ...(opts.resumeRef ? [`test "$(git -C "$WT" symbolic-ref --short HEAD)" = ${shellQuote(branchName)} && git -C "$WT" merge --ff-only ${shellQuote(opts.resumeRef)} && test "$(git -C "$WT" rev-parse HEAD)" = "$(git -C "$WT" rev-parse ${shellQuote(opts.resumeRef)})" || exit 1`] : []),
    seedCowPathsScript(opts.repo, '"$WT"'),
    'echo "WORKTREE_PATH=$(cd "$WT" && pwd)"; echo "REPO_PATH=$(cd "$REPO" && pwd)"',
  ].join("\n");

  const res = await runOnHost(opts.host, script, { timeoutMs: 60_000 });
  if (!res.ok) throw new Error(`Worktree provision failed: ${(res.stderr || res.stdout).trim()}`);
  const kv = parseKeyValues(res.stdout);
  const cowCloned = res.stdout.split("\n").filter((l) => l.startsWith("COW=")).map((l) => l.slice(4));
  const worktreePath = kv["WORKTREE_PATH"] || "";
  if (!worktreePath) throw new Error("Worktree path was not returned.");
  const startup = await runStartupScript(worktreePath, opts.repo, opts.secretStore, opts.scrubber, 90_000, opts.host);
  if (opts.warmCache && startup.ok) {
    const paths = opts.repo.cowPaths.filter(p => p && !p.startsWith("/") && !p.split("/").includes(".."));
    if (paths.length) await runOnHost(opts.host, `repo=${resolveRemotePathExpr(opts.repo.path)}
for p in ${paths.map(shellQuote).join(" ")}; do
  [ -d "$p" ] && [ ! -e "$repo/$p" ] || continue
  mkdir -p "$(dirname "$repo/$p")" && mkdir "$repo/$p.fleet-lock" 2>/dev/null || continue
  temp=$(mktemp -d "$repo/.warm.XXXXXXXX") || exit 1
  if [ "$(uname -s)" = Darwin ]; then cp -cR "$p" "$temp/cache"; else cp --reflink=auto -a "$p" "$temp/cache"; fi && mv "$temp/cache" "$repo/$p"
  rm -rf "$temp"; rmdir "$repo/$p.fleet-lock"
done`, {cwd:worktreePath});
  }
  return {
    worktreePath, branchName, repoPath: kv["REPO_PATH"] || opts.repo.path, baseBranch: opts.repo.baseBranch,
    cowCloned, startupLog: startup.scrubbedOutput, startupOk: startup.ok, startupDurationMs: startup.durationMs,
  };
}

export function cleanupWorktree(repoPath: string, worktreePath: string, host?: HostConfig): void {
  const store = !host?.sshTarget && process.platform === "linux" ? privateStore(worktreePath) : null;
  if (store && existsSync(store)) {
    const removed = runOnHostSync(host, `git -C ${shellQuote(store)} worktree remove --force ${shellQuote(worktreePath)}`);
    if (!removed.ok && existsSync(worktreePath)) throw Error(`Cannot remove private worktree: ${removed.stderr.trim()}`);
    const registry = join(store, "worktrees");
    if (!existsSync(registry) || !readdirSync(registry).length) rmSync(store, { recursive: true, force: true });
    return;
  }
  const script = [
    `REPO=${resolveRemotePathExpr(repoPath)}`,
    `WT=${shellQuote(worktreePath)}`,
    'if [ -d "$REPO" ] && [ -d "$WT" ]; then git -C "$REPO" worktree remove --force "$WT" || true; git -C "$REPO" worktree prune || true; fi',
    'rm -rf "$WT"',
  ].join("\n");
  runOnHostSync(host, script);
}

export async function getWorktreeDiff(
  worktreePath: string,
  baseBranch = "main",
  host?: HostConfig,
): Promise<{ readonly stat: string; readonly diff: string; readonly files: readonly string[]; readonly dirty: boolean }> {
  if (!host?.sshTarget && !existsSync(worktreePath)) return { stat: "", diff: "", files: [], dirty: false };
  const git = (args: string) => runOnHost(host, `git -C ${shellQuote(worktreePath)} ${args}`);
  const base = await git(`merge-base HEAD ${shellQuote(baseBranch)}`);
  const ref = shellQuote((base.ok && base.stdout.trim()) || "HEAD");
  const [status, patch, stat, names] = await Promise.all([git("status --porcelain"), git(`diff ${ref}`), git(`diff --stat ${ref}`), git(`diff --name-only ${ref}`)]);
  return {
    stat: stat.stdout.trim(),
    diff: (host?.sshTarget ? patch.stdout : patch.stdout.trim()).slice(0, 60_000),
    files: names.stdout.split("\n").map((s) => s.trim()).filter(Boolean),
    dirty: status.stdout.trim().length > 0,
  };
}
