import { z } from "zod";

export const MERGE_POLICIES = ["auto", "ask_on_breaking", "ask_always"] as const;
export type MergePolicy = (typeof MERGE_POLICIES)[number];

export const RepoConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  source: z.string().default(""),
  path: z.string().min(1),
  hostId: z.string().default(""),
  cloneHostId: z.string().optional(),
  lastSync: z.object({ at: z.number(), state: z.string() }).optional(),
  publishToOrigin: z.boolean().optional(),
  baseBranch: z.string().min(1).default("main"),
  delivery: z.enum(["direct", "pr"]).default("direct"),
  mergeMethod: z.enum(["squash", "merge", "rebase"]).default("squash"),
  prCiTimeoutMs: z.number().int().positive().optional(),
  mergePolicy: z.enum(MERGE_POLICIES).default("ask_on_breaking"),
  sandbox: z.boolean().default(true),
  cowPaths: z.array(z.string().min(1)).default(["node_modules", ".venv", "target"]),
  hostChecks: z.array(z.object({ command: z.string().trim().min(1), machine: z.string().min(1).optional(), timeoutMinutes: z.number().int().min(1).max(1440).optional() })).optional(),
  fastChecks: z.array(z.string().min(1)).optional(),
  startupScript: z.string().default(""),
  rigor: z.enum(["quick", "standard", "careful"]).default("standard"),
  review_reviewer_per_round: z.enum(["same", "fresh"]).default("same"),
  maxReviewRounds: z.number().int().min(0).default(2),
});
export type RepoConfig = z.infer<typeof RepoConfigSchema>;

export const LaneConfigSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/u).refine(id => id !== "captain", "Captain is not a lane"),
  name: z.string().min(1),
  description: z.string().default(""),
  parentMateId: z.string().min(1).transform(id => id === "captain" ? "firstmate" : id).optional(),
  allowedRepos: z.array(z.string().min(1)).default([]),
  tier: z.string().default("orchestrator"),
});
export type LaneConfig = z.infer<typeof LaneConfigSchema>;

export const HostConfigSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/iu),
  label: z.string().min(1),
  sshTarget: z.string().nullable().default(null),
  fleetHome: z.string().default("~/.fleet-v4"),
  enabled: z.boolean().default(true),
  tags: z.array(z.string().min(1)).default([]),
  maxConcurrentWorkers: z.number().int().min(1).max(64).default(8),
  heavyCommandSlots: z.number().int().min(1).max(16).default(2),
});
export type HostConfig = z.infer<typeof HostConfigSchema>;

export const RoutingTierSchema = z.object({
  differentFamily: z.boolean().optional(),
  useTypeSafe: z.boolean().optional(),
  description: z.string().default(""),
  chain: z.array(z.string().min(1)).min(1),
});
export type RoutingTier = z.infer<typeof RoutingTierSchema>;

export const FleetConfigSchema = z.object({
  host: z.string().default("127.0.0.1"),
  port: z.number().int().min(1).max(65535).default(4100),
  dataDir: z.string().default(""),
  piAuthPath: z.string().default("~/.pi/agent/auth.json"),
  piTiersPath: z.string().default("~/.pi/agent/tiers.json"),
  jevModel: z.string().default("jev-latest"),
  jevThreshold: z.number().min(0).max(1).default(0.6),
  hosts: z.array(HostConfigSchema).default([]),
  lanes: z.array(LaneConfigSchema).default([]),
  repos: z.array(RepoConfigSchema).default([]),
  tiers: z.record(z.string(), RoutingTierSchema).default({}),
});
export type FleetConfig = z.infer<typeof FleetConfigSchema>;
