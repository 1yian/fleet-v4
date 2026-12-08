import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import {
  FleetConfigSchema,
  type FleetConfig,
  type HostConfig,
  type LaneConfig,
  type RepoConfig,
} from "./schema.ts";

export function expandHome(raw: string): string {
  if (raw === "~") return homedir();
  if (raw.startsWith("~/")) return join(homedir(), raw.slice(2));
  return resolve(raw);
}

export function resolveFleetHome(explicitHome?: string): string {
  const raw = explicitHome ?? process.env["FLEET_HOME"] ?? "~/.fleet-v4";
  return expandHome(raw);
}

export class ConfigStore {
  readonly fleetHome: string;
  readonly configPath: string;
  readonly chartersDir: string;
  readonly memoryDir: string;
  readonly attachmentsDir: string;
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
    this.reposDir = join(this.fleetHome, "repos");
    this.workspacesDir = join(this.fleetHome, "workspaces");
    this.shimsDir = join(this.fleetHome, "shims");
    this.ensureDirectories();
    this.current = this.loadOrInit();
  }

  private ensureDirectories(): void {
    for (const dir of [
      this.fleetHome,
      this.chartersDir,
      join(this.memoryDir, "global"),
      join(this.memoryDir, "lanes"),
      join(this.memoryDir, "dreamer_runs", "heartbeat"),
      join(this.memoryDir, "dreamer_runs", "heartbeat", "daily"),
      join(this.fleetHome, "board"),
      this.attachmentsDir,
      join(this.fleetHome, "harness"),
      this.reposDir,
      this.workspacesDir,
      this.shimsDir,
    ]) {
      mkdirSync(dir, { recursive: true });
    }
  }

  private loadOrInit(): FleetConfig {
    if (existsSync(this.configPath)) {
      const raw = parseYaml(readFileSync(this.configPath, "utf8")) ?? {};
      const parsed = FleetConfigSchema.parse(raw);
      try {
        this.lastMtimeMs = statSync(this.configPath).mtimeMs;
      } catch {}
      return {
        ...parsed,
        dataDir: parsed.dataDir || this.fleetHome,
      };
    }
    const localHost = hostname().split(".")[0] || "local";
    const initial = FleetConfigSchema.parse({
      dataDir: this.fleetHome,
      hosts: [
        {
          id: localHost,
          label: `${localHost} (local)`,
          sshTarget: null,
          fleetHome: this.fleetHome,
          enabled: true,
          tags: ["local", "primary"],
          maxConcurrentWorkers: 8,
          heavyCommandSlots: 2,
        },
      ],
      lanes: [],
      repos: [],
    });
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
      const raw = parseYaml(readFileSync(this.configPath, "utf8")) ?? {};
      const parsed = FleetConfigSchema.parse(raw);
      this.current = {
        ...parsed,
        dataDir: parsed.dataDir || this.fleetHome,
      };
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
    const local = this.current.hosts.find((h) => !h.sshTarget);
    if (local) return local;
    const localId = hostname().split(".")[0] || "local";
    return {
      id: localId,
      label: `${localId} (local)`,
      sshTarget: null,
      fleetHome: this.fleetHome,
      enabled: true,
      tags: ["local"],
      maxConcurrentWorkers: 8,
      heavyCommandSlots: 2,
    };
  }

  getHost(hostId?: string | null): HostConfig {
    if (hostId) {
      const found = this.current.hosts.find((h) => h.id === hostId);
      if (found) return found;
    }
    return this.getLocalHost();
  }

  upsertHost(host: HostConfig): HostConfig {
    const idx = this.current.hosts.findIndex((h) => h.id === host.id);
    const hosts = [...this.current.hosts];
    if (idx >= 0) hosts[idx] = host;
    else hosts.push(host);
    this.update({ hosts });
    return host;
  }

  deleteHost(hostId: string): boolean {
    const target = this.current.hosts.find((h) => h.id === hostId);
    if (!target || !target.sshTarget) return false;
    const next = this.current.hosts.filter((h) => h.id !== hostId);
    if (next.length === this.current.hosts.length) return false;
    this.update({ hosts: next });
    return true;
  }

  managedRepoPath(repoId: string, hostId?: string): string {
    const host = this.getHost(hostId);
    if (!host.sshTarget) {
      return join(this.reposDir, repoId);
    }
    const base = (host.fleetHome || "~/.fleet-v4").replace(/\/+$/u, "");
    return `${base}/repos/${repoId}`;
  }

  upsertRepo(repo: RepoConfig): RepoConfig {
    const hostId = repo.hostId || this.getLocalHost().id;
    const normalized: RepoConfig = {
      ...repo,
      hostId,
      source: repo.source || repo.path,
      path: repo.path,
    };
    const idx = this.current.repos.findIndex((r) => r.id === normalized.id);
    const repos = [...this.current.repos];
    if (idx >= 0) repos[idx] = normalized;
    else repos.push(normalized);
    this.update({ repos });
    return normalized;
  }

  deleteRepo(repoId: string): boolean {
    const next = this.current.repos.filter((r) => r.id !== repoId);
    if (next.length === this.current.repos.length) return false;
    this.update({ repos: next });
    return true;
  }

  getRepo(repoId: string): RepoConfig | undefined {
    return this.current.repos.find((r) => r.id === repoId);
  }

  upsertLane(lane: LaneConfig, charterText?: string): LaneConfig {
    const idx = this.current.lanes.findIndex((l) => l.id === lane.id);
    const lanes = [...this.current.lanes];
    const seen = new Set([lane.id]);
    if (lane.id === "firstmate") throw new Error("First Mate is not a lane");
    for (let parent = lane.parentMateId; parent && parent !== "firstmate"; ) {
      if (seen.has(parent)) throw new Error("Lane hierarchy cannot contain a cycle");
      seen.add(parent);
      const ancestor = lanes.find((l) => l.id === parent);
      if (!ancestor) throw new Error(`Unknown parent mate: ${parent}`);
      parent = ancestor.parentMateId;
    }
    if (idx >= 0) lanes[idx] = lane;
    else lanes.push(lane);
    this.update({ lanes });
    mkdirSync(join(this.memoryDir, "lanes", lane.id), { recursive: true });
    if (charterText !== undefined) {
      this.saveCharter(lane.id, charterText);
    } else {
      this.ensureCharter(
        lane.id,
        `# ${lane.name} Lane Charter\n\n${lane.description || `Domain owner for ${lane.name}.`}\n\n- Operate on autopilot for routine verified changes within your allowed repos.\n- Escalate product trade-offs, breaking changes, or external commitments to First Mate or the captain.\n`,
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
    if (!existsSync(p)) {
      writeFileSync(p, defaultText, "utf8");
    }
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
