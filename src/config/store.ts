import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { FleetConfigSchema, type FleetConfig, type HostConfig, type LaneConfig, type RepoConfig } from "./schema.ts";

export function expandHome(raw: string): string {
  if (raw === "~") return homedir();
  return raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : resolve(raw);
}

export function resolveFleetHome(explicitHome?: string): string {
  return expandHome(explicitHome ?? process.env["FLEET_HOME"] ?? "~/.fleet-v4");
}

function upsertById<T extends { readonly id: string }>(items: readonly T[], item: T): T[] {
  const idx = items.findIndex((x) => x.id === item.id);
  return idx >= 0 ? items.map((x, i) => (i === idx ? item : x)) : [...items, item];
}

export class ConfigStore {
  readonly fleetHome: string;
  readonly configPath: string;
  readonly chartersDir: string;
  readonly memoryDir: string;
  readonly attachmentsDir: string;
  readonly evidenceDir: string;
  readonly reposDir: string;
  readonly workspacesDir: string;
  readonly shimsDir: string;
  private current: FleetConfig;
  private lastMtimeMs = 0;

  constructor(fleetHome: string) {
    this.fleetHome = resolve(fleetHome);
    this.configPath = join(this.fleetHome, "fleet.yaml");
    this.chartersDir = join(this.fleetHome, "charters");
    this.memoryDir = join(this.fleetHome, "memory");
    this.attachmentsDir = join(this.fleetHome, "board", "attachments");
    this.evidenceDir = join(this.fleetHome, "board", "evidence");
    this.reposDir = join(this.fleetHome, "repos");
    this.workspacesDir = join(this.fleetHome, "workspaces");
    this.shimsDir = join(this.fleetHome, "shims");
    for (const dir of [
      this.fleetHome,
      this.chartersDir,
      join(this.memoryDir, "global"),
      join(this.memoryDir, "lanes"),
      join(this.memoryDir, "dreamer_runs", "heartbeat", "daily"),
      this.attachmentsDir,
      join(this.fleetHome, "harness"),
      this.reposDir,
      this.workspacesDir,
      this.shimsDir,
    ]) {
      mkdirSync(dir, { recursive: true });
    }
    this.current = this.loadOrInit();
  }

  private defaultLocalHost(): HostConfig {
    const id = hostname().split(".")[0] || "local";
    return {
      id,
      label: `${id} (local)`,
      sshTarget: null,
      fleetHome: this.fleetHome,
      enabled: true,
      tags: ["local", "primary"],
      maxConcurrentWorkers: 8,
      heavyCommandSlots: 2,
    };
  }

  private parseDisk(): FleetConfig {
    const parsed = FleetConfigSchema.parse(parseYaml(readFileSync(this.configPath, "utf8")) ?? {});
    const cfg = { ...parsed, dataDir: parsed.dataDir || this.fleetHome };
    if (cfg.repos.some(repo => repo.cloneHostId === undefined)) {
      cfg.repos = cfg.repos.map(repo => repo.cloneHostId !== undefined ? repo : {
        ...repo, cloneHostId: repo.hostId, hostId: ["fleet-v4", "cleo"].includes(repo.id) ? "" : repo.hostId,
      });
      this.writeConfig(cfg);
    }
    return cfg;
  }

  private loadOrInit(): FleetConfig {
    if (existsSync(this.configPath)) {
      try {
        this.lastMtimeMs = statSync(this.configPath).mtimeMs;
      } catch {}
      return this.parseDisk();
    }
    const initial = FleetConfigSchema.parse({ dataDir: this.fleetHome, hosts: [this.defaultLocalHost()], lanes: [], repos: [] });
    this.writeConfig(initial);
    this.ensureCharter(
      "firstmate",
      "# First Mate Charter\n\nYou are First Mate, the captain's top-level orchestrator across engineering, infrastructure, and personal operations.\n- Keep Fleet healthy: proactively notice unconfigured repos, broken credentials, or unreachable machines, and offer or apply fixes.\n- Handle quick reads, diagnostics, configuration, and small bounded edits inline.\n- Dispatch parallel isolated Workers across local and remote SSH machines for repo changes and heavy verification.\n- Interrupt the captain only for real decisions, irreversible external actions, or milestone proof.\n",
    );
    return initial;
  }

  private writeConfig(cfg: FleetConfig): void {
    writeFileSync(this.configPath, stringifyYaml(cfg), { mode: 0o600 });
    try {
      this.lastMtimeMs = statSync(this.configPath).mtimeMs;
    } catch {}
  }

  reloadIfChanged(): boolean {
    if (!existsSync(this.configPath)) return false;
    try {
      const mtime = statSync(this.configPath).mtimeMs;
      if (mtime <= this.lastMtimeMs) return false;
      this.current = this.parseDisk();
      this.lastMtimeMs = mtime;
      return true;
    } catch {
      return false;
    }
  }

  get(): FleetConfig {
    this.reloadIfChanged();
    return this.current;
  }

  update(patch: Partial<FleetConfig>): FleetConfig {
    this.current = FleetConfigSchema.parse({ ...this.current, ...patch });
    this.writeConfig(this.current);
    return this.current;
  }

  getLocalHost(): HostConfig {
    return this.current.hosts.find((h) => !h.sshTarget) ?? this.defaultLocalHost();
  }

  getHost(hostId?: string | null): HostConfig {
    return (hostId && this.current.hosts.find((h) => h.id === hostId)) || this.getLocalHost();
  }

  upsertHost(host: HostConfig): HostConfig {
    this.update({ hosts: upsertById(this.current.hosts, host) });
    return host;
  }

  deleteHost(hostId: string): boolean {
    const target = this.current.hosts.find((h) => h.id === hostId);
    if (!target?.sshTarget) return false;
    this.update({ hosts: this.current.hosts.filter((h) => h.id !== hostId) });
    return true;
  }

  managedRepoPath(repoId: string, hostId?: string): string {
    const host = this.getHost(hostId);
    return host.sshTarget ? `${(host.fleetHome || "~/.fleet-v4").replace(/\/+$/u, "")}/repos/${repoId}` : join(this.reposDir, repoId);
  }

  executionRepo(repo: RepoConfig, hostId?: string | null): RepoConfig {
    if (!hostId || this.getHost(repo.cloneHostId ?? repo.hostId).id === hostId) return repo;
    return { ...repo, path: this.managedRepoPath(repo.id, hostId) };
  }

  isManagedRepo(repo: RepoConfig): boolean {
    const expected = this.managedRepoPath(repo.id, repo.cloneHostId ?? repo.hostId);
    if (!this.getHost(repo.cloneHostId ?? repo.hostId).sshTarget) return expandHome(repo.path) === expandHome(expected);
    // Older registrations store the absolute path resolved on the SSH host.
    return repo.path === expected || (expected.startsWith("~/") && repo.path.endsWith(expected.slice(1)));
  }

  upsertRepo(repo: RepoConfig): RepoConfig {
    const normalized: RepoConfig = { ...repo, cloneHostId: repo.cloneHostId ?? repo.hostId, source: repo.source || repo.path };
    this.update({ repos: upsertById(this.current.repos, normalized) });
    return normalized;
  }

  deleteRepo(repoId: string): boolean {
    const next = this.current.repos.filter((r) => r.id !== repoId);
    if (next.length === this.current.repos.length) return false;
    this.update({ repos: next });
    return true;
  }

  getRepo(repoId: string): RepoConfig | undefined {
    return this.get().repos.find((r) => r.id === repoId);
  }

  upsertLane(lane: LaneConfig, charterText?: string): LaneConfig {
    if (lane.id === "firstmate") throw new Error("First Mate is not a lane");
    const lanes = upsertById(this.current.lanes, lane);
    const seen = new Set([lane.id]);
    for (let parent = lane.parentMateId; parent && parent !== "firstmate"; ) {
      if (seen.has(parent)) throw new Error("Lane hierarchy cannot contain a cycle");
      seen.add(parent);
      const ancestor = lanes.find((l) => l.id === parent);
      if (!ancestor) throw new Error(`Unknown parent mate: ${parent}`);
      parent = ancestor.parentMateId;
    }
    this.update({ lanes });
    mkdirSync(join(this.memoryDir, "lanes", lane.id), { recursive: true });
    if (charterText !== undefined) this.saveCharter(lane.id, charterText);
    else {
      this.ensureCharter(
        lane.id,
        `# ${lane.name} Lane Charter\n\n${lane.description || `Domain owner for ${lane.name}.`}\n\n- Operate on autopilot for routine verified changes within your allowed repos.\n- Escalate product trade-offs, breaking changes, or external commitments one level to your parent mate.\n`,
      );
    }
    return lane;
  }

  deleteLane(laneId: string): boolean {
    const next = this.current.lanes.filter((l) => l.id !== laneId);
    if (next.length === this.current.lanes.length) return false;
    this.update({ lanes: next.map((l) => (l.parentMateId === laneId ? { ...l, parentMateId: "firstmate" } : l)) });
    return true;
  }

  charterPath(mateId: string): string {
    return join(this.chartersDir, `${mateId}.md`);
  }

  ensureCharter(mateId: string, defaultText: string): string {
    const p = this.charterPath(mateId);
    if (!existsSync(p)) writeFileSync(p, defaultText, "utf8");
    return readFileSync(p, "utf8");
  }

  getCharter(mateId: string): string {
    const p = this.charterPath(mateId);
    return existsSync(p) ? readFileSync(p, "utf8") : "";
  }

  saveCharter(mateId: string, content: string): void {
    writeFileSync(this.charterPath(mateId), content, "utf8");
  }
}
