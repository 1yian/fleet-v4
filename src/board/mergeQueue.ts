import type { Database } from "bun:sqlite";

export interface MergeItem {
  project: string;
  id: string;
  kind: "card" | "upstream";
  phase: "ready" | "builder" | "blocked";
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
    return project === undefined
      ? this.db.query<MergeItem, []>(`${select} ORDER BY project,pos`).all()
      : this.db.query<MergeItem, [string]>(`${select} WHERE project=? ORDER BY pos`).all(project);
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

  moveUp(project: string, id: string): void {
    const rows = this.list(project);
    const i = rows.findIndex(row => row.id === id);
    if (i < 1) return;
    [rows[i - 1], rows[i]] = [rows[i]!, rows[i - 1]!];
    const setPosition = this.db.query("UPDATE merge_queue SET pos=? WHERE project=? AND id=?");
    this.db.transaction(() => rows.forEach((row, index) => setPosition.run(index, project, row.id)))();
    this.changed();
  }
}
