import { readFileSync } from "node:fs";
import { basename } from "node:path";
import type {
  DiscordChannel,
  DiscordGuild,
  DiscordGuildSummary,
  DiscordInteraction,
  DiscordMessage,
  DiscordUser,
} from "./types.ts";

const DEFAULT_API_BASE = "https://discord.com/api/v10";
const GATEWAY_INTENTS = (1 << 0) | (1 << 9) | (1 << 10) | (1 << 12) | (1 << 13) | (1 << 15);
const BOT_PERMISSIONS = String((1n << 6n) | (1n << 10n) | (1n << 11n) | (1n << 14n) | (1n << 15n) | (1n << 16n) | (1n << 18n) | (1n << 38n));
const TEXT_CHANNEL_TYPES = new Set([0, 5, 10, 11, 12, 15]);
const FATAL_CLOSE_MESSAGES: Record<number, string> = {
  4004: "Discord rejected the bot token. Check your token in Settings > Discord.",
  4010: "Discord rejected the shard configuration.",
  4011: "Discord requires sharding for this bot.",
  4012: "Discord rejected the gateway API version.",
  4013: "Discord rejected the requested gateway intents.",
  4014: "Enable Message Content Intent in the Discord Developer Portal (Bot > Privileged Gateway Intents).",
};

export interface DiscordGatewayEvents {
  readonly onReady?: (botUser: DiscordUser, applicationId: string) => void;
  readonly onStateChange?: (state: "connecting" | "connected" | "error" | "stopped", error: string | null) => void;
  readonly onGuildsChange?: () => void;
  readonly onMessage?: (message: DiscordMessage) => void;
  readonly onInteraction?: (interaction: DiscordInteraction) => void;
}

export interface DiscordGatewayOptions {
  readonly token: string;
  readonly apiBase?: string;
  readonly gatewayUrl?: string;
  readonly events?: DiscordGatewayEvents;
}

interface GatewayPayload {
  readonly op: number;
  readonly d?: unknown;
  readonly s?: number | null;
  readonly t?: string | null;
}

export function encodeDiscordEmoji(raw: string): string {
  const trimmed = raw.trim();
  const custom = /^<a?:([A-Za-z0-9_]+):(\d+)>$/u.exec(trimmed);
  if (custom) return `${custom[1]}:${custom[2]}`;
  return encodeURIComponent(trimmed);
}

export function buildInviteUrl(applicationId: string): string {
  return `https://discord.com/oauth2/authorize?client_id=${encodeURIComponent(applicationId)}&permissions=${BOT_PERMISSIONS}&scope=bot%20applications.commands`;
}

export class DiscordGateway {
  private readonly token: string;
  private readonly apiBase: string;
  private readonly overrideGatewayUrl?: string;
  private readonly events: DiscordGatewayEvents;
  private ws: WebSocket | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private firstHeartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatAcked = true;
  private seq: number | null = null;
  private sessionId: string | null = null;
  private resumeGatewayUrl: string | null = null;
  private reconnectAttempt = 0;
  private stopped = false;
  private state: "connecting" | "connected" | "error" | "stopped" = "stopped";
  private lastError: string | null = null;
  private botUser: DiscordUser | null = null;
  private applicationId: string | null = null;
  private readonly guilds = new Map<string, { id: string; name: string; channels: Map<string, DiscordChannel> }>();
  private readonly channels = new Map<string, DiscordChannel>();

  constructor(opts: DiscordGatewayOptions) {
    this.token = opts.token;
    this.apiBase = (opts.apiBase || DEFAULT_API_BASE).replace(/\/+$/u, "");
    this.overrideGatewayUrl = opts.gatewayUrl;
    this.events = opts.events ?? {};
  }

  getState = () => this.state;
  getLastError = () => this.lastError;
  getBotUser = () => this.botUser;
  getApplicationId = () => this.applicationId;
  getChannel = (id: string) => this.channels.get(id);
  getGuildName = (id: string) => this.guilds.get(id)?.name ?? null;

  getGuildSummaries(): DiscordGuildSummary[] {
    return [...this.guilds.values()]
      .map((guild) => ({
        id: guild.id,
        name: guild.name,
        channels: [...guild.channels.values()]
          .filter((ch) => TEXT_CHANNEL_TYPES.has(ch.type) && ch.name)
          .map((ch) => ({ id: ch.id, name: ch.name!, type: ch.type }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  private setState(state: "connecting" | "connected" | "error" | "stopped", error: string | null = null) {
    this.state = state;
    this.lastError = error;
    this.events.onStateChange?.(state, error);
  }

  private clearTimers() {
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
    if (this.firstHeartbeatTimer) { clearTimeout(this.firstHeartbeatTimer); this.firstHeartbeatTimer = null; }
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.connect();
  }

  stop() {
    this.stopped = true;
    this.clearTimers();
    const socket = this.ws;
    this.ws = null;
    if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
      try { socket.close(1000, "shutdown"); } catch {}
    }
    this.setState("stopped", null);
  }

  private async resolveGatewayUrl(): Promise<string> {
    if (this.resumeGatewayUrl) return `${this.resumeGatewayUrl.replace(/\/+$/u, "")}/?v=10&encoding=json`;
    if (this.overrideGatewayUrl) return this.overrideGatewayUrl;
    const data = await this.rest<{ url?: string }>("GET", "/gateway/bot");
    if (!data?.url) throw new Error("Discord /gateway/bot did not return a gateway URL.");
    return `${data.url.replace(/\/+$/u, "")}/?v=10&encoding=json`;
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    this.clearTimers();
    this.setState("connecting", null);
    let url: string;
    try {
      url = await this.resolveGatewayUrl();
    } catch (err) {
      if (this.stopped) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("HTTP 401")) {
        this.setState("error", "Discord rejected the bot token. Check your token in Settings > Discord.");
        return;
      }
      this.setState("error", msg);
      this.scheduleReconnect();
      return;
    }
    if (this.stopped) return;
    const socket = new WebSocket(url);
    this.ws = socket;
    socket.addEventListener("message", (event) => {
      if (this.ws !== socket || this.stopped) return;
      try {
        const raw = typeof event.data === "string" ? event.data : Buffer.from(event.data as ArrayBuffer).toString("utf8");
        this.handlePayload(JSON.parse(raw) as GatewayPayload);
      } catch {}
    });
    socket.addEventListener("close", (event) => {
      if (this.ws !== socket) return;
      this.ws = null;
      this.clearTimers();
      if (this.stopped) return;
      const fatal = FATAL_CLOSE_MESSAGES[event.code];
      if (fatal) {
        this.setState("error", fatal);
        return;
      }
      if (event.code === 4007 || event.code === 4009) {
        this.sessionId = null;
        this.resumeGatewayUrl = null;
        this.seq = null;
      }
      this.setState("connecting", event.reason || `Gateway closed (${event.code})`);
      this.scheduleReconnect();
    });
    socket.addEventListener("error", () => {
      if (this.ws !== socket || this.stopped) return;
      this.setState("error", "Discord gateway connection error.");
    });
  }

  private scheduleReconnect() {
    if (this.stopped || this.reconnectTimer) return;
    const delayMs = Math.min(30_000, 1_000 * 2 ** Math.min(this.reconnectAttempt, 5));
    this.reconnectAttempt++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delayMs);
  }

  private sendGateway(payload: Record<string, unknown>) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(payload));
  }

  private startHeartbeat(intervalMs: number) {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.firstHeartbeatTimer) clearTimeout(this.firstHeartbeatTimer);
    this.heartbeatAcked = true;
    const beat = () => {
      if (!this.heartbeatAcked) {
        try { this.ws?.close(4000, "heartbeat timeout"); } catch {}
        return;
      }
      this.heartbeatAcked = false;
      this.sendGateway({ op: 1, d: this.seq });
    };
    const jitter = Math.max(50, Math.floor(intervalMs * (0.2 + Math.random() * 0.5)));
    this.firstHeartbeatTimer = setTimeout(() => {
      this.firstHeartbeatTimer = null;
      beat();
      this.heartbeatTimer = setInterval(beat, Math.max(100, intervalMs));
    }, jitter);
  }

  private identifyOrResume() {
    if (this.sessionId && this.seq !== null) {
      this.sendGateway({ op: 6, d: { token: this.token, session_id: this.sessionId, seq: this.seq } });
      return;
    }
    this.sendGateway({
      op: 2,
      d: {
        token: this.token,
        intents: GATEWAY_INTENTS,
        properties: { os: process.platform, browser: "fleet-v4", device: "fleet-v4" },
      },
    });
  }

  private handlePayload(payload: GatewayPayload) {
    if (typeof payload.s === "number") this.seq = payload.s;
    switch (payload.op) {
      case 10: {
        const interval = Number((payload.d as { heartbeat_interval?: number } | undefined)?.heartbeat_interval) || 41_250;
        this.startHeartbeat(interval);
        this.identifyOrResume();
        break;
      }
      case 1:
        this.sendGateway({ op: 1, d: this.seq });
        break;
      case 11:
        this.heartbeatAcked = true;
        break;
      case 7:
        try { this.ws?.close(4000, "reconnect requested"); } catch {}
        break;
      case 9: {
        const resumable = Boolean(payload.d);
        if (!resumable) {
          this.sessionId = null;
          this.resumeGatewayUrl = null;
          this.seq = null;
        }
        try { this.ws?.close(4000, "invalid session"); } catch {}
        break;
      }
      case 0:
        this.handleDispatch(payload.t ?? "", payload.d);
        break;
    }
  }

  private indexGuild(guild: DiscordGuild) {
    const channelMap = new Map<string, DiscordChannel>();
    for (const ch of [...(guild.channels ?? []), ...(guild.threads ?? [])]) {
      const normalized: DiscordChannel = { ...ch, guild_id: ch.guild_id ?? guild.id };
      channelMap.set(normalized.id, normalized);
      this.channels.set(normalized.id, normalized);
    }
    this.guilds.set(guild.id, { id: guild.id, name: guild.name, channels: channelMap });
    this.events.onGuildsChange?.();
  }

  private upsertChannel(channel: DiscordChannel) {
    this.channels.set(channel.id, channel);
    if (channel.guild_id) {
      const guild = this.guilds.get(channel.guild_id);
      if (guild) guild.channels.set(channel.id, channel);
    }
    this.events.onGuildsChange?.();
  }

  private removeChannel(channel: DiscordChannel) {
    this.channels.delete(channel.id);
    if (channel.guild_id) this.guilds.get(channel.guild_id)?.channels.delete(channel.id);
    this.events.onGuildsChange?.();
  }

  private handleDispatch(type: string, data: unknown) {
    switch (type) {
      case "READY": {
        const ready = data as {
          user?: DiscordUser;
          session_id?: string;
          resume_gateway_url?: string;
          application?: { id?: string };
        };
        this.reconnectAttempt = 0;
        if (ready.user) this.botUser = ready.user;
        if (ready.session_id) this.sessionId = ready.session_id;
        if (ready.resume_gateway_url) this.resumeGatewayUrl = ready.resume_gateway_url;
        this.applicationId = ready.application?.id ?? ready.user?.id ?? null;
        this.setState("connected", null);
        if (this.botUser && this.applicationId) this.events.onReady?.(this.botUser, this.applicationId);
        break;
      }
      case "RESUMED":
        this.reconnectAttempt = 0;
        this.setState("connected", null);
        break;
      case "GUILD_CREATE":
        if (data && typeof data === "object") this.indexGuild(data as DiscordGuild);
        break;
      case "GUILD_UPDATE": {
        const g = data as DiscordGuild;
        const existing = this.guilds.get(g.id);
        if (existing) {
          existing.name = g.name;
          this.events.onGuildsChange?.();
        } else this.indexGuild(g);
        break;
      }
      case "GUILD_DELETE": {
        const g = data as { id?: string };
        if (g.id) {
          const existing = this.guilds.get(g.id);
          if (existing) {
            for (const chId of existing.channels.keys()) this.channels.delete(chId);
            this.guilds.delete(g.id);
            this.events.onGuildsChange?.();
          }
        }
        break;
      }
      case "CHANNEL_CREATE":
      case "CHANNEL_UPDATE":
      case "THREAD_CREATE":
      case "THREAD_UPDATE":
        if (data && typeof data === "object") this.upsertChannel(data as DiscordChannel);
        break;
      case "CHANNEL_DELETE":
      case "THREAD_DELETE":
        if (data && typeof data === "object") this.removeChannel(data as DiscordChannel);
        break;
      case "MESSAGE_CREATE":
        if (data && typeof data === "object") this.events.onMessage?.(data as DiscordMessage);
        break;
      case "INTERACTION_CREATE":
        if (data && typeof data === "object") this.events.onInteraction?.(data as DiscordInteraction);
        break;
    }
  }

  async rest<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    opts?: { readonly formData?: FormData; readonly retries?: number; readonly auth?: boolean },
  ): Promise<T> {
    const retries = opts?.retries ?? 4;
    const headers: Record<string, string> = {};
    if (opts?.auth !== false) headers["Authorization"] = `Bot ${this.token}`;
    if (body !== undefined && !opts?.formData) headers["Content-Type"] = "application/json";
    for (let attempt = 0; attempt <= retries; attempt++) {
      const response = await fetch(`${this.apiBase}${path}`, {
        method,
        headers,
        body: opts?.formData ?? (body !== undefined ? JSON.stringify(body) : undefined),
        signal: AbortSignal.timeout(30_000),
      });
      if (response.status === 429 && attempt < retries) {
        let waitMs = 1_000;
        try {
          const parsed = (await response.json()) as { retry_after?: number };
          if (typeof parsed.retry_after === "number" && Number.isFinite(parsed.retry_after)) {
            waitMs = Math.max(200, Math.ceil(parsed.retry_after * 1_000) + 150);
          }
        } catch {}
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        continue;
      }
      if (response.status === 204) return undefined as T;
      const text = await response.text();
      if (!response.ok) throw new Error(`Discord ${method} ${path} failed (HTTP ${response.status}): ${text.slice(0, 240)}`);
      if (!text) return undefined as T;
      try { return JSON.parse(text) as T; } catch { return text as unknown as T; }
    }
    throw new Error(`Discord ${method} ${path} rate-limited after ${retries} retries`);
  }

  sendMessage(channelId: string, payload: Record<string, unknown>): Promise<DiscordMessage> {
    return this.rest<DiscordMessage>("POST", `/channels/${channelId}/messages`, payload);
  }

  sendMessageWithFiles(channelId: string, payload: Record<string, unknown>, filePaths: readonly string[]): Promise<DiscordMessage> {
    const form = new FormData();
    form.append("payload_json", JSON.stringify(payload));
    filePaths.forEach((filePath, index) => {
      form.append(`files[${index}]`, new Blob([readFileSync(filePath)]), basename(filePath));
    });
    return this.rest<DiscordMessage>("POST", `/channels/${channelId}/messages`, undefined, { formData: form });
  }

  editMessage(channelId: string, messageId: string, payload: Record<string, unknown>): Promise<DiscordMessage> {
    return this.rest<DiscordMessage>("PATCH", `/channels/${channelId}/messages/${messageId}`, payload);
  }

  getMessages(channelId: string, limit = 20, before?: string): Promise<DiscordMessage[]> {
    const qs = new URLSearchParams({ limit: String(Math.min(100, Math.max(1, limit))) });
    if (before) qs.set("before", before);
    return this.rest<DiscordMessage[]>("GET", `/channels/${channelId}/messages?${qs.toString()}`);
  }

  async addReaction(channelId: string, messageId: string, emoji: string): Promise<void> {
    await this.rest("PUT", `/channels/${channelId}/messages/${messageId}/reactions/${encodeDiscordEmoji(emoji)}/@me`);
  }

  async triggerTyping(channelId: string): Promise<void> {
    await this.rest("POST", `/channels/${channelId}/typing`, {});
  }

  async createDmChannel(userId: string): Promise<string> {
    const channel = await this.rest<{ id: string }>("POST", "/users/@me/channels", { recipient_id: userId });
    return channel.id;
  }

  async respondInteraction(interactionId: string, interactionToken: string, payload: Record<string, unknown>): Promise<void> {
    await this.rest("POST", `/interactions/${interactionId}/${interactionToken}/callback`, payload, { auth: false });
  }

  async registerCommands(applicationId: string, commands: readonly Record<string, unknown>[]): Promise<void> {
    await this.rest("PUT", `/applications/${applicationId}/commands`, commands);
  }
}
