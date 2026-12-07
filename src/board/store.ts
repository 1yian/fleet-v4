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
  type ChildRollup,
  type Entry,
  type EntryKind,
  type FleetPulse,
  type VerifySummary,
} from "./types.ts";

interface CardRow {
  id: string;
  parent_id: string | null;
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

export interface CreateCardInput {
  readonly id?: string;
  readonly parentId?: string | null;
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
      CREATE TABLE IF NOT EXISTS cards (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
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
      CREATE INDEX IF NOT EXISTS idx_cards_parent ON cards(parent_id);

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

      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        card_id TEXT,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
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

  private emit(type: string, cardId: string | null, payload: Record<string, unknown>): void {
    const now = Date.now();
    this.db
      .query("INSERT INTO events (type, card_id, payload_json, created_at) VALUES (?, ?, ?, ?)")
      .run(type, cardId, JSON.stringify(payload), now);
    this.bus.publish(type, { cardId, ...payload });
  }

  private mapCard(row: CardRow, rollups?: Map<string, ChildRollup>): Card {
    const parsedUi = row.card_ui_json ? CardUiPayloadSchema.safeParse(parseJson(row.card_ui_json, null)) : null;
    return {
      id: row.id,
      parentId: row.parent_id,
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
      children: rollups?.get(row.id),
    };
  }

  private computeRollups(now = Date.now()): Map<string, ChildRollup> {
    const rows = this.db
      .query("SELECT parent_id, state, holder, snooze_until FROM cards WHERE parent_id IS NOT NULL")
      .all() as Array<{ parent_id: string; state: CardState; holder: string; snooze_until: number | null }>;
    const map = new Map<string, { total: number; done: number; running: number; heldCaptain: number; snoozed: number; open: number }>();
    for (const r of rows) {
      let cur = map.get(r.parent_id);
      if (!cur) {
        cur = { total: 0, done: 0, running: 0, heldCaptain: 0, snoozed: 0, open: 0 };
        map.set(r.parent_id, cur);
      }
      cur.total += 1;
      if (r.state === "done") cur.done += 1;
      if (r.state === "running") cur.running += 1;
      if (r.state !== "done" && r.state !== "canceled") cur.open += 1;
      if (r.state === "held" && r.holder === "captain") {
        if (r.snooze_until !== null && r.snooze_until > now) cur.snoozed += 1;
        else cur.heldCaptain += 1;
      }
    }
    return map;
  }

  create(input: CreateCardInput): Card {
    const now = Date.now();
    const id = input.id ?? this.nextId();
    const needs = [...(input.needs ?? [])];
    const hasUnmetNeeds = needs.some((needId) => {
      const row = this.db.query("SELECT state FROM cards WHERE id = ?").get(needId) as { state: CardState } | null;
      return row?.state !== "done";
    });
    const state: CardState = input.state ?? (hasUnmetNeeds ? "waiting" : input.project ? "queued" : "held");
    const holder = input.holder ?? input.mate;
    const cardUiJson = input.cardUi ? JSON.stringify(CardUiPayloadSchema.parse(input.cardUi)) : null;

    this.db
      .query(
        `INSERT INTO cards (
          id, parent_id, branch_from, mate, title, search_description, body,
          state, holder, project, host, needs_json, direct_resume, card_ui_json,
          attachments_json, created_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.parentId ?? null,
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
    this.emit("card.created", id, { card });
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
    const rollups = this.computeRollups();
    return this.mapCard(row, rollups);
  }

  list(filter?: {
    readonly state?: CardState;
    readonly holder?: string;
    readonly mate?: string;
    readonly parentId?: string | null;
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
    if (filter?.parentId !== undefined) {
      if (filter.parentId === null) clauses.push("c.parent_id IS NULL");
      else {
        clauses.push("c.parent_id = ?");
        params.push(filter.parentId);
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
    const rollups = this.computeRollups();
    return rows.map((row) => this.mapCard(row, rollups));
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
    this.emit("entry.posted", cardId, { entry });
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
    if (card.parentId) {
      targetIds.add(card.parentId);
      for (const sibling of this.list({ parentId: card.parentId })) {
        targetIds.add(sibling.id);
      }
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

  hold(id: string, holder: string, opts?: { readonly cardUi?: CardUiPayload; readonly reason?: string; readonly by?: string }): Card | null {
    const now = Date.now();
    const existing = this.get(id);
    if (!existing) return null;
    const uiJson = opts?.cardUi
      ? JSON.stringify(CardUiPayloadSchema.parse({ ...existing.cardUi, ...opts.cardUi }))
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
    if (opts?.reason) {
      this.addEntry(id, { by: opts.by ?? existing.mate, kind: "escalation", text: opts.reason });
    }
    const card = this.get(id)!;
    this.emit("card.held", id, { card, holder });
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
    const now = Date.now();
    this.db.query("UPDATE cards SET snooze_until = NULL, updated_at = ? WHERE id = ?").run(now, id);
    const card = this.get(id);
    if (card) this.emit("card.unsnoozed", id, { card });
    return card;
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

  closeCard(id: string, result: string, by = "firstmate"): { readonly card: Card; readonly unlocked: Card[]; readonly wokenParent: Card | null } | null {
    const existing = this.get(id);
    if (!existing) return null;
    const now = Date.now();
    this.db
      .query(
        "UPDATE cards SET state = 'done', result = ?, claim_by = NULL, lease_until = NULL, snooze_until = NULL, updated_at = ? WHERE id = ?",
      )
      .run(result, now, id);
    if (result) {
      this.addEntry(id, { by, kind: "status", text: result });
    }
    const card = this.get(id)!;
    this.emit("card.done", id, { card, result });
    const unlocked = this.unlockDependents(id);
    const wokenParent = this.checkParentCompletion(card.parentId);
    return { card, unlocked, wokenParent };
  }

  cancelCard(id: string, reason: string, by = "captain"): { readonly card: Card; readonly canceledChildren: Card[]; readonly wokenParent: Card | null } | null {
    const existing = this.get(id);
    if (!existing) return null;
    const now = Date.now();
    this.db
      .query(
        "UPDATE cards SET state = 'canceled', result = ?, claim_by = NULL, lease_until = NULL, snooze_until = NULL, updated_at = ? WHERE id = ?",
      )
      .run(reason, now, id);
    if (reason) {
      this.addEntry(id, { by, kind: "status", text: `Canceled: ${reason}` });
    }
    const canceledChildren: Card[] = [];
    const children = this.list({ parentId: id });
    for (const child of children) {
      if (child.state !== "done" && child.state !== "canceled") {
        const res = this.cancelCard(child.id, `Parent card ${id} canceled`, by);
        if (res) canceledChildren.push(res.card);
      }
    }
    const card = this.get(id)!;
    this.emit("card.canceled", id, { card, reason });
    const wokenParent = this.checkParentCompletion(card.parentId);
    return { card, canceledChildren, wokenParent };
  }

  private unlockDependents(doneId: string): Card[] {
    const waiting = this.list({ state: "waiting" });
    const unlocked: Card[] = [];
    for (const candidate of waiting) {
      if (!candidate.needs.includes(doneId)) continue;
      const allDone = candidate.needs.every((needId) => this.get(needId)?.state === "done");
      if (allDone) {
        const queued = this.queue(candidate.id);
        if (queued) unlocked.push(queued);
      }
    }
    return unlocked;
  }

  private checkParentCompletion(parentId: string | null): Card | null {
    if (!parentId) return null;
    const parent = this.get(parentId);
    if (!parent || parent.state === "done" || parent.state === "canceled") return null;
    const children = this.list({ parentId });
    if (children.length === 0) return null;
    const allClosed = children.every((c) => c.state === "done" || c.state === "canceled");
    if (!allClosed) return null;
    this.emit("card.parent_ready", parent.id, { card: parent });
    return parent;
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
