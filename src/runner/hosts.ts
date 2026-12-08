import { existsSync, readFileSync } from "node:fs";
import { cpus, homedir, hostname, platform, totalmem } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv, ExecutionError, Result, ShellExecOptions, ShellExecResult } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { HostConfig } from "../config/schema.ts";
import { expandHome } from "../config/store.ts";

export interface HostCommandResult {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
}

export interface HostToolPresence {
  readonly git: string | null;
  readonly bun: string | null;
  readonly node: string | null;
  readonly gh: string | null;
  readonly sandboxTool: string | null;
}

export interface HostProbeResult {
  readonly hostId: string;
  readonly label: string;
  readonly sshTarget: string | null;
  readonly reachable: boolean;
  readonly latencyMs: number;
  readonly hostname: string;
  readonly platform: string;
  readonly arch: string;
  readonly cpus: number;
  readonly memoryGb: number;
  readonly diskFree: string;
  readonly tools: HostToolPresence;
  readonly fleetHomeExists: boolean;
  readonly shimsInstalled: boolean;
  readonly error?: string;
  readonly probedAt: number;
}

export interface DiscoveredPeer {
  readonly id: string;
  readonly label: string;
  readonly sshTarget: string;
  readonly source: "tailscale" | "ssh_config";
  readonly os: string;
  readonly online: boolean;
  readonly ip: string | null;
  readonly alreadyConfigured: boolean;
}

export interface DiscoveredRepo {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly hostId: string;
  readonly baseBranch: string;
  readonly suggestedVerifyCommands: readonly string[];
  readonly suggestedCowPaths: readonly string[];
  readonly remoteUrl: string | null;
  readonly dirty: boolean;
}

export interface RepoInspectionResult {
  readonly exists: boolean;
  readonly isGitRepo: boolean;
  readonly hostId: string;
  readonly resolvedPath: string;
  readonly baseBranch: string;
  readonly currentBranch: string;
  readonly remoteUrl: string | null;
  readonly dirty: boolean;
  readonly suggestedVerifyCommands: readonly string[];
  readonly suggestedCowPaths: readonly string[];
  readonly error?: string;
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\"'\"'")}'`;
}

export function resolveRemotePathExpr(rawPath: string): string {
  if (rawPath === "~") return '"$HOME"';
  if (rawPath.startsWith("~/")) return `"$HOME"/${shellQuote(rawPath.slice(2))}`;
  return shellQuote(rawPath);
}

const SSH_BASE_ARGS = [
  "-o",
  "BatchMode=yes",
  "-o",
  "ConnectTimeout=8",
  "-o",
  "ServerAliveInterval=15",
  "-o",
  "StrictHostKeyChecking=accept-new",
];

function buildRemoteShellScript(command: string, opts?: { readonly cwd?: string; readonly env?: Record<string, string> }): string {
  const parts: string[] = [
    'export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"',
  ];
  if (opts?.env) {
    for (const [k, v] of Object.entries(opts.env)) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/u.test(k)) {
        parts.push(`export ${k}=${shellQuote(v)}`);
      }
    }
  }
  if (opts?.cwd) {
    parts.push(`cd ${resolveRemotePathExpr(opts.cwd)}`);
  }
  parts.push(command);
  return parts.join(" && ");
}

export async function runOnHost(
  host: HostConfig | undefined,
  command: string,
  opts?: {
    readonly cwd?: string;
    readonly env?: Record<string, string>;
    readonly timeoutMs?: number;
  },
): Promise<HostCommandResult> {
  const started = Date.now();
  const timeoutMs = opts?.timeoutMs ?? 60_000;

  if (!host?.sshTarget) {
    const cwd = opts?.cwd ? expandHome(opts.cwd) : process.cwd();
    const proc = Bun.spawn(["/bin/sh", "-c", command], {
      cwd,
      env: { ...process.env, ...opts?.env },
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
    return {
      ok: exitCode === 0,
      exitCode,
      stdout,
      stderr,
      durationMs: Date.now() - started,
    };
  }

  const remoteScript = buildRemoteShellScript(command, opts);
  const proc = Bun.spawn(["ssh", ...SSH_BASE_ARGS, host.sshTarget, "/bin/sh", "-lc", remoteScript], {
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
  return {
    ok: exitCode === 0,
    exitCode,
    stdout,
    stderr,
    durationMs: Date.now() - started,
  };
}

export function runOnHostSync(
  host: HostConfig,
  command: string,
  opts?: { readonly cwd?: string; readonly env?: Record<string, string> },
): HostCommandResult {
  const started = Date.now();
  if (!host.sshTarget) {
    const cwd = opts?.cwd ? expandHome(opts.cwd) : process.cwd();
    const res = Bun.spawnSync(["/bin/sh", "-c", command], {
      cwd,
      env: { ...process.env, ...opts?.env },
    });
    return {
      ok: res.exitCode === 0,
      exitCode: res.exitCode,
      stdout: res.stdout.toString(),
      stderr: res.stderr.toString(),
      durationMs: Date.now() - started,
    };
  }
  const remoteScript = buildRemoteShellScript(command, opts);
  const res = Bun.spawnSync(["ssh", ...SSH_BASE_ARGS, host.sshTarget, "/bin/sh", "-lc", remoteScript]);
  return {
    ok: res.exitCode === 0,
    exitCode: res.exitCode,
    stdout: res.stdout.toString(),
    stderr: res.stderr.toString(),
    durationMs: Date.now() - started,
  };
}

function parseKeyValues(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const idx = line.indexOf("=");
    if (idx > 0) {
      out[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
  }
  return out;
}

export async function probeHost(host: HostConfig): Promise<HostProbeResult> {
  const started = Date.now();
  const fleetHomeExpr = resolveRemotePathExpr(host.fleetHome || "~/.fleet-v4");

  if (!host.sshTarget) {
    const homeDir = expandHome(host.fleetHome || "~/.fleet-v4");
    const which = (bin: string) => {
      const r = Bun.spawnSync(["which", bin]);
      return r.exitCode === 0 ? r.stdout.toString().trim() : null;
    };
    const dfRes = Bun.spawnSync(["df", "-h", homeDir]);
    const dfLine = dfRes.stdout.toString().trim().split("\n")[1] ?? "";
    const diskFree = dfLine.split(/\s+/u)[3] ?? "unknown";
    const osName = platform();
    const sandboxTool =
      osName === "darwin"
        ? existsSync("/usr/bin/sandbox-exec")
          ? "sandbox-exec"
          : null
        : which("bwrap")
          ? "bwrap"
          : null;
    return {
      hostId: host.id,
      label: host.label,
      sshTarget: null,
      reachable: true,
      latencyMs: Date.now() - started,
      hostname: hostname().split(".")[0] || host.id,
      platform: osName,
      arch: process.arch,
      cpus: cpus().length,
      memoryGb: Math.round(totalmem() / (1024 * 1024 * 1024)),
      diskFree,
      tools: {
        git: which("git"),
        bun: which("bun"),
        node: which("node"),
        gh: which("gh"),
        sandboxTool,
      },
      fleetHomeExists: existsSync(homeDir),
      shimsInstalled: existsSync(join(homeDir, "shims", "git")) && existsSync(join(homeDir, "shims", "gh")),
      probedAt: Date.now(),
    };
  }

  const probeCmd = [
    'echo "HOST=$(hostname -s 2>/dev/null || hostname)"',
    'echo "OS=$(uname -s | tr A-Z a-z)"',
    'echo "ARCH=$(uname -m)"',
    'echo "CPUS=$(sysctl -n hw.ncpu 2>/dev/null || nproc 2>/dev/null || echo 1)"',
    'echo "MEM_BYTES=$(sysctl -n hw.memsize 2>/dev/null || awk \'/MemTotal/{print $2*1024}\' /proc/meminfo 2>/dev/null || echo 0)"',
    'echo "DISK=$(df -h "$HOME" 2>/dev/null | awk \'NR==2{print $4}\')"',
    'echo "GIT=$(command -v git 2>/dev/null || true)"',
    'echo "BUN=$(command -v bun 2>/dev/null || true)"',
    'echo "NODE=$(command -v node 2>/dev/null || true)"',
    'echo "GH=$(command -v gh 2>/dev/null || true)"',
    'if [ -x /usr/bin/sandbox-exec ]; then echo "SANDBOX=sandbox-exec"; elif command -v bwrap >/dev/null 2>&1; then echo "SANDBOX=bwrap"; else echo "SANDBOX="; fi',
    `if [ -d ${fleetHomeExpr} ]; then echo "FLEET_HOME=1"; else echo "FLEET_HOME=0"; fi`,
    `if [ -x ${fleetHomeExpr}/shims/git ] && [ -x ${fleetHomeExpr}/shims/gh ]; then echo "SHIMS=1"; else echo "SHIMS=0"; fi`,
  ].join("; ");

  const res = await runOnHost(host, probeCmd, { timeoutMs: 12_000 });
  if (!res.ok) {
    return {
      hostId: host.id,
      label: host.label,
      sshTarget: host.sshTarget,
      reachable: false,
      latencyMs: res.durationMs,
      hostname: host.id,
      platform: "unknown",
      arch: "unknown",
      cpus: 0,
      memoryGb: 0,
      diskFree: "unknown",
      tools: { git: null, bun: null, node: null, gh: null, sandboxTool: null },
      fleetHomeExists: false,
      shimsInstalled: false,
      error: (res.stderr || res.stdout || `SSH exited with code ${res.exitCode}`).trim().slice(0, 400),
      probedAt: Date.now(),
    };
  }

  const kv = parseKeyValues(res.stdout);
  const memBytes = Number(kv["MEM_BYTES"] || "0");
  return {
    hostId: host.id,
    label: host.label,
    sshTarget: host.sshTarget,
    reachable: true,
    latencyMs: res.durationMs,
    hostname: kv["HOST"] || host.id,
    platform: kv["OS"] || "unknown",
    arch: kv["ARCH"] || "unknown",
    cpus: Math.max(1, Number(kv["CPUS"] || "1") || 1),
    memoryGb: memBytes > 0 ? Math.round(memBytes / (1024 * 1024 * 1024)) : 0,
    diskFree: kv["DISK"] || "unknown",
    tools: {
      git: kv["GIT"] || null,
      bun: kv["BUN"] || null,
      node: kv["NODE"] || null,
      gh: kv["GH"] || null,
      sandboxTool: kv["SANDBOX"] || null,
    },
    fleetHomeExists: kv["FLEET_HOME"] === "1",
    shimsInstalled: kv["SHIMS"] === "1",
    probedAt: Date.now(),
  };
}

export async function bootstrapRemoteHost(host: HostConfig): Promise<HostProbeResult> {
  if (!host.sshTarget) {
    return probeHost(host);
  }
  const homeExpr = resolveRemotePathExpr(host.fleetHome || "~/.fleet-v4");
  const script = [
    `FLEET_DIR=${homeExpr}`,
    'mkdir -p "$FLEET_DIR/workspaces" "$FLEET_DIR/shims"',
    'cat > "$FLEET_DIR/shims/gh" << \'FLEET_SHIM_EOF\'',
    "#!/bin/sh",
    'SHIMS_DIR="$(cd "$(dirname "$0")" && pwd)"',
    'REAL_GH=""',
    'OLD_IFS="$IFS"; IFS=":"',
    'for d in $PATH; do if [ "$d" != "$SHIMS_DIR" ] && [ -x "$d/gh" ]; then REAL_GH="$d/gh"; break; fi; done',
    'IFS="$OLD_IFS"',
    'if [ -z "$REAL_GH" ]; then echo "gh not found in PATH" >&2; exit 127; fi',
    'if [ "$1" = "pr" ] && [ "$2" = "merge" ]; then echo "Blocked by Fleet merge_policy: use Fleet merge gate instead of gh pr merge." >&2; exit 1; fi',
    'case "$*" in *"/pulls/"*"/merge"*) echo "Blocked by Fleet merge_policy: direct GitHub merge API calls are disabled for agents." >&2; exit 1 ;; esac',
    'exec "$REAL_GH" "$@"',
    "FLEET_SHIM_EOF",
    'cat > "$FLEET_DIR/shims/git" << \'FLEET_SHIM_EOF\'',
    "#!/bin/sh",
    'SHIMS_DIR="$(cd "$(dirname "$0")" && pwd)"',
    'REAL_GIT=""',
    'OLD_IFS="$IFS"; IFS=":"',
    'for d in $PATH; do if [ "$d" != "$SHIMS_DIR" ] && [ -x "$d/git" ]; then REAL_GIT="$d/git"; break; fi; done',
    'IFS="$OLD_IFS"',
    'if [ -z "$REAL_GIT" ]; then echo "git not found in PATH" >&2; exit 127; fi',
    'BASE_BRANCH="${FLEET_BASE_BRANCH:-main}"',
    'if [ "$1" = "push" ]; then for arg in "$@"; do case "$arg" in main|master|"$BASE_BRANCH"|*:main|*:master|*:"$BASE_BRANCH"|refs/heads/main|refs/heads/master|refs/heads/"$BASE_BRANCH"|*:refs/heads/main|*:refs/heads/master|*:refs/heads/"$BASE_BRANCH") echo "Blocked by Fleet merge_policy: direct push to protected branch is disabled for agents." >&2; exit 1 ;; esac; done; fi',
    'exec "$REAL_GIT" "$@"',
    "FLEET_SHIM_EOF",
    'chmod 755 "$FLEET_DIR/shims/gh" "$FLEET_DIR/shims/git"',
  ].join("\n");

  const res = await runOnHost(host, script, { timeoutMs: 20_000 });
  if (!res.ok) {
    const probed = await probeHost(host);
    return {
      ...probed,
      error: (res.stderr || res.stdout || "Remote bootstrap failed").trim().slice(0, 400),
    };
  }
  return probeHost(host);
}

export function getLocalTailscaleInfo(): { readonly hostname: string | null; readonly ip: string | null } {
  const res = Bun.spawnSync(["tailscale", "status", "--json"]);
  if (res.exitCode !== 0) return { hostname: null, ip: null };
  try {
    const parsed = JSON.parse(res.stdout.toString()) as {
      Self?: { HostName?: string; TailscaleIPs?: string[] };
    };
    return {
      hostname: parsed.Self?.HostName ?? null,
      ip: parsed.Self?.TailscaleIPs?.[0] ?? null,
    };
  } catch {
    return { hostname: null, ip: null };
  }
}

export function discoverNetworkPeers(configuredHosts: readonly HostConfig[]): DiscoveredPeer[] {
  const peers = new Map<string, DiscoveredPeer>();
  const configuredTargets = new Set(configuredHosts.map((h) => h.sshTarget?.toLowerCase() ?? h.id.toLowerCase()));
  const configuredIds = new Set(configuredHosts.map((h) => h.id.toLowerCase()));

  const tsRes = Bun.spawnSync(["tailscale", "status", "--json"]);
  if (tsRes.exitCode === 0) {
    try {
      const parsed = JSON.parse(tsRes.stdout.toString()) as {
        Peer?: Record<
          string,
          {
            HostName?: string;
            OS?: string;
            Online?: boolean;
            TailscaleIPs?: string[];
          }
        >;
      };
      for (const peer of Object.values(parsed.Peer ?? {})) {
        const name = (peer.HostName ?? "").trim();
        if (!name) continue;
        const os = (peer.OS ?? "unknown").toLowerCase();
        if (os === "ios" || os === "android") continue;
        const id = name.toLowerCase().replaceAll(/[^a-z0-9_.-]/gu, "-");
        const ip = peer.TailscaleIPs?.[0] ?? null;
        peers.set(id, {
          id,
          label: name,
          sshTarget: name,
          source: "tailscale",
          os,
          online: Boolean(peer.Online),
          ip,
          alreadyConfigured: configuredIds.has(id) || configuredTargets.has(name.toLowerCase()) || (ip ? configuredTargets.has(ip) : false),
        });
      }
    } catch {}
  }

  const sshConfigPath = join(homedir(), ".ssh", "config");
  if (existsSync(sshConfigPath)) {
    try {
      const text = readFileSync(sshConfigPath, "utf8");
      for (const line of text.split("\n")) {
        const m = /^\s*Host\s+(.+)$/iu.exec(line);
        if (!m) continue;
        for (const token of m[1]!.trim().split(/\s+/u)) {
          if (!token || token.includes("*") || token.includes("?")) continue;
          const id = token.toLowerCase().replaceAll(/[^a-z0-9_.-]/gu, "-");
          if (peers.has(id)) continue;
          peers.set(id, {
            id,
            label: token,
            sshTarget: token,
            source: "ssh_config",
            os: "ssh",
            online: true,
            ip: null,
            alreadyConfigured: configuredIds.has(id) || configuredTargets.has(token.toLowerCase()),
          });
        }
      }
    } catch {}
  }

  return [...peers.values()].sort((a, b) => Number(b.online) - Number(a.online) || a.id.localeCompare(b.id));
}

export async function inspectRepoOnHost(host: HostConfig, rawPath: string): Promise<RepoInspectionResult> {
  const pathExpr = resolveRemotePathExpr(rawPath);
  const script = [
    `P=${pathExpr}`,
    'if [ ! -d "$P" ]; then echo "EXISTS=0"; exit 0; fi',
    'echo "EXISTS=1"',
    'echo "RESOLVED=$(cd "$P" && pwd)"',
    'if ! git -C "$P" rev-parse --is-inside-work-tree >/dev/null 2>&1; then echo "IS_GIT=0"; exit 0; fi',
    'echo "IS_GIT=1"',
    'CUR=$(git -C "$P" rev-parse --abbrev-ref HEAD 2>/dev/null || echo main)',
    'BASE=$(git -C "$P" symbolic-ref refs/remotes/origin/HEAD 2>/dev/null | sed "s@^refs/remotes/origin/@@" || true)',
    'if [ -z "$BASE" ]; then if git -C "$P" show-ref --verify --quiet refs/heads/main; then BASE=main; elif git -C "$P" show-ref --verify --quiet refs/heads/master; then BASE=master; else BASE="$CUR"; fi; fi',
    'echo "CUR=$CUR"',
    'echo "BASE=$BASE"',
    'echo "REMOTE=$(git -C "$P" remote get-url origin 2>/dev/null || true)"',
    'if [ -n "$(git -C "$P" status --porcelain 2>/dev/null)" ]; then echo "DIRTY=1"; else echo "DIRTY=0"; fi',
    'if [ -f "$P/package.json" ]; then echo "HAS_PKG=1"; fi',
    'if [ -f "$P/bun.lock" ] || [ -f "$P/bun.lockb" ]; then echo "HAS_BUN=1"; fi',
    'if [ -f "$P/pnpm-lock.yaml" ]; then echo "HAS_PNPM=1"; fi',
    'if [ -f "$P/Cargo.toml" ]; then echo "HAS_CARGO=1"; fi',
    'if [ -f "$P/pyproject.toml" ]; then echo "HAS_PY=1"; fi',
    'if [ -f "$P/go.mod" ]; then echo "HAS_GO=1"; fi',
    'if [ -f "$P/tsconfig.json" ]; then echo "HAS_TSC=1"; fi',
    'if [ -f "$P/package.json" ]; then grep -q \'"test"\' "$P/package.json" && echo "PKG_TEST=1" || true; grep -q \'"lint"\' "$P/package.json" && echo "PKG_LINT=1" || true; fi',
  ].join("; ");

  const res = await runOnHost(host, script, { timeoutMs: 15_000 });
  if (!res.ok) {
    return {
      exists: false,
      isGitRepo: false,
      hostId: host.id,
      resolvedPath: rawPath,
      baseBranch: "main",
      currentBranch: "main",
      remoteUrl: null,
      dirty: false,
      suggestedVerifyCommands: [],
      suggestedCowPaths: [],
      error: (res.stderr || res.stdout || "Inspection failed").trim().slice(0, 300),
    };
  }
  const kv = parseKeyValues(res.stdout);
  const exists = kv["EXISTS"] === "1";
  const isGitRepo = kv["IS_GIT"] === "1";
  const verify: string[] = [];
  const cow: string[] = [];

  if (kv["HAS_PKG"] === "1") {
    cow.push("node_modules");
    const pm = kv["HAS_BUN"] === "1" ? "bun" : kv["HAS_PNPM"] === "1" ? "pnpm" : "npm";
    if (kv["HAS_TSC"] === "1") verify.push(pm === "bun" ? "bunx tsc --noEmit" : `${pm} exec tsc --noEmit`);
    if (kv["PKG_LINT"] === "1") verify.push(`${pm} run lint`);
    if (kv["PKG_TEST"] === "1") verify.push(pm === "bun" ? "bun test" : `${pm} test`);
  }
  if (kv["HAS_CARGO"] === "1") {
    cow.push("target");
    verify.push("cargo test");
  }
  if (kv["HAS_PY"] === "1") {
    cow.push(".venv");
    verify.push("pytest");
  }
  if (kv["HAS_GO"] === "1") {
    verify.push("go test ./...");
  }

  return {
    exists,
    isGitRepo,
    hostId: host.id,
    resolvedPath: kv["RESOLVED"] || rawPath,
    baseBranch: kv["BASE"] || "main",
    currentBranch: kv["CUR"] || "main",
    remoteUrl: kv["REMOTE"] || null,
    dirty: kv["DIRTY"] === "1",
    suggestedVerifyCommands: verify,
    suggestedCowPaths: cow.length > 0 ? cow : ["node_modules", ".venv", "target"],
  };
}

export async function discoverGitReposOnHost(
  host: HostConfig,
  searchRoots?: readonly string[],
): Promise<DiscoveredRepo[]> {
  const roots = searchRoots && searchRoots.length > 0 ? searchRoots : ["~/Projects", "~/code", "~/src", "~/dev"];
  const rootExprs = roots.map(resolveRemotePathExpr).join(" ");
  const script = [
    `for root in ${rootExprs}; do`,
    '  [ -d "$root" ] || continue',
    '  for dir in "$root"/* "$root"/*/*; do',
    '    [ -d "$dir/.git" ] || continue',
    '    base=$(git -C "$dir" symbolic-ref refs/remotes/origin/HEAD 2>/dev/null | sed "s@^refs/remotes/origin/@@" || true)',
    '    if [ -z "$base" ]; then if git -C "$dir" show-ref --verify --quiet refs/heads/main; then base=main; elif git -C "$dir" show-ref --verify --quiet refs/heads/master; then base=master; else base=$(git -C "$dir" rev-parse --abbrev-ref HEAD 2>/dev/null || echo main); fi; fi',
    '    rem=$(git -C "$dir" remote get-url origin 2>/dev/null || true)',
    '    dirty=0; [ -n "$(git -C "$dir" status --porcelain 2>/dev/null)" ] && dirty=1',
    '    kind=""',
    '    [ -f "$dir/package.json" ] && kind="${kind}pkg,"',
    '    ([ -f "$dir/bun.lock" ] || [ -f "$dir/bun.lockb" ]) && kind="${kind}bun,"',
    '    [ -f "$dir/Cargo.toml" ] && kind="${kind}cargo,"',
    '    [ -f "$dir/pyproject.toml" ] && kind="${kind}py,"',
    '    [ -f "$dir/go.mod" ] && kind="${kind}go,"',
    '    echo "$dir|$base|$dirty|$kind|$rem"',
    "  done",
    "done | head -n 40",
  ].join("\n");

  const res = await runOnHost(host, script, { timeoutMs: 20_000 });
  if (!res.ok) return [];

  const seen = new Set<string>();
  const repos: DiscoveredRepo[] = [];
  for (const rawLine of res.stdout.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const [repoPath, baseBranch, dirtyFlag, kinds, remoteUrl] = line.split("|");
    if (!repoPath || seen.has(repoPath)) continue;
    seen.add(repoPath);
    const name = repoPath.split("/").filter(Boolean).pop() ?? "repo";
    const id = name.toLowerCase().replaceAll(/[^a-z0-9_-]/gu, "-");
    const kindSet = new Set((kinds ?? "").split(",").filter(Boolean));
    const cow: string[] = [];
    const verify: string[] = [];
    if (kindSet.has("pkg")) {
      cow.push("node_modules");
      verify.push(kindSet.has("bun") ? "bun test" : "npm test");
    }
    if (kindSet.has("cargo")) {
      cow.push("target");
      verify.push("cargo test");
    }
    if (kindSet.has("py")) {
      cow.push(".venv");
      verify.push("pytest");
    }
    if (kindSet.has("go")) {
      verify.push("go test ./...");
    }
    repos.push({
      id,
      name,
      path: repoPath,
      hostId: host.id,
      baseBranch: baseBranch || "main",
      suggestedVerifyCommands: verify,
      suggestedCowPaths: cow.length > 0 ? cow : ["node_modules", ".venv", "target"],
      remoteUrl: remoteUrl || null,
      dirty: dirtyFlag === "1",
    });
  }
  return repos;
}

export function createRemoteWorkerExecutionEnv(opts: {
  readonly host: HostConfig;
  readonly worktreePath: string;
  readonly baseBranch: string;
  readonly extraEnv?: Record<string, string>;
}): ExecutionEnv {
  const localFallback = new NodeExecutionEnv({ cwd: process.cwd() });
  const shimsDirExpr = `${resolveRemotePathExpr(opts.host.fleetHome || "~/.fleet-v4")}/shims`;

  const exec = async (
    command: string | readonly string[],
    options: ShellExecOptions | undefined,
    context: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>> => {
    const cmdText = typeof command === "string" ? command : command.map(shellQuote).join(" ");
    const cwd = options?.cwd ?? opts.worktreePath;
    const wrappedCmd = `export PATH=${shimsDirExpr}:"$PATH"; ${cmdText}`;
    const res = await runOnHost(opts.host, wrappedCmd, {
      cwd,
      env: {
        FLEET_BASE_BRANCH: opts.baseBranch,
        ...opts.extraEnv,
        ...options?.env,
      },
      timeoutMs: options?.timeout ?? 120_000,
    });
    if (options?.onOutput) {
      if (res.stdout) options.onOutput(res.stdout, context, { stream: "stdout" });
      if (res.stderr) options.onOutput(res.stderr, context, { stream: "stderr" });
    }
    return {
      ok: true,
      value: {
        exitCode: res.exitCode,
      },
    };
  };

  return new Proxy(localFallback, {
    get(target, prop, receiver) {
      if (prop === "exec") return exec;
      if (prop === "cwd") return opts.worktreePath;
      return Reflect.get(target, prop, receiver);
    },
  });
}
