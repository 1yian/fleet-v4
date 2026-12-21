import { allowsWorker, type HostConfig, type RepoConfig } from "../config/schema.ts";
import type { ConfigStore } from "../config/store.ts";
import { resolveLocalBash } from "../harness/bashTool.ts";
import { resolveRemotePathExpr, runOnHost, shellQuote, type HostProbeResult } from "./hosts.ts";
import { shareCheckoutSetup } from "./worktree.ts";

const failures: Record<number, string> = {
  20: "Install no-mistakes on the worker PATH.",
  21: "Run no-mistakes doctor and fix gate validation. A runnable review agent is required.",
  22: "The local daemon is unavailable. Check no-mistakes daemon status.",
  23: "Expected a managed Git checkout with an origin remote.",
  24: "Cannot read the local gate registration. Check no-mistakes status.",
  25: "Cannot replace the conflicting no-mistakes remote.",
  26: "Local gate setup failed. Check no-mistakes init in the managed checkout.",
  27: "Check the local gate registration, post-receive hook and no-mistakes remote.",
  28: "Cannot access the local review from this branch. Check no-mistakes axi status.",
  29: "Configure a Git author and committer identity for this checkout.",
  30: "The retained worktree is not on its card branch.",
  31: "Another Fleet process is repairing this checkout. Retry shortly.",
  32: "The retained worktree belongs to a different repository than its project checkout.",
};

async function runLocalReview(script: string) {
  const proc = Bun.spawn([resolveLocalBash(), "-c", script], { env: { ...process.env, NO_COLOR: "1", GIT_TERMINAL_PROMPT: "0" }, stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 30_000 });
  const exitCode = await proc.exited;
  return { ok: exitCode === 0, exitCode };
}

async function reviewCommand(host: HostConfig, script: string, path?: string) {
  const result = host.sshTarget ? await runOnHost(host, `export NO_COLOR=1 GIT_TERMINAL_PROMPT=0\n${script}`, { timeoutMs: 30_000 }) : await runLocalReview(script);
  if (!result.ok) throw Error(`no-mistakes on ${host.id}${path ? ` (${path})` : ""}: ${failures[result.exitCode] ?? "Local review check failed."}`);
}

function reviewService(host: HostConfig, repair: boolean) {
  const check = () => reviewCommand(host, `
cd "$HOME" || exit 20
command -v no-mistakes >/dev/null || exit 20
doctor=$(no-mistakes doctor) || exit 21
printf '%s\\n' "$doctor" | grep -Eq '✓[[:space:]]+gate validation[[:space:]]' || exit 21
running() {
  state=$(no-mistakes daemon status) || exit 22
  case "$state" in *'daemon running'*) return 0 ;; *'daemon not running'*) return 1 ;; *) exit 22 ;; esac
}
if ! running; then
  ${repair ? "no-mistakes daemon start >/dev/null && running || exit 22" : "exit 22"}
fi`);
  return repair ? shareCheckoutSetup("review-host", { host, path: "~" }, check) : check();
}

const inspectGate = `
git -c user.useConfigOnly=true var GIT_AUTHOR_IDENT >/dev/null && git -c user.useConfigOnly=true var GIT_COMMITTER_IDENT >/dev/null || exit 29
inspect() {
  status=$(no-mistakes status) || exit 24
  gate=$(printf '%s\\n' "$status" | sed -n 's|^[[:space:]]*gate:[[:space:]]*\\(/.*\\)$|\\1|p')
  if [ -z "$gate" ]; then
    case "$status" in *'repo not initialized'*) return 1 ;; *) exit 24 ;; esac
  fi
  [ "$(git -C "$gate" rev-parse --is-bare-repository)" = true ] &&
    [ -x "$(git -C "$gate" rev-parse --path-format=absolute --git-path hooks/post-receive)" ]
}
linked() {
  [ "$(git remote get-url --all no-mistakes)" = "$gate" ] &&
    [ "$(git remote get-url --push --all no-mistakes)" = "$gate" ]
}`;

const repairGate = `
saved_file=$(git rev-parse --git-path fleet-no-mistakes-urls)
exec 9>"$(git rev-parse --git-common-dir)/fleet-review.lock" || exit 25
if command -v flock >/dev/null 2>&1; then
  flock -w 20 9 || exit 31
else
  perl -MFcntl=:flock -e '$SIG{ALRM} = sub { exit 1 }; alarm 20; open(my $fh, ">&=", 9) or exit 1; flock($fh, LOCK_EX) or exit 1' || exit 31
fi
backup_urls() {
  ( umask 077
    {
      git config --local --get-all remote.no-mistakes.url | while IFS= read -r value; do printf 'url %s\\n' "$value"; done
      git config --local --get-all remote.no-mistakes.pushurl | while IFS= read -r value; do printf 'push %s\\n' "$value"; done
    } > "$saved_file.tmp" ) || return 1
  mv "$saved_file.tmp" "$saved_file" || return 1
  [ "$(git config --local --get-all remote.no-mistakes.url)" = "$(sed -n 's/^url //p' "$saved_file")" ] || { rm -f "$saved_file"; return 1; }
  [ "$(git config --local --get-all remote.no-mistakes.pushurl)" = "$(sed -n 's/^push //p' "$saved_file")" ] || { rm -f "$saved_file"; return 1; }
}
restore_urls() {
  [ -f "$saved_file" ] || return 0
  git config --local --unset-all remote.no-mistakes.url
  git config --local --unset-all remote.no-mistakes.pushurl
  while IFS= read -r line; do
    case "$line" in
      'url '*) git config --local --add remote.no-mistakes.url "\${line#url }" || return 1 ;;
      'push '*) git config --local --add remote.no-mistakes.pushurl "\${line#push }" || return 1 ;;
    esac
  done < "$saved_file"
  [ "$(git config --local --get-all remote.no-mistakes.url)" = "$(sed -n 's/^url //p' "$saved_file")" ] || return 1
  [ "$(git config --local --get-all remote.no-mistakes.pushurl)" = "$(sed -n 's/^push //p' "$saved_file")" ] || return 1
  rm -f "$saved_file"
}
relink() {
  if git remote get-url no-mistakes >/dev/null 2>&1; then
    git config --local --replace-all remote.no-mistakes.url "$gate" || exit 25
    git config --local --unset-all remote.no-mistakes.pushurl || true
  else
    git remote add no-mistakes "$gate" || exit 26
  fi
}
fail_restoring() { restore_urls || exit 25; exit "$1"; }
restore_urls || exit 25
registered=false
if inspect; then registered=true; fi
if [ "$registered" = false ] || ! linked; then
  backup_urls || exit 25
  if [ "$registered" = true ]; then
    relink
  elif [ -n "$gate" ]; then
    relink
    no-mistakes init --skip-user-skill >/dev/null || fail_restoring 26
  else
    git config --local --unset-all remote.no-mistakes.url
    git config --local --unset-all remote.no-mistakes.pushurl
    no-mistakes init --skip-user-skill >/dev/null || fail_restoring 26
    inspect || fail_restoring 27
    relink
  fi
  inspect && linked || fail_restoring 27
  rm -f "$saved_file"
fi`;

function reviewGate(host: HostConfig, path: string, repair: boolean, optional = false) {
  const check = () => reviewCommand(host, `
p=${resolveRemotePathExpr(path)}
${optional ? `if [ ! -e "$p" ] && [ ! -L "$p" ]; then
  d=$(dirname "$p")
  while [ ! -e "$d" ] && [ ! -L "$d" ] && [ "$d" != / ]; do d=$(dirname "$d"); done
  [ -d "$d" ] && [ -x "$d" ] && exit 0
fi` : ""}
test -d "$p/.git" && ! test -L "$p" && cd "$p" && git remote get-url origin >/dev/null || exit 23
${inspectGate}
${repair ? repairGate : "inspect && linked || exit 27"}
if git rev-parse --verify HEAD >/dev/null 2>&1; then no-mistakes axi status >/dev/null || exit 28; fi`, path);
  return repair ? shareCheckoutSetup("review", { host, path }, check) : check();
}

export async function assertWorktreeRepo(host: HostConfig, worktree: string, checkout: string) {
  const result = await runOnHost(host, `expected=$(git -C ${resolveRemotePathExpr(checkout)} rev-parse --path-format=absolute --git-common-dir) && actual=$(git -C ${resolveRemotePathExpr(worktree)} rev-parse --path-format=absolute --git-common-dir) && [ "$(cd "$expected" && pwd -P)" = "$(cd "$actual" && pwd -P)" ]`, { timeoutMs: 15_000 });
  if (!result.ok) throw Error(failures[32]);
}

const SUPERSEDED = "The machine or project configuration changed during the review check. Run it again.";

export async function prepareProjectReview(host: HostConfig, path: string, worktree?: { readonly path: string; readonly branch: string }, current: () => boolean = () => true) {
  if (!current()) throw Error(SUPERSEDED);
  await reviewService(host, true);
  if (!current()) throw Error(SUPERSEDED);
  await reviewGate(host, path, true);
  if (!current()) throw Error(SUPERSEDED);
  if (worktree) await reviewCommand(host, `
expected=$(git -C ${resolveRemotePathExpr(path)} rev-parse --path-format=absolute --git-common-dir) || exit 23
cd ${resolveRemotePathExpr(worktree.path)} || exit 23
actual=$(git rev-parse --path-format=absolute --git-common-dir) || exit 23
[ "$(cd "$expected" && pwd -P)" = "$(cd "$actual" && pwd -P)" ] || exit 32
[ "$(git symbolic-ref --quiet HEAD)" = ${shellQuote(`refs/heads/${worktree.branch}`)} ] || exit 30
${inspectGate}
inspect && linked || exit 27
no-mistakes axi status >/dev/null || exit 28`, worktree.path);
}

function projectReview(store: ConfigStore, repo: RepoConfig, host: HostConfig, repair: boolean) {
  const replica = store.getHost(repo.cloneHostId ?? repo.hostId).id !== host.id;
  return replica || store.isManagedRepo(repo) ? reviewGate(host, store.executionRepo(repo, host.id).path, repair, replica) : Promise.resolve();
}

export async function prepareHostForProject(store: ConfigStore, repo: RepoConfig, host: HostConfig, current: () => boolean = () => true) {
  if (store.getHost(repo.cloneHostId ?? repo.hostId).id === host.id && !store.isManagedRepo(repo)) return;
  if (!current()) throw Error(SUPERSEDED);
  await reviewService(host, true);
  if (!current()) throw Error(SUPERSEDED);
  await projectReview(store, repo, host, true);
}

export async function machineReview(store: ConfigStore, host: HostConfig, repair: boolean, current: () => boolean = () => true) {
  const repos = store.get().repos;
  if (repair && !current()) throw Error(SUPERSEDED);
  await reviewService(host, repair);
  const errors: string[] = [];
  for (const repo of repos) {
    if (!allowsWorker(repo, host.id)) continue;
    if (repair && !current()) throw Error(SUPERSEDED);
    await projectReview(store, repo, host, repair).catch((error: Error) => { errors.push(error.message); });
  }
  if (errors.length) throw Error(errors.join("; "));
}

export async function probeReview(store: ConfigStore, host: HostConfig, probe: HostProbeResult, bootstrap: boolean, current: () => boolean = () => true): Promise<HostProbeResult> {
  if (!probe.reachable || probe.error) return probe;
  try { await machineReview(store, host, bootstrap, current); return probe; }
  catch (error) { return { ...probe, error: (error as Error).message }; }
}
