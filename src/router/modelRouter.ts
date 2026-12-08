import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
  createModels,
  type MutableModels,
  type Provider,
} from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { typesafeProvider } from "@earendil-works/pi-ai/providers/typesafe";
import { xaiProvider } from "@earendil-works/pi-ai/providers/xai";
import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { expandHome } from "../config/store.ts";
import type { FleetConfig } from "../config/schema.ts";

import { dirname, join } from "node:path";
import { piClaudeTransport } from "./piSubscriptions.ts";
import { readAllowance, type Allowance } from "./allowance.ts";
import { AccountStore, accountBase } from "./accountStore.ts";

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
  readonly name: string;
  readonly preferred: boolean;
  readonly paused: boolean;
  readonly status: string;
  readonly allowance: Allowance | null;
  readonly remainingPercent: number | null;
  readonly lastUsed: number | null;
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
  orchestrator: [
    "anthropic/claude-sonnet-5-5:low",
    "openai-codex/gpt-6.2-sol:low",
    "anthropic/claude-opus-5-5:low",
  ],
  default: [
    "openai-codex/gpt-6.2-sol:medium",
    "anthropic/claude-sonnet-5-5:medium",
  ],
  deep: [
    "openai-codex/gpt-6.2-astra:medium",
    "anthropic/claude-opus-5-5:medium",
    "openai-codex/gpt-6.2-sol:high",
  ],
  quick: [
    "openai-codex/gpt-6.1-terra:low",
    "openai-codex/gpt-5.6-terra:low",
    "anthropic/claude-haiku-4-5:low",
  ],
  compact: [
    "openai-codex/gpt-6.1-terra:low",
    "openai-codex/gpt-5.6-terra:low",
    "anthropic/claude-haiku-4-5:low",
  ],
  reviewer: [
    "openai-codex/gpt-6.2-sol:low",
    "anthropic/claude-sonnet-5-5:medium",
  ],
};

export const situations = {
  orchestrator: "First Mate & lanes", default: "Workers — standard", deep: "Workers — deep", quick: "Workers — quick",
  reviewer: "Reviewer", compact: "Compaction", dreaming: "Dreaming & memory", initiatives: "Initiative grouping",
  decisions: "Decisions / classifier", titles: "Thread titles",
};
const baseTier: Record<string,string> = { dreaming: "compact", initiatives: "quick", decisions: "quick", titles: "quick" };

function modelFamily(provider: string): ModelFamily {
  if (provider.startsWith("anthropic") || provider.includes("claude"))
    return "anthropic";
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

const tokenDigest = (token: string) => createHash("sha256").update(token).digest("hex");

// The bundled Pi providers throw Errors, not HTTP response objects. Anthropic
// includes "status=N", Codex "(N)", and xAI "(HTTP N)". Fail open to retry
// for unknown formats; never log or propagate the upstream response body.
function refreshDenied(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  const status = /(?:status=|\((?:HTTP )?)(\d{3})\b/u.exec(message)?.[1];
  return status === "401" || status === "403" || (status === "400" && /\binvalid_grant\b/u.test(message));
}

export class ModelRouter {
  readonly accounts: AccountStore;
  private readonly allowances = new Map<string, Allowance>();
  private readonly remaining = new Map<string, number>();
  private readonly rejected = new Map<string, { source: "refresh" | "request"; digest: string }>();
  private readonly multiPassPath: string;
  private lastUsed = new Map<string, number>();
  readonly models: MutableModels;
  private readonly providerTemplates = new Map<string, Provider>();
  private readonly accountAliases = new Map<string, readonly string[]>();
  private readonly tierChains = new Map<string, readonly string[]>(
    Object.entries(DEFAULT_TIERS),
  );
  private inherited: Record<string, readonly string[]> = {};
  private overrides: FleetConfig["tiers"] = {};
  private recent = new Map<string, { requests: number; lastAt: number }>();
  get useTypeSafe() { return this.overrides.decisions?.useTypeSafe !== false; }
  private readonly cooldowns = new Map<string, number>();
  private readonly usage = new Map<
    string,
    {
      requests: number;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      costUsd: number;
    }
  >();
  private readonly stickyByKey = new Map<string, ModelSelection>();
  private roundRobinIndex = 0;

  constructor(config: FleetConfig) {
    const authPath = expandHome(config.piAuthPath);
    this.accounts = new AccountStore(authPath, expandHome(config.dataDir));
    this.models = createModels({ credentials: this.accounts });
    this.multiPassPath = join(dirname(authPath), "multi-pass.json");
    const baseAnthropic = piClaudeTransport(
      anthropicProvider(),
      dirname(authPath),
    );
    for (const p of [
      baseAnthropic,
      openaiCodexProvider(),
      typesafeProvider(),
      xaiProvider(),
    ]) {
      this.providerTemplates.set(p.id, p);
      this.models.setProvider(this.observe(p));
    }
    this.syncProviders();
    const tiersFile = readJsonFile<{
      accounts?: Record<string, readonly string[]>;
      tiers?: Record<string, { chain?: readonly string[] }>;
    }>(expandHome(config.piTiersPath), {});
    for (const [alias, ids] of Object.entries(tiersFile.accounts ?? {}))
      this.accountAliases.set(alias, ids);
    for (const [name, entry] of Object.entries(tiersFile.tiers ?? {})) {
      if (entry.chain?.length) this.inherited[name] = entry.chain;
    }
    this.applyTiers(config.tiers);
  }

  applyTiers(tiers: FleetConfig["tiers"]) {
    this.overrides = tiers;
    this.stickyByKey.clear();
    this.tierChains.clear();
    for (const [name, chain] of Object.entries({ ...DEFAULT_TIERS, ...this.inherited })) this.tierChains.set(name, chain);
    for (const [name, entry] of Object.entries(tiers)) this.tierChains.set(name, entry.chain);
    for (const [name, base] of Object.entries(baseTier))
      if (!this.tierChains.has(name)) this.tierChains.set(name, this.tierChains.get(base)!);
  }

  private subscriptions() {
    const entries = readJsonFile<{
      subscriptions?: { provider: string; index: number; label?: string }[];
    }>(this.multiPassPath, {}).subscriptions;
    return new Map(
      (Array.isArray(entries) ? entries : [])
        .filter(
          (s) =>
            s &&
            accountBase(s.provider) === s.provider &&
            Number.isInteger(s.index) &&
            s.index >= 2,
        )
        .map((s) => [
          `${s.provider}-${s.index}`,
          typeof s.label === "string" ? s.label : "",
        ]),
    );
  }

  syncProviders(subscriptions = this.subscriptions()) {
    for (const id of [...this.accounts.ids(), ...subscriptions.keys()]) {
      const base = this.providerTemplates.get(accountBase(id) ?? "");
      if (!base || this.models.getProvider(id)) continue;
      const clone: Provider<Api> = {
        ...base,
        id,
        name: id,
        getModels: () => base.getModels().map((m) => ({ ...m, provider: id })),
        getAllModels: () =>
          (base.getAllModels?.() ?? base.getModels()).map((m) => ({
            ...m,
            provider: id,
          })),
      };
      this.models.setProvider(this.observe(clone));
    }
  }

  private observe(base: Provider): Provider {
    const observeResponse = (
      id: string,
      status: number,
      headers: Record<string, string>,
      requestKey?: string,
    ) => {
      const used = headers["x-codex-primary-used-percent"];
      if (used && Number.isFinite(+used) && +used >= 0 && +used <= 100)
        this.remaining.set(id, 100 - Number(used));
      if (status === 429 || status === 402) {
        const seconds = Number(headers["retry-after"]);
        this.markCooldown(
          id,
          seconds > 0 && Number.isFinite(seconds)
            ? Math.min(seconds, 86400) * 1000
            : undefined,
        );
      }
      if (status === 401) {
        if (requestKey) this.rejected.set(id, { source: "request", digest: tokenDigest(requestKey) });
        else this.markCooldown(id);
      }
    };
    const oauth = base.auth.oauth;
    return {
      ...base,
      auth: {
        ...base.auth,
        ...(oauth
          ? {
              oauth: {
                ...oauth,
                refresh: async (c, signal) => {
                  try {
                    return await oauth.refresh(c, signal);
                  } catch (error) {
                    if (!signal?.aborted) {
                      if (refreshDenied(error)) this.rejected.set(base.id, { source: "refresh", digest: tokenDigest(c.refresh) });
                      else this.markCooldown(base.id);
                    }
                    throw new Error("Provider could not refresh account");
                  }
                },
              },
            }
          : {}),
      },
      streamSimple: (m, c, opts) =>
        base.streamSimple(m, c, {
          ...opts,
          onResponse: async (r, model) => {
            observeResponse(m.provider, r.status, r.headers, opts?.apiKey);
            await opts?.onResponse?.(r, model);
          },
        }),
      stream: (m, c, opts) =>
        base.stream<Api>(m, c, {
          ...opts,
          onResponse: async (r, model) => {
            observeResponse(m.provider, r.status, r.headers, opts?.apiKey);
            await opts?.onResponse?.(r, model);
          },
        }),
    };
  }

  async refreshAllowance(id: string) {
    const result = await readAllowance(
      accountBase(id) ?? "",
      await this.accounts.read(id),
    );
    this.allowances.set(id, result);
    if (result.remaining !== null) this.remaining.set(id, result.remaining);
    if (result.remaining === 0)
      this.markCooldown(
        id,
        result.resetAt ? result.resetAt - Date.now() : 120000,
      );
  }

  didSignIn(id: string) {
    this.allowances.delete(id);
    this.rejected.delete(id);
    this.cooldowns.delete(id);
    this.remaining.delete(id);
    this.syncProviders();
  }

  markCooldown(providerId: string, durationMs = 120_000): void {
    this.cooldowns.set(providerId, Date.now() + durationMs);
  }

  recordUsage(
    providerId: string,
    stats: {
      readonly inputTokens?: number;
      readonly outputTokens?: number;
      readonly cacheReadTokens?: number;
      readonly costUsd?: number;
    },
    tier?: string,
  ): void {
    if (tier) this.recent.set(tier, { requests: (this.recent.get(tier)?.requests ?? 0) + 1, lastAt: Date.now() });
    const cur = this.usage.get(providerId) ?? {
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      costUsd: 0,
    };
    this.lastUsed.set(providerId, Date.now());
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
  ): Promise<{
    readonly text: string;
    readonly selection: ModelSelection;
  } | null> {
    const selection = await this.resolve(tier, {
      excludeFamily: opts.excludeFamily,
    });
    if (!selection) return null;
    const model = this.models.getModel(selection.provider, selection.modelId);
    if (!model) return null;
    const res = await this.models.completeSimple(
      model,
      {
        systemPrompt: opts.systemPrompt,
        messages: [
          { role: "user", content: opts.prompt, timestamp: Date.now() },
        ],
      },
      { signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000), reasoning: selection.thinkingLevel === 'off' ? undefined : selection.thinkingLevel },
    );
    if (res.usage) {
      this.recordUsage(selection.provider, {
        inputTokens: res.usage.input,
        outputTokens: res.usage.output,
        cacheReadTokens: res.usage.cacheRead,
        costUsd: res.usage.cost?.total,
      }, tier);
    }
    if (res.stopReason !== "stop")
      throw new Error(`Model completion ended with ${res.stopReason}.`);
    const text = res.content
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text)
      .join("")
      .trim();
    return { text, selection };
  }

  private expandEntry(
    spec: string, preview = false,
  ): Array<{
    provider: string;
    modelId: string;
    thinking: ModelThinkingLevel;
  }> {
    const [left, thinkingRaw] = spec.split(":");
    const slash = left ? left.indexOf("/") : -1;
    if (!left || slash < 1) return [];
    const [providerKey, pin] = left.slice(0, slash).split('@') as [string, string?];
    const modelId = left.slice(slash + 1);
    const thinking = (thinkingRaw as ModelThinkingLevel | undefined) ?? "low";
    if (pin) return [{ provider: pin, modelId, thinking }];
    const group =
      this.accountAliases.get(providerKey) ??
      [...this.accountAliases.values()].find((members) =>
        members.includes(providerKey),
      );
    const providers = [...(group ?? [providerKey])];
    for (const id of this.accounts.ids())
      if (
        (!group || providerKey === accountBase(providerKey)) &&
        providers.includes(accountBase(id) ?? "") &&
        !providers.includes(id)
      )
        providers.push(id);
    if (providers.length > 1) {
      const shift = (preview ? this.roundRobinIndex : this.roundRobinIndex++) % providers.length;
      providers.push(...providers.splice(0, shift));
    }
    providers.sort(
      (a, b) =>
        Number(this.accounts.meta(b).preferred) -
        Number(this.accounts.meta(a).preferred),
    );
    return providers.map((provider) => ({ provider, modelId, thinking }));
  }

  async resolve(
    tier: string,
    opts?: {
      readonly stickyKey?: string;
      readonly excludeFamily?: ModelFamily;
      readonly override?: {
        readonly provider: string;
        readonly modelId: string;
        readonly thinkingLevel?: ModelThinkingLevel;
      };
    },
  ): Promise<ModelSelection | null> {
    const statuses = await this.getAccountStatuses();
    const preferred = new Set(statuses.filter(a => a.preferred).map(a => a.id));
    const active = new Set(
      statuses
        .filter((a) => a.healthy)
        .map((a) => a.id),
    );
    if (opts?.override && active.has(opts.override.provider)) {
      const found = this.models.getModel(
        opts.override.provider,
        opts.override.modelId,
      );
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
      if (
        cached && cached.tier === tier &&
        active.has(cached.provider) &&
        ![...active].some(
          (id) =>
            accountBase(id) === accountBase(cached.provider) &&
            id !== cached.provider &&
            preferred.has(id),
        ) &&
        (this.cooldowns.get(cached.provider) ?? 0) <= now
      )
        return cached;
    }
    const available = (await this.models.getAvailable()).filter((m) =>
      active.has(m.provider),
    );
    const chosen = this.choose(tier, available, preferred, opts?.excludeFamily);
    if (chosen && opts?.stickyKey) this.stickyByKey.set(opts.stickyKey, chosen);
    return chosen;
  }

  private choose(tier: string, available: readonly Model<Api>[], preferred: Set<string>, excludeFamily?: ModelFamily, preview = false) {
    const now = Date.now();
    const chain = this.tierChains.get(tier) ?? this.tierChains.get("default") ?? [];
    const byKey = new Map<string, Model<Api>>(
      available.map((m) => [`${m.provider}/${m.id}`, m]),
    );

    const pick = (): ModelSelection | null => {
      for (const spec of chain) {
        for (const c of this.expandEntry(spec, preview)) {
          if ((this.cooldowns.get(c.provider) ?? 0) > now) continue;
          const fam = modelFamily(c.provider);
          if (
            excludeFamily &&
            fam === excludeFamily
          )
            continue;
          const exact = byKey.get(`${c.provider}/${c.modelId}`);
          if (exact)
            return {
              provider: exact.provider,
              modelId: exact.id,
              thinkingLevel: c.thinking,
              tier,
              family: fam,
            };
        }
      }
      return null;
    };

    const fallbackPool = available.filter(
      (m) =>
        (this.cooldowns.get(m.provider) ?? 0) <= now &&
        (!excludeFamily || modelFamily(m.provider) !== excludeFamily),
    );
    const anyModel = chain.some(spec => spec.split("/")[0]?.includes("@")) ? undefined : fallbackPool.find(m => preferred.has(m.provider)) ?? fallbackPool[0];
    const chosen =
      pick() ??
      (anyModel
        ? {
            provider: anyModel.provider,
            modelId: anyModel.id,
            thinkingLevel: "low" as const,
            tier,
            family: modelFamily(anyModel.provider),
          }
        : null);
    return chosen;
  }

  async routingStatus(activeClassifier: string | null = null) {
    const accounts = await this.getAccountStatuses();
    const catalog = (await this.models.getAvailable()).filter(m => accounts.some(a => a.id === m.provider));
    const active = catalog.filter(m => accounts.some(a => a.id === m.provider && a.healthy));
    const preferred = new Set(accounts.filter(a => a.preferred).map(a => a.id));
    const rows = Object.entries(situations).map(([tier, label]) => {
      const chain = this.tierChains.get(tier)!;
      const origin = this.overrides[tier] || this.inherited[tier] ? tier : baseTier[tier] ?? tier;
      const source = this.overrides[origin] ? "fleet.yaml" : this.inherited[origin] ? "Pi tiers.json" : "Built-in";
      const resolved = this.choose(tier, active, preferred, undefined, true);
      const matches = (spec:string, pool: readonly Model<Api>[]) => this.expandEntry(spec,true).some(c => pool.some(m => m.provider === c.provider && m.id === c.modelId));
      return { tier, label, chain, classifier: tier === "decisions" ? activeClassifier : null, source: source + (origin === tier ? "" : " · " + origin), overridden: !!this.overrides[tier],
        connected: chain.some(s => matches(s,catalog)), resolved, failover: !!resolved && !this.expandEntry(chain[0]!,true).some(c => c.provider===resolved.provider && c.modelId===resolved.modelId),
        usage: this.recent.get(tier) ?? null, differentFamily: this.overrides.reviewer?.differentFamily !== false, useTypeSafe: this.useTypeSafe };
    });
    // Expose account groups, not credentials, so drafts can validate inherited aliases and offer pins.
    const keys = new Set([...this.accountAliases.keys(), ...catalog.map(m => m.provider), ...catalog.map(m => accountBase(m.provider) ?? m.provider)]);
    const groups = Object.fromEntries([...keys].map(key => [key, this.expandEntry(`${key}/_`, true).map(c => c.provider)]));
    return { rows, groups, accounts, models: catalog.map(m => ({ account: m.provider, provider: accountBase(m.provider) ?? m.provider, id: m.id })) };
  }

  async resolveReviewer(
    builderProvider: string | undefined,
    tier = "reviewer",
  ): Promise<ModelSelection | null> {
    return this.resolve(tier, {
      excludeFamily: this.overrides.reviewer?.differentFamily !== false && builderProvider ? modelFamily(builderProvider) : undefined,
    });
  }

  async getAccountStatuses(): Promise<AccountStatus[]> {
    const now = Date.now();
    const subscriptions = this.subscriptions();
    this.syncProviders(subscriptions);
    const statuses: AccountStatus[] = [];
    for (const provider of this.models.getProviders()) {
      const check = await this.models.checkAuth(provider.id);
      const meta = this.accounts.meta(provider.id);
      const credential = await this.accounts.read(provider.id);
      const denial = this.rejected.get(provider.id);
      if (denial && credential) {
        const token = credential.type === "oauth"
          ? (denial.source === "refresh" ? credential.refresh : credential.access)
          : credential.key;
        if (token && tokenDigest(token) !== denial.digest) this.rejected.delete(provider.id);
      }
      const named =
        accountBase(provider.id) && accountBase(provider.id) !== provider.id;
      if (
        meta.detached ||
        (!subscriptions.has(provider.id) && !credential && (!check || named))
      )
        continue;
      const cd = this.cooldowns.get(provider.id) ?? null;
      const u = this.usage.get(provider.id);
      const status = meta.paused
        ? "Paused"
        : this.rejected.has(provider.id) || !check || (named && !credential)
          ? "Needs sign-in"
          : cd && cd > now
            ? this.remaining.get(provider.id) === 0
              ? "Out of allowance"
              : "Cooling down"
            : credential?.type === "oauth" && credential.expires <= now
              ? (provider.auth.oauth && credential.refresh ? "Refreshes on use" : "Needs sign-in")
              : "Connected";
      statuses.push({
        allowance: this.allowances.get(provider.id) ?? null,
        remainingPercent: this.remaining.get(provider.id) ?? null,
        name:
          meta.name === provider.id
            ? subscriptions.get(provider.id) || meta.name
            : meta.name,
        paused: meta.paused,
        preferred: meta.preferred,
        status,
        lastUsed: this.lastUsed.get(provider.id) ?? null,
        id: provider.id,
        family: modelFamily(provider.id),
        authType: check?.type ?? credential?.type ?? "unknown",
        healthy: status === "Connected" || status === "Refreshes on use",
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

  getTierSummary(): ReadonlyArray<{
    readonly name: string;
    readonly chain: readonly string[];
  }> {
    return [...this.tierChains.entries()].map(([name, chain]) => ({
      name,
      chain,
    }));
  }
}
