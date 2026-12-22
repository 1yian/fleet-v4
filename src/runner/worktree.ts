import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { realpath, rm } from "node:fs/promises";
import { dirname, join, posix, resolve } from "node:path";
import type { Card } from "../board/types.ts";
import type { HostConfig, RepoConfig } from "../config/schema.ts";
import { expandHome } from "../config/store.ts";
import type { DecisionLayer } from "../decisions/decide.ts";
import type { SecretScrubber } from "../security/secretScrubber.ts";
import type { SecretStore } from "../security/secretStore.ts";
import { copyDependency } from "./dependencies.ts";
import type { DependencySlots } from "./slots.ts";
import { pipeOnHosts, type HostProbeResult, resolveRemotePathExpr, runOnHost, shellQuote } from "./hosts.ts";

export interface ProvisionResult { readonly worktreePath: string; readonly branchName: string; readonly cowCloned: readonly string[]; readonly startupOk: boolean; readonly startupLog: string; readonly startupDurationMs: number; }
export type HostRepo = { readonly host: HostConfig; readonly path: string };

const gitLocal = async (cwd: string, args: readonly string[]) => {
  const proc = Bun.spawn(["git", ...args], { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { ok: code === 0, stdout: stdout.trim(), stderr: stderr.trim() };
};
const gitHost = (host: HostConfig, cwd: string, args: readonly string[], timeoutMs = 120_000) =>
  runOnHost(host, `GIT_TERMINAL_PROMPT=0 git ${args.map(shellQuote).join(" ")}`, { cwd, timeoutMs });
const slug = (v: string) => v.toLowerCase().replaceAll(/[^a-z0-9._-]/gu, "-");
const cloneSource = (source: string, host: HostConfig) => (!host.sshTarget && !/^(?:https?:\/\/|ssh:\/\/|git@|git:\/\/)/iu.test(source) ? expandHome(source) : source);
const originConfigured = (remotes: string) => remotes.split("\n").includes("origin");

export async function fetchOriginBase(repo: RepoConfig, host: HostConfig, managed: boolean): Promise<{ ok: true } | { ok: false; reason: string }> {
  const path = host.sshTarget ? repo.path : expandHome(repo.path);
  const remotes = await gitHost(host, path, ["remote"], 10_000);
  if (!remotes.ok) return { ok: false, reason: `Cannot inspect Git remotes on ${host.id}.` };
  if (!originConfigured(remotes.stdout)) return { ok: true };
  const branch = repo.baseBranch || "main";
  const mergeRef = `refs/remotes/origin/${branch}`;
  const guard = `status=$(git --no-optional-locks status --porcelain --untracked-files=normal) || { printf '%s\\n' ${shellQuote(`Cannot inspect managed checkout on ${host.id}.`)} >&2; exit 1; }
[ -z "$status" ] || { printf '%s\\n' ${shellQuote(`Managed checkout on ${host.id} is dirty; left unchanged.`)} >&2; exit 1; }
[ "$(git rev-parse --abbrev-ref HEAD)" = ${shellQuote(branch)} ] || { printf '%s\\n' ${shellQuote(`Managed checkout on ${host.id} is not on '${branch}'; left unchanged.`)} >&2; exit 1; }`;
  const inspectFailure = `Cannot inspect managed checkout on ${host.id}.`;
  let onBase = true;
  if (managed) {
    const before = await runOnHost(host, guard, { cwd: path, timeoutMs: 20_000 });
    if (!before.ok) return { ok: false, reason: before.stderr.trim() || inspectFailure };
  } else {
    const cur = await gitHost(host, path, ["rev-parse", "--abbrev-ref", "HEAD"], 10_000);
    onBase = cur.ok && cur.stdout.trim() === branch;
  }
  const fetched = await gitHost(host, path, ["fetch", "--prune", "origin", branch], 120_000);
  if (!fetched.ok) return { ok: false, reason: fetched.stderr.trim() || "git fetch failed" };
  if (managed) {
    const ff = await runOnHost(host, `${guard}\nGIT_TERMINAL_PROMPT=0 git merge --ff-only ${shellQuote(mergeRef)}`, { cwd: path, timeoutMs: 50_000 });
    if (!ff.ok) return { ok: false, reason: ff.stderr.trim() || `Could not fast-forward '${branch}' to origin/${branch}.` };
  } else if (onBase) {
    const ff = await gitHost(host, path, ["merge", "--ff-only", mergeRef], 30_000);
    if (!ff.ok) return { ok: false, reason: `Base branch '${branch}' diverged from origin/${branch}.` };
  }
  return { ok: true };
}

const commitId = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;

export async function transferBranch(from: HostRepo, to: HostRepo, srcRef: string, dstRef = srcRef): Promise<void> {
  const src = srcRef.startsWith("refs/") ? srcRef : `refs/heads/${srcRef}`, dst = dstRef.startsWith("refs/") ? dstRef : `refs/heads/${dstRef}`;
  const dstPath = to.host.sshTarget ? to.path : expandHome(to.path), srcPath = from.host.sshTarget ? from.path : expandHome(from.path);
  const destination = `git show-ref --verify --hash ${shellQuote(dst)} 2>/dev/null || true`;
  const fetch = "GIT_TERMINAL_PROMPT=0 git fetch --no-tags --no-write-fetch-head --refmap=";
  const publish = `[ "$(${destination})" != "$sha" ] || exit 0
${dst.startsWith("refs/heads/") ? `${fetch} --dry-run . "+$sha:"${shellQuote(dst)} || exit 1\n` : ""}git update-ref ${shellQuote(dst)} "$sha" "$previous" || [ "$(${destination})" = "$sha" ]`;
  if (from.host.id === to.host.id) {
    const path = resolveRemotePathExpr(srcPath);
    const result = await runOnHost(to.host, `set -e
previous=$(${destination})
sha=$(git -C ${path} show-ref --verify --hash ${shellQuote(src)})
[ "$previous" != "$sha" ] || exit 0
git cat-file -e "$sha^{commit}" 2>/dev/null || ${fetch} ${path} "$sha"
${publish}`, { cwd: dstPath, timeoutMs: 120_000 });
    if (!result.ok) throw Error(`Local branch transfer failed: ${result.stderr}`);
    return;
  }
  const inventory = await runOnHost(to.host, `echo "dst=$(${destination})"
git for-each-ref --count=12 --sort=-committerdate --format='%(objectname)' refs/heads`, { cwd: dstPath, timeoutMs: 120_000 });
  const [line, ...heads] = inventory.stdout.trim().split("\n");
  if (!inventory.ok || !line?.startsWith("dst=")) throw Error(`Cannot inspect ${dst} on ${to.host.id}: ${inventory.stderr}`);
  const previous = line.slice(4);
  const source = await gitHost(from.host, srcPath, ["show-ref", "--verify", "--hash", src]);
  const sha = source.stdout.trim();
  if (!source.ok || !commitId.test(sha)) throw Error(`Cannot resolve ${src} on ${from.host.id}: ${source.stderr}`);
  if (previous === sha) return;
  const tips = [...new Set([previous, ...heads].filter(id => commitId.test(id)))];
  if (!tips.includes(sha)) {
    for (const candidates of tips.length ? [tips, []] : [[]]) {
      const make = `set -- ${sha}
for tip in ${candidates.join(" ")}; do
  base=$(git merge-base ${sha} "$tip" 2>/dev/null) || continue
  [ "$base" = ${sha} ] && continue
  set -- "$@" "^$base"
  break
done
printf '%s\\n' "$@" | git pack-objects --stdout --revs`;
      const stage = `set -e
index=$(git index-pack --stdin) || exit 42
idx=$(git rev-parse --git-path "objects/pack/pack-\${index##*[[:space:]]}.idx")
git show-index --object-format="$(git rev-parse --show-object-format)" < "$idx" | awk '$2 == "${sha}" { found = 1 } END { exit !found }' || { echo 'Pack tip mismatch' >&2; exit 1; }
git cat-file -e '${sha}^{commit}'
git rev-list --objects --quiet ${sha} --not --all || exit 42`;
      const staged = await pipeOnHosts({ host: from.host, path: srcPath }, make, { host: to.host, path: dstPath }, stage, 120_000);
      if (staged.ok) break;
      if (!candidates.length || staged.exitCode !== 42) throw Error(`Pack staging failed on ${to.host.id}: ${staged.stderr}`);
    }
  }
  const result = await runOnHost(to.host, `sha=${sha}\nprevious=${shellQuote(previous)}\n${publish}`, { cwd: dstPath, timeoutMs: 120_000 });
  if (!result.ok) throw Error(`Ref publication failed on ${to.host.id}: ${result.stderr}`);
}

const checkoutSetup = new Map<string, Promise<void>>();
export function shareCheckoutSetup(operation: "protect" | "replica" | "review" | "review-host", { host, path }: HostRepo, setup: () => Promise<void>): Promise<void> {
  const key = JSON.stringify([operation, host.sshTarget, host.sshTarget ? path : expandHome(path)]);
  const pending = checkoutSetup.get(key);
  if (pending) return pending;
  const run = setup().finally(() => { checkoutSetup.delete(key); });
  checkoutSetup.set(key, run);
  return run;
}

export function protectManagedCheckout(host: HostConfig, path: string): Promise<void> {
  return shareCheckoutSetup("protect", { host, path }, async () => {
    const result = await runOnHost(host, `p=${resolveRemotePathExpr(path)}; if test -d "$p/.git"; then git -C "$p" config --local core.bare false && git -C "$p" config --local receive.denyCurrentBranch refuse; fi`, { timeoutMs: 15_000 });
    if (!result.ok) throw Error(`Could not protect managed checkout on ${host.id}: ${result.stderr}`);
  });
}

export function initializeReplica(to: HostRepo, from: HostRepo): Promise<void> {
  return shareCheckoutSetup("replica", to, async () => {
    const dstPath = to.host.sshTarget ? to.path : expandHome(to.path);
    const dstExpr = resolveRemotePathExpr(dstPath);
    const remotes = await gitHost(from.host, from.path, ["remote"]);
    if (!remotes.ok) throw Error(`Cannot inspect canonical remotes on ${from.host.id}`);
    if (!originConfigured(remotes.stdout)) throw Error(`Canonical checkout on ${from.host.id} has no origin remote`);
    const result = await gitHost(from.host, from.path, ["config", "--null", "--get-regexp", "^remote\\.origin\\.(url|pushurl)$"]);
    const readError = `Cannot read canonical origin configuration on ${from.host.id}`;
    if (!result.ok || !result.stdout.endsWith("\0")) throw Error(readError);
    const fetchUrls: string[] = [], pushUrls: string[] = [];
    for (const record of result.stdout.split("\0").slice(0, -1)) {
      const separator = record.indexOf("\n"), key = separator < 0 ? record : record.slice(0, separator);
      const value = separator < 0 ? "" : record.slice(separator + 1);
      if (key === "remote.origin.url") fetchUrls.push(value);
      else if (key === "remote.origin.pushurl") pushUrls.push(value);
      else throw Error(readError);
    }
    if (!fetchUrls.length) throw Error(readError);
    const syncList = (key: string, urls: string[]) => {
      const config = "git config --local", first = urls[0];
      const write = first === undefined ? `${config} --unset-all ${key}` : [`${config} --replace-all ${key} ${shellQuote(first)}`, ...urls.slice(1).map(url => `${config} --add ${key} ${shellQuote(url)}`)].join("; ");
      return `if [ "$(${config} --get-all ${key})" != ${shellQuote(urls.join("\n"))} ]; then ${write}; fi`;
    };
    const sync = [
      syncList("remote.origin.url", fetchUrls),
      `if ! git config --local --get-all remote.origin.fetch >/dev/null; then git config --local --add remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'; fi`,
      syncList("remote.origin.pushurl", pushUrls),
    ].join("; ");
    const written = await runOnHost(to.host, `set -e; p=${dstExpr}; if ! test -d "$p/.git"; then git init -b fleet-cache "$p"; fi; cd "$p"; ${sync}`, { timeoutMs: 60_000 });
    if (!written.ok) throw Error(`Cannot initialize replica on ${to.host.id}`);
  });
}

export async function choosePlacement(card: Card, repo: RepoConfig, probes: readonly { host: HostConfig; probe: HostProbeResult }[], load: () => { active: readonly Pick<Card, "id" | "project" | "host">[]; queued: readonly Pick<Card, "host">[] }, decisions: DecisionLayer): Promise<readonly { readonly host: string; readonly reason: string }[]> {
  const { active, queued } = load();
  const machines = probes.map(({ host, probe }) => ({
    id: host.id, online: probe.reachable, platform: probe.platform, cpus: probe.cpus, load: probe.loadAvg1m ?? null, freeMemoryGb: probe.freeMemoryGb ?? null,
    tags: host.tags, maxWorkers: host.maxConcurrentWorkers,
    active: active.filter((c) => c.host === host.id).map(({ id, project }) => ({ id, project })),
    queued: queued.filter((c) => c.host === host.id).length,
  }));
  const occ = (m: (typeof machines)[number]) => (m.active.length + m.queued) / m.maxWorkers;
  const ranked = machines.filter((m) => m.online)
    .sort((a, b) => occ(a) - occ(b) || (a.load ?? 0) / a.cpus - (b.load ?? 0) / b.cpus || Number(b.id === repo.hostId) - Number(a.id === repo.hostId) || a.id.localeCompare(b.id));
  const eligible = ranked.filter((m) => m.active.length < m.maxWorkers);
  const candidates = [...eligible, ...ranked.filter(m => m.active.length >= m.maxWorkers)].map(m => ({ host: m.id, reason: "least loaded eligible machine" }));
  if (eligible.length < 2) return candidates;
  const choice = await decisions.decide<string>({
    id: "worker-placement",
    instructions: "Choose the eligible machine best suited to the card's needs, including platform, browser/local stack requirements, and balanced resource use. Preference is a tie breaker.",
    criteria: Object.fromEntries(eligible.map((m) => [m.id, `Run on ${m.id}`])),
    defaultValue: "",
    state: { machines, card: { title: card.title, body: card.body, project: repo.id, preference: repo.hostId } },
  });
  const chosen = eligible.find((m) => m.id === choice.value);
  return chosen ? [{ host: chosen.id, reason: `${choice.source} (${Math.round((choice.confidence ?? 0) * 100)}%)` }, ...candidates.filter(m => m.host !== chosen.id)] : candidates;
}

export async function ensureManagedClone(opts: { readonly repo: RepoConfig; readonly host: HostConfig; readonly managedPath: string }): Promise<{ readonly ok: boolean; readonly managedPath: string; readonly freshlyCloned: boolean; readonly cloneOrigin: string; readonly baseBranch: string; readonly error?: string }> {
  const { repo, host, managedPath } = opts, source = cloneSource(repo.source || repo.path, host);
  const pathExpr = resolveRemotePathExpr(managedPath);
  const sourceExpr = /^(?:https?:\/\/|ssh:\/\/|git@|git:\/\/)/iu.test(source) ? shellQuote(source) : resolveRemotePathExpr(source);
  const exists = host.sshTarget ? (await runOnHost(host, `test -d ${pathExpr}/.git`, { timeoutMs: 10_000 })).ok : existsSync(join(managedPath, ".git"));
  if (!exists) {
    const res = await runOnHost(host, `mkdir -p ${resolveRemotePathExpr(posix.dirname(managedPath))} && GIT_TERMINAL_PROMPT=0 git clone ${sourceExpr} ${pathExpr}`, { timeoutMs: 180_000 });
    if (!res.ok) return { ok: false, managedPath, freshlyCloned: false, cloneOrigin: source, baseBranch: repo.baseBranch, error: res.stderr.trim() || res.stdout.trim() };
  }
  await protectManagedCheckout(host, managedPath);
  const branchRes = await gitHost(host, managedPath, ["symbolic-ref", "--short", "HEAD"], 10_000);
  const baseBranch = branchRes.ok && branchRes.stdout.trim() ? branchRes.stdout.trim() : repo.baseBranch || "main";
  return { ok: true, managedPath, freshlyCloned: !exists, cloneOrigin: source, baseBranch };
}

export async function runStartupScript(worktreePath: string, repo: RepoConfig, secretStore: SecretStore, scrubber: SecretScrubber, timeoutMs = 120_000, host?: HostConfig): Promise<{ readonly ok: boolean; readonly exitCode: number; readonly durationMs: number; readonly scrubbedOutput: string; readonly redactionCount: number }> {
  const script = repo.startupScript.trim();
  if (!script) return { ok: true, exitCode: 0, durationMs: 0, scrubbedOutput: "", redactionCount: 0 };
  const startedAt = Date.now(), secretEnv = secretStore.getEnvForRepo(repo.id);
  const res = host?.sshTarget
    ? await runOnHost(host, script, { cwd: worktreePath, env: secretEnv, timeoutMs })
    : await (async () => {
        const proc = Bun.spawn(["sh", "-c", script], { cwd: worktreePath, env: { ...process.env, ...secretEnv }, stdout: "pipe", stderr: "pipe" });
        let timedOut = false;
        const timer = setTimeout(() => { timedOut = true; try { proc.kill("SIGKILL"); } catch {} }, timeoutMs);
        try {
          const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
          return { ok: !timedOut && exitCode === 0, exitCode: timedOut ? 124 : exitCode, stdout, stderr: timedOut ? `${stderr}\nStartup script timed out after ${timeoutMs}ms` : stderr };
        } finally { clearTimeout(timer); }
      })();
  const combined = `${res.stdout}${res.stderr ? `\n${res.stderr}` : ""}`.trim(), before = scrubber.getStats().totalRedactions;
  const scrubbedOutput = scrubber.scrubText(combined), redactionCount = scrubber.getStats().totalRedactions - before;
  return { ok: res.ok, exitCode: res.exitCode, durationMs: Date.now() - startedAt, scrubbedOutput, redactionCount };
}

export async function provisionWorktree(opts: {
  readonly workspacesDir: string; readonly cardId: string; readonly repo: RepoConfig; readonly host: HostConfig;
  readonly branchName: string; readonly existingBranch: boolean; readonly dependencySlots?: DependencySlots; readonly resumeRef?: string | null; readonly branchFromRef?: string | null; readonly branchFromWorktree?: string | null;
  readonly secretStore: SecretStore; readonly scrubber: SecretScrubber;
}): Promise<ProvisionResult> {
  const { cardId, repo, host, branchName } = opts;
  const repoPath = host.sshTarget ? repo.path : expandHome(repo.path);
  const rawWorktreePath = host.sshTarget
    ? `${(host.fleetHome || "~/.fleet-v4").replace(/\/+$/u, "")}/workspaces/${slug(repo.id)}/${slug(cardId)}`
    : join(opts.workspacesDir, slug(repo.id), slug(cardId));
  const rootDir = dirname(rawWorktreePath);
  let worktreePath = rawWorktreePath;
  const startRef = opts.resumeRef || opts.branchFromRef || repo.baseBranch || "main";
  const cowCloned: string[] = [];
  let refill: (() => void) | undefined;

  const nonUrlSource = repo.source && !/^(?:https?:\/\/|ssh:\/\/|git@|git:\/\/)/iu.test(repo.source) ? repo.source : null;
  if (host.sshTarget) {
    const ffCmd = opts.resumeRef ? `; git -C "$wt" merge --ff-only ${shellQuote(opts.resumeRef)}` : "";
    const mk = await runOnHost(host, `set -e; root=${resolveRemotePathExpr(rootDir)}; repo=${resolveRemotePathExpr(repoPath)}; wt=${resolveRemotePathExpr(rawWorktreePath)}; mkdir -p "$root"; git -C "$repo" worktree prune >/dev/null 2>&1 || true; if [ -d "$wt" ]; then git -C "$repo" worktree remove --force "$wt" >/dev/null 2>&1 || rm -rf "$wt"; fi; if ${opts.existingBranch ? "true" : "false"} && git -C "$repo" show-ref --verify --quiet ${shellQuote(`refs/heads/${branchName}`)}; then git -C "$repo" worktree add "$wt" ${shellQuote(branchName)}; else ${opts.existingBranch && !opts.resumeRef ? `echo "No surviving branch or checkpoint for ${branchName}" >&2; exit 41` : `git -C "$repo" worktree add -b ${shellQuote(branchName)} "$wt" ${shellQuote(startRef)}`}; fi${ffCmd}; printf '__FLEET_WT__=%s\\n' "$(cd "$wt" && pwd)"`, { timeoutMs: 60_000 });
    if (!mk.ok) throw new Error(`Remote worktree creation failed on ${host.id}: ${mk.stderr}`);
    const resolvedLine = mk.stdout.split("\n").find((l) => l.startsWith("__FLEET_WT__="));
    if (resolvedLine) worktreePath = resolvedLine.slice("__FLEET_WT__=".length).trim() || worktreePath;
    const cowRoots = [opts.branchFromWorktree, repoPath, nonUrlSource].filter((p): p is string => Boolean(p));
    for (const rel of repo.cowPaths) {
      const copy = await runOnHost(host, `rel=${shellQuote(rel)}; dst=${resolveRemotePathExpr(worktreePath)}/"$rel"; if [ ! -e "$dst" ]; then for root in ${cowRoots.map(resolveRemotePathExpr).join(" ")}; do src="$root/$rel"; if [ -e "$src" ]; then mkdir -p "$(dirname "$dst")"; (cp -cR "$src" "$dst" 2>/dev/null || cp -a --reflink=auto "$src" "$dst" 2>/dev/null || cp -a "$src" "$dst") && echo OK && break; fi; done; fi`, { timeoutMs: 60_000 });
      if (copy.ok && copy.stdout.includes("OK")) cowCloned.push(rel);
    }
  } else {
    mkdirSync(rootDir, { recursive: true });
    if (lstatSync(worktreePath, { throwIfNoEntry: false })) await removeLocalWorktree(repoPath, worktreePath, true);
    else await gitLocal(repoPath, ["worktree", "prune"]);
    const branchExists = opts.existingBranch && (await gitLocal(repoPath, ["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`])).ok;
    if (opts.existingBranch && !branchExists && !opts.resumeRef) throw new Error(`No surviving branch or checkpoint for ${branchName}`);
    const add = await gitLocal(repoPath, branchExists ? ["worktree", "add", worktreePath, branchName] : ["worktree", "add", "-b", branchName, worktreePath, startRef]);
    if (!add.ok) throw new Error(`Worktree creation failed: ${add.stderr}`);
    if (opts.resumeRef) {
      const ff = await gitLocal(worktreePath, ["merge", "--ff-only", opts.resumeRef]);
      if (!ff.ok) throw new Error(`Worktree fast-forward to ${opts.resumeRef} failed: ${ff.stderr}`);
    }
    const localSource = nonUrlSource ? expandHome(nonUrlSource) : null;
    const cowRoots = [opts.branchFromWorktree, repoPath, localSource].filter((p): p is string => Boolean(p));
    for (const rel of repo.cowPaths) {
      const slot = rel === "node_modules" && !opts.branchFromWorktree
        ? await opts.dependencySlots?.take(repoPath, worktreePath).catch(() => null) : null;
      if (slot?.hit || await copyDependency(cowRoots, worktreePath, rel)) {
        cowCloned.push(rel);
        if (slot) refill = slot.refill;
      }
    }
  }
  const startup = await runStartupScript(worktreePath, repo, opts.secretStore, opts.scrubber, 120_000, host);
  if (startup.ok) refill?.();
  return { worktreePath, branchName, cowCloned, startupOk: startup.ok, startupLog: startup.scrubbedOutput, startupDurationMs: startup.durationMs };
}

export async function reclaimCleanWorktree(host: HostConfig, checkout: string, root: string, card: Card, unused: () => boolean) {
  const { worktreePath: path, branchName: branch } = card;
  if (host.sshTarget || !path || !branch || !card.project || card.host !== host.id || !/^c-\d+$/u.test(card.id)) return false;
  if (path !== join(root, slug(card.project), card.id) || await realpath(path) !== join(await realpath(root), slug(card.project), card.id)) return false;
  const list = await gitHost(host, checkout, ["worktree", "list", "--porcelain", "-z"]);
  const record = list.stdout.split("\0\0").find(row => row.startsWith(`worktree ${path}\0`));
  if (!list.ok || !record?.split("\0").includes(`branch refs/heads/${branch}`) || record.includes("\0locked")) return false;
  const status = await gitHost(host, path, ["status", "--porcelain", "--ignored", "--untracked-files=all", "--ignore-submodules=none"]);
  if (!status.ok || status.stdout || !unused()) return false;
  return (await gitHost(host, checkout, ["worktree", "remove", "--", path])).ok;
}

export async function cleanupWorktree(repoPath: string, worktreePath: string, host?: HostConfig): Promise<void> {
  if (host?.sshTarget) {
    const repoExpr = resolveRemotePathExpr(repoPath), wtExpr = resolveRemotePathExpr(worktreePath);
    const removed = await runOnHost(host, `git -C ${repoExpr} worktree remove --force ${wtExpr}`, { timeoutMs: 20_000 });
    if (!removed.ok) throw new Error(`Worktree removal failed: ${removed.stderr}`);
    return;
  }
  await removeLocalWorktree(expandHome(repoPath), worktreePath);
}

async function removeLocalWorktree(checkout: string, worktreePath: string, recoverOrphan = false) {
  const removed = await gitLocal(checkout, ["worktree", "remove", "--force", worktreePath]);
  if (removed.ok) return;
  const failure = new Error(`Worktree removal failed: ${removed.stderr}`);
  if (!recoverOrphan || !(await gitLocal(checkout, ["worktree", "prune"])).ok) throw failure;
  const listed = await gitLocal(checkout, ["worktree", "list", "--porcelain", "-z"]);
  if (!listed.ok) throw failure;
  const absolute = resolve(worktreePath);
  const entry = lstatSync(absolute, { throwIfNoEntry: false });
  const canonical = entry?.isDirectory() && realpathSync(absolute);
  const registered = listed.stdout.split("\0\0").some(record => {
    const path = record.split("\0", 1)[0];
    return path === `worktree ${absolute}` || path === `worktree ${canonical}`;
  });
  if (registered || (entry && (!canonical || lstatSync(join(absolute, ".git"), { throwIfNoEntry: false })))) throw failure;
  if (entry) await rm(absolute, { recursive: true, force: true });
}

export async function getWorktreeDiff(worktreePath: string, baseBranch: string, host?: HostConfig): Promise<{ readonly stat: string; readonly diff: string; readonly files: readonly string[]; readonly dirty: boolean } | null> {
  if (host?.sshTarget) {
    const res = await runOnHost(host, `test -d ${resolveRemotePathExpr(worktreePath)} || exit 1; stat=$(git diff --stat ${shellQuote(baseBranch)} 2>/dev/null || true); diff=$(git diff ${shellQuote(baseBranch)} 2>/dev/null | head -c 120000 || true); files=$(git diff --name-only ${shellQuote(baseBranch)} 2>/dev/null || true); dirty=$(git status --porcelain 2>/dev/null | head -n 1); printf "%s\\n---FLEET-FILES---\\n%s\\n---FLEET-DIRTY---\\n%s\\n---FLEET-DIFF---\\n%s" "$stat" "$files" "$([ -n "$dirty" ] && echo 1 || echo 0)" "$diff"`, { cwd: worktreePath, timeoutMs: 15_000 });
    if (!res.ok) return null;
    const [stat = "", rest1 = ""] = res.stdout.split("\n---FLEET-FILES---\n"), [filesRaw = "", rest2 = ""] = rest1.split("\n---FLEET-DIRTY---\n"), [dirtyRaw = "0", diff = ""] = rest2.split("\n---FLEET-DIFF---\n");
    return { stat: stat.trim(), diff, files: filesRaw.split("\n").map((s) => s.trim()).filter(Boolean), dirty: dirtyRaw.trim() === "1" };
  }
  const gitEntry = join(worktreePath, ".git");
  if (!existsSync(gitEntry)) return null;
  try {
    const [stat, diff, files, status] = await Promise.all([
      gitLocal(worktreePath, ["diff", "--stat", baseBranch]),
      gitLocal(worktreePath, ["diff", baseBranch]),
      gitLocal(worktreePath, ["diff", "--name-only", baseBranch]),
      gitLocal(worktreePath, ["status", "--porcelain"]),
    ]);
    if (!stat.ok || !diff.ok || !files.ok || !status.ok || !existsSync(gitEntry)) return null;
    return { stat: stat.stdout, diff: diff.stdout.slice(0, 120_000), files: files.stdout.split("\n").filter(Boolean), dirty: status.stdout.length > 0 };
  } catch (error) {
    if (!existsSync(gitEntry)) return null;
    throw error;
  }
}
