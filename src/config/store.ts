import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import { fleetConfigSchema, type FleetConfig, type HostConfig, type RepoConfig, type SourceConfig } from "./schema.ts";
import { expandHome } from "./home.ts";

export { expandHome, resolveFleetHome } from "./home.ts";
const upsertById = <T extends { readonly id: string }>(items: readonly T[], item: T) => items.some((x) => x.id === item.id) ? items.map((x) => (x.id === item.id ? item : x)) : [...items, item];
const withProjectDefaults = (host: HostConfig): HostConfig =>
  host.id === "drivecentric-vm" && !host.allowedProjects ? { ...host, allowedProjects: ["drivecentric"] } : host;
const LEGACY_BACKGROUND_TIERS = ["compact", "dreaming", "decisions", "initiatives", "titles"] as const;

export interface TierMigrationNotice { readonly from: readonly string[] }

const legacyLanes = z.array(z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/u),
  allowedRepos: z.array(z.string()).default([]),
}));

function foldLegacyBackgroundTiers(tiers: FleetConfig["tiers"]) {
  const legacy = LEGACY_BACKGROUND_TIERS.filter((t) => tiers[t]);
  if (!legacy.length) return null;
  const rest = Object.fromEntries(Object.entries(tiers).filter(([t]) => t !== "background" && !legacy.some((l) => l === t)));
  const chain = [...new Set([tiers["background"], ...legacy.map((t) => tiers[t])].flatMap((e) => e?.chain ?? []))], useTypeSafe = tiers["background"]?.useTypeSafe ?? tiers["decisions"]?.useTypeSafe;
  const background = { ...(chain.length ? { chain } : {}), ...(useTypeSafe === undefined ? {} : { useTypeSafe }) };
  return { legacy, tiers: Object.keys(background).length ? { ...rest, background } : rest };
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
    for (const dir of [this.fleetHome, this.chartersDir, join(this.memoryDir, "global"), join(this.chartersDir, "projects"), join(this.memoryDir, "dreamer_runs", "heartbeat", "daily"), this.attachmentsDir, join(this.fleetHome, "harness"), this.reposDir, this.workspacesDir, this.shimsDir]) mkdirSync(dir, { recursive: true });
    this.current = this.loadOrInit();
  }

  private defaultLocalHost(): HostConfig { const id = hostname().split(".")[0] || "local"; return { id, label: `${id} (local)`, sshTarget: null, fleetHome: this.fleetHome, enabled: true, tags: ["local", "primary"], maxConcurrentWorkers: 8, heavyCommandSlots: 2 }; }

  voiceHosts = (hosts = this.get().hosts): HostConfig[] => {
    if (hosts.some(host => !host.sshTarget)) return hosts;
    return [...hosts, { ...this.defaultLocalHost(), id: "@local" }];
  };

  private readonly schema = fleetConfigSchema(hosts => this.voiceHosts(hosts));

  private createProjectCharter(id: string, text: string): boolean {
    const target = this.projectCharterPath(id), staged = `${target}.${process.pid}.tmp`;
    try {
      writeFileSync(staged, text, { mode: 0o600 });
      linkSync(staged, target);
      return true;
    } catch (error) {
      if (existsSync(target)) return false;
      throw error;
    } finally { rmSync(staged, { force: true }); }
  }

  private migrateCharters(lanes: unknown, repos: RepoConfig[]) {
    const single = new Map<string, { id: string; text: string }[]>(), review: { id: string; text: string }[] = [];
    for (const lane of legacyLanes.parse(lanes)) {
      const text = this.getCharter(lane.id);
      if (!text.trim()) continue;
      const [only] = lane.allowedRepos;
      if (lane.allowedRepos.length === 1 && repos.some(r => r.id === only)) single.set(only!, [...single.get(only!) ?? [], { id: lane.id, text }]);
      else review.push({ id: lane.id, text });
    }
    for (const [project, group] of single) {
      if (group.length === 1 && this.createProjectCharter(project, group[0]!.text)) continue;
      review.push(...group);
    }
    for (const { id, text } of review) {
      const marker = `## Legacy lane charter: ${id}`, current = this.getCharter("firstmate");
      if (!current.split("\n").includes(marker)) this.saveCharter("firstmate", `${current.trimEnd()}\n\n${marker}\nReview this retired lane guidance and move project-specific rules into project charters.\n\n${text.trim()}\n`.trimStart());
    }
  }

  private parseDisk(startup = false): FleetConfig {
    const raw = parseYaml(readFileSync(this.configPath, "utf8")) ?? {};
    const parsed = this.schema.parse(raw), cfg = { ...parsed, dataDir: parsed.dataDir || this.fleetHome };
    const hasLanes = startup && raw.lanes;
    if (hasLanes) this.migrateCharters(raw.lanes, cfg.repos);
    cfg.hosts = parsed.hosts.map(withProjectDefaults);
    const upgradeHosts = cfg.hosts.some((host, index) => host !== parsed.hosts[index]);
    const upgradeRepos = cfg.repos.some(r => r.cloneHostId === undefined);
    if (upgradeRepos) cfg.repos = cfg.repos.map(r => r.cloneHostId !== undefined ? r : { ...r, cloneHostId: r.hostId, hostId: ["fleet-v4", "cleo"].includes(r.id) ? "" : r.hostId });
    const folded = startup ? foldLegacyBackgroundTiers(cfg.tiers) : null;
    if (folded) {
      cfg.tiers = folded.tiers;
      this.migratedTiers = { from: folded.legacy };
      console.info(`Fleet moved model tier overrides ${folded.legacy.join(", ")} into the Background tier`);
    }
    if (hasLanes || upgradeHosts || upgradeRepos || folded) this.writeConfig(cfg);
    return cfg;
  }

  private loadOrInit(): FleetConfig {
    if (existsSync(this.configPath)) { this.lastMtimeMs = statSync(this.configPath).mtimeMs; return this.parseDisk(true); }
    const initial = this.schema.parse({ dataDir: this.fleetHome, hosts: [this.defaultLocalHost()], repos: [] });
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
  upsertHost(host: HostConfig): HostConfig {
    const hosts = this.get().hosts;
    const allowedProjects = host.allowedProjects ?? hosts.find(h => h.id === host.id)?.allowedProjects;
    const updated = withProjectDefaults({ ...host, allowedProjects });
    this.update({ hosts: upsertById(hosts, updated) });
    return updated;
  }
  deleteHost(hostId: string): boolean { if (!this.current.hosts.find((h) => h.id === hostId)?.sshTarget) return false; this.update({ hosts: this.current.hosts.filter((h) => h.id !== hostId) }); return true; }
  managedRepoPath(repoId: string, hostId?: string): string { const host = this.getHost(hostId); return host.sshTarget ? `${(host.fleetHome || "~/.fleet-v4").replace(/\/+$/u, "")}/repos/${repoId}` : join(this.reposDir, repoId); }
  executionRepo = (repo: RepoConfig, hostId?: string | null): RepoConfig => !hostId || this.getHost(repo.cloneHostId ?? repo.hostId).id === hostId ? repo : { ...repo, path: this.managedRepoPath(repo.id, hostId) };
  isManagedRepo(repo: RepoConfig): boolean { const expected = this.managedRepoPath(repo.id, repo.cloneHostId ?? repo.hostId); return !this.getHost(repo.cloneHostId ?? repo.hostId).sshTarget ? expandHome(repo.path) === expandHome(expected) : repo.path === expected || (expected.startsWith("~/") && repo.path.endsWith(expected.slice(1))); }
  upsertRepo(repo: RepoConfig): RepoConfig {
    const repos = this.get().repos;
    const deploy = Object.hasOwn(repo, "deploy") ? repo.deploy : repos.find((prev) => prev.id === repo.id)?.deploy;
    const previous = repos.find((prev) => prev.id === repo.id);
    const pinMachine = repo.pinMachine ?? previous?.pinMachine;
    if (pinMachine && !this.current.hosts.some(h => h.id === repo.hostId)) throw Error(`Specify a registered machine for pinned project ${repo.id}.`);
    const normalized: RepoConfig = { ...repo, pinMachine, cloneHostId: repo.cloneHostId ?? repo.hostId, source: repo.source || repo.path, deploy };
    this.update({ repos: upsertById(repos, normalized) });
    if (previous && (previous.source || previous.path) !== normalized.source) this.archiveProjectCharter(repo.id);
    return normalized;
  }
  deleteRepo(repoId: string): boolean { const next = this.current.repos.filter((r) => r.id !== repoId); if (next.length === this.current.repos.length) return false; this.update({ repos: next }); this.archiveProjectCharter(repoId); return true; }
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

  private projectCharterPath = (id: string) => join(this.chartersDir, "projects", `${encodeURIComponent(id)}.md`);
  private archiveProjectCharter(id: string) {
    const path = this.projectCharterPath(id);
    if (!existsSync(path)) return;
    const dir = join(this.chartersDir, "archive");
    mkdirSync(dir, { recursive: true });
    renameSync(path, join(dir, `${encodeURIComponent(id)}-${Date.now()}.md`));
  }
  getProjectCharter(id: string): string {
    const path = this.projectCharterPath(id);
    return existsSync(path) ? readFileSync(path, "utf8") : "";
  }
  saveProjectCharter(id: string, content: string) {
    if (!this.getRepo(id)) throw new Error(`Unknown project: ${id}`);
    writeFileSync(this.projectCharterPath(id), content, "utf8");
  }
  projectGuidance(repos = this.get().repos): string {
    return repos.map(repo => {
      const charter = this.getProjectCharter(repo.id);
      return charter ? `Project: ${repo.id}\n${charter}` : "";
    }).filter(Boolean).join("\n\n");
  }

  charterPath = (mateId: string) => join(this.chartersDir, `${mateId}.md`);
  ensureCharter(mateId: string, defaultText: string): string { const p = this.charterPath(mateId); if (!existsSync(p)) writeFileSync(p, defaultText, "utf8"); return readFileSync(p, "utf8"); }
  getCharter = (mateId: string) => { const p = this.charterPath(mateId); return existsSync(p) ? readFileSync(p, "utf8") : ""; };
  saveCharter = (mateId: string, content: string) => { writeFileSync(this.charterPath(mateId), content, "utf8"); };
}
