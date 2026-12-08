import type { CardStore } from "../board/store.ts";

export class MateTurns {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly scheduled = new Set<string>();
  private readonly retryAfter = new Map<string, number>();
  private readonly lastWakeAt = new Map<string, number>();

  constructor(private readonly minWakeGapMs = 15_000) {}

  run<T>(mate: string, turn: () => Promise<T>): Promise<T> {
    const result = (this.tails.get(mate) ?? Promise.resolve()).then(turn);
    const tail = result
      .then(
        () => {},
        () => {},
      )
      .finally(() => {
        if (this.tails.get(mate) === tail) this.tails.delete(mate);
      });
    this.tails.set(mate, tail);
    return result;
  }

  poll(
    store: CardStore,
    mates: ReadonlySet<string>,
    deliver: (mate: string, id: number, notes: string[]) => Promise<void>,
    onError: (mate: string, err: unknown) => void,
  ): void {
    const now = Date.now();
    for (const mate of store.matesWithPendingWakes()) {
      if (!mates.has(mate) || this.scheduled.has(mate)) continue;
      if ((this.retryAfter.get(mate) ?? 0) > now) continue;
      const last = this.lastWakeAt.get(mate);
      if (last !== undefined && now - last < this.minWakeGapMs) continue;
      this.scheduled.add(mate);
      void this.run(mate, async () => {
        const batch = store.nextWakeBatch(mate);
        if (!batch) return;
        await deliver(mate, batch.id, batch.notes);
        store.acknowledgeWakeBatch(mate, batch.id, batch.notes);
        this.lastWakeAt.set(mate, Date.now());
        this.retryAfter.delete(mate);
      })
        .catch((err: unknown) => {
          this.retryAfter.set(mate, Date.now() + 60_000);
          onError(mate, err);
        })
        .finally(() => this.scheduled.delete(mate));
    }
  }
}
