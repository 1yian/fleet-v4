import { existsSync, readFileSync } from "node:fs";
import { arch, cpus, freemem, homedir, hostname, loadavg, platform, totalmem } from "node:os";
import { join, posix } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { ExecutionError, FileError, LineScanner, err, ok, type BinaryReader, type ExecutionEnv, type FileInfo, type Result, type ShellExecOptions, type ShellExecResult } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { BROWSER_SHIM, FLEET_WORKER_SHIM, WORKER_HUMANIZE_SHIM, roleShimsDir } from "../axi/shims.ts";
import type { Skill } from "../axi/skills.ts";
import type { HostConfig } from "../config/schema.ts";
import { expandHome } from "../config/store.ts";
import { attachmentRoot, lookupAttachment } from "../server/attachments.ts";
import { shellQuote, resolveRemotePathExpr, sshCommand, sshScope } from "./ssh.ts";
import { probeScript, readRemote, type RemoteOp } from "./remoteReader.ts";

export interface HostCommandResult { readonly signalCode?: NodeJS.Signals | number | null; readonly ok: boolean; readonly exitCode: number; readonly stdout: string; readonly stderr: string; readonly durationMs: number; }
export interface HostToolPresence { readonly git: string | null; readonly bun: string | null; readonly node: string | null; readonly gh: string | null; }
export interface HostProbeResult {
  readonly hostId: string; readonly label: string; readonly sshTarget: string | null; readonly reachable: boolean;
  readonly latencyMs: number; readonly platform: string; readonly arch: string; readonly hostname: string;
  readonly cpus: number; readonly memoryGb: number; readonly freeMemoryGb: number; readonly loadAvg1m: number;
  readonly fleetHome: string; readonly shimsInstalled: boolean; readonly tools: HostToolPresence;
  readonly checkedAt: number; readonly error?: string;
}
export interface DiscoveredPeer { readonly id: string; readonly label: string; readonly sshTarget: string; readonly source: "tailscale" | "ssh_config"; readonly os: string; readonly online: boolean; readonly ip: string | null; readonly alreadyConfigured: boolean; }
export interface RepoInspectionResult { readonly exists: boolean; readonly isGitRepo: boolean; readonly hostId: string; readonly resolvedPath: string; readonly baseBranch: string; readonly currentBranch: string; readonly remoteUrl: string | null; readonly dirty: boolean; readonly suggestedCowPaths: readonly string[]; readonly error?: string; }
export interface DiscoveredRepo { readonly id: string; readonly name: string; readonly path: string; readonly hostId: string; readonly baseBranch: string; readonly suggestedCowPaths: readonly string[]; readonly remoteUrl: string | null; readonly dirty: boolean; }
export type PeerDiscovery = () => readonly Omit<DiscoveredPeer, "alreadyConfigured">[];

export { shellQuote, resolveRemotePathExpr } from "./ssh.ts";
const tailscaleBins = ["tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"];

function parseKeyValues(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) { const i = line.indexOf("="); if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim(); }
  return out;
}

async function collect(stream: ReadableStream<Uint8Array>, signal: AbortSignal, overflow?: () => void) {
  const reader = stream.getReader(), chunks: Uint8Array[] = [];
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  let size = 0;
  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (overflow && size > 1024 * 1024) { overflow(); break; }
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString();
  } finally { signal.removeEventListener("abort", cancel); }
}

export async function runHostCheck(host: HostConfig, command: string, timeout: number): Promise<HostCommandResult> {
  const started = Date.now();
  const clean = 'cd "$HOME" && exec env -i HOME="$HOME" PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin" /bin/sh -c ' + shellQuote(command);


  const watchdog = 'my ($sec,$cmd)=@ARGV; my $pid=fork(); defined $pid or exit 125; if (!$pid) { POSIX::setsid(); exec "/bin/sh","-c",$cmd; exit 125 } $SIG{ALRM}=sub { kill 9,-$pid; exit 124 }; alarm $sec; waitpid $pid,0; exit (($? & 127) ? 128+($? & 127) : $? >> 8)';
  const argv = host.sshTarget ? sshCommand(host, `exec perl -MPOSIX -e ${shellQuote(watchdog)} ${Math.ceil(timeout/1000)} ${shellQuote(clean)}`) : ['/bin/sh','-c',clean];
  const proc = Bun.spawn(argv,{stdin:'ignore',stdout:'pipe',stderr:'pipe',detached:true});
  let failure = '';
  const controller = new AbortController();
  const abort = (why:string) => { failure=why; controller.abort(); try { process.kill(-proc.pid,'SIGKILL'); } catch { proc.kill('SIGKILL'); } };
  const timer=setTimeout(()=>abort('Check timed out'),timeout);
  const overflow = () => abort('Check output exceeds 1 MiB');
  try {
    const [stdout,stderr,code]=await Promise.all([collect(proc.stdout, controller.signal, overflow),collect(proc.stderr, controller.signal, overflow),proc.exited]);
    return {ok:!failure && code===0,exitCode:failure?-1:code,stdout:failure?'':stdout,stderr:failure||stderr,durationMs:Date.now()-started};
  } finally {clearTimeout(timer);}
}

export function buildHostShellInvocation(host: HostConfig, command: string, opts?: { readonly cwd?: string; readonly env?: Record<string, string>; readonly plain?: boolean }): { readonly argv: string[]; readonly cwd?: string; readonly env: NodeJS.ProcessEnv; readonly stdin?: string } {
  if (host.sshTarget) {
    const envEntries = opts?.env ? Object.entries(opts.env).filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/u.test(k)) : [];
    const stdin = envEntries.length ? `${Buffer.from(envEntries.map(([k, v]) => `export ${k}=${shellQuote(v)}`).join("\n"), "utf8").toString("base64")}\n` : undefined;
    let scratch = "_fleet_env";
    while (envEntries.some(([k]) => k === scratch)) scratch += "_";
    const envLoad = stdin ? `IFS= read -r ${scratch} && ${scratch}=$(printf %s "$${scratch}" | base64 -d) && eval "$${scratch}" && unset ${scratch} || exit 125; ` : "";
    const cd = opts?.cwd ? `cd ${resolveRemotePathExpr(opts.cwd)} && ` : "";
    const fullCmd = cd ? `${cd}{ ${envLoad}${command}\n}` : `${envLoad}${command}`;
    return { argv: sshCommand(host, `/bin/sh -lc ${shellQuote(fullCmd)}`, opts?.plain), cwd: undefined, env: process.env, stdin };
  }
  return { argv: ["/bin/sh", "-lc", command], cwd: opts?.cwd ? expandHome(opts.cwd) : undefined, env: { ...process.env, ...opts?.env } };
}

function stopGroup(proc: Bun.Subprocess) {
  try { process.kill(-proc.pid, "SIGKILL"); } catch { proc.kill("SIGKILL"); }
}

export async function runOnHost(host: HostConfig, command: string, opts?: { readonly cwd?: string; readonly env?: Record<string, string>; readonly timeoutMs?: number; readonly stdin?: Blob | ReadableStream<Uint8Array>; readonly plain?: boolean; readonly signal?: AbortSignal }): Promise<HostCommandResult> {
  const startedAt = Date.now(), timeoutMs = opts?.timeoutMs ?? 60_000;
  const inv = buildHostShellInvocation(host, command, opts);
  try {
    opts?.signal?.throwIfAborted();
    const prefix = inv.stdin;
    let stdin = opts?.stdin;
    if (prefix) {
      stdin = stdin instanceof ReadableStream
        ? stdin.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
          start(controller) { controller.enqueue(new TextEncoder().encode(prefix)); },
        }))
        : new Blob(stdin ? [prefix, stdin] : [prefix]);
    }
    const proc = Bun.spawn(inv.argv, { cwd: inv.cwd, env: inv.env, stdin: stdin ?? "ignore", stdout: "pipe", stderr: "pipe", detached: !!opts?.signal, timeout: timeoutMs });
    const controller = new AbortController();
    const abort = () => { controller.abort(); stopGroup(proc); };
    opts?.signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const [stdout, stderr, exitCode] = await Promise.all([collect(proc.stdout, controller.signal), collect(proc.stderr, controller.signal), proc.exited]);
      return { ok: exitCode === 0 && !controller.signal.aborted, exitCode, signalCode: proc.signalCode, stdout, stderr, durationMs: Date.now() - startedAt };
    } finally { clearTimeout(timer); opts?.signal?.removeEventListener("abort", abort); }
  } catch (error) {
    return { ok: false, exitCode: 1, stdout: "", stderr: error instanceof Error ? error.message : String(error), durationMs: Date.now() - startedAt };
  }
}

export async function pipeOnHosts(from: { host: HostConfig; path: string }, produce: string, to: { host: HostConfig; path: string }, consume: string, timeoutMs: number) {
  const inv = buildHostShellInvocation(from.host, produce, { cwd: from.path });
  const source = Bun.spawn(inv.argv, { cwd: inv.cwd, env: inv.env, stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true });
  const controller = new AbortController(), { signal } = controller;
  signal.addEventListener("abort", () => stopGroup(source), { once: true });
  const timer = setTimeout(() => controller.abort("timeout"), timeoutMs);
  try {
    const stdin = source.stdout.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), { signal });
    const [result, code, stderr] = await Promise.all([
      runOnHost(to.host, consume, { cwd: to.path, stdin, timeoutMs, signal }).then(res => {
        if (!res.ok) controller.abort("destination");
        return res;
      }),
      source.exited.then(code => { if (code) controller.abort("source"); return code; }),
      collect(source.stderr, signal),
    ]);
    if (signal.reason === "timeout") throw Error(`Stream from ${from.host.id} to ${to.host.id} timed out`);
    if (signal.reason === "source") throw Error(`Stream failed on ${from.host.id} (${code}): ${stderr}`);
    return result;
  } catch (error) {
    controller.abort();
    throw error;
  } finally { clearTimeout(timer); }
}

async function query(host: HostConfig, op: RemoteOp, path: string, fallback: string, timeout: number, signal?: AbortSignal) {
  const deadline = Date.now() + timeout;
  if (!signal?.aborted && host.sshTarget) {
    try {
      const reply = await readRemote(host, op, path, timeout - 2_000, signal);
      if (reply) return reply;
    } catch {}
  }
  if (signal?.aborted) return { ok: false, stdout: "", stderr: "aborted" };
  const remaining = deadline - Date.now();
  if (remaining <= 0) return { ok: false, stdout: "", stderr: "SSH timed out" };
  return runOnHost(host, fallback, { timeoutMs: remaining, plain: true, signal });
}

const probes = new Map<string, Promise<HostProbeResult>>();

export function probeHost(host: HostConfig): Promise<HostProbeResult> {
  const key = JSON.stringify([sshScope(host), host.label]);
  const pending = probes.get(key);
  if (pending) return pending;
  const probe = inspectHost(host).finally(() => probes.delete(key));
  probes.set(key, probe);
  return probe;
}

async function inspectHost(host: HostConfig): Promise<HostProbeResult> {
  const startedAt = Date.now();
  if (!host.sshTarget) {
    const bin = (n: string) => Bun.which(n) ?? null;
    const fleetHome = expandHome(host.fleetHome);
    return {
      hostId: host.id, label: host.label, sshTarget: null, reachable: true, latencyMs: Date.now() - startedAt,
      platform: platform(), arch: arch(), hostname: hostname(), cpus: cpus().length,
      memoryGb: Math.round((totalmem() / 1024 ** 3) * 10) / 10, freeMemoryGb: Math.round((freemem() / 1024 ** 3) * 10) / 10,
      loadAvg1m: Math.round((loadavg()[0] ?? 0) * 100) / 100, fleetHome,
      shimsInstalled: existsSync(join(fleetHome, "shims", "worker", "fleet-worker")),
      tools: { git: bin("git"), bun: bin("bun"), node: bin("node"), gh: bin("gh") }, checkedAt: Date.now(),
    };
  }
  const res = await query(host, "probe", "", probeScript(host), 15_000);
  if (!res.ok) return { hostId: host.id, label: host.label, sshTarget: host.sshTarget, reachable: false, latencyMs: Date.now() - startedAt, platform: "unknown", arch: "unknown", hostname: host.sshTarget, cpus: 0, memoryGb: 0, freeMemoryGb: 0, loadAvg1m: 0, fleetHome: host.fleetHome, shimsInstalled: false, tools: { git: null, bun: null, node: null, gh: null }, checkedAt: Date.now(), error: (res.stderr || res.stdout || "SSH unreachable").trim().slice(0, 300) };
  const kv = parseKeyValues(res.stdout);
  return {
    hostId: host.id, label: host.label, sshTarget: host.sshTarget, reachable: true, latencyMs: Date.now() - startedAt,
    platform: (kv["OS"] || "linux").toLowerCase(), arch: kv["ARCH"] || "unknown", hostname: kv["HOST"] || host.sshTarget,
    cpus: Number(kv["CPUS"]) || 1, memoryGb: Number(kv["MEM"]) || 0, freeMemoryGb: Number(kv["FREE"]) || 0, loadAvg1m: Number(kv["LOAD"]) || 0,
    fleetHome: kv["FH"] || host.fleetHome, shimsInstalled: kv["SHIMS"] === "1",
    tools: { git: kv["BIN_git"] || null, bun: kv["BIN_bun"] || null, node: kv["BIN_node"] || null, gh: kv["BIN_gh"] || null }, checkedAt: Date.now(),
  };
}

function installWorkerShim(name: string, script: string) {
  return `file=$(mktemp "$dir/${name}.XXXXXXXX"); printf %s ${shellQuote(script)} > "$file"; chmod +x "$file"; mv -f "$file" "$dir/${name}"`;
}

export async function bootstrapRemoteHost(host: HostConfig): Promise<HostProbeResult> {
  if (!host.sshTarget) return probeHost(host);
  const cmd = `set -eu; FH=${resolveRemotePathExpr(host.fleetHome)}; dir="$FH/shims/worker"; mkdir -p "$dir" "$FH/repos" "$FH/workspaces"; ${installWorkerShim("fleet-worker", FLEET_WORKER_SHIM)}; ${installWorkerShim("fleet", WORKER_HUMANIZE_SHIM)}`;
  const res = await runOnHost(host, cmd, { timeoutMs: 25_000 });
  const probe = await inspectHost(host);
  return res.ok ? probe : { ...probe, shimsInstalled: false, error: (res.stderr || res.stdout || "Bootstrap failed").trim().slice(0, 300) };
}

interface TailscaleStatus { Self?: { HostName?: string; DNSName?: string; TailscaleIPs?: string[]; OS?: string }; Peer?: Record<string, { HostName?: string; DNSName?: string; TailscaleIPs?: string[]; OS?: string; Online?: boolean }> }
let cachedTailscale: { at: number; value: TailscaleStatus | null } | null = null;
const readTailscaleSync = (): TailscaleStatus | null => {
  for (const bin of tailscaleBins) {
    const p = Bun.which(bin) ?? (existsSync(bin) ? bin : null); if (!p) continue;
    try { const r = Bun.spawnSync([p, "status", "--json"], { stdout: "pipe", stderr: "pipe" }); if (r.exitCode === 0) return JSON.parse(new TextDecoder().decode(r.stdout)) as TailscaleStatus; } catch {}
  }
  return null;
};

export async function refreshTailscaleStatus(): Promise<TailscaleStatus | null> {
  if (cachedTailscale && Date.now() - cachedTailscale.at < 30_000) return cachedTailscale.value;
  for (const bin of tailscaleBins) {
    const p = Bun.which(bin) ?? (existsSync(bin) ? bin : null); if (!p) continue;
    try {
      const proc = Bun.spawn([p, "status", "--json"], { stdout: "pipe", stderr: "pipe", timeout: 5_000 });
      const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      if (code === 0) { const v = JSON.parse(out) as TailscaleStatus; cachedTailscale = { at: Date.now(), value: v }; return v; }
    } catch {}
  }
  cachedTailscale = { at: Date.now(), value: null };
  return null;
}

export function getLocalTailscaleInfo(): { readonly ip: string | null; readonly dnsName: string | null; readonly hostName: string | null } {
  const ts = cachedTailscale?.value ?? readTailscaleSync();
  return {
    ip: ts?.Self?.TailscaleIPs?.find((ip) => !ip.includes(":")) ?? ts?.Self?.TailscaleIPs?.[0] ?? null,
    dnsName: ts?.Self?.DNSName?.replace(/\.$/u, "") ?? null,
    hostName: ts?.Self?.HostName ?? null,
  };
}

export function discoverNetworkPeers(configuredHosts: readonly HostConfig[], _onError?: (detail: string) => void): DiscoveredPeer[] {
  return discoverPeers(configuredHosts);
}

export function discoverPeers(configuredHosts: readonly HostConfig[], override?: PeerDiscovery): DiscoveredPeer[] {
  const cfgIds = new Set(configuredHosts.map((h) => h.id.toLowerCase()));
  const cfgTargets = new Set(configuredHosts.map((h) => h.sshTarget?.toLowerCase()).filter(Boolean));
  if (override) return override().map((p) => ({ ...p, alreadyConfigured: cfgIds.has(p.id.toLowerCase()) || cfgTargets.has(p.sshTarget.toLowerCase()) }));
  const peers = new Map<string, DiscoveredPeer>();
  const ts = cachedTailscale?.value ?? readTailscaleSync();
  for (const peer of Object.values(ts?.Peer ?? {})) {
    const label = peer.HostName || peer.DNSName?.replace(/\.$/u, "") || "";
    const ip = peer.TailscaleIPs?.find((x) => !x.includes(":")) ?? peer.TailscaleIPs?.[0] ?? null;
    const sshTarget = peer.DNSName?.replace(/\.$/u, "") || label || ip || "";
    if (!sshTarget) continue;
    const id = (label || sshTarget).toLowerCase().replaceAll(/[^a-z0-9_.-]/gu, "-");
    peers.set(id, { id, label: label || sshTarget, sshTarget, source: "tailscale", os: peer.OS || "unknown", online: Boolean(peer.Online), ip, alreadyConfigured: cfgIds.has(id) || cfgTargets.has(sshTarget.toLowerCase()) });
  }
  const sshCfg = join(homedir(), ".ssh", "config");
  if (existsSync(sshCfg)) {
    for (const line of readFileSync(sshCfg, "utf8").split("\n")) {
      const m = /^\s*Host\s+(.+)$/iu.exec(line); if (!m) continue;
      for (const token of m[1]!.trim().split(/\s+/u)) {
        if (!token || token.includes("*") || token.includes("?")) continue;
        const id = token.toLowerCase().replaceAll(/[^a-z0-9_.-]/gu, "-");
        if (!peers.has(id)) peers.set(id, { id, label: token, sshTarget: token, source: "ssh_config", os: "ssh", online: true, ip: null, alreadyConfigured: cfgIds.has(id) || cfgTargets.has(token.toLowerCase()) });
      }
    }
  }
  return [...peers.values()].sort((a, b) => Number(b.online) - Number(a.online) || a.id.localeCompare(b.id));
}

const cowFromFlags = (pkg: boolean, cargo: boolean, py: boolean) => { const c = [...(pkg ? ["node_modules"] : []), ...(cargo ? ["target"] : []), ...(py ? [".venv"] : [])]; return c.length ? c : ["node_modules", ".venv", "target"]; };

export async function inspectRepoOnHost(host: HostConfig, rawPath: string): Promise<RepoInspectionResult> {
  const res = await runOnHost(host, [
    `P=${resolveRemotePathExpr(rawPath)}`, '[ ! -d "$P" ] && { echo "EXISTS=0"; exit 0; }', 'echo "EXISTS=1"; echo "RESOLVED=$(cd "$P" && pwd)"',
    'git -C "$P" rev-parse --is-inside-work-tree >/dev/null 2>&1 || { echo "IS_GIT=0"; exit 0; }', 'echo "IS_GIT=1"',
    'CUR=$(git -C "$P" rev-parse --abbrev-ref HEAD 2>/dev/null || echo main)',
    'BASE=$(git -C "$P" symbolic-ref refs/remotes/origin/HEAD 2>/dev/null | sed "s@^refs/remotes/origin/@@" || true)',
    'if [ -z "$BASE" ]; then if git -C "$P" show-ref --verify --quiet refs/heads/main; then BASE=main; elif git -C "$P" show-ref --verify --quiet refs/heads/master; then BASE=master; else BASE="$CUR"; fi; fi',
    'echo "CUR=$CUR"; echo "BASE=$BASE"; echo "REMOTE=$(git -C "$P" remote get-url origin 2>/dev/null || true)"',
    '[ -n "$(git -C "$P" status --porcelain 2>/dev/null)" ] && echo "DIRTY=1" || echo "DIRTY=0"',
    '[ -f "$P/package.json" ] && echo "HAS_PKG=1"; [ -f "$P/Cargo.toml" ] && echo "HAS_CARGO=1"; [ -f "$P/pyproject.toml" ] && echo "HAS_PY=1"',
  ].join("; "), { timeoutMs: 15_000 });
  if (!res.ok) return { exists: false, isGitRepo: false, hostId: host.id, resolvedPath: rawPath, baseBranch: "main", currentBranch: "main", remoteUrl: null, dirty: false, suggestedCowPaths: [], error: (res.stderr || res.stdout || "Inspection failed").trim().slice(0, 300) };
  const kv = parseKeyValues(res.stdout);
  return { exists: kv["EXISTS"] === "1", isGitRepo: kv["IS_GIT"] === "1", hostId: host.id, resolvedPath: kv["RESOLVED"] || rawPath, baseBranch: kv["BASE"] || "main", currentBranch: kv["CUR"] || "main", remoteUrl: kv["REMOTE"] || null, dirty: kv["DIRTY"] === "1", suggestedCowPaths: cowFromFlags(kv["HAS_PKG"] === "1", kv["HAS_CARGO"] === "1", kv["HAS_PY"] === "1") };
}

export async function discoverGitReposOnHost(host: HostConfig, searchRoots?: readonly string[]): Promise<DiscoveredRepo[]> {
  const roots = (searchRoots?.length ? searchRoots : ["~/Projects", "~/code", "~/src", "~/dev"]).map(resolveRemotePathExpr).join(" ");
  const res = await runOnHost(host, `for root in ${roots}; do [ -d "$root" ] || continue; for dir in "$root"/* "$root"/*/*; do [ -d "$dir/.git" ] || continue; base=$(git -C "$dir" symbolic-ref refs/remotes/origin/HEAD 2>/dev/null | sed "s@^refs/remotes/origin/@@" || true); if [ -z "$base" ]; then if git -C "$dir" show-ref --verify --quiet refs/heads/main; then base=main; elif git -C "$dir" show-ref --verify --quiet refs/heads/master; then base=master; else base=$(git -C "$dir" rev-parse --abbrev-ref HEAD 2>/dev/null || echo main); fi; fi; rem=$(git -C "$dir" remote get-url origin 2>/dev/null || true); dirty=0; [ -n "$(git -C "$dir" status --porcelain 2>/dev/null)" ] && dirty=1; kind=""; [ -f "$dir/package.json" ] && kind="\${kind}pkg,"; [ -f "$dir/Cargo.toml" ] && kind="\${kind}cargo,"; [ -f "$dir/pyproject.toml" ] && kind="\${kind}py,"; echo "$dir|$base|$dirty|$kind|$rem"; done; done | head -n 40`, { timeoutMs: 20_000 });
  if (!res.ok) return [];
  const seen = new Set<string>();
  return res.stdout.split("\n").map((l) => l.trim()).filter(Boolean).flatMap((line) => {
    const [repoPath, baseBranch, dirtyFlag, kinds, remoteUrl] = line.split("|");
    if (!repoPath || seen.has(repoPath)) return [];
    seen.add(repoPath);
    const name = repoPath.split("/").filter(Boolean).pop() ?? "repo", ks = new Set((kinds ?? "").split(",").filter(Boolean));
    return [{ id: name.toLowerCase().replaceAll(/[^a-z0-9_-]/gu, "-"), name, path: repoPath, hostId: host.id, baseBranch: baseBranch || "main", suggestedCowPaths: cowFromFlags(ks.has("pkg"), ks.has("cargo"), ks.has("py")), remoteUrl: remoteUrl || null, dirty: dirtyFlag === "1" }];
  });
}

const remoteRoot = 'root="${TMPDIR:-/tmp}/fleet-attachments-$(id -u)"';
const verifyRemoteRoot = "perl -e 'my @s=lstat($ARGV[0]); exit(!(@s && -d _ && $s[4]==$< && ($s[2]&077)==0))' \"$root\"";
export const remoteUploadScript = (name: string) => `set -eu; umask 077\n${remoteRoot}\nmkdir -m 700 "$root" 2>/dev/null || :\n${verifyRemoteRoot}\ndir=$(mktemp -d "$root/upload.XXXXXXXX")\np="$dir"/${shellQuote(name)}\ncat > "$p"; printf '%s' "$p"`;
export const remoteCleanupScript = `set -eu; ${remoteRoot}; [ -d "$root" ] || exit 0\n${verifyRemoteRoot}\nfind "$root" -type d -name 'upload.*' -mmin +10080 -prune -exec rm -rf {} '+'`;

export async function rewriteAttachmentRefs(prompt: string, copy: (path: string, name: string) => Promise<string>, root = attachmentRoot): Promise<string> {
  const copies = new Map<string, string>();
  for (const tail of prompt.split(`${root}/`).slice(1)) {
    const match = /^([a-f0-9-]{36})\//u.exec(tail); if (!match) continue;
    const file = lookupAttachment(match[1], root);
    if (tail.startsWith(`${file.id}/${file.name}`) && !copies.has(file.path)) copies.set(file.path, await copy(file.path, file.name));
  }
  for (const [from, to] of copies) prompt = prompt.replaceAll(from, () => to);
  return prompt;
}

export async function remoteAttachmentRefs(host: HostConfig, prompt: string) {
  const target = host.sshTarget;
  if (!target || !prompt.includes(`${attachmentRoot}/`)) return prompt;
  return rewriteAttachmentRefs(prompt, async (source, name) => {
    const proc = Bun.spawn(sshCommand(host, `/bin/sh -c ${shellQuote(remoteUploadScript(name))}`), { env: process.env, stdin: Bun.file(source), stdout: "pipe", stderr: "ignore", timeout: 120_000 });
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    if (code !== 0 || !out.trim()) throw new Error(`Failed uploading attachment ${name} to ${host.id}`);
    return out.trim();
  });
}

export const remoteSkillsRoot = (worktreePath: string) => posix.join(posix.dirname(worktreePath), ".fleet-skills", posix.basename(worktreePath));

async function provisionSkills(host: HostConfig, worktreePath: string, skills: readonly Skill[]): Promise<Skill[]> {
  if (!skills.length) return [];
  const root = remoteSkillsRoot(worktreePath);
  const tar = Bun.spawn(["tar", "-cf", "-", ...skills.flatMap((s) => ["-C", join(s.dir, ".."), posix.basename(s.dir)])], { stdout: "pipe", stderr: "ignore" });
  const extract = `set -eu; rm -rf ${shellQuote(root)}; mkdir -p ${shellQuote(root)}; tar -xf - -C ${shellQuote(root)}`;
  const ssh = Bun.spawn(sshCommand(host, `/bin/sh -c ${shellQuote(extract)}`), { env: process.env, stdin: tar.stdout, stdout: "ignore", stderr: "ignore", timeout: 30_000 });
  const [c1, c2] = await Promise.all([tar.exited, ssh.exited]);
  return c1 || c2 ? [...skills] : skills.map((s) => ({ ...s, dir: posix.join(root, s.name) }));
}

export async function provisionWorker(host: HostConfig, worktreePath: string, skills: readonly Skill[], localBrowserError?: string) {
  if (!host.sshTarget) return { skills, browserError: localBrowserError };
  const install = `set -eu; dir=${resolveRemotePathExpr(host.fleetHome)}/shims/worker; mkdir -p "$dir"; ${installWorkerShim("fleet", WORKER_HUMANIZE_SHIM)}; ${installWorkerShim("browser-use", BROWSER_SHIM)}; test -x "$dir/browser-use"; command -v python3 >/dev/null`;
  const [staged, browser] = await Promise.all([
    provisionSkills(host, worktreePath, skills).catch(() => [...skills]),
    runOnHost(host, install, { timeoutMs: 30_000 }),
  ]);
  return { skills: staged, browserError: browser.ok ? undefined : `Fleet browser unavailable on ${host.label}: check Python 3 and write/execute permissions for ${host.fleetHome}/shims/worker/browser-use.` };
}

export function createLocalWorkerExecutionEnv(opts: { readonly worktreePath: string; readonly shimsDir: string; readonly extraEnv?: Record<string, string> }): ExecutionEnv {
  return new NodeExecutionEnv({
    cwd: opts.worktreePath,
    shellEnv: { ...process.env, PATH: `${roleShimsDir(opts.shimsDir, "worker")}:${process.env["PATH"] ?? ""}`, ...opts.extraEnv },
  });
}

export function createRemoteWorkerExecutionEnv(opts: { readonly host: HostConfig; readonly worktreePath: string; readonly extraEnv?: Record<string, string> }): ExecutionEnv {
  const shimsDirExpr = `${resolveRemotePathExpr(opts.host.fleetHome)}/shims/worker`;
  const resolveRemote = (p: string) => (posix.isAbsolute(p) ? posix.normalize(p) : posix.resolve(opts.worktreePath, p));
  const run = (cmd: string, options?: Parameters<typeof runOnHost>[2]) => runOnHost(opts.host, cmd, options);
  const remoteFile = async (p: string, op: "stat" | "read" | "nofollow", context: Context): Promise<Result<{ info: FileInfo; bytes: Uint8Array }, FileError>> => {
    const abs = resolveRemote(p);
    const fallback = `p=${shellQuote(abs)}
if [ ! -e "$p" ] && [ ! -L "$p" ]; then echo NF; exit 0; fi
${op === "stat" ? "" : `${op === "nofollow" ? 'if [ -L "$p" ]; then echo INVALID; exit 0; fi\n' : ""}if [ -d "$p" ]; then echo 'directory|0|0'; exit 0; fi
if [ ! -f "$p" ]; then echo INVALID; exit 0; fi`}
if [ -L "$p" ]; then kind=symlink; elif [ -d "$p" ]; then kind=directory; elif [ -f "$p" ]; then kind=file; else kind=other; fi
meta=$(stat -c '%s|%Y' "$p" 2>/dev/null || stat -f '%z|%m' "$p") || exit 1
${op === "stat" ? `if [ "$kind" = symlink ]; then
  size=0
  if [ -f "$p" ]; then size=$(stat -Lc '%s' "$p" 2>/dev/null || stat -Lf '%z' "$p") || exit 1; fi
  meta="$size|\${meta#*|}"
fi
` : ""}echo "$kind|$meta"
${op === "stat" ? "" : 'base64 < "$p"'}`;
    const res = await query(opts.host, op, abs, fallback, op === "stat" ? 15_000 : 30_000, context?.abortSignal);
    if (context?.abortSignal?.aborted) return err(new FileError("aborted", "aborted", abs));
    if (!res.ok) return err(new FileError("unknown", res.stderr || "Remote read failed", abs));
    const [header, ...data] = res.stdout.split("\n");
    if (header === "NF") return err(new FileError("not_found", `ENOENT: ${abs}`, abs));
    const [kind, size, mtime] = (header ?? "").split("|");
    if (op !== "stat" && kind === "directory") return err(new FileError("is_directory", `EISDIR: ${abs}`, abs));
    if (header === "INVALID") return err(new FileError("invalid", `Not a regular file: ${abs}`, abs));
    if (!kind || !size || !mtime) return err(new FileError("unknown", "Remote stat failed", abs));
    const bytes = Buffer.from(data.join(""), "base64");
    const info = { path: abs, name: posix.basename(abs), kind: kind as FileInfo["kind"], size: op === "stat" ? Number(size) : bytes.byteLength, mtimeMs: Number(mtime) * 1000 };
    return ok({ info, bytes });
  };
  const readBinaryFile: ExecutionEnv["readBinaryFile"] = async (p, context) => {
    const file = await remoteFile(p, "read", context);
    return file.ok ? ok(file.value.bytes) : file;
  };
  const overrides: Partial<ExecutionEnv> = {
    id: `ssh:${opts.host.id}`, cwd: opts.worktreePath,
    exec: async (command: string | readonly string[], options: ShellExecOptions | undefined, context: Context): Promise<Result<ShellExecResult, ExecutionError>> => {
      if (context.abortSignal?.aborted) return err(new ExecutionError("aborted", "aborted"));
      const cmdText = typeof command === "string" ? command : command.map(shellQuote).join(" ");
      const inv = buildHostShellInvocation(opts.host, `export PATH=${shimsDirExpr}:"$PATH"; ${cmdText}`, { cwd: options?.cwd ?? opts.worktreePath, env: { ...opts.extraEnv, ...options?.env } });
      const timeoutSec = options?.timeout ?? 120;
      const proc = Bun.spawn(inv.argv, { cwd: inv.cwd, env: inv.env, stdin: inv.stdin ? new Blob([inv.stdin]) : "ignore", stdout: "pipe", stderr: "pipe", detached: process.platform !== "win32" });
      let timedOut = false, aborted = false;
      const readers = [proc.stdout.getReader(), proc.stderr.getReader()] as const;
      const killTree = () => {
        for (const reader of readers) void reader.cancel().catch(() => {});
        try { process.kill(-proc.pid, "SIGKILL"); } catch { try { proc.kill("SIGKILL"); } catch {} }
      };
      const timer = setTimeout(() => { timedOut = true; killTree(); }, Math.max(1, Math.round(timeoutSec * 1000)));
      const onAbort = () => { aborted = true; killTree(); };
      context.abortSignal?.addEventListener("abort", onAbort, { once: true });
      const pump = async (reader: ReadableStreamDefaultReader<Uint8Array>, kind: "stdout" | "stderr") => {
        const dec = new TextDecoder();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = dec.decode(value, { stream: true });
          if (chunk) options?.onOutput?.(chunk, context, { stream: kind });
        }
        const tail = dec.decode();
        if (tail) options?.onOutput?.(tail, context, { stream: kind });
      };
      try {
        const [, , exitCode] = await Promise.all([pump(readers[0], "stdout"), pump(readers[1], "stderr"), proc.exited]);
        if (timedOut) return err(new ExecutionError("timeout", `timeout:${timeoutSec}`));
        if (aborted || context.abortSignal?.aborted) return err(new ExecutionError("aborted", "aborted"));
        return ok({ exitCode });
      } catch (error) {
        return err(new ExecutionError("spawn_error", error instanceof Error ? error.message : String(error)));
      } finally {
        clearTimeout(timer);
        context.abortSignal?.removeEventListener("abort", onAbort);
      }
    },
    absolutePath: async (p) => ok(resolveRemote(p)), joinPath: async (parts) => ok(posix.join(...parts)),
    canonicalPath: async (p, context) => {
      const abs = resolveRemote(p);
      const res = await query(opts.host, "realpath", abs, `realpath ${shellQuote(abs)} 2>/dev/null || echo "__NF__"`, 10_000, context?.abortSignal);
      if (context?.abortSignal?.aborted) return err(new FileError("aborted", "aborted", abs));
      if (!res.ok) return err(new FileError("unknown", res.stderr || "Remote canonicalization failed", abs));
      const out = res.stdout.trim();
      return out === "__NF__" || !out ? err(new FileError("not_found", `ENOENT: ${abs}`, abs)) : ok(out);
    },
    exists: async (p, context) => {
      const abs = resolveRemote(p);
      const res = await query(opts.host, "exists", abs, `[ -e ${shellQuote(abs)} ] && echo 1 || echo 0`, 10_000, context?.abortSignal);
      if (context?.abortSignal?.aborted) return err(new FileError("aborted", "aborted", abs));
      const out = res.stdout.trim();
      return res.ok && (out === "0" || out === "1") ? ok(out === "1") : err(new FileError("unknown", res.stderr || "Remote existence check failed", abs));
    },
    fileInfo: async (p, context) => {
      const file = await remoteFile(p, "stat", context);
      return file.ok ? ok(file.value.info) : file;
    },
    readBinaryFile,
    readTextFile: async (p, context) => { const bin = await readBinaryFile(p, context); return bin.ok ? ok(new TextDecoder().decode(bin.value)) : bin; },
    openBinaryReader: async (p, options, context) => {
      const file = await remoteFile(p, options?.noFollow ? "nofollow" : "read", context);
      if (!file.ok) return file;
      const { bytes, info: meta } = file.value;
      const reader: BinaryReader = { info: async () => ok(meta), read: async (pos, len) => ok(bytes.subarray(pos, Math.min(bytes.byteLength, pos + len))), scanLines: async (o) => { const s = new LineScanner(o.startLine, o.endLine); s.push(bytes); return ok(s.finish()); }, close: async () => {} };
      return ok(reader);
    },
    writeFile: async (p, content) => {
      const abs = resolveRemote(p);
      const res = await run(`mkdir -p ${shellQuote(posix.dirname(abs))} && printf %s ${shellQuote(Buffer.from(content).toString("base64"))} | base64 -d > ${shellQuote(abs)}`, { timeoutMs: 30_000 });
      return res.ok ? ok(undefined) : err(new FileError("unknown", res.stderr || "Remote write failed", abs));
    },
  };
  return new Proxy(new NodeExecutionEnv({ cwd: process.cwd() }), { get: (target, prop, receiver) => (Object.hasOwn(overrides, prop) ? overrides[prop as keyof ExecutionEnv] : Reflect.get(target, prop, receiver)) });
}
