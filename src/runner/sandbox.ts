import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv, ExecutionError, Result, ShellExecOptions, ShellExecResult } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { FLEET_DREAMER_SHIM, FLEET_MATE_SHIM, FLEET_WORKER_SHIM } from "../axi/shims.ts";

export const GH_SHIM_SCRIPT = `#!/bin/sh
SHIMS_DIR="$(cd "$(dirname "$0")" && pwd)"
REAL_GH=""
OLD_IFS="$IFS"; IFS=":"
for d in $PATH; do if [ "$d" != "$SHIMS_DIR" ] && [ -x "$d/gh" ]; then REAL_GH="$d/gh"; break; fi; done
IFS="$OLD_IFS"
if [ -z "$REAL_GH" ]; then echo "gh not found in PATH" >&2; exit 127; fi
if [ "$1" = "pr" ] && [ "$2" = "merge" ]; then echo "Blocked by Fleet merge_policy: use Fleet merge gate instead of gh pr merge." >&2; exit 1; fi
case "$*" in *"/pulls/"*"/merge"*) echo "Blocked by Fleet merge_policy: direct GitHub merge API calls are disabled for agents." >&2; exit 1 ;; esac
exec "$REAL_GH" "$@"
`;

export const GIT_SHIM_SCRIPT = `#!/bin/sh
SHIMS_DIR="$(cd "$(dirname "$0")" && pwd)"
REAL_GIT=""
OLD_IFS="$IFS"; IFS=":"
for d in $PATH; do if [ "$d" != "$SHIMS_DIR" ] && [ -x "$d/git" ]; then REAL_GIT="$d/git"; break; fi; done
IFS="$OLD_IFS"
if [ -z "$REAL_GIT" ]; then echo "git not found in PATH" >&2; exit 127; fi
BASE_BRANCH="\${FLEET_BASE_BRANCH:-main}"
if [ "$1" = "push" ]; then
  for arg in "$@"; do
    case "$arg" in
      main|master|"$BASE_BRANCH"|*:main|*:master|*:"$BASE_BRANCH"|refs/heads/main|refs/heads/master|refs/heads/"$BASE_BRANCH"|*:refs/heads/main|*:refs/heads/master|*:refs/heads/"$BASE_BRANCH")
        echo "Blocked by Fleet merge_policy: direct push to protected branch '$BASE_BRANCH' is disabled for agents." >&2
        exit 1 ;;
    esac
  done
fi
exec "$REAL_GIT" "$@"
`;

export function roleShimsDir(shimsDir: string, role: "mate" | "worker" | "dreamer"): string {
  return join(shimsDir, role);
}

export function ensureMergeGuardShims(shimsDir: string): string {
  mkdirSync(shimsDir, { recursive: true });
  const write = (dir: string, name: string, script: string) => {
    mkdirSync(dir, { recursive: true });
    const p = join(dir, name);
    writeFileSync(p, script, { mode: 0o755 });
    chmodSync(p, 0o755);
  };
  write(shimsDir, "gh", GH_SHIM_SCRIPT);
  write(shimsDir, "git", GIT_SHIM_SCRIPT);
  for (const [role, bin, script] of [
    ["mate", "fleet", FLEET_MATE_SHIM],
    ["worker", "fleet-worker", FLEET_WORKER_SHIM],
    ["dreamer", "fleet-dreamer", FLEET_DREAMER_SHIM],
  ] as const) {
    const dir = roleShimsDir(shimsDir, role);
    write(dir, "gh", GH_SHIM_SCRIPT);
    write(dir, "git", GIT_SHIM_SCRIPT);
    write(dir, bin, script);
  }
  return shimsDir;
}

export function detectBlockedMergeCommand(command: string, baseBranch = "main"): string | null {
  const normalized = command.replaceAll(/\s+/gu, " ").trim();
  if (/\bgh\s+pr\s+merge\b/u.test(normalized)) {
    return "Blocked by Fleet merge_policy: agents cannot run `gh pr merge`. Hand off to Fleet's merge gate.";
  }
  if (/\bgh\s+api\b.*\/pulls\/[^/\s]+\/merge\b/u.test(normalized)) {
    return "Blocked by Fleet merge_policy: agents cannot call GitHub merge API directly.";
  }
  const escaped = baseBranch.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  if (new RegExp(`\\bgit\\s+(?:-C\\s+\\S+\\s+)?push\\b[^;&|]*(?:\\s|:)(?:refs/heads/)?(?:main|master|${escaped})(?:\\s|$|;|&|\\|)`, "u").test(normalized)) {
    return `Blocked by Fleet merge_policy: direct push to protected branch '${baseBranch}' is disabled for agents.`;
  }
  return null;
}

export interface SandboxSpec {
  readonly enabled: boolean;
  readonly worktreePath: string;
  readonly gitCommonDir: string | null;
  readonly mainRepoPath: string | null;
  readonly fleetHome: string;
  readonly workspacesRoot: string;
  readonly shimsDir: string;
  readonly baseBranch?: string;
}

const escapeSeatbelt = (p: string) => resolve(p).replaceAll("\\", "\\\\").replaceAll('"', '\\"');

export function buildMacSeatbeltProfile(spec: SandboxSpec): string {
  const home = homedir();
  const denyWrite = [
    spec.workspacesRoot, spec.fleetHome,
    join(home, ".ssh"), join(home, ".aws"), join(home, ".gnupg"), join(home, ".fleet-secrets"),
    join(home, "Documents"), join(home, "Downloads"), join(home, "Desktop"),
    ...(spec.mainRepoPath ? [spec.mainRepoPath] : []),
  ];
  const allowWrite = [spec.worktreePath, ...(spec.gitCommonDir ? [spec.gitCommonDir] : [])];
  const denyRead = [join(spec.fleetHome, "secrets"), join(home, ".fleet-secrets"), join(home, ".ssh"), join(home, ".aws"), join(home, ".gnupg")];
  return [
    "(version 1)",
    "(allow default)",
    ...denyWrite.map((p) => `(deny file-write* (subpath "${escapeSeatbelt(p)}"))`),
    ...allowWrite.map((p) => `(allow file-write* (subpath "${escapeSeatbelt(p)}"))`),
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
  ensureMergeGuardShims(spec.shimsDir);
  const base = new NodeExecutionEnv({ cwd: spec.worktreePath, shellEnv: buildCleanShellEnv(spec, extraEnv) });
  if (!spec.enabled || !checkSandboxReadiness().available) return base;
  const os = platform();
  const profile = os === "darwin" ? buildMacSeatbeltProfile(spec) : null;

  return new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === "exec") {
        return async (command: string | readonly string[], options: ShellExecOptions | undefined, context: Context): Promise<Result<ShellExecResult, ExecutionError>> => {
          const shellCmd = typeof command === "string" ? command : command.map((a) => `'${a.replaceAll("'", "'\\''")}'`).join(" ");
          if (os === "darwin" && profile) {
            return target.exec(["/usr/bin/sandbox-exec", "-p", profile, "/bin/sh", "-c", shellCmd], options, context);
          }
          if (os === "linux") {
            const home = homedir();
            const args = ["bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--bind", spec.worktreePath, spec.worktreePath];
            if (spec.gitCommonDir) args.push("--bind", spec.gitCommonDir, spec.gitCommonDir);
            for (const c of [join(home, ".cache"), join(home, ".bun"), join(home, ".cargo")]) if (existsSync(c)) args.push("--bind", c, c);
            for (const s of [join(spec.fleetHome, "secrets"), join(home, ".fleet-secrets"), join(home, ".ssh"), join(home, ".aws"), join(home, ".gnupg")]) {
              if (existsSync(s)) args.push("--tmpfs", s);
            }
            args.push("--chdir", options?.cwd ?? spec.worktreePath, "/bin/sh", "-c", shellCmd);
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
