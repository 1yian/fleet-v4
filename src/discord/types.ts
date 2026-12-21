import { z } from "zod";

export const SNOWFLAKE_RE = /^\d{17,20}$/u;

export const DiscordChannelModeSchema = z.enum(["mention", "always", "off"]);
export type DiscordChannelMode = z.infer<typeof DiscordChannelModeSchema>;

export const DiscordInboxTargetSchema = z.enum(["dm", "channel", "off"]);
export type DiscordInboxTarget = z.infer<typeof DiscordInboxTargetSchema>;

export const DiscordWebMirrorSchema = z.enum(["proactive_only", "all", "discord_only"]);
export type DiscordWebMirror = z.infer<typeof DiscordWebMirrorSchema>;

export const DiscordChannelOverrideSchema = z.object({
  mode: DiscordChannelModeSchema,
  contextMessages: z.number().int().min(0).max(100).optional(),
});
export type DiscordChannelOverride = z.infer<typeof DiscordChannelOverrideSchema>;

const DiscordConfigBaseShape = {
  enabled: z.boolean(),
  captainUserId: z.string().trim().regex(/^(?:\d{17,20})?$/u),
  defaultMode: DiscordChannelModeSchema,
  inboxTarget: DiscordInboxTargetSchema,
  inboxChannelId: z.string().trim().regex(/^(?:\d{17,20})?$/u),
  homeChannelId: z.string().trim().regex(/^(?:\d{17,20})?$/u),
  webMirror: DiscordWebMirrorSchema,
  contextMessages: z.number().int().min(0).max(100),
  channels: z.record(z.string().regex(SNOWFLAKE_RE), DiscordChannelOverrideSchema),
};

export const DiscordConfigPatchSchema = z.object(DiscordConfigBaseShape).partial();

export const DiscordConfigSchema = z.object({
  enabled: DiscordConfigBaseShape.enabled.default(false),
  captainUserId: DiscordConfigBaseShape.captainUserId.default(""),
  defaultMode: DiscordConfigBaseShape.defaultMode.default("mention"),
  inboxTarget: DiscordConfigBaseShape.inboxTarget.default("dm"),
  inboxChannelId: DiscordConfigBaseShape.inboxChannelId.default(""),
  homeChannelId: DiscordConfigBaseShape.homeChannelId.default(""),
  webMirror: DiscordConfigBaseShape.webMirror.default("proactive_only"),
  contextMessages: DiscordConfigBaseShape.contextMessages.default(20),
  channels: DiscordConfigBaseShape.channels.default({}),
});
export type DiscordConfig = z.infer<typeof DiscordConfigSchema>;

export interface DiscordUser {
  readonly id: string;
  readonly username: string;
  readonly global_name?: string | null;
  readonly bot?: boolean;
}

export interface DiscordAttachment {
  readonly id: string;
  readonly filename: string;
  readonly content_type?: string | null;
  readonly size: number;
  readonly url: string;
  readonly proxy_url?: string;
  readonly duration_secs?: number;
  readonly waveform?: string;
}

export interface DiscordMessageReference {
  readonly message_id?: string;
  readonly channel_id?: string;
  readonly guild_id?: string;
}

export interface DiscordMessageSnapshot {
  readonly message?: {
    readonly content?: string;
    readonly attachments?: readonly DiscordAttachment[];
  };
}

export interface DiscordMessage {
  readonly id: string;
  readonly channel_id: string;
  readonly guild_id?: string;
  readonly author: DiscordUser;
  readonly content: string;
  readonly timestamp: string;
  readonly flags?: number;
  readonly mentions?: readonly DiscordUser[];
  readonly attachments?: readonly DiscordAttachment[];
  readonly message_reference?: DiscordMessageReference;
  readonly referenced_message?: DiscordMessage | null;
  readonly message_snapshots?: readonly DiscordMessageSnapshot[];
  readonly member?: { readonly nick?: string | null };
}

export interface DiscordChannel {
  readonly id: string;
  readonly type: number;
  readonly guild_id?: string;
  readonly name?: string;
  readonly parent_id?: string | null;
}

export interface DiscordGuild {
  readonly id: string;
  readonly name: string;
  readonly channels?: readonly DiscordChannel[];
  readonly threads?: readonly DiscordChannel[];
}

export interface DiscordInteractionOption {
  readonly name: string;
  readonly type: number;
  readonly value?: string | number | boolean;
  readonly options?: readonly DiscordInteractionOption[];
}

export interface DiscordModalComponent {
  readonly type: number;
  readonly custom_id?: string;
  readonly value?: string;
  readonly components?: readonly DiscordModalComponent[];
  readonly component?: DiscordModalComponent;
}

export interface DiscordInteraction {
  readonly id: string;
  readonly application_id: string;
  readonly type: number;
  readonly token: string;
  readonly guild_id?: string;
  readonly channel_id?: string;
  readonly member?: { readonly user?: DiscordUser };
  readonly user?: DiscordUser;
  readonly message?: DiscordMessage;
  readonly data?: {
    readonly id?: string;
    readonly name?: string;
    readonly custom_id?: string;
    readonly component_type?: number;
    readonly values?: readonly string[];
    readonly options?: readonly DiscordInteractionOption[];
    readonly components?: readonly DiscordModalComponent[];
  };
}

export interface DiscordGuildSummary {
  readonly id: string;
  readonly name: string;
  readonly channels: readonly { readonly id: string; readonly name: string; readonly type: number }[];
}

export interface DiscordStatus {
  readonly configured: boolean;
  readonly enabled: boolean;
  readonly connected: boolean;
  readonly state: "disabled" | "unconfigured" | "connecting" | "connected" | "error";
  readonly botUser: { readonly id: string; readonly username: string } | null;
  readonly inviteUrl: string | null;
  readonly lastError: string | null;
  readonly guilds: readonly DiscordGuildSummary[];
  readonly config: DiscordConfig;
}

export interface DiscordOrigin {
  readonly channelId: string;
  readonly messageId: string;
  readonly guildId: string | null;
  readonly mode: DiscordChannelMode | "dm";
  readonly isMention: boolean;
}
