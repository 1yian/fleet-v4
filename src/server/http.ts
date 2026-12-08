import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { boardReviewProgress } from "../board/reviewPresentation.ts";
import { readEvidence } from "../board/types.ts";
import { situations } from "../router/modelRouter.ts";
import { RoutingTierSchema, HostConfigSchema, LaneConfigSchema, MERGE_POLICIES, RepoConfigSchema, type MergePolicy } from "../config/schema.ts";
import type { FleetRuntime } from "../harness/runtime.ts";
import { refreshTailscaleStatus } from "../runner/hosts.ts";
import { checkSandboxReadiness } from "../runner/sandbox.ts";
import { getWorktreeDiff, runStartupScript } from "../runner/worktree.ts";

import { AccountSignIn } from '../router/signIn.ts';
import { z } from 'zod';

import { attachmentRoute, InvalidAttachment, maxFileBytes, resolveAttachments } from "./attachments.ts";
import { attachedText } from "../attachments.ts";
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, Authorization" };
const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".json": "application/json; charset=utf-8", ".woff2": "font/woff2" };
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...CORS } });
const notFound = (what = "Not found") => json({ error: what }, 404);
const readJson = <T>(req: Request) => req.json() as Promise<T>;
const dec = (m: RegExpExecArray, i = 1) => decodeURIComponent(m[i]!);

function sseStream(runtime: FleetRuntime, cardId: string | null): Response {
  const enc = new TextEncoder();
  let cleanup: (() => void) | null = null;
  const stream = new ReadableStream({
    start(controller) {
      const send = (event: string, payload: unknown) => { try { controller.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`)); } catch {} };
      let unsub: () => void;
      if (cardId) {
        let canceled = false;
        let stop: (() => void) | undefined;
        unsub = () => { canceled = true; stop?.(); };
        void runtime.watchWorkerTrace(cardId, (p) => { if (!canceled) send("worker.stream", p); })
          .then((w) => { stop = () => { void w.stop(); }; if (canceled) stop(); void w.closed.then(() => { if (!canceled) { cleanup?.(); controller.close(); } }); })
          .catch(() => { if (!canceled) { send("worker.error", {}); cleanup?.(); controller.close(); } });
      } else {
        send("connected", { ts: Date.now(), pulse: runtime.cards.getPulse() });
        unsub = runtime.bus.subscribe((evt) => send("fleet", evt.type === "chat.stream" ? evt : { ...evt, pulse: runtime.cards.getPulse() }));
      }
      const ka = setInterval(() => { try { controller.enqueue(enc.encode(": keepalive\n\n")); } catch { clearInterval(ka); } }, 20_000);
      cleanup = () => { clearInterval(ka); unsub(); };
    },
    cancel() { cleanup?.(); },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive", "Access-Control-Allow-Origin": "*" } });
}

export function startFleetHttpServer(runtime: FleetRuntime, opts?: { readonly host?: string; readonly port?: number; readonly webDistDir?: string }): ReturnType<typeof Bun.serve> {
  const webDistDir = opts?.webDistDir ?? resolve(import.meta.dirname, "../../web/dist");
  const cfg = runtime.configStore.get();
  const hostname = opts?.host ?? cfg.host ?? "127.0.0.1";
  const port = opts?.port ?? cfg.port ?? 4100;
  const notifyCfg = async (kind: string, id?: string) => { await runtime.runDiagnostics(); runtime.bus.publish("config.updated", id ? { kind, id } : { kind }); };

  const signIn = new AccountSignIn(runtime.router);
  type Ctx = { req: Request; url: URL; m: RegExpExecArray };
  const routes: Array<[string, RegExp, (ctx: Ctx) => Response | Promise<Response>]> = [
    ["POST", /^\/api\/axi$/u, async ({ req }) => {
      const auth = req.headers.get("authorization") ?? "";
      const token = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : null;
      const ct = req.headers.get("content-type") ?? "";
      let args: string[] = [];
      if (ct.includes("application/json")) {
        const b = await readJson<{ args?: string[] }>(req);
        args = Array.isArray(b.args) ? b.args.map(String) : [];
      } else {
        const p = new URLSearchParams(await req.text());
        args = p.getAll("a");
      }
      const res = await runtime.executeAxi(token, args);
      const status = res.exitCode === 0 ? 200 : res.exitCode === 2 ? 400 : 422;
      return new Response(res.stdout, { status, headers: { "Content-Type": "text/plain; charset=utf-8", ...CORS } });
    }],
    ["GET", /^\/api\/models$/u, async () => json(await runtime.routingStatus())],
    ["PUT", /^\/api\/models\/(\w+)$/u, async ({ req, m }) => {
      const tier = dec(m);
      const operator = runtime.getOperatorToken();
      if (!operator || req.headers.get("authorization") !== `Bearer ${operator}`) return json({error:"Captain operator token required"},403);
      if (!Object.hasOwn(situations,tier)) return notFound();
      const parsed = RoutingTierSchema.extend({chain:z.array(z.string().max(256).regex(/^[\w.-]+(?:@[\w.-]+)?\/[\w./-]+(?::(?:off|minimal|low|medium|high|xhigh|max))?$/u)).min(1).max(64)}).strict().nullable().safeParse(await req.json());
      if (!parsed.success) return json({error:"Invalid routing chain"},400);
      const tiers = {...runtime.configStore.get().tiers};
      if (parsed.data) tiers[tier] = parsed.data; else delete tiers[tier];
      runtime.configStore.update({tiers});
      runtime.router.applyTiers(tiers);
      return json({ok:true});
    }],
    ["GET", /^\/api\/accounts$/u, async () => json({accounts: await runtime.router.getAccountStatuses(), agy: process.env.FLEET_ANTIGRAVITY === '1' ? !!Bun.which('agy') : null})],
    ["POST", /^\/api\/accounts\/login$/u, async ({req}) => {
      try { const {provider, account} = z.object({provider:z.enum(['openai-codex','anthropic','xai']), account:z.string().optional()}).parse(await req.json());
        if (account && !(await runtime.router.getAccountStatuses()).some(a => a.id === account)) return notFound();
        return json(signIn.start(provider, account), 201);
      } catch { return json({error:'Cannot start provider sign-in'}, 400); }
    }],
    ["GET", /^\/api\/accounts\/login\/([\w-]+)$/u, ({m}) => { const view = signIn.view(dec(m)); return view ? Response.json(view,{headers:{'Cache-Control':'no-store'}}) : notFound(); }],
    ["POST", /^\/api\/accounts\/login\/([\w-]+)$/u, async ({req,m}) => { try { const {code} = z.object({code:z.string().trim().min(1).max(4096)}).parse(await req.json()); signIn.submit(dec(m),code); return json({ok:true}); } catch { return json({error:'Cannot submit authorization code'},400); } }],
    ["DELETE", /^\/api\/accounts\/login\/([\w-]+)$/u, ({m}) => {signIn.cancel(dec(m)); return json({ok:true});}],
    ["POST", /^\/api\/accounts\/([\w-]+)\/allowance$/u, async ({m}) => {
      try {await runtime.router.refreshAllowance(dec(m));return json({ok:true});} catch {return json({error:'Provider allowance unavailable'},422);}
    }],
    ["PATCH", /^\/api\/accounts\/([\w-]+)$/u, async ({req,m}) => {
      const id = dec(m); if (!(await runtime.router.getAccountStatuses()).some(a => a.id === id)) return notFound();
      try { const patch = z.object({name:z.string().trim().min(1).max(64).optional(), preferred:z.boolean().optional(), paused:z.boolean().optional()}).strict().parse(await req.json()); runtime.router.accounts.patch(id,patch); return json({ok:true}); } catch { return json({error:'Invalid account update'},400); }
    }],
    ["DELETE", /^\/api\/accounts\/([\w-]+)$/u, async ({m}) => {const id = dec(m); if (!(await runtime.router.getAccountStatuses()).some(a => a.id === id)) return notFound(); await runtime.router.accounts.delete(id); return json({ok:true});}],
    ["GET", /^\/api\/events$/u, ({ url }) => sseStream(runtime, url.searchParams.get("cardId"))],
    ["GET", /^\/api\/triggers\/([^/]+)$/u, ({m})=>json(runtime.cards.triggers.manage(dec(m),"show"))],
    ["POST", /^\/api\/triggers\/([^/]+)$/u, async ({req,m})=>{
      const operator=runtime.getOperatorToken();
      if(!operator || req.headers.get('authorization')!==`Bearer ${operator}`) return json({error:'Captain operator token required'},403);
      const {op,spec,owner}=await readJson<{op:string;spec:unknown;owner:string}>(req);
      if(op==='add') {
        if(owner!=='firstmate' && !runtime.configStore.get().lanes.some(l=>l.id===owner)) return json({error:'Unknown owner'},400);
        return json(runtime.cards.triggers.add(owner,spec));
      }
      return json(op==='edit'?runtime.cards.triggers.edit(dec(m),spec):runtime.cards.triggers.manage(dec(m),op));
    }],
    ["POST", /^\/api\/queue\/([^/]+)$/u, async ({req,m}) => {
      const operator = runtime.getOperatorToken();
      if (!operator || req.headers.get("authorization") !== `Bearer ${operator}`) return json({error:"Captain operator token required"},403);
      const {id,action} = await readJson<{id:string;action:string}>(req);
      return runtime.manageQueue(dec(m),id,action) ? json({ok:true}) : json({error:"Queue changed or landing in progress."},409);
    }],
    ["GET", /^\/api\/bootstrap$/u, async () => {
      const [accounts, diagnostics] = await Promise.all([runtime.router.getAccountStatuses(), runtime.diagnostics.getLastReport() ? Promise.resolve(runtime.diagnostics.getLastReport()!) : runtime.runDiagnostics()]);
      const cards = runtime.cards.list();
      return json({
        config: runtime.configStore.get(), mergeQueue:runtime.cards.mergeQueue.list(), triggers:runtime.cards.triggers.list(), pulse: runtime.cards.getPulse(), cards, initiatives: runtime.cards.listInitiatives(),
        reviewProgress: boardReviewProgress(cards, (id) => runtime.cards.listEntries(id)),
        inbox: runtime.cards.listInbox("active"), snoozed: runtime.cards.listInbox("snoozed"), accounts, jev: runtime.decisions.getStats(),
        sandbox: checkSandboxReadiness(), scrubber: runtime.scrubber.getStats(), secrets: runtime.secretStore.listMeta(), diagnostics, recentEvents: runtime.bus.recent(40),
      });
    }],
    ["GET", /^\/api\/diagnostics$/u, async ({ url }) => json({ diagnostics: await runtime.runDiagnostics({ probeRemoteHosts: url.searchParams.get("probe") === "true" }) })],
    ["GET", /^\/api\/doctor$/u, async () => {
      const diagnostics = await runtime.runDiagnostics({ probeRemoteHosts: true });
      return json({ ok: diagnostics.overallStatus !== "degraded", sandbox: checkSandboxReadiness(), accounts: await runtime.router.getAccountStatuses(), jev: runtime.decisions.getStats(), scrubber: runtime.scrubber.getStats(), diagnostics });
    }],
    ["GET", /^\/api\/hosts$/u, () => json({ hosts: runtime.configStore.get().hosts, probes: runtime.diagnostics.getCachedHostProbes(), discoveredPeers: runtime.discoverPeers() })],
    ["GET", /^\/api\/hosts\/discover$/u, () => json({ peers: runtime.discoverPeers() })],
    ["POST", /^\/api\/hosts$/u, async ({ req }) => {
      const body = await readJson<Record<string, unknown>>(req);
      if (typeof body["sshTarget"] === "string" && body["sshTarget"] && body["bootstrap"] !== false) return json(await runtime.addAndBootstrapHost(body as never), 201);
      const host = runtime.configStore.upsertHost(HostConfigSchema.parse(body));
      const probe = await runtime.probeHostById(host.id);
      await notifyCfg("host", host.id);
      return json({ host, probe }, 201);
    }],
    ["POST", /^\/api\/hosts\/([^/]+)\/(probe|bootstrap)$/u, async ({ m }) => json({ probe: await runtime.probeHostById(dec(m), m[2] === "bootstrap"), diagnostics: await runtime.runDiagnostics() })],
    ["DELETE", /^\/api\/hosts\/([^/]+)$/u, async ({ m }) => { const ok = runtime.configStore.deleteHost(dec(m)); await notifyCfg("host"); return json({ ok }); }],
    ["GET", /^\/api\/wakes$/u, ({ url }) => json({ wakes: runtime.cards.listRecentWakes(Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? 40) || 40))) })],
    ["GET", /^\/api\/cards\/([^/]+)\/trace$/u, async ({ url, m }) => {
      const t = Number(url.searchParams.get("through"));
      return !Number.isSafeInteger(t) || t < 1 ? json({ error: "Invalid transcript cursor" }, 400) : json(await runtime.olderWorkerTrace(dec(m), t));
    }],
    ["GET", /^\/api\/chats\/([^/]+)$/u, ({ m, url }) => {
      const id = dec(m), history = runtime.getChatHistory(id);
      const before = url.searchParams.get("before"), from = url.searchParams.get("from");
      const cursor = before ? history.findIndex(msg => msg.id === before) : history.length;
      const end = cursor < 0 ? history.length : cursor;
      const limit = Number(url.searchParams.get("limit"));
      let start = limit > 0 ? Math.max(0, end - Math.ceil(limit)) : 0;
      if (from) { const idx = history.findIndex(msg => msg.id === from); if (idx >= 0) start = Math.min(start, idx); }
      return json({ mateId: id, messages: history.slice(start, end), ...(cursor < 0 ? { reset: true } : {}), hasEarlier: start > 0, stream: runtime.getLiveStream(id), charter: runtime.configStore.getCharter(id) });
    }],
    ["POST", /^\/api\/chats\/([^/]+)\/messages$/u, async ({ req, m }) => {
      const { text, whenBusy, attachments } = await readJson<{ text?: string; attachments?: string[]; whenBusy?: "steer" | "followUp" }>(req);
      if (whenBusy !== undefined && whenBusy !== "steer" && whenBusy !== "followUp") return json({ error: "Invalid whenBusy mode" }, 400);
      return json({ message: await runtime.sendChatMessage(dec(m), text ?? "", whenBusy, resolveAttachments(attachments)) });
    }],
    ["POST", /^\/api\/chats\/([^/]+)\/stop$/u, async ({ m }) => { await runtime.stopChat(dec(m)); return json({ ok: true }); }],
    ["DELETE", /^\/api\/chats\/([^/]+)\/messages\/([^/]+)$/u, async ({ m }) => json({ withdrawn: await runtime.withdrawChat(dec(m, 1), dec(m, 2)) })],
    ["PATCH", /^\/api\/chats\/([^/]+)\/messages\/([^/]+)\/ui-state$/u, async ({ req, m }) => {
      const updated = runtime.updateChatMessageUiState(dec(m, 1), dec(m, 2), (await readJson<{ patch?: Record<string, unknown> }>(req)).patch ?? {});
      return updated ? json({ message: updated }) : notFound("Message not found");
    }],
    ["POST", /^\/api\/chats\/([^/]+)\/(compact|dream)$/u, async ({ m }) => json({ message: m[2] === "compact" ? await runtime.compactMate(dec(m)) : await runtime.dreamMate(dec(m)) })],
    ["GET", /^\/api\/cards$/u, ({ url }) => json({ cards: runtime.cards.list({ holder: url.searchParams.get("holder") ?? undefined, mate: url.searchParams.get("mate") ?? undefined }) })],
    ["POST", /^\/api\/cards$/u, async ({ req }) => { const b = await readJson<Parameters<FleetRuntime["dispatchCard"]>[0] & { mate?: string }>(req); return json({ card: await runtime.dispatchCard({ ...b, mate: b.mate ?? "firstmate", createdBy: "captain" }) }, 201); }],
    ["GET", /^\/api\/initiatives$/u, ({ url }) => json({ initiatives: runtime.cards.listInitiatives(url.searchParams.get("mate") ?? undefined) })],
    ["POST", /^\/api\/initiatives$/u, async ({ req }) => {
      const b = await readJson<{ mate?: string; title?: string; summary?: string; cardIds?: string[] }>(req);
      if (!b.title?.trim()) return json({ error: "title is required" }, 400);
      const initiative = Array.isArray(b.cardIds) && b.cardIds.every(id => typeof id === "string") && runtime.cards.createInitiativeWithCards({ mate: b.mate ?? "firstmate", title: b.title, summary: b.summary }, b.cardIds, "manual");
      return initiative ? json({ initiative }, 201) : json({ error: "An initiative needs at least two distinct cards from the same mate" }, 400);
    }],
    ["PATCH", /^\/api\/initiatives\/([^/]+)$/u, async ({ req, m }) => {
      const b = await readJson<{ title?: string; summary?: string }>(req);
      const u = runtime.cards.renameInitiative(dec(m), b.title ?? "", b.summary);
      return u ? json({ initiative: u }) : notFound("Initiative not found");
    }],
    ["DELETE", /^\/api\/initiatives\/([^/]+)$/u, ({ m }) => (runtime.cards.deleteInitiative(dec(m)) ? json({ ok: true }) : notFound("Initiative not found"))],
    ["POST", /^\/api\/cards\/([^/]+)\/needs$/u, async ({ req, m }) => {
      try { return json({ card: runtime.cards.addNeeds(dec(m), (await readJson<{ needs?: string[] }>(req)).needs ?? []) }); }
      catch (e) { return json({ error: e instanceof Error ? e.message : String(e) }, 400); }
    }],
    ["PATCH", /^\/api\/cards\/([^/]+)\/initiative$/u, async ({ req, m }) => {
      try { const c = runtime.cards.assignCardInitiative(dec(m), (await readJson<{ initiativeId: string | null }>(req)).initiativeId ?? null); return c ? json({ card: c }) : notFound("Card not found"); }
      catch (e) { return json({ error: e instanceof Error ? e.message : String(e) }, 400); }
    }],
    ["GET", /^\/api\/cards\/([^/]+)(?:\/(summary|diff|worker-logs))?$/u, async ({ m }) => {
      const id = dec(m);
      const card = runtime.cards.get(id);
      if (!card) return notFound("Card not found");
      if (m[2] === "worker-logs") return json({ workerLogs: runtime.getWorkerLogs(id) });
      const sum = () => ({ card, entries: runtime.cards.listEntries(id, true), initiative: card.initiativeId ? runtime.cards.getInitiative(card.initiativeId) : null, needsCards: card.needs.map((n) => runtime.cards.get(n)).filter((c): c is NonNullable<typeof c> => Boolean(c)), unblocksCards: runtime.cards.listDependents(id) });
      if (m[2] === "summary") return json(sum());
      const repo = card.project ? runtime.configStore.getRepo(card.project) : undefined;
      const diff = card.worktreePath ? await getWorktreeDiff(card.worktreePath, repo?.baseBranch ?? "main", runtime.configStore.getHost(card.host ?? repo?.cloneHostId)) : null;
      return m[2] === "diff" ? json({ diff }) : json({ ...sum(), workerLogs: runtime.getWorkerLogs(id), diff });
    }],
    ["GET", /^\/api\/cards\/(c-[0-9a-z-]+)\/evidence\/([0-9a-f-]+)$/u, ({ m }) => {
      const cardId = dec(m);
      const id = dec(m, 2);
      const file = runtime.cards.listEntries(cardId, false).flatMap((entry) => readEvidence(entry)?.files ?? []).find((f) => f.id === id);
      if (!file) return notFound("Evidence file not found");
      const path = join(runtime.configStore.evidenceDir, cardId, file.id);
      if (!existsSync(path)) return notFound("Evidence file not found");
      return new Response(Bun.file(path), { headers: { "Content-Type": file.mime, "Content-Disposition": "attachment", "X-Content-Type-Options": "nosniff" } });
    }],
    ["POST", /^\/api\/cards\/([^/]+)\/reply$/u, async ({ req, m }) => {
      const id = dec(m);
      if (!runtime.cards.get(id)) return notFound("Card not found");
      const body = await readJson<{ text?: string; attachments?: string[] }>(req);
      const attachments = resolveAttachments(body.attachments);
      const text = attachedText(body.text ?? '', attachments);
      if (!text) return json({ error: "Reply text required" }, 400);
      const entry = runtime.cards.addEntry(id, { by: "captain", kind: "reply", text, meta: attachments.length ? { attachments } : null });
      await runtime.steerReviewer(id, text);
      return json({ entry, card: runtime.cards.get(id) });
    }],
    ["POST", /^\/api\/cards\/([^/]+)\/resolve$/u, async ({ req, m }) => { const c = await runtime.resolveCaptainCard(dec(m), await readJson(req)); return c ? json({ card: c }) : notFound("Card not found"); }],
    ["POST", /^\/api\/cards\/([^/]+)\/snooze$/u, async ({ req, m }) => { const b = await readJson<{ snoozeUntil?: number | null; reason?: string }>(req); const c = runtime.cards.snooze(dec(m), b.snoozeUntil ?? null, b.reason); return c ? json({ card: c }) : notFound("Card not found"); }],
    ["POST", /^\/api\/cards\/([^/]+)\/unsnooze$/u, ({ m }) => { const c = runtime.cards.unsnooze(dec(m)); return c ? json({ card: c }) : notFound("Card not found"); }],
    ["PATCH", /^\/api\/cards\/([^/]+)\/ui-state$/u, async ({ req, m }) => { const c = runtime.cards.updateUiState(dec(m), (await readJson<{ patch?: Record<string, unknown> }>(req)).patch ?? {}); return c ? json({ card: c }) : notFound("Card not found"); }],
    ["POST", /^\/api\/cards\/([^/]+)\/merge$/u, async ({ m }) => { const id = dec(m); return json({ message: await runtime.handleMergeRequest("captain", id), card: runtime.cards.get(id) }); }],
    ["POST", /^\/api\/cards\/([^/]+)\/cancel$/u, async ({ req, m }) => { const r = runtime.cards.cancelCard(dec(m), (await readJson<{ reason?: string }>(req)).reason ?? "Canceled by captain", "captain"); return r ? json(r) : notFound("Card not found"); }],
    ["POST", /^\/api\/cards\/([^/]+)\/attachments$/u, async ({ req, m }) => {
      const id = dec(m);
      const b = await readJson<{ name: string; mime: string; contentBase64: string }>(req);
      const dir = join(runtime.configStore.attachmentsDir, id);
      mkdirSync(dir, { recursive: true });
      const safe = `${Date.now().toString(36)}-${b.name.replaceAll(/[^A-Za-z0-9._-]/gu, "_")}`;
      const bytes = Buffer.from(b.contentBase64, "base64");
      writeFileSync(join(dir, safe), bytes);
      const c = runtime.cards.addAttachment(id, { id: `att-${Date.now().toString(36)}`, name: b.name, mimeType: b.mime, url: `/api/attachments/${id}/${safe}`, size: bytes.length, createdAt: Date.now() });
      return c ? json({ card: c }) : notFound("Card not found");
    }],
    ["GET", /^\/api\/attachments\/([^/]+)\/([^/]+)$/u, ({ m }) => {
      const full = resolve(runtime.configStore.attachmentsDir, dec(m, 1), dec(m, 2));
      return !full.startsWith(runtime.configStore.attachmentsDir) || !existsSync(full) ? new Response("Not found", { status: 404 }) : new Response(Bun.file(full));
    }],
    ["GET", /^\/api\/lanes$/u, () => json({ lanes: runtime.configStore.get().lanes.map((l) => ({ ...l, charter: runtime.configStore.getCharter(l.id) })), firstmateCharter: runtime.configStore.getCharter("firstmate") })],
    ["POST", /^\/api\/lanes$/u, async ({ req }) => {
      const b = await readJson<Record<string, unknown>>(req);
      const lane = runtime.configStore.upsertLane(LaneConfigSchema.parse(b), typeof b["charter"] === "string" ? b["charter"] : undefined);
      await notifyCfg("lane", lane.id);
      return json({ lane, charter: runtime.configStore.getCharter(lane.id) });
    }],
    ["DELETE", /^\/api\/lanes\/([^/]+)$/u, async ({ m }) => { const ok = runtime.configStore.deleteLane(dec(m)); await notifyCfg("lane"); return json({ ok }); }],
    ["GET", /^\/api\/charters\/([^/]+)$/u, ({ m }) => {
      const id = dec(m);
      return id !== "firstmate" && !runtime.configStore.get().lanes.some((l) => l.id === id) ? notFound("Unknown mate") : json({ charter: runtime.configStore.getCharter(id) });
    }],
    ["PUT", /^\/api\/charters\/([^/]+)$/u, async ({ req, m }) => { const id = dec(m); runtime.configStore.saveCharter(id, (await readJson<{ content?: string }>(req)).content ?? ""); runtime.bus.publish("config.updated", { kind: "charter", id }); return json({ ok: true, charter: runtime.configStore.getCharter(id) }); }],
    ["GET", /^\/api\/repos$/u, () => json({ repos: runtime.configStore.get().repos })],
    ["GET", /^\/api\/repos\/discover$/u, async ({ url }) => json({ repos: await runtime.discoverReposOnHost(url.searchParams.get("hostId") ?? undefined, url.searchParams.get("path") ?? undefined) })],
    ["POST", /^\/api\/repos$/u, async ({ req }) => {
      const b = await readJson<Record<string, unknown>>(req);
      if (b["cloneManaged"] === true) {
        const source = String(b["source"] || b["path"] || "").trim();
        if (!source) return json({ error: "Source git URL or local path is required." }, 400);
        const mp = MERGE_POLICIES.includes(b["mergePolicy"] as MergePolicy) ? (b["mergePolicy"] as MergePolicy) : "ask_on_breaking";
        const rigor = b["rigor"] === "quick" || b["rigor"] === "standard" || b["rigor"] === "careful" ? b["rigor"] : "standard";
        const reviewCadence = b["review_reviewer_per_round"] === "fresh" ? "fresh" : "same";
        return json(await runtime.addOrCloneRepo({
          id: typeof b["id"] === "string" ? b["id"] : undefined, name: typeof b["name"] === "string" ? b["name"] : undefined, source,
          hostId: typeof b["hostId"] === "string" ? b["hostId"] : undefined, baseBranch: typeof b["baseBranch"] === "string" ? b["baseBranch"] : undefined,
          delivery: RepoConfigSchema.shape.delivery.parse(b.delivery), mergeMethod: RepoConfigSchema.shape.mergeMethod.parse(b.mergeMethod), prCiTimeoutMs: RepoConfigSchema.shape.prCiTimeoutMs.parse(b.prCiTimeoutMs),
          publishToOrigin: b["publishToOrigin"] === true, mergePolicy: mp, rigor, review_reviewer_per_round: reviewCadence, sandbox: typeof b["sandbox"] === "boolean" ? b["sandbox"] : true,
          cowPaths: Array.isArray(b["cowPaths"]) ? (b["cowPaths"] as string[]) : undefined,
          hostChecks: RepoConfigSchema.shape.hostChecks.parse(b.hostChecks),
          startupScript: typeof b["startupScript"] === "string" ? b["startupScript"] : "", maxReviewRounds: typeof b["maxReviewRounds"] === "number" ? b["maxReviewRounds"] : 2,
        }), 201);
      }
      const input = RepoConfigSchema.parse(b);
      const previous = runtime.configStore.getRepo(input.id);
      const lastSync = previous && previous.path === input.path && previous.baseBranch === input.baseBranch && previous.cloneHostId === (input.cloneHostId ?? previous.cloneHostId) ? previous.lastSync : undefined;
      const repo = runtime.configStore.upsertRepo({ ...input, cloneHostId: previous?.cloneHostId ?? input.cloneHostId, lastSync });
      await notifyCfg("repo", repo.id);
      return json({ repo });
    }],
    ["POST", /^\/api\/repos\/([^/]+)\/clone$/u, async ({ m }) => { const r = runtime.configStore.getRepo(dec(m)); return r ? json(await runtime.addOrCloneRepo({ ...r, source: r.source || r.path })) : notFound("Repo not found"); }],
    ["POST", /^\/api\/repos\/([^/]+)\/test-startup$/u, async ({ m }) => {
      const repo = runtime.configStore.getRepo(dec(m));
      if (!repo) return notFound("Repo not found");
      const host = runtime.configStore.getHost(repo.cloneHostId ?? repo.hostId);
      if (host.sshTarget) return json({ result: await runStartupScript(repo.path, repo, runtime.secretStore, runtime.scrubber, 45_000, host) });
      const scratch = mkdtempSync(join(tmpdir(), `fleet-startup-${repo.id}-`));
      try { return json({ result: await runStartupScript(scratch, repo, runtime.secretStore, runtime.scrubber, 45_000) }); }
      finally { rmSync(scratch, { recursive: true, force: true }); }
    }],
    ["DELETE", /^\/api\/repos\/([^/]+)$/u, async ({ m }) => { const ok = runtime.configStore.deleteRepo(dec(m)); await notifyCfg("repo"); return json({ ok }); }],
    ["GET", /^\/api\/secrets$/u, ({ url }) => json({ secrets: runtime.secretStore.listMeta(url.searchParams.get("scope") ?? undefined) })],
    ["POST", /^\/api\/secrets$/u, async ({ req }) => {
      const b = await readJson<{ scope?: string; name?: string; value?: string }>(req);
      if (!b.scope || !b.name || !b.value) return json({ error: "scope, name, and value are required" }, 400);
      const secret = runtime.secretStore.set(b.scope, b.name, b.value);
      runtime.bus.publish("config.updated", { kind: "secret", scope: b.scope });
      return json({ secret }, 201);
    }],
    ["DELETE", /^\/api\/secrets\/([^/]+)\/([^/]+)$/u, ({ m }) => { const ok = runtime.secretStore.delete(dec(m, 1), dec(m, 2)); runtime.bus.publish("config.updated", { kind: "secret" }); return json({ ok }); }],
    ["GET", /^\/api\/memory$/u, () => json({ scopes: ["global", ...runtime.configStore.get().lanes.map((l) => l.id)].map((s) => runtime.dreaming.readScope(s)), checkpoints: runtime.dreaming.listCheckpoints(14) })],
    ["POST", /^\/api\/memory\/override$/u, async ({ req }) => { const b = await readJson<{ scope?: string; mode: "remember" | "forget"; text?: string }>(req); return json({ memory: runtime.dreaming.writeManualOverride(b.scope ?? "global", b.text ?? "", b.mode) }); }],
    ["POST", /^\/api\/dreamer\/run$/u, async ({ req }) => {
      const b = await readJson<{ kind?: "heartbeat" | "daily" }>(req);
      return json({ checkpoint: await runtime.runProactiveDreamer(b.kind ?? "heartbeat") });
    }],
    ["POST", /^\/api\/dreamer\/cluster$/u, async ({ req }) => json(await runtime.dreaming.clusterInitiatives((await readJson<{ mate?: string }>(req).catch(() => ({ mate: undefined }))).mate))],
  ];

  const server = Bun.serve({
    hostname, port, idleTimeout: 120, maxRequestBodySize: maxFileBytes + 65536,
    async fetch(req, listener) {
      const url = new URL(req.url);
      const attachments = /^\/api\/attachments(?:\/([^/]+))?$/u.exec(url.pathname);
      const privateAccountRoute = /^\/api\/(?:accounts|models)(?:\/|$)/u.test(url.pathname) &&
        (req.method !== "GET" || url.pathname.startsWith("/api/accounts/login/"));
      if (privateAccountRoute || attachments) {
        // Same-origin GET fetches may omit Origin; use the browser's Referer
        // for those polls only. Never derive trusted hostnames from Host.
        let origin = req.headers.get("origin");
        if (origin === null && req.method === "GET") {
          try { origin = new URL(req.headers.get("referer") ?? "").origin; } catch { /* deny */ }
        }
        const forbidden = () => Response.json({ error: "Fleet page origin required" }, { status: 403 });
        if (origin !== url.origin || url.protocol !== "http:" || Number(url.port || 80) !== listener.port) return forbidden();
        if (!["localhost", "127.0.0.1"].includes(url.hostname)) {
          const self = (await refreshTailscaleStatus())?.Self;
          const names = [self?.HostName, self?.DNSName].map(name => name?.toLowerCase().replace(/\.$/u, ""));
          if (!names.includes(url.hostname)) return forbidden();
        }
        if (req.method === "OPTIONS") return new Response(null, { status: 204 });
        if (attachments) return attachmentRoute(req, attachments[1]);
        if (req.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json")
          return Response.json({ error: "Expected application/json" }, { status: 415 });
      }
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
      try {
        for (const [method, re, handler] of routes) {
          if (req.method !== method) continue;
          const m = re.exec(url.pathname);
          if (m) {
            const response = await handler({ req, url, m });
            if (privateAccountRoute) for (const key of Object.keys(CORS)) response.headers.delete(key);
            return response;
          }
        }
        if (privateAccountRoute) return Response.json({ error: "Not found" }, { status: 404 });
        if (existsSync(webDistDir)) {
          const candidate = resolve(webDistDir, url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/u, ""));
          if (candidate.startsWith(webDistDir) && existsSync(candidate)) return new Response(Bun.file(candidate), { headers: { "Content-Type": MIME[extname(candidate)] ?? "application/octet-stream" } });
          const indexFile = join(webDistDir, "index.html");
          if (existsSync(indexFile)) return new Response(Bun.file(indexFile), { headers: { "Content-Type": "text/html; charset=utf-8" } });
        }
        return notFound();
      } catch (err) {
        if (privateAccountRoute) return Response.json({ error: "Account request failed" }, { status: 500 });
        if (err instanceof InvalidAttachment) return json({error:err.message},400);
        return json({ error: runtime.scrubber.scrubText(err instanceof Error ? err.message : String(err)) }, 500);
      }
    },
  });
  runtime.diagnostics.setServerAddress(server.hostname ?? hostname, server.port ?? port);
  return server;
}
