export class HostSemaphore {
  private readonly maxSlots: number;
  private active = 0;
  private readonly waiters: Array<{ readonly slots: number; readonly resolve: () => void }> = [];

  constructor(maxSlots = 2) {
    this.maxSlots = Math.max(1, maxSlots);
  }

  getStats(): { readonly active: number; readonly maxSlots: number; readonly queued: number } {
    return {
      active: this.active,
      maxSlots: this.maxSlots,
      queued: this.waiters.length,
    };
  }

  async acquire(slots = 1): Promise<() => void> {
    const needed = Math.min(Math.max(1, slots), this.maxSlots);
    if (this.active + needed <= this.maxSlots && this.waiters.length === 0) {
      this.active += needed;
      return () => this.release(needed);
    }
    await new Promise<void>((resolve) => {
      this.waiters.push({ slots: needed, resolve });
    });
    return () => this.release(needed);
  }

  private release(slots: number): void {
    this.active = Math.max(0, this.active - slots);
    while (this.waiters.length > 0) {
      const next = this.waiters[0]!;
      if (this.active + next.slots > this.maxSlots) break;
      this.waiters.shift();
      this.active += next.slots;
      next.resolve();
    }
  }

  async run<T>(fn: () => Promise<T>, slots = 1): Promise<T> {
    const release = await this.acquire(slots);
    try {
      return await fn();
    } finally {
      release();
    }
  }
}
