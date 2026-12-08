import { existsSync } from "node:fs";
import { join } from "node:path";
import type { CardStore } from "../board/store.ts";
import { expandHome, type ConfigStore } from "../config/store.ts";
import type { DecisionLayer } from "../decisions/decide.ts";
import type { AccountStatus, ModelRouter } from "../router/modelRouter.ts";
import { runOnHost, discoverNetworkPeers, getLocalTailscaleInfo, probeHost, refreshTailscaleStatus, type DiscoveredPeer, type PeerDiscovery, type HostProbeResult } from "../runner/hosts.ts";
import { checkSandboxReadiness } from "../runner/sandbox.ts";
import type { SecretStore } from "../security/secretStore.ts";

export interface DiagnosticIssue {
  readonly id: string;
  readonly severity: "error" | "warn" | "info";
  readonly category: "auth" | "host" | "repo" | "lane" | "jev" | "sandbox";
  readonly title: string;
  readonly detail: string;
  readonly fixHint: string;
}

export function accountSetupIssues(accounts: readonly AccountStatus[]): DiagnosticIssue[] {
  return accounts.filter(a => a.status === 'Needs sign-in').map(a => ({
    id: `auth-signin-${a.id}`, severity: 'warn', category: 'auth', title: `${a.name}: ${a.status}`,
    detail: 'This account needs authorization.',
    fixHint: 'Open Settings → Accounts and sign in again.',
  }));
}

export interface SetupStep {
  readonly id: string;
  readonly label: string;
  readonly done: boolean;
  readonly detail: string;
}

export interface RepoHealth {
  readonly id: string;
  readonly name: string;
  readonly hostId: string;
  readonly managedClone: boolean;
  readonly cloneExists: boolean;
  readonly hasStartupScript: boolean;
  readonly secretCount: number;
  readonly mergePolicy: string;
  readonly rigor: string;
  readonly sandbox: boolean;
  readonly baseBranch: string;
}

export interface DiagnosticsReport {
  readonly overallStatus: "healthy" | "needs_setup" | "degraded";
  readonly server: { readonly running: boolean; readonly url: string; readonly tailscaleUrl: string | null; readonly localHostId: string };
  readonly setupProgress: { readonly completed: number; readonly total: number; readonly steps: readonly SetupStep[] };
  readonly issues: readonly DiagnosticIssue[];
  readonly hosts: readonly HostProbeResult[];
  readonly discoveredPeers: readonly DiscoveredPeer[];
  readonly repos: readonly RepoHealth[];
  readonly checkedAt: number;
}

export class DiagnosticsEngine {
  private serverAddress: { host: string; port: number } | null = null;
  private readonly hostProbes = new Map<string, HostProbeResult>();
  private lastReport: DiagnosticsReport | null = null;

  constructor(
    private readonly deps: {
      readonly configStore: ConfigStore;
      readonly router: ModelRouter;
      readonly decisions: DecisionLayer;
      readonly secretStore: SecretStore;
      readonly cards: CardStore;
      readonly peerDiscovery?: PeerDiscovery;
    },
  ) {}

  setServerAddress(host: string, port: number): void {
    this.serverAddress = { host, port };
  }

  getLocalApiUrl(): string {
    const cfg = this.deps.configStore.get();
    const host = this.serverAddress?.host ?? cfg.host;
    const port = this.serverAddress?.port ?? cfg.port;
    return `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}`;
  }

  getRemoteApiUrl(): string {
    const cfg = this.deps.configStore.get();
    const host = this.serverAddress?.host ?? cfg.host;
    const port = this.serverAddress?.port ?? cfg.port;
    const ts = getLocalTailscaleInfo();
    if ((host === "0.0.0.0" || host === ts.ip) && ts.ip) return `http://${ts.ip}:${port}`;
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "0.0.0.0") return `http://${host}:${port}`;
    return `http://127.0.0.1:${port}`;
  }

  recordHostProbe(probe: HostProbeResult): void {
    this.hostProbes.set(probe.hostId, probe);
  }

  getCachedHostProbes(): HostProbeResult[] {
    return [...this.hostProbes.values()];
  }

  getLastReport(): DiagnosticsReport | null {
    return this.lastReport;
  }

  discoverPeers(onError?: (detail: string) => void): DiscoveredPeer[] {
    const discover = this.deps.peerDiscovery ?? discoverNetworkPeers;
    if (!discover) return [];
    try {
      return discover(this.deps.configStore.get().hosts, onError);
    } catch (err) {
      onError?.(err instanceof Error ? err.message : String(err));
      return [];
    }
  }

  async run(opts?: { readonly probeRemoteHosts?: boolean }): Promise<DiagnosticsReport> {
    const cfg = this.deps.configStore.get();
    const localHost = this.deps.configStore.getLocalHost();
    const [accounts] = await Promise.all([
      this.deps.router.getAccountStatuses(),
      refreshTailscaleStatus(),
    ]);
    const jevStats = this.deps.decisions.getStats();
    const sandbox = checkSandboxReadiness();
    const secrets = this.deps.secretStore.listMeta();

    const hostProbes: HostProbeResult[] = [];
    const now = Date.now();
    for (const host of cfg.hosts) {
      const cached = this.hostProbes.get(host.id);
      const staleLocal = !host.sshTarget && (!cached || now - cached.probedAt >= 30_000);
      if (opts?.probeRemoteHosts || staleLocal || (!cached && host.enabled)) {
        const probe = await probeHost(host);
        this.hostProbes.set(host.id, probe);
        hostProbes.push(probe);
      } else if (cached) {
        hostProbes.push(cached);
      }
    }

    const issues: DiagnosticIssue[] = [];
    const addIssue = (id: string, severity: DiagnosticIssue["severity"], category: DiagnosticIssue["category"], title: string, detail: string, fixHint: string) =>
      issues.push({ id, severity, category, title, detail, fixHint });

    const discoveredPeers = this.discoverPeers(detail => addIssue("peer-discovery", "info", "host", "Peer discovery incomplete", detail, "Configure machines manually or check SSH config access."));

    const healthyAccounts = accounts.filter(a => a.healthy);
    issues.push(...accountSetupIssues(accounts));
    if (healthyAccounts.length === 0) {
      addIssue("auth-none", "error", "auth", "No authenticated model accounts", "Workers and Mates cannot run without at least one working model provider.", "Authenticate an Anthropic or OpenAI account.");
    }
    if (jevStats.jevStatus === "key-rejected") {
      addIssue("jev-rejected", "warn", "jev", "Fast classifier key rejected (using model fallback)", "Quick routing and breaking-change checks are falling back to a fast LLM automatically.", "Update your TypeSafe API key if you want sub-second native classification.");
    }
    if (!sandbox.available) {
      addIssue("sandbox-missing", "warn", "sandbox", `Sandbox tool (${sandbox.tool}) unavailable`, "Workers will run without OS-level filesystem write isolation until installed.", sandbox.platform === "linux" ? "Install bubblewrap (bwrap)." : "Ensure macOS sandbox-exec is available.");
    }
    for (const probe of hostProbes) {
      if (!probe.reachable) {
        addIssue(`host-offline-${probe.hostId}`, "error", "host", `Machine "${probe.label}" is unreachable`, probe.error || `SSH connection to ${probe.sshTarget} failed.`, `Verify SSH access to ${probe.sshTarget} or disable the machine.`);
      } else {
        if (!probe.tools.git) addIssue(`host-nogit-${probe.hostId}`, "error", "host", `Git missing on "${probe.label}"`, "Workers require git to create isolated worktrees.", `Install git on ${probe.label}.`);
        if (probe.sshTarget && !probe.shimsInstalled) addIssue(`host-bootstrap-${probe.hostId}`, "warn", "host", `Machine "${probe.label}" needs Fleet bootstrap`, "Remote workspace or Fleet worker CLI shims need to be initialized or updated.", "Run bootstrap on this machine.");
      }
    }

    const repoHealths: RepoHealth[] = [];
    if (cfg.repos.length === 0) {
      addIssue("repos-empty", "info", "repo", "No projects added yet", "Add a project so First Mate can dispatch isolated Workers.", "Ask First Mate to add a project or add one in Projects.");
    }
    for (const repo of cfg.repos) {
      const host = this.deps.configStore.getHost(repo.cloneHostId ?? repo.hostId);
      if (repo.delivery === "pr" && !(await runOnHost(host, "gh auth status >/dev/null 2>&1", { timeoutMs: 10000 }).catch(() => ({ ok: false }))).ok) {
        addIssue(`repo-gh-${repo.id}`, "error", "repo", `GitHub CLI unavailable for ${repo.name}`, `PR delivery requires authenticated gh on ${host.label}.`, "Install gh and run gh auth login on the project machine.");
      }
      const isManaged = this.deps.configStore.isManagedRepo(repo);
      if (repo.lastSync?.state.startsWith("STUCK:")) {
        addIssue(`repo-sync-${repo.id}`, "error", "repo", `${repo.id}: ${repo.lastSync.state.slice(7)}`, repo.lastSync.state, "Inspect the clone and origin before reconciling the base.");
      }
      const cloneExists = host.sshTarget ? Boolean(this.hostProbes.get(host.id)?.reachable) : existsSync(join(expandHome(repo.path), ".git"));
      repoHealths.push({
        id: repo.id, name: repo.name, hostId: host.id, managedClone: isManaged, cloneExists,
        hasStartupScript: repo.startupScript.trim().length > 0,
        secretCount: secrets.filter((s) => s.scope === repo.id || s.scope === "global").length,
        mergePolicy: repo.mergePolicy, rigor: repo.rigor, sandbox: repo.sandbox, baseBranch: repo.baseBranch,
      });
      if (!cloneExists && !host.sshTarget) addIssue(`repo-missing-${repo.id}`, "error", "repo", `Project "${repo.name}" clone is missing`, `Expected git repository at ${repo.path}.`, "Re-clone the project into Fleet's managed workspace.");
      else if (!isManaged) addIssue(`repo-unmanaged-${repo.id}`, "warn", "repo", `Project "${repo.name}" points to a personal checkout`, "Fleet should work from its own clean clone so Workers never conflict with your uncommitted edits.", "Migrate this project to a Fleet-managed clone.");
    }

    const repoIds = new Set(cfg.repos.map((r) => r.id));
    for (const lane of cfg.lanes) {
      const unknown = lane.allowedRepos.filter((rid) => !repoIds.has(rid));
      if (unknown.length > 0) addIssue(`lane-badrepo-${lane.id}`, "warn", "lane", `Lane "${lane.name}" references unknown project(s)`, `Unknown: ${unknown.join(", ")}`, "Update the lane's allowed projects.");
    }

    const bindHost = this.serverAddress?.host ?? cfg.host;
    const bindPort = this.serverAddress?.port ?? cfg.port;
    const ts = getLocalTailscaleInfo();
    const cardCount = this.deps.cards.list().length;
    const steps: SetupStep[] = [
      { id: "auth", label: "Model accounts connected", done: healthyAccounts.length > 0, detail: `${healthyAccounts.length} healthy account(s)` },
      { id: "repo", label: "First project cloned into Fleet", done: repoHealths.some((r) => r.cloneExists), detail: repoHealths.length ? `${repoHealths.length} project(s) configured` : "No projects yet" },
      { id: "work", label: "First task dispatched", done: cardCount > 0, detail: cardCount ? `${cardCount} card(s)` : "Ask First Mate to build or fix something" },
    ];
    const overallStatus: DiagnosticsReport["overallStatus"] = issues.some((i) => i.severity === "error")
      ? "degraded"
      : repoHealths.length === 0 || healthyAccounts.length === 0
        ? "needs_setup"
        : "healthy";

    this.lastReport = {
      overallStatus,
      server: {
        running: this.serverAddress !== null,
        url: `http://${bindHost === "0.0.0.0" ? "127.0.0.1" : bindHost}:${bindPort}`,
        tailscaleUrl: this.serverAddress && (bindHost === "0.0.0.0" || bindHost === ts.ip) && ts.hostname ? `http://${ts.hostname}:${bindPort}` : null,
        localHostId: localHost.id,
      },
      setupProgress: { completed: steps.filter((s) => s.done).length, total: steps.length, steps },
      issues, hosts: hostProbes, discoveredPeers, repos: repoHealths, checkedAt: Date.now(),
    };
    return this.lastReport;
  }

  renderEcosystemSnapshot(): string {
    const cfg = this.deps.configStore.get();
    const report = this.lastReport;
    const lines = [
      `Server: ${report?.server.running ? `LIVE at ${report.server.url}${report.server.tailscaleUrl ? ` (Tailscale: ${report.server.tailscaleUrl})` : ""}` : "LIVE (in-process)"} | Primary machine: ${this.deps.configStore.getLocalHost().id}`,
      `Machines (${cfg.hosts.length}):\n${cfg.hosts.map((h) => {
        const p = this.hostProbes.get(h.id);
        return `  - ${h.id} (${h.sshTarget ? `ssh:${h.sshTarget}` : "local"}, ${p ? (p.reachable ? `online (${p.platform}, ${p.cpus}c/${p.memoryGb}GB)` : "OFFLINE") : "unchecked"}, maxWorkers=${h.maxConcurrentWorkers})`;
      }).join("\n")}`,
    ];
    const availPeers = (report?.discoveredPeers ?? []).filter((p) => !p.alreadyConfigured && p.online);
    if (availPeers.length) lines.push(`Available Tailscale/SSH machines not yet added: ${availPeers.map((p) => `${p.id} (${p.os})`).join(", ")}`);
    lines.push(
      cfg.repos.length
        ? `Projects (${cfg.repos.length}):\n${cfg.repos.map((r) => {
            const h = report?.repos.find((rh) => rh.id === r.id);
            return `  - ${r.id} (machine=${r.hostId || this.deps.configStore.getLocalHost().id}, branch=${r.baseBranch}, merge=${r.mergePolicy}, rigor=${r.rigor}, ${h ? (h.managedClone ? "managed clone" : "personal checkout") : "registered"})`;
          }).join("\n")}`
        : "Projects: none configured yet.",
    );
    lines.push(
      cfg.lanes.length
        ? `Lanes (${cfg.lanes.length}):\n${cfg.lanes.map((l) => `  - ${l.id} (${l.name}${l.allowedRepos.length ? `, projects: ${l.allowedRepos.join(",")}` : ""})`).join("\n")}`
        : "Lanes: none yet (First Mate handles all projects directly).",
    );
    const secretNames = this.deps.secretStore.listMeta();
    if (secretNames.length) lines.push(`Stored secrets (names only): ${secretNames.map((s) => `${s.scope}:${s.name}`).join(", ")}`);
    const activeIssues = (report?.issues ?? []).filter((i) => i.severity !== "info");
    if (activeIssues.length) {
      lines.push(`Active issues:\n${activeIssues.slice(0, 6).map((i) => `  - [${i.severity}] ${i.title}: ${i.detail}`).join("\n")}`);
    }
    return lines.join("\n");
  }
}
