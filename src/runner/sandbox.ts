import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv, ExecutionError, Result, ShellExecOptions, ShellExecResult } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";

function escapeSeatbeltPath(p: string): string {
  return resolve(p).replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

export function ensureMergeGuardShims(shimsDir: string): string {
  mkdirSync(shimsDir, { recursive: true });
  const ghShimPath = join(shimsDir, "gh");
  const gitShimPath = join(shimsDir, "git");

  const ghShim = `#!/bin/sh
REAL_GH=""
OLD_IFS="$IFS"
IFS=":"
for d in $PATH; do
  if [ "$d" != "${shimsDir}" ] && [ -x "$d/gh" ]; then
    REAL_GH="$d/gh"
    break
  fi
done
IFS="$OLD_IFS"
if [ -z "$REAL_GH" ]; then
  echo "gh not found in PATH" >&2
  exit 127
fi
if [ "$1" = "pr" ] && [ "$2" = "merge" ]; then
  echo "Blocked by Fleet merge_policy: use Fleet merge gate instead of gh pr merge." >&2
  exit 1
fi
case "$*" in
  *"/pulls/"*"/merge"*)
    echo "Blocked by Fleet merge_policy: direct GitHub merge API calls are disabled for agents." >&2
    exit 1
    ;;
esac
exec "$REAL_GH" "$@"
`;

  const gitShim = `#!/bin/sh
REAL_GIT=""
OLD_IFS="$IFS"
IFS=":"
for d in $PATH; do
  if [ "$d" != "${shimsDir}" ] && [ -x "$d/git" ]; then
    REAL_GIT="$d/git"
    break
  fi
done
IFS="$OLD_IFS"
if [ -z "$REAL_GIT" ]; then
  echo "git not found in PATH" >&2
  exit 127
fi
BASE_BRANCH="\${FLEET_BASE_BRANCH:-main}"
if [ "$1" = "push" ]; then
  for arg in "$@"; do
    case "$arg" in
      main|master|"$BASE_BRANCH"|*:main|*:master|*:"$BASE_BRANCH"|refs/heads/main|refs/heads/master|refs/heads/"$BASE_BRANCH"|*:refs/heads/main|*:refs/heads/master|*:refs/heads/"$BASE_BRANCH")
        echo "Blocked by Fleet merge_policy: direct push to protected branch '$BASE_BRANCH' is disabled for agents." >&2
        exit 1
        ;;
    esac
  done
fi
exec "$REAL_GIT" "$@"
`;

  writeFileSync(ghShimPath, ghShim, { mode: 0o755 });
  writeFileSync(gitShimPath, gitShim, { mode: 0o755 });
  chmodSync(ghShimPath, 0o755);
  chmodSync(gitShimPath, 0o755);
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
  const escapedBase = baseBranch.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const pushRegex = new RegExp(
    `\\bgit\\s+(?:-C\\s+\\S+\\s+)?push\\b[^;&|]*(?:\\s|:)(?:refs/heads/)?(?:main|master|${escapedBase})(?:\\s|$|;|&|\\|)`,
    "u",
  );
  if (pushRegex.test(normalized)) {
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

export function buildMacSeatbeltProfile(spec: SandboxSpec): string {
  const home = homedir();
  const denyWritePaths = [
    spec.workspacesRoot,
    spec.fleetHome,
    join(home, ".ssh"),
    join(home, ".aws"),
    join(home, ".gnupg"),
    join(home, ".fleet-secrets"),
    join(home, "Documents"),
    join(home, "Downloads"),
    join(home, "Desktop"),
    ...(spec.mainRepoPath ? [spec.mainRepoPath] : []),
  ];
  const denyReadPaths = [
    join(spec.fleetHome, "secrets"),
    join(home, ".fleet-secrets"),
    join(home, ".ssh"),
    join(home, ".aws"),
    join(home, ".gnupg"),
  ];
  const allowWritePaths = [
    spec.worktreePath,
    ...(spec.gitCommonDir ? [spec.gitCommonDir] : []),
  ];

  const lines = ["(version 1)", "(allow default)"];
  for (const p of denyWritePaths) {
    lines.push(`(deny file-write* (subpath "${escapeSeatbeltPath(p)}"))`);
  }
  for (const p of allowWritePaths) {
    lines.push(`(allow file-write* (subpath "${escapeSeatbeltPath(p)}"))`);
  }
  for (const p of denyReadPaths) {
    lines.push(`(deny file-read* (subpath "${escapeSeatbeltPath(p)}"))`);
  }
  return lines.join("\n");
}

export function buildCleanShellEnv(spec: SandboxSpec, extra?: Record<string, string>): NodeJS.ProcessEnv {
  const basePath = process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin";
  const env: NodeJS.ProcessEnv = {
    HOME: homedir(),
    USER: process.env["USER"] ?? "",
    PATH: `${spec.shimsDir}:${basePath}`,
    TERM: "xterm-256color",
    LANG: process.env["LANG"] ?? "en_US.UTF-8",
    TMPDIR: process.env["TMPDIR"] ?? "/tmp",
    FLEET_BASE_BRANCH: spec.baseBranch ?? "main",
    ...extra,
  };
  return env;
}

export function checkSandboxReadiness(): { readonly platform: string; readonly tool: string; readonly available: boolean } {
  const os = platform();
  if (os === "darwin") {
    return { platform: os, tool: "sandbox-exec", available: existsSync("/usr/bin/sandbox-exec") };
  }
  if (os === "linux") {
    const res = Bun.spawnSync(["which", "bwrap"]);
    return { platform: os, tool: "bwrap", available: res.exitCode === 0 };
  }
  return { platform: os, tool: "none", available: false };
}

export function createWorkerExecutionEnv(spec: SandboxSpec, extraEnv?: Record<string, string>): ExecutionEnv {
  ensureMergeGuardShims(spec.shimsDir);
  const cleanEnv = buildCleanShellEnv(spec, extraEnv);
  const base = new NodeExecutionEnv({
    cwd: spec.worktreePath,
    shellEnv: cleanEnv,
  });

  if (!spec.enabled) {
    return base;
  }

  const readiness = checkSandboxReadiness();
  if (!readiness.available) {
    return base;
  }

  const os = platform();
  const profile = os === "darwin" ? buildMacSeatbeltProfile(spec) : null;

  return new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === "exec") {
        return async (
          command: string | readonly string[],
          options: ShellExecOptions | undefined,
          context: Context,
        ): Promise<Result<ShellExecResult, ExecutionError>> => {
          const shellCmd = typeof command === "string" ? command : command.map((a) => `'${a.replaceAll("'", "'\\''")}'`).join(" ");
          if (os === "darwin" && profile) {
            return target.exec(["/usr/bin/sandbox-exec", "-p", profile, "/bin/sh", "-c", shellCmd], options, context);
          }
          if (os === "linux") {
            const home = homedir();
            const bwrapArgs: string[] = [
              "bwrap",
              "--ro-bind",
              "/",
              "/",
              "--dev",
              "/dev",
              "--proc",
              "/proc",
              "--tmpfs",
              "/tmp",
              "--bind",
              spec.worktreePath,
              spec.worktreePath,
            ];
            if (spec.gitCommonDir) {
              bwrapArgs.push("--bind", spec.gitCommonDir, spec.gitCommonDir);
            }
            for (const cache of [join(home, ".cache"), join(home, ".bun"), join(home, ".cargo")]) {
              if (existsSync(cache)) bwrapArgs.push("--bind", cache, cache);
            }
            for (const secretDir of [
              join(spec.fleetHome, "secrets"),
              join(home, ".fleet-secrets"),
              join(home, ".ssh"),
              join(home, ".aws"),
              join(home, ".gnupg"),
            ]) {
              if (existsSync(secretDir)) bwrapArgs.push("--tmpfs", secretDir);
            }
            bwrapArgs.push("--chdir", options?.cwd ?? spec.worktreePath, "/bin/sh", "-c", shellCmd);
            return target.exec(bwrapArgs, options, context);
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
  const res = Bun.spawnSync(["git", "-C", worktreePath, "rev-parse", "--git-common-dir"]);
  if (res.exitCode !== 0) return null;
  const raw = res.stdout.toString().trim();
  if (!raw) return null;
  return resolve(worktreePath, raw);
}

export function safeParentDir(p: string): string {
  return dirname(resolve(p));
}
