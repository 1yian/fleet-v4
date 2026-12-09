import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv, ExecutionError, Result, ShellExecOptions, ShellExecResult } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { FLEET_DREAMER_SHIM, FLEET_MATE_SHIM, FLEET_WORKER_SHIM } from "../axi/shims.ts";
import type { HostConfig } from "../config/schema.ts";
import { attachmentRoot } from "../server/attachments.ts";
import { resolveRemotePathExpr, runOnHost, shellQuote as q } from "./hosts.ts";
import { privateStore } from "./worktree.ts";

export const roleShimsDir = (shimsDir: string, role: "mate" | "worker" | "dreamer"): string => join(shimsDir, role);

export function ensureRoleShims(shimsDir: string): void {
  const drop = (dir: string) => { for (const bin of ["git", "gh"]) rmSync(join(dir, bin), { force: true }); };
  drop(shimsDir);
  for (const [role, bin, script] of [["mate", "fleet", FLEET_MATE_SHIM], ["worker", "fleet-worker", FLEET_WORKER_SHIM], ["worker", "fleet", FLEET_WORKER_SHIM], ["dreamer", "fleet-dreamer", FLEET_DREAMER_SHIM]] as const) {
    const dir = roleShimsDir(shimsDir, role), p = join(dir, bin);
    drop(dir); mkdirSync(dir, { recursive: true }); writeFileSync(p, script, { mode: 0o755 }); chmodSync(p, 0o755);
  }
}

export interface SandboxSpec { readonly enabled: boolean; readonly worktreePath: string; readonly gitCommonDir: string | null; readonly mainRepoPath: string | null; readonly skillDirs?: readonly string[]; readonly otherRepoPaths?: readonly string[]; readonly fleetHome: string; readonly workspacesRoot: string; readonly shimsDir: string; readonly baseBranch?: string; }
const escapeSeatbelt = (p: string) => resolve(p).replaceAll("\\", "\\\\").replaceAll('"', '\\"');

function workerGitWritePaths(spec: SandboxSpec): { common: string | null; dirs: string[]; files: string[] } {
  const none = { common: null, dirs: [], files: [] };
  if (!spec.gitCommonDir || !spec.mainRepoPath) return none;
  try {
    const common = realpathSync(spec.gitCommonDir), privateRefs = platform() === "linux" && dirname(realpathSync(spec.worktreePath)) === realpathSync(spec.workspacesRoot) && common === privateStore(realpathSync(spec.worktreePath));
    if (!privateRefs && common !== realpathSync(join(spec.mainRepoPath, ".git"))) return none;
    const pointer = join(spec.worktreePath, ".git"), target = /^gitdir: (.+)$/u.exec(readFileSync(pointer, "utf8").trim())?.[1];
    if (!target) return none;
    const admin = realpathSync(resolve(spec.worktreePath, target));
    if (dirname(admin) !== join(common, "worktrees") || realpathSync(readFileSync(join(admin, "gitdir"), "utf8").trim()) !== realpathSync(pointer)) return none;
    return {
      common,
      dirs: [admin, ...(privateRefs ? ["objects", "reftable"] : ["objects", "refs/heads", "logs/refs/heads"]).map((p) => join(common, p)).filter((p) => existsSync(p) && realpathSync(p) === p)],
      files: ["packed-refs", "packed-refs.lock", "packed-refs.new"].map((p) => join(common, p)).filter((p) => { const st = lstatSync(p, { throwIfNoEntry: false }); return !st || st.isFile(); }),
    };
  } catch { return none; }
}

export function buildMacSeatbeltProfile(spec: SandboxSpec): string {
  const home = homedir(), git = workerGitWritePaths(spec), repos = [...(spec.mainRepoPath ? [spec.mainRepoPath] : []), ...(spec.otherRepoPaths ?? [])];
  const denyWrite = [spec.workspacesRoot, spec.fleetHome, attachmentRoot, join(home, ".ssh"), join(home, ".aws"), join(home, ".gnupg"), join(home, ".fleet-secrets"), join(home, "Documents"), join(home, "Downloads"), join(home, "Desktop"), ...repos.map((p) => { try { return realpathSync(p); } catch { return p; } }), ...(git.common ? [git.common] : [])];
  const denyRead = [join(spec.fleetHome, "secrets"), join(home, ".fleet-secrets"), join(home, ".ssh"), join(home, ".aws"), join(home, ".gnupg")];
  return [
    "(version 1)", "(allow default)", ...denyWrite.map((p) => `(deny file-write* (subpath "${escapeSeatbelt(p)}"))`),
    ...[spec.worktreePath, ...git.dirs].map((p) => `(allow file-write* (subpath "${escapeSeatbelt(p)}"))`),
    ...git.files.map((p) => `(allow file-write* (literal "${escapeSeatbelt(p)}"))`),
    ...(spec.skillDirs ?? []).map((p) => `(deny file-write* (subpath "${escapeSeatbelt(p)}"))`),
    ...denyRead.map((p) => `(deny file-read* (subpath "${escapeSeatbelt(p)}"))`),
  ].join("\n");
}

export const buildCleanShellEnv = (spec: SandboxSpec, extra?: Record<string, string>): NodeJS.ProcessEnv => ({ HOME: homedir(), USER: process.env["USER"] ?? "", PATH: `${roleShimsDir(spec.shimsDir, "worker")}:${process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin"}`, TERM: "xterm-256color", LANG: process.env["LANG"] ?? "en_US.UTF-8", TMPDIR: process.env["TMPDIR"] ?? "/tmp", FLEET_BASE_BRANCH: spec.baseBranch ?? "main", ...extra });
export const checkSandboxReadiness = () => { const os = platform(); return os === "darwin" ? { platform: os, tool: "sandbox-exec", available: existsSync("/usr/bin/sandbox-exec") } : os === "linux" ? { platform: os, tool: "bwrap", available: Bun.spawnSync(["which", "bwrap"]).exitCode === 0 } : { platform: os, tool: "none", available: false }; };

export function createWorkerExecutionEnv(spec: SandboxSpec, extraEnv?: Record<string, string>): ExecutionEnv {
  ensureRoleShims(spec.shimsDir);
  const confined = process.env["FLEET_WORKER_SANDBOX"] === "1", base = new NodeExecutionEnv({ cwd: spec.worktreePath, shellEnv: buildCleanShellEnv(spec, confined ? { ...extraEnv, FLEET_WORKER_SANDBOX: "1" } : extraEnv) });
  if (confined) { if (spec.enabled) console.info("inner sandbox skipped: already confined"); return base; }
  if (!spec.enabled || !checkSandboxReadiness().available) return base;
  const os = platform(), profile = os === "darwin" ? buildMacSeatbeltProfile(spec) : null;
  return new Proxy(base, {
    get(target, prop, receiver) {
      if (prop !== "exec") { const v = Reflect.get(target, prop, receiver); return typeof v === "function" ? v.bind(target) : v; }
      return async (command: string | readonly string[], options: ShellExecOptions | undefined, context: Context): Promise<Result<ShellExecResult, ExecutionError>> => {
        const shellCmd = typeof command === "string" ? command : command.map((a) => `'${a.replaceAll("'", "'\\''")}'`).join(" ");
        const run = ["/usr/bin/env", "FLEET_WORKER_SANDBOX=1", "/bin/sh", "-c", shellCmd];
        if (os === "darwin" && profile) return target.exec(["/usr/bin/sandbox-exec", "-p", profile, ...run], options, context);
        if (os === "linux") {
          const home = homedir(), args = ["bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--tmpfs", "/dev/shm", "--proc", "/proc", "--tmpfs", "/tmp", "--setenv", "TMPDIR", "/tmp", "--bind", spec.worktreePath, spec.worktreePath];
          if (existsSync(attachmentRoot)) args.push("--ro-bind", attachmentRoot, attachmentRoot);
          for (const p of workerGitWritePaths(spec).dirs) args.push("--bind", p, p);
          for (const c of [join(home, ".cache"), join(home, ".bun"), join(home, ".cargo")]) if (existsSync(c)) args.push("--bind", c, c);
          for (const dir of spec.skillDirs ?? []) args.push("--ro-bind", dir, dir);
          for (const s of [join(spec.fleetHome, "secrets"), join(home, ".fleet-secrets"), join(home, ".ssh"), join(home, ".aws"), join(home, ".gnupg")]) if (existsSync(s)) args.push("--tmpfs", s);
          return target.exec([...args, "--chdir", options?.cwd ?? spec.worktreePath, ...run], options, context);
        }
        return target.exec(command, options, context);
      };
    },
  });
}

export function resolveGitCommonDir(worktreePath: string): string | null {
  try {
    const dotGit = join(worktreePath, ".git"), st = statSync(dotGit);
    if (st.isDirectory()) return resolve(dotGit);
    const m = st.isFile() ? /^gitdir:\s*(.+)$/mu.exec(readFileSync(dotGit, "utf8").trim()) : null;
    if (m?.[1]) { const gitDir = resolve(worktreePath, m[1].trim()), cf = join(gitDir, "commondir"); return existsSync(cf) ? resolve(gitDir, readFileSync(cf, "utf8").trim()) : gitDir; }
  } catch {}
  const res = Bun.spawnSync(["git", "-C", worktreePath, "rev-parse", "--git-common-dir"]);
  return res.exitCode === 0 && res.stdout.toString().trim() ? resolve(worktreePath, res.stdout.toString().trim()) : null;
}

export interface ReviewLaunch { os: string; copy: string; gitDir: string; scratch: string; protectedPaths: string[]; skillDirs?: string[]; darwinGit?: string }
const isAbs = (p: string) => p.startsWith("/") && [...p].every((c) => c.charCodeAt(0) >= 32);

export function reviewLaunchArgs({ os, copy, gitDir, scratch, protectedPaths, skillDirs = [], darwinGit }: ReviewLaunch, command: string): string[] {
  if (!protectedPaths.length || ![copy, gitDir, scratch, ...skillDirs, ...protectedPaths].every(isAbs)) throw new Error("Invalid review launch paths");
  let path = "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin";
  if (os === "Darwin") {
    if (!darwinGit || !isAbs(darwinGit) || darwinGit.includes(":") || posix.normalize(darwinGit) !== darwinGit || !darwinGit.endsWith("/git") || darwinGit === "/usr/bin/git") throw new Error("Cannot resolve real Git binary for Darwin reviewer");
    path = `${posix.dirname(darwinGit)}:${path}`;
  }
  const env = ["/usr/bin/env", "-i", `PATH=${path}`, `HOME=${scratch}`, `TMPDIR=${scratch}`, "GIT_OPTIONAL_LOCKS=0", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "/bin/sh", "-c", command];
  if (os === "Darwin") {
    const sub = (p: string) => `(subpath ${JSON.stringify(p)})`;
    const profile = [
      "(version 1)", "(allow default)", "(deny network*)", "(deny job-creation)", "(deny appleevent-send)", "(deny file-link)",
      '(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd") (global-name-prefix "com.apple.securityd.") (global-name "com.apple.security.agent"))',
      '(deny mach-lookup (global-name "com.apple.coreservices.launchservicesd") (global-name "com.apple.coreservices.appleevents") (global-name-prefix "com.apple.lsd."))',
      '(deny process-exec* file-map-executable file-read-data (literal "/usr/bin/open") (literal "/bin/launchctl") (literal "/usr/bin/osascript"))',
      `(deny file-read* ${protectedPaths.map(sub).join(" ")})`, "(deny file-write*)", `(allow file-write* ${sub(scratch)} (literal "/dev/null"))`, `(deny file-write* ${sub(copy)} ${sub(gitDir)})`,
    ].join("\n");
    return ["/usr/bin/sandbox-exec", "-p", profile, ...env];
  }
  if (os !== "Linux") throw new Error(`Unsupported reviewer sandbox: ${os}`);
  const systemMounts = ["/usr", "/bin", "/lib", "/lib64", "/etc/ld.so.cache"], within = (p: string, dir: string) => p === dir || p.startsWith(`${dir}/`);
  if ([...systemMounts, copy, gitDir, scratch, ...skillDirs].some((m) => protectedPaths.some((p) => within(p, m) || within(m, p)))) throw new Error("Protected path overlaps review mount");
  return ["bwrap", "--unshare-all", "--die-with-parent", "--new-session", ...systemMounts.flatMap((p) => ["--ro-bind-try", p, p]), "--dev", "/dev", "--proc", "/proc", "--ro-bind", copy, copy, "--ro-bind", gitDir, gitDir, "--bind", scratch, scratch, ...skillDirs.flatMap((p) => ["--ro-bind", p, p]), "--remount-ro", "/", "--chdir", copy, ...env];
}

export const reviewExec = (host: HostConfig, launch: ReviewLaunch, command: string) => runOnHost(host, `cd ${q(launch.copy)} && exec ${reviewLaunchArgs(launch, command).map(q).join(" ")}`);

export async function prepareReviewLaunch(host: HostConfig, copy: string, extraProtected: string[] = [], skillDirs: string[] = []): Promise<ReviewLaunch> {
  const result = await runOnHost(host, [
    'set -eu; os=$(uname -s); git=git; darwin_git=',
    `if [ "$os" = Darwin ]; then if ! { darwin_git=$(/usr/bin/xcrun --find git) && darwin_git=$(realpath "$darwin_git") && test -f "$darwin_git" && test -x "$darwin_git" && ! test "$darwin_git" -ef /usr/bin/git; }; then echo "Cannot resolve real Git binary for Darwin reviewer" >&2; exit 1; fi; git=$darwin_git; fi`,
    `printf '%s\\n' "$os" "$darwin_git"; cd ${q(copy)}; pwd -P`,
    'common=$("$git" rev-parse --path-format=absolute --git-common-dir); (cd "$common" && pwd -P); (cd "$HOME" && pwd -P)',
    `printf '%s\\n' ${resolveRemotePathExpr(host.fleetHome || "~/.fleet-v4")}; cd "$(mktemp -d)"; pwd -P`,
  ].join("\n"));
  const [os, darwinGit, canonical, gitDir, home, fleetHome, scratch] = result.stdout.trimEnd().split("\n");
  if (!result.ok || !os || !canonical || !gitDir || !home || !fleetHome || !scratch) throw new Error(`Cannot resolve reviewer launch paths${result.stderr ? `: ${result.stderr.trim()}` : ""}`);
  try {
    const baseProtected = [...[".fleet-v4/secrets", ".fleet-secrets", ".ssh", ".aws", ".gnupg", ".pi/agent", ".pi/agent/auth.json", ".config/gh", ".git-credentials", "Library/Keychains"].map((p) => `${home}/${p}`), `${fleetHome}/secrets`, "/Library/Keychains", "/System/Library/Keychains", ...extraProtected];
    const resolved = await runOnHost(host, `set -eu; for p in ${baseProtected.map(q).join(" ")}; do if [ -e "$p" ]; then realpath "$p"; fi; done`);
    if (!resolved.ok) throw new Error("Cannot resolve protected reviewer paths");
    const launch: ReviewLaunch = { os, skillDirs, copy: canonical, gitDir, scratch, darwinGit: darwinGit || undefined, protectedPaths: [...new Set([...baseProtected, ...resolved.stdout.split("\n").filter(Boolean)])] };
    const probe = await reviewExec(host, launch, `set -eu; test -r .git; test -r ${q(`${gitDir}/HEAD`)}; git rev-parse --verify HEAD >/dev/null; touch "$TMPDIR/probe"; rm "$TMPDIR/probe"; if (: >> .git) || (: >> ${q(`${gitDir}/HEAD`)}); then exit 1; fi`);
    if (!probe.ok) throw new Error(`Reviewer sandbox preflight failed: exit ${probe.exitCode}${probe.signalCode ? ` (${probe.signalCode})` : ""}; stderr: ${probe.stderr.trim() || "(empty)"}`);
    return launch;
  } catch (error) { await runOnHost(host, `rmdir -- ${q(scratch)}`); throw error; }
}

export async function prepareReviewCopy(host: HostConfig | undefined, builder: string, head: string) {
  if (!builder || !/^[a-f0-9]{40,64}$/u.test(head)) throw new Error("Invalid review copy assignment.");
  const copy = `${builder}.review`, git = `git -c core.hooksPath=/dev/null -C ${q(copy)}`, ref = "refs/worktree/fleet-assigned";
  const res = await runOnHost(host, `set -eu
if [ -e ${q(copy)} ] || [ -L ${q(copy)} ]; then
  [ ! -L ${q(copy)} ] && [ -f ${q(`${copy}/.git`)} ] && [ "$(${git} rev-parse --path-format=absolute --git-common-dir)" = "$(git -C ${q(builder)} rev-parse --path-format=absolute --git-common-dir)" ] && [ "$(${git} rev-parse --verify ${ref})" = "$(${git} rev-parse HEAD)" ] && ! ${git} symbolic-ref -q HEAD && [ -z "$(${git} status --porcelain --ignored --untracked-files=all --ignore-submodules=none)" ] || exit 1
  ${git} checkout --detach --no-overwrite-ignore ${head}
else git -c core.hooksPath=/dev/null -C ${q(builder)} worktree add --detach ${q(copy)} ${head}; fi
${git} update-ref ${ref} ${head}`);
  if (!res.ok) throw new Error(`Cannot prepare review copy ${copy}; inspect for edits or unexpected commits. ${res.stderr.trim()}`);
  return copy;
}
