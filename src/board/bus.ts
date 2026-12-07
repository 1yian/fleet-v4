export interface LiveBusEvent {
  readonly type: string;
  readonly ts: number;
  readonly data: Record<string, unknown>;
}

type Listener = (event: LiveBusEvent) => void;

export class EventBus {
  private readonly listeners = new Set<Listener>();
  private readonly ring: LiveBusEvent[] = [];
  private readonly maxRing = 150;

  publish(type: string, data: Record<string, unknown>): LiveBusEvent {
    const event: LiveBusEvent = { type, ts: Date.now(), data };
    this.ring.push(event);
    if (this.ring.length > this.maxRing) {
      this.ring.splice(0, this.ring.length - this.maxRing);
    }
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {}
    }
    return event;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  recent(limit = 50): readonly LiveBusEvent[] {
    return this.ring.slice(-limit);
  }
}
