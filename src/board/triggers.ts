import { cardLabel } from "./cardIds.ts";
import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";

const specSchema = z
  .object({
    when: z.string().min(1),
    note: z.string().trim().min(1),
    every: z.string().optional(),
    timeoutMs: z.number().int().min(100).max(300000).default(30000),
    timezone: z.string().default("UTC"),
    machine: z.string().optional(),
    mode: z.enum(["success", "changed"]).default("success"),
    do: z.enum(["wake", "dispatch"]).default("wake"),
    project: z.string().optional(),
    body: z.string().optional(),
    repeat: z.boolean().default(false),
    until: z.string().optional(),
    maxFires: z.number().int().positive().optional(),
  })
  .strict();
export type TriggerSpec = z.infer<typeof specSchema>;
export interface Trigger {
  id: string;
  owner: "firstmate";
  spec: TriggerSpec;
  state: "active" | "paused" | "fired" | "failed" | "expired";
  next: number;
  expires: number | null;
  fires: number;
  errors: number;
  hash: string | null;
  version: number;
  last: number | null;
}
type Row = Omit<Trigger, "spec"> & { spec: string };
const decode = (r: Row): Trigger => ({ ...r, spec: JSON.parse(r.spec) as TriggerSpec });
function duration(s: string) {
  const m = /^(\d+)(s|m|h|d)$/u.exec(s);
  if (!m) throw Error(`Invalid duration: ${s}`);
  const units: Record<string, number> = { s: 1000, m: 60000, h: 3600000, d: 86400000 };
  const n = Number(m[1]) * units[m[2]!]!;
  if (!Number.isSafeInteger(n) || n < 1000) throw Error(`Invalid duration: ${s}`);
  return n;
}

export function retiredSelector(when: string) {
  if (!when.startsWith("event:")) return false;
  const [type, ...filters] = when.slice(6).split(" "), holders = type === "card.held" ? ["firstmate", "captain"] : ["firstmate", "captain", "worker"];
  return filters.some((f) => {
    const [k, v] = f.split("=");
    return k === "mate" ? v !== "firstmate" : k === "holder" && !holders.includes(v!);
  });
}
declare const Temporal: { ZonedDateTime: { from(s: string): { epochMilliseconds: number } } };
function due(s: TriggerSpec, now: number, first: boolean): number {
  const value = s.when.slice(s.when.indexOf(":") + 1);
  if (s.when.startsWith("check:") && value.trim()) {
    const step = duration(s.every ?? "1m");
    return first ? now : now + step;
  }
  if (
    s.when.startsWith("event:") &&
    /^(card\.(done|closed|canceled|held|failed)|merge\.landed)( (project|holder|mate)=[^\s=]+)*$/u.test(value)
  )
    return 0;
  if (s.when.startsWith("every:")) return now + duration(value);
  if (s.when.startsWith("cron:")) {
    const next = Bun.cron.parse(value, now, { tz: s.timezone });
    if (next) return +next;
  }
  if (s.when.startsWith("at:")) {
    const at = Temporal.ZonedDateTime.from(`${value}[${s.timezone}]`).epochMilliseconds;
    if (Number.isFinite(at)) return at;
  }
  throw Error("Invalid trigger condition");
}
export interface CheckResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}
export class TriggerStore {
  private busy = new Set<string>();
  constructor(
    private db: Database,
    private action: (t: Trigger, event?: Record<string, unknown>) => string,
    private changed: () => void,
    private validateProject: (project: string) => void,
  ) {
    db.run(`CREATE TABLE IF NOT EXISTS triggers(id TEXT PRIMARY KEY, owner TEXT NOT NULL, spec TEXT NOT NULL,state TEXT NOT NULL,next INTEGER NOT NULL,expires INTEGER,fires INTEGER DEFAULT 0,errors INTEGER DEFAULT 0,hash TEXT,version INTEGER DEFAULT 0,last INTEGER);
      CREATE INDEX IF NOT EXISTS idx_events_type_seq ON events(type,seq);
      CREATE INDEX IF NOT EXISTS idx_trigger_due ON triggers(state,next);
      CREATE TABLE IF NOT EXISTS trigger_log(id TEXT REFERENCES triggers(id) ON DELETE CASCADE, occurrence TEXT, time INTEGER,result TEXT,tail TEXT,PRIMARY KEY(id,occurrence));`);
  }
  list() {
    return (this.db.query("SELECT * FROM triggers ORDER BY next,id").all() as Row[]).map(decode);
  }
  get(id: string) {
    const row = this.db.query("SELECT * FROM triggers WHERE id=?").get(id) as Row | null;
    if (!row) throw Error("Trigger not found");
    return decode(row);
  }
  log(id: string, limit = 100) {
    return this.db
      .query("SELECT occurrence,time,result,tail FROM trigger_log WHERE id=? ORDER BY time DESC,rowid DESC LIMIT ?")
      .all(id, limit) as Array<{ occurrence: string; time: number; result: string; tail: string }>;
  }
  private prepare(input: unknown, now: number) {
    const spec = specSchema.parse(input);
    new Intl.DateTimeFormat("en", { timeZone: spec.timezone });
    const next = due(spec, now, true);
    if (retiredSelector(spec.when)) throw Error("Mate selectors are retired. Filter by project, or holder=firstmate|captain|worker.");
    if (spec.do === "dispatch" && (!spec.project || !spec.body?.trim()))
      throw Error("dispatch requires project and body");
    if (spec.do === "dispatch") this.validateProject(spec.project!);
    return {
      spec,
      next: spec.when.startsWith("event:") ? this.watermark() : next,
      expires: spec.until ? now + duration(spec.until) : null,
    };
  }
  add(input: unknown, now = Date.now()) {
    const id = `t-${randomUUID().slice(0, 8)}`;
    const { spec, next, expires } = this.prepare(input, now);
    return this.db.transaction(() => {
      this.db
        .query("INSERT INTO triggers(id,owner,spec,state,next,expires) VALUES(?,'firstmate',?,'active',?,?)")
        .run(id, JSON.stringify(spec), next, expires);
      const t = this.get(id);
      this.changed();
      return t;
    })();
  }
  private watermark() {
    return (this.db.query("SELECT IFNULL(MAX(seq),0) AS seq FROM events").get() as { seq: number }).seq;
  }
  manage(id: string, op: string) {
    const t = this.get(id);
    if (op === "resume" && retiredSelector(t.spec.when)) throw Error("This routine filters a retired mate. Remove it and add a project routine.");
    if (op === "show") return { trigger: t, log: this.log(id).map((run) => ({ ...run, result: cardLabel(run.result) })) };
    if (op === "rm") this.db.query("DELETE FROM triggers WHERE id=?").run(id);
    else if ((op === "pause" && t.state === "active") || (op === "resume" && t.state === "paused"))
      this.db
        .query("UPDATE triggers SET state=?,next=?,version=version+1 WHERE id=?")
        .run(
          op === "pause" ? "paused" : "active",
          op === "resume" && t.spec.when.startsWith("event:") ? this.watermark() : t.next,
          id,
        );
    else throw Error("Invalid trigger transition");
    this.changed();
    return { id, op };
  }
  private isSelfMergedOutput(stdout: string): boolean {
    const lines = stdout.trim().split(/\r?\n/u).map((l) => l.trim()).filter(Boolean);
    if (!lines.length) return false;
    const refTable = lines.length > 1 && lines.every((l) => /^[0-9a-f]{40}\s+\S+/iu.test(l));
    const candidates = refTable
      ? lines.map((l) => l.slice(0, 40).toLowerCase())
      : (() => {
          const full = lines[0]!.match(/\b[0-9a-f]{40}\b/iu)?.[0]?.toLowerCase();
          if (full) return [full];
          const short = lines[0]!.match(/^([0-9a-f]{7,39})(?:\s|$)/iu)?.[1]?.toLowerCase();
          return short ? [short] : [];
        })();
    if (!candidates.length) return false;
    const landed = (this.db
      .query("SELECT json_extract(payload_json, '$.commit') AS sha FROM events WHERE type = 'merge.landed' AND json_extract(payload_json, '$.commit') IS NOT NULL ORDER BY seq DESC LIMIT 200")
      .all() as Array<{ sha: string }>)
      .map((r) => r.sha.trim().toLowerCase())
      .filter((sha) => /^[0-9a-f]{7,40}$/u.test(sha));
    if (!landed.length) return false;
    const matchesLanded = (sha: string) => landed.some((c) => c === sha || (sha.length >= 7 && c.startsWith(sha)) || (c.length >= 7 && sha.startsWith(c)));
    return candidates.every(matchesLanded);
  }
  private finish(
    t: Trigger,
    now: number,
    r?: CheckResult,
    scrub: (s: string) => string = (s) => s,
    event?: { seq: number; data: Record<string, unknown> },
  ) {
    this.db.transaction(() => {
      const row = this.db
        .query("SELECT 1 FROM triggers WHERE id=? AND version=? AND state='active' AND (expires IS NULL OR expires>?)")
        .get(t.id, t.version, now);
      if (!row) return;
      const hash = r?.exitCode === 0 ? createHash("sha256").update(r.stdout).digest("hex") : t.hash;
      const changed = Boolean(r && r.exitCode === 0 && t.spec.mode === "changed" && t.hash !== null && hash !== t.hash);
      const selfMerge = changed && this.isSelfMergedOutput(r!.stdout);
      const fire = !r || (r.exitCode === 0 && (t.spec.mode === "success" || (changed && !selfMerge)));

      const errors = r && r.exitCode !== 0 && r.exitCode !== 1 ? t.errors + 1 : 0;
      let state: Trigger["state"] =
        fire && (!t.spec.repeat || t.fires + 1 >= (t.spec.maxFires ?? Infinity) || t.spec.when.startsWith("at:"))
          ? "fired"
          : "active";
      let result: string = errors ? `exit ${r?.exitCode}` : r?.exitCode === 1 ? "not ready" : selfMerge ? "self-merge" : "unchanged";
      if (fire) {
        try {
          result = this.db.transaction(() => this.action(t, event?.data))();
        } catch (e) {
          result = scrub(String(e));
          state = "failed";
        }
      }
      let next = now;
      if (state === "active") {
        next = event?.seq ?? due(t.spec, now, false);
        if (t.spec.when.startsWith("every:")) next -= (now - t.next) % (next - now);
        if (errors) next += Math.min(3600000, (next - now) * (2 ** Math.min(errors, 10) - 1));
      }
      this.db
        .query("INSERT INTO trigger_log VALUES(?,?,?,?,?)")
        .run(
          t.id,
          event ? `event:${event.seq}` : `due:${t.next}:${t.version}`,
          now,
          result,
          r ? scrub([r.stdout, r.stderr].filter(Boolean).join("\n")).slice(-1500) : "",
        );
      this.db
        .query("UPDATE triggers SET state=?,next=?,hash=?,errors=?,version=version+1,fires=fires+?,last=? WHERE id=?")
        .run(state, next, hash, errors, Number(fire && state !== "failed"), fire ? now : t.last, t.id);
    })();
    this.changed();
  }
  pollEvents(now = Date.now()) {
    for (const row of this.db
      .query(
        "SELECT * FROM triggers WHERE state='active' AND json_extract(spec,'$.when') LIKE 'event:%' AND (expires IS NULL OR expires>?)",
      )
      .all(now) as Row[]) {
      let t = decode(row);
      const [type, ...filters] = t.spec.when.slice(6).split(" ");
      const types =
        type === "card.closed"
          ? ["card.done", "card.canceled"]
          : type === "card.held"
            ? ["card.held", "card.created"]
            : [type!];
      const end = this.watermark();
      for (const e of this.db
        .query(
          "SELECT seq,type,payload_json FROM events WHERE seq>? AND seq<=? AND type IN (?,?) ORDER BY seq LIMIT 64",
        )
        .all(t.next, end, types[0]!, types.at(-1)!) as Array<{ seq: number; type: string; payload_json: string }>) {
        const data = JSON.parse(e.payload_json) as { card?: Record<string, unknown> };

        const held =
          e.type !== "card.created" ||
          (data.card?.state === "held" && !String(data.card.createdBy).startsWith("trigger"));
        if (
          held &&
          filters.every((f) => {
            const [k, v] = f.split("=");
            return data.card?.[k!] === v;
          })
        ) {
          this.finish(t, now, undefined, undefined, { seq: e.seq, data: { ...data, type: e.type } });
          t = this.get(t.id);
          if (t.state !== "active") break;
        } else this.db.query("UPDATE triggers SET next=? WHERE id=?").run(e.seq, t.id);
      }
    }
  }
  async tick(check: (s: TriggerSpec) => Promise<CheckResult>, scrub: (s: string) => string, clock = Date.now) {
    const now = clock();
    if (
      this.db
        .query(
          "UPDATE triggers SET state='expired',version=version+1 WHERE state IN ('active','paused') AND expires<=?",
        )
        .run(now).changes
    )
      this.changed();
    this.pollEvents(now);
    const pending: Promise<void>[] = [];
    for (const t of (
      this.db
        .query(
          "SELECT * FROM triggers WHERE state='active' AND json_extract(spec,'$.when') NOT LIKE 'event:%' AND next<=? ORDER BY next,id",
        )
        .all(now) as Row[]
    ).map(decode)) {
      if (!t.spec.when.startsWith("check:")) {
        this.finish(t, now);
        continue;
      }
      if (this.busy.has(t.id) || this.busy.size >= 3) continue;
      this.busy.add(t.id);
      pending.push(
        Promise.resolve()
          .then(() => check(t.spec))
          .catch((e) => ({ exitCode: -1, stdout: "", stderr: String(e) }))
          .then((r) => this.finish(t, clock(), r, scrub))
          .finally(() => this.busy.delete(t.id)),
      );
    }
    await Promise.all(pending);
  }
}
