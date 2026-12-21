import type { Database } from "bun:sqlite";
import { z } from "zod";
import type { EventBus } from "./types.ts";

const IDLE_MS = 15 * 60_000;
export type Presence = { mode: "active" | "manual" | "idle"; auto: boolean; revision: number };
export const presenceAction = z.discriminatedUnion("action", [
  z.object({ action: z.literal("input"), revision: z.number().int().nonnegative() }),
  z.object({ action: z.literal("afk") }),
  z.object({ action: z.literal("back") }),
  z.object({ action: z.literal("auto"), enabled: z.boolean() }),
]);
export type PresenceAction = z.infer<typeof presenceAction>;

export class CaptainPresence {
  private state: Presence;
  private lastInput: number;

  constructor(private db: Database, private bus: EventBus) {
    db.run("CREATE TABLE IF NOT EXISTS captain_presence (id INTEGER PRIMARY KEY, mode TEXT NOT NULL, auto INTEGER NOT NULL, revision INTEGER NOT NULL, last_input INTEGER NOT NULL)");
    db.query("INSERT OR IGNORE INTO captain_presence VALUES (1, 'active', 1, 0, ?)").run(Date.now());
    const row = db.query("SELECT * FROM captain_presence WHERE id=1").get() as { mode: Presence["mode"]; auto: number; revision: number; last_input: number };
    this.state = { mode: row.mode, auto: Boolean(row.auto), revision: row.revision };
    this.lastInput = row.last_input;
    this.checkIdle();
  }

  get current() { return this.state; }
  get afk() { return this.state.mode !== "active"; }

  checkIdle() {
    if (this.state.auto && !this.afk && Date.now() - this.lastInput >= IDLE_MS) this.save("idle", true, this.lastInput);
  }

  update(change: PresenceAction) {
    if (change.action === "input" && this.state.mode === "manual" && change.revision < this.state.revision) return this.state;
    return this.save(change.action === "afk" ? "manual" : "active", change.action === "auto" ? change.enabled : this.state.auto, Date.now());
  }

  private save(mode: Presence["mode"], auto: boolean, lastInput: number) {
    const changed = mode !== this.state.mode || auto !== this.state.auto;
    const revision = this.state.revision + Number(changed);
    this.db.query("UPDATE captain_presence SET mode=?, auto=?, revision=?, last_input=? WHERE id=1").run(mode, Number(auto), revision, lastInput);
    this.lastInput = lastInput;
    if (changed) {
      this.state = { mode, auto, revision };
      this.bus.publish("presence.changed", { presence: this.state });
    }
    return this.state;
  }
}
