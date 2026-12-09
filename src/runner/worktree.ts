import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import type { Card } from "../board/types.ts";
import type { HostConfig, RepoConfig } from "../config/schema.ts";
import { expandHome } from "../config/store.ts";
import type { DecisionLayer } from "../decisions/decide.ts";
import type { SecretScrubber } from "../security/secretScrubber.ts";
import type { SecretStore } from "../security/secretStore.ts";
import { parseKeyValues, probeHost, resolveRemotePathExpr, runOnHost, runOnHostSync, shellQuote } from "./hosts.ts";

export interface ManagedCloneResult { readonly ok: boolean; readonly managedPath: string; readonly cloneOrigin: string; readonly baseBranch: string; readonly freshlyCloned: boolean; readonly error?: string; }
export interface ProvisionedWorktree { readonly worktreePath: string; readonly branchName: string; readonly repoPath: string; readonly baseBranch: string; readonly cowCloned: readonly string[]; readonly startupLog: string; readonly startupOk: boolean; readonly startupDurationMs: number; }
export interface StartupScriptResult { readonly ok: boolean; readonly exitCode: number; readonly durationMs: number; readonly scrubbedOutput: string; readonly redactionCount: number; }

const isGitRemoteUrl = (raw: string) => /^(?:https?:\/\/|ssh:\/\/|git@|git:\/\/)/iu.test(raw.trim());
const exec = promisify(execFile), gitExec = async (cwd: string, ...args: string[]) => (await exec("git", ["-C", expandHome(cwd), ...args], { timeout: 120_000 })).stdout.trim();
export const privateStore = (worktree: string): string => join(dirname(worktree), ".git-stores", basename(worktree));

export async function createPrivateWorktree(repo: string, worktree: string, branch: string, start: string, parent?: string): Promise<void> {
  const store = privateStore(worktree);
  if (existsSync(store)) await gitExec(store, "worktree", "prune", "--expire=now");
  else {
    mkdirSync(dirname(store), { recursive: true });
    const temp = mkdtempSync(`${store}.`);
    try {
      await gitExec(repo, "clone", "-q", "--mirror", "--shared", "--ref-format=reftable", "--", ".", temp);
      await gitExec(temp, "config", "--unset", "remote.origin.mirror");
      await gitExec(temp, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
      await gitExec(temp, "remote", "set-url", "origin", await gitExec(repo, "remote", "get-url", "origin").catch(() => repo));
      renameSync(temp, store);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  }
  if (parent && existsSync(privateStore(parent))) { await gitExec(store, "fetch", "--no-tags", privateStore(parent), `refs/heads/${start}`); start = "FETCH_HEAD"; }
  if (await gitExec(store, "show-ref", "--verify", `refs/heads/${branch}`).then(() => true, () => false)) await gitExec(store, "worktree", "add", "-q", worktree, branch);
  else await gitExec(store, "worktree", "add", "-q", "-b", branch, worktree, start);
}

export async function publishPrivateBranch(repo: string, worktree: string, branch: string, head: string): Promise<void> {
  const store = privateStore(worktree);
  if (!existsSync(store)) return;
  if (branch !== `fleet/${basename(worktree)}` || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(head)) throw Error("Invalid private branch publication.");
  const ref = `refs/heads/${branch}`;
  if (await gitExec(store, "rev-parse", "--verify", ref) !== head) throw Error(`Private branch ${branch} changed since verification.`);
  const old = await gitExec(repo, "rev-parse", "--verify", "--quiet", ref).catch(() => "");
  await gitExec(repo, "fetch", "-q", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", store, head);
  await gitExec(repo, "update-ref", "--no-deref", ref, head, old);
}

type Location = { host: HostConfig; path: string };

export async function transferBranch(from: Location, to: Location, branch: string, destination = branch) {
  const url = (l: Location) => (l.host.sshTarget ? `${l.host.sshTarget}:${l.path.replace(/^~\//u, "")}` : l.path), src = `refs/heads/${branch}`, dst = `refs/heads/${destination}`;
  const git = async (cmd: string) => { const r = await runOnHost(undefined, `GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND='ssh -oBatchMode=yes -oConnectTimeout=8' git ${cmd}`, { timeoutMs: 180_000 }); if (!r.ok) throw Error(`Managed branch transfer failed (${branch}): ${r.stderr.trim()}`); };
  if (!to.host.sshTarget) return git(`-C ${resolveRemotePathExpr(to.path)} fetch --no-tags ${shellQuote(url(from))} ${shellQuote(`+${src}:${dst}`)}`);
  if (!from.host.sshTarget) return git(`-C ${resolveRemotePathExpr(from.path)} push ${shellQuote(url(to))} ${shellQuote(`+${src}:${dst}`)}`);
  const relay = mkdtempSync(join(tmpdir(), "fleet-ref-"));
  try { await git(`init -q --bare ${shellQuote(relay)}`); await git(`-C ${shellQuote(relay)} fetch --no-tags ${shellQuote(url(from))} ${shellQuote(`${src}:${dst}`)}`); await git(`-C ${shellQuote(relay)} push ${shellQuote(url(to))} ${shellQuote(`+${dst}:${dst}`)}`); }
  finally { rmSync(relay, { recursive: true, force: true }); }
}

export async function initializeReplica(to: Location, origin: Location) {
  const source = `${origin.host.sshTarget || origin.host.id}:${origin.path.replace(/^~\//u, "")}`;
  const r = await runOnHost(to.host, `set -e; p=${resolveRemotePathExpr(to.path)}; test -d "$p/.git" || git init -q -b fleet-cache "$p"; git -C "$p" remote get-url origin >/dev/null 2>&1 || git -C "$p" remote add origin ${shellQuote(source)}`);
  if (!r.ok) throw Error(`Cannot initialize managed clone on ${to.host.id}: ${r.stderr}`);
}

export async function choosePlacement(card: Card, repo: RepoConfig, hosts: HostConfig[], reservations: () => Card[], decisions: DecisionLayer) {
  const probes = await Promise.all(hosts.filter((h) => h.enabled).map(async (host) => ({ host, probe: await probeHost(host) }))), cards = reservations().filter((c) => c.id !== card.id);
  const machines = probes.map(({ host, probe }) => ({ id: host.id, online: probe.reachable, platform: probe.platform, cpus: probe.cpus, load: probe.load ?? null, freeMemoryGb: probe.freeMemoryGb ?? null, sandbox: probe.tools.sandboxTool, tags: host.tags, maxWorkers: host.maxConcurrentWorkers, active: cards.filter((c) => c.host === host.id && c.state === "running").map((c) => ({ id: c.id, project: c.project })), queued: cards.filter((c) => c.host === host.id && c.state === "queued").length }));
  const text = `${card.title}\n${card.body}`, needs = { browser: /browser|chrom(?:e|ium)|playwright|screenshot/iu.test(text), macSandbox: /seatbelt|sandbox-exec/iu.test(text), linuxSandbox: /bwrap|bubblewrap/iu.test(text), cleoStack: repo.id === "cleo" && /local stack|database|postgres|redis/iu.test(text) };
  const occ = (m: (typeof machines)[number]) => (m.active.length + m.queued) / m.maxWorkers;
  const eligible = machines.filter((m) => m.online && m.active.length < m.maxWorkers && (!repo.sandbox || m.sandbox) && (needs.macSandbox === needs.linuxSandbox || m.platform === (needs.macSandbox ? "darwin" : "linux"))).sort((a, b) => occ(a) - occ(b) || (a.load ?? 0) / a.cpus - (b.load ?? 0) / b.cpus || Number(b.id === repo.hostId) - Number(a.id === repo.hostId) || a.id.localeCompare(b.id));
  const original = eligible.find((m) => m.id === card.host);
  if (original) return { host: original.id, reason: card.worktreePath ? "Resuming the existing worktree." : "Dispatch reservation is still eligible." };
  if (!eligible.length) return null;
  const choice = await decisions.decide<string>({ id: "worker-placement", instructions: "Choose the eligible machine best suited to the card's needs, including browser, sandbox proof and local stack. Balance resource use. Preference is a tie breaker.", criteria: Object.fromEntries(eligible.map((m) => [m.id, `Run on ${m.id}`])), abstain: "", state: { machines, needs, card: { title: card.title, body: card.body, project: repo.id, rigor: card.rigor ?? repo.rigor, preference: repo.hostId } } });
  const selected = choice.outcome === "answered" && eligible.find((m) => m.id === choice.value), m = selected || eligible[0]!;
  return { host: m.id, reason: `${selected ? `Selected by ${choice.source}` : "Least-loaded eligible machine (fallback)"}: ${m.platform}, ${m.active.length}/${m.maxWorkers} workers.` };
}

export async function ensureManagedClone(opts: { readonly repo: RepoConfig; readonly host?: HostConfig; readonly managedPath: string }): Promise<ManagedCloneResult> {
  const source = (opts.repo.source || opts.repo.path).trim(), baseBranch = opts.repo.baseBranch || "main", sourceIsUrl = isGitRemoteUrl(source);
  const res = await runOnHost(opts.host, [
    `TARGET=${resolveRemotePathExpr(opts.managedPath)}; SRC=${sourceIsUrl ? shellQuote(source) : resolveRemotePathExpr(source)}; mkdir -p "$(dirname "$TARGET")"; ORIGIN="$SRC"; FRESH=0`,
    sourceIsUrl ? ":" : 'if [ -d "$SRC/.git" ]; then FOUND_REM=$(git -C "$SRC" remote get-url origin 2>/dev/null || true); [ -n "$FOUND_REM" ] && ORIGIN="$FOUND_REM"; fi',
    'if [ ! -d "$TARGET/.git" ]; then rm -rf "$TARGET"; if ! git clone "$ORIGIN" "$TARGET" >/dev/null 2>&1; then if [ "$ORIGIN" != "$SRC" ] && [ -d "$SRC/.git" ]; then git clone "$SRC" "$TARGET" && ORIGIN="$SRC"; else echo "Clone failed for $ORIGIN" >&2; exit 1; fi; fi; FRESH=1; fi',
    `BASE=$(git -C "$TARGET" symbolic-ref refs/remotes/origin/HEAD 2>/dev/null | sed "s@^refs/remotes/origin/@@" || true); [ -z "$BASE" ] && BASE=${shellQuote(baseBranch)}`,
    'echo "MANAGED_PATH=$(cd "$TARGET" && pwd)"; echo "CLONE_ORIGIN=$ORIGIN"; echo "BASE_BRANCH=$BASE"; echo "FRESH=$FRESH"',
  ].join("\n"), { timeoutMs: 180_000 });
  if (!res.ok) return { ok: false, managedPath: opts.managedPath, cloneOrigin: source, baseBranch, freshlyCloned: false, error: (res.stderr || res.stdout || "Clone failed").trim().slice(0, 400) };
  const kv = parseKeyValues(res.stdout);
  return { ok: true, managedPath: kv["MANAGED_PATH"] || opts.managedPath, cloneOrigin: kv["CLONE_ORIGIN"] || source, baseBranch: kv["BASE_BRANCH"] || baseBranch, freshlyCloned: kv["FRESH"] === "1" };
}

export async function runStartupScript(worktreePath: string, repo: RepoConfig, secretStore: SecretStore, scrubber: SecretScrubber, timeoutMs = 90_000, host?: HostConfig): Promise<StartupScriptResult> {
  const script = repo.startupScript.trim();
  if (!script) return { ok: true, exitCode: 0, durationMs: 0, scrubbedOutput: "", redactionCount: 0 };
  const res = await runOnHost(host, script, { cwd: worktreePath, env: { ...secretStore.getEnvForRepo(repo.id), FLEET_REPO_ID: repo.id, FLEET_WORKTREE: worktreePath }, timeoutMs });
  const scrubbed = scrubber.scrub([res.stdout, res.stderr].filter(Boolean).join("\n").trim());
  return { ok: res.ok, exitCode: res.exitCode, durationMs: res.durationMs, scrubbedOutput: scrubbed.text.slice(-8000), redactionCount: scrubbed.redacted };
}

export function seedCowPathsScript(repo: RepoConfig, destinationExpr: string, worktree?: string, useRegisteredSource = true): string {
  const paths = repo.cowPaths.map((p) => p.replace(/^\/+/u, "")).filter((p) => p && !p.split("/").includes(".."));
  if (!paths.length) return "";
  const sources = [worktree, repo.path, useRegisteredSource && repo.source && !isGitRemoteUrl(repo.source) && repo.source].filter((p): p is string => !!p);
  return `(CACHE_DEST=${destinationExpr}; CACHE_OS=$(uname -s); for rel in ${paths.map(shellQuote).join(" ")}; do dest="$CACHE_DEST/$rel"; [ -e "$dest" ] || [ -L "$dest" ] && continue; src=; for root in ${sources.map(resolveRemotePathExpr).join(" ")}; do [ -e "$root/$rel" ] && { src="$root/$rel"; break; }; done; [ -n "$src" ] || continue; mkdir -p "$(dirname "$dest")"; if [ "$CACHE_OS" = Darwin ]; then cp -cR "$src" "$dest"; else cp --reflink=auto -a "$src" "$dest"; fi; printf 'COW=%s\\n' "$rel"; done)`;
}

export async function provisionWorktree(opts: { readonly workspacesDir: string; readonly cardId: string; readonly repo: RepoConfig; readonly host?: HostConfig; readonly warmCache?: boolean; readonly resumeRef?: string | null; readonly branchFromRef?: string | null; readonly branchFromWorktree?: string | null; readonly secretStore: SecretStore; readonly scrubber: SecretScrubber }): Promise<ProvisionedWorktree> {
  const branchName = `fleet/${opts.cardId}`, startRef = opts.resumeRef || opts.branchFromRef || `refs/heads/${opts.repo.baseBranch}`;
  const wsRootExpr = opts.host?.sshTarget ? `${resolveRemotePathExpr(opts.host.fleetHome || "~/.fleet-v4")}/workspaces` : resolveRemotePathExpr(opts.workspacesDir);
  const privateRefs = !opts.host?.sshTarget && process.platform === "linux" && opts.repo.sandbox && !!Bun.which("bwrap");
  if (privateRefs && !existsSync(join(opts.workspacesDir, opts.cardId))) await createPrivateWorktree(expandHome(opts.repo.path), join(opts.workspacesDir, opts.cardId), branchName, startRef, opts.branchFromWorktree ?? undefined);
  const res = await runOnHost(opts.host, [
    `REPO=${resolveRemotePathExpr(opts.repo.path)}; [ ! -d "$REPO" ] && { echo "Repo path does not exist: $REPO" >&2; exit 2; }`,
    `set -e; WS_ROOT=${wsRootExpr}; mkdir -p "$WS_ROOT"; WT="$WS_ROOT/${opts.cardId}"`,
    ...(privateRefs ? ['test -d "$WT"'] : [`if [ ! -d "$WT" ]; then git -C "$REPO" worktree prune; if git -C "$REPO" show-ref --verify --quiet ${shellQuote(`refs/heads/${branchName}`)}; then git -C "$REPO" worktree add -q "$WT" ${shellQuote(branchName)}; else git -C "$REPO" worktree add -q -b ${shellQuote(branchName)} "$WT" ${shellQuote(startRef)}; fi; fi`]),
    ...(opts.resumeRef ? [`test "$(git -C "$WT" symbolic-ref --short HEAD)" = ${shellQuote(branchName)} && git -C "$WT" merge --ff-only ${shellQuote(opts.resumeRef)} && test "$(git -C "$WT" rev-parse HEAD)" = "$(git -C "$WT" rev-parse ${shellQuote(opts.resumeRef)})" || exit 1`] : []),
    seedCowPathsScript(opts.repo, '"$WT"'), 'echo "WORKTREE_PATH=$(cd "$WT" && pwd)"; echo "REPO_PATH=$(cd "$REPO" && pwd)"',
  ].join("\n"), { timeoutMs: 60_000 });
  if (!res.ok) throw new Error(`Worktree provision failed: ${(res.stderr || res.stdout).trim()}`);
  const kv = parseKeyValues(res.stdout), worktreePath = kv["WORKTREE_PATH"] || "";
  if (!worktreePath) throw new Error("Worktree path was not returned.");
  const startup = await runStartupScript(worktreePath, opts.repo, opts.secretStore, opts.scrubber, 90_000, opts.host);
  if (opts.warmCache && startup.ok) {
    const paths = opts.repo.cowPaths.filter((p) => p && !p.startsWith("/") && !p.split("/").includes(".."));
    if (paths.length) await runOnHost(opts.host, `repo=${resolveRemotePathExpr(opts.repo.path)}; for p in ${paths.map(shellQuote).join(" ")}; do [ -d "$p" ] && [ ! -e "$repo/$p" ] || continue; mkdir -p "$(dirname "$repo/$p")" && mkdir "$repo/$p.fleet-lock" 2>/dev/null || continue; temp=$(mktemp -d "$repo/.warm.XXXXXXXX") || exit 1; if [ "$(uname -s)" = Darwin ]; then cp -cR "$p" "$temp/cache"; else cp --reflink=auto -a "$p" "$temp/cache"; fi && mv "$temp/cache" "$repo/$p"; rm -rf "$temp"; rmdir "$repo/$p.fleet-lock"; done`, { cwd: worktreePath });
  }
  return { worktreePath, branchName, repoPath: kv["REPO_PATH"] || opts.repo.path, baseBranch: opts.repo.baseBranch, cowCloned: res.stdout.split("\n").filter((l) => l.startsWith("COW=")).map((l) => l.slice(4)), startupLog: startup.scrubbedOutput, startupOk: startup.ok, startupDurationMs: startup.durationMs };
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
  runOnHostSync(host, `REPO=${resolveRemotePathExpr(repoPath)}; WT=${shellQuote(worktreePath)}; if [ -d "$REPO" ] && [ -d "$WT" ]; then git -C "$REPO" worktree remove --force "$WT" || true; git -C "$REPO" worktree prune || true; fi; rm -rf "$WT"`);
}

export async function getWorktreeDiff(worktreePath: string, baseBranch = "main", host?: HostConfig) {
  if (!host?.sshTarget && !existsSync(worktreePath)) return { stat: "", diff: "", files: [] as readonly string[], dirty: false };
  const git = (args: string) => runOnHost(host, `git -C ${shellQuote(worktreePath)} ${args}`), base = await git(`merge-base HEAD ${shellQuote(baseBranch)}`), ref = shellQuote((base.ok && base.stdout.trim()) || "HEAD");
  const [status, patch, stat, names] = await Promise.all([git("status --porcelain"), git(`diff ${ref}`), git(`diff --stat ${ref}`), git(`diff --name-only ${ref}`)]);
  return { stat: stat.stdout.trim(), diff: (host?.sshTarget ? patch.stdout : patch.stdout.trim()).slice(0, 60_000), files: names.stdout.split("\n").map((s) => s.trim()).filter(Boolean), dirty: status.stdout.trim().length > 0 };
}
