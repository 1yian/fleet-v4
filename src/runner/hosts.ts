import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv, ExecutionError, Result, ShellExecOptions, ShellExecResult } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { HostConfig } from "../config/schema.ts";
import { expandHome } from "../config/store.ts";
import { GH_SHIM_SCRIPT, GIT_SHIM_SCRIPT } from "./sandbox.ts";

export interface HostCommandResult { readonly ok: boolean; readonly exitCode: number; readonly stdout: string; readonly stderr: string; readonly durationMs: number; }
export interface HostToolPresence { readonly git: string | null; readonly bun: string | null; readonly node: string | null; readonly gh: string | null; readonly sandboxTool: string | null; }
export interface HostProbeResult {
  readonly hostId: string; readonly label: string; readonly sshTarget: string | null; readonly reachable: boolean;
  readonly latencyMs: number; readonly hostname: string; readonly platform: string; readonly arch: string;
  readonly cpus: number; readonly memoryGb: number; readonly diskFree: string; readonly tools: HostToolPresence;
  readonly fleetHomeExists: boolean; readonly shimsInstalled: boolean; readonly error?: string; readonly probedAt: number;
}
export interface DiscoveredPeer {
  readonly id: string; readonly label: string; readonly sshTarget: string; readonly source: "tailscale" | "ssh_config";
  readonly os: string; readonly online: boolean; readonly ip: string | null; readonly alreadyConfigured: boolean;
}
export interface DiscoveredRepo {
  readonly id: string; readonly name: string; readonly path: string; readonly hostId: string; readonly baseBranch: string;
  readonly suggestedVerifyCommands: readonly string[]; readonly suggestedCowPaths: readonly string[];
  readonly remoteUrl: string | null; readonly dirty: boolean;
}
export interface RepoInspectionResult {
  readonly exists: boolean; readonly isGitRepo: boolean; readonly hostId: string; readonly resolvedPath: string;
  readonly baseBranch: string; readonly currentBranch: string; readonly remoteUrl: string | null; readonly dirty: boolean;
  readonly suggestedVerifyCommands: readonly string[]; readonly suggestedCowPaths: readonly string[]; readonly error?: string;
}

const SSH_ARGS = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "ServerAliveInterval=15", "-o", "StrictHostKeyChecking=accept-new"];
export const shellQuote = (v: string): string => `'${v.replaceAll("'", "'\"'\"'")}'`;
export const resolveRemotePathExpr = (p: string): string => p === "~" ? '"$HOME"' : p.startsWith("~/") ? `"$HOME"/${shellQuote(p.slice(2))}` : shellQuote(p);

function buildRemoteScript(command: string, opts?: { readonly cwd?: string; readonly env?: Record<string, string> }): string {
  const parts = ['export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"'];
  for (const [k, v] of Object.entries(opts?.env ?? {})) if (/^[A-Za-z_][A-Za-z0-9_]*$/u.test(k)) parts.push(`export ${k}=${shellQuote(v)}`);
  if (opts?.cwd) parts.push(`cd ${resolveRemotePathExpr(opts.cwd)}`);
  return [...parts, command].join(" && ");
}

export async function runOnHost(host: HostConfig | undefined, command: string, opts?: { readonly cwd?: string; readonly env?: Record<string, string>; readonly timeoutMs?: number }): Promise<HostCommandResult> {
  const started = Date.now();
  const proc = host?.sshTarget
    ? Bun.spawn(["ssh", ...SSH_ARGS, host.sshTarget, "/bin/sh", "-lc", buildRemoteScript(command, opts)], { stdout: "pipe", stderr: "pipe" })
    : Bun.spawn(["/bin/sh", "-c", command], { cwd: opts?.cwd ? expandHome(opts.cwd) : process.cwd(), env: { ...process.env, ...opts?.env }, stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => { try { proc.kill("SIGKILL"); } catch {} }, opts?.timeoutMs ?? 60_000);
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  return { ok: exitCode === 0, exitCode, stdout, stderr, durationMs: Date.now() - started };
}

export function runOnHostSync(host: HostConfig | undefined, command: string, opts?: { readonly cwd?: string; readonly env?: Record<string, string> }): HostCommandResult {
  const started = Date.now();
  const res = host?.sshTarget
    ? Bun.spawnSync(["ssh", ...SSH_ARGS, host.sshTarget, "/bin/sh", "-lc", buildRemoteScript(command, opts)])
    : Bun.spawnSync(["/bin/sh", "-c", command], { cwd: opts?.cwd ? expandHome(opts.cwd) : process.cwd(), env: { ...process.env, ...opts?.env } });
  return { ok: res.exitCode === 0, exitCode: res.exitCode, stdout: res.stdout.toString(), stderr: res.stderr.toString(), durationMs: Date.now() - started };
}

export function parseKeyValues(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const idx = line.indexOf("=");
    if (idx > 0) out[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return out;
}

export async function probeHost(host: HostConfig): Promise<HostProbeResult> {
  const fh = resolveRemotePathExpr(host.fleetHome || "~/.fleet-v4");
  const cmd = [
    'echo "HOST=$(hostname -s 2>/dev/null || hostname)"', 'echo "OS=$(uname -s | tr A-Z a-z)"', 'echo "ARCH=$(uname -m)"',
    'echo "CPUS=$(sysctl -n hw.ncpu 2>/dev/null || nproc 2>/dev/null || echo 1)"',
    'echo "MEM_BYTES=$(sysctl -n hw.memsize 2>/dev/null || awk \'/MemTotal/{print $2*1024}\' /proc/meminfo 2>/dev/null || echo 0)"',
    'echo "DISK=$(df -h "$HOME" 2>/dev/null | awk \'NR==2{print $4}\')"',
    'echo "GIT=$(command -v git 2>/dev/null || true)"', 'echo "BUN=$(command -v bun 2>/dev/null || true)"',
    'echo "NODE=$(command -v node 2>/dev/null || true)"', 'echo "GH=$(command -v gh 2>/dev/null || true)"',
    'if [ -x /usr/bin/sandbox-exec ]; then echo "SANDBOX=sandbox-exec"; elif command -v bwrap >/dev/null 2>&1; then echo "SANDBOX=bwrap"; else echo "SANDBOX="; fi',
    `[ -d ${fh} ] && echo "FLEET_HOME=1" || echo "FLEET_HOME=0"`,
    `[ -x ${fh}/shims/git ] && [ -x ${fh}/shims/gh ] && echo "SHIMS=1" || echo "SHIMS=0"`,
  ].join("; ");

  const res = await runOnHost(host, cmd, { timeoutMs: 12_000 });
  if (!res.ok) {
    return {
      hostId: host.id, label: host.label, sshTarget: host.sshTarget, reachable: false, latencyMs: res.durationMs,
      hostname: host.id, platform: "unknown", arch: "unknown", cpus: 0, memoryGb: 0, diskFree: "unknown",
      tools: { git: null, bun: null, node: null, gh: null, sandboxTool: null }, fleetHomeExists: false, shimsInstalled: false,
      error: (res.stderr || res.stdout || `SSH exited with code ${res.exitCode}`).trim().slice(0, 400), probedAt: Date.now(),
    };
  }
  const kv = parseKeyValues(res.stdout);
  const mem = Number(kv["MEM_BYTES"] || "0");
  return {
    hostId: host.id, label: host.label, sshTarget: host.sshTarget, reachable: true, latencyMs: res.durationMs,
    hostname: kv["HOST"] || host.id, platform: kv["OS"] || "unknown", arch: kv["ARCH"] || "unknown",
    cpus: Math.max(1, Number(kv["CPUS"] || "1") || 1), memoryGb: mem > 0 ? Math.round(mem / 1024 ** 3) : 0,
    diskFree: kv["DISK"] || "unknown",
    tools: { git: kv["GIT"] || null, bun: kv["BUN"] || null, node: kv["NODE"] || null, gh: kv["GH"] || null, sandboxTool: kv["SANDBOX"] || null },
    fleetHomeExists: kv["FLEET_HOME"] === "1", shimsInstalled: kv["SHIMS"] === "1", probedAt: Date.now(),
  };
}

export async function bootstrapRemoteHost(host: HostConfig): Promise<HostProbeResult> {
  if (!host.sshTarget) return probeHost(host);
  const script = [
    `FLEET_DIR=${resolveRemotePathExpr(host.fleetHome || "~/.fleet-v4")}`,
    'mkdir -p "$FLEET_DIR/workspaces" "$FLEET_DIR/shims"',
    `cat > "$FLEET_DIR/shims/gh" << 'FLEET_SHIM_EOF'\n${GH_SHIM_SCRIPT}FLEET_SHIM_EOF`,
    `cat > "$FLEET_DIR/shims/git" << 'FLEET_SHIM_EOF'\n${GIT_SHIM_SCRIPT}FLEET_SHIM_EOF`,
    'chmod 755 "$FLEET_DIR/shims/gh" "$FLEET_DIR/shims/git"',
  ].join("\n");
  const res = await runOnHost(host, script, { timeoutMs: 20_000 });
  const probed = await probeHost(host);
  return res.ok ? probed : { ...probed, error: (res.stderr || res.stdout || "Remote bootstrap failed").trim().slice(0, 400) };
}

function readTailscaleStatus(): { Self?: { HostName?: string; TailscaleIPs?: string[] }; Peer?: Record<string, { HostName?: string; OS?: string; Online?: boolean; TailscaleIPs?: string[] }> } | null {
  const res = Bun.spawnSync(["tailscale", "status", "--json"]);
  if (res.exitCode !== 0) return null;
  try { return JSON.parse(res.stdout.toString()); } catch { return null; }
}

export function getLocalTailscaleInfo(): { readonly hostname: string | null; readonly ip: string | null } {
  const ts = readTailscaleStatus();
  return { hostname: ts?.Self?.HostName ?? null, ip: ts?.Self?.TailscaleIPs?.[0] ?? null };
}

export function discoverNetworkPeers(configuredHosts: readonly HostConfig[]): DiscoveredPeer[] {
  const peers = new Map<string, DiscoveredPeer>();
  const cfgTargets = new Set(configuredHosts.map((h) => (h.sshTarget ?? h.id).toLowerCase()));
  const cfgIds = new Set(configuredHosts.map((h) => h.id.toLowerCase()));
  for (const p of Object.values(readTailscaleStatus()?.Peer ?? {})) {
    const name = (p.HostName ?? "").trim();
    const os = (p.OS ?? "unknown").toLowerCase();
    if (!name || os === "ios" || os === "android") continue;
    const id = name.toLowerCase().replaceAll(/[^a-z0-9_.-]/gu, "-");
    const ip = p.TailscaleIPs?.[0] ?? null;
    peers.set(id, { id, label: name, sshTarget: name, source: "tailscale", os, online: Boolean(p.Online), ip, alreadyConfigured: cfgIds.has(id) || cfgTargets.has(name.toLowerCase()) || Boolean(ip && cfgTargets.has(ip)) });
  }
  const sshPath = join(homedir(), ".ssh", "config");
  if (existsSync(sshPath)) {
    for (const line of readFileSync(sshPath, "utf8").split("\n")) {
      for (const token of /^\s*Host\s+(.+)$/iu.exec(line)?.[1]?.trim().split(/\s+/u) ?? []) {
        if (!token || token.includes("*") || token.includes("?")) continue;
        const id = token.toLowerCase().replaceAll(/[^a-z0-9_.-]/gu, "-");
        if (!peers.has(id)) peers.set(id, { id, label: token, sshTarget: token, source: "ssh_config", os: "ssh", online: true, ip: null, alreadyConfigured: cfgIds.has(id) || cfgTargets.has(token.toLowerCase()) });
      }
    }
  }
  return [...peers.values()].sort((a, b) => Number(b.online) - Number(a.online) || a.id.localeCompare(b.id));
}

export async function inspectRepoOnHost(host: HostConfig, rawPath: string): Promise<RepoInspectionResult> {
  const script = [
    `P=${resolveRemotePathExpr(rawPath)}`, '[ ! -d "$P" ] && { echo "EXISTS=0"; exit 0; }', 'echo "EXISTS=1"; echo "RESOLVED=$(cd "$P" && pwd)"',
    'git -C "$P" rev-parse --is-inside-work-tree >/dev/null 2>&1 || { echo "IS_GIT=0"; exit 0; }', 'echo "IS_GIT=1"',
    'CUR=$(git -C "$P" rev-parse --abbrev-ref HEAD 2>/dev/null || echo main)',
    'BASE=$(git -C "$P" symbolic-ref refs/remotes/origin/HEAD 2>/dev/null | sed "s@^refs/remotes/origin/@@" || true)',
    'if [ -z "$BASE" ]; then if git -C "$P" show-ref --verify --quiet refs/heads/main; then BASE=main; elif git -C "$P" show-ref --verify --quiet refs/heads/master; then BASE=master; else BASE="$CUR"; fi; fi',
    'echo "CUR=$CUR"; echo "BASE=$BASE"; echo "REMOTE=$(git -C "$P" remote get-url origin 2>/dev/null || true)"',
    '[ -n "$(git -C "$P" status --porcelain 2>/dev/null)" ] && echo "DIRTY=1" || echo "DIRTY=0"',
    '[ -f "$P/package.json" ] && echo "HAS_PKG=1"; ([ -f "$P/bun.lock" ] || [ -f "$P/bun.lockb" ]) && echo "HAS_BUN=1"; [ -f "$P/pnpm-lock.yaml" ] && echo "HAS_PNPM=1"',
    '[ -f "$P/Cargo.toml" ] && echo "HAS_CARGO=1"; [ -f "$P/pyproject.toml" ] && echo "HAS_PY=1"; [ -f "$P/go.mod" ] && echo "HAS_GO=1"; [ -f "$P/tsconfig.json" ] && echo "HAS_TSC=1"',
    'if [ -f "$P/package.json" ]; then grep -q \'"test"\' "$P/package.json" && echo "PKG_TEST=1" || true; grep -q \'"lint"\' "$P/package.json" && echo "PKG_LINT=1" || true; fi',
  ].join("; ");
  const res = await runOnHost(host, script, { timeoutMs: 15_000 });
  if (!res.ok) return { exists: false, isGitRepo: false, hostId: host.id, resolvedPath: rawPath, baseBranch: "main", currentBranch: "main", remoteUrl: null, dirty: false, suggestedVerifyCommands: [], suggestedCowPaths: [], error: (res.stderr || res.stdout || "Inspection failed").trim().slice(0, 300) };
  const kv = parseKeyValues(res.stdout);
  const verify: string[] = [];
  const cow: string[] = [];
  if (kv["HAS_PKG"] === "1") {
    cow.push("node_modules");
    const pm = kv["HAS_BUN"] === "1" ? "bun" : kv["HAS_PNPM"] === "1" ? "pnpm" : "npm";
    if (kv["HAS_TSC"] === "1") verify.push(pm === "bun" ? "bunx tsc --noEmit" : `${pm} exec tsc --noEmit`);
    if (kv["PKG_LINT"] === "1") verify.push(`${pm} run lint`);
    if (kv["PKG_TEST"] === "1") verify.push(pm === "bun" ? "bun test" : `${pm} test`);
  }
  if (kv["HAS_CARGO"] === "1") { cow.push("target"); verify.push("cargo test"); }
  if (kv["HAS_PY"] === "1") { cow.push(".venv"); verify.push("pytest"); }
  if (kv["HAS_GO"] === "1") verify.push("go test ./...");
  return { exists: kv["EXISTS"] === "1", isGitRepo: kv["IS_GIT"] === "1", hostId: host.id, resolvedPath: kv["RESOLVED"] || rawPath, baseBranch: kv["BASE"] || "main", currentBranch: kv["CUR"] || "main", remoteUrl: kv["REMOTE"] || null, dirty: kv["DIRTY"] === "1", suggestedVerifyCommands: verify, suggestedCowPaths: cow.length ? cow : ["node_modules", ".venv", "target"] };
}

export async function discoverGitReposOnHost(host: HostConfig, searchRoots?: readonly string[]): Promise<DiscoveredRepo[]> {
  const roots = (searchRoots?.length ? searchRoots : ["~/Projects", "~/code", "~/src", "~/dev"]).map(resolveRemotePathExpr).join(" ");
  const script = `for root in ${roots}; do [ -d "$root" ] || continue; for dir in "$root"/* "$root"/*/*; do [ -d "$dir/.git" ] || continue; base=$(git -C "$dir" symbolic-ref refs/remotes/origin/HEAD 2>/dev/null | sed "s@^refs/remotes/origin/@@" || true); if [ -z "$base" ]; then if git -C "$dir" show-ref --verify --quiet refs/heads/main; then base=main; elif git -C "$dir" show-ref --verify --quiet refs/heads/master; then base=master; else base=$(git -C "$dir" rev-parse --abbrev-ref HEAD 2>/dev/null || echo main); fi; fi; rem=$(git -C "$dir" remote get-url origin 2>/dev/null || true); dirty=0; [ -n "$(git -C "$dir" status --porcelain 2>/dev/null)" ] && dirty=1; kind=""; [ -f "$dir/package.json" ] && kind="\${kind}pkg,"; ([ -f "$dir/bun.lock" ] || [ -f "$dir/bun.lockb" ]) && kind="\${kind}bun,"; [ -f "$dir/Cargo.toml" ] && kind="\${kind}cargo,"; [ -f "$dir/pyproject.toml" ] && kind="\${kind}py,"; [ -f "$dir/go.mod" ] && kind="\${kind}go,"; echo "$dir|$base|$dirty|$kind|$rem"; done; done | head -n 40`;
  const res = await runOnHost(host, script, { timeoutMs: 20_000 });
  if (!res.ok) return [];
  const seen = new Set<string>();
  return res.stdout.split("\n").map((l) => l.trim()).filter(Boolean).flatMap((line) => {
    const [repoPath, baseBranch, dirtyFlag, kinds, remoteUrl] = line.split("|");
    if (!repoPath || seen.has(repoPath)) return [];
    seen.add(repoPath);
    const name = repoPath.split("/").filter(Boolean).pop() ?? "repo";
    const ks = new Set((kinds ?? "").split(",").filter(Boolean));
    const cow = [...(ks.has("pkg") ? ["node_modules"] : []), ...(ks.has("cargo") ? ["target"] : []), ...(ks.has("py") ? [".venv"] : [])];
    const verify = [...(ks.has("pkg") ? [ks.has("bun") ? "bun test" : "npm test"] : []), ...(ks.has("cargo") ? ["cargo test"] : []), ...(ks.has("py") ? ["pytest"] : []), ...(ks.has("go") ? ["go test ./..."] : [])];
    return [{ id: name.toLowerCase().replaceAll(/[^a-z0-9_-]/gu, "-"), name, path: repoPath, hostId: host.id, baseBranch: baseBranch || "main", suggestedVerifyCommands: verify, suggestedCowPaths: cow.length ? cow : ["node_modules", ".venv", "target"], remoteUrl: remoteUrl || null, dirty: dirtyFlag === "1" }];
  });
}

export function createRemoteWorkerExecutionEnv(opts: { readonly host: HostConfig; readonly worktreePath: string; readonly baseBranch: string; readonly extraEnv?: Record<string, string> }): ExecutionEnv {
  const shimsDirExpr = `${resolveRemotePathExpr(opts.host.fleetHome || "~/.fleet-v4")}/shims`;
  const exec = async (command: string | readonly string[], options: ShellExecOptions | undefined, context: Context): Promise<Result<ShellExecResult, ExecutionError>> => {
    const cmdText = typeof command === "string" ? command : command.map(shellQuote).join(" ");
    const res = await runOnHost(opts.host, `export PATH=${shimsDirExpr}:"$PATH"; ${cmdText}`, { cwd: options?.cwd ?? opts.worktreePath, env: { FLEET_BASE_BRANCH: opts.baseBranch, ...opts.extraEnv, ...options?.env }, timeoutMs: options?.timeout ?? 120_000 });
    if (res.stdout) options?.onOutput?.(res.stdout, context, { stream: "stdout" });
    if (res.stderr) options?.onOutput?.(res.stderr, context, { stream: "stderr" });
    return { ok: true, value: { exitCode: res.exitCode } };
  };
  return new Proxy(new NodeExecutionEnv({ cwd: process.cwd() }), {
    get: (target, prop, receiver) => (prop === "exec" ? exec : prop === "cwd" ? opts.worktreePath : Reflect.get(target, prop, receiver)),
  });
}
