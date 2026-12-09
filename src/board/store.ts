import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  CardUiPayloadSchema, decisionProject, EventBus, formatReportLine, mentionsTaskTitle, referencedCards, REPORT_EFFECTS, reportWakesMate,
  type BoardEvent, type CaptainDecision, type Card, type CardAttachment, type CardState, type CardUiPayload, type Entry, type EntryKind,
  type FleetPulse, type Initiative, type MergeItem, type RecordedReport, type VerifySummary, type WakeLogRecord, type WorkerReport,
} from "./types.ts";

type Row = Record<string, unknown>;
const CHASE_BASE_MS = 5 * 60_000, REVIEW_REMINDER_MS = 2 * 60 * 60_000, CHASE_MAX_MS = 2 * 60 * 60_000, CHASE_MAX = 10;
export const WORKER_ACTIVE_LEASE_MS = 3 * 60_000, WORKER_TOOL_LEASE_MS = 15 * 60_000, MAX_WORKER_ATTEMPTS = 3;

interface CreateCardInput {
  readonly rigor?: Card["rigor"]; readonly initiativeSource?: Card["initiativeSource"]; readonly id?: string; readonly initiativeId?: string | null;
  readonly branchFrom?: string | null; readonly mate: string; readonly title: string; readonly searchDescription?: string; readonly body: string;
  readonly state?: CardState; readonly holder?: string; readonly project?: string | null; readonly host?: string | null;
  readonly needs?: readonly string[]; readonly directResume?: boolean; readonly cardUi?: CardUiPayload | null;
  readonly attachments?: readonly CardAttachment[]; readonly createdBy?: string; readonly kindSource?: Card["kindSource"];
}

class MergeQueue {
  constructor(private db: Database, private changed: () => void) {
    db.run(`CREATE TABLE IF NOT EXISTS merge_queue (project TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, phase TEXT NOT NULL, head TEXT NOT NULL, approval TEXT, pos INTEGER NOT NULL, PRIMARY KEY(project,id));
      CREATE INDEX IF NOT EXISTS merge_queue_order ON merge_queue(project,pos);
      CREATE TRIGGER IF NOT EXISTS merge_queue_closed AFTER UPDATE OF state ON cards WHEN NEW.state IN ('done','canceled') BEGIN DELETE FROM merge_queue WHERE project=NEW.project AND id=NEW.id AND kind='card'; END`);
  }
  list(project?: string): MergeItem[] {
    const sql = "SELECT project,id,kind,phase,head,approval FROM merge_queue";
    return project === undefined ? this.db.query<MergeItem, []>(`${sql} ORDER BY project, phase = 'pending', pos`).all() : this.db.query<MergeItem, [string]>(`${sql} WHERE project=? ORDER BY phase = 'pending', pos`).all(project);
  }
  admit(item: MergeItem, transition?: () => void) {
    this.db.transaction(() => {
      transition?.();
      this.db.query("INSERT INTO merge_queue(project,id,kind,phase,head,approval,pos) VALUES(?,?,?,?,?,?,(SELECT coalesce(max(pos),0)+1 FROM merge_queue WHERE project=?)) ON CONFLICT(project,id) DO UPDATE SET phase=excluded.phase,head=excluded.head,approval=excluded.approval")
        .run(item.project, item.id, item.kind, item.phase, item.head, item.approval, item.project);
    })();
    this.changed();
  }
  remove(project: string, id: string, transition?: () => void) {
    if (this.db.transaction(() => { const { changes } = this.db.query("DELETE FROM merge_queue WHERE project=? AND id=?").run(project, id); if (changes) transition?.(); return changes; })()) this.changed();
  }
  yieldBuilder(project: string, id: string): boolean {
    const ok = this.db.query("UPDATE merge_queue SET phase='pending' WHERE project=? AND id=? AND phase='builder'").run(project, id).changes > 0;
    if (ok) this.changed();
    return ok;
  }
  move(project: string, from: number, to: number): boolean {
    const rows = this.db.query<{ id: string; pos: number }, [string]>("SELECT id,pos FROM merge_queue WHERE project=? AND phase!='pending' ORDER BY pos").all(project);
    if (!rows[from] || !rows[to] || from === to) return false;
    const pos = rows.map((r) => r.pos), set = this.db.query("UPDATE merge_queue SET pos=? WHERE project=? AND id=?");
    rows.splice(to, 0, rows.splice(from, 1)[0]!);
    this.db.transaction(() => { for (let i = Math.min(from, to); i <= Math.max(from, to); i++) set.run(pos[i]!, project, rows[i]!.id); })();
    this.changed();
    return true;
  }
}

const CAPTAIN_DECISION_EVENT = `type IN ('card.created', 'card.held') AND json_extract(payload_json, '$.card.holder') = 'captain' AND json_extract(payload_json, '$.card.state') = 'held' AND json_extract(payload_json, '$.sameDecision') IS NOT 1`;
const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS initiatives (id TEXT PRIMARY KEY, mate TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_initiatives_mate ON initiatives(mate, updated_at DESC);
CREATE TABLE IF NOT EXISTS cards (
  id TEXT PRIMARY KEY, initiative_id TEXT, initiative_source TEXT NOT NULL DEFAULT 'auto', branch_from TEXT, mate TEXT NOT NULL, title TEXT NOT NULL,
  search_description TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT '', state TEXT NOT NULL, holder TEXT NOT NULL, project TEXT, host TEXT,
  needs_json TEXT NOT NULL DEFAULT '[]', conversation_id TEXT, worktree_path TEXT, branch_name TEXT, pr_url TEXT, direct_resume INTEGER NOT NULL DEFAULT 1,
  card_ui_json TEXT, attachments_json TEXT NOT NULL DEFAULT '[]', verify_json TEXT, snooze_until INTEGER, epoch INTEGER NOT NULL DEFAULT 1,
  attempts INTEGER NOT NULL DEFAULT 0, claim_by TEXT, lease_until INTEGER, running_since INTEGER, result TEXT NOT NULL DEFAULT '', rigor TEXT,
  created_by TEXT NOT NULL DEFAULT 'firstmate', kind_source TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cards_state_holder ON cards(state, holder);
CREATE TABLE IF NOT EXISTS entries (id TEXT PRIMARY KEY, card_id TEXT NOT NULL, by TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, internal INTEGER NOT NULL DEFAULT 0, meta_json TEXT, created_at INTEGER NOT NULL, FOREIGN KEY (card_id) REFERENCES cards(id) ON DELETE CASCADE);
CREATE INDEX IF NOT EXISTS idx_entries_card ON entries(card_id, created_at);
CREATE TABLE IF NOT EXISTS mate_inbox (seq INTEGER PRIMARY KEY, mate TEXT NOT NULL, note TEXT NOT NULL, batch INTEGER, quiet INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS idx_mate_inbox ON mate_inbox(mate, seq);
CREATE TABLE IF NOT EXISTS wake_log (id INTEGER PRIMARY KEY AUTOINCREMENT, mate TEXT NOT NULL, batch_id INTEGER NOT NULL, notes_json TEXT NOT NULL, delivered_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_wake_log_delivered ON wake_log(delivered_at DESC);
CREATE TABLE IF NOT EXISTS gate_checkpoints (card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE, kind TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(card_id, kind));
CREATE TABLE IF NOT EXISTS card_chases (card_id TEXT NOT NULL, mate TEXT NOT NULL, last_chased_at INTEGER NOT NULL, chase_count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (card_id, mate));
CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, card_id TEXT, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_captain_decisions_time ON events(created_at) WHERE ${CAPTAIN_DECISION_EVENT};
CREATE INDEX IF NOT EXISTS idx_captain_decisions_card ON events(card_id, seq DESC) WHERE ${CAPTAIN_DECISION_EVENT};`;

const PIPELINE_ACTORS = new Set(["system:review", "system:verify", "system:landing", "system:runner", "system:lease", "system:board", "board"]);
const CHASE_ELIGIBLE = `c.state = 'held' AND c.holder != 'captain' AND c.claim_by IS NULL AND c.holder != 'merge-queue' AND c.kind_source IS NOT 'host:review' AND NOT EXISTS (SELECT 1 FROM json_each(c.needs_json) n LEFT JOIN cards dep ON dep.id = n.value WHERE dep.state IS NOT 'done') AND NOT EXISTS (SELECT 1 FROM cards q WHERE q.branch_from = c.id AND q.state = 'held' AND q.holder = 'captain') AND (c.snooze_until IS NULL OR c.snooze_until <= ?)`;
const CARD_SELECT = "SELECT c.*, (SELECT COUNT(*) FROM entries e WHERE e.card_id = c.id) AS entry_count FROM cards c";
const parseJson = <T>(raw: unknown, fb: T): T => { if (typeof raw !== "string" || !raw) return fb; try { return JSON.parse(raw) as T; } catch { return fb; } };
const uiJson = (ui: CardUiPayload) => JSON.stringify(CardUiPayloadSchema.parse({ ...ui, promptId: randomUUID() }));

export class CardStore {
  readonly dbPath: string;
  private readonly db: Database;
  readonly mergeQueue: MergeQueue;
  private counter = 0;

  constructor(fleetHome: string, private readonly bus: EventBus, private readonly laneParent: (mate: string) => string = () => "firstmate") {
    this.dbPath = join(fleetHome, "board", "fleet.db");
    this.db = new Database(this.dbPath, { create: true });
    this.db.run("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    this.db.run(SCHEMA_SQL);
    this.mergeQueue = new MergeQueue(this.db, () => this.bus.publish("merge_queue.updated", {}));
    const addCol = (table: string, col: string, def: string, backfill?: string) => {
      if ((this.db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === col)) return;
      this.db.transaction(() => { this.db.run(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`); if (backfill) this.db.run(backfill); })();
    };
    addCol("cards", "initiative_id", "TEXT");
    addCol("cards", "initiative_source", "TEXT NOT NULL DEFAULT 'auto'", "UPDATE cards SET initiative_source = 'manual' WHERE initiative_id IS NOT NULL OR id IN (SELECT card_id FROM events WHERE type = 'card.initiative_updated')");
    addCol("cards", "rigor", "TEXT");
    addCol("cards", "running_since", "INTEGER", "UPDATE cards SET running_since = (SELECT created_at FROM events WHERE type = 'card.claimed' AND card_id = cards.id ORDER BY seq DESC LIMIT 1) WHERE state = 'running'");
    addCol("cards", "kind_source", "TEXT", "UPDATE cards AS review SET kind_source = 'host:review', holder = 'reviewer', project = (SELECT builder.project FROM cards builder WHERE builder.id = review.branch_from) WHERE review.created_by = 'system:review'");
    addCol("card_chases", "chase_count", "INTEGER NOT NULL DEFAULT 0");
    addCol("mate_inbox", "quiet", "INTEGER NOT NULL DEFAULT 0");
    this.db.run("CREATE INDEX IF NOT EXISTS idx_cards_initiative ON cards(initiative_id)");
    this.db.transaction(() => {
      if ((this.db.query("PRAGMA user_version").get() as { user_version: number }).user_version < 1) { this.pruneUndersizedInitiatives(); this.db.run("PRAGMA user_version = 1"); }
    }).immediate();
    this.counter = (this.db.query("SELECT COUNT(*) as c FROM cards").get() as { c: number } | null)?.c ?? 0;
  }

  close() { this.db.close(); }
  private clearChases(id: string) { this.db.query("DELETE FROM card_chases WHERE card_id = ?").run(id); }
  private nextId() { const c = `c-${++this.counter}`; return this.db.query("SELECT 1 FROM cards WHERE id = ?").get(c) ? `c-${Date.now().toString(36)}-${randomUUID().slice(0, 4)}` : c; }

  private patchCard(id: string, cols: Record<string, string | number | null>): Card | null {
    const entries = [...Object.entries(cols), ["updated_at", Date.now()] as const];
    this.db.query(`UPDATE cards SET ${entries.map(([k]) => `${k} = ?`).join(", ")} WHERE id = ?`).run(...entries.map(([, v]) => v), id);
    return this.get(id);
  }

  private emit(type: string, cardId: string | null, payload: Record<string, unknown>, wake?: { readonly mate: string; readonly note: string; readonly coalesceKind?: string; readonly quiet?: boolean }) {
    const ts = Date.now();
    const { lastInsertRowid } = this.db.query("INSERT INTO events (type, card_id, payload_json, created_at) VALUES (?, ?, ?, ?)").run(type, cardId, JSON.stringify(payload), ts);
    if (wake && wake.mate !== "captain" && (!cardId || !this.db.query("SELECT 1 FROM cards WHERE id = ? AND kind_source = 'host:review'").get(cardId))) {
      if (wake.coalesceKind) {
        const match = cardId ? "card_id = ?" : "card_id IS NULL";
        this.db.query(`DELETE FROM mate_inbox WHERE mate = ? AND batch IS NULL AND EXISTS (SELECT 1 FROM events WHERE events.seq = mate_inbox.seq AND type = ? AND ${match})`).run(...(cardId ? [wake.mate, wake.coalesceKind, cardId] : [wake.mate, wake.coalesceKind]));
      }
      this.db.query("INSERT INTO mate_inbox(seq, mate, note, quiet) VALUES (?, ?, ?, ?)").run(lastInsertRowid, wake.mate, type === "review.question" ? wake.note : wake.note.replaceAll(/\s+/gu, " ").slice(0, wake.quiet !== undefined ? 1200 : 240), wake.quiet ? 1 : 0);
    }
    const card = payload.card as Card | undefined;
    const decision = (type === "card.created" || type === "card.held") && payload.sameDecision !== true && card?.state === "held" && card.holder === "captain" ? { seq: Number(lastInsertRowid), ts } : undefined;
    this.bus.publish(type, { cardId, ...payload, ...(cardId && !card ? { card: this.get(cardId) } : {}), ...(decision ? { decision } : {}) });
  }

  enqueueSystemWake(mate: string, type: string, note: string, payload: Record<string, unknown> = {}, coalesce = true) {
    const cardId = typeof payload["cardId"] === "string" ? payload["cardId"] : null;
    this.emit(type, cardId, payload, { mate, note, coalesceKind: coalesce && !cardId ? type : undefined });
  }
  enqueueReviewQuestions = (card: Card, note: string) => this.emit("review.question", card.id, {}, { mate: card.mate, note, coalesceKind: "review.question" });
  pendingWakesByMate = () => (this.db.query("SELECT m.mate, MIN(e.created_at) AS earliest_at, MAX(CASE WHEN m.batch IS NOT NULL THEN 1 ELSE 0 END) AS has_batch FROM mate_inbox m JOIN events e ON e.seq = m.seq WHERE m.quiet = 0 OR m.batch IS NOT NULL GROUP BY m.mate").all() as Array<{ mate: string; earliest_at: number; has_batch: number }>).map((r) => ({ mate: r.mate, earliestAt: r.earliest_at, hasBatch: r.has_batch === 1 }));

  nextWakeBatch(mate: string, pipelineActive?: (id: string) => boolean) {
    return this.db.transaction(() => {
      this.db.query(`DELETE FROM mate_inbox WHERE mate = ? AND seq IN (
        SELECT m.seq FROM mate_inbox m JOIN events e ON e.seq = m.seq JOIN cards c ON c.id = COALESCE(e.card_id, json_extract(e.payload_json, '$.cardId'))
        WHERE (c.state IN ('done','canceled') AND e.type NOT IN ('card.reopened', 'card.done'))
          OR (e.type IN ('card.chased','card.stalled_child') AND (NOT (${CHASE_ELIGIBLE}) OR json_extract(c.verify_json, '$.awaitingReviewAnswers') = 1))
          OR (e.type IN ('review.question','review.question_reminder') AND (c.state != 'held' OR c.holder != m.mate OR json_extract(c.verify_json, '$.awaitingReviewAnswers') IS NOT 1)))`).run(mate, Date.now());
      if (pipelineActive) for (const ch of this.db.query("SELECT m.seq, e.card_id FROM mate_inbox m JOIN events e ON e.seq = m.seq WHERE m.mate = ? AND e.type IN ('card.chased','card.stalled_child')").all(mate) as { seq: number; card_id: string }[]) if (pipelineActive(ch.card_id)) this.db.query("DELETE FROM mate_inbox WHERE seq = ?").run(ch.seq);
      const first = this.db.query("SELECT seq, batch FROM mate_inbox WHERE mate = ? AND (quiet = 0 OR batch IS NOT NULL) ORDER BY batch IS NULL, seq LIMIT 1").get(mate) as { seq: number; batch: number | null } | null;
      if (!first) return null;
      const id = first.batch ?? first.seq;
      if (first.batch === null) this.db.query("UPDATE mate_inbox SET batch = ? WHERE seq IN (SELECT seq FROM mate_inbox WHERE mate = ? ORDER BY quiet, seq LIMIT 20)").run(id, mate);
      return { id, notes: (this.db.query("SELECT note FROM mate_inbox WHERE batch = ? ORDER BY seq").all(id) as Array<{ note: string }>).map((r) => r.note) };
    })();
  }

  acknowledgeWakeBatch(mate: string, id: number, notes: readonly string[]) {
    this.db.transaction(() => {
      const now = Date.now();
      for (const { card_id } of this.db.query("SELECT DISTINCT e.card_id FROM mate_inbox m JOIN events e ON e.seq = m.seq WHERE m.batch = ? AND m.quiet = 0 AND e.card_id IS NOT NULL").all(id) as Array<{ card_id: string }>) {
        this.db.query("INSERT INTO card_chases (card_id, mate, last_chased_at, chase_count) VALUES (?, ?, ?, 0) ON CONFLICT(card_id, mate) DO UPDATE SET last_chased_at = excluded.last_chased_at").run(card_id, mate, now);
      }
      this.db.query("DELETE FROM mate_inbox WHERE batch = ?").run(id);
      this.db.query("INSERT INTO wake_log (mate, batch_id, notes_json, delivered_at) VALUES (?, ?, ?, ?)").run(mate, id, JSON.stringify(notes), now);
    })();
  }

  listRecentWakes = (limit = 40): WakeLogRecord[] => (this.db.query("SELECT id, mate, batch_id, notes_json, delivered_at FROM wake_log ORDER BY delivered_at DESC LIMIT ?").all(limit) as Row[]).map((r) => ({ id: r.id as number, mate: r.mate as string, batchId: r.batch_id as number, notes: parseJson<string[]>(r.notes_json, []), deliveredAt: r.delivered_at as number }));

  enqueueStaleChases(opts?: { readonly pipelineActive?: (id: string) => boolean; readonly baseMs?: number; readonly maxIntervalMs?: number; readonly maxCount?: number; readonly now?: number }): number {
    const now = opts?.now ?? Date.now(), baseMs = opts?.baseMs ?? CHASE_BASE_MS, maxMs = opts?.maxIntervalMs ?? CHASE_MAX_MS, maxCount = opts?.maxCount ?? CHASE_MAX;
    const rows = this.db.query(`SELECT c.id, c.title, c.holder, c.mate, c.updated_at, json_extract(c.verify_json, '$.awaitingReviewAnswers') AS review_pending FROM cards c WHERE ${CHASE_ELIGIBLE} AND NOT EXISTS (SELECT 1 FROM gate_checkpoints g WHERE g.card_id = c.id AND g.kind = 'merge') AND c.updated_at <= ?`).all(now, now - Math.min(baseMs, REVIEW_REMINDER_MS)) as Array<{ id: string; title: string; holder: string; mate: string; updated_at: number; review_pending: number | null }>;
    const hasPending = (id: string, m: string) => Boolean(this.db.query("SELECT 1 FROM mate_inbox m JOIN events e ON e.seq = m.seq WHERE m.mate = ? AND m.quiet = 0 AND e.card_id = ? LIMIT 1").get(m, id));
    const prevChase = (id: string, m: string) => this.db.query("SELECT last_chased_at, chase_count FROM card_chases WHERE card_id = ? AND mate = ?").get(id, m) as { last_chased_at: number; chase_count: number } | null;
    const upsert = (id: string, m: string, n: number) => this.db.query("INSERT INTO card_chases (card_id, mate, last_chased_at, chase_count) VALUES (?, ?, ?, ?) ON CONFLICT(card_id, mate) DO UPDATE SET last_chased_at = excluded.last_chased_at, chase_count = excluded.chase_count").run(id, m, now, n);
    let count = 0;
    this.db.transaction(() => {
      for (const r of rows) {
        if (opts?.pipelineActive?.(r.id) || hasPending(r.id, r.holder)) continue;
        if (r.review_pending) {
          if (now - Math.max(prevChase(r.id, r.holder)?.last_chased_at ?? 0, r.updated_at) >= REVIEW_REMINDER_MS) {
            upsert(r.id, r.holder, 0);
            this.emit("review.question_reminder", r.id, {}, { mate: r.holder, note: `${r.id}: Review questions still need your judgment. Use fleet card ${r.id} --full to see the findings and decisions.` });
            count++;
          }
          continue;
        }
        if (r.updated_at > now - baseMs) continue;
        const ageMs = now - r.updated_at, mins = Math.max(1, Math.round(ageMs / 60_000)), prev = prevChase(r.id, r.holder);
        let holderChases = prev?.chase_count ?? 0;
        if (now - (prev?.last_chased_at ?? r.updated_at) >= Math.min(baseMs * 2 ** holderChases, maxMs)) {
          const parent = this.parentMate(r.holder);
          if (holderChases >= maxCount && parent) { this.hold(r.id, parent, { by: "system:chase", reason: `Held by ${r.holder} for ${mins}m across ${holderChases} reminders without action.` }); count++; continue; }
          holderChases = Math.min(holderChases + 1, maxCount);
          upsert(r.id, r.holder, holderChases);
          this.emit("card.chased", r.id, { holder: r.holder, ageMs, attempt: holderChases, nextIntervalMs: Math.min(baseMs * 2 ** holderChases, maxMs) }, { mate: r.holder, note: `${r.id} ${r.title} - reminder #${holderChases}: held in your court for ${mins}m without action.`, coalesceKind: "card.chased" });
          count++;
        }
        const parent = holderChases >= 1 && ageMs >= baseMs * 3 ? this.parentMate(r.holder) : null;
        if (parent && parent !== "captain" && parent !== r.holder && !hasPending(r.id, parent)) {
          const pPrev = prevChase(r.id, parent), pChases = pPrev?.chase_count ?? 0;
          if (pChases < maxCount && now - (pPrev?.last_chased_at ?? r.updated_at) >= Math.min(baseMs * 3 * 2 ** pChases, maxMs)) {
            upsert(r.id, parent, pChases + 1);
            this.emit("card.stalled_child", r.id, { holder: r.holder, parentMate: parent, ageMs, attempt: pChases + 1 }, { mate: parent, note: `${r.id} ${r.title} - stalled with ${r.holder} for ${mins}m (escalation #${pChases + 1}).`, coalesceKind: "card.stalled_child" });
            count++;
          }
        }
      }
    })();
    return count;
  }

  private mapCard(r: Row): Card {
    const ui = r.card_ui_json ? CardUiPayloadSchema.safeParse(parseJson(r.card_ui_json, null)) : null;
    return {
      id: r.id as string, initiativeSource: r.initiative_source as Card["initiativeSource"], initiativeId: (r.initiative_id as string | null) ?? null, branchFrom: r.branch_from as string | null,
      mate: r.mate as string, title: r.title as string, searchDescription: r.search_description as string, body: r.body as string,
      state: r.state as CardState, holder: r.holder as string, project: r.project as string | null, host: r.host as string | null,
      needs: parseJson<string[]>(r.needs_json, []), conversationId: r.conversation_id as string | null, worktreePath: r.worktree_path as string | null,
      branchName: r.branch_name as string | null, prUrl: r.pr_url as string | null, directResume: r.direct_resume === 1,
      cardUi: ui?.success ? ui.data : null, attachments: parseJson<CardAttachment[]>(r.attachments_json, []), verify: parseJson<VerifySummary | null>(r.verify_json, null),
      snoozeUntil: r.snooze_until as number | null, epoch: r.epoch as number, attempts: r.attempts as number, leaseUntil: r.lease_until as number | null,
      runningSince: r.state === "running" ? (r.running_since ?? r.created_at) as number : null, result: r.result as string,
      rigor: (r.rigor ?? undefined) as Card["rigor"], createdBy: r.created_by as string, kindSource: r.kind_source as Card["kindSource"],
      createdAt: r.created_at as number, updatedAt: r.updated_at as number, entryCount: r.entry_count as number,
    };
  }

  private mapInitiative = (r: Row): Initiative => ({ id: r.id as string, mate: r.mate as string, title: r.title as string, summary: r.summary as string, createdAt: r.created_at as number, updatedAt: r.updated_at as number });
  listInitiatives = (mate?: string): Initiative[] => ((mate ? this.db.query("SELECT * FROM initiatives WHERE mate = ? ORDER BY updated_at DESC").all(mate) : this.db.query("SELECT * FROM initiatives ORDER BY updated_at DESC").all()) as Row[]).map(this.mapInitiative);
  getInitiative = (id: string): Initiative | null => { const r = this.db.query("SELECT * FROM initiatives WHERE id = ?").get(id) as Row | null; return r ? this.mapInitiative(r) : null; };

  upsertInitiative(input: { readonly id?: string; readonly mate: string; readonly title: string; readonly summary?: string }): Initiative {
    const now = Date.now(), id = input.id ?? `init-${randomUUID().slice(0, 8)}`, title = input.title.trim().slice(0, 48) || "Untitled initiative", summary = (input.summary ?? "").trim().slice(0, 160), existing = this.getInitiative(id);
    if (existing) this.db.query("UPDATE initiatives SET title = ?, summary = ?, updated_at = ? WHERE id = ?").run(title, summary || existing.summary, now, id);
    else this.db.query("INSERT INTO initiatives (id, mate, title, summary, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, input.mate, title, summary, now, now);
    const initiative = this.getInitiative(id)!;
    this.emit("initiative.updated", null, { initiative });
    return initiative;
  }

  createInitiativeWithCards(input: { readonly mate: string; readonly title: string; readonly summary?: string }, cardIds: readonly string[], source: Card["initiativeSource"]): Initiative | null {
    return this.db.transaction(() => {
      const ids = [...new Set(cardIds)];
      if (ids.length < 2 || ids.some((id) => { const c = this.get(id); return c?.mate !== input.mate || (source === "auto" && c.initiativeSource === "manual"); })) return null;
      const initiative = this.upsertInitiative(input);
      for (const id of ids) this.assignCardInitiative(id, initiative.id, source);
      return this.getInitiative(initiative.id);
    }).immediate();
  }

  renameInitiative(id: string, title: string, summary?: string): Initiative | null {
    const existing = this.getInitiative(id);
    if (!existing) return null;
    this.db.query("UPDATE initiatives SET title = ?, summary = ?, updated_at = ? WHERE id = ?").run(title.trim().slice(0, 48) || existing.title, summary !== undefined ? summary.trim().slice(0, 160) : existing.summary, Date.now(), id);
    const initiative = this.getInitiative(id)!;
    this.emit("initiative.updated", null, { initiative });
    return initiative;
  }

  deleteInitiative(id: string): boolean {
    return this.db.transaction(() => {
      if (!this.getInitiative(id)) return false;
      this.db.query("UPDATE cards SET initiative_id = NULL WHERE initiative_id = ?").run(id);
      this.db.query("DELETE FROM initiatives WHERE id = ?").run(id);
      this.emit("initiative.deleted", null, { id });
      return true;
    })();
  }

  pruneUndersizedInitiatives(mate?: string) {
    this.db.transaction(() => {
      for (const { id } of this.db.query(`SELECT i.id FROM initiatives i WHERE ${mate === undefined ? "" : "i.mate = ? AND "}(SELECT COUNT(*) FROM cards c WHERE c.initiative_id = i.id) < 2`).all(...(mate === undefined ? [] : [mate])) as Array<{ id: string }>) this.deleteInitiative(id);
    }).immediate();
  }

  assignCardInitiative(cardId: string, initiativeId: string | null, source: Card["initiativeSource"] = "manual"): Card | null {
    const current = this.get(cardId);
    if (!current || (source === "auto" && current.initiativeSource === "manual")) return null;
    if (initiativeId !== null && this.getInitiative(initiativeId)?.mate !== current.mate) throw new Error(`Initiative ${initiativeId} not found for ${current.mate}.`);
    const card = this.patchCard(cardId, { initiative_id: initiativeId, initiative_source: source })!;
    if (initiativeId) { this.db.query("UPDATE initiatives SET updated_at = ? WHERE id = ?").run(Date.now(), initiativeId); this.emit("initiative.updated", null, { initiative: this.getInitiative(initiativeId) }); }
    this.emit("card.initiative_updated", cardId, { card, initiativeId });
    return card;
  }

  private createsCycle(cardId: string, depIds: readonly string[]): boolean {
    const visited = new Set<string>(), stack = [...depIds];
    while (stack.length) {
      const cur = stack.pop()!;
      if (cur === cardId) return true;
      if (visited.has(cur)) continue;
      visited.add(cur);
      const r = this.db.query("SELECT needs_json FROM cards WHERE id = ?").get(cur) as { needs_json: string } | null;
      if (r) stack.push(...parseJson<string[]>(r.needs_json, []));
    }
    return false;
  }

  addNeeds(cardId: string, depIds: readonly string[]): Card {
    return this.db.transaction(() => {
      const card = this.get(cardId);
      if (!card) throw new Error(`Card ${cardId} not found.`);
      if (card.state === "done" || card.state === "canceled") throw new Error(`Cannot add dependencies to closed card ${cardId}.`);
      const uniqueNew = [...new Set(depIds.map((d) => d.trim()).filter(Boolean))];
      for (const depId of uniqueNew) if (!this.get(depId)) throw new Error(`Dependency card ${depId} not found.`);
      const merged = [...new Set([...card.needs, ...uniqueNew])];
      if (this.createsCycle(cardId, merged)) throw new Error(`Adding dependencies [${uniqueNew.join(", ")}] to ${cardId} would create a cycle.`);
      const wait = merged.some((d) => this.get(d)?.state !== "done") && (card.state === "held" || card.state === "queued");
      const updated = this.patchCard(cardId, { needs_json: JSON.stringify(merged), ...(wait ? { state: "waiting", claim_by: null, lease_until: null } : {}) })!;
      this.emit("card.needs_updated", cardId, { card: updated, needs: merged });
      return updated;
    })();
  }

  listDependents = (cardId: string): Card[] => (this.db.query(`${CARD_SELECT} WHERE EXISTS (SELECT 1 FROM json_each(c.needs_json) n WHERE n.value = ?) ORDER BY c.updated_at DESC`).all(cardId) as Row[]).map((r) => this.mapCard(r));

  create(input: CreateCardInput): Card {
    return this.db.transaction(() => {
      const now = Date.now(), id = input.id ?? this.nextId(), needs = [...new Set((input.needs ?? []).map((n) => n.trim()).filter(Boolean))];
      if (needs.includes(id)) throw new Error(`Card ${id} cannot depend on itself.`);
      const hasUnmet = needs.some((n) => (this.db.query("SELECT state FROM cards WHERE id = ?").get(n) as { state: CardState } | null)?.state !== "done");
      const state: CardState = input.state ?? (hasUnmet ? "waiting" : input.project ? "queued" : "held"), holder = input.holder ?? input.mate;
      if (input.mate === "captain") throw new Error("Cards must belong to a mate.");
      if (holder === "captain" || (state === "held" && input.kindSource !== "host:review")) this.requireClimb(input.mate, input.mate, holder, input.createdBy ?? input.mate);
      this.db.query("INSERT INTO cards (id, initiative_id, initiative_source, branch_from, mate, title, search_description, body, state, holder, project, host, needs_json, direct_resume, card_ui_json, attachments_json, created_by, created_at, updated_at, rigor, kind_source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        id, input.initiativeId ?? null, input.initiativeSource ?? (input.initiativeId ? "manual" : "auto"), input.branchFrom ?? null, input.mate, input.title, (input.searchDescription ?? "").slice(0, 140),
        input.body, state, holder, input.project ?? null, input.host ?? null, JSON.stringify(needs), input.directResume === false ? 0 : 1,
        input.cardUi ? uiJson(input.cardUi) : null, JSON.stringify(input.attachments ?? []), input.createdBy ?? input.mate, now, now, input.rigor ?? null, input.kindSource ?? null,
      );
      const card = this.get(id)!;
      this.emit("card.created", id, { card }, state === "held" && holder !== card.createdBy ? { mate: holder, note: `${id} ${card.title} - delegated by ${card.createdBy}: ${card.body}` } : undefined);
      return card;
    })();
  }

  get = (id: string): Card | null => { const r = this.db.query(`${CARD_SELECT} WHERE c.id = ?`).get(id) as Row | null; return r ? this.mapCard(r) : null; };

  list(filter?: { readonly state?: CardState; readonly holder?: string; readonly mate?: string; readonly initiativeId?: string | null; readonly query?: string }): Card[] {
    const clauses: string[] = [], params: (string | number)[] = [];
    for (const [k, v] of [["c.state", filter?.state], ["c.holder", filter?.holder], ["c.mate", filter?.mate]] as const) if (v) { clauses.push(`${k} = ?`); params.push(v); }
    if (filter?.initiativeId !== undefined) clauses.push(filter.initiativeId === null ? "c.initiative_id IS NULL" : (params.push(filter.initiativeId), "c.initiative_id = ?"));
    if (filter?.query?.trim()) { const q = `%${filter.query.trim().toLowerCase()}%`; clauses.push("(LOWER(c.title) LIKE ? OR LOWER(c.search_description) LIKE ? OR LOWER(c.body) LIKE ?)"); params.push(q, q, q); }
    return (this.db.query(`${CARD_SELECT} ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""} ORDER BY c.updated_at DESC`).all(...params) as Row[]).map((r) => this.mapCard(r));
  }

  listInbox(mode: "active" | "snoozed" | "all" = "active"): Card[] {
    const now = Date.now(), cards = this.list({ state: "held", holder: "captain" });
    return mode === "all" ? cards : cards.filter((c) => (mode === "snoozed" ? c.snoozeUntil !== null && c.snoozeUntil > now : c.snoozeUntil === null || c.snoozeUntil <= now));
  }

  getPulse(): FleetPulse {
    const now = Date.now(), p = { working: 0, needsYou: 0, snoozed: 0, queued: 0, waiting: 0, done: 0 };
    for (const c of this.list()) {
      if (c.state === "running") p.working++; else if (c.state === "queued") p.queued++; else if (c.state === "waiting") p.waiting++; else if (c.state === "done") p.done++;
      else if (c.state === "held" && c.holder === "captain") { if (c.snoozeUntil !== null && c.snoozeUntil > now) p.snoozed++; else p.needsYou++; }
    }
    return p;
  }

  assignCardProject(id: string, project: string): Card | null {
    const changed = this.db.query("UPDATE cards SET project = ?, kind_source = CASE WHEN conversation_id IS NULL AND worktree_path IS NULL AND host IS NULL AND created_by != 'system:review' THEN COALESCE(kind_source, 'mate:emit') ELSE kind_source END WHERE id = ? AND project IS NULL").run(project, id).changes;
    const card = this.get(id);
    if (changed && card) this.emit("card.updated", id, { card });
    return card;
  }

  backfillDecisionProjects(projects: readonly { readonly id: string; readonly name: string }[]) {
    const cards = this.list(), byId = new Map(cards.map((c) => [c.id, c])), tasks = cards.filter((c) => c.project && !c.cardUi && !c.kindSource);
    const update = this.db.query("UPDATE cards SET project = ?, kind_source = COALESCE(kind_source, ?) WHERE id = ? AND project IS NULL");
    this.db.transaction(() => {
      for (const card of cards) {
        if (card.project || card.kindSource === "mate:emit" || ["queued", "running", "waiting"].includes(card.state)) continue;
        const review = card.createdBy === "system:review";
        if (!review && !card.cardUi) continue;
        const text = [card.title, card.body, card.cardUi?.summary].join("\n"), related = referencedCards(text).flatMap((id) => byId.get(id) ?? []);
        if (!related.some((c) => c.project)) related.push(...tasks.filter((c) => c.mate === card.mate && c.createdAt <= card.createdAt && mentionsTaskTitle(text, c.title)));
        const project = card.cardUi?.pendingChange?.repoId ?? decisionProject({ projects, parent: card.branchFrom ? byId.get(card.branchFrom) : null, related, text });
        if (project) update.run(project, !review && !card.conversationId && !card.worktreePath && !card.host ? "mate:emit" : null, card.id);
      }
    })();
  }

  updateCardUi(id: string, patch: Partial<CardUiPayload>): Card | null {
    const existing = this.get(id);
    if (!existing) return null;
    const card = this.patchCard(id, { card_ui_json: JSON.stringify(CardUiPayloadSchema.parse({ ...existing.cardUi, ...patch, uiState: { ...existing.cardUi?.uiState, ...patch.uiState } })) })!;
    this.emit("card.ui_updated", id, { card });
    return card;
  }
  updateUiState = (id: string, statePatch: Record<string, unknown>) => this.updateCardUi(id, { uiState: statePatch });

  updateExecution(id: string, patch: { readonly host?: string; readonly rigor?: Card["rigor"]; readonly conversationId?: string | null; readonly worktreePath?: string | null; readonly branchName?: string | null; readonly prUrl?: string | null; readonly verify?: VerifySummary | null }): Card | null {
    if (!this.get(id)) return null;
    const cols: Record<string, string | number | null> = {};
    for (const [k, col] of [["host", "host"], ["conversationId", "conversation_id"], ["worktreePath", "worktree_path"], ["branchName", "branch_name"], ["prUrl", "pr_url"], ["rigor", "rigor"]] as const) if (patch[k] !== undefined) cols[col] = patch[k] ?? null;
    if (patch.verify !== undefined) cols.verify_json = patch.verify ? JSON.stringify(patch.verify) : null;
    return this.db.transaction(() => {
      const card = this.patchCard(id, cols)!;
      this.emit("card.updated", id, { card });
      if (patch.verify?.status === "merged" || patch.verify?.status === "failed") this.emit(patch.verify.status === "merged" ? "merge.landed" : "card.failed", id, { card });
      return card;
    })();
  }

  addAttachment(id: string, attachment: CardAttachment): Card | null {
    const existing = this.get(id);
    if (!existing) return null;
    const card = this.patchCard(id, { attachments_json: JSON.stringify([...existing.attachments, attachment]) })!;
    this.emit("card.updated", id, { card });
    return card;
  }

  addEntry(cardId: string, input: { readonly by: string; readonly kind: EntryKind; readonly text: string; readonly internal?: boolean; readonly meta?: Record<string, unknown> | null }, inbox?: { mate: string; note: string; quiet: boolean } | null): Entry {
    const id = `e-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`, now = Date.now();
    this.db.query("INSERT INTO entries (id, card_id, by, kind, text, internal, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(id, cardId, input.by, input.kind, input.text, input.internal ? 1 : 0, input.meta ? JSON.stringify(input.meta) : null, now);
    this.db.query("UPDATE cards SET updated_at = ? WHERE id = ?").run(now, cardId);
    if (!input.internal) this.clearChases(cardId);
    const entry: Entry = { id, cardId, by: input.by, kind: input.kind, text: input.text, internal: Boolean(input.internal), meta: input.meta ?? null, createdAt: now };
    const card = this.get(cardId);
    const wake = !input.internal && input.by === "captain" && card
      ? (input.kind === "decision" ? { mate: card.mate, note: `${card.id} captain decision: ${input.text}` } : (input.kind === "reply" || input.kind === "answer") && card.state !== "done" && card.state !== "canceled" && card.holder !== "captain" ? { mate: card.holder, note: `${card.id} ${card.title} - captain replied: ${input.text}` } : undefined)
      : undefined;
    this.emit("entry.posted", cardId, { entry }, inbox === undefined ? wake : inbox ?? undefined);
    return entry;
  }

  listEntries = (cardId: string, includeInternal = true): Entry[] => (this.db.query(`SELECT * FROM entries WHERE card_id = ?${includeInternal ? "" : " AND internal = 0"} ORDER BY created_at ASC, rowid ASC`).all(cardId) as Row[]).map((r) => ({ id: r.id as string, cardId: r.card_id as string, by: r.by as string, kind: r.kind as EntryKind, text: r.text as string, internal: r.internal === 1, meta: parseJson(r.meta_json, null), createdAt: r.created_at as number }));

  listPriorCaptainDecisions(cardId?: string) {
    const ids = new Set<string>();
    if (cardId) {
      const card = this.get(cardId);
      if (!card) return [];
      for (const id of [cardId, ...card.needs, ...this.listDependents(cardId).map((d) => d.id), ...(card.branchFrom ? [card.branchFrom] : [])]) ids.add(id);
      for (const ch of this.db.query("SELECT id FROM cards WHERE branch_from = ?").all(cardId) as Array<{ id: string }>) ids.add(ch.id);
      if (card.initiativeId) for (const p of this.list({ initiativeId: card.initiativeId })) ids.add(p.id);
      if (card.project) for (const r of this.db.query("SELECT id FROM cards WHERE project = ? ORDER BY updated_at DESC LIMIT 20").all(card.project) as Array<{ id: string }>) ids.add(r.id);
    }
    const scope = ids.size ? `AND e.card_id IN (${[...ids].map(() => "?").join(",")})` : "";
    return (this.db.query(`SELECT e.card_id, c.title, e.text, e.created_at FROM entries e JOIN cards c ON c.id = e.card_id WHERE e.by = 'captain' AND e.kind IN ('decision', 'answer') ${scope} ORDER BY e.created_at DESC, e.rowid DESC LIMIT 15`).all(...ids) as Row[]).map((r) => ({ cardId: r.card_id as string, title: r.title as string, decision: r.text as string, createdAt: r.created_at as number }));
  }

  claimNextQueued(allowedHosts?: readonly string[] | null, leaseMs = WORKER_ACTIVE_LEASE_MS, excludeIds?: readonly string[]): Card | null {
    const hosts = allowedHosts?.filter(Boolean) ?? [], excluded = excludeIds?.filter(Boolean) ?? [], clauses = ["state = 'queued'"], params: string[] = [];
    if (hosts.length) { clauses.push(`(host IS NULL OR host IN (${hosts.map(() => "?").join(",")}))`); params.push(...hosts); }
    if (excluded.length) { clauses.push(`id NOT IN (${excluded.map(() => "?").join(",")})`); params.push(...excluded); }
    const row = this.db.query(`SELECT id FROM cards WHERE ${clauses.join(" AND ")} ORDER BY created_at ASC LIMIT 1`).get(...params) as { id: string } | null;
    return row ? this.claimCard(row.id, leaseMs) : null;
  }

  claimCard(id: string, leaseMs = WORKER_ACTIVE_LEASE_MS): Card | null {
    const now = Date.now();
    if (!this.db.query("UPDATE cards SET state = 'running', claim_by = NULL, lease_until = ?, running_since = ?, epoch = epoch + 1, attempts = attempts + 1, updated_at = ? WHERE id = ? AND state = 'queued'").run(now + leaseMs, now, now, id).changes) return null;
    const card = this.get(id)!;
    this.emit("card.claimed", card.id, { card, hostId: card.host });
    return card;
  }

  renewLease = (id: string, leaseMs = WORKER_ACTIVE_LEASE_MS) => this.db.query("UPDATE cards SET lease_until = ?, updated_at = ? WHERE id = ? AND state = 'running'").run(Date.now() + leaseMs, Date.now(), id).changes > 0;
  listExpiredRunning = (now = Date.now()): Card[] => (this.db.query(`${CARD_SELECT} WHERE c.state = 'running' AND c.lease_until IS NOT NULL AND c.lease_until <= ?`).all(now) as Row[]).map((r) => this.mapCard(r));
  gateCheckpoints = <T>(kind: "merge" | "review"): Map<string, T> => new Map((this.db.query("SELECT card_id, data FROM gate_checkpoints WHERE kind = ?").all(kind) as { card_id: string; data: string }[]).map((r) => [r.card_id, JSON.parse(r.data) as T]));
  gateCheckpoint = <T>(cardId: string, kind: "merge" | "review"): T | undefined => { const r = this.db.query("SELECT data FROM gate_checkpoints WHERE card_id = ? AND kind = ?").get(cardId, kind) as { data: string } | null; return r ? JSON.parse(r.data) as T : undefined; };
  checkpointGate(cardId: string, kind: "merge" | "review", data: object | null) {
    if (data) this.db.run("INSERT OR REPLACE INTO gate_checkpoints VALUES (?, ?, ?)", [cardId, kind, JSON.stringify(data)]);
    else this.db.run("DELETE FROM gate_checkpoints WHERE card_id = ? AND kind = ?", [cardId, kind]);
  }

  suspendWorker(id: string, epoch: number, summary?: string) {
    this.db.transaction(() => {
      if (this.db.query("UPDATE cards SET lease_until = NULL WHERE id = ? AND state = 'running' AND epoch = ?").run(id, epoch).changes) {
        this.addEntry(id, { by: "system:shutdown", kind: "status", text: `Worker suspended by daemon shutdown.${summary ? `\nLast transcript update: ${summary}` : ""}` });
      }
    })();
  }

  queue(id: string, opts?: { readonly resetAttempts?: boolean; readonly holder?: string }): Card | null {
    const card = this.patchCard(id, { state: "queued", claim_by: null, lease_until: null, snooze_until: null, ...(opts?.resetAttempts ? { attempts: 0 } : {}), ...(opts?.holder ? { holder: opts.holder } : {}) });
    if (card) { this.clearChases(id); this.emit("card.queued", id, { card }); }
    return card;
  }

  parkForLanding(id: string) {
    const card = this.patchCard(id, { state: "held", holder: "merge-queue", claim_by: null, lease_until: null, snooze_until: null });
    if (!card) throw new Error("Cannot park missing card.");
    this.clearChases(id);
    this.emit("card.held", id, { card, holder: card.holder });
  }

  parentMate = (mate: string) => (mate === "firstmate" ? null : this.laneParent(mate));

  private requireClimb(mate: string, current: string, target: string, by: string) {
    if (target === "captain" && by !== "firstmate" && by !== "captain") throw new Error("Only First Mate may emit to the captain; escalate it one level at a time.");
    if ((target === mate && by === current) || current === target || (current === "firstmate" && target === "captain") || (current !== "captain" && target !== "captain" && this.parentMate(current) === target)) return;
    throw new Error("A hold climbs one level, never down; escalate it one level at a time.");
  }

  hold(id: string, holder: string, opts?: { readonly cardUi?: CardUiPayload; readonly title?: string; readonly searchDescription?: string; readonly reason?: string; readonly by?: string; readonly initiatedBy?: string; readonly failed?: boolean; readonly wakeNote?: string }): Card | null {
    return this.db.transaction(() => {
      const existing = this.get(id);
      if (!existing) return null;
      const by = opts?.by ?? "system:board";
      const ownerReturn = holder === existing.mate && (PIPELINE_ACTORS.has(by) || by === `worker:${id}` || by === "captain");
      const reviewerHold = holder === "reviewer" && by === "system:review" && (existing.kindSource === "host:review" || (existing.createdBy === "system:review" && existing.branchFrom !== null));
      const pullApproval = by === "system:landing" && holder === "captain" && existing.holder === "merge-queue" && existing.verify?.pull?.hold?.kind === "approval";
      const mergeApproval = by === "system:verify" && holder === "captain" && existing.state === "held" && (existing.holder === existing.mate || existing.holder === "merge-queue") && existing.verify?.status === "passed" && !!opts?.cardUi?.mergeApprovalHead && opts.cardUi.mergeApprovalHead === existing.verify.verifiedHead;
      if (!pullApproval && !mergeApproval && (holder === "captain" || !(ownerReturn || reviewerHold))) this.requireClimb(existing.mate, existing.state === "held" ? existing.holder : existing.mate, holder, by);
      if (existing.state !== "held" && holder !== existing.mate && !reviewerHold) throw new Error("Hold with the card's mate first.");
      if (existing.project && (by === `worker:${id}` || by === "system:runner" || opts?.failed)) this.mergeQueue.remove(existing.project, id);
      if (opts?.cardUi && existing.state === "held" && existing.holder === "captain") this.addEntry(id, { by, kind: "status", text: `Superseded pending captain decision: ${existing.cardUi?.summary ?? existing.title}` });
      this.patchCard(id, { state: "held", holder, claim_by: null, lease_until: null, snooze_until: null, card_ui_json: opts?.cardUi ? uiJson(opts.cardUi) : existing.cardUi ? JSON.stringify(existing.cardUi) : null, ...(opts?.title !== undefined ? { title: opts.title } : {}), ...(opts?.searchDescription !== undefined ? { search_description: opts.searchDescription.slice(0, 140) } : {}), ...(reviewerHold ? { kind_source: "host:review" } : {}) });
      this.clearChases(id);
      if (opts?.reason) this.addEntry(id, { by, kind: "escalation", text: opts.reason });
      const card = this.get(id)!;
      if (opts?.failed) this.emit("card.failed", id, { card });
      const sameDecision = holder === "captain" && existing.state === "held" && existing.holder === holder && !opts?.cardUi;
      this.emit("card.held", id, { card, holder, ...(sameDecision ? { sameDecision } : {}) }, holder !== "captain" && by !== holder && opts?.initiatedBy !== holder ? { mate: holder, note: opts?.wakeNote ?? `${id} ${card.title} - ${by}: ${opts?.reason || "Ready for review."}` } : undefined);
      return card;
    })();
  }

  recordWorkerReport(id: string, epoch: number, input: WorkerReport, opts?: { cardUi?: CardUiPayload; synthetic?: boolean }): Card | null {
    return this.db.transaction(() => {
      const live = this.get(id);
      if (!live || live.state !== "running" || live.epoch !== epoch) return null;
      const { summary, ...fields } = input, effect = REPORT_EFFECTS[input.status], patch: Record<string, string | number | null> = {};
      if (input.pr) patch.pr_url = input.pr;
      if (effect !== "continue") {
        Object.assign(patch, { state: "held", holder: live.mate, lease_until: null, claim_by: null, snooze_until: null });
        if (effect === "verify") {
          const pull = live.verify?.pull;
          if (pull && input.commit && input.commit !== pull.head) Object.assign(patch, { card_ui_json: null, verify_json: JSON.stringify({ status: "running", reviewRounds: 0, updatedAt: Date.now(), pull: { ...pull, hold: undefined } } satisfies VerifySummary) });
        } else if (live.project) this.mergeQueue.remove(live.project, id);
        if (opts?.cardUi) patch.card_ui_json = uiJson(opts.cardUi);
      }
      const card = Object.keys(patch).length ? this.patchCard(id, patch)! : live, report: RecordedReport = { ...fields, epoch, stateAfter: card.state }, by = opts?.synthetic ? "system:runner" : `worker:${id}`;
      if (effect === "verify" && card.project) this.checkpointGate(id, "merge", { epoch, state: card.state, holder: card.holder, options: {}, settlingWorker: true });
      this.addEntry(id, { by, kind: "report", text: summary, meta: { report } }, effect === "verify" ? undefined : { mate: card.mate, note: formatReportLine(card.id, summary, report), quiet: !reportWakesMate(report.status) });
      const updated = this.get(id)!;
      if (input.status === "failed") this.emit("card.failed", id, { card: updated });
      if (effect !== "continue") this.emit("card.held", id, { card: updated, holder: updated.holder });
      else if (input.pr) this.emit("card.updated", id, { card: updated });
      return updated;
    })();
  }

  snooze(id: string, snoozeUntil: number | null, reason?: string): Card | null {
    if (!this.get(id)) return null;
    const targetUntil = snoozeUntil ?? Date.now() + 365 * 86_400_000;
    this.patchCard(id, { snooze_until: targetUntil });
    this.clearChases(id);
    if (reason) this.addEntry(id, { by: "captain", kind: "status", text: `Deferred: ${reason}`, internal: true });
    const card = this.get(id)!;
    this.emit("card.snoozed", id, { card, snoozeUntil: targetUntil });
    return card;
  }

  unsnooze(id: string): Card | null {
    return this.db.transaction(() => {
      const card = this.patchCard(id, { snooze_until: null });
      if (card) {
        this.clearChases(id);
        this.emit("card.unsnoozed", id, { card }, card.state === "held" && card.holder !== "captain" ? { mate: card.holder, note: `${card.id} ${card.title} - snooze expired; back in your court.` } : undefined);
      }
      return card;
    })();
  }

  resurfaceExpiredSnoozes = (): Card[] => (this.db.query("SELECT id FROM cards WHERE state = 'held' AND snooze_until IS NOT NULL AND snooze_until <= ?").all(Date.now()) as Array<{ id: string }>).map((r) => this.unsnooze(r.id)).filter((c): c is Card => c !== null);

  private settleReviewChildren(parentId: string, state: "done" | "canceled", result: string) {
    for (const ch of this.db.query("SELECT id FROM cards WHERE branch_from = ? AND created_by = 'system:review' AND state NOT IN ('done', 'canceled')").all(parentId) as Array<{ id: string }>) {
      this.patchCard(ch.id, { state, result, claim_by: null, lease_until: null, snooze_until: null });
      this.clearChases(ch.id);
      const child = this.get(ch.id)!;
      this.emit(state === "done" ? "card.done" : "card.canceled", ch.id, state === "done" ? { card: child, result } : { card: child, reason: result });
    }
  }

  closeCard(id: string, result: string, by = "firstmate") {
    return this.db.transaction(() => {
      if (!this.get(id)) return null;
      this.patchCard(id, { state: "done", result, claim_by: null, lease_until: null, snooze_until: null });
      this.clearChases(id);
      if (result) this.addEntry(id, { by, kind: "status", text: result });
      const card = this.get(id)!;
      this.emit("card.done", id, { card, result }, by === "system:landing" ? { mate: card.mate, note: `${id} landed: ${result}`, quiet: true } : undefined);
      this.settleReviewChildren(id, "done", `Parent card ${id} completed.`);
      const unlocked: Card[] = [];
      for (const c of this.list({ state: "waiting" })) {
        if (!c.needs.includes(id) || !c.needs.every((n) => this.get(n)?.state === "done")) continue;
        const next = c.project ? this.queue(c.id) : this.hold(c.id, c.mate, { by: "board", reason: `All prerequisite tasks (${c.needs.join(", ")}) finished.` });
        if (next) unlocked.push(next);
      }
      return { card, unlocked };
    })();
  }

  cancelCard = (id: string, reason: string, by = "captain", opts?: { readonly cancelExclusiveNeeds?: boolean }) => this.db.transaction(() => this.cancelInTx(id, reason, by, opts))();

  private cancelInTx(id: string, reason: string, by: string, opts?: { readonly cancelExclusiveNeeds?: boolean }): { readonly card: Card; readonly canceledDeps: Card[]; readonly impactedDependents: Card[] } | null {
    const existing = this.get(id);
    if (!existing) return null;
    this.patchCard(id, { state: "canceled", result: reason, claim_by: null, lease_until: null, snooze_until: null });
    this.clearChases(id);
    if (reason) this.addEntry(id, { by, kind: "status", text: `Canceled: ${reason}` });
    this.settleReviewChildren(id, "canceled", `Parent card ${id} canceled.`);
    const impactedDependents: Card[] = [], canceledDeps: Card[] = [];
    for (const c of this.list({ state: "waiting" })) {
      if (!c.needs.includes(id)) continue;
      this.patchCard(c.id, { state: "held", holder: c.mate, claim_by: null, lease_until: null });
      this.addEntry(c.id, { by: "board", kind: "status", text: `Prerequisite ${id} was canceled (${reason || "no reason"}).` });
      const held = this.get(c.id)!;
      this.emit("card.dependency_canceled", c.id, { card: held, canceledNeed: id }, { mate: held.mate, note: `${held.id} ${held.title} - prerequisite ${id} was canceled (${reason || "no reason"}).` });
      impactedDependents.push(held);
    }
    if (opts?.cancelExclusiveNeeds && existing.needs.length) {
      const open = this.list().filter((c) => c.id !== id && c.state !== "done" && c.state !== "canceled");
      for (const needId of existing.needs) {
        const need = this.get(needId);
        if (!need || need.state === "done" || need.state === "canceled" || open.some((o) => o.needs.includes(needId))) continue;
        const res = this.cancelInTx(needId, `Dependent card ${id} canceled`, by, opts);
        if (res) canceledDeps.push(res.card, ...res.canceledDeps);
      }
    }
    const card = this.get(id)!;
    this.emit("card.canceled", id, { card, reason });
    return { card, canceledDeps, impactedDependents };
  }

  listCaptainDecisions({ since, before = Number.MAX_SAFE_INTEGER, mate, includeOpen }: { since: number; before?: number; mate?: string; includeOpen?: boolean }): CaptainDecision[] {
    const rows = this.db.query(`SELECT seq, created_at AS ts, json_extract(payload_json, '$.card') AS card FROM events
      WHERE ${CAPTAIN_DECISION_EVENT} AND created_at >= $since AND created_at < $before AND ($mate IS NULL OR json_extract(payload_json, '$.card.mate') = $mate)
      ${includeOpen ? `UNION ALL SELECT e.seq, e.created_at, json_extract(e.payload_json, '$.card') FROM cards c
        JOIN events e ON e.seq = (SELECT seq FROM events WHERE card_id = c.id AND ${CAPTAIN_DECISION_EVENT} ORDER BY seq DESC LIMIT 1)
        WHERE c.state = 'held' AND c.holder = 'captain' AND e.created_at < $since` : ""}
      ORDER BY seq`).all({ $since: since, $before: before, $mate: mate ?? null }) as { seq: number; ts: number; card: string }[];
    return rows.map((row) => ({ ...row, card: JSON.parse(row.card) as Card }));
  }

  recentEvents = (limit = 60): BoardEvent[] => (this.db.query("SELECT * FROM events ORDER BY seq DESC LIMIT ?").all(limit) as Row[]).map((r) => ({ seq: r.seq as number, type: r.type as string, cardId: r.card_id as string | null, payload: parseJson(r.payload_json, {}), createdAt: r.created_at as number }));
}
