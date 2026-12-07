import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { LaneConfigSchema, RepoConfigSchema } from "../config/schema.ts";
import type { FleetRuntime } from "../harness/runtime.ts";
import { checkSandboxReadiness } from "../runner/sandbox.ts";
import { getWorktreeDiff, runStartupScript } from "../runner/worktree.ts";

const WEB_DIST_DIR = resolve(import.meta.dirname, "../../web/dist");

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    },
  });
}

async function readJson<T>(req: Request): Promise<T> {
  return (await req.json()) as T;
}

export function startFleetHttpServer(runtime: FleetRuntime, opts?: { readonly host?: string; readonly port?: number }): ReturnType<typeof Bun.serve> {
  const cfg = runtime.configStore.get();
  const hostname = opts?.host ?? cfg.host ?? "127.0.0.1";
  const port = opts?.port ?? cfg.port ?? 4100;

  return Bun.serve({
    hostname,
    port,
    idleTimeout: 120,
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname;
      const method = req.method;

      if (method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: {
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type",
          },
        });
      }

      try {
        if (method === "GET" && path === "/api/events") {
          const encoder = new TextEncoder();
          let cleanup: (() => void) | null = null;
          const stream = new ReadableStream({
            start(controller) {
              const send = (event: string, payload: unknown) => {
                try {
                  controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`));
                } catch {}
              };
              send("connected", { ts: Date.now(), pulse: runtime.cards.getPulse() });
              const unsub = runtime.bus.subscribe((evt) => {
                send("fleet", {
                  ...evt,
                  pulse: runtime.cards.getPulse(),
                });
              });
              const heartbeat = setInterval(() => {
                try {
                  controller.enqueue(encoder.encode(": keepalive\n\n"));
                } catch {}
              }, 20_000);
              cleanup = () => {
                clearInterval(heartbeat);
                unsub();
              };
            },
            cancel() {
              cleanup?.();
            },
          });
          return new Response(stream, {
            headers: {
              "Content-Type": "text/event-stream; charset=utf-8",
              "Cache-Control": "no-cache, no-transform",
              Connection: "keep-alive",
              "Access-Control-Allow-Origin": "*",
            },
          });
        }

        if (method === "GET" && path === "/api/bootstrap") {
          const config = runtime.configStore.get();
          const accounts = await runtime.router.getAccountStatuses();
          return json({
            config,
            pulse: runtime.cards.getPulse(),
            cards: runtime.cards.list(),
            inbox: runtime.cards.listInbox("active"),
            snoozed: runtime.cards.listInbox("snoozed"),
            secrets: runtime.secretStore.listMeta(),
            accounts,
            tiers: runtime.router.getTierSummary(),
            jev: runtime.decisions.getStats(),
            scrubber: runtime.scrubber.getStats(),
            semaphore: runtime.semaphore.getStats(),
            sandbox: checkSandboxReadiness(),
            recentEvents: runtime.bus.recent(40),
          });
        }

        if (method === "GET" && path === "/api/doctor") {
          const accounts = await runtime.router.getAccountStatuses();
          return json({
            ok: accounts.length > 0,
            fleetHome: runtime.configStore.fleetHome,
            sandbox: checkSandboxReadiness(),
            accounts,
            jev: runtime.decisions.getStats(),
            scrubber: runtime.scrubber.getStats(),
            semaphore: runtime.semaphore.getStats(),
            pulse: runtime.cards.getPulse(),
          });
        }

        const chatMatch = /^\/api\/chat\/([^/]+)$/u.exec(path);
        if (method === "GET" && chatMatch) {
          const mateId = decodeURIComponent(chatMatch[1]!);
          return json({
            mateId,
            messages: runtime.getChatHistory(mateId),
            stream: runtime.getLiveStream(mateId),
            optchat: runtime.optchat.getSummary(mateId),
            charter: runtime.configStore.getCharter(mateId),
          });
        }

        const chatMsgMatch = /^\/api\/chat\/([^/]+)\/message$/u.exec(path);
        if (method === "POST" && chatMsgMatch) {
          const mateId = decodeURIComponent(chatMsgMatch[1]!);
          const body = await readJson<{ text: string }>(req);
          const reply = await runtime.sendChatMessage(mateId, body.text ?? "");
          return json({ message: reply });
        }

        const chatUiStateMatch = /^\/api\/chat\/([^/]+)\/messages\/([^/]+)\/ui-state$/u.exec(path);
        if (method === "PATCH" && chatUiStateMatch) {
          const mateId = decodeURIComponent(chatUiStateMatch[1]!);
          const messageId = decodeURIComponent(chatUiStateMatch[2]!);
          const body = await readJson<{ uiState: Record<string, unknown> }>(req);
          const updated = runtime.updateChatMessageUiState(mateId, messageId, body.uiState ?? {});
          return updated ? json({ message: updated }) : json({ error: "Not found" }, 404);
        }

        const chatCompactMatch = /^\/api\/chat\/([^/]+)\/compact$/u.exec(path);
        if (method === "POST" && chatCompactMatch) {
          const mateId = decodeURIComponent(chatCompactMatch[1]!);
          const message = await runtime.compactMate(mateId);
          return json({ message });
        }

        const chatDreamMatch = /^\/api\/chat\/([^/]+)\/dream$/u.exec(path);
        if (method === "POST" && chatDreamMatch) {
          const mateId = decodeURIComponent(chatDreamMatch[1]!);
          const message = await runtime.dreamMate(mateId);
          return json({ message });
        }

        if (method === "GET" && path === "/api/cards") {
          const query = url.searchParams.get("q") ?? undefined;
          const holder = url.searchParams.get("holder") ?? undefined;
          return json({ cards: runtime.cards.list({ query, holder }), pulse: runtime.cards.getPulse() });
        }

        if (method === "POST" && path === "/api/cards") {
          const body = await readJson<{
            mate?: string;
            title?: string;
            body: string;
            project?: string | null;
            parentId?: string | null;
            branchFrom?: string | null;
            needs?: string[];
            state?: "waiting" | "queued" | "held";
            holder?: string;
            cardUi?: Record<string, unknown>;
          }>(req);
          if (body.state === "held" || body.cardUi) {
            const card = runtime.cards.create({
              mate: body.mate ?? "firstmate",
              title: body.title?.trim() || body.body.slice(0, 36),
              searchDescription: body.body.slice(0, 100),
              body: runtime.scrubber.scrubText(body.body),
              project: body.project ?? null,
              parentId: body.parentId ?? null,
              branchFrom: body.branchFrom ?? null,
              needs: body.needs ?? [],
              state: body.state ?? "held",
              holder: body.holder ?? "captain",
              cardUi: body.cardUi as never,
            });
            return json({ card }, 201);
          }
          const card = await runtime.dispatchCard({
            mate: body.mate ?? "firstmate",
            title: body.title,
            body: body.body,
            project: body.project ?? null,
            parentId: body.parentId ?? null,
            branchFrom: body.branchFrom ?? null,
            needs: body.needs ?? [],
            createdBy: "captain",
          });
          return json({ card }, 201);
        }

        const cardDetailMatch = /^\/api\/cards\/([^/]+)$/u.exec(path);
        if (method === "GET" && cardDetailMatch) {
          const id = decodeURIComponent(cardDetailMatch[1]!);
          const card = runtime.cards.get(id);
          if (!card) return json({ error: "Card not found" }, 404);
          const entries = runtime.cards.listEntries(id, true);
          const children = runtime.cards.list({ parentId: id });
          const repo = card.project ? runtime.configStore.getRepo(card.project) : undefined;
          const diff = card.worktreePath ? getWorktreeDiff(card.worktreePath, repo?.baseBranch ?? "main") : null;
          return json({
            card,
            entries,
            children,
            diff,
            workerLogs: runtime.getWorkerLogs(id),
          });
        }

        const cardResolveMatch = /^\/api\/cards\/([^/]+)\/resolve$/u.exec(path);
        if (method === "POST" && cardResolveMatch) {
          const id = decodeURIComponent(cardResolveMatch[1]!);
          const body = await readJson<{ actionId?: string; reply?: string; uiState?: Record<string, unknown> }>(req);
          const card = await runtime.resolveCaptainCard(id, body);
          return card ? json({ card }) : json({ error: "Card not found" }, 404);
        }

        const cardSnoozeMatch = /^\/api\/cards\/([^/]+)\/snooze$/u.exec(path);
        if (method === "POST" && cardSnoozeMatch) {
          const id = decodeURIComponent(cardSnoozeMatch[1]!);
          const body = await readJson<{ snoozeUntil?: number | null; durationMs?: number; reason?: string }>(req);
          const until =
            body.snoozeUntil !== undefined
              ? body.snoozeUntil
              : body.durationMs !== undefined
                ? Date.now() + body.durationMs
                : Date.now() + 3 * 60 * 60 * 1000;
          const card = runtime.cards.snooze(id, until, body.reason);
          return card ? json({ card }) : json({ error: "Card not found" }, 404);
        }

        const cardUnsnoozeMatch = /^\/api\/cards\/([^/]+)\/unsnooze$/u.exec(path);
        if (method === "POST" && cardUnsnoozeMatch) {
          const id = decodeURIComponent(cardUnsnoozeMatch[1]!);
          const card = runtime.cards.unsnooze(id);
          return card ? json({ card }) : json({ error: "Card not found" }, 404);
        }

        const cardUiStateMatch = /^\/api\/cards\/([^/]+)\/ui-state$/u.exec(path);
        if (method === "PATCH" && cardUiStateMatch) {
          const id = decodeURIComponent(cardUiStateMatch[1]!);
          const body = await readJson<{ uiState: Record<string, unknown> }>(req);
          const card = runtime.cards.updateUiState(id, body.uiState ?? {});
          return card ? json({ card }) : json({ error: "Card not found" }, 404);
        }

        const cardMergeMatch = /^\/api\/cards\/([^/]+)\/merge$/u.exec(path);
        if (method === "POST" && cardMergeMatch) {
          const id = decodeURIComponent(cardMergeMatch[1]!);
          const message = await runtime.handleMergeRequest("captain", id);
          return json({ message, card: runtime.cards.get(id) });
        }

        const cardCancelMatch = /^\/api\/cards\/([^/]+)\/cancel$/u.exec(path);
        if (method === "POST" && cardCancelMatch) {
          const id = decodeURIComponent(cardCancelMatch[1]!);
          const body = await readJson<{ reason?: string }>(req).catch(() => ({ reason: "Canceled by captain" }));
          const res = runtime.cards.cancelCard(id, body.reason ?? "Canceled by captain", "captain");
          return res ? json({ card: res.card }) : json({ error: "Card not found" }, 404);
        }

        const cardAttachMatch = /^\/api\/cards\/([^/]+)\/attachments$/u.exec(path);
        if (method === "POST" && cardAttachMatch) {
          const id = decodeURIComponent(cardAttachMatch[1]!);
          const body = await readJson<{ name: string; mimeType: string; contentBase64: string }>(req);
          const safeName = body.name.replaceAll(/[^A-Za-z0-9._-]/gu, "_");
          const dir = join(runtime.configStore.attachmentsDir, id);
          mkdirSync(dir, { recursive: true });
          const bytes = Buffer.from(body.contentBase64, "base64");
          const dest = join(dir, safeName);
          writeFileSync(dest, bytes);
          const card = runtime.cards.addAttachment(id, {
            id: `att-${Date.now().toString(36)}`,
            name: safeName,
            mimeType: body.mimeType || "application/octet-stream",
            url: `/api/attachments/${encodeURIComponent(id)}/${encodeURIComponent(safeName)}`,
            size: bytes.length,
            createdAt: Date.now(),
          });
          return card ? json({ card }, 201) : json({ error: "Card not found" }, 404);
        }

        const attachGetMatch = /^\/api\/attachments\/([^/]+)\/([^/]+)$/u.exec(path);
        if (method === "GET" && attachGetMatch) {
          const cardId = decodeURIComponent(attachGetMatch[1]!);
          const fileName = decodeURIComponent(attachGetMatch[2]!).replaceAll("..", "");
          const filePath = join(runtime.configStore.attachmentsDir, cardId, fileName);
          if (!existsSync(filePath)) return json({ error: "Attachment not found" }, 404);
          return new Response(Bun.file(filePath));
        }

        if (method === "POST" && path === "/api/lanes") {
          const body = await readJson<{ id: string; name: string; description?: string; allowedRepos?: string[]; tier?: string; charter?: string }>(req);
          const parsed = LaneConfigSchema.parse({
            id: body.id,
            name: body.name,
            description: body.description ?? "",
            allowedRepos: body.allowedRepos ?? [],
            tier: body.tier ?? "orchestrator",
          });
          const lane = runtime.configStore.upsertLane(parsed, body.charter);
          runtime.dreaming.ensureScope(lane.id);
          runtime.bus.publish("config.updated", { kind: "lane", lane });
          return json({ lane, config: runtime.configStore.get() }, 201);
        }

        const laneDelMatch = /^\/api\/lanes\/([^/]+)$/u.exec(path);
        if (method === "DELETE" && laneDelMatch) {
          const id = decodeURIComponent(laneDelMatch[1]!);
          const ok = runtime.configStore.deleteLane(id);
          if (ok) runtime.bus.publish("config.updated", { kind: "lane_deleted", id });
          return ok ? json({ ok: true }) : json({ error: "Lane not found" }, 404);
        }

        const charterMatch = /^\/api\/charters\/([^/]+)$/u.exec(path);
        if (method === "PUT" && charterMatch) {
          const mateId = decodeURIComponent(charterMatch[1]!);
          const body = await readJson<{ content: string }>(req);
          runtime.configStore.saveCharter(mateId, body.content ?? "");
          runtime.bus.publish("charter.updated", { mateId });
          return json({ mateId, content: runtime.configStore.getCharter(mateId) });
        }

        if (method === "POST" && path === "/api/repos") {
          const body = await readJson<Record<string, unknown>>(req);
          const parsed = RepoConfigSchema.parse(body);
          const repo = runtime.configStore.upsertRepo(parsed);
          runtime.bus.publish("config.updated", { kind: "repo", repo });
          return json({ repo, config: runtime.configStore.get() }, 201);
        }

        const repoDelMatch = /^\/api\/repos\/([^/]+)$/u.exec(path);
        if (method === "DELETE" && repoDelMatch) {
          const id = decodeURIComponent(repoDelMatch[1]!);
          const ok = runtime.configStore.deleteRepo(id);
          if (ok) runtime.bus.publish("config.updated", { kind: "repo_deleted", id });
          return ok ? json({ ok: true }) : json({ error: "Repo not found" }, 404);
        }

        const repoTestStartupMatch = /^\/api\/repos\/([^/]+)\/test-startup$/u.exec(path);
        if (method === "POST" && repoTestStartupMatch) {
          const id = decodeURIComponent(repoTestStartupMatch[1]!);
          const repo = runtime.configStore.getRepo(id);
          if (!repo) return json({ error: "Repo not found" }, 404);
          const scratch = mkdtempSync(join(tmpdir(), `fleet-startup-${id}-`));
          try {
            const result = await runStartupScript(scratch, repo, runtime.secretStore, runtime.scrubber, 30_000);
            return json({ result });
          } finally {
            rmSync(scratch, { recursive: true, force: true });
          }
        }

        if (method === "GET" && path === "/api/secrets") {
          const scope = url.searchParams.get("scope") ?? undefined;
          return json({ secrets: runtime.secretStore.listMeta(scope), scrubber: runtime.scrubber.getStats() });
        }

        if (method === "POST" && path === "/api/secrets") {
          const body = await readJson<{ scope?: string; name: string; value: string }>(req);
          const meta = runtime.secretStore.set(body.scope ?? "global", body.name, body.value);
          runtime.bus.publish("secrets.updated", { scope: meta.scope, name: meta.name });
          return json({ secret: meta, scrubber: runtime.scrubber.getStats() }, 201);
        }

        const secretDelMatch = /^\/api\/secrets\/([^/]+)\/([^/]+)$/u.exec(path);
        if (method === "DELETE" && secretDelMatch) {
          const scope = decodeURIComponent(secretDelMatch[1]!);
          const name = decodeURIComponent(secretDelMatch[2]!);
          const ok = runtime.secretStore.delete(scope, name);
          if (ok) runtime.bus.publish("secrets.updated", { scope, name, deleted: true });
          return ok ? json({ ok: true }) : json({ error: "Secret not found" }, 404);
        }

        if (method === "GET" && path === "/api/memory") {
          const lanes = runtime.configStore.get().lanes;
          const scopes = [
            {
              ...runtime.dreaming.readScope("global"),
              charter: runtime.configStore.getCharter("firstmate"),
            },
            ...lanes.map((l) => ({
              ...runtime.dreaming.readScope(l.id),
              charter: runtime.configStore.getCharter(l.id),
            })),
          ];
          return json({
            scopes,
            checkpoints: runtime.dreaming.listCheckpoints(20),
          });
        }

        if (method === "POST" && path === "/api/memory/override") {
          const body = await readJson<{ scope?: string; note: string; mode?: "remember" | "forget" }>(req);
          const snapshot = runtime.dreaming.writeManualOverride(body.scope ?? "global", body.note, body.mode ?? "remember");
          return json({ snapshot });
        }

        if (method === "POST" && path === "/api/dreamer/run") {
          const body = await readJson<{ kind?: "heartbeat" | "daily" }>(req).catch(() => ({ kind: "heartbeat" as const }));
          const recent = runtime
            .getChatHistory("firstmate")
            .slice(-15)
            .map((m) => `${m.role}: ${m.text}`)
            .join("\n");
          const result = await runtime.dreaming.runProactiveDreamer(body.kind ?? "heartbeat", recent);
          return json({ result });
        }

        if (!path.startsWith("/api/") && existsSync(WEB_DIST_DIR)) {
          const rel = path === "/" ? "index.html" : path.replace(/^\/+/u, "");
          const candidate = resolve(WEB_DIST_DIR, rel);
          if (candidate.startsWith(WEB_DIST_DIR) && existsSync(candidate)) {
            const mime = MIME_TYPES[extname(candidate)] ?? "application/octet-stream";
            return new Response(Bun.file(candidate), { headers: { "Content-Type": mime } });
          }
          const indexHtml = join(WEB_DIST_DIR, "index.html");
          if (existsSync(indexHtml)) {
            return new Response(Bun.file(indexHtml), { headers: { "Content-Type": "text/html; charset=utf-8" } });
          }
        }

        return json({ error: "Not found" }, 404);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return json({ error: runtime.scrubber.scrubText(message) }, 400);
      }
    },
  });
}
