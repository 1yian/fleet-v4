import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createModels, type MutableModels, type Provider } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { typesafeProvider } from "@earendil-works/pi-ai/providers/typesafe";
import { xaiProvider } from "@earendil-works/pi-ai/providers/xai";
import type { Api, Credential, CredentialInfo, CredentialStore, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { expandHome } from "../config/store.ts";
import type { FleetConfig } from "../config/schema.ts";

export interface ModelSelection {
  readonly provider: string;
  readonly modelId: string;
  readonly thinkingLevel: ModelThinkingLevel;
  readonly tier: string;
  readonly family: "anthropic" | "openai" | "xai" | "other";
}

export interface AccountStatus {
  readonly id: string;
  readonly family: string;
  readonly authType: string;
  readonly healthy: boolean;
  readonly cooldownUntil: number | null;
  readonly requests: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly costUsd: number;
}

interface PiTiersFile {
  readonly accounts?: Record<string, readonly string[]>;
  readonly tiers?: Record<string, { readonly description?: string; readonly chain?: readonly string[] }>;
}

function modelFamily(provider: string): "anthropic" | "openai" | "xai" | "other" {
  if (provider.startsWith("anthropic") || provider.includes("claude")) return "anthropic";
  if (provider.startsWith("openai")) return "openai";
  if (provider.startsWith("xai")) return "xai";
  return "other";
}

function cloneProviderWithId<TApi extends Api>(base: Provider<TApi>, id: string): Provider<TApi> {
  return {
    ...base,
    id,
    name: `${base.name} (${id})`,
    getModels: () => base.getModels().map((m) => ({ ...m, provider: id })),
    getAllModels: () => (base.getAllModels ? base.getAllModels() : base.getModels()).map((m) => ({ ...m, provider: id })),
  };
}

class FileCredentialStore implements CredentialStore {
  private readonly path: string;
  private lock: Promise<void> = Promise.resolve();

  constructor(path: string) {
    this.path = path;
  }

  private readAll(): Record<string, Credential> {
    if (!existsSync(this.path)) return {};
    try {
      const raw = JSON.parse(readFileSync(this.path, "utf8")) as Record<string, Credential>;
      return typeof raw === "object" && raw !== null ? raw : {};
    } catch {
      return {};
    }
  }

  async read(providerId: string): Promise<Credential | undefined> {
    return this.readAll()[providerId];
  }

  async list(): Promise<readonly CredentialInfo[]> {
    const all = this.readAll();
    return Object.entries(all).map(([providerId, cred]) => ({
      providerId,
      type: cred.type,
    }));
  }

  async modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
  ): Promise<Credential | undefined> {
    let result: Credential | undefined;
    const prev = this.lock;
    let release!: () => void;
    this.lock = new Promise<void>((r) => {
      release = r;
    });
    await prev;
    try {
      const all = this.readAll();
      const current = all[providerId];
      const next = await fn(current);
      if (next !== undefined) {
        all[providerId] = next;
        writeFileSync(this.path, JSON.stringify(all, null, 2), { mode: 0o600 });
        result = next;
      } else {
        result = current;
      }
    } finally {
      release();
    }
    return result;
  }

  async delete(providerId: string): Promise<void> {
    await this.modify(providerId, async () => undefined);
  }
}

export class ModelRouter {
  readonly models: MutableModels;
  private readonly authPath: string;
  private readonly tiersPath: string;
  private readonly accountAliases = new Map<string, readonly string[]>();
  private readonly tierChains = new Map<string, readonly string[]>();
  private readonly cooldowns = new Map<string, number>();
  private readonly usage = new Map<
    string,
    { requests: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; costUsd: number }
  >();
  private readonly stickyByKey = new Map<string, ModelSelection>();
  private roundRobinIndex = 0;

  constructor(config: FleetConfig) {
    this.authPath = expandHome(config.piAuthPath);
    this.tiersPath = expandHome(config.piTiersPath);
    const credentials = new FileCredentialStore(this.authPath);
    this.models = createModels({ credentials });
    this.registerProviders();
    this.loadTiers(config);
  }

  private registerProviders(): void {
    const baseAnthropic = anthropicProvider();
    this.models.setProvider(baseAnthropic);
    this.models.setProvider(openaiCodexProvider());
    this.models.setProvider(typesafeProvider());
    this.models.setProvider(xaiProvider());

    if (existsSync(this.authPath)) {
      try {
        const raw = JSON.parse(readFileSync(this.authPath, "utf8")) as Record<string, unknown>;
        for (const key of Object.keys(raw)) {
          if (key.startsWith("anthropic-") && !this.models.getProvider(key)) {
            this.models.setProvider(cloneProviderWithId(baseAnthropic, key));
          }
        }
      } catch {}
    }
  }

  private loadTiers(config: FleetConfig): void {
    const defaults: Record<string, readonly string[]> = {
      orchestrator: ["anthropic/claude-sonnet-5-5:low", "openai-codex/gpt-6.2-sol:low", "anthropic/claude-opus-5-5:low"],
      default: ["openai-codex/gpt-6.2-sol:medium", "anthropic/claude-sonnet-5-5:medium"],
      deep: ["openai-codex/gpt-6.2-astra:medium", "anthropic/claude-opus-5-5:medium", "openai-codex/gpt-6.2-sol:high"],
      quick: ["openai-codex/gpt-6.1-terra:low", "openai-codex/gpt-5.6-terra:low", "anthropic/claude-haiku-4-5:low"],
      compact: ["openai-codex/gpt-6.1-terra:low", "openai-codex/gpt-5.6-terra:low", "anthropic/claude-haiku-4-5:low"],
      reviewer: ["openai-codex/gpt-6.2-sol:low", "anthropic/claude-sonnet-5-5:medium"],
    };
    for (const [name, chain] of Object.entries(defaults)) {
      this.tierChains.set(name, chain);
    }

    if (existsSync(this.tiersPath)) {
      try {
        const raw = JSON.parse(readFileSync(this.tiersPath, "utf8")) as PiTiersFile;
        if (raw.accounts) {
          for (const [alias, ids] of Object.entries(raw.accounts)) {
            this.accountAliases.set(alias, ids);
          }
        }
        if (raw.tiers) {
          for (const [name, entry] of Object.entries(raw.tiers)) {
            if (entry.chain && entry.chain.length > 0) {
              this.tierChains.set(name, entry.chain);
            }
          }
        }
      } catch {}
    }

    for (const [name, entry] of Object.entries(config.tiers)) {
      this.tierChains.set(name, entry.chain);
    }
  }

  markCooldown(providerId: string, durationMs = 120_000): void {
    this.cooldowns.set(providerId, Date.now() + durationMs);
  }

  recordUsage(
    providerId: string,
    stats: { readonly inputTokens?: number; readonly outputTokens?: number; readonly cacheReadTokens?: number; readonly costUsd?: number },
  ): void {
    const cur = this.usage.get(providerId) ?? {
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      costUsd: 0,
    };
    cur.requests += 1;
    cur.inputTokens += stats.inputTokens ?? 0;
    cur.outputTokens += stats.outputTokens ?? 0;
    cur.cacheReadTokens += stats.cacheReadTokens ?? 0;
    cur.costUsd += stats.costUsd ?? 0;
    this.usage.set(providerId, cur);
  }

  private expandEntry(spec: string): Array<{ provider: string; modelId: string; thinking: ModelThinkingLevel }> {
    const [left, thinkingRaw] = spec.split(":");
    if (!left || !left.includes("/")) return [];
    const slash = left.indexOf("/");
    const providerKey = left.slice(0, slash);
    const modelId = left.slice(slash + 1);
    const thinking = (thinkingRaw as ModelThinkingLevel | undefined) ?? "low";
    const providers = this.accountAliases.get(providerKey) ?? [providerKey];
    const rotated = [...providers];
    if (rotated.length > 1) {
      const shift = this.roundRobinIndex % rotated.length;
      this.roundRobinIndex += 1;
      rotated.push(...rotated.splice(0, shift));
    }
    return rotated.map((provider) => ({ provider, modelId, thinking }));
  }

  async resolve(
    tier: string,
    opts?: {
      readonly stickyKey?: string;
      readonly excludeFamily?: "anthropic" | "openai" | "xai" | "other";
      readonly override?: { readonly provider: string; readonly modelId: string; readonly thinkingLevel?: ModelThinkingLevel };
    },
  ): Promise<ModelSelection | null> {
    if (opts?.override) {
      const found = this.models.getModel(opts.override.provider, opts.override.modelId);
      if (found) {
        return {
          provider: found.provider,
          modelId: found.id,
          thinkingLevel: opts.override.thinkingLevel ?? "low",
          tier: "override",
          family: modelFamily(found.provider),
        };
      }
    }

    if (opts?.stickyKey) {
      const cached = this.stickyByKey.get(opts.stickyKey);
      if (cached) {
        const until = this.cooldowns.get(cached.provider) ?? 0;
        if (until <= Date.now()) return cached;
      }
    }

    const now = Date.now();
    const chain = this.tierChains.get(tier) ?? this.tierChains.get("default") ?? [];
    const available = await this.models.getAvailable();
    const availableByKey = new Map<string, Model<Api>>();
    for (const m of available) {
      availableByKey.set(`${m.provider}/${m.id}`, m);
    }

    const pickFromChain = (enforceFamily: boolean): ModelSelection | null => {
      for (const spec of chain) {
        for (const candidate of this.expandEntry(spec)) {
          if ((this.cooldowns.get(candidate.provider) ?? 0) > now) continue;
          const fam = modelFamily(candidate.provider);
          if (enforceFamily && opts?.excludeFamily && fam === opts.excludeFamily) continue;
          const exact = availableByKey.get(`${candidate.provider}/${candidate.modelId}`);
          if (exact) {
            return {
              provider: exact.provider,
              modelId: exact.id,
              thinkingLevel: candidate.thinking,
              tier,
              family: fam,
            };
          }
        }
      }
      return null;
    };

    const chosen =
      pickFromChain(true) ??
      pickFromChain(false) ??
      this.pickAnyAvailable(available, opts?.excludeFamily, tier);

    if (chosen && opts?.stickyKey) {
      this.stickyByKey.set(opts.stickyKey, chosen);
    }
    return chosen;
  }

  private pickAnyAvailable(
    available: readonly Model<Api>[],
    excludeFamily: string | undefined,
    tier: string,
  ): ModelSelection | null {
    const now = Date.now();
    const filtered = available.filter(
      (m) => (this.cooldowns.get(m.provider) ?? 0) <= now && (!excludeFamily || modelFamily(m.provider) !== excludeFamily),
    );
    const pool = filtered.length > 0 ? filtered : available;
    const first = pool[0];
    if (!first) return null;
    return {
      provider: first.provider,
      modelId: first.id,
      thinkingLevel: "low",
      tier,
      family: modelFamily(first.provider),
    };
  }

  async resolveReviewer(builderProvider: string | undefined): Promise<ModelSelection | null> {
    const excludeFamily = builderProvider ? modelFamily(builderProvider) : undefined;
    return this.resolve("reviewer", { excludeFamily });
  }

  async getAccountStatuses(): Promise<AccountStatus[]> {
    const now = Date.now();
    const statuses: AccountStatus[] = [];
    for (const provider of this.models.getProviders()) {
      const check = await this.models.checkAuth(provider.id);
      if (!check) continue;
      const cd = this.cooldowns.get(provider.id) ?? null;
      const u = this.usage.get(provider.id);
      statuses.push({
        id: provider.id,
        family: modelFamily(provider.id),
        authType: check.type ?? "unknown",
        healthy: cd === null || cd <= now,
        cooldownUntil: cd !== null && cd > now ? cd : null,
        requests: u?.requests ?? 0,
        inputTokens: u?.inputTokens ?? 0,
        outputTokens: u?.outputTokens ?? 0,
        cacheReadTokens: u?.cacheReadTokens ?? 0,
        costUsd: u?.costUsd ?? 0,
      });
    }
    return statuses;
  }

  getTierSummary(): ReadonlyArray<{ readonly name: string; readonly chain: readonly string[] }> {
    return [...this.tierChains.entries()].map(([name, chain]) => ({ name, chain }));
  }
}
