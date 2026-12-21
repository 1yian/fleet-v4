import { Database } from "bun:sqlite";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import type { DiscordChannelMode, DiscordOrigin } from "./types.ts";

export interface CardMirrorRecord {
  readonly cardId: string;
  readonly promptId: string;
  readonly channelId: string;
  readonly messageId: string;
  readonly updatedAt: number;
}

export class DiscordStore {
  private readonly db: Database;

  constructor(fleetHome: string) {
    const dir = join(fleetHome, "discord");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, "state.sqlite");
    closeSync(openSync(path, "a", 0o600));
    for (const file of [path, `${path}-wal`, `${path}-shm`]) if (existsSync(file)) chmodSync(file, 0o600);
    this.db = new Database(path);
    this.db.run(`PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS origins (
        client_id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        guild_id TEXT,
        mode TEXT NOT NULL,
        is_mention INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS card_mirrors (
        card_id TEXT NOT NULL,
        prompt_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (card_id, prompt_id)
      );
      CREATE INDEX IF NOT EXISTS idx_card_mirrors_msg ON card_mirrors (message_id);
      CREATE INDEX IF NOT EXISTS idx_card_mirrors_card ON card_mirrors (card_id, updated_at DESC);
      CREATE TABLE IF NOT EXISTS delivered (
        chat_msg_id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS dm_channels (
        user_id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );`);
  }

  saveOrigin(clientId: string, origin: DiscordOrigin) {
    this.db.query(
      "INSERT OR REPLACE INTO origins (client_id, channel_id, message_id, guild_id, mode, is_mention, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(clientId, origin.channelId, origin.messageId, origin.guildId, origin.mode, origin.isMention ? 1 : 0, Date.now());
  }

  getOrigin(clientId: string): DiscordOrigin | null {
    const row = this.db.query(
      "SELECT channel_id, message_id, guild_id, mode, is_mention FROM origins WHERE client_id = ?",
    ).get(clientId) as { channel_id: string; message_id: string; guild_id: string | null; mode: string; is_mention: number } | null;
    if (!row) return null;
    return {
      channelId: row.channel_id,
      messageId: row.message_id,
      guildId: row.guild_id,
      mode: row.mode as DiscordChannelMode | "dm",
      isMention: row.is_mention === 1,
    };
  }

  hasOrigin(clientId: string): boolean {
    return Boolean(this.db.query("SELECT 1 FROM origins WHERE client_id = ?").get(clientId));
  }

  saveCardMirror(record: Omit<CardMirrorRecord, "updatedAt">) {
    this.db.query(
      "INSERT OR REPLACE INTO card_mirrors (card_id, prompt_id, channel_id, message_id, updated_at) VALUES (?, ?, ?, ?, ?)",
    ).run(record.cardId, record.promptId, record.channelId, record.messageId, Date.now());
  }

  getCardMirror(cardId: string, promptId: string): CardMirrorRecord | null {
    const row = this.db.query(
      "SELECT card_id, prompt_id, channel_id, message_id, updated_at FROM card_mirrors WHERE card_id = ? AND prompt_id = ?",
    ).get(cardId, promptId) as { card_id: string; prompt_id: string; channel_id: string; message_id: string; updated_at: number } | null;
    return row ? { cardId: row.card_id, promptId: row.prompt_id, channelId: row.channel_id, messageId: row.message_id, updatedAt: row.updated_at } : null;
  }

  getLatestCardMirror(cardId: string): CardMirrorRecord | null {
    const row = this.db.query(
      "SELECT card_id, prompt_id, channel_id, message_id, updated_at FROM card_mirrors WHERE card_id = ? ORDER BY updated_at DESC LIMIT 1",
    ).get(cardId) as { card_id: string; prompt_id: string; channel_id: string; message_id: string; updated_at: number } | null;
    return row ? { cardId: row.card_id, promptId: row.prompt_id, channelId: row.channel_id, messageId: row.message_id, updatedAt: row.updated_at } : null;
  }

  listCardMirrors(cardId: string): CardMirrorRecord[] {
    const rows = this.db.query(
      "SELECT card_id, prompt_id, channel_id, message_id, updated_at FROM card_mirrors WHERE card_id = ? ORDER BY updated_at DESC",
    ).all(cardId) as { card_id: string; prompt_id: string; channel_id: string; message_id: string; updated_at: number }[];
    return rows.map((row) => ({ cardId: row.card_id, promptId: row.prompt_id, channelId: row.channel_id, messageId: row.message_id, updatedAt: row.updated_at }));
  }

  findCardByMessageId(messageId: string): CardMirrorRecord | null {
    const row = this.db.query(
      "SELECT card_id, prompt_id, channel_id, message_id, updated_at FROM card_mirrors WHERE message_id = ? ORDER BY updated_at DESC LIMIT 1",
    ).get(messageId) as { card_id: string; prompt_id: string; channel_id: string; message_id: string; updated_at: number } | null;
    return row ? { cardId: row.card_id, promptId: row.prompt_id, channelId: row.channel_id, messageId: row.message_id, updatedAt: row.updated_at } : null;
  }

  markDelivered(chatMsgId: string): boolean {
    const result = this.db.query("INSERT OR IGNORE INTO delivered (chat_msg_id, created_at) VALUES (?, ?)").run(chatMsgId, Date.now());
    return result.changes > 0;
  }

  isDelivered(chatMsgId: string): boolean {
    return Boolean(this.db.query("SELECT 1 FROM delivered WHERE chat_msg_id = ?").get(chatMsgId));
  }

  getDmChannel(userId: string): string | null {
    const row = this.db.query("SELECT channel_id FROM dm_channels WHERE user_id = ?").get(userId) as { channel_id: string } | null;
    return row?.channel_id ?? null;
  }

  saveDmChannel(userId: string, channelId: string) {
    this.db.query("INSERT OR REPLACE INTO dm_channels (user_id, channel_id, updated_at) VALUES (?, ?, ?)").run(userId, channelId, Date.now());
  }

  close() {
    this.db.close();
  }
}
