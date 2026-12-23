import { z } from "zod";
import { DiscordConfigSchema } from "../discord/types.ts";
import { SECRET_NAME_RE } from "../security/secretName.ts";

export const DeploySchema = z.object({
  liveVersion: z.string().trim().min(1), smoke: z.string().trim().min(1), health: z.string().trim().min(1),
  windowMinutes: z.number().positive().default(30), timeoutMinutes: z.number().positive().default(30),
  refreshOnMerge: z.boolean().optional(),
});
export type DeployConfig = z.infer<typeof DeploySchema>;

export const RepoConfigSchema = z.object({
  id: z.string().min(1), name: z.string().min(1), source: z.string().default(""), path: z.string().min(1),
  hostId: z.string().default(""), pinMachine: z.boolean().optional(), cloneHostId: z.string().optional(), baseBranch: z.string().default("main"),
  cowPaths: z.array(z.string()).default(["node_modules", ".venv", "target"]),
  startupScript: z.string().default(""),
  deploy: DeploySchema.optional(),
  lastSync: z.object({ at: z.number(), state: z.string() }).optional(),
});
export type RepoConfig = z.infer<typeof RepoConfigSchema>;

export const SourceConfigSchema = z.object({
  id: z.string().max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
  name: z.string().trim().min(1), notes: z.string().default(""),
  secrets: z.array(z.string().regex(SECRET_NAME_RE)).default([]),
});
export type SourceConfig = z.infer<typeof SourceConfigSchema>;

export const HostConfigSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/iu), label: z.string().min(1), sshTarget: z.string().nullable().default(null),
  fleetHome: z.string().default("~/.fleet-v4"), enabled: z.boolean().default(true), tags: z.array(z.string()).default([]),
  allowedProjects: z.array(z.string().trim().min(1)).optional(),
  maxConcurrentWorkers: z.number().int().positive().default(8), heavyCommandSlots: z.number().int().positive().default(2),
});
export type HostConfig = z.infer<typeof HostConfigSchema>;
export const allowsWorker = (repo: RepoConfig, host: HostConfig) =>
  (!repo.pinMachine || repo.hostId === host.id) && (!host.allowedProjects || host.allowedProjects.includes(repo.id));

export const voiceHome = (host: HostConfig) => (host.fleetHome.trim() || "~/.fleet-v4").replace(/\/+$/u, "") || "/";
export const voiceDestination = (host: HostConfig) => JSON.stringify([host.id, host.sshTarget || null, voiceHome(host)]);

export const RoutingTierSchema = z.object({ chain: z.array(z.string()).min(1).optional(), useTypeSafe: z.boolean().optional() });

const VoiceModelSchema = z.enum(["nano", "full"]);
const VoiceSelectionSchema = z.object({ model: VoiceModelSchema, destination: z.string() });
const VoiceSchema = z.object({ provider: z.enum(["local", "groq"]).default("local"), host: z.string().default(""), active: z.record(z.string(), VoiceSelectionSchema).default({}) });
const FleetConfigInputSchema = z.object({
  voice: VoiceSchema.prefault({}),
  discord: DiscordConfigSchema.prefault({}),
  sources: z.array(SourceConfigSchema).default([]),
  dataDir: z.string().default(""), host: z.string().default("127.0.0.1"), port: z.number().int().positive().default(4100),
  piAuthPath: z.string().default("~/.pi/agent/auth.json"), piTiersPath: z.string().default("~/.pi/agent/tiers.json"),
  jevModel: z.string().default("jev-latest"), jevThreshold: z.number().min(0).max(1).default(0.6),
  hosts: z.array(HostConfigSchema).default([]), reviewAcpHosts: z.array(z.string().min(1)).optional(),
  repos: z.array(RepoConfigSchema).default([]), tiers: z.record(z.string(), RoutingTierSchema).superRefine((tiers, ctx) => {
    for (const [key, tier] of Object.entries(tiers)) if (!tier.chain && !((key === "background" || key === "decisions") && tier.useTypeSafe !== undefined)) ctx.addIssue({ code: "custom", path: [key, "chain"], message: "chain is required" });
  }).default({}),
});
export const fleetConfigSchema = (voiceHosts: (hosts: HostConfig[]) => HostConfig[]) => FleetConfigInputSchema.transform(config => {
  const hosts = voiceHosts(config.hosts);
  const active = Object.fromEntries(Object.entries(config.voice.active).flatMap(([id, selection]) =>
    hosts.some(host => host.id === id && voiceDestination(host) === selection.destination) ? [[id, selection] as const] : []));
  return { ...config, voice: { ...config.voice, active } };
});
export type FleetConfig = z.infer<ReturnType<typeof fleetConfigSchema>>;
