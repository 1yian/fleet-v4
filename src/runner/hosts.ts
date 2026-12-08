import { attachmentRoot, lookupAttachment } from "../server/attachments.ts";
import { existsSync, readFileSync } from "node:fs";
import { arch, cpus, homedir, hostname, platform, totalmem, freemem, loadavg } from "node:os";
import { join, posix } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import {
  FileError,
  LineScanner,
  err,
  ok,
  type BinaryReader,
  type ExecutionEnv,
  type ExecutionError,
  type FileInfo,
  type Result,
  type ShellExecOptions,
  type ShellExecResult,
} from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { FLEET_WORKER_SHIM } from "../axi/shims.ts";
import type { HostConfig } from "../config/schema.ts";
import { reviewExec, type ReviewLaunch } from "./reviewSandbox.ts";
import { expandHome } from "../config/store.ts";
import type { Skill } from "../axi/skills.ts";
import { roleShimsDir } from "./sandbox.ts";

export interface HostCommandResult { readonly signalCode?: NodeJS.Signals | number | null; readonly ok: boolean; readonly exitCode: number; readonly stdout: string; readonly stderr: string; readonly durationMs: number; }
export interface HostToolPresence { readonly git: string | null; readonly bun: string | null; readonly node: string | null; readonly gh: string | null; readonly sandboxTool: string | null; }
export interface HostProbeResult {
  readonly hostId: string; readonly label: string; readonly sshTarget: string | null; readonly reachable: boolean;
  readonly latencyMs: number; readonly hostname: string; readonly platform: string; readonly arch: string;
  readonly load?: number; readonly freeMemoryGb?: number; readonly cpus: number; readonly memoryGb: number; readonly diskFree: string; readonly tools: HostToolPresence;
  readonly fleetHomeExists: boolean; readonly shimsInstalled: boolean; readonly error?: string; readonly probedAt: number;
}
export interface DiscoveredPeer {
  readonly id: string; readonly label: string; readonly sshTarget: string; readonly source: "tailscale" | "ssh_config";
  readonly os: string; readonly online: boolean; readonly ip: string | null; readonly alreadyConfigured: boolean;
}
export interface DiscoveredRepo {
  readonly id: string; readonly name: string; readonly path: string; readonly hostId: string; readonly baseBranch: string;
  readonly suggestedCowPaths: readonly string[];
  readonly remoteUrl: string | null; readonly dirty: boolean;
}
export interface RepoInspectionResult {
  readonly exists: boolean; readonly isGitRepo: boolean; readonly hostId: string; readonly resolvedPath: string;
  readonly baseBranch: string; readonly currentBranch: string; readonly remoteUrl: string | null; readonly dirty: boolean;
  readonly suggestedCowPaths: readonly string[]; readonly error?: string;
}

const SSH_ARGS = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "ServerAliveInterval=15", "-o", "StrictHostKeyChecking=accept-new"];
export const shellQuote = (v: string): string => `'${v.replaceAll("'", "'\"'\"'")}'`;
export const resolveRemotePathExpr = (p: string): string => p === "~" ? '"$HOME"' : p.startsWith("~/") ? `"$HOME"/${shellQuote(p.slice(2))}` : shellQuote(p);

function buildRemoteScript(command: string, opts?: { readonly cwd?: string; readonly env?: Record<string, string> }): string {
  const parts = ['export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"'];
  for (const [k, v] of Object.entries(opts?.env ?? {})) if (/^[A-Za-z_][A-Za-z0-9_]*$/u.test(k)) parts.push(`export ${k}=${shellQuote(v)}`);
  if (opts?.cwd) parts.push(`cd ${resolveRemotePathExpr(opts.cwd)}`);
  // Guard the whole (possibly multiline) script: if cd fails, none of its
  // commands should run in the remote login directory.
  return [...parts, `{\n${command}\n}`].join(" && ");
}

// A check is host-side, not a worker: do not source project setup, login profiles,
// shim credentials or secret environments. Bound both pipe buffers and process life.
async function runHostCheck(host: HostConfig | undefined, command: string, timeout: number): Promise<HostCommandResult> {
  const started = Date.now();
  const clean = 'cd "$HOME" && exec env -i HOME="$HOME" PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin" /bin/sh -c ' + shellQuote(command);
  // SSH concatenates its argv into a shell command. Enforce the deadline on the
  // far side too, since disconnecting a client doesn't kill remote descendants.
  const watchdog = 'my ($sec,$cmd)=@ARGV; my $pid=fork(); defined $pid or exit 125; if (!$pid) { POSIX::setsid(); exec "/bin/sh","-c",$cmd; exit 125 } $SIG{ALRM}=sub { kill 9,-$pid; exit 124 }; alarm $sec; waitpid $pid,0; exit (($? & 127) ? 128+($? & 127) : $? >> 8)';
  const argv = host?.sshTarget ? ['ssh', ...SSH_ARGS, host.sshTarget, `exec perl -MPOSIX -e ${shellQuote(watchdog)} ${Math.ceil(timeout/1000)} ${shellQuote(clean)}`] : ['/bin/sh','-c',clean];
  const proc = Bun.spawn(argv,{stdin:'ignore',stdout:'pipe',stderr:'pipe',detached:true});
  let failure = '';
  const abort = (why:string) => { failure=why; try { process.kill(-proc.pid,'SIGKILL'); } catch { proc.kill('SIGKILL'); } };
  const timer=setTimeout(()=>abort('Check timed out'),timeout);
  async function collect(stream:ReadableStream<Uint8Array>) {
    const chunks:Uint8Array[]=[]; let size=0;
    const reader=stream.getReader();
    for (;;) { const {value,done}=await reader.read(); if(done) break; size+=value.length;
      if(size>1024*1024) {abort('Check output exceeds 1 MiB'); await reader.cancel(); break;} chunks.push(value);
    }
    return Buffer.concat(chunks).toString();
  }
  try {
    const [stdout,stderr,code]=await Promise.all([collect(proc.stdout),collect(proc.stderr),proc.exited]);
    return {ok:!failure && code===0,exitCode:failure?-1:code,stdout:failure?'':stdout,stderr:failure||stderr,durationMs:Date.now()-started};
  } finally {clearTimeout(timer);}
}

export async function runOnHost(host: HostConfig | undefined, command: string, opts?: { readonly cwd?: string; readonly env?: Record<string, string>; readonly timeoutMs?: number; readonly isolatedCheck?:boolean }): Promise<HostCommandResult> {
  if(opts?.isolatedCheck) return runHostCheck(host,command,opts.timeoutMs??30000);
  const started = Date.now();
  const proc = host?.sshTarget
    ? Bun.spawn(["ssh", ...SSH_ARGS, host.sshTarget, "/bin/sh", "-s"], { stdin: new Blob([buildRemoteScript(command, opts)]), stdout: "pipe", stderr: "pipe" })
    : Bun.spawn(["/bin/sh", "-c", command], { cwd: opts?.cwd ? expandHome(opts.cwd) : process.cwd(), env: { ...process.env, ...opts?.env }, stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => { try { proc.kill("SIGKILL"); } catch {} }, opts?.timeoutMs ?? 60_000);
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  return { ok: exitCode === 0 && !proc.signalCode, exitCode, signalCode: proc.signalCode, stdout, stderr, durationMs: Date.now() - started };
}

export function runOnHostSync(host: HostConfig | undefined, command: string, opts?: { readonly cwd?: string; readonly env?: Record<string, string> }): HostCommandResult {
  const started = Date.now();
  const res = host?.sshTarget
    ? Bun.spawnSync(["ssh", ...SSH_ARGS, host.sshTarget, "/bin/sh", "-lc", shellQuote(buildRemoteScript(command, opts))])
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
  if (!host.sshTarget) {
    const started = Date.now();
    const fhPath = expandHome(host.fleetHome || "~/.fleet-v4");
    const sandboxTool = existsSync("/usr/bin/sandbox-exec") ? "sandbox-exec" : (Bun.which("bwrap") ? "bwrap" : null);
    return {
      hostId: host.id, label: host.label, sshTarget: null, reachable: true, latencyMs: Math.max(0, Date.now() - started),
      hostname: hostname().split(".")[0] || host.id, platform: platform(), arch: arch(),
      load: loadavg()[0], freeMemoryGb: freemem() / 1024 ** 3, cpus: Math.max(1, cpus().length), memoryGb: Math.round(totalmem() / 1024 ** 3), diskFree: "local",
      tools: { git: Bun.which("git"), bun: Bun.which("bun"), node: Bun.which("node"), gh: Bun.which("gh"), sandboxTool },
      fleetHomeExists: existsSync(fhPath),
      shimsInstalled: existsSync(join(roleShimsDir(join(fhPath, "shims"), "worker"), "fleet-worker")),
      probedAt: Date.now(),
    };
  }
  const fh = resolveRemotePathExpr(host.fleetHome || "~/.fleet-v4");
  const cmd = [
    'echo "HOST=$(hostname -s 2>/dev/null || hostname)"', 'echo "OS=$(uname -s | tr A-Z a-z)"', 'echo "ARCH=$(uname -m)"',
    'echo "CPUS=$(sysctl -n hw.ncpu 2>/dev/null || nproc 2>/dev/null || echo 1)"',
    'echo "LOAD=$(awk \'{print $1}\' /proc/loadavg 2>/dev/null || sysctl -n vm.loadavg | awk \'{print $2}\')"',
    'echo "FREE_GB=$(awk \'/MemAvailable/{print $2/1048576}\' /proc/meminfo 2>/dev/null || vm_stat | awk \'/page size/{s=$8} /Pages free/{print $3*s/1073741824}\')"',
    'echo "MEM_BYTES=$(sysctl -n hw.memsize 2>/dev/null || awk \'/MemTotal/{print $2*1024}\' /proc/meminfo 2>/dev/null || echo 0)"',
    'echo "DISK=$(df -h "$HOME" 2>/dev/null | awk \'NR==2{print $4}\')"',
    'echo "GIT=$(command -v git 2>/dev/null || true)"', 'echo "BUN=$(command -v bun 2>/dev/null || true)"',
    'echo "NODE=$(command -v node 2>/dev/null || true)"', 'echo "GH=$(command -v gh 2>/dev/null || true)"',
    'if [ -x /usr/bin/sandbox-exec ]; then echo "SANDBOX=sandbox-exec"; elif command -v bwrap >/dev/null 2>&1; then echo "SANDBOX=bwrap"; else echo "SANDBOX="; fi',
    `[ -d ${fh} ] && echo "FLEET_HOME=1" || echo "FLEET_HOME=0"`,
    `[ -x ${fh}/shims/fleet-worker ] && [ ! -e ${fh}/shims/git ] && [ ! -e ${fh}/shims/gh ] && echo "SHIMS=1" || echo "SHIMS=0"`,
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
    load: Number(kv["LOAD"]), freeMemoryGb: Number(kv["FREE_GB"]), diskFree: kv["DISK"] || "unknown",
    tools: { git: kv["GIT"] || null, bun: kv["BUN"] || null, node: kv["NODE"] || null, gh: kv["GH"] || null, sandboxTool: kv["SANDBOX"] || null },
    fleetHomeExists: kv["FLEET_HOME"] === "1", shimsInstalled: kv["SHIMS"] === "1", probedAt: Date.now(),
  };
}

export function remoteSkillsRoot(worktree: string) {
  return posix.resolve(worktree, "../../skills");
}

export async function provisionSkills(host: HostConfig, worktree: string, skills: Skill[]) {
  const target = host.sshTarget;
  if (!target || !skills.length) return skills;
  const root = remoteSkillsRoot(worktree);
  const ready = await runOnHost(host, `mkdir -p ${shellQuote(root)}`);
  if (!ready.ok) throw Error(`Cannot provision skills: ${ready.stderr}`);
  return Promise.all(skills.map(async skill => {
    const dir = posix.join(root, skill.name);
    const proc = Bun.spawn(["rsync", "-rlc", "--safe-links", "--delete", "-e", ["ssh", ...SSH_ARGS].join(" "), "--", skill.dir + "/", target + ":" + shellQuote(dir + "/")], { env: { ...process.env, RSYNC_OLD_ARGS: "1" }, stdout: "ignore", stderr: "pipe", timeout: 60000 });
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    if (code) throw Error(`Cannot sync skill ${skill.name}: ${stderr.trim()}`);
    const protect = await runOnHost(host, `find ${shellQuote(dir)} -type f -exec chmod a-w {} +`);
    if (!protect.ok) throw Error(`Cannot protect skill ${skill.name}: ${protect.stderr.trim()}`);
    return { ...skill, dir };
  }));
}

export async function bootstrapRemoteHost(host: HostConfig): Promise<HostProbeResult> {
  if (!host.sshTarget) return probeHost(host);
  const script = [
    `FLEET_DIR=${resolveRemotePathExpr(host.fleetHome || "~/.fleet-v4")}`,
    'mkdir -p "$FLEET_DIR/workspaces" "$FLEET_DIR/shims"',
    'rm -f "$FLEET_DIR/shims/git" "$FLEET_DIR/shims/gh"',
    `cat > "$FLEET_DIR/shims/fleet-worker" << 'FLEET_SHIM_EOF'\n${FLEET_WORKER_SHIM}FLEET_SHIM_EOF`,
    'chmod 755 "$FLEET_DIR/shims/fleet-worker"',
    'ln -sf fleet-worker "$FLEET_DIR/shims/fleet"',
  ].join("\n");
  const res = await runOnHost(host, script, { timeoutMs: 20_000 });
  const probed = await probeHost(host);
  return res.ok ? probed : { ...probed, error: (res.stderr || res.stdout || "Remote bootstrap failed").trim().slice(0, 400) };
}

type TailscaleStatus = { Self?: { HostName?: string; DNSName?: string; TailscaleIPs?: string[] }; Peer?: Record<string, { HostName?: string; OS?: string; Online?: boolean; TailscaleIPs?: string[] }> } | null;
let tailscaleCache: { at: number; value: TailscaleStatus } | null = null;
let tailscaleInflight: Promise<TailscaleStatus> | null = null;

export async function refreshTailscaleStatus(): Promise<TailscaleStatus> {
  if (tailscaleCache && Date.now() - tailscaleCache.at < 15_000) return tailscaleCache.value;
  if (!tailscaleInflight) {
    tailscaleInflight = (async () => {
      try {
        const proc = Bun.spawn(["tailscale", "status", "--json"], { stdout: "pipe", stderr: "ignore" });
        const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
        const value = exitCode === 0 ? (JSON.parse(stdout) as TailscaleStatus) : null;
        tailscaleCache = { at: Date.now(), value };
        return value;
      } catch {
        tailscaleCache = { at: Date.now(), value: null };
        return null;
      } finally {
        tailscaleInflight = null;
      }
    })();
  }
  return tailscaleInflight;
}

function readTailscaleStatus(): TailscaleStatus {
  if (tailscaleCache && Date.now() - tailscaleCache.at < 15_000) return tailscaleCache.value;
  const res = Bun.spawnSync(["tailscale", "status", "--json"]);
  let value: TailscaleStatus = null;
  if (res.exitCode === 0) {
    try { value = JSON.parse(res.stdout.toString()) as TailscaleStatus; } catch {}
  }
  tailscaleCache = { at: Date.now(), value };
  return value;
}

export function getLocalTailscaleInfo(): { readonly hostname: string | null; readonly ip: string | null } {
  const ts = readTailscaleStatus();
  return { hostname: ts?.Self?.HostName ?? null, ip: ts?.Self?.TailscaleIPs?.[0] ?? null };
}

export type PeerDiscovery = false | typeof discoverNetworkPeers;

export function discoverNetworkPeers(configuredHosts: readonly HostConfig[], onError?: (detail: string) => void): DiscoveredPeer[] {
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
  let config = "";
  try {
    config = readFileSync(sshPath, "utf8");
  } catch (err) {
    onError?.(err instanceof Error ? err.message : String(err));
  }
  for (const line of config.split("\n")) {
    for (const token of /^\s*Host\s+(.+)$/iu.exec(line)?.[1]?.trim().split(/\s+/u) ?? []) {
      if (!token || token.includes("*") || token.includes("?")) continue;
      const id = token.toLowerCase().replaceAll(/[^a-z0-9_.-]/gu, "-");
      if (!peers.has(id)) peers.set(id, { id, label: token, sshTarget: token, source: "ssh_config", os: "ssh", online: true, ip: null, alreadyConfigured: cfgIds.has(id) || cfgTargets.has(token.toLowerCase()) });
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
    '[ -f "$P/package.json" ] && echo "HAS_PKG=1"; [ -f "$P/Cargo.toml" ] && echo "HAS_CARGO=1"; [ -f "$P/pyproject.toml" ] && echo "HAS_PY=1"',
  ].join("; ");
  const res = await runOnHost(host, script, { timeoutMs: 15_000 });
  if (!res.ok) return { exists: false, isGitRepo: false, hostId: host.id, resolvedPath: rawPath, baseBranch: "main", currentBranch: "main", remoteUrl: null, dirty: false, suggestedCowPaths: [], error: (res.stderr || res.stdout || "Inspection failed").trim().slice(0, 300) };
  const kv = parseKeyValues(res.stdout);
  const cow: string[] = [];
  if (kv["HAS_PKG"] === "1") cow.push("node_modules");
  if (kv["HAS_CARGO"] === "1") cow.push("target");
  if (kv["HAS_PY"] === "1") cow.push(".venv");
  return { exists: kv["EXISTS"] === "1", isGitRepo: kv["IS_GIT"] === "1", hostId: host.id, resolvedPath: kv["RESOLVED"] || rawPath, baseBranch: kv["BASE"] || "main", currentBranch: kv["CUR"] || "main", remoteUrl: kv["REMOTE"] || null, dirty: kv["DIRTY"] === "1", suggestedCowPaths: cow.length ? cow : ["node_modules", ".venv", "target"] };
}

export async function discoverGitReposOnHost(host: HostConfig, searchRoots?: readonly string[]): Promise<DiscoveredRepo[]> {
  const roots = (searchRoots?.length ? searchRoots : ["~/Projects", "~/code", "~/src", "~/dev"]).map(resolveRemotePathExpr).join(" ");
  const script = `for root in ${roots}; do [ -d "$root" ] || continue; for dir in "$root"/* "$root"/*/*; do [ -d "$dir/.git" ] || continue; base=$(git -C "$dir" symbolic-ref refs/remotes/origin/HEAD 2>/dev/null | sed "s@^refs/remotes/origin/@@" || true); if [ -z "$base" ]; then if git -C "$dir" show-ref --verify --quiet refs/heads/main; then base=main; elif git -C "$dir" show-ref --verify --quiet refs/heads/master; then base=master; else base=$(git -C "$dir" rev-parse --abbrev-ref HEAD 2>/dev/null || echo main); fi; fi; rem=$(git -C "$dir" remote get-url origin 2>/dev/null || true); dirty=0; [ -n "$(git -C "$dir" status --porcelain 2>/dev/null)" ] && dirty=1; kind=""; [ -f "$dir/package.json" ] && kind="\${kind}pkg,"; [ -f "$dir/Cargo.toml" ] && kind="\${kind}cargo,"; [ -f "$dir/pyproject.toml" ] && kind="\${kind}py,"; echo "$dir|$base|$dirty|$kind|$rem"; done; done | head -n 40`;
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
    return [{ id: name.toLowerCase().replaceAll(/[^a-z0-9_-]/gu, "-"), name, path: repoPath, hostId: host.id, baseBranch: baseBranch || "main", suggestedCowPaths: cow.length ? cow : ["node_modules", ".venv", "target"], remoteUrl: remoteUrl || null, dirty: dirtyFlag === "1" }];
  });
}

const remoteRoot = 'root="${TMPDIR:-/tmp}/fleet-attachments-$(id -u)"';
const verifyRemoteRoot = "perl -e 'my @s=lstat($ARGV[0]); exit(!(@s && -d _ && $s[4]==$< && ($s[2]&077)==0))' \"$root\"";
export function remoteUploadScript(name: string) {
  return `set -eu; umask 077
${remoteRoot}
mkdir -m 700 "$root" 2>/dev/null || :
${verifyRemoteRoot}
dir=$(mktemp -d "$root/upload.XXXXXXXX")
p="$dir"/${shellQuote(name)}
cat > "$p"; printf '%s' "$p"`;
}
export const remoteCleanupScript = `set -eu; ${remoteRoot}; [ -d "$root" ] || exit 0
${verifyRemoteRoot}
find "$root" -type d -name 'upload.*' -mmin +10080 -prune -exec rm -rf {} '+'`;

/** Transfer only canonical upload paths; never open an arbitrary path from a dispatch. */
export async function rewriteAttachmentRefs(prompt: string, copy: (path: string, name: string) => Promise<string>, root = attachmentRoot): Promise<string> {
  const copies = new Map<string,string>();
  for (const tail of prompt.split(root + "/").slice(1)) {
    const match = /^([a-f0-9-]{36})\//u.exec(tail);
    if (!match) continue;
    const file = lookupAttachment(match[1],root);
    if (!tail.startsWith(file.id + "/" + file.name) || copies.has(file.path)) continue;
    copies.set(file.path, await copy(file.path,file.name));
  }
  for (const [from,to] of copies) prompt = prompt.replaceAll(from, () => to);
  return prompt;
}

export async function remoteAttachmentRefs(host: HostConfig, prompt: string) {
  const target = host.sshTarget;
  if (!target || !prompt.includes(attachmentRoot + "/")) return prompt;
  return rewriteAttachmentRefs(prompt, async (source,name) => {
    const proc = Bun.spawn(['ssh', ...SSH_ARGS, '--', target, '/bin/sh -c ' + shellQuote(remoteUploadScript(name))], {stdin:Bun.file(source),stdout:'pipe',stderr:'ignore',timeout:120000});
    const [code,path] = await Promise.all([proc.exited,new Response(proc.stdout).text()]);
    if (code || !path.startsWith('/')) throw Error('Remote attachment transfer failed: ' + name);
    return path;
  });
}

export function createRemoteWorkerExecutionEnv(opts: { readonly host: HostConfig; readonly worktreePath: string; readonly baseBranch: string; readonly extraEnv?: Record<string, string>; readonly sandboxRepo?: string; readonly skillsRoot?: string; readonly review?: ReviewLaunch }): ExecutionEnv {
  const shimsDirExpr = `${resolveRemotePathExpr(opts.host.fleetHome || "~/.fleet-v4")}/shims`;
  const hostId = `ssh:${opts.host.id}`;
  const resolveRemote = (p: string): string => posix.resolve(opts.worktreePath, p);
  const run = (cmd: string, options?: Parameters<typeof runOnHost>[2]) => {
    if (opts.review) return reviewExec(opts.host, opts.review, cmd);
    const root = opts.skillsRoot;
    if (root && !opts.sandboxRepo) {
      const profile = `(version 1)(allow default)(deny file-write* (subpath ${JSON.stringify(root)}))`;
      const shell = `/bin/sh -c ${shellQuote(cmd)}`;
      cmd = `if [ "$(uname -s)" = Darwin ]; then exec /usr/bin/sandbox-exec -p ${shellQuote(profile)} ${shell}; else exec bwrap --bind / / --dev-bind /dev /dev --ro-bind ${shellQuote(root)} ${shellQuote(root)} ${shell}; fi`;
    }
    return runOnHost(opts.host, opts.sandboxRepo ? `set -eu
wt=${shellQuote(opts.worktreePath)}
common=$(cd ${resolveRemotePathExpr(opts.sandboxRepo)}/.git && pwd -P)
admin=$(git -C "$wt" rev-parse --absolute-git-dir)
test "$(dirname "$admin")" = "$common/worktrees" && test "$(cat "$admin/gitdir")" = "$wt/.git" || exit 126
export FLEET_WORKER_SANDBOX=1
if [ "$(uname -s)" = Linux ]; then
  set -- bwrap --die-with-parent --ro-bind / / --proc /proc --dev /dev --tmpfs /dev/shm --tmpfs /tmp --bind "$wt" "$wt"
  for p in "$admin" "$common/objects" "$common/refs/heads" "$common/logs/refs/heads" "$HOME/.cache" "$HOME/.bun"; do [ ! -d "$p" ] || set -- "$@" --bind "$p" "$p"; done
  for p in ${resolveRemotePathExpr(opts.host.fleetHome)}/secrets "$HOME/.ssh" "$HOME/.aws" "$HOME/.gnupg" "$HOME/.fleet-secrets"; do [ ! -d "$p" ] || set -- "$@" --tmpfs "$p"; done
  exec "$@" --chdir ${shellQuote(options?.cwd ?? opts.worktreePath)} /bin/sh -c ${shellQuote(cmd)}
fi
profile='(version 1)(allow default)(deny file-write*)'
for p in "$wt" "$admin" "$common/objects" "$common/refs/heads" "$common/logs/refs/heads" "$(getconf DARWIN_USER_TEMP_DIR)"; do profile="$profile(allow file-write* (subpath \\"$p\\"))"; done
for p in ${resolveRemotePathExpr(opts.host.fleetHome)}/secrets "$HOME/.ssh" "$HOME/.aws" "$HOME/.gnupg" "$HOME/.fleet-secrets"; do profile="$profile(deny file-read* (subpath \\"$p\\"))"; done
exec sandbox-exec -p "$profile" /bin/sh -c ${shellQuote(cmd)}` : cmd, options);
  };
  const remoteFileInfo = async (p: string): Promise<Result<FileInfo, FileError>> => {
    const abs = resolveRemote(p);
    const q = shellQuote(abs);
    const res = await run(`if [ ! -e ${q} ] && [ ! -L ${q} ]; then echo "NF"; exit 0; fi; K=other; [ -L ${q} ] && K=symlink || { [ -d ${q} ] && K=directory || { [ -f ${q} ] && K=file; }; }; S=$(wc -c < ${q} 2>/dev/null || echo 0); M=$(stat -c %Y ${q} 2>/dev/null || stat -f %m ${q} 2>/dev/null || echo 0); echo "$K|$S|$M"`,
      { timeoutMs: 15_000 },
    );
    if (!res.ok) return err(new FileError("unknown", res.stderr || "Remote stat failed", abs));
    const line = res.stdout.trim();
    if (line === "NF") return err(new FileError("not_found", `ENOENT: ${abs}`, abs));
    const [kindRaw, sizeRaw, mtimeRaw] = line.split("|");
    const kind = (kindRaw === "file" || kindRaw === "directory" || kindRaw === "symlink" ? kindRaw : "other") as FileInfo["kind"];
    return ok({ path: abs, name: posix.basename(abs), kind, size: Number(sizeRaw) || 0, mtimeMs: (Number(mtimeRaw) || 0) * 1000 });
  };
  const readBinaryFile = async (p: string): Promise<Result<Uint8Array, FileError>> => {
    const abs = resolveRemote(p);
    const info = await remoteFileInfo(abs);
    if (!info.ok) return info;
    if (info.value.kind === "directory") return err(new FileError("is_directory", `EISDIR: ${abs}`, abs));
    const res = await run(`base64 < ${shellQuote(abs)}`,  { timeoutMs: 30_000 });
    if (!res.ok) return err(new FileError("unknown", res.stderr || "Remote read failed", abs));
    return ok(new Uint8Array(Buffer.from(res.stdout.trim(), "base64")));
  };
  const overrides: Partial<ExecutionEnv> = {
    id: hostId,
    cwd: opts.worktreePath,
    exec: async (command: string | readonly string[], options: ShellExecOptions | undefined, context: Context): Promise<Result<ShellExecResult, ExecutionError>> => {
      const cmdText = typeof command === "string" ? command : command.map(shellQuote).join(" ");
      const res = await run(opts.review ? cmdText : `export PATH=${shimsDirExpr}:"$PATH"; ${cmdText}`, { cwd: options?.cwd ?? opts.worktreePath, env: { FLEET_BASE_BRANCH: opts.baseBranch, ...opts.extraEnv, ...options?.env }, timeoutMs: options?.timeout ?? 120_000 });
      if (res.stdout) options?.onOutput?.(res.stdout, context, { stream: "stdout" });
      if (res.stderr) options?.onOutput?.(res.stderr, context, { stream: "stderr" });
      return { ok: true, value: { exitCode: res.exitCode } };
    },
    absolutePath: async (p) => ok(resolveRemote(p)),
    joinPath: async (parts) => ok(posix.join(...parts)),
    canonicalPath: async (p) => {
      const abs = resolveRemote(p);
      const res = await run(`realpath ${shellQuote(abs)} 2>/dev/null || echo "__NF__"`, { timeoutMs: 10_000 });
      const out = res.stdout.trim();
      return !res.ok || out === "__NF__" || !out ? err(new FileError("not_found", `ENOENT: ${abs}`, abs)) : ok(out);
    },
    exists: async (p) => {
      const res = await run(`[ -e ${shellQuote(resolveRemote(p))} ] && echo 1 || echo 0`, { timeoutMs: 10_000 });
      return ok(res.ok && res.stdout.trim() === "1");
    },
    fileInfo: async (p) => remoteFileInfo(p),
    readBinaryFile: async (p) => readBinaryFile(p),
    readTextFile: async (p) => {
      const bin = await readBinaryFile(p);
      return bin.ok ? ok(new TextDecoder().decode(bin.value)) : bin;
    },
    openBinaryReader: async (p) => {
      const abs = resolveRemote(p);
      const info = await remoteFileInfo(abs);
      if (!info.ok) return info;
      if (info.value.kind === "directory") return err(new FileError("is_directory", `EISDIR: ${abs}`, abs));
      const bin = await readBinaryFile(abs);
      if (!bin.ok) return bin;
      const bytes = bin.value;
      const meta: FileInfo = { ...info.value, size: bytes.byteLength };
      const reader: BinaryReader = {
        info: async () => ok(meta),
        read: async (position, length) => ok(bytes.subarray(position, Math.min(bytes.byteLength, position + length))),
        scanLines: async (scanOpts) => {
          const scanner = new LineScanner(scanOpts.startLine, scanOpts.endLine);
          scanner.push(bytes);
          return ok(scanner.finish());
        },
        close: async () => {},
      };
      return ok(reader);
    },
    writeFile: async (p, content) => {
      const abs = resolveRemote(p);
      if (opts.review) return err(new FileError("unknown", "Review is read-only", abs));
      const b64 = Buffer.from(typeof content === "string" ? content : content).toString("base64");
      const dir = posix.dirname(abs);
      const res = await run(`mkdir -p ${shellQuote(dir)} && printf %s ${shellQuote(b64)} | base64 -d > ${shellQuote(abs)}`, { timeoutMs: 30_000 });
      return res.ok ? ok(undefined) : err(new FileError("unknown", res.stderr || "Remote write failed", abs));
    },
  };
  return new Proxy(new NodeExecutionEnv({ cwd: process.cwd() }), {
    get: (target, prop, receiver) => (Object.hasOwn(overrides, prop) ? overrides[prop as keyof ExecutionEnv] : opts.review || opts.sandboxRepo ? undefined : Reflect.get(target, prop, receiver)),
  });
}
