import { readFileSync } from "node:fs";
import type { Api, Model, ProviderStreams } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { openAICodexResponsesApi } from "@earendil-works/pi-ai/api/openai-codex-responses.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { createProvider, type Provider } from "@earendil-works/pi-ai/models";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { ProviderCompatSchema } from "@earendil-works/pi-ai/providers/compat-schema";
import { ModelCostSchema, ModelInputLimitsSchema, ModelInputModalitySchema, ModelPromptCacheSchema, ThinkingLevelMapSchema } from "@earendil-works/pi-ai/providers/model-schema";
import { arr, bool, compile, lit, map, num, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import { z } from "zod";

const text = str({ minLength: 1 });
const headers = map(str());
const sampling = map(unknown());
const modelConfig = compile(obj({
  id: text, type: opt(lit("chat")), name: opt(text), api: opt(text), baseUrl: opt(text),
  reasoning: opt(bool()), input: opt(arr(ModelInputModalitySchema)), inputLimits: opt(ModelInputLimitsSchema),
  cost: opt(ModelCostSchema), promptCache: opt(ModelPromptCacheSchema), thinkingLevelMap: opt(ThinkingLevelMapSchema),
  contextWindow: opt(num({ exclusiveMinimum: 0 })), maxTokens: opt(num({ exclusiveMinimum: 0 })),
  headers: opt(headers), compat: opt(ProviderCompatSchema), samplingParams: opt(sampling),
  samplingParamsByThinkingLevel: opt(map(sampling)),
}, { open: true }));
const providerConfig = compile(obj({
  name: opt(text), api: opt(text), baseUrl: opt(text), apiKey: opt(text), authHeader: opt(bool()),
  headers: opt(headers), compat: opt(ProviderCompatSchema), models: arr(unknown()),
}, { open: true }));
const catalog = z.object({ providers: z.record(z.string(), z.unknown()) });
const streams = new Map<string, () => ProviderStreams>([
  ["anthropic-messages", anthropicMessagesApi], ["google-generative-ai", googleGenerativeAIApi],
  ["openai-codex-responses", openAICodexResponsesApi], ["openai-completions", openAICompletionsApi],
  ["openai-responses", openAIResponsesApi],
]);

function resolveValue(value: string, env: Record<string, string | undefined>) {
  if (value.startsWith("!")) return undefined;
  let missing = false;
  const result = value.replace(/\$([$!])|\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/gu, (_, escaped, braced, bare) => {
    if (escaped) return escaped;
    const resolved = env[braced ?? bare];
    if (!resolved) missing = true;
    return resolved ?? "";
  });
  return missing ? undefined : result;
}

export function loadPiModelProviders(path: string, native: readonly Provider[]): readonly Provider[] {
  let raw: unknown;
  try { raw = Bun.JSONC.parse(readFileSync(path, "utf8").replace(/^\uFEFF/u, "")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("Could not read Pi models.json; using built-in models.");
    return native;
  }
  const parsed = catalog.safeParse(raw);
  if (!parsed.success) { console.warn("Invalid Pi models.json; using built-in models."); return native; }
  const providers = new Map(native.map((p) => [p.id, p]));
  const builtins = new Map(builtinProviders().map((p) => [p.id, p]));
  for (const [id, config] of Object.entries(parsed.data.providers)) {
    if (!providerConfig.check(config) || !config.models.length) continue;
    const base = providers.get(id) ?? builtins.get(id), baseline = base?.getModels() ?? [];
    const ids = new Set(baseline.map((m) => m.id)), additions: Model<Api>[] = [];
    const implementations: Partial<Record<Api, ProviderStreams>> = Object.create(null);
    for (const entry of config.models) {
      if (!modelConfig.check(entry)) continue;
      if (ids.has(entry.id)) {
        if (base && !providers.has(id)) providers.set(id, base);
        continue;
      }
      const api = entry.api ?? config.api ?? baseline[0]?.api, baseUrl = entry.baseUrl ?? config.baseUrl ?? base?.baseUrl ?? baseline[0]?.baseUrl;
      if (!api || !baseUrl) continue;
      const implementation = baseline.some((m) => m.api === api) ? base : streams.get(api)?.();
      if (!implementation) continue;
      const extraHeaders = Object.fromEntries(Object.entries({ ...config.headers, ...entry.headers }).flatMap(([name, value]) => {
        const resolved = resolveValue(value, process.env);
        return resolved === undefined ? [] : [[name, resolved]];
      }));
      additions.push({
        id: entry.id, name: entry.name ?? entry.id, api, baseUrl, provider: id,
        reasoning: entry.reasoning ?? false, input: entry.input ?? ["text"], inputLimits: entry.inputLimits,
        cost: entry.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, promptCache: entry.promptCache,
        contextWindow: entry.contextWindow ?? 128000, maxTokens: entry.maxTokens ?? 16384,
        thinkingLevelMap: entry.thinkingLevelMap, samplingParams: entry.samplingParams,
        samplingParamsByThinkingLevel: entry.samplingParamsByThinkingLevel, headers: extraHeaders,
        compat: { ...config.compat, ...entry.compat },
      });
      implementations[api] = implementation;
      ids.add(entry.id);
    }
    if (!additions.length) continue;
    const custom = createProvider({ id, name: config.name, models: additions, api: implementations, auth: base?.auth ?? {
      apiKey: { name: "API key", resolve: async ({ credential }) => {
        const apiKey = credential?.key ?? (config.apiKey && resolveValue(config.apiKey, process.env));
        if (!apiKey) return undefined;
        return { auth: { apiKey, headers: config.authHeader ? { Authorization: `Bearer ${apiKey}` } : undefined }, source: credential ? "stored credential" : "Pi models.json" };
      } },
    } });
    if (!base) { providers.set(id, custom); continue; }
    const isBundled = (model: Model<Api>) => base.getModels().some((m) => m.id === model.id);
    const additionalModels = () => additions.filter((m) => !isBundled(m));
    providers.set(id, {
      ...base,
      getModels: () => [...base.getModels(), ...additionalModels()],
      getAllModels: () => [...(base.getAllModels?.() ?? base.getModels()), ...additionalModels()],
      stream: (model, ctx, opts) => (isBundled(model) ? base : custom).stream(model, ctx, opts),
      streamSimple: (model, ctx, opts) => (isBundled(model) ? base : custom).streamSimple(model, ctx, opts),
    });
  }
  return [...providers.values()];
}
