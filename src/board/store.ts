import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { EventBus } from "./bus.ts";
import {
  CardUiPayloadSchema,
  type BoardEvent,
  type Card,
  type CardAttachment,
  type CardState,
  type CardUiPayload,
  type Entry,
  type EntryKind,
  type FleetPulse,
  type Initiative,
  type VerifySummary,
  type WakeLogRecord,
} from "./types.ts";

interface CardRow {
  id: string;
  initiative_id: string | null;
  branch_from: string | null;
  mate: string;
  title: string;
  search_description: string;
  body: string;
  state: CardState;
  holder: string;
  project: string | null;
  host: string | null;
  needs_json: string;
  conversation_id: string | null;
  worktree_path: string | null;
  branch_name: string | null;
  pr_url: string | null;
  direct_resume: number;
  card_ui_json: string | null;
  attachments_json: string;
  verify_json: string | null;
  snooze_until: number | null;
  epoch: number;
  attempts: number;
  claim_by: string | null;
  lease_until: number | null;
  result: string;
  created_by: string;
  created_at: number;
  updated_at: number;
  entry_count: number;
}

interface InitiativeRow {
  id: string;
  mate: string;
  title: string;
  summary: string;
  created_at: number;
  updated_at: number;
}

interface EntryRow {
  id: string;
  card_id: string;
  by: string;
  kind: EntryKind;
  text: string;
  internal: number;
  meta_json: string | null;
  created_at: number;
}

interface EventRow {
  seq: number;
  type: string;
  card_id: string | null;
  payload_json: string;
  created_at: number;
}

interface HoldOptions {
  readonly cardUi?: CardUiPayload;
  readonly reason?: string;
  readonly by?: string;
  readonly initiatedBy?: string;
}

export interface CreateCardInput {
  readonly id?: string;
  readonly initiativeId?: string | null;
  readonly branchFrom?: string | null;
  readonly mate: string;
  readonly title: string;
  readonly searchDescription?: string;
  readonly body: string;
  readonly state?: CardState;
  readonly holder?: string;
  readonly project?: string | null;
  readonly host?: string | null;
  readonly needs?: readonly string[];
  readonly directResume?: boolean;
  readonly cardUi?: CardUiPayload | null;
  readonly attachments?: readonly CardAttachment[];
  readonly createdBy?: string;
}

function parseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export class CardStore {
  readonly dbPath: string;
  private readonly db: Database;
  private readonly bus: EventBus;
  private counter = 0;

  constructor(fleetHome: string, bus: EventBus) {
    this.dbPath = join(fleetHome, "board", "fleet.db");
    this.bus = bus;
    this.db = new Database(this.dbPath, { create: true });
    this.db.run("PRAGMA journal_mode = WAL");
    this.db.run("PRAGMA foreign_keys = ON");
    this.initSchema();
    const row = this.db.query("SELECT COUNT(*) as c FROM cards").get() as { c: number } | null;
    this.counter = row?.c ?? 0;
  }

  private initSchema(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS initiatives (
        id TEXT PRIMARY KEY,
        mate TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_initiatives_mate ON initiatives(mate, updated_at DESC);

      CREATE TABLE IF NOT EXISTS cards (
        id TEXT PRIMARY KEY,
        initiative_id TEXT,
        branch_from TEXT,
        mate TEXT NOT NULL,
        title TEXT NOT NULL,
        search_description TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL DEFAULT '',
        state TEXT NOT NULL,
        holder TEXT NOT NULL,
        project TEXT,
        host TEXT,
        needs_json TEXT NOT NULL DEFAULT '[]',
        conversation_id TEXT,
        worktree_path TEXT,
        branch_name TEXT,
        pr_url TEXT,
        direct_resume INTEGER NOT NULL DEFAULT 1,
        card_ui_json TEXT,
        attachments_json TEXT NOT NULL DEFAULT '[]',
        verify_json TEXT,
        snooze_until INTEGER,
        epoch INTEGER NOT NULL DEFAULT 1,
        attempts INTEGER NOT NULL DEFAULT 0,
        claim_by TEXT,
        lease_until INTEGER,
        result TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL DEFAULT 'firstmate',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_cards_state_holder ON cards(state, holder);

      CREATE TABLE IF NOT EXISTS entries (
        id TEXT PRIMARY KEY,
        card_id TEXT NOT NULL,
        by TEXT NOT NULL,
        kind TEXT NOT NULL,
        text TEXT NOT NULL,
        internal INTEGER NOT NULL DEFAULT 0,
        meta_json TEXT,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (card_id) REFERENCES cards(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_entries_card ON entries(card_id, created_at);

      CREATE TABLE IF NOT EXISTS mate_inbox (
        seq INTEGER PRIMARY KEY,
        mate TEXT NOT NULL,
        note TEXT NOT NULL,
        batch INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_mate_inbox ON mate_inbox(mate, seq);

      CREATE TABLE IF NOT EXISTS wake_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        mate TEXT NOT NULL,
        batch_id INTEGER NOT NULL,
        notes_json TEXT NOT NULL,
        delivered_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_wake_log_delivered ON wake_log(delivered_at DESC);

      CREATE TABLE IF NOT EXISTS card_chases (
        card_id TEXT NOT NULL,
        mate TEXT NOT NULL,
        last_chased_at INTEGER NOT NULL,
        PRIMARY KEY (card_id, mate)
      );

      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        card_id TEXT,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
    const columns = this.db.query("PRAGMA table_info(cards)").all() as Array<{ name: string }>;
    if (!columns.some((col) => col.name === "initiative_id")) {
      this.db.run("ALTER TABLE cards ADD COLUMN initiative_id TEXT");
    }
    this.db.run("CREATE INDEX IF NOT EXISTS idx_cards_initiative ON cards(initiative_id)");
  }

  close(): void {
    this.db.close();
  }

  private nextId(): string {
    this.counter += 1;
    const candidate = `c-${this.counter}`;
    const exists = this.db.query("SELECT 1 FROM cards WHERE id = ?").get(candidate);
    if (!exists) return candidate;
    return `c-${Date.now().toString(36)}-${randomUUID().slice(0, 4)}`;
  }

  private emit(
    type: string,
    cardId: string | null,
    payload: Record<string, unknown>,
    wake?: { readonly mate: string; readonly note: string; readonly coalesceKind?: string },
  ): void {
    const { lastInsertRowid } = this.db
      .query("INSERT INTO events (type, card_id, payload_json, created_at) VALUES (?, ?, ?, ?)")
      .run(type, cardId, JSON.stringify(payload), Date.now());
    if (wake && wake.mate !== "captain") {
      const coalesceType = wake.coalesceKind ?? (type === "card.held" ? "card.held" : null);
      if (coalesceType && cardId) {
        this.db
          .query(
            `DELETE FROM mate_inbox WHERE mate = ? AND batch IS NULL
             AND EXISTS (SELECT 1 FROM events WHERE events.seq = mate_inbox.seq
               AND type = ? AND card_id = ?)`,
          )
          .run(wake.mate, coalesceType, cardId);
      }
      this.db
        .query("INSERT INTO mate_inbox(seq, mate, note) VALUES (?, ?, ?)")
        .run(lastInsertRowid, wake.mate, wake.note.replaceAll(/\s+/gu, " ").slice(0, 350));
    }
    this.bus.publish(type, { cardId, ...payload });
  }

  matesWithPendingWakes(): string[] {
    return this.db
      .query<{ mate: string }, []>("SELECT DISTINCT mate FROM mate_inbox")
      .all()
      .map((row) => row.mate);
  }

  nextWakeBatch(mate: string): { readonly id: number; readonly notes: string[] } | null {
    return this.db.transaction(() => {
      const first = this.db
        .query<{ seq: number; batch: number | null }, [string]>(
          "SELECT seq, batch FROM mate_inbox WHERE mate = ? ORDER BY seq LIMIT 1",
        )
        .get(mate);
      if (!first) return null;
      const id = first.batch ?? first.seq;
      if (first.batch === null) {
        this.db
          .query(
            "UPDATE mate_inbox SET batch = ? WHERE seq IN (SELECT seq FROM mate_inbox WHERE mate = ? ORDER BY seq LIMIT 50)",
          )
          .run(id, mate);
      }
      const rows = this.db
        .query<{ note: string }, [number]>("SELECT note FROM mate_inbox WHERE batch = ? ORDER BY seq")
        .all(id);
      return { id, notes: rows.map((r) => r.note) };
    })();
  }

  acknowledgeWakeBatch(mate: string, id: number, notes: readonly string[]): void {
    this.db.transaction(() => {
      this.db.query("DELETE FROM mate_inbox WHERE batch = ?").run(id);
      this.db
        .query("INSERT INTO wake_log (mate, batch_id, notes_json, delivered_at) VALUES (?, ?, ?, ?)")
        .run(mate, id, JSON.stringify(notes), Date.now());
    })();
  }

  listRecentWakes(limit = 40): WakeLogRecord[] {
    const rows = this.db
      .query<{ id: number; mate: string; batch_id: number; notes_json: string; delivered_at: number }, [number]>(
        "SELECT id, mate, batch_id, notes_json, delivered_at FROM wake_log ORDER BY delivered_at DESC LIMIT ?",
      )
      .all(limit);
    return rows.map((r) => ({
      id: r.id,
      mate: r.mate,
      batchId: r.batch_id,
      notes: parseJson<string[]>(r.notes_json, []),
      deliveredAt: r.delivered_at,
    }));
  }

  enqueueStaleChases(
    staleMs: number,
    stallMultiplier: number,
    parentOfMate: (mateId: string) => string | null,
  ): number {
    const now = Date.now();
    const cutoff = now - staleMs;
    const stallCutoff = now - staleMs * stallMultiplier;
    const rows = this.db
      .query<{ id: string; title: string; holder: string; state: CardState; updated_at: number }, [number, number]>(
        `SELECT id, title, holder, state, updated_at FROM cards
         WHERE state = 'held' AND holder != 'captain'
           AND (snooze_until IS NULL OR snooze_until <= ?)
           AND updated_at <= ?`,
      )
      .all(now, cutoff);

    let count = 0;
    this.db.transaction(() => {
      for (const r of rows) {
        const prev = this.db
          .query<{ last_chased_at: number }, [string, string]>(
            "SELECT last_chased_at FROM card_chases WHERE card_id = ? AND mate = ?",
          )
          .get(r.id, r.holder);
        if (!prev || now - prev.last_chased_at >= staleMs) {
          const mins = Math.max(1, Math.round((now - r.updated_at) / 60_000));
          this.db
            .query(
              "INSERT INTO card_chases (card_id, mate, last_chased_at) VALUES (?, ?, ?) ON CONFLICT(card_id, mate) DO UPDATE SET last_chased_at = excluded.last_chased_at",
            )
            .run(r.id, r.holder, now);
          this.emit(
            "card.chased",
            r.id,
            { holder: r.holder, ageMs: now - r.updated_at },
            {
              mate: r.holder,
              note: `${r.id} ${r.title} - reminder: held in your court for ${mins}m without action.`,
              coalesceKind: "card.chased",
            },
          );
          count += 1;
        }

        if (r.updated_at <= stallCutoff) {
          const parentMate = parentOfMate(r.holder);
          if (parentMate && parentMate !== "captain" && parentMate !== r.holder) {
            const prevParent = this.db
              .query<{ last_chased_at: number }, [string, string]>(
                "SELECT last_chased_at FROM card_chases WHERE card_id = ? AND mate = ?",
              )
              .get(r.id, parentMate);
            if (!prevParent || now - prevParent.last_chased_at >= staleMs * stallMultiplier) {
              const mins = Math.max(1, Math.round((now - r.updated_at) / 60_000));
              this.db
                .query(
                  "INSERT INTO card_chases (card_id, mate, last_chased_at) VALUES (?, ?, ?) ON CONFLICT(card_id, mate) DO UPDATE SET last_chased_at = excluded.last_chased_at",
                )
                .run(r.id, parentMate, now);
              this.emit(
                "card.stalled_child",
                r.id,
                { holder: r.holder, parentMate, ageMs: now - r.updated_at },
                {
                  mate: parentMate,
                  note: `${r.id} ${r.title} - stalled with ${r.holder} for ${mins}m.`,
                  coalesceKind: "card.stalled_child",
                },
              );
              count += 1;
            }
          }
        }
      }
    })();
    return count;
  }

  private mapCard(row: CardRow): Card {
    const parsedUi = row.card_ui_json ? CardUiPayloadSchema.safeParse(parseJson(row.card_ui_json, null)) : null;
    return {
      id: row.id,
      initiativeId: row.initiative_id ?? null,
      branchFrom: row.branch_from,
      mate: row.mate,
      title: row.title,
      searchDescription: row.search_description,
      body: row.body,
      state: row.state,
      holder: row.holder,
      project: row.project,
      host: row.host,
      needs: parseJson<string[]>(row.needs_json, []),
      conversationId: row.conversation_id,
      worktreePath: row.worktree_path,
      branchName: row.branch_name,
      prUrl: row.pr_url,
      directResume: row.direct_resume === 1,
      cardUi: parsedUi?.success ? parsedUi.data : null,
      attachments: parseJson<CardAttachment[]>(row.attachments_json, []),
      verify: parseJson<VerifySummary | null>(row.verify_json, null),
      snoozeUntil: row.snooze_until,
      epoch: row.epoch,
      attempts: row.attempts,
      claimBy: row.claim_by,
      leaseUntil: row.lease_until,
      result: row.result,
      createdBy: row.created_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      entryCount: row.entry_count,
    };
  }

  private mapInitiative(row: InitiativeRow): Initiative {
    return {
      id: row.id,
      mate: row.mate,
      title: row.title,
      summary: row.summary,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listInitiatives(mate?: string): Initiative[] {
    const rows = mate
      ? (this.db
          .query("SELECT * FROM initiatives WHERE mate = ? ORDER BY updated_at DESC")
          .all(mate) as InitiativeRow[])
      : (this.db.query("SELECT * FROM initiatives ORDER BY updated_at DESC").all() as InitiativeRow[]);
    return rows.map((r) => this.mapInitiative(r));
  }

  getInitiative(id: string): Initiative | null {
    const row = this.db.query("SELECT * FROM initiatives WHERE id = ?").get(id) as InitiativeRow | null;
    return row ? this.mapInitiative(row) : null;
  }

  upsertInitiative(input: { readonly id?: string; readonly mate: string; readonly title: string; readonly summary?: string }): Initiative {
    const now = Date.now();
    const id = input.id ?? `init-${randomUUID().slice(0, 8)}`;
    const title = input.title.trim().slice(0, 48) || "Untitled initiative";
    const summary = (input.summary ?? "").trim().slice(0, 160);
    const existing = this.getInitiative(id);
    if (existing) {
      this.db
        .query("UPDATE initiatives SET title = ?, summary = ?, updated_at = ? WHERE id = ?")
        .run(title, summary || existing.summary, now, id);
    } else {
      this.db
        .query("INSERT INTO initiatives (id, mate, title, summary, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(id, input.mate, title, summary, now, now);
    }
    const item = this.getInitiative(id)!;
    this.emit("initiative.updated", null, { initiative: item });
    return item;
  }

  renameInitiative(id: string, title: string, summary?: string): Initiative | null {
    const existing = this.getInitiative(id);
    if (!existing) return null;
    const nextTitle = title.trim().slice(0, 48) || existing.title;
    const nextSummary = summary !== undefined ? summary.trim().slice(0, 160) : existing.summary;
    this.db
      .query("UPDATE initiatives SET title = ?, summary = ?, updated_at = ? WHERE id = ?")
      .run(nextTitle, nextSummary, Date.now(), id);
    const updated = this.getInitiative(id)!;
    this.emit("initiative.updated", null, { initiative: updated });
    return updated;
  }

  deleteInitiative(id: string): boolean {
    return this.db.transaction(() => {
      const existing = this.getInitiative(id);
      if (!existing) return false;
      this.db.query("UPDATE cards SET initiative_id = NULL WHERE initiative_id = ?").run(id);
      this.db.query("DELETE FROM initiatives WHERE id = ?").run(id);
      this.emit("initiative.deleted", null, { id });
      return true;
    })();
  }

  assignCardInitiative(cardId: string, initiativeId: string | null): Card | null {
    const existing = this.get(cardId);
    if (!existing) return null;
    if (initiativeId !== null && !this.getInitiative(initiativeId)) {
      throw new Error(`Initiative ${initiativeId} not found.`);
    }
    const now = Date.now();
    this.db.query("UPDATE cards SET initiative_id = ?, updated_at = ? WHERE id = ?").run(initiativeId, now, cardId);
    if (initiativeId) {
      this.db.query("UPDATE initiatives SET updated_at = ? WHERE id = ?").run(now, initiativeId);
    }
    const updated = this.get(cardId)!;
    this.emit("card.initiative_updated", cardId, { card: updated, initiativeId });
    return updated;
  }

  private createsCycle(cardId: string, depIds: readonly string[]): boolean {
    const visited = new Set<string>();
    const stack = [...depIds];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (cur === cardId) return true;
      if (visited.has(cur)) continue;
      visited.add(cur);
      const row = this.db.query("SELECT needs_json FROM cards WHERE id = ?").get(cur) as { needs_json: string } | null;
      if (!row) continue;
      for (const next of parseJson<string[]>(row.needs_json, [])) {
        stack.push(next);
      }
    }
    return false;
  }

  addNeeds(cardId: string, depIds: readonly string[]): Card {
    return this.db.transaction(() => {
      const card = this.get(cardId);
      if (!card) throw new Error(`Card ${cardId} not found.`);
      if (card.state === "done" || card.state === "canceled") {
        throw new Error(`Cannot add dependencies to closed card ${cardId}.`);
      }
      const uniqueNew = [...new Set(depIds.map((d) => d.trim()).filter(Boolean))];
      for (const depId of uniqueNew) {
        if (!this.get(depId)) throw new Error(`Dependency card ${depId} not found.`);
      }
      const merged = [...new Set([...card.needs, ...uniqueNew])];
      if (this.createsCycle(cardId, merged)) {
        throw new Error(`Adding dependencies [${uniqueNew.join(", ")}] to ${cardId} would create a cycle.`);
      }
      const hasUnmet = merged.some((depId) => this.get(depId)?.state !== "done");
      const now = Date.now();
      const nextState: CardState =
        hasUnmet && (card.state === "held" || card.state === "queued") ? "waiting" : card.state;
      this.db
        .query(
          "UPDATE cards SET needs_json = ?, state = ?, claim_by = CASE WHEN ? = 'waiting' THEN NULL ELSE claim_by END, lease_until = CASE WHEN ? = 'waiting' THEN NULL ELSE lease_until END, updated_at = ? WHERE id = ?",
        )
        .run(JSON.stringify(merged), nextState, nextState, nextState, now, cardId);
      const updated = this.get(cardId)!;
      this.emit("card.needs_updated", cardId, { card: updated, needs: merged });
      return updated;
    })();
  }

  listDependents(cardId: string): Card[] {
    return this.list().filter((c) => c.needs.includes(cardId));
  }

  create(input: CreateCardInput): Card {
    return this.db.transaction(() => this.createInTransaction(input))();
  }

  private createInTransaction(input: CreateCardInput): Card {
    const now = Date.now();
    const id = input.id ?? this.nextId();
    const needs = [...new Set((input.needs ?? []).map((n) => n.trim()).filter(Boolean))];
    for (const needId of needs) {
      if (needId === id) throw new Error(`Card ${id} cannot depend on itself.`);
    }
    const hasUnmetNeeds = needs.some((needId) => {
      const row = this.db.query("SELECT state FROM cards WHERE id = ?").get(needId) as { state: CardState } | null;
      return row?.state !== "done";
    });
    const state: CardState = input.state ?? (hasUnmetNeeds ? "waiting" : input.project ? "queued" : "held");
    const holder = input.holder ?? input.mate;
    const cardUiJson = input.cardUi
      ? JSON.stringify(CardUiPayloadSchema.parse({ ...input.cardUi, promptId: randomUUID() }))
      : null;

    this.db
      .query(
        `INSERT INTO cards (
          id, initiative_id, branch_from, mate, title, search_description, body,
          state, holder, project, host, needs_json, direct_resume, card_ui_json,
          attachments_json, created_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.initiativeId ?? null,
        input.branchFrom ?? null,
        input.mate,
        input.title.slice(0, 80),
        (input.searchDescription ?? "").slice(0, 140),
        input.body,
        state,
        holder,
        input.project ?? null,
        input.host ?? null,
        JSON.stringify(needs),
        input.directResume === false ? 0 : 1,
        cardUiJson,
        JSON.stringify(input.attachments ?? []),
        input.createdBy ?? input.mate,
        now,
        now,
      );

    const card = this.get(id)!;
    this.emit(
      "card.created",
      id,
      { card },
      state === "held" && holder !== card.createdBy
        ? { mate: holder, note: `${id} ${card.title} - delegated by ${card.createdBy}: ${card.body}` }
        : undefined,
    );
    return card;
  }

  get(id: string): Card | null {
    const row = this.db
      .query(
        `SELECT c.*, (SELECT COUNT(*) FROM entries e WHERE e.card_id = c.id) AS entry_count
         FROM cards c WHERE c.id = ?`,
      )
      .get(id) as CardRow | null;
    if (!row) return null;
    return this.mapCard(row);
  }

  list(filter?: {
    readonly state?: CardState;
    readonly holder?: string;
    readonly mate?: string;
    readonly initiativeId?: string | null;
    readonly query?: string;
  }): Card[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (filter?.state) {
      clauses.push("c.state = ?");
      params.push(filter.state);
    }
    if (filter?.holder) {
      clauses.push("c.holder = ?");
      params.push(filter.holder);
    }
    if (filter?.mate) {
      clauses.push("c.mate = ?");
      params.push(filter.mate);
    }
    if (filter?.initiativeId !== undefined) {
      if (filter.initiativeId === null) clauses.push("c.initiative_id IS NULL");
      else {
        clauses.push("c.initiative_id = ?");
        params.push(filter.initiativeId);
      }
    }
    if (filter?.query && filter.query.trim()) {
      const q = `%${filter.query.trim().toLowerCase()}%`;
      clauses.push("(LOWER(c.title) LIKE ? OR LOWER(c.search_description) LIKE ? OR LOWER(c.body) LIKE ?)");
      params.push(q, q, q);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .query(
        `SELECT c.*, (SELECT COUNT(*) FROM entries e WHERE e.card_id = c.id) AS entry_count
         FROM cards c ${where} ORDER BY c.updated_at DESC`,
      )
      .all(...params) as CardRow[];
    return rows.map((row) => this.mapCard(row));
  }

  listInbox(mode: "active" | "snoozed" | "all" = "active"): Card[] {
    const now = Date.now();
    const cards = this.list({ state: "held", holder: "captain" });
    if (mode === "all") return cards;
    if (mode === "snoozed") return cards.filter((c) => c.snoozeUntil !== null && c.snoozeUntil > now);
    return cards.filter((c) => c.snoozeUntil === null || c.snoozeUntil <= now);
  }

  getPulse(): FleetPulse {
    const now = Date.now();
    const all = this.list();
    let working = 0;
    let needsYou = 0;
    let snoozed = 0;
    let queued = 0;
    let waiting = 0;
    let done = 0;
    for (const c of all) {
      if (c.state === "running") working += 1;
      else if (c.state === "queued") queued += 1;
      else if (c.state === "waiting") waiting += 1;
      else if (c.state === "done") done += 1;
      else if (c.state === "held" && c.holder === "captain") {
        if (c.snoozeUntil !== null && c.snoozeUntil > now) snoozed += 1;
        else needsYou += 1;
      }
    }
    return { working, needsYou, snoozed, queued, waiting, done };
  }

  updateTitle(id: string, title: string, searchDescription: string): Card | null {
    const now = Date.now();
    this.db
      .query("UPDATE cards SET title = ?, search_description = ?, updated_at = ? WHERE id = ?")
      .run(title.slice(0, 80), searchDescription.slice(0, 140), now, id);
    const card = this.get(id);
    if (card) this.emit("card.updated", id, { card });
    return card;
  }

  updateCardUi(id: string, patch: Partial<CardUiPayload>): Card | null {
    const existing = this.get(id);
    if (!existing) return null;
    const merged = CardUiPayloadSchema.parse({
      ...existing.cardUi,
      ...patch,
      uiState: {
        ...existing.cardUi?.uiState,
        ...patch.uiState,
      },
    });
    const now = Date.now();
    this.db
      .query("UPDATE cards SET card_ui_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(merged), now, id);
    const card = this.get(id)!;
    this.emit("card.ui_updated", id, { card });
    return card;
  }

  updateUiState(id: string, statePatch: Record<string, unknown>): Card | null {
    return this.updateCardUi(id, { uiState: statePatch });
  }

  updateExecution(
    id: string,
    patch: {
      readonly conversationId?: string | null;
      readonly worktreePath?: string | null;
      readonly branchName?: string | null;
      readonly prUrl?: string | null;
      readonly verify?: VerifySummary | null;
    },
  ): Card | null {
    const existing = this.get(id);
    if (!existing) return null;
    const now = Date.now();
    this.db
      .query(
        `UPDATE cards SET
          conversation_id = ?,
          worktree_path = ?,
          branch_name = ?,
          pr_url = ?,
          verify_json = ?,
          updated_at = ?
        WHERE id = ?`,
      )
      .run(
        patch.conversationId !== undefined ? patch.conversationId : existing.conversationId,
        patch.worktreePath !== undefined ? patch.worktreePath : existing.worktreePath,
        patch.branchName !== undefined ? patch.branchName : existing.branchName,
        patch.prUrl !== undefined ? patch.prUrl : existing.prUrl,
        patch.verify !== undefined ? JSON.stringify(patch.verify) : existing.verify ? JSON.stringify(existing.verify) : null,
        now,
        id,
      );
    const card = this.get(id)!;
    this.emit("card.updated", id, { card });
    return card;
  }

  addAttachment(id: string, attachment: CardAttachment): Card | null {
    const existing = this.get(id);
    if (!existing) return null;
    const next = [...existing.attachments, attachment];
    const now = Date.now();
    this.db
      .query("UPDATE cards SET attachments_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(next), now, id);
    const card = this.get(id)!;
    this.emit("card.updated", id, { card });
    return card;
  }

  addEntry(
    cardId: string,
    input: {
      readonly by: string;
      readonly kind: EntryKind;
      readonly text: string;
      readonly internal?: boolean;
      readonly meta?: Record<string, unknown> | null;
    },
  ): Entry {
    const id = `e-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
    const now = Date.now();
    this.db
      .query(
        `INSERT INTO entries (id, card_id, by, kind, text, internal, meta_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        cardId,
        input.by,
        input.kind,
        input.text,
        input.internal ? 1 : 0,
        input.meta ? JSON.stringify(input.meta) : null,
        now,
      );
    this.db.query("UPDATE cards SET updated_at = ? WHERE id = ?").run(now, cardId);
    const entry: Entry = {
      id,
      cardId,
      by: input.by,
      kind: input.kind,
      text: input.text,
      internal: Boolean(input.internal),
      meta: input.meta ?? null,
      createdAt: now,
    };
    const card = this.get(cardId);
    const shouldWakeOnReply =
      !input.internal &&
      input.by === "captain" &&
      (input.kind === "reply" || input.kind === "answer") &&
      card !== null &&
      card.state !== "done" &&
      card.state !== "canceled" &&
      card.holder !== "captain";
    this.emit(
      "entry.posted",
      cardId,
      { entry },
      shouldWakeOnReply && card
        ? { mate: card.holder, note: `${card.id} ${card.title} - captain replied: ${input.text}` }
        : undefined,
    );
    return entry;
  }

  listEntries(cardId: string, includeInternal = true): Entry[] {
    const sql = includeInternal
      ? "SELECT * FROM entries WHERE card_id = ? ORDER BY created_at ASC"
      : "SELECT * FROM entries WHERE card_id = ? AND internal = 0 ORDER BY created_at ASC";
    const rows = this.db.query(sql).all(cardId) as EntryRow[];
    return rows.map((r) => ({
      id: r.id,
      cardId: r.card_id,
      by: r.by,
      kind: r.kind,
      text: r.text,
      internal: r.internal === 1,
      meta: parseJson<Record<string, unknown> | null>(r.meta_json, null),
      createdAt: r.created_at,
    }));
  }

  listPriorCaptainDecisions(cardId: string): Array<{ readonly cardId: string; readonly title: string; readonly decision: string; readonly createdAt: number }> {
    const card = this.get(cardId);
    if (!card) return [];
    const targetIds = new Set<string>([cardId]);
    for (const needId of card.needs) targetIds.add(needId);
    for (const dep of this.listDependents(cardId)) targetIds.add(dep.id);
    if (card.initiativeId) {
      for (const peer of this.list({ initiativeId: card.initiativeId })) {
        targetIds.add(peer.id);
      }
    }
    if (card.project) {
      const sameProject = this.db
        .query("SELECT id FROM cards WHERE project = ? ORDER BY updated_at DESC LIMIT 20")
        .all(card.project) as Array<{ id: string }>;
      for (const row of sameProject) targetIds.add(row.id);
    }
    const placeholders = [...targetIds].map(() => "?").join(",");
    const rows = this.db
      .query(
        `SELECT e.card_id, c.title, e.text, e.created_at
         FROM entries e JOIN cards c ON c.id = e.card_id
         WHERE e.card_id IN (${placeholders}) AND e.by = 'captain' AND e.kind IN ('decision', 'answer')
         ORDER BY e.created_at DESC LIMIT 15`,
      )
      .all(...targetIds) as Array<{ card_id: string; title: string; text: string; created_at: number }>;
    return rows.map((r) => ({
      cardId: r.card_id,
      title: r.title,
      decision: r.text,
      createdAt: r.created_at,
    }));
  }

  claimNextQueued(hostId: string, leaseMs = 60_000): Card | null {
    const now = Date.now();
    const row = this.db
      .query(
        `SELECT id FROM cards
         WHERE state = 'queued' AND (host IS NULL OR host = ?)
         ORDER BY created_at ASC LIMIT 1`,
      )
      .get(hostId) as { id: string } | null;
    if (!row) return null;
    const res = this.db
      .query(
        `UPDATE cards
         SET state = 'running', claim_by = ?, lease_until = ?, epoch = epoch + 1, attempts = attempts + 1, updated_at = ?
         WHERE id = ? AND state = 'queued'`,
      )
      .run(hostId, now + leaseMs, now, row.id);
    if (res.changes === 0) return null;
    const card = this.get(row.id)!;
    this.emit("card.claimed", card.id, { card, hostId });
    return card;
  }

  renewLease(id: string, hostId: string, leaseMs = 60_000): boolean {
    const res = this.db
      .query("UPDATE cards SET lease_until = ?, updated_at = ? WHERE id = ? AND state = 'running' AND claim_by = ?")
      .run(Date.now() + leaseMs, Date.now(), id, hostId);
    return res.changes > 0;
  }

  queue(id: string): Card | null {
    const now = Date.now();
    this.db
      .query("UPDATE cards SET state = 'queued', claim_by = NULL, lease_until = NULL, snooze_until = NULL, updated_at = ? WHERE id = ?")
      .run(now, id);
    const card = this.get(id);
    if (card) this.emit("card.queued", id, { card });
    return card;
  }

  hold(id: string, holder: string, opts?: HoldOptions): Card | null {
    return this.db.transaction(() => this.holdInTransaction(id, holder, opts))();
  }

  private holdInTransaction(id: string, holder: string, opts?: HoldOptions): Card | null {
    const now = Date.now();
    const existing = this.get(id);
    if (!existing) return null;
    const by = opts?.by ?? "system:board";
    if (opts?.cardUi && existing.state === "held" && existing.holder === "captain") {
      this.addEntry(id, {
        by,
        kind: "status",
        text: `Superseded pending captain decision: ${existing.cardUi?.summary ?? existing.title}`,
      });
    }
    const uiJson = opts?.cardUi
      ? JSON.stringify(CardUiPayloadSchema.parse({ ...opts.cardUi, promptId: randomUUID() }))
      : existing.cardUi
        ? JSON.stringify(existing.cardUi)
        : null;
    this.db
      .query(
        `UPDATE cards
         SET state = 'held', holder = ?, claim_by = NULL, lease_until = NULL, snooze_until = NULL, card_ui_json = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(holder, uiJson, now, id);
    this.db.query("DELETE FROM card_chases WHERE card_id = ?").run(id);
    if (opts?.reason) {
      this.addEntry(id, { by, kind: "escalation", text: opts.reason });
    }
    const card = this.get(id)!;
    this.emit(
      "card.held",
      id,
      { card, holder },
      by !== holder && opts?.initiatedBy !== holder
        ? { mate: holder, note: `${id} ${card.title} - ${by}: ${opts?.reason || "Ready for review."}` }
        : undefined,
    );
    return card;
  }

  snooze(id: string, snoozeUntil: number | null, reason?: string): Card | null {
    const existing = this.get(id);
    if (!existing) return null;
    const now = Date.now();
    const targetUntil = snoozeUntil ?? now + 365 * 24 * 60 * 60 * 1000;
    this.db
      .query("UPDATE cards SET snooze_until = ?, updated_at = ? WHERE id = ?")
      .run(targetUntil, now, id);
    if (reason) {
      this.addEntry(id, { by: "captain", kind: "status", text: `Deferred: ${reason}`, internal: true });
    }
    const card = this.get(id)!;
    this.emit("card.snoozed", id, { card, snoozeUntil: targetUntil });
    return card;
  }

  unsnooze(id: string): Card | null {
    return this.db.transaction(() => {
      const now = Date.now();
      this.db.query("UPDATE cards SET snooze_until = NULL, updated_at = ? WHERE id = ?").run(now, id);
      const card = this.get(id);
      if (card) {
        this.emit(
          "card.unsnoozed",
          id,
          { card },
          card.state === "held" && card.holder !== "captain"
            ? { mate: card.holder, note: `${card.id} ${card.title} - snooze expired; back in your court.` }
            : undefined,
        );
      }
      return card;
    })();
  }

  resurfaceExpiredSnoozes(): Card[] {
    const now = Date.now();
    const rows = this.db
      .query("SELECT id FROM cards WHERE state = 'held' AND snooze_until IS NOT NULL AND snooze_until <= ?")
      .all(now) as Array<{ id: string }>;
    const cards: Card[] = [];
    for (const r of rows) {
      const card = this.unsnooze(r.id);
      if (card) cards.push(card);
    }
    return cards;
  }

  closeCard(id: string, result: string, by = "firstmate"): { readonly card: Card; readonly unlocked: Card[] } | null {
    return this.db.transaction(() => this.closeCardInTransaction(id, result, by))();
  }

  private closeCardInTransaction(id: string, result: string, by = "firstmate"): { readonly card: Card; readonly unlocked: Card[] } | null {
    const existing = this.get(id);
    if (!existing) return null;
    const now = Date.now();
    this.db
      .query(
        "UPDATE cards SET state = 'done', result = ?, claim_by = NULL, lease_until = NULL, snooze_until = NULL, updated_at = ? WHERE id = ?",
      )
      .run(result, now, id);
    this.db.query("DELETE FROM card_chases WHERE card_id = ?").run(id);
    if (result) {
      this.addEntry(id, { by, kind: "status", text: result });
    }
    const card = this.get(id)!;
    this.emit("card.done", id, { card, result });
    const unlocked = this.unlockDependents(id);
    return { card, unlocked };
  }

  cancelCard(
    id: string,
    reason: string,
    by = "captain",
    opts?: { readonly cancelExclusiveNeeds?: boolean },
  ): { readonly card: Card; readonly canceledDeps: Card[]; readonly impactedDependents: Card[] } | null {
    return this.db.transaction(() => this.cancelCardInTransaction(id, reason, by, opts))();
  }

  private cancelCardInTransaction(
    id: string,
    reason: string,
    by = "captain",
    opts?: { readonly cancelExclusiveNeeds?: boolean },
  ): { readonly card: Card; readonly canceledDeps: Card[]; readonly impactedDependents: Card[] } | null {
    const existing = this.get(id);
    if (!existing) return null;
    const now = Date.now();
    this.db
      .query(
        "UPDATE cards SET state = 'canceled', result = ?, claim_by = NULL, lease_until = NULL, snooze_until = NULL, updated_at = ? WHERE id = ?",
      )
      .run(reason, now, id);
    this.db.query("DELETE FROM card_chases WHERE card_id = ?").run(id);
    if (reason) {
      this.addEntry(id, { by, kind: "status", text: `Canceled: ${reason}` });
    }

    const impactedDependents: Card[] = [];
    for (const candidate of this.list({ state: "waiting" })) {
      if (!candidate.needs.includes(id)) continue;
      this.db
        .query("UPDATE cards SET state = 'held', holder = ?, claim_by = NULL, lease_until = NULL, updated_at = ? WHERE id = ?")
        .run(candidate.mate, now, candidate.id);
      this.addEntry(candidate.id, {
        by: "board",
        kind: "status",
        text: `Prerequisite ${id} was canceled (${reason || "no reason"}).`,
      });
      const held = this.get(candidate.id)!;
      this.emit(
        "card.dependency_canceled",
        candidate.id,
        { card: held, canceledNeed: id },
        {
          mate: held.mate,
          note: `${held.id} ${held.title} - prerequisite ${id} was canceled (${reason || "no reason"}).`,
        },
      );
      impactedDependents.push(held);
    }

    const canceledDeps: Card[] = [];
    if (opts?.cancelExclusiveNeeds && existing.needs.length > 0) {
      const openCards = this.list().filter((c) => c.id !== id && c.state !== "done" && c.state !== "canceled");
      for (const needId of existing.needs) {
        const need = this.get(needId);
        if (!need || need.state === "done" || need.state === "canceled") continue;
        const shared = openCards.some((other) => other.needs.includes(needId));
        if (!shared) {
          const res = this.cancelCardInTransaction(needId, `Dependent card ${id} canceled`, by, opts);
          if (res) canceledDeps.push(res.card, ...res.canceledDeps);
        }
      }
    }

    const card = this.get(id)!;
    this.emit("card.canceled", id, { card, reason });
    return { card, canceledDeps, impactedDependents };
  }

  private unlockDependents(doneId: string): Card[] {
    const waiting = this.list({ state: "waiting" });
    const unlocked: Card[] = [];
    for (const candidate of waiting) {
      if (!candidate.needs.includes(doneId)) continue;
      const allDone = candidate.needs.every((needId) => this.get(needId)?.state === "done");
      if (!allDone) continue;
      if (candidate.project) {
        const queued = this.queue(candidate.id);
        if (queued) unlocked.push(queued);
      } else {
        const held = this.hold(candidate.id, candidate.mate, {
          by: "board",
          reason: `All prerequisite tasks (${candidate.needs.join(", ")}) finished.`,
        });
        if (held) unlocked.push(held);
      }
    }
    return unlocked;
  }

  recentEvents(limit = 60): BoardEvent[] {
    const rows = this.db
      .query("SELECT * FROM events ORDER BY seq DESC LIMIT ?")
      .all(limit) as EventRow[];
    return rows.map((r) => ({
      seq: r.seq,
      type: r.type,
      cardId: r.card_id,
      payload: parseJson<Record<string, unknown>>(r.payload_json, {}),
      createdAt: r.created_at,
    }));
  }
}
