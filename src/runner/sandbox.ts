import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv, ExecutionError, Result, ShellExecOptions, ShellExecResult } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { FLEET_DREAMER_SHIM, FLEET_MATE_SHIM, FLEET_WORKER_SHIM } from "../axi/shims.ts";

export function roleShimsDir(shimsDir: string, role: "mate" | "worker" | "dreamer"): string {
  return join(shimsDir, role);
}

export function ensureRoleShims(shimsDir: string): void {
  // Remove obsolete Fleet wrappers so existing installs stop shadowing git and gh.
  const removeLegacyWrappers = (dir: string) => {
    for (const bin of ["git", "gh"]) rmSync(join(dir, bin), { force: true });
  };
  removeLegacyWrappers(shimsDir);
  for (const [role, bin, script] of [
    ["mate", "fleet", FLEET_MATE_SHIM],
    ["worker", "fleet-worker", FLEET_WORKER_SHIM],
    ["worker", "fleet", FLEET_WORKER_SHIM],
    ["dreamer", "fleet-dreamer", FLEET_DREAMER_SHIM],
  ] as const) {
    const dir = roleShimsDir(shimsDir, role);
    removeLegacyWrappers(dir);
    mkdirSync(dir, { recursive: true });
    const p = join(dir, bin);
    writeFileSync(p, script, { mode: 0o755 });
    chmodSync(p, 0o755);
  }
}

export interface SandboxSpec {
  readonly enabled: boolean;
  readonly worktreePath: string;
  readonly gitCommonDir: string | null;
  readonly mainRepoPath: string | null;
  readonly skillDirs?: readonly string[];
  readonly otherRepoPaths?: readonly string[];
  readonly fleetHome: string;
  readonly workspacesRoot: string;
  readonly shimsDir: string;
  readonly baseBranch?: string;
}

import { privateStore } from "./privateRefs.ts";
import { attachmentRoot } from "../server/attachments.ts";
const escapeSeatbelt = (p: string) => resolve(p).replaceAll("\\", "\\\\").replaceAll('"', '\\"');

// Grant only paths in the managed repository, after checking the linked worktree
// in both directions. The admin dir also contains this worktree's refs/rewritten.
function workerGitWritePaths(spec: SandboxSpec): { common: string | null; dirs: string[]; files: string[] } {
  const none = { common: null, dirs: [], files: [] };
  if (!spec.gitCommonDir || !spec.mainRepoPath) return none;
  try {
    const common = realpathSync(spec.gitCommonDir);
    const privateRefs = platform() === "linux" && dirname(realpathSync(spec.worktreePath)) === realpathSync(spec.workspacesRoot) && common === privateStore(realpathSync(spec.worktreePath));
    if (!privateRefs && common !== realpathSync(join(spec.mainRepoPath, ".git"))) return none;
    const pointer = join(spec.worktreePath, ".git");
    const target = /^gitdir: (.+)$/u.exec(readFileSync(pointer, "utf8").trim())?.[1];
    if (!target) return none;
    const admin = realpathSync(resolve(spec.worktreePath, target));
    if (dirname(admin) !== join(common, "worktrees") || realpathSync(readFileSync(join(admin, "gitdir"), "utf8").trim()) !== realpathSync(pointer)) return none;
    const writable = privateRefs ? ["objects", "reftable"] : ["objects", "refs/heads", "logs/refs/heads"];
    const dirs = [admin, ...writable.map((p) => join(common, p)).filter((p) => existsSync(p) && realpathSync(p) === p)];
    // Git takes the lock even without packed refs. To replace packed-refs it
    // stages the updated contents in packed-refs.new, then renames that file.
    const files = ["packed-refs", "packed-refs.lock", "packed-refs.new"].map((p) => join(common, p)).filter((p) => {
      const st = lstatSync(p, { throwIfNoEntry: false });
      return !st || st.isFile();
    });
    return { common, dirs, files };
  } catch { return none; }
}

export function buildMacSeatbeltProfile(spec: SandboxSpec): string {
  const home = homedir();
  const git = workerGitWritePaths(spec);
  const repos = [...(spec.mainRepoPath ? [spec.mainRepoPath] : []), ...(spec.otherRepoPaths ?? [])];
  const denyWrite = [
    spec.workspacesRoot, spec.fleetHome, attachmentRoot,
    join(home, ".ssh"), join(home, ".aws"), join(home, ".gnupg"), join(home, ".fleet-secrets"),
    join(home, "Documents"), join(home, "Downloads"), join(home, "Desktop"),
    ...repos.map((p) => { try { return realpathSync(p); } catch { return p; } }),
    ...(git.common ? [git.common] : []),
  ];
  const allowWrite = [spec.worktreePath, ...git.dirs];
  const denyRead = [join(spec.fleetHome, "secrets"), join(home, ".fleet-secrets"), join(home, ".ssh"), join(home, ".aws"), join(home, ".gnupg")];
  return [
    "(version 1)",
    "(allow default)",
    ...denyWrite.map((p) => `(deny file-write* (subpath "${escapeSeatbelt(p)}"))`),
    ...allowWrite.map((p) => `(allow file-write* (subpath "${escapeSeatbelt(p)}"))`),
    ...git.files.map((p) => `(allow file-write* (literal "${escapeSeatbelt(p)}"))`),
    ...(spec.skillDirs ?? []).map(p => `(deny file-write* (subpath "${escapeSeatbelt(p)}"))`),
    ...denyRead.map((p) => `(deny file-read* (subpath "${escapeSeatbelt(p)}"))`),
  ].join("\n");
}

export function buildCleanShellEnv(spec: SandboxSpec, extra?: Record<string, string>): NodeJS.ProcessEnv {
  return {
    HOME: homedir(),
    USER: process.env["USER"] ?? "",
    PATH: `${roleShimsDir(spec.shimsDir, "worker")}:${process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin"}`,
    TERM: "xterm-256color",
    LANG: process.env["LANG"] ?? "en_US.UTF-8",
    TMPDIR: process.env["TMPDIR"] ?? "/tmp",
    FLEET_BASE_BRANCH: spec.baseBranch ?? "main",
    ...extra,
  };
}

export function checkSandboxReadiness(): { readonly platform: string; readonly tool: string; readonly available: boolean } {
  const os = platform();
  if (os === "darwin") return { platform: os, tool: "sandbox-exec", available: existsSync("/usr/bin/sandbox-exec") };
  if (os === "linux") return { platform: os, tool: "bwrap", available: Bun.spawnSync(["which", "bwrap"]).exitCode === 0 };
  return { platform: os, tool: "none", available: false };
}

export function createWorkerExecutionEnv(spec: SandboxSpec, extraEnv?: Record<string, string>): ExecutionEnv {
  ensureRoleShims(spec.shimsDir);
  const confined = process.env["FLEET_WORKER_SANDBOX"] === "1";
  const base = new NodeExecutionEnv({ cwd: spec.worktreePath, shellEnv: buildCleanShellEnv(spec, confined ? { ...extraEnv, FLEET_WORKER_SANDBOX: "1" } : extraEnv) });
  if (confined) {
    if (spec.enabled) console.info("inner sandbox skipped: already confined");
    return base;
  }
  if (!spec.enabled || !checkSandboxReadiness().available) return base;
  const os = platform();
  const profile = os === "darwin" ? buildMacSeatbeltProfile(spec) : null;

  return new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === "exec") {
        return async (command: string | readonly string[], options: ShellExecOptions | undefined, context: Context): Promise<Result<ShellExecResult, ExecutionError>> => {
          const shellCmd = typeof command === "string" ? command : command.map((a) => `'${a.replaceAll("'", "'\\''")}'`).join(" ");
          const run = ["/usr/bin/env", "FLEET_WORKER_SANDBOX=1", "/bin/sh", "-c", shellCmd];
          if (os === "darwin" && profile) {
            return target.exec(["/usr/bin/sandbox-exec", "-p", profile, ...run], options, context);
          }
          if (os === "linux") {
            const home = homedir();
            const args = ["bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--tmpfs", "/dev/shm", "--proc", "/proc", "--tmpfs", "/tmp", "--setenv", "TMPDIR", "/tmp", "--bind", spec.worktreePath, spec.worktreePath];
            if (existsSync(attachmentRoot)) args.push("--ro-bind", attachmentRoot, attachmentRoot);
            // A file bind mount cannot allow lock creation or atomic replacement.
            // Do not mount the entire common dir writable to enable packed-refs.
            for (const p of workerGitWritePaths(spec).dirs) args.push("--bind", p, p);
            for (const c of [join(home, ".cache"), join(home, ".bun"), join(home, ".cargo")]) if (existsSync(c)) args.push("--bind", c, c);
            for (const dir of spec.skillDirs ?? []) args.push("--ro-bind", dir, dir);
            for (const s of [join(spec.fleetHome, "secrets"), join(home, ".fleet-secrets"), join(home, ".ssh"), join(home, ".aws"), join(home, ".gnupg")]) {
              if (existsSync(s)) args.push("--tmpfs", s);
            }
            args.push("--chdir", options?.cwd ?? spec.worktreePath, ...run);
            return target.exec(args, options, context);
          }
          return target.exec(command, options, context);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export function resolveGitCommonDir(worktreePath: string): string | null {
  try {
    const dotGit = join(worktreePath, ".git");
    const st = statSync(dotGit);
    if (st.isDirectory()) return resolve(dotGit);
    if (st.isFile()) {
      const m = /^gitdir:\s*(.+)$/mu.exec(readFileSync(dotGit, "utf8").trim());
      if (m?.[1]) {
        const gitDir = resolve(worktreePath, m[1].trim());
        const commonFile = join(gitDir, "commondir");
        if (existsSync(commonFile)) return resolve(gitDir, readFileSync(commonFile, "utf8").trim());
        return gitDir;
      }
    }
  } catch {}
  const res = Bun.spawnSync(["git", "-C", worktreePath, "rev-parse", "--git-common-dir"]);
  const raw = res.exitCode === 0 ? res.stdout.toString().trim() : "";
  return raw ? resolve(worktreePath, raw) : null;
}

export const safeParentDir = (p: string): string => dirname(resolve(p));
