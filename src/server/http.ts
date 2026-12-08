import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { HostConfigSchema, LaneConfigSchema, MERGE_POLICIES, RepoConfigSchema, type MergePolicy } from "../config/schema.ts";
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

  const server = Bun.serve({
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
              const cardId = url.searchParams.get("cardId");
              let unsub: () => void;
              if (cardId) {
                let canceled = false;
                let stop: (() => void) | undefined;
                unsub = () => {
                  canceled = true;
                  stop?.();
                };
                void runtime
                  .watchWorkerTrace(cardId, (payload) => {
                    if (!canceled) send("worker.stream", payload);
                  })
                  .then((watch) => {
                    stop = () => {
                      void watch.stop();
                    };
                    if (canceled) stop();
                    void watch.closed.then(() => {
                      if (!canceled) {
                        cleanup?.();
                        controller.close();
                      }
                    });
                  })
                  .catch(() => {
                    if (!canceled) {
                      send("worker.error", {});
                      cleanup?.();
                      controller.close();
                    }
                  });
              } else {
                send("connected", { ts: Date.now(), pulse: runtime.cards.getPulse() });
                unsub = runtime.bus.subscribe((evt) => {
                  send(
                    "fleet",
                    evt.type === "chat.stream"
                      ? evt
                      : {
                          ...evt,
                          pulse: runtime.cards.getPulse(),
                        },
                  );
                });
              }
              const keepalive = setInterval(() => {
                try {
                  controller.enqueue(encoder.encode(": keepalive\n\n"));
                } catch {
                  clearInterval(keepalive);
                }
              }, 20_000);
              cleanup = () => {
                clearInterval(keepalive);
                unsub();
              };
            },
            cancel() {
              cleanup?.();
            },
          });
          return new Response(stream, {
            headers: {
              "Content-Type": "text/event-stream",
              "Cache-Control": "no-cache",
              Connection: "keep-alive",
              "Access-Control-Allow-Origin": "*",
            },
          });
        }

        if (method === "GET" && path === "/api/bootstrap") {
          const config = runtime.configStore.get();
          const [accounts, diagnostics] = await Promise.all([
            runtime.router.getAccountStatuses(),
            runtime.diagnostics.getLastReport()
              ? Promise.resolve(runtime.diagnostics.getLastReport()!)
              : runtime.runDiagnostics(),
          ]);
          return json({
            config,
            pulse: runtime.cards.getPulse(),
            cards: runtime.cards.list(),
            initiatives: runtime.cards.listInitiatives(),
            inbox: runtime.cards.listInbox("active"),
            snoozed: runtime.cards.listInbox("snoozed"),
            accounts,
            jev: runtime.decisions.getStats(),
            sandbox: checkSandboxReadiness(),
            scrubber: runtime.scrubber.getStats(),
            semaphore: runtime.semaphore.getStats(),
            secrets: runtime.secretStore.listMeta(),
            diagnostics,
            recentEvents: runtime.bus.recent(40),
          });
        }

        if (method === "GET" && path === "/api/diagnostics") {
          const probe = url.searchParams.get("probe") === "true";
          const report = await runtime.runDiagnostics({ probeRemoteHosts: probe });
          return json({ diagnostics: report });
        }

        if (method === "GET" && path === "/api/doctor") {
          const diagnostics = await runtime.runDiagnostics({ probeRemoteHosts: true });
          const accounts = await runtime.router.getAccountStatuses();
          return json({
            ok: diagnostics.overallStatus !== "degraded",
            sandbox: checkSandboxReadiness(),
            accounts,
            jev: runtime.decisions.getStats(),
            scrubber: runtime.scrubber.getStats(),
            semaphore: runtime.semaphore.getStats(),
            diagnostics,
          });
        }

        if (method === "GET" && path === "/api/hosts") {
          return json({
            hosts: runtime.configStore.get().hosts,
            probes: runtime.diagnostics.getCachedHostProbes(),
            discoveredPeers: runtime.discoverPeers(),
          });
        }

        if (method === "GET" && path === "/api/hosts/discover") {
          return json({ peers: runtime.discoverPeers() });
        }

        if (method === "POST" && path === "/api/hosts") {
          const body = await readJson<{
            id?: string;
            label?: string;
            sshTarget?: string | null;
            fleetHome?: string;
            enabled?: boolean;
            tags?: string[];
            maxConcurrentWorkers?: number;
            heavyCommandSlots?: number;
            bootstrap?: boolean;
          }>(req);
          if (body.sshTarget && body.bootstrap !== false) {
            const res = await runtime.addAndBootstrapHost({
              id: body.id,
              label: body.label,
              sshTarget: body.sshTarget,
              fleetHome: body.fleetHome,
              maxConcurrentWorkers: body.maxConcurrentWorkers,
              heavyCommandSlots: body.heavyCommandSlots,
              tags: body.tags,
            });
            return json(res, 201);
          }
          const parsed = HostConfigSchema.parse(body);
          const host = runtime.configStore.upsertHost(parsed);
          const probe = await runtime.probeHostById(host.id);
          await runtime.runDiagnostics();
          runtime.bus.publish("config.updated", { kind: "host", id: host.id });
          return json({ host, probe }, 201);
        }

        const hostProbeMatch = /^\/api\/hosts\/([^/]+)\/probe$/u.exec(path);
        if (method === "POST" && hostProbeMatch) {
          const probe = await runtime.probeHostById(decodeURIComponent(hostProbeMatch[1]!));
          const diagnostics = await runtime.runDiagnostics();
          return json({ probe, diagnostics });
        }

        const hostBootstrapMatch = /^\/api\/hosts\/([^/]+)\/bootstrap$/u.exec(path);
        if (method === "POST" && hostBootstrapMatch) {
          const probe = await runtime.bootstrapHostById(decodeURIComponent(hostBootstrapMatch[1]!));
          const diagnostics = await runtime.runDiagnostics();
          return json({ probe, diagnostics });
        }

        const hostDelMatch = /^\/api\/hosts\/([^/]+)$/u.exec(path);
        if (method === "DELETE" && hostDelMatch) {
          const ok = runtime.configStore.deleteHost(decodeURIComponent(hostDelMatch[1]!));
          await runtime.runDiagnostics();
          runtime.bus.publish("config.updated", { kind: "host" });
          return json({ ok });
        }

        if (method === "GET" && path === "/api/wakes") {
          const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? 40) || 40));
          return json({ wakes: runtime.cards.listRecentWakes(limit) });
        }

        const tracePage = /^\/api\/cards\/([^/]+)\/trace$/u.exec(path);
        if (method === "GET" && tracePage) {
          const through = Number(url.searchParams.get("through"));
          if (!Number.isSafeInteger(through) || through < 1) {
            return json({ error: "Invalid transcript cursor" }, 400);
          }
          return json(await runtime.olderWorkerTrace(decodeURIComponent(tracePage[1]!), through));
        }

        const chatGetMatch = /^\/api\/chats\/([^/]+)$/u.exec(path);
        if (method === "GET" && chatGetMatch) {
          const mateId = decodeURIComponent(chatGetMatch[1]!);
          return json({
            mateId,
            messages: runtime.getChatHistory(mateId),
            stream: runtime.getLiveStream(mateId),
            charter: runtime.configStore.getCharter(mateId),
          });
        }

        const chatPostMatch = /^\/api\/chats\/([^/]+)\/messages$/u.exec(path);
        if (method === "POST" && chatPostMatch) {
          const mateId = decodeURIComponent(chatPostMatch[1]!);
          const body = await readJson<{ text: string }>(req);
          const message = await runtime.sendChatMessage(mateId, body.text ?? "");
          return json({ message });
        }

        const chatUiMatch = /^\/api\/chats\/([^/]+)\/messages\/([^/]+)\/ui-state$/u.exec(path);
        if (method === "PATCH" && chatUiMatch) {
          const mateId = decodeURIComponent(chatUiMatch[1]!);
          const messageId = decodeURIComponent(chatUiMatch[2]!);
          const body = await readJson<{ patch: Record<string, unknown> }>(req);
          const updated = runtime.updateChatMessageUiState(mateId, messageId, body.patch ?? {});
          if (!updated) return json({ error: "Message not found" }, 404);
          return json({ message: updated });
        }

        const chatCompactMatch = /^\/api\/chats\/([^/]+)\/compact$/u.exec(path);
        if (method === "POST" && chatCompactMatch) {
          const mateId = decodeURIComponent(chatCompactMatch[1]!);
          const message = await runtime.compactMate(mateId);
          return json({ message });
        }

        const chatDreamMatch = /^\/api\/chats\/([^/]+)\/dream$/u.exec(path);
        if (method === "POST" && chatDreamMatch) {
          const mateId = decodeURIComponent(chatDreamMatch[1]!);
          const message = await runtime.dreamMate(mateId);
          return json({ message });
        }

        if (method === "GET" && path === "/api/cards") {
          const holder = url.searchParams.get("holder") ?? undefined;
          const mate = url.searchParams.get("mate") ?? undefined;
          return json({ cards: runtime.cards.list({ holder, mate }) });
        }

        if (method === "POST" && path === "/api/cards") {
          const body = await readJson<{
            mate?: string;
            title?: string;
            body: string;
            project?: string | null;
            initiativeId?: string | null;
            branchFrom?: string | null;
            needs?: string[];
          }>(req);
          const card = await runtime.dispatchCard({
            mate: body.mate ?? "firstmate",
            title: body.title,
            body: body.body,
            project: body.project ?? null,
            initiativeId: body.initiativeId ?? null,
            branchFrom: body.branchFrom ?? null,
            needs: body.needs ?? [],
            createdBy: "captain",
          });
          return json({ card }, 201);
        }

        if (method === "GET" && path === "/api/initiatives") {
          const mate = url.searchParams.get("mate") ?? undefined;
          return json({ initiatives: runtime.cards.listInitiatives(mate) });
        }

        if (method === "POST" && path === "/api/initiatives") {
          const body = await readJson<{ mate?: string; title?: string; summary?: string; cardIds?: string[] }>(req);
          if (!body.title?.trim()) return json({ error: "title is required" }, 400);
          const initiative = runtime.cards.upsertInitiative({
            mate: body.mate ?? "firstmate",
            title: body.title,
            summary: body.summary,
          });
          for (const cid of body.cardIds ?? []) {
            if (runtime.cards.get(cid)) runtime.cards.assignCardInitiative(cid, initiative.id);
          }
          return json({ initiative }, 201);
        }

        const initMatch = /^\/api\/initiatives\/([^/]+)$/u.exec(path);
        if (initMatch) {
          const initId = decodeURIComponent(initMatch[1]!);
          if (method === "PATCH") {
            const body = await readJson<{ title?: string; summary?: string }>(req);
            const updated = runtime.cards.renameInitiative(initId, body.title ?? "", body.summary);
            if (!updated) return json({ error: "Initiative not found" }, 404);
            return json({ initiative: updated });
          }
          if (method === "DELETE") {
            const ok = runtime.cards.deleteInitiative(initId);
            if (!ok) return json({ error: "Initiative not found" }, 404);
            return json({ ok });
          }
        }

        const cardNeedsMatch = /^\/api\/cards\/([^/]+)\/needs$/u.exec(path);
        if (method === "POST" && cardNeedsMatch) {
          const cardId = decodeURIComponent(cardNeedsMatch[1]!);
          const body = await readJson<{ needs?: string[] }>(req);
          try {
            const card = runtime.cards.addNeeds(cardId, body.needs ?? []);
            return json({ card });
          } catch (err) {
            return json({ error: err instanceof Error ? err.message : String(err) }, 400);
          }
        }

        const cardInitMatch = /^\/api\/cards\/([^/]+)\/initiative$/u.exec(path);
        if (method === "PATCH" && cardInitMatch) {
          const cardId = decodeURIComponent(cardInitMatch[1]!);
          const body = await readJson<{ initiativeId: string | null }>(req);
          try {
            const card = runtime.cards.assignCardInitiative(cardId, body.initiativeId ?? null);
            if (!card) return json({ error: "Card not found" }, 404);
            return json({ card });
          } catch (err) {
            return json({ error: err instanceof Error ? err.message : String(err) }, 400);
          }
        }

        const cardDetailMatch = /^\/api\/cards\/([^/]+)(?:\/(summary|diff|worker-logs))?$/u.exec(path);
        if (method === "GET" && cardDetailMatch) {
          const cardId = decodeURIComponent(cardDetailMatch[1]!);
          const card = runtime.cards.get(cardId);
          if (!card) return json({ error: "Card not found" }, 404);
          const section = cardDetailMatch[2];
          if (section === "worker-logs") return json({ workerLogs: runtime.getWorkerLogs(cardId) });
          const summary = () => ({
            card,
            entries: runtime.cards.listEntries(cardId, true),
            initiative: card.initiativeId ? runtime.cards.getInitiative(card.initiativeId) : null,
            needsCards: card.needs
              .map((id) => runtime.cards.get(id))
              .filter((c): c is NonNullable<typeof c> => Boolean(c)),
            unblocksCards: runtime.cards.listDependents(cardId),
          });
          if (section === "summary") return json(summary());
          const repo = card.project ? runtime.configStore.getRepo(card.project) : undefined;
          const host = repo ? runtime.configStore.getHost(repo.hostId) : undefined;
          const diff = card.worktreePath
            ? await getWorktreeDiff(card.worktreePath, repo?.baseBranch ?? "main", host)
            : null;
          if (section === "diff") return json({ diff });
          return json({ ...summary(), workerLogs: runtime.getWorkerLogs(cardId), diff });
        }

        const cardReplyMatch = /^\/api\/cards\/([^/]+)\/reply$/u.exec(path);
        if (method === "POST" && cardReplyMatch) {
          const cardId = decodeURIComponent(cardReplyMatch[1]!);
          const card = runtime.cards.get(cardId);
          if (!card) return json({ error: "Card not found" }, 404);
          const body = await readJson<{ text?: string }>(req);
          const text = body.text?.trim();
          if (!text) return json({ error: "Reply text required" }, 400);
          const entry = runtime.cards.addEntry(cardId, { by: "captain", kind: "reply", text });
          return json({ entry, card: runtime.cards.get(cardId) });
        }

        const cardResolveMatch = /^\/api\/cards\/([^/]+)\/resolve$/u.exec(path);
        if (method === "POST" && cardResolveMatch) {
          const cardId = decodeURIComponent(cardResolveMatch[1]!);
          const body = await readJson<{
            promptId?: string;
            actionId?: string;
            reply?: string;
            uiState?: Record<string, unknown>;
          }>(req);
          const card = await runtime.resolveCaptainCard(cardId, body);
          if (!card) return json({ error: "Card not found" }, 404);
          return json({ card });
        }

        const cardSnoozeMatch = /^\/api\/cards\/([^/]+)\/snooze$/u.exec(path);
        if (method === "POST" && cardSnoozeMatch) {
          const cardId = decodeURIComponent(cardSnoozeMatch[1]!);
          const body = await readJson<{ snoozeUntil?: number | null; reason?: string }>(req);
          const card = runtime.cards.snooze(cardId, body.snoozeUntil ?? null, body.reason);
          if (!card) return json({ error: "Card not found" }, 404);
          return json({ card });
        }

        const cardUnsnoozeMatch = /^\/api\/cards\/([^/]+)\/unsnooze$/u.exec(path);
        if (method === "POST" && cardUnsnoozeMatch) {
          const cardId = decodeURIComponent(cardUnsnoozeMatch[1]!);
          const card = runtime.cards.unsnooze(cardId);
          if (!card) return json({ error: "Card not found" }, 404);
          return json({ card });
        }

        const cardUiStateMatch = /^\/api\/cards\/([^/]+)\/ui-state$/u.exec(path);
        if (method === "PATCH" && cardUiStateMatch) {
          const cardId = decodeURIComponent(cardUiStateMatch[1]!);
          const body = await readJson<{ patch: Record<string, unknown> }>(req);
          const card = runtime.cards.updateUiState(cardId, body.patch ?? {});
          if (!card) return json({ error: "Card not found" }, 404);
          return json({ card });
        }

        const cardMergeMatch = /^\/api\/cards\/([^/]+)\/merge$/u.exec(path);
        if (method === "POST" && cardMergeMatch) {
          const cardId = decodeURIComponent(cardMergeMatch[1]!);
          const message = await runtime.handleMergeRequest("captain", cardId);
          return json({ message, card: runtime.cards.get(cardId) });
        }

        const cardCancelMatch = /^\/api\/cards\/([^/]+)\/cancel$/u.exec(path);
        if (method === "POST" && cardCancelMatch) {
          const cardId = decodeURIComponent(cardCancelMatch[1]!);
          const body = await readJson<{ reason?: string }>(req);
          const res = runtime.cards.cancelCard(cardId, body.reason ?? "Canceled by captain", "captain");
          if (!res) return json({ error: "Card not found" }, 404);
          return json(res);
        }

        const cardAttachMatch = /^\/api\/cards\/([^/]+)\/attachments$/u.exec(path);
        if (method === "POST" && cardAttachMatch) {
          const cardId = decodeURIComponent(cardAttachMatch[1]!);
          const body = await readJson<{ name: string; mime: string; contentBase64: string }>(req);
          const dir = join(runtime.configStore.attachmentsDir, cardId);
          mkdirSync(dir, { recursive: true });
          const safeName = `${Date.now().toString(36)}-${body.name.replaceAll(/[^A-Za-z0-9._-]/gu, "_")}`;
          const filePath = join(dir, safeName);
          const bytes = Buffer.from(body.contentBase64, "base64");
          writeFileSync(filePath, bytes);
          const card = runtime.cards.addAttachment(cardId, {
            id: `att-${Date.now().toString(36)}`,
            name: body.name,
            mimeType: body.mime,
            url: `/api/attachments/${cardId}/${safeName}`,
            size: bytes.length,
            createdAt: Date.now(),
          });
          if (!card) return json({ error: "Card not found" }, 404);
          return json({ card });
        }

        const serveAttachMatch = /^\/api\/attachments\/([^/]+)\/([^/]+)$/u.exec(path);
        if (method === "GET" && serveAttachMatch) {
          const cardId = decodeURIComponent(serveAttachMatch[1]!);
          const filename = decodeURIComponent(serveAttachMatch[2]!);
          const full = resolve(runtime.configStore.attachmentsDir, cardId, filename);
          if (!full.startsWith(runtime.configStore.attachmentsDir) || !existsSync(full)) {
            return new Response("Not found", { status: 404 });
          }
          return new Response(Bun.file(full));
        }

        if (method === "GET" && path === "/api/lanes") {
          const lanes = runtime.configStore.get().lanes.map((l) => ({
            ...l,
            charter: runtime.configStore.getCharter(l.id),
          }));
          return json({ lanes, firstmateCharter: runtime.configStore.getCharter("firstmate") });
        }

        if (method === "POST" && path === "/api/lanes") {
          const body = await readJson<{
            id: string;
            name: string;
            description?: string;
            parentMateId?: string;
            allowedRepos?: string[];
            tier?: string;
            charter?: string;
          }>(req);
          const parsed = LaneConfigSchema.parse(body);
          const lane = runtime.configStore.upsertLane(parsed, body.charter);
          await runtime.runDiagnostics();
          runtime.bus.publish("config.updated", { kind: "lane", id: lane.id });
          return json({ lane, charter: runtime.configStore.getCharter(lane.id) });
        }

        const laneDelMatch = /^\/api\/lanes\/([^/]+)$/u.exec(path);
        if (method === "DELETE" && laneDelMatch) {
          const ok = runtime.configStore.deleteLane(decodeURIComponent(laneDelMatch[1]!));
          await runtime.runDiagnostics();
          runtime.bus.publish("config.updated", { kind: "lane" });
          return json({ ok });
        }

        const charterMatch = /^\/api\/charters\/([^/]+)$/u.exec(path);
        if (method === "GET" && charterMatch) {
          const mateId = decodeURIComponent(charterMatch[1]!);
          if (mateId !== "firstmate" && !runtime.configStore.get().lanes.some((l) => l.id === mateId)) {
            return json({ error: "Unknown mate" }, 404);
          }
          return json({ charter: runtime.configStore.getCharter(mateId) });
        }
        if (method === "PUT" && charterMatch) {
          const mateId = decodeURIComponent(charterMatch[1]!);
          const body = await readJson<{ content: string }>(req);
          runtime.configStore.saveCharter(mateId, body.content ?? "");
          runtime.bus.publish("config.updated", { kind: "charter", id: mateId });
          return json({ ok: true, charter: runtime.configStore.getCharter(mateId) });
        }

        if (method === "GET" && path === "/api/repos") {
          return json({ repos: runtime.configStore.get().repos });
        }

        if (method === "GET" && path === "/api/repos/discover") {
          const hostId = url.searchParams.get("hostId") ?? undefined;
          const searchPath = url.searchParams.get("path") ?? undefined;
          const repos = await runtime.discoverReposOnHost(hostId, searchPath);
          return json({ repos });
        }

        if (method === "POST" && path === "/api/repos") {
          const body = await readJson<Record<string, unknown>>(req);
          const cloneManaged = body["cloneManaged"] === true;
          if (cloneManaged) {
            const source = String(body["source"] || body["path"] || "").trim();
            if (!source) return json({ error: "Source git URL or local path is required." }, 400);
            const rawPolicy = String(body["mergePolicy"] ?? "ask_on_breaking");
            const mp = MERGE_POLICIES.includes(rawPolicy as MergePolicy) ? (rawPolicy as MergePolicy) : "ask_on_breaking";
            const res = await runtime.addOrCloneRepo({
              id: typeof body["id"] === "string" ? body["id"] : undefined,
              name: typeof body["name"] === "string" ? body["name"] : undefined,
              source,
              hostId: typeof body["hostId"] === "string" ? body["hostId"] : undefined,
              baseBranch: typeof body["baseBranch"] === "string" ? body["baseBranch"] : undefined,
              mergePolicy: mp,
              sandbox: typeof body["sandbox"] === "boolean" ? body["sandbox"] : true,
              verifyCommands: Array.isArray(body["verifyCommands"]) ? (body["verifyCommands"] as string[]) : undefined,
              cowPaths: Array.isArray(body["cowPaths"]) ? (body["cowPaths"] as string[]) : undefined,
              startupScript: typeof body["startupScript"] === "string" ? body["startupScript"] : "",
              maxReviewRounds: typeof body["maxReviewRounds"] === "number" ? body["maxReviewRounds"] : 2,
            });
            return json(res, 201);
          }
          const parsed = RepoConfigSchema.parse(body);
          const repo = runtime.configStore.upsertRepo(parsed);
          await runtime.runDiagnostics();
          runtime.bus.publish("config.updated", { kind: "repo", id: repo.id });
          return json({ repo });
        }

        const repoCloneMatch = /^\/api\/repos\/([^/]+)\/clone$/u.exec(path);
        if (method === "POST" && repoCloneMatch) {
          const repoId = decodeURIComponent(repoCloneMatch[1]!);
          const existing = runtime.configStore.getRepo(repoId);
          if (!existing) return json({ error: "Repo not found" }, 404);
          const res = await runtime.addOrCloneRepo({
            id: existing.id,
            name: existing.name,
            source: existing.source || existing.path,
            hostId: existing.hostId,
            baseBranch: existing.baseBranch,
            mergePolicy: existing.mergePolicy,
            sandbox: existing.sandbox,
            verifyCommands: existing.verifyCommands,
            cowPaths: existing.cowPaths,
            startupScript: existing.startupScript,
            maxReviewRounds: existing.maxReviewRounds,
          });
          return json(res);
        }

        const repoTestMatch = /^\/api\/repos\/([^/]+)\/test-startup$/u.exec(path);
        if (method === "POST" && repoTestMatch) {
          const repoId = decodeURIComponent(repoTestMatch[1]!);
          const repo = runtime.configStore.getRepo(repoId);
          if (!repo) return json({ error: "Repo not found" }, 404);
          const host = runtime.configStore.getHost(repo.hostId);
          if (host.sshTarget) {
            const result = await runStartupScript(repo.path, repo, runtime.secretStore, runtime.scrubber, 45_000, host);
            return json({ result });
          }
          const scratch = mkdtempSync(join(tmpdir(), `fleet-startup-${repoId}-`));
          try {
            const result = await runStartupScript(scratch, repo, runtime.secretStore, runtime.scrubber, 45_000);
            return json({ result });
          } finally {
            rmSync(scratch, { recursive: true, force: true });
          }
        }

        const repoDelMatch = /^\/api\/repos\/([^/]+)$/u.exec(path);
        if (method === "DELETE" && repoDelMatch) {
          const ok = runtime.configStore.deleteRepo(decodeURIComponent(repoDelMatch[1]!));
          await runtime.runDiagnostics();
          runtime.bus.publish("config.updated", { kind: "repo" });
          return json({ ok });
        }

        if (method === "GET" && path === "/api/secrets") {
          const scope = url.searchParams.get("scope") ?? undefined;
          return json({ secrets: runtime.secretStore.listMeta(scope) });
        }

        if (method === "POST" && path === "/api/secrets") {
          const body = await readJson<{ scope: string; name: string; value: string }>(req);
          if (!body.scope || !body.name || !body.value) {
            return json({ error: "scope, name, and value are required" }, 400);
          }
          const meta = runtime.secretStore.set(body.scope, body.name, body.value);
          runtime.bus.publish("config.updated", { kind: "secret", scope: body.scope });
          return json({ secret: meta }, 201);
        }

        const secretDelMatch = /^\/api\/secrets\/([^/]+)\/([^/]+)$/u.exec(path);
        if (method === "DELETE" && secretDelMatch) {
          const ok = runtime.secretStore.delete(
            decodeURIComponent(secretDelMatch[1]!),
            decodeURIComponent(secretDelMatch[2]!),
          );
          runtime.bus.publish("config.updated", { kind: "secret" });
          return json({ ok });
        }

        if (method === "GET" && path === "/api/memory") {
          const scopes = ["global", ...runtime.configStore.get().lanes.map((l) => l.id)];
          return json({
            scopes: scopes.map((s) => runtime.dreaming.readScope(s)),
            checkpoints: runtime.dreaming.listCheckpoints(14),
          });
        }

        if (method === "POST" && path === "/api/memory/override") {
          const body = await readJson<{ scope?: string; mode: "remember" | "forget"; text: string }>(req);
          const result = runtime.dreaming.writeManualOverride(body.scope ?? "global", body.text ?? "", body.mode);
          return json({ memory: result });
        }

        if (method === "POST" && path === "/api/dreamer/run") {
          const body = await readJson<{ kind?: "heartbeat" | "daily" }>(req);
          const recentChat = runtime
            .getChatHistory("firstmate")
            .slice(-15)
            .map((m) => `${m.role}: ${m.text}`)
            .join("\n");
          const checkpoint = await runtime.dreaming.runProactiveDreamer(body.kind ?? "heartbeat", recentChat);
          return json({ checkpoint });
        }

        if (method === "POST" && path === "/api/dreamer/cluster") {
          const body = await readJson<{ mate?: string }>(req).catch(() => ({ mate: undefined }));
          const result = await runtime.dreaming.clusterInitiatives(body.mate);
          return json(result);
        }

        if (existsSync(WEB_DIST_DIR)) {
          const rel = path === "/" ? "index.html" : path.replace(/^\/+/u, "");
          const candidate = resolve(WEB_DIST_DIR, rel);
          if (candidate.startsWith(WEB_DIST_DIR) && existsSync(candidate)) {
            const ext = extname(candidate);
            return new Response(Bun.file(candidate), {
              headers: { "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream" },
            });
          }
          const indexFile = join(WEB_DIST_DIR, "index.html");
          if (existsSync(indexFile)) {
            return new Response(Bun.file(indexFile), {
              headers: { "Content-Type": "text/html; charset=utf-8" },
            });
          }
        }

        return json({ error: "Not found" }, 404);
      } catch (err) {
        const message = runtime.scrubber.scrubText(err instanceof Error ? err.message : String(err));
        return json({ error: message }, 500);
      }
    },
  });

  runtime.diagnostics.setServerAddress(server.hostname ?? hostname, server.port ?? port);
  return server;
}
