import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { FleetConfigSchema, type FleetConfig, type LaneConfig, type RepoConfig } from "./schema.ts";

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
  readonly workspacesDir: string;
  readonly shimsDir: string;
  private current: FleetConfig;

  constructor(fleetHome: string) {
    this.fleetHome = resolve(fleetHome);
    this.configPath = join(this.fleetHome, "fleet.yaml");
    this.chartersDir = join(this.fleetHome, "charters");
    this.memoryDir = join(this.fleetHome, "memory");
    this.attachmentsDir = join(this.fleetHome, "board", "attachments");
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
      "# First Mate Charter\n\nYou are First Mate, the captain's top-level orchestrator across engineering and personal tasks.\n- Handle quick reads, checks, and small bounded edits inline.\n- Dispatch parallel isolated Workers for repo changes and heavy verification.\n- Interrupt the captain only for real decisions, approvals, or milestone proof.\n",
    );
    return initial;
  }

  private writeConfig(cfg: FleetConfig): void {
    writeFileSync(this.configPath, stringifyYaml(cfg), { mode: 0o600 });
  }

  get(): FleetConfig {
    return this.current;
  }

  update(patch: Partial<FleetConfig>): FleetConfig {
    this.current = FleetConfigSchema.parse({ ...this.current, ...patch });
    this.writeConfig(this.current);
    return this.current;
  }

  upsertRepo(repo: RepoConfig): RepoConfig {
    const idx = this.current.repos.findIndex((r) => r.id === repo.id);
    const repos = [...this.current.repos];
    if (idx >= 0) repos[idx] = repo;
    else repos.push(repo);
    this.update({ repos });
    return repo;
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
    this.update({ lanes: next });
    return true;
  }

  charterPath(mateId: string): string {
    return join(this.chartersDir, `${mateId}.md`);
  }

  ensureCharter(mateId: string, fallback: string): string {
    const p = this.charterPath(mateId);
    if (!existsSync(p)) {
      writeFileSync(p, fallback, "utf8");
    }
    return readFileSync(p, "utf8");
  }

  getCharter(mateId: string): string {
    const p = this.charterPath(mateId);
    if (!existsSync(p)) return "";
    return readFileSync(p, "utf8");
  }

  saveCharter(mateId: string, content: string): void {
    writeFileSync(this.charterPath(mateId), content, "utf8");
  }
}
