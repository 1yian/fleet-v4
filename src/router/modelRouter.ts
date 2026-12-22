import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { parseEnv } from "node:util";
import type { Api, Credential, Model, Models, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { createModels, getSupportedThinkingLevels, isModelType, type MutableModels, type Provider } from "@earendil-works/pi-ai/models";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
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
import { isGrokProvider } from "./grokBuild.ts";
import { fromPiTierProvider, parseTierSpec, piTiersSignature, readPiTiers, writePiReviewerChain } from "./piTiers.ts";

export type ModelFamily = "anthropic" | "openai" | "xai" | "other";
export interface Allowance { remaining: number | null; resetAt: number | null; plan: string | null; checkedAt: number; }
export interface ModelSelection { readonly provider: string; readonly modelId: string; readonly thinkingLevel: ModelThinkingLevel; readonly tier: string; readonly family: ModelFamily; }
export interface AccountStatus {
  readonly project?: string;
  readonly id: string; readonly family: string; readonly name: string; readonly preferred: boolean; readonly paused: boolean;
  readonly status: string; readonly allowance: Allowance | null; readonly remainingPercent: number | null; readonly lastUsed: number | null;
  readonly authType: string; readonly healthy: boolean; readonly cooldownUntil: number | null;
  readonly requests: number; readonly inputTokens: number; readonly outputTokens: number; readonly cacheReadTokens: number; readonly costUsd: number;
}

export type TierGroup = "firstmate" | "crew" | "review" | "background";
export type TierStorage = "fleet" | "pi";
const deepVisualChain = ["claude/claude-opus-5-6:high", "openai-codex/gpt-6.3-astra:xhigh", "google-vertex/gemini-4-neon:high"] as const;
export const TIERS = {
  orchestrator: { group: "firstmate", label: "First Mate", pi: "orchestrator", storage: "fleet", chain: ["claude/claude-opus-5-6:low", "openai-codex/gpt-6.3-astra:high", "google-vertex/gemini-4-neon:medium", "openai-codex/gpt-6.2-sol:low"] },
  quick: { group: "crew", label: "Quick", description: "Small, bounded chore with an obvious solution, such as a typo, rename, or simple documentation or config tweak.", pi: "quick", storage: "fleet", chain: ["openai-codex/gpt-6.1-terra:high", "claude/claude-haiku-5-5:xhigh", "strata/qwen3.8-flash-next-coder-iq1_m:high"] },
  default: { group: "crew", label: "Standard", description: "Typical feature, bug fix, or scoped code change with clear requirements. Use this tier when the task is underspecified or between tiers.", pi: "default", storage: "fleet", chain: ["openai-codex/gpt-6.3-astra:medium", "claude/claude-sonnet-5-6:high"] },
  deep: { group: "crew", label: "Deep", description: "Complex architecture, subtle root-cause debugging, security, or multi-system design.", pi: "deep", storage: "fleet", chain: deepVisualChain },
  visual: { group: "crew", label: "Visual", description: "Work whose acceptance depends on visual quality or visual judgment: UI and UX, layout, styling, copy and design passes, landing pages and websites (including building the real site or app screens from approved designs, checked by screenshots), design systems, motion graphics, ads, video, or other creative media.", pi: null, storage: "fleet", chain: deepVisualChain },
  reviewer: { group: "review", label: "Reviewer", description: "Code review by no-mistakes before a PR opens.", pi: "reviewer", storage: "pi", chain: ["claude/claude-sonnet-5-6:low", "openai-codex/gpt-6.2-sol:low", "google-vertex/gemini-4-neon:low"] },
  background: { group: "background", label: "Background", pi: "compact", storage: "fleet", chain: ["claude/claude-haiku-5-5:high", "openai-codex/gpt-6.1-terra:high", "strata/qwen3.8-flash-next-coder-iq1_m:high", "claude/claude-sonnet-5-6:medium", "openai-codex/gpt-6.2-sol:medium"] },
} as const satisfies Record<string, { readonly group: TierGroup; readonly label: string; readonly description?: string; readonly pi: string | null; readonly storage: TierStorage; readonly chain: readonly string[] }>;
export type TierId = keyof typeof TIERS;
export const reviewTiers = ["reviewer", "nm-fixer"] as const;
const isReviewTier = (tier: string): tier is typeof reviewTiers[number] => reviewTiers.some((name) => name === tier);
export type WorkerTierId = { [K in TierId]: (typeof TIERS)[K]["group"] extends "crew" ? K : never }[TierId];
export const workerTierCriteria = Object.fromEntries(
  (Object.entries(TIERS) as Array<[TierId, (typeof TIERS)[TierId]]>)
    .flatMap(([id, meta]) => (meta.group === "crew" && "description" in meta ? [[id, meta.description]] : [])),
) as Readonly<Record<WorkerTierId, string>>;
const USAGE_LIMIT_PATTERN = /usage[ _]limit|usage_not_included|insufficient_quota|quota (?:has been |is )?(?:exceeded|exhausted|reached)|exceeded your (?:current )?quota|(?:allowance|credits?|balance) (?:has been |is |are )?(?:exhausted|depleted|used up)|out of (?:credits|budget)/iu;
const OVERLOAD_COOLDOWN_MS = 15_000;
export function modelFallback(text?: string) {
  if (!text) return;
  if (USAGE_LIMIT_PATTERN.test(text)) return { reason: "usage limit reached", cooldownMs: usageLimitCooldownMs(text) };
  if (/\b(?:503|529|overload(?:ed)?(?:[_ -]error)?|service unavailable)\b/iu.test(text)) return { reason: "provider overloaded", cooldownMs: OVERLOAD_COOLDOWN_MS };
}
const usageLimitCooldownMs = (text: string) => { const mins = /try again in ~?(\d+) ?min/iu.exec(text)?.[1]; return mins ? Math.max(1, Number(mins)) * 60_000 : 3_600_000; };
const chainsEqual = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((v, i) => v === b[i]);
const modelName = (id: string) => id.split(/[-_]/u).reduce<string[]>((words, part) => (/^\d+$/u.test(part) && /\d$/u.test(words.at(-1) ?? "") ? [...words.slice(0, -1), `${words.at(-1)}.${part}`] : [...words, /^gpt$/iu.test(part) ? "GPT" : part.charAt(0).toUpperCase() + part.slice(1)]), []).join(" ");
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
  private readonly scoped = new Map<string, MutableModels>();
  private readonly allowances = new Map<string, Allowance>();
  private readonly remaining = new Map<string, number>();
  private readonly rejected = new Map<string, { source: "refresh" | "request"; digest: string }>();
  private readonly multiPassPath: string;
  private readonly piTiersPath: string;
  private piTiersSig = "";
  private readonly lastUsed = new Map<string, number>();
  private readonly providerTemplates = new Map<string, Provider>();
  private readonly accountAliases = new Map<string, readonly string[]>();
  private readonly piAccountAliases = new Map<string, readonly string[]>();
  private readonly tierChains = new Map<string, readonly string[]>();
  private readonly piTiers: Record<string, readonly string[]> = {};
  private readonly piTierChains = new Map<string, readonly string[]>();
  private overrides: FleetConfig["tiers"] = {};
  private readonly recent = new Map<string, { requests: number; lastAt: number }>();
  private readonly cooldowns = new Map<string, number>();
  private readonly usage = new Map<string, { requests: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; costUsd: number }>();
  private readonly stickyByKey = new Map<string, ModelSelection>();
  private roundRobinIndex = 0;

  get useTypeSafe() { return this.overrides["background"]?.useTypeSafe !== false; }

  static async create(config: FleetConfig): Promise<ModelRouter> {
    const authPath = expandHome(config.piAuthPath), modelsPath = join(dirname(authPath), "models.json");
    const modelsStorePath = join(dirname(authPath), "models-store.json");
    const accounts = new AccountStore(authPath, expandHome(config.dataDir));
    const catalog = await ModelRuntime.create({ credentials: accounts, modelsPath, modelsStorePath, allowModelNetwork: false, refreshOnCreate: existsSync(modelsStorePath) });
    return new ModelRouter(config, accounts, catalog);
  }

  private constructor(config: FleetConfig, accounts: AccountStore, catalog: ModelRuntime) {
    const authPath = expandHome(config.piAuthPath);
    this.accounts = accounts;
    this.models = createModels({ credentials: this.accounts });
    this.multiPassPath = join(dirname(authPath), "multi-pass.json");
    this.piTiersPath = expandHome(config.piTiersPath);
    for (const base of [piClaudeTransport(anthropicProvider(), dirname(authPath)), openaiCodexProvider(), opencodeProvider(), typesafeProvider(), xaiProvider(), piVertexProvider(dirname(authPath))]) {
      const builtins = base.getModels();
      const chatById = new Map(builtins.map((model) => [model.id, model]));
      for (const { id, api, baseUrl, name, input, inputLimits, cost, reasoning, thinkingLevelMap, contextWindow, maxTokens, compat, promptCache } of catalog.getProvider(base.id)?.getModels() ?? []) {
        if (chatById.has(id)) continue;
        const endpoint = baseUrl.replace(/\/+$/u, "");
        const transport = builtins.find((model) => model.api === api && model.baseUrl.replace(/\/+$/u, "") === endpoint);
        if (!transport) continue;
        chatById.set(id, {
          provider: base.id, id, api: transport.api, baseUrl: transport.baseUrl,
          name, input, inputLimits, cost, reasoning, thinkingLevelMap, contextWindow, maxTokens, compat, promptCache,
        });
      }
      if (base.id === "anthropic") {
        for (const family of ["opus", "sonnet"]) {
          const id = `claude-${family}-5-6`;
          const previous = builtins.find((m) => m.id === `claude-${family}-5-5`);
          if (previous && !chatById.has(id)) chatById.set(id, { ...previous, id, name: modelName(id) });
        }
      }
      const chatModels = [...chatById.values()];
      const provider: Provider = {
        ...base,
        getModels: () => chatModels,
        getAllModels: () => [...chatModels, ...(base.getAllModels?.() ?? []).filter((model) => !isModelType(model, "chat"))],
      };
      this.models.setProvider(this.observe(provider));
    }
    this.syncProviders();
    this.piTiersSig = piTiersSignature(this.piTiersPath);
    const loaded = readPiTiers(this.piTiersPath);
    for (const [alias, ids] of Object.entries(loaded.accounts)) { this.accountAliases.set(alias, ids); this.piAccountAliases.set(alias, ids); }
    for (const [name, chain] of Object.entries(loaded.tiers)) if (!isReviewTier(name)) this.piTiers[name] = chain;
    this.loadPiTierChains(loaded.tiers);
    this.applyTiers(config.tiers);
  }

  reloadPiTiers() {
    const sig = piTiersSignature(this.piTiersPath);
    if (sig === this.piTiersSig) return;
    const loaded = readPiTiers(this.piTiersPath);
    if (sig && !loaded.present) return;
    this.piTiersSig = sig;
    this.piAccountAliases.clear();
    for (const [alias, ids] of Object.entries(loaded.accounts)) this.piAccountAliases.set(alias, ids);
    this.loadPiTierChains(loaded.tiers);
  }

  private loadPiTierChains(fileTiers: Readonly<Record<string, readonly string[]>>) {
    for (const id of reviewTiers) {
      const chain = fileTiers[id];
      if (chain) this.piTierChains.set(id, chain); else this.piTierChains.delete(id);
    }
  }

  applyTiers(tiers: FleetConfig["tiers"]) {
    this.overrides = tiers; this.stickyByKey.clear(); this.tierChains.clear();
    for (const [name, chain] of Object.entries(this.piTiers)) this.tierChains.set(name, chain);
    for (const [id, tier] of Object.entries(TIERS)) if (tier.storage !== "pi") this.tierChains.set(id, this.inheritedChain(tier.pi) ?? tier.chain);
    for (const [name, entry] of Object.entries(tiers)) if (entry.chain) this.tierChains.set(name, entry.chain);
  }

  saveReviewerTier(chain: readonly string[] | null) {
    const meta = TIERS.reviewer;
    writePiReviewerChain(this.piTiersPath, chain ?? meta.chain, {
      defaultDescription: meta.description,
      createIfMissing: chain !== null,
    });
    this.reloadPiTiers();
  }

  getTierChain = (tier: string) => isReviewTier(tier) ? this.piTierChains.get(tier) ?? (tier === "reviewer" ? TIERS.reviewer.chain : []) : this.tierChains.get(tier) ?? [];
  private inheritedChain = (pi: string | null) => (pi ? this.piTiers[pi] : undefined);
  private piAccountsRecord = (): Record<string, readonly string[]> => Object.fromEntries(this.piAccountAliases.entries());
  private piProvidersOf = (account: string): string[] => {
    const aliases = [...this.piAccountAliases].filter(([, members]) => members.includes(account)).map(([alias]) => alias);
    return aliases.length || this.piAccountAliases.has(account) ? aliases : [account];
  };

  private subscriptions() {
    const entries = readJsonFile<{ subscriptions?: { provider: string; index: number; label?: string }[] }>(this.multiPassPath, {}).subscriptions;
    return new Map((Array.isArray(entries) ? entries : []).filter((s) => s && accountBase(s.provider) === s.provider && Number.isInteger(s.index) && s.index >= 2).map((s) => [`${s.provider}-${s.index}`, typeof s.label === "string" ? s.label : ""]));
  }

  syncProviders(subscriptions = this.subscriptions()) {
    const register = (models: MutableModels, id: string) => {
      const base = this.providerTemplates.get(accountBase(id) ?? "");
      if (!base || models.getProvider(id)) return;
      models.setProvider(this.observe({ ...base, id, name: id, getModels: () => base.getModels().map((m) => ({ ...m, provider: id })), getAllModels: () => (base.getAllModels?.() ?? base.getModels()).map((m) => ({ ...m, provider: id })) }));
    };
    for (const id of [...this.accounts.ids(), ...subscriptions.keys()]) register(this.models, id);
    for (const project of this.accounts.projects()) {
      const models = this.scoped.get(project) ?? createModels({ credentials: this.accounts.forProject(project) });
      this.scoped.set(project, models);
      for (const id of this.accounts.ids(project)) register(models, id);
    }
  }

  harnessModels(projectForSession: (id: string) => string | undefined): Models {
    const catalog = (provider: string) => this.scoped.get(this.accounts.meta(provider).project ?? "");
    const authorized = (provider: string, session?: string) => {
      if (isGrokProvider(provider)) throw new Error("Account unavailable outside a bound project worker");
      const owner = this.accounts.meta(provider);
      if (!owner.project) return this.models;
      if (!session || projectForSession(session) !== owner.project || owner.paused) throw new Error("Account unavailable for this conversation");
      return this.scoped.get(owner.project)!;
    };
    const views: Pick<Models, "getModel" | "streamSimple" | "completeSimple"> = {
      getModel: (provider, id) => this.models.getModel(provider, id) ?? catalog(provider)?.getModel(provider, id),
      streamSimple: (model, ctx, opts) => authorized(model.provider, opts?.sessionId).streamSimple(model, ctx, opts),
      completeSimple: (model, ctx, opts) => authorized(model.provider, opts?.sessionId).completeSimple(model, ctx, opts),
    };
    return Object.assign(Object.create(this.models), views);
  }

  observe(base: Provider): Provider {
    if (accountBase(base.id) === base.id) this.providerTemplates.set(base.id, base);
    const onResp = (id: string, status: number, headers: Record<string, string>, requestKey?: string) => {
      const used = headers["x-codex-primary-used-percent"];
      if (used && Number.isFinite(+used) && +used >= 0 && +used <= 100) this.remaining.set(id, 100 - Number(used));
      if (status === 503 || status === 529) this.coolForFallback(id, OVERLOAD_COOLDOWN_MS);
      if (status === 429 || status === 402) { const sec = Number(headers["retry-after"]); this.markCooldown(id, sec > 0 && Number.isFinite(sec) ? Math.min(sec, 86400) * 1000 : undefined); }
      if (status === 401) { if (requestKey) this.rejected.set(id, { source: "request", digest: tokenDigest(requestKey) }); else this.markCooldown(id); }
    };
    const onResult = <S extends { result(): Promise<{ stopReason: string; errorMessage?: string }> }>(id: string, stream: S) => {
      void stream.result().then((msg) => {
        if (msg.stopReason !== "error") return;
        const fallback = modelFallback(msg.errorMessage);
        if (fallback) this.coolForFallback(id, fallback.cooldownMs);
      }, () => {});
      return stream;
    };
    const oauth = base.auth.oauth;
    return {
      ...base,
      auth: { ...base.auth, ...(oauth ? { oauth: { ...oauth, refresh: async (c, signal) => { try { return await oauth.refresh(c, signal); } catch (error) { if (!signal?.aborted) { if (refreshDenied(error)) this.rejected.set(base.id, { source: "refresh", digest: tokenDigest(c.refresh) }); else this.markCooldown(base.id); } throw new Error("Provider could not refresh account"); } } } } : {}) },
      streamSimple: (m, c, opts) => onResult(m.provider, base.streamSimple(m, c, { ...opts, onResponse: async (r, model) => { onResp(m.provider, r.status, r.headers, opts?.apiKey); await opts?.onResponse?.(r, model); } })),
      stream: (m, c, opts) => onResult(m.provider, base.stream<Api>(m, c, { ...opts, onResponse: async (r, model) => { onResp(m.provider, r.status, r.headers, opts?.apiKey); await opts?.onResponse?.(r, model); } })),
    };
  }

  async refreshAllowance(id: string) {
    const project = this.accounts.meta(id).project;
    const store = project ? this.accounts.forProject(project) : this.accounts;
    const result = await readAllowance(accountBase(id) ?? "", await store.read(id));
    this.allowances.set(id, result);
    if (result.remaining !== null) this.remaining.set(id, result.remaining);
    if (result.remaining === 0) this.markCooldown(id, result.resetAt ? result.resetAt - Date.now() : 120_000);
  }

  didSignIn(id: string) { this.allowances.delete(id); this.rejected.delete(id); this.cooldowns.delete(id); this.remaining.delete(id); this.syncProviders(); }
  coolForFallback(id: string, durationMs: number) {
    this.cooldowns.set(id, Math.max(this.cooldowns.get(id) ?? 0, Date.now() + durationMs));
  }
  markCooldown(providerId: string, durationMs = 120_000) { this.cooldowns.set(providerId, Date.now() + durationMs); }

  recordUsage(providerId: string, stats: { readonly inputTokens?: number; readonly outputTokens?: number; readonly cacheReadTokens?: number; readonly costUsd?: number }, tier?: string) {
    if (tier) this.recent.set(tier, { requests: (this.recent.get(tier)?.requests ?? 0) + 1, lastAt: Date.now() });
    const cur = this.usage.get(providerId) ?? { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0 };
    this.lastUsed.set(providerId, Date.now());
    cur.requests += 1; cur.inputTokens += stats.inputTokens ?? 0; cur.outputTokens += stats.outputTokens ?? 0; cur.cacheReadTokens += stats.cacheReadTokens ?? 0; cur.costUsd += stats.costUsd ?? 0;
    this.usage.set(providerId, cur);
  }

  async completeText(tier: TierId, opts: { readonly systemPrompt?: string; readonly prompt: string; readonly timeoutMs?: number; readonly excludeFamily?: ModelFamily; readonly thinkingLevel?: ModelThinkingLevel; readonly signal?: AbortSignal }) {
    const resolved = await this.resolve(tier, { excludeFamily: opts.excludeFamily }), model = resolved && this.models.getModel(resolved.provider, resolved.modelId);
    if (!resolved || !model) return null;
    const selection = opts.thinkingLevel ? { ...resolved, thinkingLevel: opts.thinkingLevel } : resolved;
    const timeout = AbortSignal.timeout(opts.timeoutMs ?? 30_000), signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
    signal.throwIfAborted();
    const res = await this.models.completeSimple(model, { systemPrompt: opts.systemPrompt, messages: [{ role: "user", content: opts.prompt, timestamp: Date.now() }] }, { signal, reasoning: selection.thinkingLevel === "off" ? undefined : selection.thinkingLevel });
    if (res.usage) this.recordUsage(selection.provider, { inputTokens: res.usage.input, outputTokens: res.usage.output, cacheReadTokens: res.usage.cacheRead, costUsd: res.usage.cost?.total }, tier);
    if (res.stopReason !== "stop") throw new Error(`Model completion ended with ${res.stopReason}.`);
    return { text: res.content.filter((b): b is { type: "text"; text: string } => b.type === "text").map((b) => b.text).join("").trim(), selection };
  }

  private expandEntry(spec: string, preview = false, piNative = false, project?: string) {
    const { provider: providerKey, pin, model: modelId, effort } = parseTierSpec(spec, piNative ? "medium" : "low");
    if (!providerKey || !modelId) return [];
    const thinking = effort as ModelThinkingLevel;
    if (pin) return [{ provider: pin, modelId, thinking }];
    let providers: string[];
    if (piNative) {
      const group = this.piAccountAliases.get(providerKey);
      const base = providerKey === "claude" ? "anthropic" : providerKey;
      providers = [...(group ?? [base])];
      const pinned = [...this.piAccountAliases.values()].some((members) => members.includes(providerKey));
      if (!group && !pinned && accountBase(base) === base) {
        for (const id of this.accounts.ids()) if (accountBase(id) === base && id !== base) providers.push(id);
      }
    } else {
      const group = this.accountAliases.get(providerKey) ?? [...this.accountAliases.values()].find((m) => m.includes(providerKey));
      providers = [...(group ?? [providerKey === "claude" ? "anthropic" : providerKey])];
      for (const id of this.accounts.ids()) if ((!group || providerKey === accountBase(providerKey)) && providers.includes(accountBase(id) ?? "") && !providers.includes(id)) providers.push(id);
    }
    if (providers.length > 1) providers.push(...providers.splice(0, (preview ? this.roundRobinIndex : this.roundRobinIndex++) % providers.length));
    if (project) {
      const scoped = this.accounts.ids(project).filter(id => providers.some(p => accountBase(p) === accountBase(id)));
      providers = [...new Set([...scoped, ...providers])];
    }
    const priority = (id: string) => { const meta = this.accounts.meta(id); return Number(meta.preferred) + (meta.project ? 2 : 0); };
    providers.sort((a, b) => priority(b) - priority(a));
    return providers.map((provider) => ({ provider, modelId, thinking }));
  }

  async resolve(tier: string, opts?: { readonly project?: string; readonly stickyKey?: string; readonly excludeFamily?: ModelFamily; readonly excludeModels?: ReadonlySet<string>; readonly override?: { readonly provider: string; readonly modelId: string; readonly thinkingLevel?: ModelThinkingLevel } }): Promise<ModelSelection | null> {
    const review = isReviewTier(tier);
    if (review) this.reloadPiTiers();
    const project = Object.hasOwn(workerTierCriteria, tier) ? opts?.project : undefined;
    const statuses = await this.getAccountStatuses({ project }), preferred = new Set(statuses.filter((a) => a.project || a.preferred).map((a) => a.id)), active = new Set(statuses.filter((a) => a.healthy).map((a) => a.id));
    if (!review && opts?.override && active.has(opts.override.provider)) {
      const found = this.models.getModel(opts.override.provider, opts.override.modelId);
      if (found) return { provider: found.provider, modelId: found.id, thinkingLevel: opts.override.thinkingLevel ?? "low", tier: "override", family: modelFamily(found.provider) };
    }
    const now = Date.now(), cached = !review && opts?.stickyKey ? this.stickyByKey.get(opts.stickyKey) : undefined;
    if (cached && cached.tier === tier && active.has(cached.provider) && ![...active].some((id) => accountBase(id) === accountBase(cached.provider) && id !== cached.provider && preferred.has(id)) && (this.cooldowns.get(cached.provider) ?? 0) <= now) return cached;
    const scoped = project ? this.scoped.get(project) : undefined;
    const available = [...(await scoped?.getAvailable() ?? []), ...await this.models.getAvailable()];
    const chosen = this.choose(tier, available.filter((m) => active.has(m.provider) && !opts?.excludeModels?.has(`${m.provider}/${m.id}`)), preferred, opts?.excludeFamily, false, project);
    if (!review && chosen && opts?.stickyKey) this.stickyByKey.set(opts.stickyKey, chosen);
    return chosen;
  }

  private choose(tier: string, available: readonly Model<Api>[], preferred: Set<string>, excludeFamily?: ModelFamily, preview = false, project?: string): ModelSelection | null {
    const piNative = isReviewTier(tier);
    const now = Date.now(), chain = piNative ? this.getTierChain(tier) : this.tierChains.get(tier) ?? this.tierChains.get("default") ?? [], byKey = new Map(available.map((m) => [`${m.provider}/${m.id}`, m]));
    for (const spec of chain) for (const c of this.expandEntry(spec, preview, piNative, project)) {
      const fam = modelFamily(c.provider);
      if ((this.cooldowns.get(c.provider) ?? 0) > now || (excludeFamily && fam === excludeFamily)) continue;
      const exact = byKey.get(`${c.provider}/${c.modelId}`);
      if (exact) return { provider: exact.provider, modelId: exact.id, thinkingLevel: c.thinking, tier, family: fam };
    }
    const pool = available.filter((m) => (this.cooldowns.get(m.provider) ?? 0) <= now && (!excludeFamily || modelFamily(m.provider) !== excludeFamily));
    const anyModel = piNative || chain.some((s) => s.split("/")[0]?.includes("@")) ? undefined : pool.find((m) => preferred.has(m.provider)) ?? pool[0];
    return anyModel ? { provider: anyModel.provider, modelId: anyModel.id, thinkingLevel: "low", tier, family: modelFamily(anyModel.provider) } : null;
  }

  async routingStatus(activeClassifier: string | null = null) {
    this.reloadPiTiers();
    const now = Date.now(), accounts = await this.getAccountStatuses(), accountById = new Map(accounts.map((a) => [a.id, a]));
    const catalog = (await this.models.getAvailable()).filter((m) => accountById.has(m.provider));
    const healthy = new Set(accounts.filter((a) => a.healthy).map((a) => a.id)), preferred = new Set(accounts.filter((a) => a.preferred).map((a) => a.id));
    const active = catalog.filter((m) => healthy.has(m.provider)), named = (m: Pick<Model<Api>, "id" | "name">) => (m.name && m.name !== m.id ? m.name : modelName(m.id));
    const allKnown = this.models.getProviders().flatMap((p) => p.getAllModels?.() ?? p.getModels());
    const piAccounts = this.piAccountsRecord();
    const findKnown = (expanded: ReadonlyArray<{ provider: string; modelId: string }>) =>
      catalog.find((m) => expanded.some((c) => c.provider === m.provider && c.modelId === m.id))
      ?? allKnown.find((m) => expanded.some((c) => c.provider === m.provider && c.modelId === m.id));
    const entryState = (expanded: ReadonlyArray<{ provider: string; modelId: string }>) => {
      const listed = expanded.filter((c) => catalog.some((m) => m.provider === c.provider && m.id === c.modelId)), usable = listed.filter((c) => healthy.has(c.provider));
      if (!listed.length) {
        const knownAcc = expanded.map((c) => accountById.get(c.provider)).find(Boolean);
        return knownAcc && !knownAcc.healthy ? knownAcc.status : "Not connected";
      }
      if (usable.some((c) => (this.cooldowns.get(c.provider) ?? 0) <= now)) return "ready";
      return usable.length ? "Cooling down" : accountById.get(listed[0]!.provider)?.status ?? "Unavailable";
    };
    const tiers = (Object.keys(TIERS) as TierId[]).map((id) => {
      const meta = TIERS[id], { group, label, pi, storage } = meta, piNative = storage === "pi", description = "description" in meta ? meta.description : undefined, chain = this.getTierChain(id), inherited = piNative ? this.piTierChains.get(id) : this.inheritedChain(pi);
      const overridden = piNative ? (!!inherited && !chainsEqual(inherited, meta.chain)) : !!this.overrides[id]?.chain;
      const resolved = this.choose(id, active, preferred, undefined, true);
      const liveIndex = resolved ? chain.findIndex((spec) => this.expandEntry(spec, true, piNative).some((c) => c.provider === resolved.provider && c.modelId === resolved.modelId)) : -1;
      const entries = chain.map((spec, i) => {
        const parsed = parseTierSpec(spec, piNative ? "medium" : "low");
        const resolvedProvider = piNative && !parsed.pin ? fromPiTierProvider(parsed.provider, piAccounts) : { provider: parsed.provider, account: parsed.pin || null };
        const expanded = this.expandEntry(spec, true, piNative), known = findKnown(expanded);
        return { spec, provider: resolvedProvider.provider, account: resolvedProvider.account, model: parsed.model, effort: parsed.effort, hasEffort: parsed.hasEffort, name: known ? named(known) : modelName(parsed.model), state: i === liveIndex ? "live" : entryState(expanded) };
      });
      const resolvedModel = resolved ? this.models.getModel(resolved.provider, resolved.modelId) : undefined;
      const live = resolved ? { index: liveIndex, provider: resolved.provider, accountName: accountById.get(resolved.provider)?.name ?? resolved.provider, model: resolved.modelId, name: resolvedModel ? named(resolvedModel) : modelName(resolved.modelId), effort: resolved.thinkingLevel } : null;
      return { id, group, label, storage, description, chain, entries, overridden, source: !piNative && overridden ? "fleet.yaml" : inherited ? `Pi tiers.json${pi === id ? "" : ` · ${pi}`}` : "Built-in", live, failover: !!live && live.index !== 0, usage: piNative ? null : this.recent.get(id) ?? null };
    });
    const keys = new Set(["claude", ...this.accountAliases.keys(), ...catalog.map((m) => m.provider), ...catalog.map((m) => accountBase(m.provider) ?? m.provider)]);
    const piKeys = new Set(["claude", ...this.piAccountAliases.keys(), ...catalog.map((m) => m.provider)]);
    return {
      tiers, classifier: { enabled: this.useTypeSafe, active: activeClassifier }, accounts,
      groups: Object.fromEntries([...keys].map((k) => [k, this.expandEntry(`${k}/_`, true).map((c) => c.provider)])),
      piAliases: [...this.piAccountAliases.keys()],
      piGroups: Object.fromEntries([...piKeys].map((k) => [k, this.expandEntry(`${k}/_`, true, true).map((c) => c.provider)])),
      models: catalog.map((m) => ({ account: m.provider, provider: accountBase(m.provider) ?? m.provider, piProviders: this.piProvidersOf(m.provider), id: m.id, name: named(m), efforts: getSupportedThinkingLevels(m) })),
    };
  }

  async getAccountStatuses(scope: "all" | { project?: string } = {}): Promise<AccountStatus[]> {
    const now = Date.now(), subscriptions = this.subscriptions(), statuses: AccountStatus[] = [];
    this.syncProviders(subscriptions);
    const pools = new Map<string | undefined, MutableModels>([[undefined, this.models]]);
    for (const [project, models] of this.scoped) if (scope === "all" || project === scope.project) pools.set(project, models);
    for (const [project, models] of pools) for (const provider of models.getProviders()) {
      const meta = this.accounts.meta(provider.id);
      if (meta.project !== project) continue;
      const store = project ? this.accounts.forProject(project) : this.accounts;
      const check = await models.checkAuth(provider.id), credential = await store.read(provider.id), denial = this.rejected.get(provider.id);
      if (denial && credential) { const token = credential.type === "oauth" ? (denial.source === "refresh" ? credential.refresh : credential.access) : credential.key; if (token && tokenDigest(token) !== denial.digest) this.rejected.delete(provider.id); }
      const named = accountBase(provider.id) && accountBase(provider.id) !== provider.id;
      if (meta.detached || (!subscriptions.has(provider.id) && !credential && (!check || named))) continue;
      const cd = this.cooldowns.get(provider.id) ?? null, u = this.usage.get(provider.id);
      const status = meta.paused ? "Paused" : this.rejected.has(provider.id) || !check || (named && !credential) ? "Needs sign-in" : cd && cd > now ? (this.remaining.get(provider.id) === 0 ? "Out of allowance" : "Cooling down") : credential?.type === "oauth" && credential.expires <= now ? (provider.auth.oauth && credential.refresh ? "Refreshes on use" : "Needs sign-in") : "Connected";
      statuses.push({ project, allowance: this.allowances.get(provider.id) ?? null, remainingPercent: this.remaining.get(provider.id) ?? null, name: meta.name === provider.id ? subscriptions.get(provider.id) || meta.name : meta.name, paused: meta.paused, preferred: meta.preferred, status, lastUsed: this.lastUsed.get(provider.id) ?? null, id: provider.id, family: modelFamily(provider.id), authType: check?.type ?? credential?.type ?? "unknown", healthy: status === "Connected" || status === "Refreshes on use", cooldownUntil: cd !== null && cd > now ? cd : null, requests: u?.requests ?? 0, inputTokens: u?.inputTokens ?? 0, outputTokens: u?.outputTokens ?? 0, cacheReadTokens: u?.cacheReadTokens ?? 0, costUsd: u?.costUsd ?? 0 });
    }
    return statuses;
  }
}
