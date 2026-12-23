import { existsSync } from "node:fs";
import { join } from "node:path";
import type { CardStore } from "../board/store.ts";
import { expandHome, type ConfigStore } from "../config/store.ts";
import type { DecisionLayer } from "../decisions/decide.ts";
import type { AccountStatus, ModelRouter } from "../router/modelRouter.ts";
import { discoverNetworkPeers, getLocalTailscaleInfo, probeHost, refreshTailscaleStatus, type DiscoveredPeer, type HostProbeResult, type PeerDiscovery } from "../runner/hosts.ts";
import { probeReview } from "../runner/review.ts";
import type { SecretStore } from "../security/secretStore.ts";

export interface DiagnosticIssue { readonly id: string; readonly severity: "error" | "warn" | "info"; readonly category: "auth" | "host" | "repo" | "jev"; readonly title: string; readonly detail: string; readonly fixHint: string; }
export interface SetupStep { readonly id: string; readonly label: string; readonly done: boolean; readonly detail: string; }
export interface RepoHealth { readonly id: string; readonly name: string; readonly hostId: string; readonly managedClone: boolean; readonly cloneExists: boolean; readonly hasStartupScript: boolean; readonly secretCount: number; readonly baseBranch: string; }
export interface DiagnosticsReport {
  readonly overallStatus: "healthy" | "needs_setup" | "degraded";
  readonly server: { readonly running: boolean; readonly url: string; readonly tailscaleUrl: string | null; readonly localHostId: string };
  readonly setupProgress: { readonly completed: number; readonly total: number; readonly steps: readonly SetupStep[] };
  readonly issues: readonly DiagnosticIssue[]; readonly hosts: readonly HostProbeResult[]; readonly discoveredPeers: readonly DiscoveredPeer[]; readonly repos: readonly RepoHealth[]; readonly checkedAt: number;
}

export const accountSetupIssues = (accounts: readonly AccountStatus[]): DiagnosticIssue[] =>
  accounts.filter((a) => a.status === "Needs sign-in").map((a) => ({ id: `auth-signin-${a.id}`, severity: "warn", category: "auth", title: `${a.name}: ${a.status}`, detail: "This account needs authorization.", fixHint: "Open Settings → Accounts and sign in again." }));

export interface HostObservation { readonly stamp: number; readonly signature: string; }

export class DiagnosticsEngine {
  private serverAddress: { host: string; port: number } | null = null;
  private readonly hostProbes = new Map<string, HostProbeResult>();
  private lastReport: DiagnosticsReport | null = null;
  private writes = 0;
  private reportWrites = 0;
  private clock = 0;
  private reportWrittenAt = 0;
  private readonly probeStamp = new Map<string, number>();
  private readonly probeSignature = new Map<string, string>();
  private reportConfig?: ReturnType<ConfigStore["get"]>;
  private pending?: { config: ReturnType<ConfigStore["get"]>; promise: Promise<DiagnosticsReport> };

  constructor(private readonly deps: { readonly configStore: ConfigStore; readonly router: ModelRouter; readonly decisions: DecisionLayer; readonly secretStore: SecretStore; readonly cards: CardStore; readonly peerDiscovery?: PeerDiscovery }) {}

  setServerAddress(host: string, port: number) { this.serverAddress = { host, port }; }
  private addr() { const cfg = this.deps.configStore.get(); return { host: this.serverAddress?.host ?? cfg.host, port: this.serverAddress?.port ?? cfg.port }; }
  getLocalApiUrl() { const { host, port } = this.addr(); return `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}`; }
  getLastServerUrls() { return { localUrl: this.getLocalApiUrl(), tailscaleUrl: this.lastReport?.server.tailscaleUrl ?? null }; }
  getRemoteApiUrl() { const { host, port } = this.addr(), ts = getLocalTailscaleInfo(); return (host === "0.0.0.0" || host === ts.ip) && ts.ip ? `http://${ts.ip}:${port}` : host !== "127.0.0.1" && host !== "localhost" && host !== "0.0.0.0" ? `http://${host}:${port}` : `http://127.0.0.1:${port}`; }
  private signatureIn = (cfg: ReturnType<ConfigStore["get"]>, hostId: string): string => {
    const host = cfg.hosts.find((h) => h.id === hostId);
    return host ? JSON.stringify([host.id, host.enabled, host.sshTarget, host.fleetHome, host.allowedProjects, cfg.repos.map((r) => [r.id, r.hostId, r.pinMachine, r.cloneHostId, r.path])]) : "";
  };
  signatureOf = (hostId: string): string => this.signatureIn(this.deps.configStore.get(), hostId);
  private cached = (hostId: string) => { const probe = this.hostProbes.get(hostId); return probe && this.probeSignature.get(hostId) === this.signatureOf(hostId) ? probe : undefined; };
  observe = (hostId: string): HostObservation => ({ stamp: ++this.clock, signature: this.signatureOf(hostId) });
  recordHostProbe(probe: HostProbeResult, observation: HostObservation, repair: boolean): boolean {
    const id = probe.hostId;
    if (!observation.signature || observation.signature !== this.signatureOf(id)) return false;
    if (!repair && observation.stamp <= (this.probeStamp.get(id) ?? 0)) return false;
    this.hostProbes.set(id, probe); this.probeStamp.set(id, repair ? ++this.clock : observation.stamp); this.probeSignature.set(id, observation.signature);
    this.writes++;
    return true;
  }
  getCachedHostProbes = () => this.deps.configStore.get().hosts.flatMap((h) => this.cached(h.id) ?? []);
  current(probe = false): Promise<DiagnosticsReport> {
    const config = this.deps.configStore.get(), last = this.lastReport;
    let promise = !probe && this.pending?.config === config ? this.pending.promise : undefined;
    if (!promise) {
      if (!probe && last && this.reportWrites === this.writes && this.reportConfig === config && Date.now() - last.checkedAt < 30_000) return Promise.resolve(last);
      const sweep = this.run({ probeRemoteHosts: probe }).finally(() => {
        if (this.pending?.promise === sweep) this.pending = undefined;
      });
      this.pending = { config, promise: sweep };
      promise = sweep;
    }
    return promise.then((report) => {
      if (config !== this.deps.configStore.get()) return this.current(probe);
      if (this.pending || this.lastReport !== report || this.reportWrites !== this.writes) return this.current();
      return report;
    });
  }

  discoverPeers(onError?: (detail: string) => void): DiscoveredPeer[] {
    try {
      const configured = this.deps.configStore.get().hosts;
      if (this.deps.peerDiscovery) {
        const cfgIds = new Set(configured.map((h) => h.id.toLowerCase()));
        const cfgTargets = new Set(configured.map((h) => h.sshTarget?.toLowerCase()).filter(Boolean));
        return this.deps.peerDiscovery().map((p) => ({ ...p, alreadyConfigured: cfgIds.has(p.id.toLowerCase()) || cfgTargets.has(p.sshTarget.toLowerCase()) }));
      }
      return discoverNetworkPeers(configured, onError);
    } catch (err) { onError?.(err instanceof Error ? err.message : String(err)); return []; }
  }

  async run(opts?: { readonly probeRemoteHosts?: boolean; readonly setupReview?: boolean; readonly signal?: AbortSignal }): Promise<DiagnosticsReport> {
    const cfg = this.deps.configStore.get(), localHost = this.deps.configStore.getLocalHost(), writesAtStart = this.writes, sweep = ++this.clock, [accounts] = await Promise.all([this.deps.router.getAccountStatuses(), refreshTailscaleStatus()]);
    const jevStats = this.deps.decisions.getStats(), secrets = this.deps.secretStore.listMeta(), hostProbes: HostProbeResult[] = [], now = Date.now(), probedAt: number[] = [now];
    let own = 0;
    for (const host of cfg.hosts) {
      if (opts?.signal?.aborted) break;
      const cached = this.cached(host.id), refreshable = !host.sshTarget, setup = Boolean(opts?.setupReview && host.enabled);
      if (opts?.probeRemoteHosts || setup || (!cached && (!host.sshTarget || host.enabled)) || (refreshable && cached && now - cached.checkedAt >= 30_000)) {
        const observation = { stamp: sweep, signature: this.signatureIn(cfg, host.id) };
        if (observation.signature !== this.signatureOf(host.id)) continue;
        const connection = await probeHost(host);
        if (observation.signature !== this.signatureOf(host.id)) continue;
        const probe = await probeReview(this.deps.configStore, host, connection, setup, () => !opts?.signal?.aborted && observation.signature === this.signatureOf(host.id)), accepted = this.recordHostProbe(probe, observation, setup);
        if (accepted) own++;
        const current = accepted ? probe : this.cached(host.id);
        if (current) { hostProbes.push(current); probedAt.push(current.checkedAt); }
      }
      else if (cached) { hostProbes.push(cached); if (refreshable) probedAt.push(cached.checkedAt); }
    }
    const issues: DiagnosticIssue[] = [], add = (id: string, severity: DiagnosticIssue["severity"], category: DiagnosticIssue["category"], title: string, detail: string, fixHint: string) => issues.push({ id, severity, category, title, detail, fixHint });
    const discoveredPeers = this.discoverPeers((d) => add("peer-discovery", "info", "host", "Peer discovery incomplete", d, "Configure machines manually or check SSH config access.")), healthyAccounts = accounts.filter((a) => a.healthy);
    issues.push(...accountSetupIssues(accounts));
    if (!healthyAccounts.length) add("auth-none", "error", "auth", "No authenticated model accounts", "Workers and Mates cannot run without at least one working model provider.", "Authenticate an Anthropic or OpenAI account.");
    if (jevStats.jevStatus === "key-rejected") add("jev-rejected", "warn", "jev", "Fast classifier key rejected (using model fallback)", "Quick routing and wake screening are falling back automatically.", "Update your TypeSafe API key if you want sub-second native classification.");
    for (const p of hostProbes) {
      if (!p.reachable) add(`host-offline-${p.hostId}`, "error", "host", `Machine "${p.label}" is unreachable`, p.error || `SSH connection to ${p.sshTarget} failed.`, `Verify SSH access to ${p.sshTarget} or disable the machine.`);
      else {
        if (p.error) add(`host-setup-${p.hostId}`, "error", "host", `Setup incomplete on "${p.label}"`, p.error, `Run fleet host bootstrap ${p.hostId} after fixing the prerequisites.`);
        if (!p.tools.git) add(`host-nogit-${p.hostId}`, "error", "host", `Git missing on "${p.label}"`, "Workers require git to create isolated worktrees.", `Install git on ${p.label}.`);
        if (p.sshTarget && !p.shimsInstalled) add(`host-bootstrap-${p.hostId}`, "warn", "host", `Machine "${p.label}" needs Fleet bootstrap`, "Remote workspace or Fleet worker CLI shims need to be initialized or updated.", "Run bootstrap on this machine.");
      }
    }
    const repoHealths: RepoHealth[] = [];
    if (!cfg.repos.length) add("repos-empty", "info", "repo", "No projects added yet", "Add a project so First Mate can dispatch isolated Workers.", "Ask First Mate to add a project or add one in Projects.");
    for (const repo of cfg.repos) {
      const host = this.deps.configStore.getHost(repo.cloneHostId ?? repo.hostId), isManaged = this.deps.configStore.isManagedRepo(repo);
      if (repo.lastSync?.state.startsWith("STUCK:")) add(`repo-sync-${repo.id}`, "error", "repo", `${repo.id}: ${repo.lastSync.state.slice(7)}`, repo.lastSync.state, "Inspect the clone and origin before reconciling the base.");
      const cloneExists = host.sshTarget ? Boolean(this.hostProbes.get(host.id)?.reachable) : existsSync(join(expandHome(repo.path), ".git"));
      repoHealths.push({ id: repo.id, name: repo.name, hostId: host.id, managedClone: isManaged, cloneExists, hasStartupScript: repo.startupScript.trim().length > 0, secretCount: secrets.filter((s) => s.scope === repo.id || s.scope === "global").length, baseBranch: repo.baseBranch });
      if (!cloneExists && !host.sshTarget) add(`repo-missing-${repo.id}`, "error", "repo", `Project "${repo.name}" clone is missing`, `Expected git repository at ${repo.path}.`, "Re-clone the project into Fleet's managed workspace.");
      else if (!isManaged) add(`repo-unmanaged-${repo.id}`, "warn", "repo", `Project "${repo.name}" points to a personal checkout`, "Fleet should work from its own clean clone so Workers never conflict with your uncommitted edits.", "Migrate this project to a Fleet-managed clone.");
    }
    const { host: bindHost, port: bindPort } = this.addr(), ts = getLocalTailscaleInfo(), cardCount = this.deps.cards.count();
    const steps: SetupStep[] = [
      { id: "auth", label: "Model accounts connected", done: healthyAccounts.length > 0, detail: `${healthyAccounts.length} healthy account(s)` },
      { id: "repo", label: "First project cloned into Fleet", done: repoHealths.some((r) => r.cloneExists), detail: repoHealths.length ? `${repoHealths.length} project(s) configured` : "No projects yet" },
      { id: "work", label: "First task dispatched", done: cardCount > 0, detail: cardCount ? `${cardCount} card(s)` : "Ask First Mate to build or fix something" },
    ];
    const report: DiagnosticsReport = {
      overallStatus: issues.some((i) => i.severity === "error") ? "degraded" : !repoHealths.length || !healthyAccounts.length ? "needs_setup" : "healthy",
      server: { running: this.serverAddress !== null, url: `http://${bindHost === "0.0.0.0" ? "127.0.0.1" : bindHost}:${bindPort}`, tailscaleUrl: this.serverAddress && (bindHost === "0.0.0.0" || bindHost === ts.ip) && ts.hostName ? `http://${ts.hostName}:${bindPort}` : null, localHostId: localHost.id },
      setupProgress: { completed: steps.filter((s) => s.done).length, total: steps.length, steps },
      issues, hosts: hostProbes, discoveredPeers, repos: repoHealths, checkedAt: Math.min(...probedAt),
    };
    if (this.writes - writesAtStart === own && cfg === this.deps.configStore.get() && sweep > this.reportWrittenAt) { this.lastReport = report; this.reportWrites = this.writes; this.reportConfig = cfg; this.reportWrittenAt = sweep; }
    return report;
  }

  renderEcosystemSnapshot(): string {
    const cfg = this.deps.configStore.get(), report = this.lastReport, localId = this.deps.configStore.getLocalHost().id;
    const availPeers = (report?.discoveredPeers ?? []).filter((p) => !p.alreadyConfigured && p.online), secretNames = this.deps.secretStore.listMeta(), activeIssues = (report?.issues ?? []).filter((i) => i.severity !== "info");
    return [
      `Server: ${report?.server.running ? `LIVE at ${report.server.url}${report.server.tailscaleUrl ? ` (Tailscale: ${report.server.tailscaleUrl})` : ""}` : "LIVE (in-process)"} | Primary machine: ${localId}`,
      `Machines (${cfg.hosts.length}):\n${cfg.hosts.map((h) => { const p = this.hostProbes.get(h.id); return `  - ${h.id} (${h.sshTarget ? `ssh:${h.sshTarget}` : "local"}, ${p ? (p.reachable ? `online (${p.platform}, ${p.cpus}c/${p.memoryGb}GB)` : "OFFLINE") : "unchecked"}, maxWorkers=${h.maxConcurrentWorkers})`; }).join("\n")}`,
      availPeers.length && `Available Tailscale/SSH machines not yet added: ${availPeers.map((p) => `${p.id} (${p.os})`).join(", ")}`,
      cfg.repos.length ? `Projects (${cfg.repos.length}):\n${cfg.repos.map((r) => { const h = report?.repos.find((rh) => rh.id === r.id); return `  - ${r.id} (machine=${r.hostId || localId}${r.pinMachine ? " (pinned)" : ""}, branch=${r.baseBranch}, ${h ? (h.managedClone ? "managed clone" : "personal checkout") : "registered"})`; }).join("\n")}` : "Projects: none configured yet.",
      secretNames.length && `Stored secrets (names only): ${secretNames.map((s) => `${s.scope}:${s.name}`).join(", ")}`,
      activeIssues.length && `Active issues:\n${activeIssues.slice(0, 6).map((i) => `  - [${i.severity}] ${i.title}: ${i.detail}`).join("\n")}`,
    ].filter(Boolean).join("\n");
  }
}
