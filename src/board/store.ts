import { cardLabel, displayCardRefs } from "./cardIds.ts";
import type { ProjectBrowser } from "../browser/host.ts";
import type { RepeatQuestion, RepeatTarget } from "../decisions/repeat.ts";
import { sameSecretRequest } from "../ui/openIntelligentUi.tsx";
import { retiredSelector, TriggerStore } from "./triggers.ts";
import { CaptainPresence } from "./presence.ts";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  CardPlanSnapshotSchema, CardUiPayloadSchema, EventBus, formatReportLine, latestWorkerReport, REPORT_EFFECTS, reportIsTerminal,
  type BoardEvent, type Card, type CardAttachment, type CardForkMeta, type CardPlanSnapshot, type CardQa, type CardState, type CardUiPayload,
  type DeployWatch, type Entry, type EntryKind, type FleetPulse, type InboxRowIcon, type Initiative, type RecordedReport, type SessionFork, type SessionForkStatus, type WakeLogRecord, type WorkerReport, type WorkerStatus,
} from "./types.ts";

type Row = Record<string, unknown>;
export interface WakeBatch {
  readonly batchId: number; readonly notes: readonly string[]; readonly terminal: boolean; readonly cardIds: readonly string[];
}
type WakeSnapshot = { retry: number; card_updated_at: number | null; card_entries: number | null };
type WakeRow = WakeSnapshot & { seq: number; note: string; quiet: number; terminal: number; type: string; card_id: string | null; afk_delay: number; created_at: number };
type WakeNotice = { mate: string; note: string; quiet?: boolean; terminal?: boolean; afkDelay?: number; coalesceKind?: string };
const AFK_WORK_MS = 2 * 60_000, AFK_FYI_MS = 15 * 60_000;
const reportDelay: Partial<Record<WorkerReport["status"], number>> = {
  "ready-to-merge": AFK_WORK_MS, "needs-decision": AFK_WORK_MS, done: AFK_WORK_MS, merged: AFK_FYI_MS, watching: AFK_FYI_MS,
};
export const browserDoneRequired = "Use Take over browser, then Done (hand back). First Mate can close a request resolved in chat before takeover.";
const browserHandoffTitle = (workerId?: string) => `Take over ${workerId ? `card ${cardLabel(workerId)}` : "First Mate"}’s browser`;
const WAKE_SELECT = "SELECT m.*, e.type, e.card_id, e.created_at FROM mate_inbox m JOIN events e ON e.seq = m.seq";
const heldBy = (card: Card, mate: string) => card.state === "held" && card.holder === mate && (card.snoozeUntil ?? 0) <= Date.now();
const untouched = (card: Card, mate: string, row: WakeSnapshot) => heldBy(card, mate) && card.updatedAt === row.card_updated_at && card.entryCount === row.card_entries;
export const DEFAULT_WAKE_GAP_MS = 15_000;
export const WORKER_ACTIVE_LEASE_MS = 3 * 60_000, WORKER_TOOL_LEASE_MS = 15 * 60_000, MAX_WORKER_ATTEMPTS = 3;

interface CreateCardInput {
  readonly sharedBrowser?: boolean;
  readonly conversationId?: string | null;
  readonly worktreePath?: string | null;
  readonly branchName?: string | null;
  readonly forkMeta?: CardForkMeta | null;
  readonly initiativeSource?: Card["initiativeSource"]; readonly id?: string; readonly initiativeId?: string | null;
  readonly branchFrom?: string | null; readonly mate: string; readonly title: string; readonly searchDescription?: string; readonly body: string;
  readonly state?: CardState; readonly holder?: string; readonly project?: string | null; readonly host?: string | null;
  readonly needs?: readonly string[]; readonly cardUi?: CardUiPayload | null;
  readonly attachments?: readonly CardAttachment[]; readonly createdBy?: string; readonly kindSource?: Card["kindSource"];
  readonly captainMsgId?: number | null; readonly repeatTargets?: readonly RepeatTarget[];
}

const rowToEntry = (r: Row): Entry => ({ id: r.id as string, cardId: r.card_id as string, by: r.by as string, kind: r.kind as EntryKind, text: r.text as string, internal: Boolean(r.internal), meta: parseJson<Record<string, unknown> | null>(r.meta_json, null), createdAt: r.created_at as number });

const formatQaQuestion = (entry: Entry): string => {
  const raw = entry.meta?.annotations;
  const annotations = Array.isArray(raw) ? raw.filter((item): item is { targetLabel?: unknown; comment?: unknown } => Boolean(item && typeof item === "object")) : [];
  if (!annotations.length) return entry.text.trim();
  const lines = annotations.flatMap((pin) => {
    const comment = typeof pin.comment === "string" ? pin.comment.trim() : "";
    if (!comment) return [];
    const target = typeof pin.targetLabel === "string" && pin.targetLabel.trim() ? pin.targetLabel.trim() : "";
    return [target ? `${target}: ${comment}` : comment];
  });
  const tail = entry.text.split("\n").filter((line) => !line.startsWith("Annotations (") && !line.startsWith("[Visual annotations on ") && !/^\d+\.\s+\[/u.test(line)).join("\n").trim();
  if (tail) lines.push(tail);
  return lines.join("\n").trim() || entry.text.trim();
};

const normalizeAttachments = (raw: unknown): CardAttachment[] =>
  Array.isArray(raw) ? raw.map((a: Partial<CardAttachment>) => ({ id: a?.id ?? "", name: a?.name ?? "", mimeType: typeof a?.mimeType === "string" && a.mimeType ? a.mimeType : "application/octet-stream", url: a?.url ?? "", size: typeof a?.size === "number" ? a.size : 0, createdAt: typeof a?.createdAt === "number" ? a.createdAt : 0 })) : [];
const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS initiatives (id TEXT PRIMARY KEY, mate TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_initiatives_mate ON initiatives(mate, updated_at DESC);
CREATE TABLE IF NOT EXISTS cards (
  id TEXT PRIMARY KEY, initiative_id TEXT, initiative_source TEXT NOT NULL DEFAULT 'auto', branch_from TEXT, mate TEXT NOT NULL, title TEXT NOT NULL,
  search_description TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT '', state TEXT NOT NULL, holder TEXT NOT NULL, project TEXT, host TEXT,
  needs_json TEXT NOT NULL DEFAULT '[]', conversation_id TEXT, worktree_path TEXT, branch_name TEXT, pr_url TEXT,
  card_ui_json TEXT, plan_json TEXT, attachments_json TEXT NOT NULL DEFAULT '[]', worker_status TEXT, captain_msg_id INTEGER, repeat_targets_json TEXT,
  snooze_until INTEGER, epoch INTEGER NOT NULL DEFAULT 1, attempts INTEGER NOT NULL DEFAULT 0, claim_by TEXT, lease_until INTEGER,
  running_since INTEGER, result TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL DEFAULT 'firstmate', kind_source TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cards_state_holder ON cards(state, holder);
CREATE TABLE IF NOT EXISTS entries (id TEXT PRIMARY KEY, card_id TEXT NOT NULL, by TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, internal INTEGER NOT NULL DEFAULT 0, meta_json TEXT, repeat_question_json TEXT, created_at INTEGER NOT NULL, FOREIGN KEY (card_id) REFERENCES cards(id) ON DELETE CASCADE);
CREATE INDEX IF NOT EXISTS idx_entries_card ON entries(card_id, created_at);
CREATE TABLE IF NOT EXISTS mate_inbox (seq INTEGER PRIMARY KEY, mate TEXT NOT NULL, note TEXT NOT NULL, batch INTEGER, quiet INTEGER NOT NULL DEFAULT 0, terminal INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS idx_mate_inbox ON mate_inbox(mate, seq);
CREATE TABLE IF NOT EXISTS wake_log (id INTEGER PRIMARY KEY AUTOINCREMENT, mate TEXT NOT NULL, batch_id INTEGER NOT NULL, notes_json TEXT NOT NULL, delivered_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_wake_log_delivered ON wake_log(delivered_at DESC);
CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, card_id TEXT, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS session_forks (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, parent_conv_id TEXT NOT NULL, fork_at INTEGER NOT NULL,
  conversation_id TEXT NOT NULL, optchat_scope TEXT NOT NULL, project TEXT, host TEXT, worktree_path TEXT,
  branch_name TEXT, card_id TEXT, status TEXT NOT NULL DEFAULT 'active', handback_summary TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_forks_status ON session_forks(status, updated_at DESC);`;

const CARD_SELECT = "SELECT c.*, (SELECT COUNT(*) FROM entries e WHERE e.card_id = c.id) AS entry_count FROM cards c";
const NEEDS_MET = "NOT EXISTS (SELECT 1 FROM json_each(c.needs_json) n LEFT JOIN cards dep ON dep.id = n.value WHERE dep.state IS NOT 'done' AND dep.watch_json IS NULL)";
const parseJson = <T>(raw: unknown, fb: T): T => { if (typeof raw !== "string" || !raw) return fb; try { return JSON.parse(raw) as T; } catch { return fb; } };
const freshPromptUi = (holder: string, ui?: CardUiPayload) => holder === "captain" && ui ? { ...ui, uiState: {} } : ui;
const uiJson = (ui?: CardUiPayload) => JSON.stringify(CardUiPayloadSchema.parse({ ...ui, promptId: randomUUID() }));

export class CardStore {
  readonly triggers: TriggerStore;
  readonly presence: CaptainPresence;
  readonly dbPath: string;
  onCaptainReply?: (card: Card, entry: Entry, deliver: boolean) => number | null | undefined;
  private readonly db: Database;
  private counter = 0;

  constructor(fleetHome: string, private readonly bus: EventBus, validateProject: (project: string) => void, scrub: (text: string) => string) {
    this.dbPath = join(fleetHome, "board", "fleet.db");
    this.db = new Database(this.dbPath, { create: true });
    this.db.run("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    this.db.run(SCHEMA_SQL);
    this.presence = new CaptainPresence(this.db, bus);
    this.triggers = new TriggerStore(this.db, (trigger, event) => {
      const render = (text: string) => scrub(text.replace(/\{\{event\.([\w.]+)\}\}/gu, (_, path: string) => {
        let value: unknown = event;
        for (const key of path.split(".")) value = value && typeof value === "object" && Object.hasOwn(value, key) ? (value as Row)[key] : undefined;
        return typeof value === "string" || typeof value === "number" ? String(value) : "";
      }));
      const { spec, owner, id } = trigger, note = displayCardRefs(render(spec.note));
      let cardId: string | undefined;
      if (spec.do === "dispatch") {
        validateProject(spec.project!);
        cardId = this.create({ mate: owner, title: note, body: render(spec.body!), project: spec.project, createdBy: `trigger:${id}` }).id;
      }
      this.emit("trigger.fired", null, { id, mate: owner }, { mate: owner, note: cardId ? `${note} (dispatched ${cardLabel(cardId)})` : note, terminal: true });
      return cardId ?? "wake";
    }, () => this.bus.publish("trigger.updated", {}), validateProject);
    const addCol = (table: string, col: string, def: string, backfill?: string) => {
      if ((this.db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === col)) return;
      this.db.transaction(() => { this.db.run(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`); if (backfill) this.db.run(backfill); })();
    };
    addCol("cards", "initiative_id", "TEXT");
    addCol("cards", "initiative_source", "TEXT NOT NULL DEFAULT 'auto'", "UPDATE cards SET initiative_source = 'manual' WHERE initiative_id IS NOT NULL");
    this.db.run("CREATE INDEX IF NOT EXISTS idx_initiative_peers ON cards(mate, created_at DESC, updated_at DESC, id DESC) WHERE initiative_id IS NULL AND initiative_source != 'manual'");
    addCol("cards", "running_since", "INTEGER");
    addCol("cards", "queued_since", "INTEGER", `UPDATE cards SET queued_since = COALESCE((SELECT MAX(created_at) FROM events WHERE card_id = cards.id AND type = 'card.queued'), created_at) WHERE state IN ('queued', 'running')`);
    addCol("cards", "queue_notified", "INTEGER");
    addCol("cards", "kind_source", "TEXT");
    addCol("cards", "worker_status", "TEXT");
    addCol("cards", "shared_browser", "INTEGER NOT NULL DEFAULT 0");
    addCol("cards", "browser_tabs_json", "TEXT");
    addCol("cards", "branch_rename_available", "INTEGER NOT NULL DEFAULT 0");
    addCol("cards", "pending_branch_name", "TEXT");
    addCol("cards", "watch_json", "TEXT");
    addCol("cards", "merge_approval", "INTEGER");
    addCol("cards", "captain_msg_id", "INTEGER");
    addCol("cards", "repeat_targets_json", "TEXT");
    addCol("cards", "plan_json", "TEXT");
    addCol("cards", "fork_meta_json", "TEXT");
    addCol("entries", "repeat_question_json", "TEXT");
    addCol("entries", "pending_decision_delivery", "INTEGER");
    addCol("entries", "decision_state_json", "TEXT");
    addCol("entries", "decision_question", "TEXT");
    addCol("entries", "decision_openui", "TEXT");
    this.db.run("CREATE INDEX IF NOT EXISTS idx_pending_decision_delivery ON entries(created_at) WHERE pending_decision_delivery = 1");
    addCol("mate_inbox", "quiet", "INTEGER NOT NULL DEFAULT 0");
    addCol("mate_inbox", "terminal", "INTEGER NOT NULL DEFAULT 0");
    addCol("mate_inbox", "afk_delay", "INTEGER NOT NULL DEFAULT 0");
    addCol("mate_inbox", "retry", "INTEGER NOT NULL DEFAULT 0");
    addCol("mate_inbox", "retry_at", "INTEGER NOT NULL DEFAULT 0");
    addCol("mate_inbox", "card_updated_at", "INTEGER");
    addCol("mate_inbox", "card_entries", "INTEGER");
    this.db.run("CREATE INDEX IF NOT EXISTS idx_cards_initiative ON cards(initiative_id)");
    this.db.transaction(() => {
      if ((this.db.query("PRAGMA user_version").get() as { user_version: number }).user_version < 1) { this.pruneUndersizedInitiatives(); this.db.run("PRAGMA user_version = 1"); }
      if ((this.db.query("PRAGMA user_version").get() as { user_version: number }).user_version < 2) {
        this.db.run(`UPDATE cards SET card_ui_json = json_set(COALESCE(card_ui_json, '{"uiState":{}}'), '$.promptId', lower(hex(randomblob(16)))) WHERE state = 'held' AND holder = 'captain' AND json_extract(card_ui_json, '$.promptId') IS NULL`);
        this.db.run("PRAGMA user_version = 2");
      }
      if ((this.db.query("PRAGMA user_version").get() as { user_version: number }).user_version < 3) {
        this.db.run("DROP INDEX IF EXISTS idx_captain_decisions_time; DROP INDEX IF EXISTS idx_captain_decisions_card; PRAGMA user_version = 3");
      }
      const inherited = this.db.query(`SELECT c.id, c.title FROM cards c
        WHERE c.state = 'held' AND c.holder NOT IN ('captain', 'firstmate')
          AND (c.snooze_until IS NULL OR c.snooze_until <= ?) AND ${NEEDS_MET}
          AND NOT EXISTS (SELECT 1 FROM mate_inbox m JOIN events e ON e.seq = m.seq WHERE e.card_id = c.id AND m.quiet = 0 AND e.type != 'worker.no_progress'
            AND (m.retry = 0 OR (m.card_updated_at = c.updated_at AND m.card_entries = (SELECT COUNT(*) FROM entries x WHERE x.card_id = c.id))))`).all(Date.now()) as { id: string; title: string }[];
      this.db.run(`
        UPDATE cards SET holder = 'firstmate'
          WHERE state NOT IN ('done', 'canceled') AND holder NOT IN ('firstmate', 'captain') AND NOT (holder = 'worker' AND state != 'held');
        UPDATE cards SET mate = 'firstmate' WHERE state NOT IN ('done', 'canceled') AND mate != 'firstmate';
        UPDATE initiatives SET mate = 'firstmate' WHERE mate != 'firstmate';
        UPDATE triggers SET owner = 'firstmate' WHERE owner != 'firstmate';
        UPDATE mate_inbox SET mate = 'firstmate', batch = NULL WHERE mate != 'firstmate';
      `);
      if ((this.db.query("PRAGMA user_version").get() as { user_version: number }).user_version < 4) {
        const retiredRoutines = (this.db.query("SELECT id, spec FROM triggers WHERE state = 'active' AND json_extract(spec, '$.when') LIKE 'event:%'").all() as { id: string; spec: string }[])
          .filter(t => retiredSelector((JSON.parse(t.spec) as { when: string }).when));
        for (const t of retiredRoutines) this.db.query("UPDATE triggers SET state = 'paused', version = version + 1 WHERE id = ?").run(t.id);
        this.db.run("PRAGMA user_version = 4");
      }
      if ((this.db.query("PRAGMA user_version").get() as { user_version: number }).user_version < 5) {
        this.db.run(`WITH leased AS (
          SELECT id, needs_json, browser_tabs_json FROM cards WHERE browser_tabs_json IS NOT NULL
        ), legacy AS (
          SELECT id, needs_json FROM leased WHERE json_type(browser_tabs_json) = 'array' AND (SELECT COUNT(*) FROM leased) = 1
        )
        UPDATE cards AS task SET card_ui_json = json_set(card_ui_json, '$.browserWorkerId', (
          SELECT legacy.id FROM legacy, json_each(legacy.needs_json) AS need WHERE need.value = task.id
        )) WHERE state = 'held' AND holder = 'captain' AND json_extract(card_ui_json, '$.browserHandoff') IN ('requested', 1)
          AND json_type(card_ui_json, '$.browserWorkerId') IS NULL;
        PRAGMA user_version = 5`);
      }
      for (const card of inherited) this.enqueueSystemWake("firstmate", "card.reassigned", `${cardLabel(card.id)} ${card.title} - inherited hold. Review this card.`, { cardId: card.id }, { terminal: true });
    }).immediate();
    this.counter = (this.db.query("SELECT COUNT(*) as c FROM cards").get() as { c: number } | null)?.c ?? 0;
  }

  close() { this.db.close(); }
  private nextId() { const c = `c-${++this.counter}`; return this.db.query("SELECT 1 FROM cards WHERE id = ?").get(c) ? `c-${Date.now().toString(36)}-${randomUUID().slice(0, 4)}` : c; }

  private patchCard(id: string, cols: Record<string, string | number | null>, placementRetry = false): Card | null {
    if (cols.state === "queued" && !placementRetry) { cols.queued_since = Date.now(); cols.queue_notified = null; }
    if (cols.state === "done" || cols.state === "held" || cols.state === "canceled" || cols.state === "watching") cols.shared_browser = 0;
    const entries = Object.entries(cols);
    this.db.query(`UPDATE cards SET ${[...entries.map(([k]) => `${k} = ?`), "updated_at = MAX(?, updated_at + 1)"].join(", ")} WHERE id = ?`).run(...entries.map(([, v]) => v), Date.now(), id);
    return this.get(id);
  }

  private recordEvent(type: string, cardId: string | null, payload: Record<string, unknown>) {
    return this.db.query("INSERT INTO events (type, card_id, payload_json, created_at) VALUES (?, ?, ?, ?)").run(type, cardId, JSON.stringify(payload), Date.now()).lastInsertRowid;
  }

  private emit(type: string, cardId: string | null, payload: Record<string, unknown>, wake?: WakeNotice) {
    const lastInsertRowid = this.recordEvent(type, cardId, payload);
    if (wake && wake.mate !== "captain") {
      if (wake.coalesceKind) {
        const match = cardId ? "card_id = ?" : "card_id IS NULL";
        this.db.query(`DELETE FROM mate_inbox WHERE mate = ? AND batch IS NULL AND EXISTS (SELECT 1 FROM events WHERE events.seq = mate_inbox.seq AND type = ? AND ${match})`).run(...(cardId ? [wake.mate, wake.coalesceKind, cardId] : [wake.mate, wake.coalesceKind]));
      }
      const delay = type === "wake.untouched" || type === "worker.no_progress" ? AFK_WORK_MS : wake.afkDelay ?? 0;
      this.db.query("INSERT INTO mate_inbox(seq, mate, note, quiet, terminal, afk_delay) VALUES (?, ?, ?, ?, ?, ?)").run(lastInsertRowid, wake.mate, wake.note.slice(0, 1200), wake.quiet ? 1 : 0, wake.terminal ? 1 : 0, delay);
    }
    const card = payload.card as Card | undefined;
    this.bus.publish(type, { cardId, ...payload, ...(cardId && !card ? { card: this.get(cardId) } : {}) });
    return lastInsertRowid;
  }

  enqueueSystemWake(mate: string, type: string, note: string, payload: Record<string, unknown> = {}, opts?: { readonly coalesce?: boolean; readonly terminal?: boolean }) {
    const cardId = typeof payload["cardId"] === "string" ? payload["cardId"] : null;
    const coalesce = opts?.coalesce !== false;
    this.emit(type, cardId, payload, { mate, note, coalesceKind: coalesce && !cardId ? type : undefined, terminal: opts?.terminal ?? false });
  }

  wakeAfterRestart(at: number, note: string) {
    this.db.transaction(() => {
      if (!this.db.query("SELECT 1 FROM events WHERE type = 'scheduler.recovered' AND json_extract(payload_json, '$.at') = ?").get(at)) {
        this.enqueueSystemWake("firstmate", "scheduler.recovered", note, { at }, { terminal: true, coalesce: false });
      }
    })();
  }

  diskState() {
    const row = this.db.query("SELECT payload_json FROM events WHERE type = 'storage.pressure' ORDER BY seq DESC LIMIT 1").get() as { payload_json: string } | null;
    return row ? JSON.parse(row.payload_json).level as "normal" | "warning" | "paused" : "normal";
  }

  recordDiskState(level: "normal" | "warning" | "paused", bytes: number, note: string) {
    this.db.transaction(() => this.enqueueSystemWake("firstmate", "storage.pressure", note, { level, bytes }, { terminal: true }))();
  }

  pendingWake(coalesceMs = 0) {
    const row = this.db.query(`SELECT MIN(e.created_at + MAX(?, m.afk_delay * ?)) AS due, MAX(m.batch IS NOT NULL) AS claimed
      FROM mate_inbox m JOIN events e ON e.seq = m.seq WHERE (m.quiet = 0 AND m.retry_at <= ?) OR m.batch IS NOT NULL`)
      .get(coalesceMs, Number(this.presence.afk), Date.now()) as { due: number | null; claimed: number };
    return row.due === null ? null : { dueAt: row.due, hasBatch: row.claimed === 1 };
  }

  private prepareWake(mate: string, ev: WakeRow): boolean {
    if (!ev.card_id) return true;
    const c = this.get(ev.card_id);
    if (!c) return false;
    if (ev.retry) return untouched(c, mate, ev);
    if (heldBy(c, mate)) { ev.card_updated_at = c.updatedAt; ev.card_entries = c.entryCount; }
    if (ev.type === "card.done" || ev.type === "card.canceled" || ev.type === "card.entry") return true;
    if (ev.type === "card.held" || ev.type === "card.unsnoozed") return c.state === "held" && c.holder === mate;
    if (ev.type === "worker.no_progress") return c.state === "running";
    if (ev.type === "worker.queued") return c.state === "queued" && !!this.db.query("SELECT 1 FROM cards WHERE id = ? AND queued_since <= ? AND queue_notified IS NOT NULL").get(c.id, ev.created_at);
    return c.state !== "done" && c.state !== "canceled";
  }

  dequeueWakes(mate: string, maxItems = 20): WakeBatch | null {
    return this.db.transaction(() => {
      const existing = this.db.query("SELECT DISTINCT batch FROM mate_inbox WHERE mate = ? AND batch IS NOT NULL ORDER BY batch ASC LIMIT 1").get(mate) as { batch: number } | null;
      let rows: WakeRow[], batchId: number;
      if (existing) {
        batchId = existing.batch;
        rows = this.db.query(`${WAKE_SELECT} WHERE m.mate = ? AND m.batch = ? ORDER BY m.seq`).all(mate, batchId) as WakeRow[];
      } else {
        const eligible = `${WAKE_SELECT} WHERE m.mate = ? AND m.batch IS NULL AND m.retry_at <= ?`, now = Date.now();
        const afk = this.presence.afk;
        const order = afk ? "m.quiet, (e.created_at + m.afk_delay > ?), m.afk_delay, m.seq" : "m.seq";
        let queued = this.db.query(`${eligible} ORDER BY ${order} LIMIT ?`).all(mate, now, ...(afk ? [now] : []), maxItems) as WakeRow[];
        if (afk) queued.sort((a, b) => a.seq - b.seq);
        if (queued.length && queued.every((r) => r.quiet === 1)) {
          const trigger = this.db.query(`${eligible} AND m.quiet = 0 ORDER BY m.seq LIMIT 1`).get(mate, now) as WakeRow | null;
          if (trigger) queued = [...queued.slice(0, maxItems - 1), trigger];
        }
        const stale: number[] = [], keep: WakeRow[] = [];
        for (const r of queued) { if (this.prepareWake(mate, r)) keep.push(r); else stale.push(r.seq); }
        if (stale.length) this.db.query(`DELETE FROM mate_inbox WHERE seq IN (${stale.map(() => "?").join(",")})`).run(...stale);
        if (!keep.some((r) => r.quiet === 0 && (!afk || r.created_at + r.afk_delay <= now))) return null;
        batchId = keep[0]!.seq;
        const claim = this.db.query("UPDATE mate_inbox SET batch = ?, card_updated_at = ?, card_entries = ? WHERE seq = ?");
        for (const r of keep) claim.run(batchId, r.card_updated_at, r.card_entries, r.seq);
        rows = keep;
      }
      const cardIds = [...new Set(rows.flatMap((r) => r.card_id ? [r.card_id] : []))];
      return { batchId, notes: rows.map((r) => displayCardRefs(r.note)), terminal: rows.some((r) => r.terminal === 1), cardIds };
    })();
  }

  ackWakes(mate: string, batchId: number, notes: readonly string[] = [], retryGapMs = DEFAULT_WAKE_GAP_MS) {
    this.db.transaction(() => {
      const snapshots = this.db.query(`SELECT e.card_id, m.card_updated_at, m.card_entries, MAX(m.retry) AS retry
        FROM mate_inbox m JOIN events e ON e.seq = m.seq WHERE m.mate = ? AND m.batch = ? AND m.card_updated_at IS NOT NULL
        GROUP BY e.card_id`).all(mate, batchId) as Array<WakeSnapshot & { card_id: string }>;
      if (!this.db.query("DELETE FROM mate_inbox WHERE mate = ? AND batch = ?").run(mate, batchId).changes || !notes.length) return;
      const now = Date.now();
      this.db.query("INSERT INTO wake_log (mate, batch_id, notes_json, delivered_at) VALUES (?, ?, ?, ?)").run(mate, batchId, JSON.stringify(notes), now);
      for (const row of snapshots) {
        const card = this.get(row.card_id);
        if (row.retry >= 2 || !card || !untouched(card, mate, row)) continue;
        if (this.db.query(`${WAKE_SELECT} WHERE m.mate = ? AND e.card_id = ? AND m.retry > 0 AND m.card_updated_at = ?`).get(mate, card.id, card.updatedAt)) continue;
        const retryAt = now + retryGapMs * 4 ** row.retry;
        const seq = this.emit("wake.untouched", card.id, { retry: row.retry + 1, retryAt }, { mate, note: `${cardLabel(card.id)} ${card.title} - still in your court after the last wake. Review and handle this card.`, terminal: true });
        this.db.query("UPDATE mate_inbox SET retry = ?, retry_at = ?, card_updated_at = ?, card_entries = ? WHERE seq = ?").run(row.retry + 1, retryAt, card.updatedAt, card.entryCount, seq);
      }
    })();
  }

  listRecentWakes = (limit = 40): WakeLogRecord[] => (this.db.query("SELECT id, mate, batch_id, notes_json, delivered_at FROM wake_log ORDER BY id DESC LIMIT ?").all(limit) as Row[]).map((r) => ({ id: r.id as number, mate: r.mate as string, batchId: r.batch_id as number, notes: parseJson<string[]>(r.notes_json, []), deliveredAt: r.delivered_at as number }));

  listStaleHeldCards(olderThanMs: number): Card[] {
    const cutoff = Date.now() - olderThanMs, now = Date.now();
    const sql = `${CARD_SELECT} WHERE c.state = 'held' AND c.holder != 'captain' AND c.updated_at <= ? AND (c.snooze_until IS NULL OR c.snooze_until <= ?) AND ${NEEDS_MET} AND NOT EXISTS (SELECT 1 FROM mate_inbox m JOIN events e ON e.seq = m.seq WHERE m.mate = c.holder AND e.card_id = c.id)`;
    return (this.db.query(sql).all(cutoff, now) as Row[]).map((r) => this.mapCard(r));
  }

  private mapInitiative = (r: Row): Initiative => ({ id: r.id as string, mate: r.mate as string, title: r.title as string, summary: r.summary as string, createdAt: r.created_at as number, updatedAt: r.updated_at as number });
  createInitiative(input: { readonly id?: string; readonly mate: string; readonly title: string; readonly summary?: string }): Initiative {
    const now = Date.now(), title = input.title.trim().slice(0, 48) || "Untitled initiative", summary = (input.summary ?? "").trim().slice(0, 160);
    const id = input.id?.trim() || `init-${now.toString(36)}-${randomUUID().slice(0, 4)}`;
    this.db.query("INSERT INTO initiatives (id, mate, title, summary, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, input.mate, title, summary, now, now);
    const initiative = this.getInitiative(id)!;
    this.emit("initiative.updated", null, { initiative, action: "created" });
    return initiative;
  }
  getInitiative = (id: string): Initiative | null => { const r = this.db.query("SELECT * FROM initiatives WHERE id = ?").get(id) as Row | null; return r ? this.mapInitiative(r) : null; };
  listInitiatives = (mate?: string): Initiative[] => (mate ? (this.db.query("SELECT * FROM initiatives WHERE mate = ? ORDER BY updated_at DESC").all(mate) as Row[]) : (this.db.query("SELECT * FROM initiatives ORDER BY updated_at DESC").all() as Row[])).map(this.mapInitiative);
  createInitiativeWithCards(input: { readonly mate: string; readonly title: string; readonly summary?: string }, cardIds: readonly string[], source: "auto" | "manual" = "auto"): Initiative {
    const init = this.createInitiative(input);
    for (const id of cardIds) this.assignCardInitiative(id, init.id, source);
    return init;
  }

  renameInitiative(id: string, title: string, summary?: string): Initiative | null {
    return this.updateInitiative(id, { title, summary });
  }

  updateInitiative(id: string, patch: { readonly title?: string; readonly summary?: string }): Initiative | null {
    const ex = this.getInitiative(id);
    if (!ex) return null;
    this.db.query("UPDATE initiatives SET title = ?, summary = ?, updated_at = ? WHERE id = ?").run((patch.title ?? ex.title).trim().slice(0, 48) || ex.title, (patch.summary ?? ex.summary).trim().slice(0, 160), Date.now(), id);
    const updated = this.getInitiative(id)!;
    this.emit("initiative.updated", null, { initiative: updated, action: "updated" });
    return updated;
  }
  deleteInitiative(id: string): boolean {
    return this.db.transaction(() => {
      if (!this.getInitiative(id)) return false;
      this.db.query("UPDATE cards SET initiative_id = NULL, initiative_source = 'auto', updated_at = MAX(?, updated_at + 1) WHERE initiative_id = ?").run(Date.now(), id);
      this.db.query("DELETE FROM initiatives WHERE id = ?").run(id);
      this.emit("initiative.deleted", null, { initiativeId: id });
      return true;
    })();
  }
  assignCardInitiative(cardId: string, initiativeId: string | null, source: "auto" | "manual" = "manual"): Card | null {
    return this.db.transaction(() => {
      const card = this.get(cardId);
      if (!card) return null;
      if (source === "auto" && card.initiativeSource === "manual") return card;
      if (initiativeId) {
        const init = this.getInitiative(initiativeId);
        if (!init) throw new Error(`Initiative ${initiativeId} not found.`);
        if (init.mate !== card.mate) throw new Error(`Initiative ${initiativeId} belongs to ${init.mate}, not ${card.mate}.`);
      }
      const updated = this.patchCard(cardId, { initiative_id: initiativeId, initiative_source: source })!;
      if (initiativeId) this.db.query("UPDATE initiatives SET updated_at = ? WHERE id = ?").run(Date.now(), initiativeId);
      this.emit("card.initiative_updated", cardId, { card: updated, initiativeId, source });
      return updated;
    })();
  }
  pruneUndersizedInitiatives(mate?: string): string[] {
    return this.db.transaction(() => {
      const removed: string[] = [];
      for (const init of this.listInitiatives(mate)) {
        const cards = this.list({ initiativeId: init.id });
        if (cards.length < 2 && cards.every((c) => c.initiativeSource !== "manual")) {
          if (cards.length) this.db.query("UPDATE cards SET initiative_id = NULL, updated_at = MAX(?, updated_at + 1) WHERE initiative_id = ?").run(Date.now(), init.id);
          this.db.query("DELETE FROM initiatives WHERE id = ?").run(init.id);
          this.emit("initiative.deleted", null, { initiativeId: init.id });
          removed.push(init.id);
        }
      }
      return removed;
    })();
  }

  private assertValidNeeds(cardId: string, needs: readonly string[]): string[] {
    const clean = [...new Set(needs.map((n) => n.trim()).filter(Boolean))];
    if (clean.includes(cardId)) throw new Error(`Card ${cardLabel(cardId)} cannot depend on itself.`);
    for (const depId of clean) {
      if (!this.get(depId)) throw new Error(`Dependency card ${cardLabel(depId)} not found.`);
      const visited = new Set<string>(), queue = [depId];
      while (queue.length) {
        const cur = queue.shift()!;
        if (cur === cardId) throw new Error(`Circular dependency detected involving ${cardLabel(cardId)} and ${cardLabel(depId)}.`);
        if (visited.has(cur)) continue;
        visited.add(cur);
        for (const n of this.get(cur)?.needs ?? []) queue.push(n);
      }
    }
    return clean;
  }

  unmetNeeds = (needs: readonly string[]) => needs.filter((id) => { const d = this.get(id); return !d || (!d.watch && d.state !== "done"); });
  listDependents = (depId: string): Card[] => (this.db.query(`${CARD_SELECT} WHERE EXISTS (SELECT 1 FROM json_each(c.needs_json) n WHERE n.value = ?) ORDER BY c.created_at ASC`).all(depId) as Row[]).map((r) => this.mapCard(r));

  addNeeds(cardId: string, extraNeeds: readonly string[]): Card {
    return this.db.transaction(() => {
      const card = this.get(cardId);
      if (!card) throw new Error(`Card ${cardLabel(cardId)} not found.`);
      if (card.state === "done" || card.state === "canceled") throw new Error(`Cannot add dependencies to closed card ${cardLabel(cardId)}.`);
      const merged = this.assertValidNeeds(cardId, [...card.needs, ...extraNeeds]);
      const nextState: CardState = (card.state === "queued" || (card.state === "held" && card.holder !== "captain")) && this.unmetNeeds(merged).length > 0 ? "waiting" : card.state;
      const updated = this.patchCard(cardId, { needs_json: JSON.stringify(merged), state: nextState, ...(nextState === "waiting" ? { claim_by: null, lease_until: null } : {}) })!;
      this.emit("card.updated", cardId, { card: updated });
      return updated;
    })();
  }

  create(input: CreateCardInput): Card {
    return this.db.transaction(() => {
      if (input.mate !== "firstmate" || (input.holder && !["firstmate", "captain", "worker"].includes(input.holder))) throw new Error("Only First Mate can own cards.");
      const now = Date.now(), id = input.id?.trim() || this.nextId(), needs = this.assertValidNeeds(id, input.needs ?? []), unmet = this.unmetNeeds(needs);
      const state: CardState = input.state ?? (unmet.length ? "waiting" : input.project ? "queued" : "held");
      const holder = input.holder ?? (state === "waiting" || state === "queued" ? "worker" : input.mate);
      const by = input.createdBy ?? input.mate;
      if (state === "held" && holder === "captain" && by !== "firstmate" && by !== "captain") throw new Error("Only First Mate may emit to the captain.");
      const title = input.title.trim() || "Untitled card", searchDescription = (input.searchDescription ?? input.body.slice(0, 140)).trim().slice(0, 140);
      this.db.query(`INSERT INTO cards (merge_approval, shared_browser, id, initiative_id, initiative_source, branch_from, mate, title, search_description, body, state, holder, project, host, needs_json, conversation_id, worktree_path, branch_name, card_ui_json, attachments_json, worker_status, captain_msg_id, repeat_targets_json, fork_meta_json, created_by, kind_source, created_at, updated_at) VALUES (0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`)
        .run(input.sharedBrowser ? 1 : 0, id, input.initiativeId ?? null, input.initiativeSource ?? (input.initiativeId ? "manual" : "auto"), input.branchFrom ?? null, input.mate, title, searchDescription, input.body, state, holder, input.project ?? null, input.host ?? null, JSON.stringify(needs), input.conversationId ?? null, input.worktreePath ?? null, input.branchName ?? null, input.cardUi || (state === "held" && holder === "captain") ? uiJson(input.cardUi ?? undefined) : null, JSON.stringify(input.attachments ?? []), input.captainMsgId ?? null, input.repeatTargets ? JSON.stringify(input.repeatTargets) : null, input.forkMeta ? JSON.stringify(input.forkMeta) : null, by, input.kindSource ?? null, now, now);
      if (state === "queued" || state === "running") this.db.query("UPDATE cards SET queued_since = ? WHERE id = ?").run(now, id);
      const card = this.get(id)!;
      this.emit("card.created", card.id, { card, holder: card.holder }, state === "held" && holder !== "captain" && by !== holder ? { mate: holder, note: `${cardLabel(card.id)} ${card.title} - needs your attention (${by}).`, terminal: true } : undefined);
      return card;
    })();
  }

  get = (id: string): Card | null => { const r = this.db.query(`${CARD_SELECT} WHERE c.id = ?`).get(id) as Row | null; return r ? this.mapCard(r) : null; };
  list(filter?: { readonly holder?: string; readonly mate?: string; readonly state?: CardState; readonly project?: string; readonly initiativeId?: string | null }): Card[] {
    const conds: string[] = [], params: (string | number)[] = [];
    if (filter?.holder) { conds.push("c.holder = ?"); params.push(filter.holder); }
    if (filter?.mate) { conds.push("c.mate = ?"); params.push(filter.mate); }
    if (filter?.state) { conds.push("c.state = ?"); params.push(filter.state); }
    if (filter?.project) { conds.push("c.project = ?"); params.push(filter.project); }
    if (filter?.initiativeId !== undefined) { if (filter.initiativeId === null) conds.push("c.initiative_id IS NULL"); else { conds.push("c.initiative_id = ?"); params.push(filter.initiativeId); } }
    return (this.db.query(`${CARD_SELECT}${conds.length ? ` WHERE ${conds.join(" AND ")}` : ""} ORDER BY c.updated_at DESC, c.id DESC`).all(...params) as Row[]).map((r) => this.mapCard(r));
  }
  openCardSummaries(mate: string, limit: number) {
    return this.db.query("SELECT id, state, holder, title, worker_status AS workerStatus FROM cards WHERE mate = ? AND state NOT IN ('done', 'canceled') ORDER BY updated_at DESC, id DESC LIMIT ?").all(mate, limit) as Pick<Card, "id" | "state" | "holder" | "title" | "workerStatus">[];
  }
  openCardCount(mate: string) { return (this.db.query("SELECT count(*) AS total FROM cards WHERE mate = ? AND state NOT IN ('done', 'canceled')").get(mate) as { total: number }).total; }
  count() { return (this.db.query("SELECT count(*) AS total FROM cards").get() as { total: number }).total; }
  initiativePeers(mate: string, excludeId: string): Card[] {
    const rows = this.db.query(`${CARD_SELECT} WHERE c.mate = ? AND c.initiative_id IS NULL AND c.initiative_source != 'manual' AND c.id != ? ORDER BY c.created_at DESC, c.updated_at DESC, c.id DESC LIMIT 12`).all(mate, excludeId);
    return (rows as Row[]).map((row) => this.mapCard(row));
  }
  listInbox(mode: "active" | "snoozed", now = Date.now()): Card[] {
    const cmp = mode === "active" ? "(c.snooze_until IS NULL OR c.snooze_until <= ?)" : "(c.snooze_until IS NOT NULL AND c.snooze_until > ?)";
    return (this.db.query(`${CARD_SELECT} WHERE c.state = 'held' AND c.holder = 'captain' AND ${cmp} ORDER BY c.updated_at DESC, c.id DESC`).all(now) as Row[]).map((r) => this.mapCard(r));
  }
  getPulse(): FleetPulse {
    const now = Date.now(), r = this.db.query(`SELECT SUM(CASE WHEN state = 'running' THEN 1 ELSE 0 END) AS working, SUM(CASE WHEN state = 'held' AND holder = 'captain' AND (snooze_until IS NULL OR snooze_until <= ?) THEN 1 ELSE 0 END) AS needs_you, SUM(CASE WHEN state = 'held' AND holder = 'captain' AND snooze_until > ? THEN 1 ELSE 0 END) AS snoozed, SUM(CASE WHEN state = 'queued' THEN 1 ELSE 0 END) AS queued, SUM(CASE WHEN state = 'waiting' THEN 1 ELSE 0 END) AS waiting, SUM(CASE WHEN state = 'done' THEN 1 ELSE 0 END) AS done FROM cards`).get(now, now) as Record<string, number | null>;
    return { working: r.working ?? 0, needsYou: r.needs_you ?? 0, snoozed: r.snoozed ?? 0, queued: r.queued ?? 0, waiting: r.waiting ?? 0, done: r.done ?? 0 };
  }

  assignCardProject(id: string, project: string): Card | null {
    const card = this.get(id);
    if (!card || card.project) return card;
    const updated = this.patchCard(id, { project })!;
    this.emit("card.updated", id, { card: updated });
    return updated;
  }

  updateCardUi(id: string, patch: Partial<CardUiPayload>): Card | null {
    const card = this.get(id);
    if (!card) return null;
    const changesVisual = (patch.openui !== undefined && patch.openui !== card.cardUi?.openui) || (patch.summary !== undefined && !card.cardUi?.openui && patch.summary !== card.cardUi?.summary);
    const rotatesPrompt = changesVisual && card.state === "held" && card.holder === "captain" && Boolean(card.cardUi?.promptId);
    const merged = CardUiPayloadSchema.parse({ ...(card.cardUi ?? { uiState: {} }), ...patch, ...(patch.openui !== undefined && patch.openui !== card.cardUi?.openui ? { secretSaved: sameSecretRequest(card.cardUi?.openui, patch.openui) ? card.cardUi?.secretSaved : undefined } : {}), ...(rotatesPrompt ? { promptId: randomUUID(), uiState: patch.uiState ?? card.cardUi?.uiState ?? {} } : {}) });
    const updated = this.patchCard(id, { card_ui_json: JSON.stringify(merged) })!;
    this.emit("card.updated", id, { card: updated });
    return updated;
  }

  updateCard(id: string, patch: { readonly title?: string; readonly searchDescription?: string; readonly body?: string; readonly project?: string | null; readonly cardUi?: Partial<CardUiPayload>; readonly plan?: CardPlanSnapshot | null }): Card | null {
    return this.db.transaction(() => {
      const card = this.get(id);
      if (!card) return null;
      const cols: Record<string, string | number | null> = {};
      if (patch.title !== undefined) cols.title = patch.title.trim() || card.title;
      if (patch.searchDescription !== undefined) cols.search_description = patch.searchDescription.trim().slice(0, 140);
      if (patch.body !== undefined) cols.body = patch.body;
      if (patch.project !== undefined) cols.project = patch.project;
      if (patch.plan !== undefined) cols.plan_json = patch.plan ? JSON.stringify(CardPlanSnapshotSchema.parse(patch.plan)) : null;
      if (patch.cardUi) {
        const uiPatch = patch.cardUi;
        const changesVisual = (uiPatch.openui !== undefined && uiPatch.openui !== card.cardUi?.openui) || (uiPatch.summary !== undefined && !card.cardUi?.openui && uiPatch.summary !== card.cardUi?.summary);
        const rotatesPrompt = changesVisual && card.state === "held" && card.holder === "captain" && Boolean(card.cardUi?.promptId);
        const merged = CardUiPayloadSchema.parse({ ...(card.cardUi ?? { uiState: {} }), ...uiPatch, ...(uiPatch.openui !== undefined && uiPatch.openui !== card.cardUi?.openui ? { secretSaved: sameSecretRequest(card.cardUi?.openui, uiPatch.openui) ? card.cardUi?.secretSaved : undefined } : {}), ...(rotatesPrompt ? { promptId: randomUUID(), uiState: uiPatch.uiState ?? card.cardUi?.uiState ?? {} } : {}) });
        cols.card_ui_json = JSON.stringify(merged);
      }
      if (!Object.keys(cols).length) return card;
      const updated = this.patchCard(id, cols)!;
      this.emit("card.updated", id, { card: updated });
      return updated;
    })();
  }

  dispatchExisting(id: string, opts: { readonly sharedBrowser?: boolean; readonly fromChat?: boolean; readonly body?: string; readonly title?: string; readonly searchDescription?: string; readonly project?: string | null; readonly branchFrom?: string | null; readonly needs?: readonly string[]; readonly captainMsgId?: number | null; readonly snapshotPlan?: CardPlanSnapshot | null; readonly conversationId?: string | null; readonly forkMeta?: CardForkMeta | null }): Card {
    return this.db.transaction(() => {
      const card = this.get(id);
      if (!card) throw new Error(`Card ${cardLabel(id)} not found.`);
      if (card.state === "held" && card.holder === "captain") {
        if (!opts.fromChat) throw new Error("Card is held by the captain in Inbox. Wait for their Inbox decision, or pass --from-chat if they already answered in chat.");
        if (card.cardUi?.browserHandoff) throw Error(browserDoneRequired);
      }
      if (card.state === "done" || card.state === "canceled") throw new Error(`Card ${cardLabel(id)} is already ${card.state}.`);
      if (card.state === "running" || card.state === "watching") throw new Error(`Card ${cardLabel(id)} is already ${card.state}.`);
      if (this.pendingBrowserHandoff(card)) throw Error("Finish or stop the browser handoff before redispatching this card.");
      const nextProject = opts.project !== undefined ? opts.project : card.project;
      const mergedNeeds = opts.needs?.length ? this.assertValidNeeds(id, [...card.needs, ...opts.needs]) : card.needs;
      const nextBody = opts.body !== undefined ? opts.body : card.body;
      const nextTitle = opts.title?.trim() || card.title;
      const nextSearch = (opts.searchDescription ?? nextBody.slice(0, 140)).trim().slice(0, 140);
      const nextState: CardState = this.unmetNeeds(mergedNeeds).length ? "waiting" : nextProject ? "queued" : "held";
      const nextHolder = nextState === "waiting" || nextState === "queued" ? "worker" : "firstmate";
      const cleanedUi = card.cardUi ? CardUiPayloadSchema.parse({ ...card.cardUi, promptId: undefined, uiState: {}, rowIcon: undefined, qa: undefined }) : null;
      const cols: Record<string, string | number | null> = {
        title: nextTitle,
        search_description: nextSearch,
        body: nextBody,
        project: nextProject,
        shared_browser: opts.sharedBrowser ? 1 : 0,
        needs_json: JSON.stringify(mergedNeeds),
        state: nextState,
        holder: nextHolder,
        kind_source: null,
        worker_status: null,
        claim_by: null,
        lease_until: null,
        snooze_until: null,
        attempts: 0,
        card_ui_json: cleanedUi ? JSON.stringify(cleanedUi) : null,
      };
      if (opts.branchFrom !== undefined) cols.branch_from = opts.branchFrom;
      if (opts.captainMsgId !== undefined && opts.captainMsgId !== null) cols.captain_msg_id = opts.captainMsgId;
      if (opts.snapshotPlan) cols.plan_json = JSON.stringify(CardPlanSnapshotSchema.parse(opts.snapshotPlan));
      if (opts.conversationId !== undefined) cols.conversation_id = opts.conversationId;
      if (opts.forkMeta !== undefined) cols.fork_meta_json = opts.forkMeta ? JSON.stringify(opts.forkMeta) : null;
      const updated = this.patchCard(id, cols)!;
      this.emit(nextState === "queued" ? "card.queued" : "card.updated", id, { card: updated });
      return updated;
    })();
  }

  setRowIcon(id: string, promptId: string, rowIcon: InboxRowIcon): Card | null {
    const card = this.get(id);
    if (card?.state !== "held" || card.holder !== "captain" || card.cardUi?.promptId !== promptId) return null;
    this.db.query("UPDATE cards SET card_ui_json = ? WHERE id = ?").run(JSON.stringify({ ...card.cardUi, rowIcon }), id);
    const updated = this.get(id)!;
    this.emit("card.updated", id, { card: updated });
    return updated;
  }

  updateUiState(id: string, patch: Record<string, unknown>): Card | null {
    const card = this.get(id);
    return card ? this.updateCardUi(id, { uiState: { ...card.cardUi?.uiState, ...patch } }) : null;
  }

  addAttachment(id: string, attachment: CardAttachment): Card | null {
    const card = this.get(id);
    if (!card) return null;
    const updated = this.patchCard(id, { attachments_json: JSON.stringify([...card.attachments, attachment]) })!;
    this.emit("card.updated", id, { card: updated });
    return updated;
  }

  pendingBranch(id: string): string | null { return (this.db.query("SELECT pending_branch_name AS n FROM cards WHERE id = ?").get(id) as { n: string | null } | null)?.n ?? null; }

  updateExecution(id: string, fields: { readonly conversationId?: string | null; readonly worktreePath?: string | null; readonly branchName?: string | null; readonly branchRenameAvailable?: boolean; readonly pendingBranchName?: string | null; readonly prUrl?: string | null; readonly host?: string | null; readonly workerStatus?: WorkerStatus }): Card | null {
    const cols: Record<string, string | number | null> = {};
    if (fields.conversationId !== undefined) cols.conversation_id = fields.conversationId;
    if (fields.worktreePath !== undefined) cols.worktree_path = fields.worktreePath;
    if (fields.branchRenameAvailable !== undefined) cols.branch_rename_available = Number(fields.branchRenameAvailable);
    if (fields.pendingBranchName !== undefined) cols.pending_branch_name = fields.pendingBranchName;
    if (fields.branchName !== undefined) cols.branch_name = fields.branchName;
    if (fields.prUrl !== undefined) cols.pr_url = fields.prUrl;
    if (fields.host !== undefined) cols.host = fields.host;
    if (fields.workerStatus !== undefined) cols.worker_status = fields.workerStatus;
    if (!Object.keys(cols).length) return this.get(id);
    const updated = this.patchCard(id, cols);
    if (updated) this.emit("card.updated", id, { card: updated });
    return updated;
  }

  addEntry(cardId: string, input: { readonly by: string; readonly kind: EntryKind; readonly text: string; readonly internal?: boolean; readonly meta?: Record<string, unknown> | null; readonly repeatQuestion?: RepeatQuestion }, wake?: WakeNotice | null): Entry {
    const card = this.get(cardId);
    const captainCard = wake === undefined && !input.internal && input.by === "captain" && card
      && (input.kind === "reply" || input.kind === "answer") && card.state !== "done" && card.state !== "canceled" && card.holder !== "captain"
      && (card.holder !== "worker" || card.state === "queued" || card.state === "watching" || (card.state === "running" && !this.hasSubmittedWorkerPrompt(card)))
      ? card
      : null;
    const targetMate = captainCard && captainCard.holder !== "worker" ? captainCard.holder : null;
    const meta = targetMate ? { ...input.meta, questionTitle: card!.title } : input.meta ?? null;
    const now = Date.now(), id = `e-${now.toString(36)}-${randomUUID().slice(0, 6)}`;
    this.db.query("INSERT INTO entries (id, card_id, by, kind, text, internal, meta_json, repeat_question_json, created_at, pending_decision_delivery) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(id, cardId, input.by, input.kind, input.text, input.internal ? 1 : 0, meta ? JSON.stringify(meta) : null, input.repeatQuestion ? JSON.stringify(input.repeatQuestion) : null, now, targetMate ? 1 : null);
    this.db.query("UPDATE cards SET updated_at = MAX(?, updated_at + 1) WHERE id = ?").run(now, cardId);
    let entry: Entry = { id, cardId, by: input.by, kind: input.kind, text: input.text, internal: Boolean(input.internal), meta, createdAt: now };
    try {
      const answerAnchor = captainCard ? this.onCaptainReply?.(captainCard, entry, Boolean(targetMate)) : undefined;
      if (answerAnchor !== undefined) {
        const meta = { ...entry.meta, answerAnchor };
        this.db.query("UPDATE entries SET meta_json = ? WHERE id = ?").run(JSON.stringify(meta), id);
        entry = { ...entry, meta };
      }
    } finally {
      this.emit("card.entry", cardId, { entry }, wake ?? undefined);
    }
    return entry;
  }

  hasSubmittedWorkerPrompt(card: Card, since = card.epoch): boolean {
    return Boolean(this.db.query("SELECT 1 FROM entries WHERE card_id = ? AND internal = 1 AND json_extract(meta_json, '$.workerPromptEpoch') >= ? LIMIT 1").get(card.id, since));
  }

  markWorkerPromptSubmitted(card: Card) {
    if (!this.hasSubmittedWorkerPrompt(card)) this.addEntry(card.id, { by: "system:runner", kind: "status", internal: true, text: "Worker prompt submitted.", meta: { workerPromptEpoch: card.epoch } });
  }

  bindRecoveredAnswer(entryId: string, answerAnchor: number) {
    this.db.query("UPDATE entries SET meta_json = json_set(COALESCE(meta_json, '{}'), '$.answerAnchor', ?) WHERE id = ? OR json_extract(meta_json, '$.answerSourceEntryId') = ?").run(answerAnchor, entryId, entryId);
  }

  recordCaptainDecision(card: Card, input: { readonly text: string; readonly meta: Record<string, unknown>; readonly repeatQuestion?: RepeatQuestion }, uiState: Record<string, unknown>, question: string, secretSaved = false): Entry {
    return this.db.transaction(() => {
      this.updateCardUi(card.id, { uiState: {}, ...(secretSaved ? { secretSaved: true } : {}) });
      this.hold(card.id, "firstmate", { by: "captain", initiatedBy: "firstmate" });
      const entry = this.addEntry(card.id, { by: "captain", kind: "decision", ...input }, null);
      this.db.query("UPDATE entries SET pending_decision_delivery = 1, decision_state_json = ?, decision_question = ?, decision_openui = ? WHERE id = ?").run(Object.keys(uiState).length ? JSON.stringify(uiState) : null, question || null, card.cardUi?.openui ?? null, entry.id);
      return entry;
    })();
  }

  decisionSnapshot(entryId: string): { readonly state?: Record<string, unknown>; readonly question?: string; readonly openui?: string } {
    const row = this.db.query("SELECT decision_state_json, decision_question, decision_openui FROM entries WHERE id = ?").get(entryId) as Row | null;
    return { state: parseJson<Record<string, unknown> | undefined>(row?.decision_state_json, undefined), question: (row?.decision_question as string | null) ?? undefined, openui: (row?.decision_openui as string | null) ?? undefined };
  }

  pendingCaptainDecisions = (): Entry[] => (this.db.query("SELECT * FROM entries WHERE pending_decision_delivery = 1 ORDER BY created_at ASC, rowid ASC").all() as Row[]).map(rowToEntry);

  recordCaptainFeedback(cardId: string, input: { readonly text: string; readonly meta: Record<string, unknown> }): Entry {
    return this.db.transaction(() => {
      const entry = this.addEntry(cardId, { by: "captain", kind: "reply", ...input }, null);
      this.db.query("UPDATE entries SET pending_decision_delivery = 1 WHERE id = ?").run(entry.id);
      return entry;
    })();
  }

  recordMateAnswer(cardId: string, rawAnswer: string, opts?: {
    readonly by?: string;
    readonly question?: string;
    readonly questionEntryId?: string;
    readonly chatMessageId?: string;
    readonly source?: "explicit" | "chat";
    readonly surfaceOnCard?: boolean;
  }): { readonly entry: Entry; readonly card: Card } | null {
    return this.db.transaction(() => {
      const card = this.get(cardId);
      const answer = rawAnswer.trim();
      if (!card || !answer) return null;
      const by = opts?.by ?? "firstmate";
      const source = opts?.source ?? "explicit";
      const entries = this.listEntries(cardId, false);
      if (opts?.chatMessageId) {
        const existingByMsg = entries.find((e) => e.by === by && e.kind === "answer" && e.meta?.chatMessageId === opts.chatMessageId);
        if (existingByMsg) return { entry: existingByMsg, card };
      }
      if (source === "chat" && opts?.questionEntryId) {
        const questionIndex = entries.findIndex((e) => e.id === opts.questionEntryId);
        const alreadyAnswered = entries.find((e, idx) => e.by === by && e.kind === "answer" && (e.meta?.inReplyTo === opts.questionEntryId || (questionIndex >= 0 && idx > questionIndex)));
        if (alreadyAnswered) return { entry: alreadyAnswered, card };
      }
      let questionEntry: Entry | undefined;
      if (opts?.questionEntryId) {
        questionEntry = entries.find((e) => e.id === opts.questionEntryId && e.by === "captain");
      } else {
        const lastAnswerIndex = entries.findLastIndex((e) => e.by === by && e.kind === "answer");
        const tail = lastAnswerIndex >= 0 ? entries.slice(lastAnswerIndex + 1) : entries;
        questionEntry = tail.findLast((e) => e.by === "captain" && (e.kind === "decision" || e.kind === "reply" || e.kind === "answer"));
      }
      const question = opts?.question?.trim() || (questionEntry ? formatQaQuestion(questionEntry) : undefined);
      const questionEntryId = opts?.questionEntryId ?? questionEntry?.id;
      const meta: Record<string, unknown> = {
        source,
        ...(questionEntryId ? { inReplyTo: questionEntryId } : {}),
        ...(opts?.chatMessageId ? { chatMessageId: opts.chatMessageId } : {}),
      };
      const entry = this.addEntry(cardId, { by, kind: "answer", text: answer, meta }, null);
      const surface = opts?.surfaceOnCard ?? (card.state === "held" && card.holder === "captain");
      let updated = this.get(cardId)!;
      if (surface) {
        const item: CardQa = {
          id: entry.id,
          ...(question ? { question } : {}),
          ...(questionEntryId ? { questionEntryId } : {}),
          answer,
          createdAt: entry.createdAt,
        };
        const prevQa = updated.cardUi?.qa ?? [];
        const qa = prevQa.some((existing) => existing.id === item.id) ? prevQa : [...prevQa, item];
        updated = this.updateCardUi(cardId, { qa }) ?? updated;
      }
      return { entry, card: updated };
    })();
  }

  markCaptainDecisionProjected(entryId: string) {
    this.db.query("UPDATE entries SET pending_decision_delivery = NULL WHERE id = ?").run(entryId);
  }

  listEntries = (cardId: string, includeInternal = true): Entry[] => (this.db.query(`SELECT * FROM entries WHERE card_id = ?${includeInternal ? "" : " AND internal = 0"} ORDER BY created_at ASC, rowid ASC`).all(cardId) as Row[]).map(rowToEntry);

  repeatTargets(cardId: string) {
    const row = this.db.query("SELECT repeat_targets_json FROM cards WHERE id = ?").get(cardId) as Row | null;
    return parseJson<readonly RepeatTarget[] | undefined>(row?.repeat_targets_json, undefined);
  }

  listPriorCaptainDecisions(target: RepeatTarget, blockedTargets?: readonly RepeatTarget[]) {
    const candidates: { cardId: string; state: CardState; decision: string; question: RepeatQuestion | null }[] = [];
    const directCardId = !blockedTargets || blockedTargets.length === 1 ? target.cardId : null;
    const rows = this.db.query(`SELECT e.card_id, c.state, e.text, e.repeat_question_json
      FROM entries e JOIN cards c ON c.id = e.card_id
      WHERE e.by = 'captain' AND e.kind IN ('decision', 'answer')
        AND NOT EXISTS (SELECT 1 FROM json_each(e.meta_json, '$.uiState'))
        AND NOT EXISTS (SELECT 1 FROM json_each(e.decision_state_json))
        AND json_extract(e.meta_json, '$.todo') IS NOT 1
        AND ((e.card_id = ? AND json_extract(e.repeat_question_json, '$.blockedTargets') IS NULL)
          OR json_extract(e.repeat_question_json, '$.blockedTargets[0].cardId') = ?)
        AND (json_extract(e.repeat_question_json, '$.cardId') = e.card_id
          OR (e.repeat_question_json IS NULL AND e.text NOT LIKE 'Captain answered (% - %'
            AND e.text NOT LIKE '[Captain chat anchor: #%]' || char(10) || 'Captain answered (% - %'))
      ORDER BY e.created_at DESC, e.rowid DESC`).iterate(directCardId, blockedTargets?.[0]?.cardId ?? null) as Iterable<Row>;
    for (const row of rows) {
      const question = parseJson<RepeatQuestion | null>(row.repeat_question_json, null), priorTargets = question?.blockedTargets;
      if (priorTargets
        ? !blockedTargets || priorTargets.length !== blockedTargets.length || !priorTargets.every(({ cardId, prUrl }, i) => cardId === blockedTargets[i]?.cardId && prUrl === blockedTargets[i]?.prUrl)
        : (question?.prUrl ?? null) !== target.prUrl) continue;
      candidates.push({ cardId: row.card_id as string, state: row.state as CardState, decision: row.text as string, question });
      if (candidates.length === 15) break;
    }
    return candidates;
  }

  claimNextQueued(allowedHosts?: readonly string[] | null, leaseMs = WORKER_ACTIVE_LEASE_MS, excludeIds?: readonly string[]): Card | null {
    const hosts = allowedHosts?.filter(Boolean) ?? [], excluded = excludeIds?.filter(Boolean) ?? [], clauses = ["state = 'queued'", NEEDS_MET], params: string[] = [];
    if (hosts.length) { clauses.push(`(host IS NULL OR host IN (${hosts.map(() => "?").join(",")}))`); params.push(...hosts); }
    if (excluded.length) { clauses.push(`id NOT IN (${excluded.map(() => "?").join(",")})`); params.push(...excluded); }
    const row = this.db.query(`SELECT id FROM cards c WHERE ${clauses.join(" AND ")} ORDER BY created_at ASC LIMIT 1`).get(...params) as { id: string } | null;
    return row ? this.claimCard(row.id, leaseMs) : null;
  }

  claimCard(id: string, leaseMs = WORKER_ACTIVE_LEASE_MS): Card | null {
    const claim = this.db.transaction(() => {
      const now = Date.now();
      if (!this.db.query(`UPDATE cards AS c SET state = 'running', worker_status = 'working', claim_by = NULL, lease_until = ?, running_since = ?, epoch = epoch + 1, attempts = attempts + 1, updated_at = MAX(?, updated_at + 1) WHERE id = ? AND state = 'queued' AND ${NEEDS_MET}`).run(now + leaseMs, now, now, id).changes) return null;
      const card = this.get(id)!;
      const payload = { card, hostId: card.host };
      this.recordEvent("card.claimed", id, payload);
      return payload;
    })();
    if (!claim) return null;
    this.bus.publish("card.claimed", { cardId: id, ...claim });
    return claim.card;
  }

  runningSlots() {
    const rows = this.db.query("SELECT id, host, project FROM cards WHERE state = 'running'").all() as Pick<Card, "id" | "host" | "project">[];
    return new Map(rows.map(slot => [slot.id, slot]));
  }

  renewLease = (id: string, leaseMs = WORKER_ACTIVE_LEASE_MS, epoch?: number) => this.db.query("UPDATE cards SET lease_until = ?, updated_at = MAX(?, updated_at + 1) WHERE id = ? AND state = 'running' AND epoch = COALESCE(?, epoch)").run(Date.now() + leaseMs, Date.now(), id, epoch ?? null).changes > 0;
  listExpiredRunning = (now = Date.now()): Card[] => (this.db.query(`${CARD_SELECT} WHERE c.state = 'running' AND c.lease_until IS NOT NULL AND c.lease_until <= ?`).all(now) as Row[]).map((r) => this.mapCard(r));

  suspendWorker(id: string, epoch: number, summary?: string) {
    this.db.transaction(() => {
      if (this.db.query("UPDATE cards SET lease_until = NULL WHERE id = ? AND state = 'running' AND epoch = ?").run(id, epoch).changes) {
        this.addEntry(id, { by: "system:shutdown", kind: "status", text: `Worker suspended by daemon shutdown.${summary ? `\nLast transcript update: ${summary}` : ""}` });
      }
    })();
  }

  wakeStuckQueue(reason: (card: Card) => string) {
    const now = Date.now();
    const rows = this.db.query(`SELECT id, queued_since FROM cards c WHERE state = 'queued' AND queued_since <= ? AND queue_notified IS NULL AND ${NEEDS_MET}`).all(now - 60_000) as { id: string; queued_since: number }[];
    for (const { id, queued_since } of rows) this.db.transaction(() => {
      if (!this.db.query(`UPDATE cards AS c SET queue_notified = ? WHERE id = ? AND state = 'queued' AND queued_since = ? AND queue_notified IS NULL AND ${NEEDS_MET}`).run(now, id, queued_since).changes) return;
      const card = this.get(id)!, seconds = Math.floor((now - queued_since) / 1000);
      this.enqueueSystemWake(card.mate, "worker.queued", `${cardLabel(id)} queued for ${seconds}s after scheduling retry. ${reason(card)}`, { cardId: id, queuedSince: queued_since }, { terminal: true });
    })();
  }

  queue(id: string, opts?: { readonly resetAttempts?: boolean; readonly holder?: string; readonly placementRetry?: boolean }): Card | null {
    const current = this.get(id);
    if (!current) return null;
    const state = this.unmetNeeds(current.needs).length ? "waiting" : "queued";
    const card = this.patchCard(id, { state, worker_status: null, claim_by: null, lease_until: null, snooze_until: null, ...(opts?.resetAttempts ? { attempts: 0 } : {}), ...(opts?.holder ? { holder: opts.holder } : {}) }, opts?.placementRetry);
    if (card) this.emit(state === "queued" ? "card.queued" : "card.updated", id, { card });
    return card;
  }

  private mergeApproval(id: string): number | null {
    return (this.db.query("SELECT merge_approval FROM cards WHERE id = ?").get(id) as { merge_approval: number | null } | null)?.merge_approval ?? null;
  }

  hold(id: string, holder: string, opts?: { readonly cardUi?: CardUiPayload; readonly title?: string; readonly searchDescription?: string; readonly reason?: string; readonly by?: string; readonly initiatedBy?: string; readonly failed?: boolean; readonly wakeNote?: string }): Card | null {
    return this.db.transaction(() => {
      const existing = this.get(id);
      if (!existing) return null;
      if (existing.cardUi?.browserHandoff) throw Error(browserDoneRequired);
      const by = opts?.by ?? "system:board";
      if (holder !== "firstmate" && holder !== "captain") throw new Error("Only First Mate or the captain may hold a card.");
      if (holder === "captain" && by !== "firstmate" && by !== "captain") throw new Error("Only First Mate may ask the captain.");
      if (existing.holder === "captain" && holder !== "captain" && by !== "captain") throw new Error("Waiting for the captain's decision.");
      if (existing.state !== "held" && holder !== existing.mate) throw new Error("Hold with the card's mate first.");
      if (opts?.cardUi && existing.state === "held" && existing.holder === "captain") this.addEntry(id, { by, kind: "status", text: `Superseded pending captain decision: ${existing.cardUi?.summary ?? existing.title}` });
      const clearApproval = this.mergeApproval(id) === 1;
      const newPrompt = holder === "captain" && (existing.state !== "held" || existing.holder !== holder);
      this.patchCard(id, { state: "held", holder, worker_status: null, claim_by: null, lease_until: null, snooze_until: null, ...(clearApproval ? { merge_approval: -1 } : {}), card_ui_json: opts?.cardUi || newPrompt ? uiJson(freshPromptUi(holder, opts?.cardUi ?? existing.cardUi ?? undefined)) : existing.cardUi ? JSON.stringify(existing.cardUi) : null, ...(opts?.cardUi ? { repeat_targets_json: null } : {}), ...(opts?.title !== undefined ? { title: opts.title } : {}), ...(opts?.searchDescription !== undefined ? { search_description: opts.searchDescription.slice(0, 140) } : {}) });
      if (opts?.reason) this.addEntry(id, { by, kind: "escalation", text: opts.reason });
      const card = this.get(id)!;
      if (opts?.failed) this.emit("card.failed", id, { card });
      this.emit("card.held", id, { card, holder }, holder !== "captain" && by !== holder && opts?.initiatedBy !== holder ? { mate: holder, note: opts?.wakeNote ?? `${cardLabel(id)} ${card.title} - ${by}: ${opts?.reason || "Ready for review."}`, terminal: true } : undefined);
      return card;
    })();
  }

  returnWorker(id: string, by: string, summary: string, opts?: { readonly approve?: boolean; readonly resumeWatch?: boolean; readonly sharedBrowser?: boolean; readonly fromChat?: boolean; readonly answerAnchor?: number; readonly snapshotPlan?: CardPlanSnapshot | null }) {
    return this.db.transaction(() => {
      const approve = opts?.approve === true, resumeWatch = opts?.resumeWatch === true;
      if (approve && resumeWatch) throw Error("Cannot combine --approve and --resume-watch");
      const card = this.get(id);
      const captainHold = card?.state === "held" && card.holder === "captain" && card.mate === by && opts?.fromChat === true;
      if (!card || card.state !== "held" || card.mate !== by || (!captainHold && card.holder !== by)) {
        if (card?.state === "held" && card.holder === "captain") throw Error("Card is held by the captain in Inbox. Wait for their Inbox decision, or pass --from-chat if they already answered in chat.");
        throw Error("Not the owning mate's hold");
      }
      if (captainHold) {
        if (card.cardUi?.browserHandoff) throw Error(browserDoneRequired);
        if (this.pendingBrowserHandoff(card)) throw Error("Finish or stop the browser handoff before returning this card.");
      }
      if (this.unmetNeeds(card.needs).length) throw new Error("Card still has unmet dependencies.");
      const cleanedUi = captainHold && card.cardUi
        ? CardUiPayloadSchema.parse({ ...card.cardUi, promptId: undefined, uiState: {}, rowIcon: undefined, qa: undefined })
        : card.cardUi?.qa?.length
          ? CardUiPayloadSchema.parse({ ...card.cardUi, qa: undefined })
          : undefined;
      const latest = latestWorkerReport(this.listEntries(id), card.epoch)?.report.status;
      if (approve) {
        if (latest !== "ready-to-merge" && latest !== "regressed") throw Error("Only a reviewed merge or revert may be approved");
        this.patchCard(id, { merge_approval: 1 });
      } else if (this.mergeApproval(id) === 1) {
        this.patchCard(id, { merge_approval: -1 });
      }
      const entryMeta = captainHold ? { fromChat: true, ...(opts?.answerAnchor !== undefined ? { answerAnchor: opts.answerAnchor } : {}) } : undefined;
      if (resumeWatch) {
        if (!card.watch || card.watch.reason !== "timeout" || card.watch.endsAt !== null || latest !== "blocked") {
          throw Error("Only a timeout-blocked deployment watch may use --resume-watch");
        }
        const watch: DeployWatch = { ...card.watch, live: null, endsAt: null, reason: "pending", timeoutAt: Date.now() + card.watch.config.timeoutMinutes * 60_000, evidence: "" };
        this.addEntry(id, { by, kind: "reply", text: summary, meta: entryMeta }, null);
        const updated = this.patchCard(id, { state: "watching", holder: "worker", worker_status: null, claim_by: null, lease_until: null, snooze_until: null, attempts: 0, watch_json: JSON.stringify(watch), ...(cleanedUi !== undefined ? { card_ui_json: JSON.stringify(cleanedUi) } : {}) })!;
        this.emit("card.watching", id, { card: updated, result: summary });
        return updated;
      }
      this.addEntry(id, { by, kind: approve ? "decision" : "reply", text: approve ? "Merge approved. " + summary : summary, meta: entryMeta }, null);
      this.patchCard(id, { shared_browser: opts?.sharedBrowser ? 1 : 0, ...(cleanedUi !== undefined ? { card_ui_json: JSON.stringify(cleanedUi) } : {}), ...(opts?.snapshotPlan ? { plan_json: JSON.stringify(CardPlanSnapshotSchema.parse(opts.snapshotPlan)) } : {}) });
      return this.queue(id, { resetAttempts: true, holder: "worker" })!;
    })();
  }

  updateWatch(card: Card, watch: DeployWatch) {
    return this.db.transaction(() => {
      const current = this.get(card.id);
      if (current?.state !== "watching" || current.epoch !== card.epoch) return;
      const next = JSON.stringify(watch);
      if (JSON.stringify(current.watch ?? null) === next) return;
      this.patchCard(card.id, { watch_json: next });
    })();
  }

  wakeWatch(card: Card, watch: DeployWatch) {
    return this.db.transaction(() => {
      const current = this.get(card.id);
      if (current?.state !== "watching" || current.epoch !== card.epoch) return;
      this.patchCard(card.id, { watch_json: JSON.stringify(watch) });
      this.addEntry(card.id, { by: "system:deploy", kind: "status", text: `Deployment ${watch.reason}. Live: ${watch.live ?? "unconfirmed"}. ${watch.evidence}` });
      this.queue(card.id, { resetAttempts: true, holder: "worker" });
    })();
  }

  recordWorkerReport(id: string, epoch: number, input: WorkerReport, opts?: { synthetic?: boolean; deploy?: DeployWatch["config"]; verifiedWatch?: { readonly live: string | null; readonly evidence: string } }): { readonly card: Card; readonly unlocked: readonly Card[]; readonly startedDeployWatch: boolean } | null {
    return this.db.transaction(() => {
      const live = this.get(id);
      if (!live || live.state !== "running" || live.epoch !== epoch) return null;
      const { summary, ...fields } = input, patch: Record<string, string | number | null> = {};
      let effect: typeof REPORT_EFFECTS[keyof typeof REPORT_EFFECTS] = REPORT_EFFECTS[input.status];
      let startedDeployWatch = false;
      const approval = this.mergeApproval(id);
      if (input.status === "ready-to-merge" && approval !== null) patch.merge_approval = -1;
      if (input.status === "merged" && approval !== null && (opts?.deploy || approval !== 0 || live.watch)) {
        if (approval !== 1 || !input.commit) throw Error("Report the full merge commit after an explicit mate approval");
        patch.merge_approval = -1;
        const config = opts?.deploy ?? live.watch?.config;
        if (config) {
          const watch: DeployWatch = { config, commit: input.commit, live: null, reason: "pending", endsAt: null, timeoutAt: Date.now() + config.timeoutMinutes * 60_000, evidence: "" };
          patch.watch_json = JSON.stringify(watch); effect = "park"; startedDeployWatch = true;
        }
      }
      if (input.status === "watching") {
        const recovered = Boolean(live.watch && live.watch.reason === "unhealthy" && live.watch.endsAt !== null && opts?.verifiedWatch);
        if (!live.watch || !input.evidence || (live.watch.reason !== "landed" && !recovered)) {
          throw Error(live.watch?.reason === "unhealthy" && live.watch.endsAt !== null
            ? "Fresh live-version, health, and smoke verification is required before re-parking; otherwise open a revert PR and report regressed"
            : "Park only after a confirmed deployment and smoke evidence");
        }
        if (recovered) patch.watch_json = JSON.stringify({ ...live.watch, live: opts!.verifiedWatch!.live, endsAt: live.watch.endsAt, reason: "landed", evidence: opts!.verifiedWatch!.evidence });
      }
      if (input.status === "regressed" && (!live.watch || !input.evidence || !input.pr || input.pr === live.prUrl)) throw Error("Report regression evidence and a new revert PR");
      if (live.watch && input.status === "done") {
        const recoveredAtEnd = Boolean(live.watch.reason === "unhealthy" && live.watch.endsAt !== null && Date.now() >= live.watch.endsAt && opts?.verifiedWatch);
        if (!input.evidence || (live.watch.reason !== "ended" && !recoveredAtEnd)) {
          throw Error(live.watch.reason === "unhealthy" && live.watch.endsAt !== null
            ? "Close only after the watch window ends with fresh matching live-version, health, and smoke checks; otherwise report watching once healthy or regressed with a revert PR"
            : "The live version and health must be confirmed at window end; include smoke evidence");
        }
        if (recoveredAtEnd) patch.watch_json = JSON.stringify({ ...live.watch, live: opts!.verifiedWatch!.live, endsAt: live.watch.endsAt, reason: "ended", evidence: opts!.verifiedWatch!.evidence });
        effect = "done";
      }
      if (input.pr) patch.pr_url = input.pr;
      let unlocked: Card[] = [];
      if (effect === "continue") {
        if (input.status === "in-review") patch.worker_status = "in-review";
        else if (input.status === "working") patch.worker_status = "working";
      } else if (effect === "park") {
        Object.assign(patch, { state: "watching", holder: "worker", worker_status: null, lease_until: null, claim_by: null });
      } else if (effect === "done") {
        Object.assign(patch, { state: "done", result: summary, worker_status: null, lease_until: null, claim_by: null, snooze_until: null });
      } else {
        Object.assign(patch, { state: "held", holder: live.mate, worker_status: input.status === "ready-to-merge" ? "ready-to-merge" : null, lease_until: null, claim_by: null, snooze_until: null });
        if (approval === 1) patch.merge_approval = -1;
      }
      const card = Object.keys(patch).length ? this.patchCard(id, patch)! : live;
      const report: RecordedReport = { ...fields, epoch, stateAfter: card.state }, by = opts?.synthetic ? "system:runner" : `worker:${id}`;
      const terminal = reportIsTerminal(report.status);
      this.addEntry(id, { by, kind: "report", text: summary, meta: { report } }, { mate: card.mate, note: formatReportLine(card.id, summary, report), quiet: effect === "continue", terminal, afkDelay: reportDelay[report.status] });
      const updated = this.get(id)!;
      if (input.status === "failed") this.emit("card.failed", id, { card: updated });
      if (effect === "done" || effect === "park") {
        this.emit(effect === "park" ? "card.watching" : "card.done", id, { card: updated, result: summary });
        if (input.status === "merged") this.emit("merge.landed", id, { card: updated, commit: input.commit, pr: input.pr });
        unlocked = this.unlockDependents(id);
      } else if (effect === "hold") {
        this.emit("card.held", id, { card: updated, holder: updated.holder });
      } else if (input.pr || input.status === "in-review" || input.status === "working") {
        this.emit("card.updated", id, { card: updated });
      }
      return { card: updated, unlocked, startedDeployWatch };
    })();
  }

  snooze(id: string, snoozeUntil: number | null, reason?: string): Card | null {
    if (!this.get(id)) return null;
    const targetUntil = snoozeUntil ?? Date.now() + 365 * 86_400_000;
    this.patchCard(id, { snooze_until: targetUntil });
    if (reason) this.addEntry(id, { by: "captain", kind: "status", text: `Deferred: ${reason}`, internal: true });
    const card = this.get(id)!;
    this.emit("card.snoozed", id, { card, snoozeUntil: targetUntil });
    return card;
  }

  unsnooze(id: string): Card | null {
    return this.db.transaction(() => {
      const card = this.patchCard(id, { snooze_until: null });
      if (card) this.emit("card.unsnoozed", id, { card }, card.state === "held" && card.holder !== "captain" ? { mate: card.holder, note: `${cardLabel(card.id)} ${card.title} - snooze expired; back in your court.`, terminal: true } : undefined);
      return card;
    })();
  }

  resurfaceExpiredSnoozes = (): Card[] => (this.db.query("SELECT id FROM cards WHERE state = 'held' AND snooze_until IS NOT NULL AND snooze_until <= ?").all(Date.now()) as Array<{ id: string }>).map((r) => this.unsnooze(r.id)).filter((c): c is Card => c !== null);

  browserLeases() {
    const rows = this.db.query("SELECT id, browser_tabs_json FROM cards WHERE browser_tabs_json IS NOT NULL").all() as { id: string; browser_tabs_json: string }[];
    return rows.map(row => {
      const saved = JSON.parse(row.browser_tabs_json) as string[] | { tabs: string[]; grants: string[]; active?: string; profile?: ProjectBrowser };
      const { tabs, grants, active, profile } = Array.isArray(saved) ? { tabs: saved, grants: [], active: saved.at(-1) } : saved;
      return { cardId: row.id, tabs: new Set(tabs), grants: new Set<string>(grants), active, profile };
    });
  }

  saveBrowserTabs(id: string, lease?: { tabs: Set<string>; grants: Set<string>; active?: string; profile?: ProjectBrowser }) {
    const saved = lease && { tabs: [...lease.tabs], grants: [...lease.grants], active: lease.active, profile: lease.profile };
    this.db.query("UPDATE cards SET browser_tabs_json = ? WHERE id = ?").run(saved ? JSON.stringify(saved) : null, id);
  }

  browserHandoffOwner(task: Card) {
    const workerId = task.cardUi?.browserWorkerId;
    return workerId ? this.get(workerId) : undefined;
  }

  pendingBrowserHandoff(card: Card) {
    return card.sharedBrowser && card.needs.map(id => this.get(id)).find(task => task?.state === "held" && task.cardUi?.browserHandoff && this.browserHandoffOwner(task)?.id === card.id);
  }

  requestBrowserHandoff(note: string, workerId?: string) {
    return this.db.transaction(() => {
      const handoff = this.create({
        mate: "firstmate", holder: "captain", title: browserHandoffTitle(workerId), body: note,
        cardUi: { browserHandoff: "requested", browserWorkerId: workerId ?? null, uiState: {} },
      });
      if (workerId) {
        this.addNeeds(workerId, [handoff.id]);
        this.enqueueSystemWake("firstmate", "browser.requested", `Browser request ${cardLabel(handoff.id)} from card ${cardLabel(workerId)} is already in the captain's Inbox and inline chat. Do not embed it again. Wait for the captain unless help is needed.`, { cardId: handoff.id }, { terminal: true });
      }
      return handoff;
    })();
  }

  handBackBrowser(id: string, visibleTab: string, by: "captain" | "firstmate" = "captain") {
    this.db.transaction(() => {
      const task = this.get(id);
      if (!task?.cardUi?.browserHandoff || task.state !== "held" || task.holder !== "captain") throw Error("Browser handoff is no longer pending.");
      const action = by === "captain" ? "The captain handed back" : "First Mate reclaimed";
      const wake = `${action} the browser (${cardLabel(id)}: ${task.body}). Use switch_tab(${JSON.stringify(visibleTab)}, activate=True) to resume on the tab the captain left visible. Check the page and resume the task.`;
      const worker = this.browserHandoffOwner(task);
      if ((task.cardUi.browserWorkerId && !worker) || (worker && (worker.state !== "waiting" || !worker.needs.includes(id)))) throw Error("Worker is no longer waiting for the browser.");
      const result = worker ? `Browser handed back to card ${cardLabel(worker.id)}.` : "Browser handed back to First Mate.";
      this.patchCard(id, { card_ui_json: JSON.stringify({ ...task.cardUi, browserHandoff: "returned" }) });
      this.completeCard(id, result, by);
      if (worker) this.addEntry(worker.id, { by: "system:browser", kind: "status", text: wake, meta: { epoch: worker.epoch + 1 } });
      else if (by === "captain") this.enqueueSystemWake("firstmate", "browser.done", wake, { handoffId: id }, { terminal: true, coalesce: false });
    })();
  }

  private unlockDependents(id: string): Card[] {
    const unlocked: Card[] = [];
    for (const dep of this.listDependents(id)) {
      if (dep.state !== "waiting" || this.unmetNeeds(dep.needs).length > 0) continue;
      const next = this.patchCard(dep.id, { state: dep.project ? "queued" : "held", holder: dep.project ? "worker" : dep.mate })!;
      this.addEntry(dep.id, { by: "system:board", kind: "status", text: `All prerequisites satisfied (${dep.needs.map(cardLabel).join(", ")}); now ${next.state}.` });
      this.emit(next.state === "queued" ? "card.queued" : "card.held", dep.id, { card: next, holder: next.holder }, next.state === "held" ? { mate: next.holder, note: `${cardLabel(next.id)} ${next.title} unblocked and ready.`, terminal: true } : undefined);
      unlocked.push(next);
    }
    return unlocked;
  }

  closeCard(id: string, result: string, by = "firstmate") {
    return this.db.transaction(() => {
      const card = this.get(id);
      if (!card) return null;
      if (card.cardUi?.browserHandoff) {
        const worker = this.browserHandoffOwner(card);
        if (worker && (worker.state === "running" || worker.state === "waiting") && worker.needs.includes(id)) {
          this.addEntry(worker.id, { by: "system:browser", kind: "status", text: `First Mate closed the browser request (${cardLabel(id)}): ${result}. Check the page and resume the task.`, meta: { epoch: worker.epoch + 1 } });
        }
      }
      return this.completeCard(id, result, by);
    })();
  }

  private completeCard(id: string, result: string, by: string) {
    this.patchCard(id, { state: "done", result, worker_status: null, claim_by: null, lease_until: null, snooze_until: null });
    if (result) this.addEntry(id, { by, kind: "status", text: result });
    const card = this.get(id)!;
    this.emit("card.done", id, { card, result });
    return { card, unlocked: this.unlockDependents(id) };
  }

  cancelCard(id: string, reason: string, by = "firstmate", opts?: { readonly cancelExclusiveNeeds?: boolean }) {
    return this.db.transaction(() => {
      const target = this.get(id);
      if (!target) return null;
      this.patchCard(id, { state: "canceled", result: reason, worker_status: null, claim_by: null, lease_until: null, snooze_until: null });
      if (reason) this.addEntry(id, { by, kind: "status", text: `Canceled: ${reason}` });
      const card = this.get(id)!;
      this.emit("card.canceled", id, { card, reason });
      const impactedDependents: Card[] = [];
      const owner = target.cardUi?.browserHandoff && this.browserHandoffOwner(target)?.id;
      for (const dep of this.listDependents(id)) {
        if (owner === dep.id) {
          this.patchCard(dep.id, { needs_json: JSON.stringify(dep.needs.filter(need => need !== id)) });
          if (dep.state !== "waiting" && dep.state !== "running") continue;
        }
        if (dep.state === "done" || dep.state === "canceled") continue;
        const held = this.patchCard(dep.id, { state: "held", holder: dep.mate, worker_status: null, claim_by: null, lease_until: null })!;
        this.addEntry(dep.id, { by: "system:board", kind: "escalation", text: owner === dep.id ? `Browser handoff canceled (${reason}). Resume when ready.` : `Prerequisite ${cardLabel(id)} was canceled (${reason}). Decide whether to cancel or reparent ${cardLabel(dep.id)}.` });
        this.emit("card.held", dep.id, { card: held, holder: held.holder }, { mate: held.holder, note: `${cardLabel(dep.id)} ${dep.title} - prerequisite ${cardLabel(id)} was canceled.`, terminal: true });
        impactedDependents.push(held);
      }
      const canceledDeps: Card[] = [];
      if (opts?.cancelExclusiveNeeds) {
        const seen = new Set<string>(), queue = [...target.needs];
        while (queue.length) {
          const nid = queue.shift()!;
          if (seen.has(nid)) continue;
          seen.add(nid);
          const need = this.get(nid);
          if (!need || need.state === "done" || need.state === "canceled") continue;
          const active = this.listDependents(nid).filter((d) => d.id !== id && d.state !== "done" && d.state !== "canceled");
          if (active.length) continue;
          const canceled = this.patchCard(nid, { state: "canceled", result: `Exclusive prerequisite of canceled ${cardLabel(id)}`, worker_status: null, claim_by: null, lease_until: null })!;
          this.addEntry(nid, { by, kind: "status", text: `Canceled as exclusive prerequisite of ${cardLabel(id)}.` });
          this.emit("card.canceled", nid, { card: canceled, reason: `Exclusive prerequisite of canceled ${cardLabel(id)}` });
          canceledDeps.push(canceled);
          queue.push(...need.needs);
        }
      }
      return { card, impactedDependents, canceledDeps };
    })();
  }

  recentEvents = (limit = 50): BoardEvent[] => (this.db.query("SELECT * FROM events ORDER BY seq DESC LIMIT ?").all(limit) as Row[]).map((r) => ({ seq: r.seq as number, type: r.type as string, cardId: r.card_id as string | null, payload: parseJson<Record<string, unknown>>(r.payload_json, {}), createdAt: r.created_at as number }));

  private mapFork(r: Row): SessionFork {
    return {
      id: r.id as string,
      title: r.title as string,
      parentConvId: r.parent_conv_id as string,
      forkAt: r.fork_at as number,
      conversationId: r.conversation_id as string,
      optchatScope: r.optchat_scope as string,
      project: (r.project as string | null) ?? null,
      host: (r.host as string | null) ?? null,
      worktreePath: (r.worktree_path as string | null) ?? null,
      branchName: (r.branch_name as string | null) ?? null,
      cardId: (r.card_id as string | null) ?? null,
      status: r.status === "archived" ? "archived" : "active",
      handbackSummary: (r.handback_summary as string) ?? "",
      createdAt: r.created_at as number,
      updatedAt: r.updated_at as number,
    };
  }

  createFork(input: {
    readonly id: string; readonly title: string; readonly parentConvId: string; readonly forkAt: number;
    readonly conversationId: string; readonly optchatScope: string; readonly project: string | null;
    readonly host?: string | null; readonly worktreePath?: string | null; readonly branchName?: string | null; readonly cardId?: string | null;
  }): SessionFork {
    return this.db.transaction(() => {
      const now = Date.now(), { id, optchatScope } = input;
      const title = input.title.trim().slice(0, 80) || "Session fork";
      this.db.query(`INSERT INTO session_forks (id, title, parent_conv_id, fork_at, conversation_id, optchat_scope, project, host, worktree_path, branch_name, card_id, status, handback_summary, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', '', ?, ?)`)
        .run(id, title, input.parentConvId, input.forkAt, input.conversationId, optchatScope, input.project ?? null, input.host ?? null, input.worktreePath ?? null, input.branchName ?? null, input.cardId ?? null, now, now);
      const fork = this.getFork(id)!;
      this.bus.publish("fork.created", { forkId: fork.id, fork });
      return fork;
    })();
  }

  getFork = (id: string): SessionFork | null => {
    const r = this.db.query("SELECT * FROM session_forks WHERE id = ?").get(id) as Row | null;
    return r ? this.mapFork(r) : null;
  };

  listForks(filter?: { readonly status?: SessionForkStatus }): SessionFork[] {
    const sql = filter?.status ? "SELECT * FROM session_forks WHERE status = ? ORDER BY updated_at DESC, id DESC" : "SELECT * FROM session_forks ORDER BY updated_at DESC, id DESC";
    const rows = (filter?.status ? this.db.query(sql).all(filter.status) : this.db.query(sql).all()) as Row[];
    return rows.map((r) => this.mapFork(r));
  }

  updateFork(id: string, patch: {
    readonly cardId?: string | null;
    readonly status?: SessionForkStatus; readonly handbackSummary?: string;
  }): SessionFork | null {
    return this.db.transaction(() => {
      const existing = this.getFork(id);
      if (!existing) return null;
      const cols: Record<string, string | number | null> = {};
      if (patch.cardId !== undefined) cols.card_id = patch.cardId;
      if (patch.status !== undefined) cols.status = patch.status;
      if (patch.handbackSummary !== undefined) cols.handback_summary = patch.handbackSummary;
      const entries = Object.entries(cols);
      this.db.query(`UPDATE session_forks SET ${[...entries.map(([k]) => `${k} = ?`), "updated_at = MAX(?, updated_at + 1)"].join(", ")} WHERE id = ?`).run(...entries.map(([, v]) => v), Date.now(), id);
      const updated = this.getFork(id)!;
      this.bus.publish("fork.updated", { forkId: updated.id, fork: updated });
      return updated;
    })();
  }

  private mapCard(r: Row): Card {
    const rawWs = r.worker_status as string | null;
    const workerStatus: WorkerStatus = rawWs === "working" || rawWs === "in-review" || rawWs === "ready-to-merge" ? rawWs : null;
    return {
      id: r.id as string, initiativeId: (r.initiative_id as string | null) ?? null, initiativeSource: r.initiative_source === "manual" ? "manual" : "auto",
      sharedBrowser: Boolean(r.shared_browser),
      forkMeta: parseJson<CardForkMeta | null>(r.fork_meta_json, null),
      branchFrom: (r.branch_from as string | null) ?? null, mate: r.mate as string, title: r.title as string, searchDescription: (r.search_description as string) ?? "",
      body: (r.body as string) ?? "", state: r.state as CardState, holder: r.holder as string, project: (r.project as string | null) ?? null,
      host: (r.host as string | null) ?? null, needs: parseJson<string[]>(r.needs_json, []), conversationId: (r.conversation_id as string | null) ?? null,
      worktreePath: (r.worktree_path as string | null) ?? null, branchRenameAvailable: Boolean(r.branch_rename_available), branchName: (r.branch_name as string | null) ?? null, prUrl: (r.pr_url as string | null) ?? null,
      cardUi: CardUiPayloadSchema.safeParse(parseJson<unknown>(r.card_ui_json, null)).data ?? null,
      plan: CardPlanSnapshotSchema.safeParse(parseJson<unknown>(r.plan_json, null)).data ?? null,
      attachments: normalizeAttachments(parseJson<unknown>(r.attachments_json, [])),
      watch: parseJson<DeployWatch | null>(r.watch_json, null), workerStatus, captainMsgId: typeof r.captain_msg_id === "number" ? r.captain_msg_id : null,
      snoozeUntil: (r.snooze_until as number | null) ?? null, epoch: r.epoch as number, attempts: r.attempts as number,
      leaseUntil: (r.lease_until as number | null) ?? null, runningSince: (r.running_since as number | null) ?? null,
      result: (r.result as string) ?? "", createdBy: (r.created_by as string) ?? "firstmate", kindSource: r.kind_source === "mate:emit" ? "mate:emit" : null,
      createdAt: r.created_at as number, updatedAt: r.updated_at as number, entryCount: (r.entry_count as number) ?? 0,
    };
  }
}
