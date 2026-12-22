import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { z } from "zod";
import type { FleetPulse, LiveBusEvent } from "../board/types.ts";
import { presenceAction } from "../board/presence.ts";
import { createCardSnapshotter } from "../board/snapshot.ts";
import { attachedText } from "../attachments.ts";
import { HostConfigSchema, RepoConfigSchema, SourceConfigSchema } from "../config/schema.ts";
import { InvalidCardAction, type FleetRuntime } from "../harness/runtime.ts";
import { AccountSignIn } from "../router/accountStore.ts";
import { TIERS, workerTierCriteria, type TierId, type WorkerTierId } from "../router/modelRouter.ts";
import { GROK_BUILD, grokAccountId, grokCatalog, grokSettings } from "../router/grokBuild.ts";
import { PiTiersError } from "../router/piTiers.ts";
import { refreshTailscaleStatus } from "../runner/hosts.ts";
import { getWorktreeDiff, runStartupScript } from "../runner/worktree.ts";
import { parseSecretHttpUrl, SecretInputError } from "../security/secretStore.ts";
import { attachmentRoute, InvalidAttachment, maxFileBytes, resolveAttachments } from "./attachments.ts";
import { DiscordConfigPatchSchema } from "../discord/types.ts";

const SourceInputSchema = SourceConfigSchema.omit({ secrets: true }).extend({
  id: SourceConfigSchema.shape.id.optional(),
  newSecret: z.object({ name: SourceConfigSchema.shape.secrets.unwrap().element, value: z.string().min(1) }).optional(),
});
const CHAT_PAGE_SIZE = 16;
const validChatClientId = (id: unknown): id is string => typeof id === "string" && /^[0-9a-f]{32}$/u.test(id);
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, Authorization" };
const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".m4a": "audio/mp4", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".pdf": "application/pdf", ".json": "application/json; charset=utf-8", ".webmanifest": "application/manifest+json; charset=utf-8", ".woff2": "font/woff2" };
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...CORS } });
const notFound = (what = "Not found") => json({ error: what }, 404);
const readJson = <T>(req: Request) => req.json() as Promise<T>;
const mateRejected = () => json({ error: "Mate selectors are retired. Fleet has one First Mate; use project to select work." }, 400);
const dec = (m: RegExpExecArray, i = 1) => decodeURIComponent(m[i]!);

async function isFleetPageOrigin(origin: string | null, url: URL, port: number | undefined, route: "private" | "voice"): Promise<boolean> {
  const direct = origin === url.origin && url.protocol === "http:" && Number(url.port || 80) === port;
  if (direct && (url.hostname === "localhost" || url.hostname === "127.0.0.1" || (route === "voice" && url.hostname === "[::1]"))) return true;
  if (!direct && !origin?.startsWith("https:")) return false;
  const self = (await refreshTailscaleStatus())?.Self;
  const dns = self?.DNSName?.toLowerCase().replace(/\.$/u, "");
  const host = self?.HostName?.toLowerCase();
  return (!!dns && origin === `https://${dns}`) || (direct && (url.hostname === dns || url.hostname === (route === "voice" ? host : host?.replace(/\.$/u, ""))));
}

function triggerSummaries(runtime: FleetRuntime, now: number) {
  const { triggers } = runtime.cards;
  const scrub = (text: string) => runtime.scrubber.scrubText(text);
  return triggers.list().flatMap(({ id, owner, state, fires, errors, last, next, expires, spec }) => {
    const visibleUntil = spec.when.startsWith("at:") ? Math.min(next, expires ?? next) : null;
    if (visibleUntil !== null && (state === "fired" || state === "expired" || visibleUntil <= now)) return [];
    return [{
      id, owner, state, fires, errors, last, visibleUntil,
      when: scrub(spec.when), note: scrub(spec.note), every: spec.every, timezone: spec.timezone,
      mode: spec.mode, action: spec.do, project: spec.project,
      next: state !== "active" ? null : spec.when.startsWith("event:") ? { kind: "event" as const } : { kind: "scheduled" as const, time: next },
      runs: triggers.log(id, 5).map(({ occurrence, time, result }) => ({ occurrence, time, result: scrub(result) })),
    }];
  });
}

export type TriggerSummary = ReturnType<typeof triggerSummaries>[number];

const eventPulses = new WeakMap<LiveBusEvent, FleetPulse>();

function sseStream(runtime: FleetRuntime, cardId: string | null): Response {
  const enc = new TextEncoder();
  let cleanup: (() => void) | null = null;
  const stream = new ReadableStream({
    start(controller) {
      const send = (event: string, payload: unknown) => { try { controller.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`)); } catch {} };
      let unsub: () => void;
      if (cardId) {
        let canceled = false, stop: (() => void) | undefined;
        unsub = () => { canceled = true; stop?.(); };
        void runtime.watchWorkerTrace(cardId, (p) => { if (!canceled) send("worker.stream", p); })
          .then((w) => { stop = () => { void w.stop(); }; if (canceled) stop(); void w.closed.then(() => { if (!canceled) { cleanup?.(); controller.close(); } }); })
          .catch(() => { if (!canceled) { send("worker.error", {}); cleanup?.(); controller.close(); } });
      } else {
        send("connected", { ts: Date.now(), pulse: runtime.cards.getPulse() });
        unsub = runtime.bus.subscribe((evt) => {
          if (evt.type === "chat.stream") return send("fleet", evt);
          let pulse = eventPulses.get(evt);
          if (!pulse) { pulse = runtime.cards.getPulse(); eventPulses.set(evt, pulse); }
          send("fleet", { ...evt, pulse });
        });
      }
      const ka = setInterval(() => { try { controller.enqueue(enc.encode(": keepalive\n\n")); } catch { clearInterval(ka); } }, 20_000);
      cleanup = () => { clearInterval(ka); unsub(); };
    },
    cancel() { cleanup?.(); },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "Access-Control-Allow-Origin": "*" } });
}

export function startFleetHttpServer(runtime: FleetRuntime, opts?: { readonly host?: string; readonly port?: number; readonly webDistDir?: string }): ReturnType<typeof Bun.serve> {
  const webDistDir = opts?.webDistDir ?? resolve(import.meta.dirname, "../../web/dist"), cfg = runtime.configStore.get();
  const hostname = opts?.host ?? cfg.host ?? "127.0.0.1", port = opts?.port ?? cfg.port ?? 4100;
  const notifyCfg = async (kind: string, id?: string) => { await runtime.runDiagnostics(); runtime.bus.publish("config.updated", id ? { kind, id } : { kind }); };
  const sourceChanged = (id: string) => runtime.bus.publish("config.updated", { kind: "source", id });
  const signIn = new AccountSignIn(runtime.router, runtime.scrubber.scrubText);
  const snapshotCard = createCardSnapshotter();

  const voice = runtime.voice;
  const trustedVoiceOrigin = (() => { try { const parsed = new URL(process.env.FLEET_VOICE_ORIGIN ?? ""); return parsed.protocol === "https:" || (parsed.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)) ? parsed.origin : undefined; } catch { return undefined; } })();
  const cardDetailPath = /^\/api\/cards\/([^/]+)(?:\/(summary|diff|worker-logs))?$/u;
  type Ctx = { req: Request; url: URL; m: RegExpExecArray; cardReview: boolean };
  const routes: Array<[string, RegExp, (ctx: Ctx) => Response | Promise<Response>]> = [
    ["POST", /^\/api\/axi$/u, async ({ req }) => {
      const auth = req.headers.get("authorization") ?? "", token = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : null;
      const args = (req.headers.get("content-type") ?? "").includes("application/json")
        ? await readJson<{ args?: string[] }>(req).then((b) => (Array.isArray(b.args) ? b.args.map(String) : []))
        : new URLSearchParams(await req.text()).getAll("a");
      if (args[0] === "humanize") server.timeout(req, 0);
      const res = await runtime.executeAxi(token, args, req.headers.get("x-fleet-cwd") ?? undefined);
      return new Response(res.stdout, { status: res.exitCode === 0 ? 200 : res.exitCode === 2 ? 400 : 422, headers: { "Content-Type": "text/plain; charset=utf-8", ...CORS } });
    }],
    ["GET", /^\/api\/voice$/u, async () => json(await voice.status())],
    ["GET", /^\/api\/voice\/route$/u, () => json({ route: voice.route() })],
    ["POST", /^\/api\/voice$/u, async ({ req }) => { await voice.change(await req.json()); return json({ ok: true }); }],
    ["POST", /^\/api\/voice\/transcribe$/u, async ({ req }) => json(await voice.transcribe(req))],
    ["GET", /^\/api\/discord$/u, () => json(runtime.discord.status())],
    ["PUT", /^\/api\/discord$/u, async ({ req }) => {
      const parsed = DiscordConfigPatchSchema.safeParse(await req.json());
      if (!parsed.success) return json({ error: "Invalid Discord settings" }, 400);
      return json(await runtime.discord.updateConfig(parsed.data));
    }],
    ["POST", /^\/api\/discord\/token$/u, async ({ req }) => {
      const parsed = z.object({ token: z.string() }).safeParse(await req.json());
      if (!parsed.success) return json({ error: "Token string is required" }, 400);
      try { return json(await runtime.discord.setToken(parsed.data.token)); }
      catch (err) { if (err instanceof SecretInputError) return json({ error: err.message }, 400); throw err; }
    }],
    ["POST", /^\/api\/discord\/reconnect$/u, async () => json(await runtime.discord.reconnect())],
    ["GET", /^\/api\/models$/u, async () => json(await runtime.routingStatus())],
    ["GET", /^\/api\/models\/projects\/([^/]+)$/u, async ({ m }) => {
      const repo = runtime.configStore.getRepo(dec(m));
      return repo ? json(await grokSettings(repo, runtime.router.accounts)) : notFound("Unknown project");
    }],
    ["PUT", /^\/api\/models\/projects\/([^/]+)\/(\w+)$/u, async ({ req, m }) => {
      const repo = runtime.configStore.getRepo(dec(m)), tier = dec(m, 2) as WorkerTierId;
      if (!repo || !Object.hasOwn(workerTierCriteria, tier)) return notFound();
      const { key } = z.object({ key: z.string().nullable() }).strict().parse(await req.json());
      const store = runtime.router.accounts, account = store.grokBuild(repo);
      if (!account) return notFound();
      if (key === null) delete account.routes[tier];
      else {
        if (!(account.expires > Date.now())) return json({ error: "Reconnect Grok Build." }, 409);
        const choices = await grokCatalog(account).catch(() => null);
        if (!choices) return json({ error: "Could not load team models." }, 502);
        const choice = choices.find(c => c.key === key);
        if (!choice) return json({ error: "Choose an available team model." }, 400);
        const current = store.grokBuild(repo);
        if (account.id !== current?.id) return json({ error: "Account changed. Reload models." }, 409);
        account.routes = { ...current.routes, [tier]: choice };
      }
      store.saveGrokBuild(repo, account);
      return json({ ok: true });
    }],
    ["DELETE", /^\/api\/models\/projects\/([^/]+)$/u, async ({ m }) => {
      const repo = runtime.configStore.getRepo(dec(m));
      if (!repo) return notFound("Unknown project");
      await runtime.router.accounts.delete(grokAccountId(repo.id));
      return json({ ok: true });
    }],
    ["PUT", /^\/api\/models\/(\w+)$/u, async ({ req, m }) => {
      const tier = dec(m); if (!Object.hasOwn(TIERS, tier)) return notFound();
      const tierId = tier as TierId;
      const parsed = z.object({ chain: z.array(z.string().max(256).regex(/^[\w.-]+(?:@[\w.-]+)?\/[\w./-]+(?::(?:off|minimal|low|medium|high|xhigh|max))?$/u)).min(1).nullable().optional(), useTypeSafe: z.boolean().optional() }).strict().safeParse(await req.json());
      if (!parsed.success || (parsed.data.chain === undefined && parsed.data.useTypeSafe === undefined) || (parsed.data.useTypeSafe !== undefined && tierId !== "background")) return json({ error: "Invalid routing chain" }, 400);
      const { chain, useTypeSafe } = parsed.data;
      if (chain?.some(spec => spec.split("/")[0]!.split("@").includes(GROK_BUILD))) return json({ error: "Grok Build is only available to project workers." }, 400);
      if (TIERS[tierId].storage === "pi") runtime.router.reloadPiTiers();
      if (chain && chain.length > Math.max(64, runtime.router.getTierChain(tierId).length)) return json({ error: "Invalid routing chain" }, 400);
      if (TIERS[tierId].storage === "pi") {
        try {
          runtime.router.saveReviewerTier(chain!);
          return json({ ok: true });
        } catch (err) {
          return json({ error: err instanceof Error ? err.message : "Failed to save Pi tiers.json" }, err instanceof PiTiersError ? 422 : 500);
        }
      }
      const tiers = { ...runtime.configStore.get().tiers }, next = { ...tiers[tierId] };
      if (chain === null) { delete next.chain; if (tierId !== "background") delete next.useTypeSafe; } else if (chain) next.chain = chain;
      if (useTypeSafe !== undefined) next.useTypeSafe = useTypeSafe;
      if (next.chain || next.useTypeSafe !== undefined) tiers[tierId] = next; else delete tiers[tierId];
      runtime.configStore.update({ tiers }); runtime.router.applyTiers(tiers); return json({ ok: true });
    }],
    ["GET", /^\/api\/accounts$/u, async () => json({ accounts: await runtime.router.getAccountStatuses("all"), agy: process.env.FLEET_ANTIGRAVITY === "1" ? !!Bun.which("agy") : null })],
    ["POST", /^\/api\/accounts\/login$/u, async ({ req }) => {
      try {
        const { provider, account, project } = z.object({ provider: z.enum(["openai-codex", "anthropic", "xai", GROK_BUILD]), account: z.string().min(1).optional(), project: z.string().min(1).optional() }).strict().parse(await req.json());
        const repo = project ? runtime.configStore.getRepo(project) : undefined;
        if (project && !repo) return notFound("Unknown project");
        if (account && !(await runtime.router.getAccountStatuses("all")).some((a) => a.id === account)) return notFound();
        const flow = signIn.start(provider, account, repo);
        return flow ? json(flow, 201) : json({ error: "Another sign-in is in progress. Finish or cancel it before starting a new one." }, 409);
      } catch { return json({ error: "Cannot start provider sign-in" }, 400); }
    }],
    ["GET", /^\/api\/accounts\/login\/([\w-]+)$/u, ({ m }) => { const v = signIn.view(dec(m)); return v ? Response.json(v, { headers: { "Cache-Control": "no-store" } }) : notFound(); }],
    ["POST", /^\/api\/accounts\/login\/([\w-]+)$/u, async ({ req, m }) => { try { signIn.submit(dec(m), z.object({ code: z.string().trim().min(1).max(4096) }).parse(await req.json()).code); return json({ ok: true }); } catch { return json({ error: "Cannot submit authorization code" }, 400); } }],
    ["DELETE", /^\/api\/accounts\/login\/([\w-]+)$/u, ({ m }) => { signIn.cancel(dec(m)); return json({ ok: true }); }],
    ["POST", /^\/api\/accounts\/([\w-]+)\/allowance$/u, async ({ m }) => { try { await runtime.router.refreshAllowance(dec(m)); return json({ ok: true }); } catch { return json({ error: "Provider allowance unavailable" }, 422); } }],
    ["PATCH", /^\/api\/accounts\/([\w-]+)$/u, async ({ req, m }) => {
      const id = dec(m); if (!(await runtime.router.getAccountStatuses("all")).some((a) => a.id === id)) return notFound();
      try { runtime.router.accounts.patch(id, z.object({ name: z.string().trim().min(1).max(64).optional(), preferred: z.boolean().optional(), paused: z.boolean().optional() }).strict().parse(await req.json())); return json({ ok: true }); } catch { return json({ error: "Invalid account update" }, 400); }
    }],
    ["DELETE", /^\/api\/accounts\/([\w-]+)$/u, async ({ m }) => { const id = dec(m); if (!(await runtime.router.getAccountStatuses("all")).some((a) => a.id === id)) return notFound(); await runtime.router.accounts.delete(id); return json({ ok: true }); }],
    ["POST", /^\/api\/presence$/u, async ({ req }) => {
      const input = presenceAction.safeParse(await req.json().catch(() => null));
      if (!input.success) return json({ error: "Invalid presence action" }, 400);
      return json(runtime.cards.presence.update(input.data));
    }],
    ["GET", /^\/api\/events$/u, ({ url }) => sseStream(runtime, url.searchParams.get("cardId"))],
    ["GET", /^\/api\/health$/u, () => json({ ok: true })],
    ["GET", /^\/api\/ready$/u, () => { const status = runtime.readiness(); return json(status, status.ok ? 200 : 503); }],
    ["GET", /^\/api\/service-check$/u, async () => json(await runtime.checkLocalService())],
    ["GET", /^\/api\/bootstrap$/u, () => {
      const config = runtime.configStore.get(), now = Date.now();
      return json({
        config, inboxNow: now, presence: runtime.cards.presence.current, pulse: runtime.cards.getPulse(), cards: runtime.cards.list().map(snapshotCard),
        forks: runtime.cards.listForks(),
        triggers: triggerSummaries(runtime, now), initiatives: runtime.cards.listInitiatives(), jev: runtime.decisions.getStats(),
        scrubber: runtime.scrubber.getStats(), secrets: runtime.secretStore.listMeta(),
        sourceSecrets: runtime.secretStore.listSourceMeta(config.sources.flatMap((s) => s.secrets)), voiceRevision: voice.revision(),
      });
    }],
    ["GET", /^\/api\/diagnostics$/u, async ({ url }) => json({ diagnostics: await runtime.diagnostics.current(url.searchParams.get("probe") === "true"), scheduler: runtime.readiness() })],
    ["GET", /^\/api\/doctor$/u, async () => { const diagnostics = await runtime.runDiagnostics({ probeRemoteHosts: true }); const scheduler = runtime.readiness(); return json({ ok: scheduler.ok && diagnostics.overallStatus !== "degraded", scheduler, accounts: await runtime.router.getAccountStatuses(), jev: runtime.decisions.getStats(), scrubber: runtime.scrubber.getStats(), diagnostics }); }],
    ["GET", /^\/api\/hosts$/u, () => json({ hosts: runtime.configStore.get().hosts, probes: runtime.diagnostics.getCachedHostProbes(), discoveredPeers: runtime.discoverPeers() })],
    ["GET", /^\/api\/hosts\/discover$/u, () => json({ peers: runtime.discoverPeers() })],
    ["POST", /^\/api\/hosts$/u, async ({ req }) => {
      const b = await readJson<Record<string, unknown>>(req);
      if (typeof b["sshTarget"] === "string" && b["sshTarget"] && b["bootstrap"] !== false) return json(await runtime.addAndBootstrapHost(b as never), 201);
      const host = runtime.configStore.upsertHost(HostConfigSchema.parse(b)), probe = await runtime.probeHostById(host.id);
      await notifyCfg("host", host.id); return json({ host, probe }, 201);
    }],
    ["POST", /^\/api\/hosts\/([^/]+)\/(probe|bootstrap)$/u, async ({ m }) => json({ probe: await runtime.probeHostById(dec(m), m[2] === "bootstrap"), diagnostics: await runtime.runDiagnostics() })],
    ["DELETE", /^\/api\/hosts\/([^/]+)$/u, async ({ m }) => { const ok = runtime.configStore.deleteHost(dec(m)); await notifyCfg("host"); return json({ ok }); }],
    ["GET", /^\/api\/wakes$/u, ({ url }) => json({ wakes: runtime.cards.listRecentWakes(Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? 40) || 40))) })],
    ["GET", /^\/api\/cards\/([^/]+)\/trace$/u, async ({ url, m }) => { const t = Number(url.searchParams.get("through")); return !Number.isSafeInteger(t) || t < 1 ? json({ error: "Invalid transcript cursor" }, 400) : json(await runtime.olderWorkerTrace(dec(m), t)); }],
    ["GET", /^\/api\/chats\/(firstmate)$/u, ({ m, url }) => {
      const id = dec(m), history = runtime.getChatHistory(id), before = url.searchParams.get("before"), from = url.searchParams.get("from");
      const cursor = before ? history.findIndex((msg) => msg.id === before) : history.length, end = cursor < 0 ? history.length : cursor, limit = Number(url.searchParams.get("limit") ?? CHAT_PAGE_SIZE);
      let start = limit > 0 ? Math.max(0, end - Math.ceil(limit)) : 0;
      if (from) { const idx = history.findIndex((msg) => msg.id === from); if (idx >= 0) start = Math.min(start, idx); }
      const messages = history.slice(start, end);
      return json({ mateId: id, messages, ...(cursor < 0 ? { reset: true } : {}), hasEarlier: start > 0, serverTime: Date.now(), seq: runtime.bus.seq, stream: runtime.getLiveStream(id), charter: runtime.configStore.getCharter(id) });
    }],
    ["GET", /^\/api\/chats\/(firstmate)\/messages\/receipt\/([0-9a-f]{32})$/u, ({ m }) => {
      const stored = runtime.getChatHistory(dec(m)).some((message) => message.clientId === m[2] && message.delivery !== "failed");
      return json({ stored });
    }],
    ["POST", /^\/api\/chats\/(firstmate)\/messages$/u, async ({ req, m }) => {
      const { text, whenBusy, attachments, clientId } = await readJson<{ text?: string; attachments?: string[]; whenBusy?: "steer" | "followUp"; clientId?: string }>(req);
      if (whenBusy !== undefined && whenBusy !== "steer" && whenBusy !== "followUp") return json({ error: "Invalid whenBusy mode" }, 400);
      if (clientId !== undefined && !validChatClientId(clientId)) return json({ error: "Invalid chat client ID" }, 400);
      return json({ message: await runtime.sendChatMessage(dec(m), text ?? "", whenBusy, resolveAttachments(attachments), clientId) });
    }],
    ["POST", /^\/api\/chats\/(firstmate)\/stop$/u, async ({ m }) => { await runtime.stopChat(dec(m)); return json({ ok: true }); }],
    ["DELETE", /^\/api\/chats\/(firstmate)\/messages\/([^/]+)$/u, async ({ m }) => json({ withdrawn: await runtime.withdrawChat(dec(m, 1), dec(m, 2)) })],
    ["PATCH", /^\/api\/chats\/(firstmate)\/messages\/([^/]+)\/ui-state$/u, async ({ req, m }) => { const u = runtime.updateChatMessageUiState(dec(m, 1), dec(m, 2), (await readJson<{ patch?: Record<string, unknown> }>(req)).patch ?? {}); return u ? json({ message: u }) : notFound("Message not found"); }],
    ["POST", /^\/api\/chats\/(firstmate)\/(compact|dream)$/u, async ({ m }) => json({ message: m[2] === "compact" ? await runtime.compactMate(dec(m)) : await runtime.dreamMate(dec(m)) })],
    ["GET", /^\/api\/forks$/u, ({ url }) => json({ forks: runtime.cards.listForks(url.searchParams.get("status") === "active" ? { status: "active" } : undefined) })],
    ["POST", /^\/api\/forks$/u, async ({ req }) => {
      const b = await readJson<{ title?: string; project?: string | null; prompt?: string }>(req);
      return json({ fork: await runtime.createInteractiveFork({ title: b.title, project: b.project, prompt: b.prompt }) }, 201);
    }],
    ["GET", /^\/api\/forks\/([^/]+)$/u, ({ m, url }) => {
      const fork = runtime.cards.getFork(dec(m));
      if (!fork) return notFound("Fork not found");
      const chatKey = `fork:${fork.id}`, history = runtime.getChatHistory(chatKey), before = url.searchParams.get("before"), from = url.searchParams.get("from");
      const cursor = before ? history.findIndex((msg) => msg.id === before) : history.length, end = cursor < 0 ? history.length : cursor, limit = Number(url.searchParams.get("limit") ?? CHAT_PAGE_SIZE);
      let start = limit > 0 ? Math.max(0, end - Math.ceil(limit)) : 0;
      if (from) { const idx = history.findIndex((msg) => msg.id === from); if (idx >= 0) start = Math.min(start, idx); }
      const messages = history.slice(start, end);
      return json({ fork, mateId: chatKey, messages, ...(cursor < 0 ? { reset: true } : {}), hasEarlier: start > 0, serverTime: Date.now(), seq: runtime.bus.seq, stream: runtime.getLiveStream(chatKey) });
    }],
    ["GET", /^\/api\/forks\/([^/]+)\/messages\/receipt\/([0-9a-f]{32})$/u, ({ m }) => {
      const fork = runtime.cards.getFork(dec(m));
      if (!fork) return notFound("Fork not found");
      const stored = runtime.getChatHistory(`fork:${fork.id}`).some((message) => message.clientId === m[2] && message.delivery !== "failed");
      return json({ stored });
    }],
    ["POST", /^\/api\/forks\/([^/]+)\/messages$/u, async ({ req, m }) => {
      const { text, whenBusy, attachments, clientId } = await readJson<{ text?: string; attachments?: string[]; whenBusy?: "steer" | "followUp"; clientId?: string }>(req);
      if (whenBusy !== undefined && whenBusy !== "steer" && whenBusy !== "followUp") return json({ error: "Invalid whenBusy mode" }, 400);
      if (clientId !== undefined && !validChatClientId(clientId)) return json({ error: "Invalid chat client ID" }, 400);
      runtime.cards.presence.update({ action: "back" });
      return json({ message: await runtime.sendForkMessage(dec(m), text ?? "", whenBusy, resolveAttachments(attachments), clientId) });
    }],
    ["DELETE", /^\/api\/forks\/([^/]+)\/messages\/([^/]+)$/u, async ({ m }) => json({ withdrawn: await runtime.withdrawForkMessage(dec(m, 1), dec(m, 2)) })],
    ["PATCH", /^\/api\/forks\/([^/]+)\/messages\/([^/]+)\/ui-state$/u, async ({ req, m }) => {
      const fork = runtime.cards.getFork(dec(m, 1));
      if (!fork) return notFound("Fork not found");
      const u = runtime.updateChatMessageUiState(`fork:${fork.id}`, dec(m, 2), (await readJson<{ patch?: Record<string, unknown> }>(req)).patch ?? {});
      return u ? json({ message: u }) : notFound("Message not found");
    }],
    ["POST", /^\/api\/forks\/([^/]+)\/stop$/u, async ({ m }) => { await runtime.stopFork(dec(m)); return json({ ok: true }); }],
    ["POST", /^\/api\/forks\/([^/]+)\/compact$/u, async ({ m }) => json({ message: await runtime.compactFork(dec(m)) })],
    ["POST", /^\/api\/forks\/([^/]+)\/finish$/u, async ({ req, m }) => {
      const b = await readJson<{ note?: string; wakeFirstMate?: boolean }>(req);
      return json(await runtime.finishInteractiveFork(dec(m), b));
    }],
    ["POST", /^\/api\/forks\/([^/]+)\/promote$/u, async ({ req, m }) => {
      const b = await readJson<{ dispatch?: boolean; body?: string }>(req).catch(() => ({} as { dispatch?: boolean; body?: string }));
      return json(await runtime.promoteForkToCard(dec(m), b), 201);
    }],
    ["GET", /^\/api\/cards$/u, ({ url }) => url.searchParams.has("mate") ? mateRejected() : json({ cards: runtime.cards.list({ holder: url.searchParams.get("holder") ?? undefined }) })],
    ["POST", /^\/api\/cards$/u, async ({ req }) => { const b = await readJson<Parameters<FleetRuntime["dispatchCard"]>[0] & { mate?: string }>(req); if (b.mate !== undefined) return mateRejected(); return json({ card: await runtime.dispatchCard({ ...b, createdBy: "captain" }) }, 201); }],
    ["GET", /^\/api\/initiatives$/u, ({ url }) => url.searchParams.has("mate") ? mateRejected() : json({ initiatives: runtime.cards.listInitiatives() })],
    ["POST", /^\/api\/initiatives$/u, async ({ req }) => {
      const b = await readJson<{ mate?: string; title?: string; summary?: string; cardIds?: string[] }>(req);
      if (b.mate !== undefined) return mateRejected();
      if (!b.title?.trim()) return json({ error: "Title is required." }, 400);
      const mate = "firstmate", ids = [...new Set((b.cardIds ?? []).map((id) => id.trim()).filter(Boolean))];
      if (ids.length < 2) return json({ error: "An initiative needs at least two cards." }, 400);
      for (const cid of ids) { const c = runtime.cards.get(cid); if (!c || c.mate !== mate) return json({ error: `Card ${cid} not found for ${mate}.` }, 400); }
      const initiative = runtime.cards.createInitiative({ mate, title: b.title.trim(), summary: b.summary });
      for (const cid of ids) runtime.cards.assignCardInitiative(cid, initiative.id, "manual");
      return json({ initiative }, 201);
    }],
    ["PATCH", /^\/api\/initiatives\/([^/]+)$/u, async ({ req, m }) => { const b = await readJson<{ title?: string; summary?: string }>(req), u = runtime.cards.updateInitiative(dec(m), b); return u ? json({ initiative: u }) : notFound("Initiative not found"); }],
    ["DELETE", /^\/api\/initiatives\/([^/]+)$/u, ({ m }) => (runtime.cards.deleteInitiative(dec(m)) ? json({ ok: true }) : notFound("Initiative not found"))],
    ["POST", /^\/api\/cards\/([^/]+)\/needs$/u, async ({ req, m }) => { try { return json({ card: runtime.cards.addNeeds(dec(m), (await readJson<{ needs?: string[] }>(req)).needs ?? []) }); } catch (e) { return json({ error: e instanceof Error ? e.message : String(e) }, 400); } }],
    ["PATCH", /^\/api\/cards\/([^/]+)\/initiative$/u, async ({ req, m }) => { try { const c = runtime.cards.assignCardInitiative(dec(m), (await readJson<{ initiativeId: string | null }>(req)).initiativeId ?? null); return c ? json({ card: c }) : notFound("Card not found"); } catch (e) { return json({ error: e instanceof Error ? e.message : String(e) }, 400); } }],
    ["GET", cardDetailPath, async ({ m, cardReview }) => {
      const id = dec(m), card = runtime.cards.get(id); if (!card) return notFound("Card not found");
      if (m[2] === "worker-logs") return json({ workerLogs: runtime.getWorkerLogs(id) });
      if (cardReview) {
        const { promptId, openui } = card.cardUi ?? {};
        const decision = promptId && openui && runtime.cards.listEntries(id, true).findLast((e) => e.by === "captain" && e.kind === "decision" && e.meta?.promptId === promptId);
        const snapshot = decision ? runtime.cards.decisionSnapshot(decision.id) : undefined;
        const submittedState = snapshot && snapshot.openui === openui ? snapshot.state ?? {} : undefined;
        return Response.json({ promptId, openui, submittedState }, { headers: { "Cache-Control": "no-store" } });
      }
      const sum = () => ({ card, entries: runtime.cards.listEntries(id, true), initiative: card.initiativeId ? runtime.cards.getInitiative(card.initiativeId) : null, needsCards: card.needs.map((n) => runtime.cards.get(n)).filter((c): c is NonNullable<typeof c> => Boolean(c)), unblocksCards: runtime.cards.listDependents(id) });
      if (m[2] === "summary") return json(sum());
      const repo = card.project ? runtime.configStore.getRepo(card.project) : undefined;
      const diff = card.worktreePath ? await getWorktreeDiff(card.worktreePath, repo?.baseBranch ?? "main", runtime.configStore.getHost(card.host ?? repo?.cloneHostId)) : null;
      return m[2] === "diff" ? json({ diff }) : json({ ...sum(), workerLogs: runtime.getWorkerLogs(id), diff });
    }],
    ["GET", /^\/api\/cards\/([^/]+)\/messages\/receipt\/([0-9a-f]{32})$/u, async ({ m }) => json(await runtime.getCardChatReceipt(dec(m), m[2]!))],
    ["POST", /^\/api\/cards\/([^/]+)\/messages$/u, async ({ req, m }) => {
      const id = dec(m); if (!runtime.cards.get(id)) return notFound("Card not found");
      const { text, attachments, clientId } = await readJson<{ text?: string; attachments?: string[]; clientId?: string }>(req);
      if (clientId !== undefined && !validChatClientId(clientId)) return json({ error: "Invalid chat client ID" }, 400);
      return json(await runtime.sendCardMessage(id, text ?? "", resolveAttachments(attachments), clientId));
    }],
    ["POST", /^\/api\/cards\/([^/]+)\/stop$/u, async ({ m }) => { await runtime.stopCardWorker(dec(m)); return json({ ok: true }); }],
    ["POST", /^\/api\/cards\/([^/]+)\/reply$/u, async ({ req, m }) => {
      const id = dec(m); if (!runtime.cards.get(id)) return notFound("Card not found");
      const b = await readJson<{ text?: string; attachments?: string[] }>(req), attachments = resolveAttachments(b.attachments), text = attachedText(b.text ?? "", attachments);
      if (!text) return json({ error: "Reply text required" }, 400);
      const entry = runtime.cards.addEntry(id, { by: "captain", kind: "reply", text, meta: attachments.length ? { attachments } : null });
      return json({ entry, card: runtime.cards.get(id) });
    }],
    ["POST", /^\/api\/cards\/([^/]+)\/resolve$/u, async ({ req, m }) => {
      const input = await readJson<Parameters<FleetRuntime["resolveCaptainCard"]>[1]>(req);
      if (input.clientId !== undefined && !validChatClientId(input.clientId)) return json({ error: "Invalid chat client ID" }, 400);
      const result = runtime.resolveCaptainCard(dec(m), input);
      return result ? json(result) : notFound("Card not found");
    }],
    ["POST", /^\/api\/cards\/([^/]+)\/secrets\/([^/]+)\/([^/]+)$/u, async ({ req, m }) => {
      const { promptId, value } = await readJson<{ promptId?: unknown; value?: unknown }>(req);
      if (typeof promptId !== "string" || typeof value !== "string" || !value) return json({ error: "promptId and value are required" }, 400);
      const secret = runtime.completeCardSecret(dec(m), promptId, dec(m, 2), dec(m, 3), value);
      runtime.bus.publish("config.updated", { kind: "secret", scope: secret.scope });
      return json({ secret }, 201);
    }],
    ["POST", /^\/api\/cards\/([^/]+)\/secrets\/([^/]+)\/([^/]+)\/open-link$/u, ({ m, url }) => {
      if (!runtime.cardDeclaresSecret(dec(m), url.searchParams.get("prompt") ?? undefined, "SecretLink", dec(m, 2), dec(m, 3))) return new Response("Link unavailable for this card.", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
      const rawUrl = runtime.secretStore.get(dec(m, 2), dec(m, 3));
      if (rawUrl === undefined) return new Response("Link secret not found in Fleet secrets.", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
      const targetUrl = parseSecretHttpUrl(rawUrl);
      if (!targetUrl) return new Response("Link secret does not contain a valid http(s) URL.", { status: 422, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
      return new Response(null, {
        status: 303,
        headers: {
          Location: targetUrl,
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
          "Cross-Origin-Opener-Policy": "same-origin",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }],
    ["POST", /^\/api\/cards\/([^/]+)\/snooze$/u, async ({ req, m }) => { const b = await readJson<{ snoozeUntil?: number | null; reason?: string }>(req), c = runtime.cards.snooze(dec(m), b.snoozeUntil ?? null, b.reason); return c ? json({ card: c }) : notFound("Card not found"); }],
    ["POST", /^\/api\/cards\/([^/]+)\/unsnooze$/u, ({ m }) => { const c = runtime.cards.unsnooze(dec(m)); return c ? json({ card: c }) : notFound("Card not found"); }],
    ["PATCH", /^\/api\/cards\/([^/]+)\/ui-state$/u, async ({ req, m }) => { const b = await readJson<{ patch?: Record<string, unknown>; promptId?: string }>(req), c = runtime.updateCardUiState(dec(m), b.patch ?? {}, b.promptId); return c ? json({ card: c }) : notFound("Card not found"); }],
    ["POST", /^\/api\/cards\/([^/]+)\/cancel$/u, async ({ req, m }) => { const r = runtime.cards.cancelCard(dec(m), (await readJson<{ reason?: string }>(req)).reason ?? "Canceled by captain", "captain"); return r ? json(r) : notFound("Card not found"); }],
    ["POST", /^\/api\/cards\/([^/]+)\/attachments$/u, async ({ req, m }) => {
      const id = dec(m), b = await readJson<{ name?: string; mime?: string; mimeType?: string; contentBase64?: string }>(req);
      const name = typeof b.name === "string" ? b.name.trim() : "";
      if (!name || typeof b.contentBase64 !== "string") return json({ error: "name and contentBase64 are required" }, 400);
      const rawMime = typeof b.mimeType === "string" && b.mimeType.trim() ? b.mimeType.trim() : typeof b.mime === "string" && b.mime.trim() ? b.mime.trim() : undefined;
      try {
        const saved = runtime.saveCardAttachment(id, { name, bytes: Buffer.from(b.contentBase64, "base64"), mimeType: rawMime });
        return saved ? json({ card: saved.card, attachment: saved.attachment }) : notFound("Card not found");
      } catch (err) {
        return json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }],
    ["GET", /^\/api\/attachments\/([^/]+)\/([^/]+)$/u, ({ m }) => {
      const cardId = dec(m, 1), name = dec(m, 2);
      const full = resolve(runtime.configStore.attachmentsDir, cardId, name);
      if (!full.startsWith(runtime.configStore.attachmentsDir + sep) || !existsSync(full)) return new Response("Not found", { status: 404 });
      const file = Bun.file(full);
      const storedMime = runtime.cards.get(cardId)?.attachments.find((a) => a.url === `/api/attachments/${cardId}/${name}`)?.mimeType;
      return new Response(file, { headers: { "Content-Type": storedMime || file.type } });
    }],
    ["GET", /^\/api\/charters\/([^/]+)$/u, ({ m }) => { const id = dec(m); return id !== "firstmate" && id !== "dreamer" ? notFound("Unknown charter") : json({ charter: runtime.configStore.getCharter(id) }); }],
    ["PUT", /^\/api\/charters\/([^/]+)$/u, async ({ req, m }) => { const id = dec(m); if (id !== "firstmate" && id !== "dreamer") return notFound("Unknown charter"); runtime.configStore.saveCharter(id, (await readJson<{ content?: string }>(req)).content ?? ""); runtime.bus.publish("config.updated", { kind: "charter", id }); return json({ ok: true, charter: runtime.configStore.getCharter(id) }); }],
    ["GET", /^\/api\/repos\/([^/]+)\/charter$/u, ({ m }) => runtime.configStore.getRepo(dec(m)) ? json({ charter: runtime.configStore.getProjectCharter(dec(m)) }) : notFound("Unknown project")],
    ["PUT", /^\/api\/repos\/([^/]+)\/charter$/u, async ({ req, m }) => {
      const id = dec(m), { content } = await readJson<{ content?: string }>(req);
      if (!runtime.configStore.getRepo(id)) return notFound("Unknown project");
      if (typeof content !== "string") return json({ error: "Expected charter text" }, 400);
      runtime.configStore.saveProjectCharter(id, content);
      runtime.bus.publish("config.updated", { kind: "charter", id });
      return json({ ok: true, charter: content });
    }],
    ["GET", /^\/api\/repos$/u, () => json({ repos: runtime.configStore.get().repos })],
    ["GET", /^\/api\/repos\/discover$/u, async ({ url }) => json({ repos: await runtime.discoverReposOnHost(url.searchParams.get("hostId") ?? undefined, url.searchParams.get("path") ?? undefined) })],
    ["POST", /^\/api\/repos$/u, async ({ req }) => {
      const b = await readJson<Record<string, unknown>>(req);
      if (b["cloneManaged"] === true) {
        const source = String(b["source"] || b["path"] || "").trim();
        if (!source) return json({ error: "Source git URL or local path is required." }, 400);
        return json(await runtime.addOrCloneRepo({
          id: typeof b["id"] === "string" ? b["id"] : undefined, name: typeof b["name"] === "string" ? b["name"] : undefined, source,
          hostId: typeof b["hostId"] === "string" ? b["hostId"] : undefined, baseBranch: typeof b["baseBranch"] === "string" ? b["baseBranch"] : undefined,
          cowPaths: Array.isArray(b["cowPaths"]) ? (b["cowPaths"] as string[]) : undefined,
          startupScript: typeof b["startupScript"] === "string" ? b["startupScript"] : "",
        }), 201);
      }
      const input = RepoConfigSchema.parse(b), prev = runtime.configStore.getRepo(input.id);
      const lastSync = prev && prev.path === input.path && prev.baseBranch === input.baseBranch && prev.cloneHostId === (input.cloneHostId ?? prev.cloneHostId) ? prev.lastSync : undefined;
      const repo = runtime.configStore.upsertRepo({ ...input, cloneHostId: prev?.cloneHostId ?? input.cloneHostId, lastSync });
      await notifyCfg("repo", repo.id); return json({ repo });
    }],
    ["POST", /^\/api\/repos\/([^/]+)\/clone$/u, async ({ m }) => { const r = runtime.configStore.getRepo(dec(m)); return r ? json(await runtime.addOrCloneRepo({ ...r, source: r.source || r.path })) : notFound("Repo not found"); }],
    ["POST", /^\/api\/repos\/([^/]+)\/test-startup$/u, async ({ m }) => {
      const repo = runtime.configStore.getRepo(dec(m)); if (!repo) return notFound("Repo not found");
      const host = runtime.configStore.getHost(repo.cloneHostId ?? repo.hostId);
      if (host.sshTarget) return json({ result: await runStartupScript(repo.path, repo, runtime.secretStore, runtime.scrubber, 45_000, host) });
      const scratch = mkdtempSync(join(tmpdir(), `fleet-startup-${repo.id}-`));
      try { return json({ result: await runStartupScript(scratch, repo, runtime.secretStore, runtime.scrubber, 45_000) }); } finally { rmSync(scratch, { recursive: true, force: true }); }
    }],
    ["DELETE", /^\/api\/repos\/([^/]+)$/u, async ({ m }) => { const ok = runtime.configStore.deleteRepo(dec(m)); await notifyCfg("repo"); return json({ ok }); }],
    ["GET", /^\/api\/sources$/u, () => json({ sources: runtime.configStore.get().sources })],
    ["POST", /^\/api\/sources$/u, async ({ req }) => {
      const parsed = SourceInputSchema.safeParse(await req.json());
      if (!parsed.success) return json({ error: "Invalid source name, ID or secret name." }, 400);
      const { id, name, notes, newSecret } = parsed.data;
      const linked = [...(runtime.configStore.get().sources.find((s) => s.id === id)?.secrets ?? [])];
      if (newSecret) {
        if (runtime.configStore.get().sources.some((s) => s.secrets.includes(newSecret.name))) return json({ error: "That source secret already exists. Choose a different name." }, 409);
        try { runtime.secretStore.setSource(newSecret.name, newSecret.value); }
        catch (err) { if (err instanceof SecretInputError) return json({ error: err.message }, 400); throw err; }
        linked.push(newSecret.name);
      }
      let source;
      try { source = runtime.configStore.upsertSource({ id, name, notes, secrets: linked }); }
      catch (err) { if (newSecret) runtime.secretStore.deleteSource(newSecret.name); throw err; }
      sourceChanged(source.id);
      return json({ source }, 201);
    }],
    ["DELETE", /^\/api\/sources\/([^/]+)$/u, ({ m }) => {
      const id = dec(m), previous = runtime.configStore.get().sources.find((s) => s.id === id);
      for (const name of previous?.secrets ?? []) runtime.secretStore.deleteSource(name);
      const ok = runtime.configStore.deleteSource(id);
      if (previous) sourceChanged(id);
      return json({ ok });
    }],
    ["DELETE", /^\/api\/sources\/([^/]+)\/secrets\/([^/]+)$/u, ({ m }) => {
      const id = dec(m), name = dec(m, 2), source = runtime.configStore.get().sources.find((s) => s.id === id);
      if (!source?.secrets.includes(name)) return json({ ok: false });
      runtime.secretStore.deleteSource(name);
      runtime.configStore.upsertSource({ ...source, secrets: source.secrets.filter((key) => key !== name) });
      sourceChanged(id);
      return json({ ok: true });
    }],
    ["GET", /^\/api\/secrets$/u, ({ url }) => json({ secrets: runtime.secretStore.listMeta(url.searchParams.get("scope") ?? undefined) })],
    ["POST", /^\/api\/secrets$/u, async ({ req }) => {
      const { scope, name, value } = await readJson<Record<string, unknown>>(req);
      if (typeof scope !== "string" || !scope.trim() || typeof name !== "string" || !name.trim() || typeof value !== "string" || !value) return json({ error: "scope, name, and value are required" }, 400);
      const secret = runtime.secretStore.set(scope, name, value);
      runtime.bus.publish("config.updated", { kind: "secret", scope: secret.scope });
      return json({ secret }, 201);
    }],
    ["DELETE", /^\/api\/secrets\/([^/]+)\/([^/]+)$/u, ({ m }) => { const ok = runtime.secretStore.delete(dec(m, 1), dec(m, 2)); runtime.bus.publish("config.updated", { kind: "secret" }); return json({ ok }); }],
    ["GET", /^\/api\/memory$/u, () => json({ scopes: [runtime.dreaming.readScope("global")], checkpoints: runtime.dreaming.listCheckpoints(14) })],
    ["POST", /^\/api\/memory\/override$/u, async ({ req }) => { const b = await readJson<{ scope?: string; mode: "remember" | "forget"; text?: string }>(req); if (b.scope && b.scope !== "global") return notFound("Unknown memory scope"); return json({ memory: runtime.dreaming.writeManualOverride("global", b.text ?? "", b.mode) }); }],
    ["POST", /^\/api\/dreamer\/run$/u, async ({ req }) => json({ checkpoint: await runtime.runProactiveDreamer((await readJson<{ kind?: "heartbeat" | "daily" }>(req)).kind ?? "heartbeat") })],
    ["POST", /^\/api\/dreamer\/cluster$/u, async ({ req }) => (await readJson<{ mate?: string }>(req).catch(() => ({ mate: undefined }))).mate !== undefined ? mateRejected() : json(await runtime.dreaming.clusterInitiatives())],
  ];

  const server = Bun.serve({
    hostname, port, idleTimeout: 120, maxRequestBodySize: maxFileBytes + 65536,
    async fetch(req, listener) {
      const url = new URL(req.url), attachments = /^\/api\/attachments(?:\/([^/]+))?$/u.exec(url.pathname);
      if (url.pathname === "/api/service-check") listener.timeout(req, 0);
      if (url.pathname.startsWith("/api/browser/")) {
        const path = url.pathname.slice("/api/browser/".length);
        if (path !== "handoff" && path !== "connect") {
          let origin = req.headers.get("origin");
          if (!origin && req.method === "GET") try { origin = new URL(req.headers.get("referer") ?? "").origin; } catch {}
          if (!(await isFleetPageOrigin(origin, url, listener.port, "private"))) return Response.json({ error: "Fleet page origin required" }, { status: 403 });
        }
        if (req.method === "POST" && req.headers.get("content-type")?.split(";", 1)[0] !== "application/json") return Response.json({ error: "Expected application/json" }, { status: 415 });
        if (path === "stream") listener.timeout(req, 0);
        const response = await runtime.browser.handle(req, path);
        if (response.ok && path === "control") runtime.cards.presence.update({ action: "back" });
        return response;
      }
      const voiceRoute = /^\/api\/voice(?:\/|$)/u.test(url.pathname);
      if (voiceRoute && req.method !== "GET") {
        const origin = req.headers.get("origin");
        const loopbackPeer = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(listener.requestIP(req)?.address ?? "");
        const trusted = !!trustedVoiceOrigin && origin === trustedVoiceOrigin && (trustedVoiceOrigin.startsWith("https:") || (origin === url.origin && loopbackPeer));
        if (!trusted && !(await isFleetPageOrigin(origin, url, listener.port, "voice"))) return Response.json({ error: "Fleet page origin required" }, { status: 403 });
        if (url.pathname === "/api/voice" && req.headers.get("content-type")?.split(";", 1)[0] !== "application/json") return Response.json({ error: "Expected application/json" }, { status: 415 });
      }
      const openLinkRoute = /^\/api\/cards\/[^/]+\/secrets\/[^/]+\/[^/]+(?:\/open-link)?$/u.test(url.pathname);
      if (openLinkRoute) {
        if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST", "Cache-Control": "no-store" } });
        const fetchSite = req.headers.get("sec-fetch-site");
        if (fetchSite && fetchSite !== "same-origin") return Response.json({ error: "Fleet page origin required" }, { status: 403 });
        let origin = req.headers.get("origin");
        if (origin === null) try { origin = new URL(req.headers.get("referer") ?? "").origin; } catch {}
        if (!(await isFleetPageOrigin(origin, url, listener.port, "private"))) return Response.json({ error: "Fleet page origin required" }, { status: 403 });
      }
      const discordRoute = /^\/api\/discord(?:\/|$)/u.test(url.pathname) && req.method !== "GET";
      const accountRoute = /^\/api\/(?:accounts|models)(?:\/|$)/u.test(url.pathname) && (req.method !== "GET" || url.pathname.startsWith("/api/accounts/login/") || url.pathname.startsWith("/api/models/projects/"));
      const cardReview = url.searchParams.get("review") === "1" && cardDetailPath.exec(url.pathname)?.[2] === "summary";
      const privateRoute = accountRoute || cardReview || discordRoute;
      const routeMethod = req.method === "HEAD" && url.pathname.startsWith("/api/attachments/") ? "GET" : req.method;
      if (privateRoute || attachments) {
        let origin = req.headers.get("origin");
        if (origin === null && routeMethod === "GET") try { origin = new URL(req.headers.get("referer") ?? "").origin; } catch {}
        if (!(await isFleetPageOrigin(origin, url, listener.port, "private"))) return Response.json({ error: "Fleet page origin required" }, { status: 403 });
        if (req.method === "OPTIONS") return new Response(null, { status: 204 });
        if (attachments) return attachmentRoute(req, attachments[1]);
        if ((accountRoute || discordRoute) && req.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") return Response.json({ error: "Expected application/json" }, { status: 415 });
      }
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
      try {
        for (const [method, re, handler] of routes) {
          if (routeMethod !== method) continue;
          const m = re.exec(url.pathname);
          if (m) {
            const response = await handler({ req, url, m, cardReview });
            if (response.ok && routeMethod === "POST" && /^\/api\/cards(?:\/[^/]+\/(?:reply|snooze|unsnooze|cancel|stop))?$/u.test(url.pathname)) runtime.cards.presence.update({ action: "back" });
            if (privateRoute || voiceRoute || openLinkRoute) for (const k of Object.keys(CORS)) response.headers.delete(k);
            return response;
          }
        }
        if (privateRoute) return Response.json({ error: "Not found" }, { status: 404 });
        if (/^\/api\/(?:lanes(?:\/|$)|chats\/(?!firstmate(?:\/|$)))/u.test(url.pathname)) return notFound();
        if (existsSync(webDistDir)) {
          const candidate = resolve(webDistDir, url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/u, ""));
          if (candidate.startsWith(webDistDir) && existsSync(candidate)) return new Response(Bun.file(candidate), { headers: { "Content-Type": MIME[extname(candidate)] ?? "application/octet-stream" } });
          const indexFile = join(webDistDir, "index.html");
          if (existsSync(indexFile)) return new Response(Bun.file(indexFile), { headers: { "Content-Type": "text/html; charset=utf-8" } });
        }
        return notFound();
      } catch (err) {
        if (voiceRoute) return Response.json({ error: runtime.scrubber.scrubText(err instanceof Error ? err.message : String(err)) }, { status: 422 });
        if (privateRoute) return Response.json({ error: cardReview ? "Card review failed" : discordRoute ? runtime.scrubber.scrubText(err instanceof Error ? err.message : String(err)) : "Account request failed" }, { status: 500 });
        if (err instanceof InvalidAttachment || err instanceof InvalidCardAction) return json({ error: err.message }, 400);
        return json({ error: runtime.scrubber.scrubText(err instanceof Error ? err.message : String(err)) }, 500);
      }
    },
  });
  runtime.diagnostics.setServerAddress(server.hostname ?? hostname, server.port ?? port);
  return server;
}
