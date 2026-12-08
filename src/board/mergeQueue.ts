import type { Database } from "bun:sqlite";

export interface MergeItem {
  project: string;
  id: string;
  kind: "card" | "upstream";
  phase: "ready" | "builder" | "pending" | "blocked";
  head: string;
  approval: string | null;
}

export class MergeQueue {
  constructor(private db: Database, private changed: () => void) {
    db.run(`CREATE TABLE IF NOT EXISTS merge_queue (
      project TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, phase TEXT NOT NULL,
      head TEXT NOT NULL, approval TEXT, pos INTEGER NOT NULL, PRIMARY KEY(project,id)
    );
    CREATE INDEX IF NOT EXISTS merge_queue_order ON merge_queue(project,pos);
    CREATE TRIGGER IF NOT EXISTS merge_queue_closed AFTER UPDATE OF state ON cards
      WHEN NEW.state IN ('done','canceled') BEGIN
        DELETE FROM merge_queue WHERE project=NEW.project AND id=NEW.id AND kind='card';
      END`);
  }

  list(project?: string): MergeItem[] {
    const select = "SELECT project,id,kind,phase,head,approval FROM merge_queue";
    // Pending builders keep their approval order (pos) but aren't eligible to land.
    const order = "phase = 'pending', pos";
    return project === undefined
      ? this.db.query<MergeItem, []>(`${select} ORDER BY project,${order}`).all()
      : this.db.query<MergeItem, [string]>(`${select} WHERE project=? ORDER BY ${order}`).all(project);
  }

  // A returning builder updates its approved SHA without losing its place. Commit
  // any card holder/phase change in the same transaction as the queue mutation.
  admit(item: MergeItem, transition?: () => void): void {
    this.db.transaction(() => {
      transition?.();
      this.db.query(`INSERT INTO merge_queue(project,id,kind,phase,head,approval,pos)
        VALUES(?,?,?,?,?,?,(SELECT coalesce(max(pos),0)+1 FROM merge_queue WHERE project=?))
        ON CONFLICT(project,id) DO UPDATE SET phase=excluded.phase,head=excluded.head,approval=excluded.approval`
      ).run(item.project, item.id, item.kind, item.phase, item.head, item.approval, item.project);
    })();
    this.changed();
  }

  remove(project: string, id: string, transition?: () => void): void {
    const removed = this.db.transaction(() => {
      const { changes } = this.db.query("DELETE FROM merge_queue WHERE project=? AND id=?").run(project, id);
      if (changes) transition?.();
      return changes;
    })();
    if (removed) this.changed();
  }

  yieldBuilder(project: string, id: string): boolean {
    const changed = this.db.query("UPDATE merge_queue SET phase='pending' WHERE project=? AND id=? AND phase='builder'").run(project, id).changes > 0;
    if (changed) this.changed();
    return changed;
  }

  move(project: string, from: number, to: number): boolean {
    const rows = this.db.query<{ id: string; pos: number }, [string]>(
      "SELECT id,pos FROM merge_queue WHERE project=? AND phase!='pending' ORDER BY pos"
    ).all(project);
    if (!rows[from] || !rows[to] || from === to) return false;
    const positions = rows.map(row => row.pos);
    rows.splice(to, 0, rows.splice(from, 1)[0]!);
    const setPosition = this.db.query("UPDATE merge_queue SET pos=? WHERE project=? AND id=?");
    this.db.transaction(() => {
      for (let i = Math.min(from, to); i <= Math.max(from, to); i++) setPosition.run(positions[i]!, project, rows[i]!.id);
    })();
    this.changed();
    return true;
  }
}
