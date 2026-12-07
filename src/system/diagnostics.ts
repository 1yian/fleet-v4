import { existsSync } from "node:fs";
import { join } from "node:path";
import type { CardStore } from "../board/store.ts";
import type { ConfigStore } from "../config/store.ts";
import { expandHome } from "../config/store.ts";
import type { DecisionLayer } from "../decisions/decide.ts";
import type { ModelRouter } from "../router/modelRouter.ts";
import {
  discoverNetworkPeers,
  getLocalTailscaleInfo,
  probeHost,
  type DiscoveredPeer,
  type HostProbeResult,
} from "../runner/hosts.ts";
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
  readonly hasVerifyCommands: boolean;
  readonly hasStartupScript: boolean;
  readonly secretCount: number;
  readonly mergePolicy: string;
  readonly sandbox: boolean;
  readonly baseBranch: string;
}

export interface DiagnosticsReport {
  readonly overallStatus: "healthy" | "needs_setup" | "degraded";
  readonly server: {
    readonly running: boolean;
    readonly url: string;
    readonly tailscaleUrl: string | null;
    readonly localHostId: string;
  };
  readonly setupProgress: {
    readonly completed: number;
    readonly total: number;
    readonly steps: readonly SetupStep[];
  };
  readonly issues: readonly DiagnosticIssue[];
  readonly hosts: readonly HostProbeResult[];
  readonly discoveredPeers: readonly DiscoveredPeer[];
  readonly repos: readonly RepoHealth[];
  readonly checkedAt: number;
}

export class DiagnosticsEngine {
  private readonly configStore: ConfigStore;
  private readonly router: ModelRouter;
  private readonly decisions: DecisionLayer;
  private readonly secretStore: SecretStore;
  private readonly cards: CardStore;
  private serverAddress: { host: string; port: number } | null = null;
  private readonly hostProbes = new Map<string, HostProbeResult>();
  private lastReport: DiagnosticsReport | null = null;

  constructor(deps: {
    readonly configStore: ConfigStore;
    readonly router: ModelRouter;
    readonly decisions: DecisionLayer;
    readonly secretStore: SecretStore;
    readonly cards: CardStore;
  }) {
    this.configStore = deps.configStore;
    this.router = deps.router;
    this.decisions = deps.decisions;
    this.secretStore = deps.secretStore;
    this.cards = deps.cards;
  }

  setServerAddress(host: string, port: number): void {
    this.serverAddress = { host, port };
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

  async run(opts?: { readonly probeRemoteHosts?: boolean }): Promise<DiagnosticsReport> {
    const cfg = this.configStore.get();
    const localHost = this.configStore.getLocalHost();
    const accounts = await this.router.getAccountStatuses();
    const healthyAccounts = accounts.filter((a) => a.healthy);
    const jevStats = this.decisions.getStats();
    const sandbox = checkSandboxReadiness();
    const secrets = this.secretStore.listMeta();

    const hostProbes: HostProbeResult[] = [];
    for (const host of cfg.hosts) {
      const cached = this.hostProbes.get(host.id);
      const stale = !cached || Date.now() - cached.probedAt > 60_000;
      if (!host.sshTarget || opts?.probeRemoteHosts || (!cached && host.enabled)) {
        const probe = await probeHost(host);
        this.hostProbes.set(host.id, probe);
        hostProbes.push(probe);
      } else if (cached && !stale) {
        hostProbes.push(cached);
      } else if (cached) {
        hostProbes.push(cached);
      }
    }

    const discoveredPeers = discoverNetworkPeers(cfg.hosts);
    const issues: DiagnosticIssue[] = [];

    if (healthyAccounts.length === 0) {
      issues.push({
        id: "auth-none",
        severity: "error",
        category: "auth",
        title: "No authenticated model accounts",
        detail: "Workers and Mates cannot run without at least one working model provider.",
        fixHint: "Authenticate an Anthropic or OpenAI account.",
      });
    }

    if (jevStats.jevStatus === "key-rejected") {
      issues.push({
        id: "jev-rejected",
        severity: "warn",
        category: "jev",
        title: "Fast classifier key rejected (using model fallback)",
        detail: "Quick routing and breaking-change checks are falling back to a fast LLM automatically.",
        fixHint: "Update your TypeSafe API key if you want sub-second native classification.",
      });
    }

    if (!sandbox.available) {
      issues.push({
        id: "sandbox-missing",
        severity: "warn",
        category: "sandbox",
        title: `Sandbox tool (${sandbox.tool}) unavailable`,
        detail: "Workers will run without OS-level filesystem write isolation until installed.",
        fixHint: sandbox.platform === "linux" ? "Install bubblewrap (bwrap)." : "Ensure macOS sandbox-exec is available.",
      });
    }

    for (const probe of hostProbes) {
      if (!probe.reachable) {
        issues.push({
          id: `host-offline-${probe.hostId}`,
          severity: "error",
          category: "host",
          title: `Machine "${probe.label}" is unreachable`,
          detail: probe.error || `SSH connection to ${probe.sshTarget} failed.`,
          fixHint: `Verify SSH access to ${probe.sshTarget} or disable the machine.`,
        });
      } else {
        if (!probe.tools.git) {
          issues.push({
            id: `host-nogit-${probe.hostId}`,
            severity: "error",
            category: "host",
            title: `Git missing on "${probe.label}"`,
            detail: "Workers require git to create isolated worktrees.",
            fixHint: `Install git on ${probe.label}.`,
          });
        }
        if (probe.sshTarget && !probe.shimsInstalled) {
          issues.push({
            id: `host-bootstrap-${probe.hostId}`,
            severity: "warn",
            category: "host",
            title: `Machine "${probe.label}" needs Fleet bootstrap`,
            detail: "Remote workspace directory and merge guards are not initialized yet.",
            fixHint: "Run bootstrap on this machine.",
          });
        }
      }
    }

    const repoHealths: RepoHealth[] = [];
    if (cfg.repos.length === 0) {
      issues.push({
        id: "repos-empty",
        severity: "info",
        category: "repo",
        title: "No projects added yet",
        detail: "Add a project so First Mate can dispatch isolated Workers.",
        fixHint: "Ask First Mate to add a project or add one in Projects.",
      });
    }

    for (const repo of cfg.repos) {
      const host = this.configStore.getHost(repo.hostId);
      const expectedManaged = this.configStore.managedRepoPath(repo.id, host.id);
      const isManaged = host.sshTarget
        ? repo.path.includes("/repos/")
        : expandHome(repo.path) === expandHome(expectedManaged);
      const cloneExists = host.sshTarget
        ? Boolean(this.hostProbes.get(host.id)?.reachable)
        : existsSync(join(expandHome(repo.path), ".git"));
      const secretCount = secrets.filter((s) => s.scope === repo.id || s.scope === "global").length;

      repoHealths.push({
        id: repo.id,
        name: repo.name,
        hostId: host.id,
        managedClone: isManaged,
        cloneExists,
        hasVerifyCommands: repo.verifyCommands.length > 0,
        hasStartupScript: repo.startupScript.trim().length > 0,
        secretCount,
        mergePolicy: repo.mergePolicy,
        sandbox: repo.sandbox,
        baseBranch: repo.baseBranch,
      });

      if (!cloneExists && !host.sshTarget) {
        issues.push({
          id: `repo-missing-${repo.id}`,
          severity: "error",
          category: "repo",
          title: `Project "${repo.name}" clone is missing`,
          detail: `Expected git repository at ${repo.path}.`,
          fixHint: "Re-clone the project into Fleet's managed workspace.",
        });
      } else if (!isManaged) {
        issues.push({
          id: `repo-unmanaged-${repo.id}`,
          severity: "warn",
          category: "repo",
          title: `Project "${repo.name}" points to a personal checkout`,
          detail: "Fleet should work from its own clean clone so Workers never conflict with your uncommitted edits.",
          fixHint: "Migrate this project to a Fleet-managed clone.",
        });
      }

      if (repo.verifyCommands.length === 0) {
        issues.push({
          id: `repo-noverify-${repo.id}`,
          severity: "info",
          category: "repo",
          title: `Project "${repo.name}" has no verification checks`,
          detail: "Add typecheck/test commands so Workers verify changes before landing.",
          fixHint: "Ask First Mate to detect and save verification checks.",
        });
      }
    }

    const repoIds = new Set(cfg.repos.map((r) => r.id));
    for (const lane of cfg.lanes) {
      const unknown = lane.allowedRepos.filter((rid) => !repoIds.has(rid));
      if (unknown.length > 0) {
        issues.push({
          id: `lane-badrepo-${lane.id}`,
          severity: "warn",
          category: "lane",
          title: `Lane "${lane.name}" references unknown project(s)`,
          detail: `Unknown: ${unknown.join(", ")}`,
          fixHint: "Update the lane's allowed projects.",
        });
      }
    }

    const bindHost = this.serverAddress?.host ?? cfg.host;
    const bindPort = this.serverAddress?.port ?? cfg.port;
    const ts = getLocalTailscaleInfo();
    const displayHost = bindHost === "0.0.0.0" ? "127.0.0.1" : bindHost;
    const tailscaleUrl =
      this.serverAddress && (bindHost === "0.0.0.0" || bindHost === ts.ip) && ts.hostname
        ? `http://${ts.hostname}:${bindPort}`
        : null;

    const steps: SetupStep[] = [
      {
        id: "auth",
        label: "Model accounts connected",
        done: healthyAccounts.length > 0,
        detail: `${healthyAccounts.length} healthy account(s)`,
      },
      {
        id: "repo",
        label: "First project cloned into Fleet",
        done: repoHealths.some((r) => r.cloneExists),
        detail: repoHealths.length > 0 ? `${repoHealths.length} project(s) configured` : "No projects yet",
      },
      {
        id: "checks",
        label: "Verification checks ready",
        done: repoHealths.some((r) => r.hasVerifyCommands),
        detail: repoHealths.some((r) => r.hasVerifyCommands) ? "Checks configured" : "Add test or typecheck commands",
      },
      {
        id: "work",
        label: "First task dispatched",
        done: this.cards.list().length > 0,
        detail: this.cards.list().length > 0 ? `${this.cards.list().length} card(s)` : "Ask First Mate to build or fix something",
      },
    ];

    const hasErrors = issues.some((i) => i.severity === "error");
    const needsSetup = repoHealths.length === 0 || healthyAccounts.length === 0;
    const overallStatus: DiagnosticsReport["overallStatus"] = hasErrors
      ? "degraded"
      : needsSetup
        ? "needs_setup"
        : "healthy";

    const report: DiagnosticsReport = {
      overallStatus,
      server: {
        running: this.serverAddress !== null,
        url: `http://${displayHost}:${bindPort}`,
        tailscaleUrl,
        localHostId: localHost.id,
      },
      setupProgress: {
        completed: steps.filter((s) => s.done).length,
        total: steps.length,
        steps,
      },
      issues,
      hosts: hostProbes,
      discoveredPeers,
      repos: repoHealths,
      checkedAt: Date.now(),
    };
    this.lastReport = report;
    return report;
  }

  renderEcosystemSnapshot(): string {
    const cfg = this.configStore.get();
    const report = this.lastReport;
    const lines: string[] = [];

    const urlInfo = report?.server.running
      ? `LIVE at ${report.server.url}${report.server.tailscaleUrl ? ` (Tailscale: ${report.server.tailscaleUrl})` : ""}`
      : "LIVE (in-process)";
    lines.push(`Server: ${urlInfo} | Primary machine: ${this.configStore.getLocalHost().id}`);

    const hostLines = cfg.hosts.map((h) => {
      const probe = this.hostProbes.get(h.id);
      const status = probe ? (probe.reachable ? `online (${probe.platform}, ${probe.cpus}c/${probe.memoryGb}GB)` : "OFFLINE") : "unchecked";
      return `  - ${h.id} (${h.sshTarget ? `ssh:${h.sshTarget}` : "local"}, ${status}, maxWorkers=${h.maxConcurrentWorkers})`;
    });
    lines.push(`Machines (${cfg.hosts.length}):\n${hostLines.join("\n")}`);

    const availablePeers = (report?.discoveredPeers ?? []).filter((p) => !p.alreadyConfigured && p.online);
    if (availablePeers.length > 0) {
      lines.push(
        `Available Tailscale/SSH machines not yet added: ${availablePeers.map((p) => `${p.id} (${p.os})`).join(", ")}`,
      );
    }

    if (cfg.repos.length === 0) {
      lines.push("Projects: none configured yet.");
    } else {
      const repoLines = cfg.repos.map((r) => {
        const health = report?.repos.find((rh) => rh.id === r.id);
        const cloneNote = health ? (health.managedClone ? "managed clone" : "personal checkout") : "registered";
        const checks = r.verifyCommands.length > 0 ? r.verifyCommands.join(" && ") : "none";
        return `  - ${r.id} (machine=${r.hostId || this.configStore.getLocalHost().id}, branch=${r.baseBranch}, merge=${r.mergePolicy}, ${cloneNote}, checks=${checks})`;
      });
      lines.push(`Projects (${cfg.repos.length}):\n${repoLines.join("\n")}`);
    }

    if (cfg.lanes.length > 0) {
      const laneLines = cfg.lanes.map(
        (l) => `  - ${l.id} (${l.name}${l.allowedRepos.length > 0 ? `, projects: ${l.allowedRepos.join(",")}` : ""})`,
      );
      lines.push(`Lanes (${cfg.lanes.length}):\n${laneLines.join("\n")}`);
    } else {
      lines.push("Lanes: none yet (First Mate handles all projects directly).");
    }

    const secretNames = this.secretStore.listMeta();
    if (secretNames.length > 0) {
      lines.push(`Stored secrets (names only): ${secretNames.map((s) => `${s.scope}:${s.name}`).join(", ")}`);
    }

    const activeIssues = (report?.issues ?? []).filter((i) => i.severity !== "info");
    if (activeIssues.length > 0) {
      lines.push("Active issues:");
      for (const issue of activeIssues.slice(0, 6)) {
        lines.push(`  - [${issue.severity}] ${issue.title}: ${issue.detail}`);
      }
    }

    return lines.join("\n");
  }
}
