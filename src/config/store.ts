import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { fleetConfigSchema, type FleetConfig, type HostConfig, type LaneConfig, type RepoConfig, type SourceConfig } from "./schema.ts";

export const expandHome = (raw: string) => (raw === "~" ? homedir() : raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : resolve(raw));
export const resolveFleetHome = (explicitHome?: string) => expandHome(explicitHome ?? process.env["FLEET_HOME"] ?? "~/.fleet-v4");
const upsertById = <T extends { readonly id: string }>(items: readonly T[], item: T) => items.some((x) => x.id === item.id) ? items.map((x) => (x.id === item.id ? item : x)) : [...items, item];
const LEGACY_BACKGROUND_TIERS = ["compact", "dreaming", "decisions", "initiatives", "titles"] as const;

export interface TierMigrationNotice { readonly from: readonly string[]; readonly lanes: number }

const isLegacyTier = (t: string) => LEGACY_BACKGROUND_TIERS.some((l) => l === t);
const withBackgroundLanes = (lanes: FleetConfig["lanes"]) => lanes.map((l) => (isLegacyTier(l.tier) ? { ...l, tier: "background" } : l));

function foldLegacyBackgroundTiers(tiers: FleetConfig["tiers"], lanes: FleetConfig["lanes"]) {
  const legacy = LEGACY_BACKGROUND_TIERS.filter((t) => tiers[t]), movedLanes = lanes.filter((l) => isLegacyTier(l.tier));
  if (!legacy.length && !movedLanes.length) return null;
  const rest = Object.fromEntries(Object.entries(tiers).filter(([t]) => t !== "background" && !legacy.some((l) => l === t)));
  const chain = [...new Set([tiers["background"], ...legacy.map((t) => tiers[t])].flatMap((e) => e?.chain ?? []))], useTypeSafe = tiers["background"]?.useTypeSafe ?? tiers["decisions"]?.useTypeSafe;
  const background = { ...(chain.length ? { chain } : {}), ...(useTypeSafe === undefined ? {} : { useTypeSafe }) };
  return { legacy, movedLanes: movedLanes.length, lanes: withBackgroundLanes(lanes), tiers: Object.keys(background).length ? { ...rest, background } : rest };
}

export class ConfigStore {
  readonly fleetHome: string; readonly configPath: string; readonly chartersDir: string; readonly memoryDir: string;
  readonly attachmentsDir: string; readonly evidenceDir: string; readonly reposDir: string; readonly workspacesDir: string; readonly shimsDir: string;
  migratedTiers: TierMigrationNotice | null = null;
  private current: FleetConfig; private lastMtimeMs = 0;

  constructor(fleetHome: string) {
    this.fleetHome = resolve(fleetHome); this.configPath = join(this.fleetHome, "fleet.yaml"); this.chartersDir = join(this.fleetHome, "charters");
    this.memoryDir = join(this.fleetHome, "memory"); this.attachmentsDir = join(this.fleetHome, "board", "attachments"); this.evidenceDir = join(this.fleetHome, "board", "evidence");
    this.reposDir = join(this.fleetHome, "repos"); this.workspacesDir = join(this.fleetHome, "workspaces"); this.shimsDir = join(this.fleetHome, "shims");
    for (const dir of [this.fleetHome, this.chartersDir, join(this.memoryDir, "global"), join(this.memoryDir, "lanes"), join(this.memoryDir, "dreamer_runs", "heartbeat", "daily"), this.attachmentsDir, join(this.fleetHome, "harness"), this.reposDir, this.workspacesDir, this.shimsDir]) mkdirSync(dir, { recursive: true });
    this.current = this.loadOrInit();
  }

  private defaultLocalHost(): HostConfig { const id = hostname().split(".")[0] || "local"; return { id, label: `${id} (local)`, sshTarget: null, fleetHome: this.fleetHome, enabled: true, tags: ["local", "primary"], maxConcurrentWorkers: 8, heavyCommandSlots: 2 }; }

  voiceHosts = (hosts = this.get().hosts): HostConfig[] => {
    if (hosts.some(host => !host.sshTarget)) return hosts;
    return [...hosts, { ...this.defaultLocalHost(), id: "@local" }];
  };

  private readonly schema = fleetConfigSchema(hosts => this.voiceHosts(hosts));

  private parseDisk(startup = false): FleetConfig {
    const parsed = this.schema.parse(parseYaml(readFileSync(this.configPath, "utf8")) ?? {}), cfg = { ...parsed, dataDir: parsed.dataDir || this.fleetHome };
    if (cfg.repos.some((r) => r.cloneHostId === undefined)) { cfg.repos = cfg.repos.map((r) => (r.cloneHostId !== undefined ? r : { ...r, cloneHostId: r.hostId, hostId: ["fleet-v4", "cleo"].includes(r.id) ? "" : r.hostId })); this.writeConfig(cfg); }
    if (!startup) cfg.lanes = withBackgroundLanes(cfg.lanes);
    const folded = startup ? foldLegacyBackgroundTiers(cfg.tiers, cfg.lanes) : null;
    if (folded) {
      cfg.tiers = folded.tiers; cfg.lanes = folded.lanes;
      this.migratedTiers = { from: folded.legacy, lanes: folded.movedLanes };
      this.writeConfig(cfg);
      console.info(`Fleet moved model tier overrides ${folded.legacy.join(", ")} into the Background tier${folded.movedLanes ? ` and moved ${folded.movedLanes} ${folded.movedLanes === 1 ? "lane" : "lanes"} onto it` : ""}`);
    }
    return cfg;
  }

  private loadOrInit(): FleetConfig {
    if (existsSync(this.configPath)) { try { this.lastMtimeMs = statSync(this.configPath).mtimeMs; } catch {} return this.parseDisk(true); }
    const initial = this.schema.parse({ dataDir: this.fleetHome, hosts: [this.defaultLocalHost()], lanes: [], repos: [] });
    this.writeConfig(initial);
    this.ensureCharter("firstmate", "# First Mate Charter\n\nYou are First Mate, the captain's top-level orchestrator across engineering, infrastructure, and personal operations.\n- Keep Fleet healthy: proactively notice unconfigured repos, broken credentials, or unreachable machines, and offer or apply fixes.\n- Handle quick reads, diagnostics, configuration, and small bounded edits inline.\n- Dispatch parallel isolated Workers across local and remote SSH machines for repo changes and heavy verification.\n- Interrupt the captain only for real decisions, irreversible external actions, or milestone proof.\n");
    return initial;
  }

  private writeConfig(cfg: FleetConfig) {
    const staged = `${this.configPath}.${process.pid}.tmp`;
    try { writeFileSync(staged, stringifyYaml(cfg), { mode: 0o600 }); renameSync(staged, this.configPath); } catch (error) { rmSync(staged, { force: true }); throw error; }
    try { this.lastMtimeMs = statSync(this.configPath).mtimeMs; } catch {}
  }

  reloadIfChanged(): boolean {
    if (!existsSync(this.configPath)) return false;
    try { const mtime = statSync(this.configPath).mtimeMs; if (mtime <= this.lastMtimeMs) return false; this.current = this.parseDisk(); this.lastMtimeMs = mtime; return true; } catch { return false; }
  }

  get = (): FleetConfig => { this.reloadIfChanged(); return this.current; };
  update(patch: Partial<FleetConfig>): FleetConfig { const next = this.schema.parse({ ...this.current, ...patch }); this.writeConfig(next); this.current = next; return next; }
  getLocalHost = (): HostConfig => this.current.hosts.find((h) => !h.sshTarget) ?? this.defaultLocalHost();
  getHost = (hostId?: string | null): HostConfig => (hostId && this.current.hosts.find((h) => h.id === hostId)) || this.getLocalHost();
  upsertHost(host: HostConfig): HostConfig { this.update({ hosts: upsertById(this.current.hosts, host) }); return host; }
  deleteHost(hostId: string): boolean { if (!this.current.hosts.find((h) => h.id === hostId)?.sshTarget) return false; this.update({ hosts: this.current.hosts.filter((h) => h.id !== hostId) }); return true; }
  managedRepoPath(repoId: string, hostId?: string): string { const host = this.getHost(hostId); return host.sshTarget ? `${(host.fleetHome || "~/.fleet-v4").replace(/\/+$/u, "")}/repos/${repoId}` : join(this.reposDir, repoId); }
  executionRepo = (repo: RepoConfig, hostId?: string | null): RepoConfig => !hostId || this.getHost(repo.cloneHostId ?? repo.hostId).id === hostId ? repo : { ...repo, path: this.managedRepoPath(repo.id, hostId) };
  isManagedRepo(repo: RepoConfig): boolean { const expected = this.managedRepoPath(repo.id, repo.cloneHostId ?? repo.hostId); return !this.getHost(repo.cloneHostId ?? repo.hostId).sshTarget ? expandHome(repo.path) === expandHome(expected) : repo.path === expected || (expected.startsWith("~/") && repo.path.endsWith(expected.slice(1))); }
  upsertRepo(repo: RepoConfig): RepoConfig {
    const repos = this.get().repos;
    const deploy = Object.hasOwn(repo, "deploy") ? repo.deploy : repos.find((prev) => prev.id === repo.id)?.deploy;
    const normalized: RepoConfig = { ...repo, cloneHostId: repo.cloneHostId ?? repo.hostId, source: repo.source || repo.path, deploy };
    this.update({ repos: upsertById(repos, normalized) });
    return normalized;
  }
  deleteRepo(repoId: string): boolean { const next = this.current.repos.filter((r) => r.id !== repoId); if (next.length === this.current.repos.length) return false; this.update({ repos: next }); return true; }
  getRepo = (repoId: string) => this.get().repos.find((r) => r.id === repoId);

  upsertSource(input: Omit<SourceConfig, "id"> & { id?: string }): SourceConfig {
    const { sources } = this.get();
    let id = input.id;
    if (!id) {
      const slug = input.name.toLowerCase().replace(/[^a-z0-9]+/gu, "-").slice(0, 54).replace(/^-|-$/gu, "") || "source";
      id = slug;
      for (let n = 2; sources.some((s) => s.id === id); n++) id = `${slug}-${n}`;
    }
    const source = { ...input, id };
    this.update({ sources: upsertById(sources, source) });
    return source;
  }

  deleteSource(id: string): boolean {
    const { sources } = this.get(), next = sources.filter((s) => s.id !== id);
    if (next.length === sources.length) return false;
    this.update({ sources: next });
    return true;
  }

  unlinkSourceSecret(name: string) {
    const { sources } = this.get();
    if (sources.some((s) => s.secrets.includes(name))) this.update({ sources: sources.map((s) => ({ ...s, secrets: s.secrets.filter((key) => key !== name) })) });
  }

  upsertLane(lane: LaneConfig, charterText?: string): LaneConfig {
    if (lane.id === "firstmate" || lane.id === "dreamer") throw new Error(`${lane.id} is not a lane`);
    lane = withBackgroundLanes([lane])[0]!;
    const lanes = upsertById(this.current.lanes, lane), seen = new Set([lane.id]);
    for (let parent = lane.parentMateId; parent && parent !== "firstmate"; ) {
      if (seen.has(parent)) throw new Error("Lane hierarchy cannot contain a cycle");
      seen.add(parent);
      const ancestor = lanes.find((l) => l.id === parent); if (!ancestor) throw new Error(`Unknown parent mate: ${parent}`);
      parent = ancestor.parentMateId;
    }
    this.update({ lanes }); mkdirSync(join(this.memoryDir, "lanes", lane.id), { recursive: true });
    if (charterText !== undefined) this.saveCharter(lane.id, charterText);
    else this.ensureCharter(lane.id, `# ${lane.name} Lane Charter\n\n${lane.description || `Domain owner for ${lane.name}.`}\n\n- Operate on autopilot for routine verified changes within your allowed repos.\n- Escalate product trade-offs, breaking changes, or external commitments one level to your parent mate.\n`);
    return lane;
  }

  deleteLane(laneId: string): boolean {
    const next = this.current.lanes.filter((l) => l.id !== laneId);
    if (next.length === this.current.lanes.length) return false;
    this.update({ lanes: next.map((l) => (l.parentMateId === laneId ? { ...l, parentMateId: "firstmate" } : l)) });
    return true;
  }

  charterPath = (mateId: string) => join(this.chartersDir, `${mateId}.md`);
  ensureCharter(mateId: string, defaultText: string): string { const p = this.charterPath(mateId); if (!existsSync(p)) writeFileSync(p, defaultText, "utf8"); return readFileSync(p, "utf8"); }
  getCharter = (mateId: string) => { const p = this.charterPath(mateId); return existsSync(p) ? readFileSync(p, "utf8") : ""; };
  saveCharter = (mateId: string, content: string) => { writeFileSync(this.charterPath(mateId), content, "utf8"); };
}
