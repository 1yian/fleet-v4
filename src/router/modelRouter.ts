import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { parseEnv } from "node:util";
import type { Api, Credential, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { createModels, type MutableModels, type Provider } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { googleVertexProvider } from "@earendil-works/pi-ai/providers/google-vertex";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { opencodeProvider } from "@earendil-works/pi-ai/providers/opencode";
import { typesafeProvider } from "@earendil-works/pi-ai/providers/typesafe";
import { xaiProvider } from "@earendil-works/pi-ai/providers/xai";
import { z } from "zod";
import type { FleetConfig } from "../config/schema.ts";
import { expandHome } from "../config/store.ts";
import { AccountStore, accountBase } from "./accountStore.ts";

export type ModelFamily = "anthropic" | "openai" | "xai" | "other";
export interface Allowance { remaining: number | null; resetAt: number | null; plan: string | null; checkedAt: number; }
export interface ModelSelection { readonly provider: string; readonly modelId: string; readonly thinkingLevel: ModelThinkingLevel; readonly tier: string; readonly family: ModelFamily; }
export interface AccountStatus {
  readonly id: string; readonly family: string; readonly name: string; readonly preferred: boolean; readonly paused: boolean;
  readonly status: string; readonly allowance: Allowance | null; readonly remainingPercent: number | null; readonly lastUsed: number | null;
  readonly authType: string; readonly healthy: boolean; readonly cooldownUntil: number | null;
  readonly requests: number; readonly inputTokens: number; readonly outputTokens: number; readonly cacheReadTokens: number; readonly costUsd: number;
}

const workerTiers = {
  default: {
    label: "Workers - standard",
    description: "Typical feature, bug fix, or scoped code change with clear requirements. Use this tier when the task is underspecified or between tiers.",
    chain: ["openai-codex/gpt-6.2-sol:medium", "anthropic/claude-sonnet-5-5:medium"],
  },
  deep: {
    label: "Workers - deep",
    description: "Complex architecture, subtle root-cause debugging, security, or multi-system design.",
    chain: ["openai-codex/gpt-6.2-astra:medium", "anthropic/claude-opus-5-5:medium", "openai-codex/gpt-6.2-sol:high"],
  },
  quick: {
    label: "Workers - quick",
    description: "Small, bounded chore with an obvious solution, such as a typo, rename, or simple documentation or config tweak.",
    chain: ["openai-codex/gpt-6.1-terra:low", "openai-codex/gpt-5.6-terra:low", "anthropic/claude-haiku-4-5:low"],
  },
  visual: {
    label: "Workers - visual",
    description: "Work whose acceptance depends on visual quality or visual judgment: UI and UX, layout, styling, copy and design passes, landing pages and websites (including building the real site or app screens from approved designs, checked by screenshots), design systems, motion graphics, ads, video, or other creative media.",
    chain: ["google-vertex/gemini-4-neon:high", "claude/claude-opus-5-5:xhigh", "openai-codex/gpt-6.2-astra:high"],
  },
};
export const workerTierCriteria = Object.fromEntries(Object.entries(workerTiers).map(([tier, { description }]) => [tier, description])) as Readonly<Record<keyof typeof workerTiers, string>>;

const DEFAULT_TIERS: Record<string, readonly string[]> = {
  orchestrator: ["anthropic/claude-sonnet-5-5:low", "openai-codex/gpt-6.2-sol:low", "anthropic/claude-opus-5-5:low"],
  ...Object.fromEntries(Object.entries(workerTiers).map(([tier, { chain }]) => [tier, chain])),
  compact: ["openai-codex/gpt-6.1-terra:low", "openai-codex/gpt-5.6-terra:low", "anthropic/claude-haiku-4-5:low"],
};
export const situations: Readonly<Record<string, { readonly label: string; readonly description?: string }>> = {
  orchestrator: { label: "First Mate & lanes" },
  ...workerTiers,
  compact: { label: "Compaction" },
  dreaming: { label: "Dreaming & memory" },
  initiatives: { label: "Initiative grouping" },
  decisions: { label: "Decisions / classifier" },
  titles: { label: "Thread titles" },
};
const baseTier: Record<string, string> = { dreaming: "compact", initiatives: "quick", decisions: "quick", titles: "quick" };
const modelFamily = (p: string): ModelFamily => p.startsWith("anthropic") || p.includes("claude") ? "anthropic" : p.startsWith("openai") ? "openai" : p.startsWith("xai") ? "xai" : "other";
const tokenDigest = (t: string) => createHash("sha256").update(t).digest("hex");
const readJsonFile = <T>(path: string, fallback: T): T => { if (!existsSync(path)) return fallback; try { const raw = JSON.parse(readFileSync(path, "utf8")) as T; return raw && typeof raw === "object" ? raw : fallback; } catch { return fallback; } };
const refreshDenied = (err: unknown): boolean => { const msg = err instanceof Error ? err.message : "", st = /(?:status=|\((?:HTTP )?)(\d{3})\b/u.exec(msg)?.[1]; return st === "401" || st === "403" || (st === "400" && /\binvalid_grant\b/u.test(msg)); };
const piClaudeTransport = (base: Provider, agentDir: string): Provider => {
  const factory = join(agentDir, "npm/node_modules/@gotgenes/pi-anthropic-auth/src/oauth-transport.ts");
  if (!existsSync(factory)) return base;
  const { createAnthropicOAuthStreamSimple } = createRequire(import.meta.url)(factory) as { createAnthropicOAuthStreamSimple(s: Provider["streamSimple"]): Provider["streamSimple"] };
  return { ...base, streamSimple: createAnthropicOAuthStreamSimple(base.streamSimple) };
};

const vertexProjectKeys = ["GOOGLE_CLOUD_PROJECT", "GCLOUD_PROJECT"] as const;
const vertexAdcAliases = new Map<string, readonly string[]>([
  ["GOOGLE_APPLICATION_CREDENTIALS", ["GOOGLE_APPLICATION_CREDENTIALS"]],
  ["GOOGLE_CLOUD_PROJECT", vertexProjectKeys],
  ["GCLOUD_PROJECT", vertexProjectKeys],
  ["GOOGLE_CLOUD_LOCATION", ["GOOGLE_CLOUD_LOCATION"]],
]);
const piVertexProvider = (agentDir: string): Provider => {
  const provider = googleVertexProvider(), apiKey = provider.auth.apiKey!;
  let piEnv: ReturnType<typeof parseEnv>;
  try { piEnv = parseEnv(readFileSync(join(agentDir, ".env"), "utf8")); } catch { return provider; }
  return { ...provider, auth: { ...provider.auth, apiKey: { ...apiKey, resolve: async ({ ctx, ...opts }) => {
    const fallback: Record<string, string> = {};
    const resolved = await apiKey.resolve({ ...opts, ctx: { ...ctx, env: async (name) => {
      const value = await ctx.env(name), aliases = vertexAdcAliases.get(name), fromPi = aliases && piEnv[name]?.trim() ? piEnv[name] : undefined;
      if (value !== undefined || !aliases || !fromPi) return value;
      for (const alias of aliases) if (process.env[alias] !== undefined || (alias !== name && (await ctx.env(alias)) !== undefined)) return value;
      return fallback[name] = fromPi;
    } } });
    return resolved && Object.keys(fallback).length ? { ...resolved, env: { ...fallback, ...resolved.env } } : resolved;
  } } } };
};

const pct = z.number().min(0).max(100), codexWin = z.object({ used_percent: pct, reset_at: z.number().optional() }).nullish(), claudeWin = z.object({ utilization: pct, resets_at: z.string().nullable().optional() }).nullish(), codexPlans = z.enum(["free", "plus", "pro", "team", "business", "enterprise", "edu"]);

async function readAllowance(base: string, credential: Credential | undefined): Promise<Allowance> {
  if (credential?.type !== "oauth" || credential.expires <= Date.now() || !["anthropic", "openai-codex"].includes(base)) throw new Error("No supported subscription");
  const claude = base === "anthropic";
  const opts = { headers: { Authorization: `Bearer ${credential.access}`, Accept: "application/json", ...(claude ? { "anthropic-beta": "oauth-2025-04-20" } : typeof credential.accountId === "string" ? { "chatgpt-account-id": credential.accountId } : {}) }, redirect: "error" as const, signal: AbortSignal.timeout(5000) };
  const res = await fetch(claude ? "https://api.anthropic.com/api/oauth/usage" : "https://chatgpt.com/backend-api/wham/usage", opts);
  if (!res.ok) throw new Error("Provider allowance unavailable");
  const raw = await res.json();
  let plan: string | null = null, windows: { used: number; reset: number }[];
  if (claude) {
    const data = z.object({ five_hour: claudeWin, seven_day: claudeWin }).parse(raw);
    windows = [data.five_hour, data.seven_day].flatMap((w) => (w ? [{ used: w.utilization, reset: Date.parse(w.resets_at ?? "") }] : []));
    const profile = await fetch("https://api.anthropic.com/api/oauth/profile", opts).then(async (r) => (r.ok ? await r.json() : null)).catch(() => null);
    plan = profile?.account?.has_claude_max === true ? "Max" : profile?.account?.has_claude_pro === true ? "Pro" : null;
  } else {
    const data = z.object({ rate_limit: z.object({ primary_window: codexWin, secondary_window: codexWin }) }).parse(raw);
    plan = codexPlans.safeParse(raw?.plan_type).data ?? null;
    windows = [data.rate_limit.primary_window, data.rate_limit.secondary_window].flatMap((w) => (w ? [{ used: w.used_percent, reset: (w.reset_at ?? 0) * 1000 }] : []));
  }
  const limited = windows.sort((a, b) => b.used - a.used || b.reset - a.reset)[0];
  return { remaining: limited ? 100 - limited.used : null, resetAt: limited && Number.isFinite(limited.reset) && limited.reset > Date.now() ? limited.reset : null, plan, checkedAt: Date.now() };
}

export class ModelRouter {
  readonly accounts: AccountStore;
  readonly models: MutableModels;
  private readonly allowances = new Map<string, Allowance>();
  private readonly remaining = new Map<string, number>();
  private readonly rejected = new Map<string, { source: "refresh" | "request"; digest: string }>();
  private readonly multiPassPath: string;
  private readonly lastUsed = new Map<string, number>();
  private readonly providerTemplates = new Map<string, Provider>();
  private readonly accountAliases = new Map<string, readonly string[]>();
  private readonly tierChains = new Map<string, readonly string[]>(Object.entries(DEFAULT_TIERS));
  private readonly inherited: Record<string, readonly string[]> = {};
  private overrides: FleetConfig["tiers"] = {};
  private readonly recent = new Map<string, { requests: number; lastAt: number }>();
  private readonly cooldowns = new Map<string, number>();
  private readonly usage = new Map<string, { requests: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; costUsd: number }>();
  private readonly stickyByKey = new Map<string, ModelSelection>();
  private roundRobinIndex = 0;

  get useTypeSafe() { return this.overrides.decisions?.useTypeSafe !== false; }

  constructor(config: FleetConfig) {
    const authPath = expandHome(config.piAuthPath);
    this.accounts = new AccountStore(authPath, expandHome(config.dataDir));
    this.models = createModels({ credentials: this.accounts });
    this.multiPassPath = join(dirname(authPath), "multi-pass.json");
    for (const p of [piClaudeTransport(anthropicProvider(), dirname(authPath)), openaiCodexProvider(), opencodeProvider(), typesafeProvider(), xaiProvider(), piVertexProvider(dirname(authPath))]) { this.providerTemplates.set(p.id, p); this.models.setProvider(this.observe(p)); }
    this.syncProviders();
    const tiersFile = readJsonFile<{ accounts?: Record<string, readonly string[]>; tiers?: Record<string, { chain?: readonly string[] }> }>(expandHome(config.piTiersPath), {});
    for (const [alias, ids] of Object.entries(tiersFile.accounts ?? {})) this.accountAliases.set(alias, ids);
    for (const [name, entry] of Object.entries(tiersFile.tiers ?? {})) if (name !== "visual" && entry.chain?.length) this.inherited[name] = entry.chain;
    this.applyTiers(config.tiers);
  }

  applyTiers(tiers: FleetConfig["tiers"]) {
    this.overrides = tiers; this.stickyByKey.clear(); this.tierChains.clear();
    for (const [name, chain] of Object.entries({ ...DEFAULT_TIERS, ...this.inherited })) this.tierChains.set(name, chain);
    for (const [name, entry] of Object.entries(tiers)) this.tierChains.set(name, entry.chain);
    for (const [name, base] of Object.entries(baseTier)) if (!this.tierChains.has(name)) this.tierChains.set(name, this.tierChains.get(base)!);
  }

  private subscriptions() {
    const entries = readJsonFile<{ subscriptions?: { provider: string; index: number; label?: string }[] }>(this.multiPassPath, {}).subscriptions;
    return new Map((Array.isArray(entries) ? entries : []).filter((s) => s && accountBase(s.provider) === s.provider && Number.isInteger(s.index) && s.index >= 2).map((s) => [`${s.provider}-${s.index}`, typeof s.label === "string" ? s.label : ""]));
  }

  syncProviders(subscriptions = this.subscriptions()) {
    for (const id of [...this.accounts.ids(), ...subscriptions.keys()]) {
      const base = this.providerTemplates.get(accountBase(id) ?? "");
      if (!base || this.models.getProvider(id)) continue;
      this.models.setProvider(this.observe({ ...base, id, name: id, getModels: () => base.getModels().map((m) => ({ ...m, provider: id })), getAllModels: () => (base.getAllModels?.() ?? base.getModels()).map((m) => ({ ...m, provider: id })) }));
    }
  }

  private observe(base: Provider): Provider {
    const onResp = (id: string, status: number, headers: Record<string, string>, requestKey?: string) => {
      const used = headers["x-codex-primary-used-percent"];
      if (used && Number.isFinite(+used) && +used >= 0 && +used <= 100) this.remaining.set(id, 100 - Number(used));
      if (status === 429 || status === 402) { const sec = Number(headers["retry-after"]); this.markCooldown(id, sec > 0 && Number.isFinite(sec) ? Math.min(sec, 86400) * 1000 : undefined); }
      if (status === 401) { if (requestKey) this.rejected.set(id, { source: "request", digest: tokenDigest(requestKey) }); else this.markCooldown(id); }
    };
    const oauth = base.auth.oauth;
    return {
      ...base,
      auth: { ...base.auth, ...(oauth ? { oauth: { ...oauth, refresh: async (c, signal) => { try { return await oauth.refresh(c, signal); } catch (error) { if (!signal?.aborted) { if (refreshDenied(error)) this.rejected.set(base.id, { source: "refresh", digest: tokenDigest(c.refresh) }); else this.markCooldown(base.id); } throw new Error("Provider could not refresh account"); } } } } : {}) },
      streamSimple: (m, c, opts) => base.streamSimple(m, c, { ...opts, onResponse: async (r, model) => { onResp(m.provider, r.status, r.headers, opts?.apiKey); await opts?.onResponse?.(r, model); } }),
      stream: (m, c, opts) => base.stream<Api>(m, c, { ...opts, onResponse: async (r, model) => { onResp(m.provider, r.status, r.headers, opts?.apiKey); await opts?.onResponse?.(r, model); } }),
    };
  }

  async refreshAllowance(id: string) {
    const result = await readAllowance(accountBase(id) ?? "", await this.accounts.read(id));
    this.allowances.set(id, result);
    if (result.remaining !== null) this.remaining.set(id, result.remaining);
    if (result.remaining === 0) this.markCooldown(id, result.resetAt ? result.resetAt - Date.now() : 120_000);
  }

  didSignIn(id: string) { this.allowances.delete(id); this.rejected.delete(id); this.cooldowns.delete(id); this.remaining.delete(id); this.syncProviders(); }
  markCooldown(providerId: string, durationMs = 120_000) { this.cooldowns.set(providerId, Date.now() + durationMs); }

  recordUsage(providerId: string, stats: { readonly inputTokens?: number; readonly outputTokens?: number; readonly cacheReadTokens?: number; readonly costUsd?: number }, tier?: string) {
    if (tier) this.recent.set(tier, { requests: (this.recent.get(tier)?.requests ?? 0) + 1, lastAt: Date.now() });
    const cur = this.usage.get(providerId) ?? { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0 };
    this.lastUsed.set(providerId, Date.now());
    cur.requests += 1; cur.inputTokens += stats.inputTokens ?? 0; cur.outputTokens += stats.outputTokens ?? 0; cur.cacheReadTokens += stats.cacheReadTokens ?? 0; cur.costUsd += stats.costUsd ?? 0;
    this.usage.set(providerId, cur);
  }

  async completeText(tier: string, opts: { readonly systemPrompt?: string; readonly prompt: string; readonly timeoutMs?: number; readonly excludeFamily?: ModelFamily }) {
    const selection = await this.resolve(tier, { excludeFamily: opts.excludeFamily }), model = selection && this.models.getModel(selection.provider, selection.modelId);
    if (!selection || !model) return null;
    const res = await this.models.completeSimple(model, { systemPrompt: opts.systemPrompt, messages: [{ role: "user", content: opts.prompt, timestamp: Date.now() }] }, { signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000), reasoning: selection.thinkingLevel === "off" ? undefined : selection.thinkingLevel });
    if (res.usage) this.recordUsage(selection.provider, { inputTokens: res.usage.input, outputTokens: res.usage.output, cacheReadTokens: res.usage.cacheRead, costUsd: res.usage.cost?.total }, tier);
    if (res.stopReason !== "stop") throw new Error(`Model completion ended with ${res.stopReason}.`);
    return { text: res.content.filter((b): b is { type: "text"; text: string } => b.type === "text").map((b) => b.text).join("").trim(), selection };
  }

  private expandEntry(spec: string, preview = false) {
    const [left, thinkingRaw] = spec.split(":"), slash = left ? left.indexOf("/") : -1;
    if (!left || slash < 1) return [];
    const [providerKey, pin] = left.slice(0, slash).split("@") as [string, string?], modelId = left.slice(slash + 1), thinking = (thinkingRaw as ModelThinkingLevel | undefined) ?? "low";
    if (pin) return [{ provider: pin, modelId, thinking }];
    const group = this.accountAliases.get(providerKey) ?? [...this.accountAliases.values()].find((m) => m.includes(providerKey)), providers = [...(group ?? [providerKey === "claude" ? "anthropic" : providerKey])];
    for (const id of this.accounts.ids()) if ((!group || providerKey === accountBase(providerKey)) && providers.includes(accountBase(id) ?? "") && !providers.includes(id)) providers.push(id);
    if (providers.length > 1) providers.push(...providers.splice(0, (preview ? this.roundRobinIndex : this.roundRobinIndex++) % providers.length));
    providers.sort((a, b) => Number(this.accounts.meta(b).preferred) - Number(this.accounts.meta(a).preferred));
    return providers.map((provider) => ({ provider, modelId, thinking }));
  }

  async resolve(tier: string, opts?: { readonly stickyKey?: string; readonly excludeFamily?: ModelFamily; readonly override?: { readonly provider: string; readonly modelId: string; readonly thinkingLevel?: ModelThinkingLevel } }): Promise<ModelSelection | null> {
    const statuses = await this.getAccountStatuses(), preferred = new Set(statuses.filter((a) => a.preferred).map((a) => a.id)), active = new Set(statuses.filter((a) => a.healthy).map((a) => a.id));
    if (opts?.override && active.has(opts.override.provider)) {
      const found = this.models.getModel(opts.override.provider, opts.override.modelId);
      if (found) return { provider: found.provider, modelId: found.id, thinkingLevel: opts.override.thinkingLevel ?? "low", tier: "override", family: modelFamily(found.provider) };
    }
    const now = Date.now(), cached = opts?.stickyKey ? this.stickyByKey.get(opts.stickyKey) : undefined;
    if (cached && cached.tier === tier && active.has(cached.provider) && ![...active].some((id) => accountBase(id) === accountBase(cached.provider) && id !== cached.provider && preferred.has(id)) && (this.cooldowns.get(cached.provider) ?? 0) <= now) return cached;
    const chosen = this.choose(tier, (await this.models.getAvailable()).filter((m) => active.has(m.provider)), preferred, opts?.excludeFamily);
    if (chosen && opts?.stickyKey) this.stickyByKey.set(opts.stickyKey, chosen);
    return chosen;
  }

  private choose(tier: string, available: readonly Model<Api>[], preferred: Set<string>, excludeFamily?: ModelFamily, preview = false): ModelSelection | null {
    const now = Date.now(), chain = this.tierChains.get(tier) ?? this.tierChains.get("default") ?? [], byKey = new Map(available.map((m) => [`${m.provider}/${m.id}`, m]));
    for (const spec of chain) for (const c of this.expandEntry(spec, preview)) {
      const fam = modelFamily(c.provider);
      if ((this.cooldowns.get(c.provider) ?? 0) > now || (excludeFamily && fam === excludeFamily)) continue;
      const exact = byKey.get(`${c.provider}/${c.modelId}`);
      if (exact) return { provider: exact.provider, modelId: exact.id, thinkingLevel: c.thinking, tier, family: fam };
    }
    const pool = available.filter((m) => (this.cooldowns.get(m.provider) ?? 0) <= now && (!excludeFamily || modelFamily(m.provider) !== excludeFamily));
    const anyModel = chain.some((s) => s.split("/")[0]?.includes("@")) ? undefined : pool.find((m) => preferred.has(m.provider)) ?? pool[0];
    return anyModel ? { provider: anyModel.provider, modelId: anyModel.id, thinkingLevel: "low", tier, family: modelFamily(anyModel.provider) } : null;
  }

  async routingStatus(activeClassifier: string | null = null) {
    const accounts = await this.getAccountStatuses(), catalog = (await this.models.getAvailable()).filter((m) => accounts.some((a) => a.id === m.provider)), active = catalog.filter((m) => accounts.some((a) => a.id === m.provider && a.healthy)), preferred = new Set(accounts.filter((a) => a.preferred).map((a) => a.id));
    const rows = Object.entries(situations).map(([tier, { label, description }]) => {
      const chain = this.tierChains.get(tier)!, origin = this.overrides[tier] || this.inherited[tier] ? tier : baseTier[tier] ?? tier;
      const source = (this.overrides[origin] ? "fleet.yaml" : this.inherited[origin] ? "Pi tiers.json" : "Built-in") + (origin === tier ? "" : ` · ${origin}`);
      const resolved = this.choose(tier, active, preferred, undefined, true);
      const matches = (spec: string, pool: readonly Model<Api>[]) => this.expandEntry(spec, true).some((c) => pool.some((m) => m.provider === c.provider && m.id === c.modelId));
      return { tier, label, description, chain, classifier: tier === "decisions" ? activeClassifier : null, source, overridden: !!this.overrides[tier], connected: chain.some((s) => matches(s, catalog)), resolved, failover: !!resolved && !this.expandEntry(chain[0]!, true).some((c) => c.provider === resolved.provider && c.modelId === resolved.modelId), usage: this.recent.get(tier) ?? null, useTypeSafe: this.useTypeSafe };
    });
    const keys = new Set(["claude", ...this.accountAliases.keys(), ...catalog.map((m) => m.provider), ...catalog.map((m) => accountBase(m.provider) ?? m.provider)]);
    return { rows, groups: Object.fromEntries([...keys].map((k) => [k, this.expandEntry(`${k}/_`, true).map((c) => c.provider)])), accounts, models: catalog.map((m) => ({ account: m.provider, provider: accountBase(m.provider) ?? m.provider, id: m.id })) };
  }

  async getAccountStatuses(): Promise<AccountStatus[]> {
    const now = Date.now(), subscriptions = this.subscriptions(), statuses: AccountStatus[] = [];
    this.syncProviders(subscriptions);
    for (const provider of this.models.getProviders()) {
      const check = await this.models.checkAuth(provider.id), meta = this.accounts.meta(provider.id), credential = await this.accounts.read(provider.id), denial = this.rejected.get(provider.id);
      if (denial && credential) { const token = credential.type === "oauth" ? (denial.source === "refresh" ? credential.refresh : credential.access) : credential.key; if (token && tokenDigest(token) !== denial.digest) this.rejected.delete(provider.id); }
      const named = accountBase(provider.id) && accountBase(provider.id) !== provider.id;
      if (meta.detached || (!subscriptions.has(provider.id) && !credential && (!check || named))) continue;
      const cd = this.cooldowns.get(provider.id) ?? null, u = this.usage.get(provider.id);
      const status = meta.paused ? "Paused" : this.rejected.has(provider.id) || !check || (named && !credential) ? "Needs sign-in" : cd && cd > now ? (this.remaining.get(provider.id) === 0 ? "Out of allowance" : "Cooling down") : credential?.type === "oauth" && credential.expires <= now ? (provider.auth.oauth && credential.refresh ? "Refreshes on use" : "Needs sign-in") : "Connected";
      statuses.push({ allowance: this.allowances.get(provider.id) ?? null, remainingPercent: this.remaining.get(provider.id) ?? null, name: meta.name === provider.id ? subscriptions.get(provider.id) || meta.name : meta.name, paused: meta.paused, preferred: meta.preferred, status, lastUsed: this.lastUsed.get(provider.id) ?? null, id: provider.id, family: modelFamily(provider.id), authType: check?.type ?? credential?.type ?? "unknown", healthy: status === "Connected" || status === "Refreshes on use", cooldownUntil: cd !== null && cd > now ? cd : null, requests: u?.requests ?? 0, inputTokens: u?.inputTokens ?? 0, outputTokens: u?.outputTokens ?? 0, cacheReadTokens: u?.cacheReadTokens ?? 0, costUsd: u?.costUsd ?? 0 });
    }
    return statuses;
  }

  getTierSummary = () => [...this.tierChains.entries()].map(([name, chain]) => ({ name, chain }));
}
