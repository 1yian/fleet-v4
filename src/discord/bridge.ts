import { extname } from "node:path";
import type { Attachment } from "../attachments.ts";
import { cardLabel } from "../board/cardIds.ts";
import type { Card, LiveBusEvent } from "../board/types.ts";
import { isBackgroundMessage } from "../harness/chatTranscript.ts";
import type { ChatMessage, FleetRuntime, LiveStreamState } from "../harness/runtime.ts";
import { saveAttachment } from "../server/attachments.ts";
import { buildInviteUrl, DiscordGateway } from "./gateway.ts";
import {
  buildCardReplyModal,
  chunkDiscordText,
  extractCardUi,
  formatAssistantMessageForDiscord,
  renderCardForDiscord,
} from "./openui.ts";
import { DiscordStore } from "./store.ts";
import {
  DiscordChannelModeSchema,
  DiscordConfigSchema,
  SNOWFLAKE_RE,
  type DiscordAttachment,
  type DiscordChannelMode,
  type DiscordConfig,
  type DiscordInteraction,
  type DiscordInteractionOption,
  type DiscordMessage,
  type DiscordModalComponent,
  type DiscordOrigin,
  type DiscordStatus,
} from "./types.ts";

const AUDIO_EXT_MIME: Record<string, string> = {
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".opus": "audio/ogg",
  ".webm": "audio/webm",
  ".m4a": "audio/mp4",
  ".mp4": "audio/mp4",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".flac": "audio/flac",
};

const MAX_INBOUND_DOWNLOAD_BYTES = 25 * 1024 * 1024;
const TYPING_REFRESH_MS = 8_000;

const SLASH_COMMANDS = [{
  name: "fleet",
  description: "Configure the Fleet Discord bridge for this channel",
  options: [
    {
      name: "status",
      description: "Show Discord bridge and Fleet status",
      type: 1,
    },
    {
      name: "mode",
      description: "Set how First Mate listens in this channel",
      type: 1,
      options: [{
        name: "trigger",
        description: "Trigger mode for this channel",
        type: 3,
        required: true,
        choices: [
          { name: "Mention only (default)", value: "mention" },
          { name: "Always listen (First Mate decides reply / react / silent)", value: "always" },
          { name: "Off (ignore this channel)", value: "off" },
        ],
      }],
    },
    {
      name: "inbox",
      description: "Choose where Fleet posts Inbox decision cards",
      type: 1,
      options: [{
        name: "target",
        description: "Inbox destination",
        type: 3,
        required: true,
        choices: [
          { name: "This channel", value: "here" },
          { name: "Captain DM", value: "dm" },
          { name: "Off", value: "off" },
        ],
      }],
    },
    {
      name: "context",
      description: "Set how many recent messages to include as context in this channel",
      type: 1,
      options: [{
        name: "messages",
        description: "Number of recent messages (0-100)",
        type: 4,
        required: true,
        min_value: 0,
        max_value: 100,
      }],
    },
  ],
}] as const;

export interface DiscordBridgeOptions {
  readonly apiBase?: string;
  readonly gatewayUrl?: string;
}

function displayAuthor(msg: DiscordMessage): string {
  return msg.member?.nick?.trim() || msg.author.global_name?.trim() || msg.author.username || msg.author.id;
}

function isVoiceOrAudio(msg: DiscordMessage, att: DiscordAttachment): string | null {
  const ct = att.content_type?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (ct.startsWith("audio/")) return ct;
  const ext = extname(att.filename || "").toLowerCase();
  if (Object.hasOwn(AUDIO_EXT_MIME, ext) && (ext !== ".webm" && ext !== ".mp4" || att.waveform !== undefined || Boolean(msg.flags && (msg.flags & 8192)))) {
    return AUDIO_EXT_MIME[ext]!;
  }
  if ((msg.flags && (msg.flags & 8192)) || att.waveform !== undefined) return "audio/ogg";
  return null;
}

function extractModalValues(components: readonly DiscordModalComponent[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (items: readonly DiscordModalComponent[] | undefined) => {
    for (const item of items ?? []) {
      if (item.custom_id && typeof item.value === "string") out[item.custom_id] = item.value;
      if (item.component) walk([item.component]);
      if (item.components) walk(item.components);
    }
  };
  walk(components);
  return out;
}

function snoozeDuration(choice: string): { until: number | null; reason: string } {
  if (choice === "1h") return { until: Date.now() + 3_600_000, reason: "Deferred 1 hour" };
  if (choice === "3h") return { until: Date.now() + 3 * 3_600_000, reason: "Deferred 3 hours" };
  if (choice === "tomorrow") {
    const t = new Date();
    t.setDate(t.getDate() + 1);
    t.setHours(9, 0, 0, 0);
    return { until: Math.max(Date.now() + 3_600_000, t.getTime()), reason: "Deferred until tomorrow 9am" };
  }
  if (choice === "week") return { until: Date.now() + 7 * 86_400_000, reason: "Deferred 1 week" };
  return { until: null, reason: "Parked indefinitely" };
}

function flagValue(args: readonly string[], name: string): string | undefined {
  const prefix = `${name}=`;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === name) return args[i + 1];
    if (arg.startsWith(prefix)) return arg.slice(prefix.length);
  }
  return undefined;
}

function randomClientId(): string {
  return Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) => n.toString(16).padStart(8, "0")).join("");
}

export class DiscordBridge {
  private readonly store: DiscordStore;
  private readonly opts: DiscordBridgeOptions;
  private gateway: DiscordGateway | null = null;
  private unsubBus?: () => void;
  private stopped = false;
  private lastError: string | null = null;
  private readonly typingTimers = new Map<string, ReturnType<typeof setInterval>>();
  private readonly cardSyncChains = new Map<string, Promise<void>>();
  private readonly outboundChain = { tail: Promise.resolve() };

  constructor(private readonly runtime: FleetRuntime, opts?: DiscordBridgeOptions) {
    this.store = new DiscordStore(runtime.configStore.fleetHome);
    this.opts = opts ?? {};
  }

  private cfg = (): DiscordConfig => this.runtime.configStore.get().discord;
  private fleetBaseUrl = (): string | null => {
    const server = this.runtime.diagnostics.getLastServerUrls();
    return server.tailscaleUrl ?? server.localUrl;
  };

  isDiscordClientId(clientId: string | undefined): boolean {
    return Boolean(clientId && this.store.hasOrigin(clientId));
  }

  status(): DiscordStatus {
    const config = this.cfg();
    const token = this.runtime.secretStore.getDiscordToken();
    const configured = Boolean(token);
    const bot = this.gateway?.getBotUser() ?? null;
    const appId = this.gateway?.getApplicationId() ?? bot?.id ?? null;
    const gwState = this.gateway?.getState() ?? "stopped";
    const state: DiscordStatus["state"] = !configured
      ? "unconfigured"
      : !config.enabled
        ? "disabled"
        : gwState === "connected"
          ? "connected"
          : gwState === "connecting"
            ? "connecting"
            : "error";
    return {
      configured,
      enabled: config.enabled,
      connected: state === "connected",
      state,
      botUser: bot ? { id: bot.id, username: bot.username } : null,
      inviteUrl: appId ? buildInviteUrl(appId) : null,
      lastError: this.gateway?.getLastError() ?? this.lastError,
      guilds: this.gateway?.getGuildSummaries() ?? [],
      config,
    };
  }

  private publishStatus() {
    this.runtime.bus.publish("config.updated", { kind: "discord" });
  }

  async start(): Promise<void> {
    this.stopped = false;
    if (!this.unsubBus) {
      this.unsubBus = this.runtime.bus.subscribe((event) => this.onBusEvent(event));
    }
    await this.syncConnection();
  }

  async reconnect(): Promise<DiscordStatus> {
    this.disconnectGateway();
    await this.syncConnection();
    this.publishStatus();
    return this.status();
  }

  private disconnectGateway() {
    this.stopAllTyping();
    if (this.gateway) {
      const gw = this.gateway;
      this.gateway = null;
      gw.stop();
    }
  }

  private async syncConnection(): Promise<void> {
    if (this.stopped) return;
    const cfg = this.cfg();
    const token = this.runtime.secretStore.getDiscordToken();
    if (!cfg.enabled || !token) {
      this.disconnectGateway();
      this.lastError = null;
      return;
    }
    if (this.gateway) return;
    this.lastError = null;
    const gw = new DiscordGateway({
      token,
      apiBase: this.opts.apiBase,
      gatewayUrl: this.opts.gatewayUrl,
      events: {
        onStateChange: (_state, error) => {
          if (this.gateway !== gw) return;
          this.lastError = error;
          this.publishStatus();
        },
        onGuildsChange: () => {
          if (this.gateway !== gw) return;
          this.publishStatus();
        },
        onReady: (_botUser, applicationId) => {
          if (this.gateway !== gw) return;
          void gw.registerCommands(applicationId, SLASH_COMMANDS).catch(() => {});
          this.publishStatus();
        },
        onMessage: (message) => {
          if (this.gateway !== gw) return;
          void this.handleMessageCreate(message).catch(() => {});
        },
        onInteraction: (interaction) => {
          if (this.gateway !== gw) return;
          void this.handleInteraction(interaction).catch(() => {});
        },
      },
    });
    this.gateway = gw;
    await gw.start();
  }

  stop() {
    this.stopped = true;
    this.unsubBus?.();
    this.unsubBus = undefined;
    this.disconnectGateway();
    this.store.close();
  }

  async updateConfig(patch: Partial<DiscordConfig>): Promise<DiscordStatus> {
    const definedPatch = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
    const merged = DiscordConfigSchema.parse({ ...this.cfg(), ...definedPatch });
    this.runtime.configStore.update({ discord: merged });
    const shouldConnect = merged.enabled && Boolean(this.runtime.secretStore.getDiscordToken());
    if (!shouldConnect) this.disconnectGateway();
    else if (!this.gateway) await this.syncConnection();
    this.publishStatus();
    return this.status();
  }

  async setToken(rawToken: string): Promise<DiscordStatus> {
    const clean = rawToken.trim();
    this.runtime.secretStore.setDiscordToken(clean || undefined);
    this.disconnectGateway();
    if (clean && !this.cfg().enabled) {
      this.runtime.configStore.update({ discord: { ...this.cfg(), enabled: true } });
    }
    await this.syncConnection();
    this.publishStatus();
    return this.status();
  }

  private startTyping(channelId: string) {
    if (!this.gateway || this.typingTimers.has(channelId)) return;
    void this.gateway.triggerTyping(channelId).catch(() => {});
    const timer = setInterval(() => {
      void this.gateway?.triggerTyping(channelId).catch(() => {});
    }, TYPING_REFRESH_MS);
    this.typingTimers.set(channelId, timer);
  }

  private stopTyping(channelId: string) {
    const timer = this.typingTimers.get(channelId);
    if (timer) {
      clearInterval(timer);
      this.typingTimers.delete(channelId);
    }
  }

  private stopAllTyping() {
    for (const timer of this.typingTimers.values()) clearInterval(timer);
    this.typingTimers.clear();
  }

  private resolveChannelPolicy(channelId: string, guildId?: string): { mode: DiscordChannelMode | "dm"; contextMessages: number } {
    const cfg = this.cfg();
    if (!guildId) return { mode: "dm", contextMessages: 0 };
    const direct = cfg.channels[channelId];
    const parentId = this.gateway?.getChannel(channelId)?.parent_id ?? undefined;
    const parent = parentId ? cfg.channels[parentId] : undefined;
    const override = direct ?? parent;
    return {
      mode: override?.mode ?? cfg.defaultMode,
      contextMessages: override?.contextMessages ?? cfg.contextMessages,
    };
  }

  private async resolveCaptainDmChannel(): Promise<string | null> {
    const captainId = this.cfg().captainUserId;
    if (!captainId || !this.gateway) return null;
    const cached = this.store.getDmChannel(captainId);
    if (cached) return cached;
    try {
      const dmChannelId = await this.gateway.createDmChannel(captainId);
      this.store.saveDmChannel(captainId, dmChannelId);
      return dmChannelId;
    } catch {
      return null;
    }
  }

  private async resolveInboxChannel(): Promise<string | null> {
    const cfg = this.cfg();
    if (cfg.inboxTarget === "off") return null;
    if (cfg.inboxTarget === "channel" && cfg.inboxChannelId) return cfg.inboxChannelId;
    return this.resolveCaptainDmChannel();
  }

  private async resolveProactiveChannel(): Promise<string | null> {
    const cfg = this.cfg();
    if (cfg.homeChannelId) return cfg.homeChannelId;
    if (cfg.inboxTarget === "channel" && cfg.inboxChannelId) return cfg.inboxChannelId;
    return this.resolveCaptainDmChannel();
  }

  private async downloadAndIngest(msg: DiscordMessage): Promise<{ text: string; attachments: Attachment[] }> {
    let text = (msg.content ?? "").trim();
    const rawAttachments: DiscordAttachment[] = [...(msg.attachments ?? [])];
    for (const snap of msg.message_snapshots ?? []) {
      const sm = snap.message;
      if (!sm) continue;
      if (sm.content?.trim()) text = [text, sm.content.trim()].filter(Boolean).join("\n");
      if (sm.attachments?.length) rawAttachments.push(...sm.attachments);
    }

    const botId = this.gateway?.getBotUser()?.id;
    if (botId) {
      text = text.replace(new RegExp(`^<@!?${botId}>\\s*`, "u"), "").trim();
    }

    const transcripts: string[] = [];
    const attachments: Attachment[] = [];
    const notes: string[] = [];

    for (const att of rawAttachments) {
      if (!att.url || att.size > MAX_INBOUND_DOWNLOAD_BYTES) continue;
      let rawBuf: ArrayBuffer;
      let bytes: Uint8Array;
      let fetchedType = att.content_type ?? "";
      try {
        const res = await fetch(att.url, { signal: AbortSignal.timeout(30_000) });
        if (!res.ok) continue;
        fetchedType = fetchedType || res.headers.get("content-type") || "";
        rawBuf = await res.arrayBuffer();
        bytes = new Uint8Array(rawBuf);
      } catch {
        continue;
      }

      const audioMime = isVoiceOrAudio(msg, att);
      if (audioMime) {
        try {
          const result = await this.runtime.voice.transcribeAudio(new Blob([rawBuf], { type: audioMime }), audioMime);
          if (result.text.trim()) transcripts.push(result.text.trim());
        } catch (err) {
          const saved = await saveAttachment(att.filename || "voice-message.ogg", bytes, audioMime).catch(() => null);
          if (saved) attachments.push(saved);
          notes.push(`[Voice message could not be transcribed: ${err instanceof Error ? err.message : String(err)}]`);
        }
        continue;
      }

      const saved = await saveAttachment(att.filename || "attachment", bytes, fetchedType).catch(() => null);
      if (saved) attachments.push(saved);
    }

    const combinedText = [text, ...transcripts, ...notes].filter(Boolean).join("\n").trim();
    return { text: combinedText, attachments };
  }

  private async buildChannelContext(msg: DiscordMessage, limit: number): Promise<string> {
    if (!this.gateway || !msg.guild_id || limit <= 0) return "";
    let history: DiscordMessage[];
    try {
      history = await this.gateway.getMessages(msg.channel_id, limit, msg.id);
    } catch {
      return "";
    }
    if (!Array.isArray(history) || history.length === 0) return "";
    const lines = [...history]
      .reverse()
      .map((item) => {
        const who = displayAuthor(item);
        const body = (item.content ?? "").replace(/\s+/gu, " ").trim().slice(0, 300);
        const files = (item.attachments ?? []).map((a) => a.filename).filter(Boolean);
        const suffix = files.length ? ` [attachments: ${files.join(", ")}]` : "";
        return `- ${who} (id=${item.id}): ${body || "(no text)"}${suffix}`;
      });
    return `Recent Discord channel context (read-only background; oldest first):\n${lines.join("\n")}`;
  }

  private async handleMessageCreate(msg: DiscordMessage): Promise<void> {
    const gw = this.gateway;
    if (!gw || this.stopped) return;
    const botId = gw.getBotUser()?.id;
    if (!botId || msg.author.bot || msg.author.id === botId) return;

    const cfg = this.cfg();
    if (!cfg.captainUserId || msg.author.id !== cfg.captainUserId) return;

    if (!msg.guild_id) this.store.saveDmChannel(cfg.captainUserId, msg.channel_id);

    const refId = msg.message_reference?.message_id;
    const mirroredCard = refId ? this.store.findCardByMessageId(refId) : null;
    if (mirroredCard) {
      const card = this.runtime.cards.get(mirroredCard.cardId);
      if (card && card.state === "held" && card.holder === "captain" && card.cardUi?.promptId === mirroredCard.promptId && !card.cardUi?.browserHandoff) {
        const { text, attachments } = await this.downloadAndIngest(msg);
        if (text || attachments.length) {
          try {
            this.runtime.resolveCaptainCard(card.id, {
              promptId: mirroredCard.promptId,
              reply: text,
              attachments: attachments.map((a) => a.id),
              mode: "resolve",
            });
          } catch (err) {
            const note = this.runtime.scrubber.scrubText(err instanceof Error ? err.message : String(err));
            await gw.sendMessage(msg.channel_id, {
              content: note,
              message_reference: { message_id: msg.id, fail_if_not_exists: false },
            }).catch(() => {});
          }
          return;
        }
      }
    }

    const policy = this.resolveChannelPolicy(msg.channel_id, msg.guild_id);
    if (policy.mode === "off") return;

    const isMention = Boolean(
      msg.mentions?.some((u) => u.id === botId)
      || new RegExp(`<@!?${botId}>`, "u").test(msg.content ?? "")
      || msg.referenced_message?.author?.id === botId,
    );
    if (policy.mode === "mention" && !isMention) return;

    const { text, attachments } = await this.downloadAndIngest(msg);
    if (!text && attachments.length === 0) return;

    const contextBlock = await this.buildChannelContext(msg, policy.contextMessages);
    const channelMeta = gw.getChannel(msg.channel_id);
    const guildName = msg.guild_id ? gw.getGuildName(msg.guild_id) ?? msg.guild_id : null;
    const location = msg.guild_id ? `#${channelMeta?.name ?? msg.channel_id} (${guildName})` : "DM";
    const ambientHint = policy.mode === "always" && !isMention
      ? " Respond naturally like a human teammate: reply with text, react with an emoji via `fleet discord react` and call `yield()`, or call `yield()` silently if nothing is needed."
      : " You can reply normally, or react via `fleet discord react` (and call `yield()` if only a reaction is needed).";
    const replyQuote = msg.referenced_message?.content?.trim()
      ? `Replying to ${displayAuthor(msg.referenced_message)}: "${msg.referenced_message.content.trim().slice(0, 240)}"`
      : "";
    const promptPrefix = [
      `[Discord ${location} | channel=${msg.channel_id} message=${msg.id}]${ambientHint}`,
      replyQuote,
      contextBlock,
    ].filter(Boolean).join("\n\n");

    const clientId = randomClientId();
    const origin: DiscordOrigin = {
      channelId: msg.channel_id,
      messageId: msg.id,
      guildId: msg.guild_id ?? null,
      mode: policy.mode,
      isMention,
    };
    this.store.saveOrigin(clientId, origin);

    if (policy.mode === "dm" || isMention) this.startTyping(msg.channel_id);

    try {
      const sent = await this.runtime.sendChatMessage("firstmate", text || "(attachment)", "followUp", attachments, clientId, {
        promptPrefix,
      });
      if (sent.role !== "user") this.stopTyping(msg.channel_id);
    } catch {
      this.stopTyping(msg.channel_id);
    }
  }

  private async handleInteraction(interaction: DiscordInteraction): Promise<void> {
    const gw = this.gateway;
    if (!gw || this.stopped) return;
    const userId = interaction.member?.user?.id ?? interaction.user?.id;
    const cfg = this.cfg();
    const ephemeral = (content: string, extra?: Record<string, unknown>) =>
      gw.respondInteraction(interaction.id, interaction.token, { type: 4, data: { content, flags: 64, ...extra } });

    if (!cfg.captainUserId || userId !== cfg.captainUserId) {
      await ephemeral("Only the Fleet captain can use this control.").catch(() => {});
      return;
    }

    try {
      if (interaction.type === 2 && interaction.data?.name === "fleet") {
        await this.handleSlashCommand(interaction, ephemeral);
        return;
      }
      if (interaction.type === 3 && interaction.data?.custom_id) {
        await this.handleComponentInteraction(interaction, interaction.data.custom_id, ephemeral);
        return;
      }
      if (interaction.type === 5 && interaction.data?.custom_id) {
        await this.handleModalSubmit(interaction, interaction.data.custom_id, ephemeral);
        return;
      }
    } catch (err) {
      await ephemeral(this.runtime.scrubber.scrubText(err instanceof Error ? err.message : String(err))).catch(() => {});
    }
  }

  private async handleSlashCommand(
    interaction: DiscordInteraction,
    ephemeral: (content: string, extra?: Record<string, unknown>) => Promise<void>,
  ): Promise<void> {
    const sub: DiscordInteractionOption | undefined = interaction.data?.options?.[0];
    const channelId = interaction.channel_id;
    const cfg = this.cfg();

    if (!sub || sub.name === "status") {
      const policy = channelId ? this.resolveChannelPolicy(channelId, interaction.guild_id) : { mode: cfg.defaultMode, contextMessages: cfg.contextMessages };
      const pulse = this.runtime.cards.getPulse();
      await ephemeral(
        `Fleet Discord bridge connected.\n- This channel: mode=\`${policy.mode}\`, context=\`${policy.contextMessages}\` msgs\n- Inbox target: \`${cfg.inboxTarget}\`${cfg.inboxTarget === "channel" && cfg.inboxChannelId ? ` (<#${cfg.inboxChannelId}>)` : ""}\n- Fleet pulse: ${pulse.needsYou} in Inbox, ${pulse.working} working, ${pulse.queued} queued`,
      );
      return;
    }

    if (sub.name === "mode" && channelId) {
      const trigger = String(sub.options?.find((o) => o.name === "trigger")?.value ?? "");
      const parsed = DiscordChannelModeSchema.safeParse(trigger);
      if (!parsed.success) { await ephemeral("Invalid mode."); return; }
      const channels = { ...cfg.channels, [channelId]: { ...cfg.channels[channelId], mode: parsed.data } };
      await this.updateConfig({ channels });
      await ephemeral(`Updated this channel to \`${parsed.data}\` mode.`);
      return;
    }

    if (sub.name === "inbox") {
      const target = String(sub.options?.find((o) => o.name === "target")?.value ?? "");
      if (target === "here" && channelId) {
        await this.updateConfig({ inboxTarget: "channel", inboxChannelId: channelId });
        await ephemeral(`Fleet Inbox decision cards will now be posted in <#${channelId}>.`);
      } else if (target === "dm") {
        await this.updateConfig({ inboxTarget: "dm" });
        await ephemeral("Fleet Inbox decision cards will now be sent via DM.");
      } else if (target === "off") {
        await this.updateConfig({ inboxTarget: "off" });
        await ephemeral("Disabled Discord mirroring of Inbox decision cards.");
      } else {
        await ephemeral("Invalid inbox target.");
      }
      return;
    }

    if (sub.name === "context" && channelId) {
      const count = Number(sub.options?.find((o) => o.name === "messages")?.value);
      if (!Number.isInteger(count) || count < 0 || count > 100) { await ephemeral("Choose a count between 0 and 100."); return; }
      const current = cfg.channels[channelId];
      const channels = { ...cfg.channels, [channelId]: { mode: current?.mode ?? cfg.defaultMode, contextMessages: count } };
      await this.updateConfig({ channels });
      await ephemeral(`Updated context window for this channel to ${count} message(s).`);
      return;
    }

    await ephemeral("Unknown /fleet command.");
  }

  private async handleComponentInteraction(
    interaction: DiscordInteraction,
    customId: string,
    ephemeral: (content: string, extra?: Record<string, unknown>) => Promise<void>,
  ): Promise<void> {
    const gw = this.gateway!;
    const parts = customId.split(":");
    if (parts[0] !== "fleet") return;
    const action = parts[1];

    if (action === "sel") {
      const cardId = parts[2]!, promptId = parts[3]!, stateVar = parts.slice(4).join(":");
      const value = interaction.data?.values?.[0];
      if (!cardId || !promptId || !stateVar || value === undefined) { await ephemeral("Invalid selection."); return; }
      const updated = this.runtime.updateCardUiState(cardId, { [stateVar]: value }, promptId);
      if (!updated) { await ephemeral("Card not found."); return; }
      const rendered = renderCardForDiscord(updated, this.fleetBaseUrl());
      await gw.respondInteraction(interaction.id, interaction.token, { type: 7, data: rendered });
      return;
    }

    if (action === "btn") {
      const cardId = parts[2]!, promptId = parts[3]!, btnIndex = Number(parts[4]);
      const card = cardId ? this.runtime.cards.get(cardId) : undefined;
      if (!card) { await ephemeral("Card not found."); return; }
      const btn = extractCardUi(card).buttons[btnIndex];
      if (!btn) { await ephemeral("That button is no longer active."); return; }
      const result = this.runtime.resolveCaptainCard(cardId, {
        promptId,
        reply: btn.message,
        context: btn.context,
        uiState: card.cardUi?.uiState ?? {},
        mode: "resolve",
      });
      const updated = result?.card ?? this.runtime.cards.get(cardId) ?? card;
      const rendered = renderCardForDiscord(
        updated,
        this.fleetBaseUrl(),
        result?.outcome === "reply" ? undefined : { resolvedNote: `Submitted: ${btn.label}` },
      );
      await gw.respondInteraction(interaction.id, interaction.token, { type: 7, data: rendered });
      return;
    }

    if (action === "reply") {
      const cardId = parts[2]!, promptId = parts[3]!;
      const card = cardId ? this.runtime.cards.get(cardId) : undefined;
      if (!card || card.state !== "held" || card.holder !== "captain" || card.cardUi?.promptId !== promptId) {
        await ephemeral("This card is no longer awaiting a decision.");
        return;
      }
      await gw.respondInteraction(interaction.id, interaction.token, { type: 9, data: buildCardReplyModal(card) });
      return;
    }

    if (action === "snooze") {
      const cardId = parts[2]!;
      await ephemeral(`Snooze ${cardLabel(cardId)} until:`, {
        components: [{
          type: 1,
          components: [{
            type: 3,
            custom_id: `fleet:snooze_pick:${cardId}`,
            placeholder: "Choose snooze duration...",
            options: [
              { label: "In 1 hour", value: "1h" },
              { label: "Later today (+3h)", value: "3h" },
              { label: "Tomorrow 9am", value: "tomorrow" },
              { label: "Next week", value: "week" },
              { label: "Park (no timer)", value: "park" },
            ],
          }],
        }],
      });
      return;
    }

    if (action === "snooze_pick") {
      const cardId = parts[2]!, choice = interaction.data?.values?.[0] ?? "1h";
      const { until, reason } = snoozeDuration(choice);
      const updated = this.runtime.cards.snooze(cardId, until, reason);
      if (!updated) { await ephemeral("Card not found."); return; }
      await gw.respondInteraction(interaction.id, interaction.token, {
        type: 7,
        data: { content: `Snoozed ${cardLabel(cardId)} (${reason}).`, components: [] },
      });
      return;
    }

    if (action === "unsnooze") {
      const cardId = parts[2]!;
      const updated = this.runtime.cards.unsnooze(cardId);
      if (!updated) { await ephemeral("Card not found."); return; }
      const rendered = renderCardForDiscord(updated, this.fleetBaseUrl());
      await gw.respondInteraction(interaction.id, interaction.token, { type: 7, data: rendered });
      return;
    }
  }

  private async handleModalSubmit(
    interaction: DiscordInteraction,
    customId: string,
    ephemeral: (content: string, extra?: Record<string, unknown>) => Promise<void>,
  ): Promise<void> {
    const parts = customId.split(":");
    if (parts[0] !== "fleet" || parts[1] !== "modal") return;
    const cardId = parts[2]!, promptId = parts[3]!;
    const card = cardId ? this.runtime.cards.get(cardId) : undefined;
    if (!card) { await ephemeral("Card not found."); return; }
    const values = extractModalValues(interaction.data?.components);
    const uiPatch: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(values)) {
      if (key.startsWith("state:")) uiPatch[key.slice("state:".length)] = val;
    }
    const reply = (values["reply"] ?? "").trim();
    this.runtime.resolveCaptainCard(cardId, {
      promptId,
      reply,
      uiState: { ...(card.cardUi?.uiState ?? {}), ...uiPatch },
      mode: "resolve",
    });
    await ephemeral(`Sent your reply for ${cardLabel(cardId)}.`);
  }

  private onBusEvent(event: LiveBusEvent) {
    if (this.stopped || !this.gateway) return;
    if (event.type === "chat.stream") {
      const stream = event.data["stream"] as LiveStreamState | undefined;
      if (!stream || stream.mateId !== "firstmate") return;
      if (!stream.busy) {
        this.stopAllTyping();
        return;
      }
      if (stream.input && stream.partialText.trim()) {
        const origin = this.store.getOrigin(stream.input);
        if (origin) this.startTyping(origin.channelId);
      }
      return;
    }
    if (event.type === "chat.message") {
      const mateId = event.data["mateId"];
      const message = event.data["message"] as ChatMessage | undefined;
      if (mateId !== "firstmate" || !message) return;
      if (message.role === "system") {
        const key = message.clientId ?? message.replyTo;
        const origin = key ? this.store.getOrigin(key) : null;
        if (origin) this.stopTyping(origin.channelId);
        return;
      }
      this.enqueueOutbound(() => this.handleOutboundChat(message));
      return;
    }
    if (
      event.type === "card.created"
      || event.type === "card.held"
      || event.type === "card.updated"
      || event.type === "card.snoozed"
      || event.type === "card.unsnoozed"
      || event.type === "card.done"
      || event.type === "card.canceled"
    ) {
      const cardId = typeof event.data["cardId"] === "string" ? event.data["cardId"] : (event.data["card"] as Card | undefined)?.id;
      if (cardId) this.scheduleCardSync(cardId);
    }
  }

  private enqueueOutbound(task: () => Promise<void>) {
    this.outboundChain.tail = this.outboundChain.tail.then(task).catch(() => {});
  }

  private async handleOutboundChat(msg: ChatMessage): Promise<void> {
    const gw = this.gateway;
    if (!gw || this.stopped) return;
    if (msg.role !== "assistant" || isBackgroundMessage(msg)) return;
    if (this.store.isDelivered(msg.id)) return;

    const origin = msg.replyTo ? this.store.getOrigin(msg.replyTo) : null;
    if (origin) this.stopTyping(origin.channelId);

    let targetChannelId: string | null = null;
    let replyMessageId: string | undefined;

    if (origin) {
      targetChannelId = origin.channelId;
      if (origin.guildId) replyMessageId = origin.messageId;
    } else {
      const mode = this.cfg().webMirror;
      if (mode === "discord_only") return;
      const isProactive = !msg.replyTo;
      if (mode === "proactive_only" && !isProactive) return;
      targetChannelId = await this.resolveProactiveChannel();
    }
    if (!targetChannelId) return;

    const { text, files } = formatAssistantMessageForDiscord(msg, this.runtime.configStore.fleetHome);
    const scrubbed = this.runtime.scrubber.scrubText(text).trim();
    if (!scrubbed && files.length === 0) return;

    if (!this.store.markDelivered(msg.id)) return;

    const chunks = scrubbed ? chunkDiscordText(scrubbed) : [];
    const baseRef = replyMessageId ? { message_reference: { message_id: replyMessageId, fail_if_not_exists: false } } : {};

    if (files.length > 0) {
      const firstText = chunks.shift() ?? "";
      await gw.sendMessageWithFiles(targetChannelId, { ...(firstText ? { content: firstText } : {}), ...baseRef }, files);
      for (const part of chunks) {
        await gw.sendMessage(targetChannelId, { content: part });
      }
      return;
    }

    for (let i = 0; i < chunks.length; i++) {
      await gw.sendMessage(targetChannelId, { content: chunks[i]!, ...(i === 0 ? baseRef : {}) });
    }
  }

  private scheduleCardSync(cardId: string) {
    const prev = this.cardSyncChains.get(cardId) ?? Promise.resolve();
    const next = prev.then(() => this.syncCardMirror(cardId)).catch(() => {});
    this.cardSyncChains.set(cardId, next);
    void next.finally(() => {
      if (this.cardSyncChains.get(cardId) === next) this.cardSyncChains.delete(cardId);
    });
  }

  private async syncCardMirror(cardId: string): Promise<void> {
    const gw = this.gateway;
    if (!gw || this.stopped) return;
    const card = this.runtime.cards.get(cardId);
    if (!card) return;
    const fleetUrl = this.fleetBaseUrl();
    const isCaptainHeld = card.state === "held" && card.holder === "captain";
    const promptId = card.cardUi?.promptId ?? "none";

    if (isCaptainHeld) {
      const existing = this.store.getCardMirror(card.id, promptId);
      const rendered = renderCardForDiscord(card, fleetUrl);
      if (existing) {
        await gw.editMessage(existing.channelId, existing.messageId, rendered).catch(() => {});
        return;
      }
      const targetChannel = await this.resolveInboxChannel();
      if (!targetChannel) return;
      for (const older of this.store.listCardMirrors(card.id)) {
        const archived = renderCardForDiscord(card, fleetUrl, { resolvedNote: "Superseded by newer prompt" });
        await gw.editMessage(older.channelId, older.messageId, archived).catch(() => {});
      }
      const posted = await gw.sendMessage(targetChannel, rendered);
      this.store.saveCardMirror({ cardId: card.id, promptId, channelId: targetChannel, messageId: posted.id });
      return;
    }

    const mirrors = this.store.listCardMirrors(card.id);
    if (!mirrors.length) return;
    const rendered = renderCardForDiscord(card, fleetUrl);
    for (const mirror of mirrors) {
      await gw.editMessage(mirror.channelId, mirror.messageId, rendered).catch(() => {});
    }
  }

  async execCli(args: readonly string[]): Promise<{ ok: boolean; data?: Record<string, unknown>; error?: string }> {
    const gw = this.gateway;
    const sub = args[0] ?? "status";
    if (sub === "status") {
      return { ok: true, data: this.status() as unknown as Record<string, unknown> };
    }
    if (!gw || gw.getState() !== "connected") {
      return { ok: false, error: "Discord bridge is not connected. Configure and enable it in Settings > Discord." };
    }
    if (sub === "channels") {
      const captainId = this.cfg().captainUserId;
      const dmChannelId = captainId ? this.store.getDmChannel(captainId) : null;
      return { ok: true, data: { guilds: gw.getGuildSummaries(), captainDmChannelId: dmChannelId } };
    }
    try {
      if (sub === "history") {
        const channelId = args[1];
        if (!channelId || !SNOWFLAKE_RE.test(channelId)) return { ok: false, error: "Provide a valid Discord channel ID." };
        const rawLimit = flagValue(args.slice(2), "--limit");
        const limit = rawLimit !== undefined ? Math.min(50, Math.max(1, Number(rawLimit) || 20)) : 20;
        const messages = await gw.getMessages(channelId, limit);
        return {
          ok: true,
          data: {
            channelId,
            messages: [...messages].reverse().map((m) => ({
              id: m.id,
              author: displayAuthor(m),
              bot: Boolean(m.author.bot),
              timestamp: m.timestamp,
              content: this.runtime.scrubber.scrubText(m.content ?? ""),
              attachments: (m.attachments ?? []).map((a) => a.filename),
            })),
          },
        };
      }
      if (sub === "react") {
        const channelId = args[1], messageId = args[2], emoji = args[3];
        if (!channelId || !SNOWFLAKE_RE.test(channelId) || !messageId || !SNOWFLAKE_RE.test(messageId) || !emoji?.trim()) {
          return { ok: false, error: "Usage: fleet discord react <channelId> <messageId> <emoji>" };
        }
        await gw.addReaction(channelId, messageId, emoji);
        return { ok: true, data: { status: "reacted", channelId, messageId, emoji } };
      }
      if (sub === "send") {
        const channelId = args[1];
        if (!channelId || !SNOWFLAKE_RE.test(channelId)) return { ok: false, error: "Provide a valid Discord channel ID." };
        const rawText = flagValue(args.slice(2), "--text") ?? "";
        const replyTo = flagValue(args.slice(2), "--reply-to");
        const clean = this.runtime.scrubber.scrubText(rawText).trim();
        if (!clean) return { ok: false, error: "Provide --text \"...\" to send." };
        const chunks = chunkDiscordText(clean);
        const postedIds: string[] = [];
        for (let i = 0; i < chunks.length; i++) {
          const posted = await gw.sendMessage(channelId, {
            content: chunks[i]!,
            ...(i === 0 && replyTo && SNOWFLAKE_RE.test(replyTo) ? { message_reference: { message_id: replyTo, fail_if_not_exists: false } } : {}),
          });
          postedIds.push(posted.id);
        }
        return { ok: true, data: { status: "sent", channelId, messageIds: postedIds } };
      }
    } catch (err) {
      return { ok: false, error: this.runtime.scrubber.scrubText(err instanceof Error ? err.message : String(err)) };
    }
    return { ok: false, error: `Unknown discord subcommand '${sub}' (valid: status, channels, history, react, send)` };
  }
}
