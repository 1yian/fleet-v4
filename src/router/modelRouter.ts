import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createModels, type MutableModels, type Provider } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { typesafeProvider } from "@earendil-works/pi-ai/providers/typesafe";
import { xaiProvider } from "@earendil-works/pi-ai/providers/xai";
import type { Api, Credential, CredentialInfo, CredentialStore, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { expandHome } from "../config/store.ts";
import type { FleetConfig } from "../config/schema.ts";

export type ModelFamily = "anthropic" | "openai" | "xai" | "other";

export interface ModelSelection {
  readonly provider: string;
  readonly modelId: string;
  readonly thinkingLevel: ModelThinkingLevel;
  readonly tier: string;
  readonly family: ModelFamily;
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

const DEFAULT_TIERS: Record<string, readonly string[]> = {
  orchestrator: ["anthropic/claude-sonnet-5-5:low", "openai-codex/gpt-6.2-sol:low", "anthropic/claude-opus-5-5:low"],
  default: ["openai-codex/gpt-6.2-sol:medium", "anthropic/claude-sonnet-5-5:medium"],
  deep: ["openai-codex/gpt-6.2-astra:medium", "anthropic/claude-opus-5-5:medium", "openai-codex/gpt-6.2-sol:high"],
  quick: ["openai-codex/gpt-6.1-terra:low", "openai-codex/gpt-5.6-terra:low", "anthropic/claude-haiku-4-5:low"],
  compact: ["openai-codex/gpt-6.1-terra:low", "openai-codex/gpt-5.6-terra:low", "anthropic/claude-haiku-4-5:low"],
  reviewer: ["openai-codex/gpt-6.2-sol:low", "anthropic/claude-sonnet-5-5:medium"],
};

function modelFamily(provider: string): ModelFamily {
  if (provider.startsWith("anthropic") || provider.includes("claude")) return "anthropic";
  if (provider.startsWith("openai")) return "openai";
  if (provider.startsWith("xai")) return "xai";
  return "other";
}

function readJsonFile<T>(path: string, fallback: T): T {
  if (!existsSync(path)) return fallback;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as T;
    return raw && typeof raw === "object" ? raw : fallback;
  } catch {
    return fallback;
  }
}

class FileCredentialStore implements CredentialStore {
  private lock = Promise.resolve();
  constructor(private readonly path: string) {}

  private readAll(): Record<string, Credential> {
    return readJsonFile<Record<string, Credential>>(this.path, {});
  }

  async read(providerId: string): Promise<Credential | undefined> {
    return this.readAll()[providerId];
  }

  async list(): Promise<readonly CredentialInfo[]> {
    return Object.entries(this.readAll()).map(([providerId, cred]) => ({ providerId, type: cred.type }));
  }

  async modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
  ): Promise<Credential | undefined> {
    const prev = this.lock;
    let release!: () => void;
    this.lock = new Promise<void>((r) => {
      release = r;
    });
    await prev;
    try {
      const all = this.readAll();
      const next = await fn(all[providerId]);
      if (next !== undefined) {
        all[providerId] = next;
        writeFileSync(this.path, JSON.stringify(all, null, 2), { mode: 0o600 });
        return next;
      }
      return all[providerId];
    } finally {
      release();
    }
  }

  async delete(providerId: string): Promise<void> {
    await this.modify(providerId, async () => undefined);
  }
}

export class ModelRouter {
  readonly models: MutableModels;
  private readonly accountAliases = new Map<string, readonly string[]>();
  private readonly tierChains = new Map<string, readonly string[]>(Object.entries(DEFAULT_TIERS));
  private readonly cooldowns = new Map<string, number>();
  private readonly usage = new Map<string, { requests: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; costUsd: number }>();
  private readonly stickyByKey = new Map<string, ModelSelection>();
  private roundRobinIndex = 0;

  constructor(config: FleetConfig) {
    const authPath = expandHome(config.piAuthPath);
    this.models = createModels({ credentials: new FileCredentialStore(authPath) });
    const baseAnthropic = anthropicProvider();
    for (const p of [baseAnthropic, openaiCodexProvider(), typesafeProvider(), xaiProvider()]) {
      this.models.setProvider(p);
    }
    for (const key of Object.keys(readJsonFile<Record<string, unknown>>(authPath, {}))) {
      if (key.startsWith("anthropic-") && !this.models.getProvider(key)) {
        const clone: Provider<Api> = {
          ...baseAnthropic,
          id: key,
          name: `${baseAnthropic.name} (${key})`,
          getModels: () => baseAnthropic.getModels().map((m) => ({ ...m, provider: key })),
          getAllModels: () => (baseAnthropic.getAllModels?.() ?? baseAnthropic.getModels()).map((m) => ({ ...m, provider: key })),
        };
        this.models.setProvider(clone);
      }
    }
    const tiersFile = readJsonFile<{
      accounts?: Record<string, readonly string[]>;
      tiers?: Record<string, { chain?: readonly string[] }>;
    }>(expandHome(config.piTiersPath), {});
    for (const [alias, ids] of Object.entries(tiersFile.accounts ?? {})) this.accountAliases.set(alias, ids);
    for (const [name, entry] of Object.entries(tiersFile.tiers ?? {})) {
      if (entry.chain?.length) this.tierChains.set(name, entry.chain);
    }
    for (const [name, entry] of Object.entries(config.tiers)) this.tierChains.set(name, entry.chain);
  }

  markCooldown(providerId: string, durationMs = 120_000): void {
    this.cooldowns.set(providerId, Date.now() + durationMs);
  }

  recordUsage(
    providerId: string,
    stats: { readonly inputTokens?: number; readonly outputTokens?: number; readonly cacheReadTokens?: number; readonly costUsd?: number },
  ): void {
    const cur = this.usage.get(providerId) ?? { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0 };
    cur.requests += 1;
    cur.inputTokens += stats.inputTokens ?? 0;
    cur.outputTokens += stats.outputTokens ?? 0;
    cur.cacheReadTokens += stats.cacheReadTokens ?? 0;
    cur.costUsd += stats.costUsd ?? 0;
    this.usage.set(providerId, cur);
  }

  async completeText(
    tier: string,
    opts: {
      readonly systemPrompt?: string;
      readonly prompt: string;
      readonly timeoutMs?: number;
      readonly excludeFamily?: ModelFamily;
    },
  ): Promise<{ readonly text: string; readonly selection: ModelSelection } | null> {
    const selection = await this.resolve(tier, { excludeFamily: opts.excludeFamily });
    if (!selection) return null;
    const model = this.models.getModel(selection.provider, selection.modelId);
    if (!model) return null;
    const res = await this.models.completeSimple(
      model,
      {
        systemPrompt: opts.systemPrompt,
        messages: [{ role: "user", content: opts.prompt, timestamp: Date.now() }],
      },
      { signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000) },
    );
    if (res.usage) {
      this.recordUsage(selection.provider, {
        inputTokens: res.usage.input,
        outputTokens: res.usage.output,
        cacheReadTokens: res.usage.cacheRead,
        costUsd: res.usage.cost?.total,
      });
    }
    if (res.stopReason !== "stop") throw new Error(`Model completion ended with ${res.stopReason}.`);
    const text = res.content
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text)
      .join("")
      .trim();
    return { text, selection };
  }

  private expandEntry(spec: string): Array<{ provider: string; modelId: string; thinking: ModelThinkingLevel }> {
    const [left, thinkingRaw] = spec.split(":");
    const slash = left ? left.indexOf("/") : -1;
    if (!left || slash < 1) return [];
    const providerKey = left.slice(0, slash);
    const modelId = left.slice(slash + 1);
    const thinking = (thinkingRaw as ModelThinkingLevel | undefined) ?? "low";
    const providers = [...(this.accountAliases.get(providerKey) ?? [providerKey])];
    if (providers.length > 1) {
      const shift = this.roundRobinIndex++ % providers.length;
      providers.push(...providers.splice(0, shift));
    }
    return providers.map((provider) => ({ provider, modelId, thinking }));
  }

  async resolve(
    tier: string,
    opts?: {
      readonly stickyKey?: string;
      readonly excludeFamily?: ModelFamily;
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
    const now = Date.now();
    if (opts?.stickyKey) {
      const cached = this.stickyByKey.get(opts.stickyKey);
      if (cached && (this.cooldowns.get(cached.provider) ?? 0) <= now) return cached;
    }
    const chain = this.tierChains.get(tier) ?? this.tierChains.get("default") ?? [];
    const available = await this.models.getAvailable();
    const byKey = new Map<string, Model<Api>>(available.map((m) => [`${m.provider}/${m.id}`, m]));

    const pick = (enforceFamily: boolean): ModelSelection | null => {
      for (const spec of chain) {
        for (const c of this.expandEntry(spec)) {
          if ((this.cooldowns.get(c.provider) ?? 0) > now) continue;
          const fam = modelFamily(c.provider);
          if (enforceFamily && opts?.excludeFamily && fam === opts.excludeFamily) continue;
          const exact = byKey.get(`${c.provider}/${c.modelId}`);
          if (exact) return { provider: exact.provider, modelId: exact.id, thinkingLevel: c.thinking, tier, family: fam };
        }
      }
      return null;
    };

    const fallbackPool = available.filter(
      (m) => (this.cooldowns.get(m.provider) ?? 0) <= now && (!opts?.excludeFamily || modelFamily(m.provider) !== opts.excludeFamily),
    );
    const anyModel = fallbackPool[0] ?? available[0];
    const chosen =
      pick(true) ??
      pick(false) ??
      (anyModel
        ? { provider: anyModel.provider, modelId: anyModel.id, thinkingLevel: "low" as const, tier, family: modelFamily(anyModel.provider) }
        : null);
    if (chosen && opts?.stickyKey) this.stickyByKey.set(opts.stickyKey, chosen);
    return chosen;
  }

  async resolveReviewer(builderProvider: string | undefined, tier = "reviewer"): Promise<ModelSelection | null> {
    return this.resolve(tier, { excludeFamily: builderProvider ? modelFamily(builderProvider) : undefined });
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
