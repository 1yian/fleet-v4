import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Card, Entry, FleetPulse, Initiative, LiveBusEvent, VisualAnnotation } from "../board/types.ts";
import { resolveFleetHome } from "../config/home.ts";
import type { CardSnapshot, ChatMessage, DecisionCard, LiveStreamState } from "./types.ts";

export interface BootstrapData {
  readonly pulse: FleetPulse;
  readonly cards: CardSnapshot[];
  readonly initiatives: Initiative[];
  readonly inboxNow: number;
  readonly config?: { readonly host?: string; readonly port?: number; readonly hosts?: Array<{ readonly id: string; readonly name: string }> };
}

export interface ChatResponse {
  readonly mateId: string;
  readonly messages: ChatMessage[];
  readonly hasEarlier: boolean;
  readonly serverTime: number;
  readonly seq: number;
  readonly stream: LiveStreamState;
}

export interface CardDetailResponse {
  readonly card: Card;
  readonly entries: Entry[];
  readonly initiative: Initiative | null;
  readonly needsCards: Card[];
  readonly unblocksCards: Card[];
}

export interface CardDiffResponse {
  readonly diff: { readonly stat: string; readonly diff: string; readonly files: string[]; readonly dirty: boolean } | null;
}

export type FleetSseEvent =
  | { readonly kind: "connected"; readonly pulse?: FleetPulse; readonly ts: number }
  | { readonly kind: "event"; readonly event: LiveBusEvent & { readonly pulse?: FleetPulse } }
  | { readonly kind: "status"; readonly connected: boolean; readonly error?: string };

export function resolveApiUrl(explicit?: string): string {
  if (explicit) return explicit.replace(/\/+$/u, "");
  if (process.env["FLEET_API_URL"]) return process.env["FLEET_API_URL"].replace(/\/+$/u, "");
  const fleetHome = resolveFleetHome();
  const pidFile = join(fleetHome, "fleet.pid");
  if (existsSync(pidFile)) {
    try {
      const parsed = JSON.parse(readFileSync(pidFile, "utf8")) as { host?: string; port?: number };
      if (parsed.port) {
        const host = !parsed.host || parsed.host === "0.0.0.0" ? "127.0.0.1" : parsed.host;
        return `http://${host}:${parsed.port}`;
      }
    } catch {}
  }
  return "http://127.0.0.1:4100";
}

export function isDecisionCard(card: CardSnapshot): card is DecisionCard {
  return card.state === "held" && card.holder === "captain" && "body" in card;
}

const newClientId = () =>
  Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) => n.toString(16).padStart(8, "0")).join("");

export class FleetClient {
  readonly apiUrl: string;
  readonly webUrl: string;

  constructor(apiUrl: string, webUrl?: string) {
    this.apiUrl = apiUrl.replace(/\/+$/u, "");
    this.webUrl = (webUrl ?? apiUrl).replace(/\/+$/u, "");
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${this.apiUrl}${path}`, {
      ...init,
      headers: { "Content-Type": "application/json", ...init?.headers },
    });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const body = (await res.json()) as { error?: string };
        if (body.error) msg = body.error;
      } catch {}
      throw new Error(msg);
    }
    return (await res.json()) as T;
  }

  bootstrap(): Promise<BootstrapData> {
    return this.request<BootstrapData>("/api/bootstrap");
  }

  getChat(limit = 28): Promise<ChatResponse> {
    return this.request<ChatResponse>(`/api/chats/firstmate?limit=${limit}`);
  }

  getCardDetail(cardId: string): Promise<CardDetailResponse> {
    return this.request<CardDetailResponse>(`/api/cards/${encodeURIComponent(cardId)}/summary`);
  }

  getCardDiff(cardId: string): Promise<CardDiffResponse> {
    return this.request<CardDiffResponse>(`/api/cards/${encodeURIComponent(cardId)}/diff`);
  }

  sendChat(text: string): Promise<{ message: ChatMessage }> {
    return this.request<{ message: ChatMessage }>("/api/chats/firstmate/messages", {
      method: "POST",
      body: JSON.stringify({ text, clientId: newClientId() }),
    });
  }

  stopChat(): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>("/api/chats/firstmate/stop", { method: "POST" });
  }

  resolveCard(
    cardId: string,
    payload: {
      promptId?: string;
      reply: string;
      uiState?: Record<string, unknown>;
      context?: unknown;
      annotations?: readonly VisualAnnotation[];
      mode?: "iterate" | "resolve";
    },
  ): Promise<{ card?: Card }> {
    return this.request<{ card?: Card }>(`/api/cards/${encodeURIComponent(cardId)}/resolve`, {
      method: "POST",
      body: JSON.stringify({
        ...payload,
        mode: payload.mode ?? (payload.annotations?.length ? "iterate" : "resolve"),
        clientId: newClientId(),
      }),
    });
  }

  patchCardUiState(cardId: string, patch: Record<string, unknown>, promptId?: string): Promise<{ card: Card }> {
    return this.request<{ card: Card }>(`/api/cards/${encodeURIComponent(cardId)}/ui-state`, {
      method: "PATCH",
      body: JSON.stringify({ patch, promptId }),
    });
  }

  snoozeCard(cardId: string, snoozeUntil: number | null, reason: string): Promise<{ card: Card }> {
    return this.request<{ card: Card }>(`/api/cards/${encodeURIComponent(cardId)}/snooze`, {
      method: "POST",
      body: JSON.stringify({ snoozeUntil, reason }),
    });
  }

  cardWebUrl(cardId: string): string {
    return `${this.webUrl}/#card/${encodeURIComponent(cardId)}`;
  }

  subscribeEvents(onEvent: (evt: FleetSseEvent) => void): () => void {
    let closed = false;
    let controller: AbortController | null = null;
    let retryMs = 800;

    const connect = async () => {
      while (!closed) {
        controller = new AbortController();
        try {
          const res = await fetch(`${this.apiUrl}/api/events`, {
            headers: { Accept: "text/event-stream" },
            signal: controller.signal,
          });
          if (!res.ok || !res.body) throw new Error(`SSE HTTP ${res.status}`);
          retryMs = 800;
          onEvent({ kind: "status", connected: true });
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          let eventName = "message";
          let dataLines: string[] = [];

          const dispatch = () => {
            if (!dataLines.length) return;
            const raw = dataLines.join("\n");
            const kind = eventName;
            eventName = "message";
            dataLines = [];
            try {
              const parsed = JSON.parse(raw) as Record<string, unknown>;
              if (kind === "connected") {
                onEvent({ kind: "connected", pulse: parsed["pulse"] as FleetPulse | undefined, ts: Number(parsed["ts"] ?? Date.now()) });
              } else if (kind === "fleet") {
                onEvent({ kind: "event", event: parsed as unknown as LiveBusEvent & { readonly pulse?: FleetPulse } });
              }
            } catch {}
          };

          while (!closed) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";
            for (const rawLine of lines) {
              const line = rawLine.replace(/\r$/u, "");
              if (!line) {
                dispatch();
              } else if (line.startsWith(":")) {
                continue;
              } else if (line.startsWith("event:")) {
                eventName = line.slice(6).trim();
              } else if (line.startsWith("data:")) {
                dataLines.push(line.slice(5).trimStart());
              }
            }
          }
        } catch (err) {
          if (closed) break;
          onEvent({ kind: "status", connected: false, error: err instanceof Error ? err.message : String(err) });
        }
        if (closed) break;
        await new Promise((r) => setTimeout(r, retryMs));
        retryMs = Math.min(8_000, Math.round(retryMs * 1.6));
      }
    };

    void connect();
    return () => {
      closed = true;
      controller?.abort();
    };
  }
}

export function openInBrowser(url: string): { readonly ok: boolean; readonly command: string } {
  const cmd = process.platform === "darwin" ? ["open", url] : ["xdg-open", url];
  try {
    const proc = Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
    proc.unref();
    return { ok: true, command: cmd.join(" ") };
  } catch {
    return { ok: false, command: cmd.join(" ") };
  }
}
