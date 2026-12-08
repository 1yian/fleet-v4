import { useCallback, useSyncExternalStore } from 'react';
import type { LiveStreamState } from './types.ts';

// Events contain complete snapshots, so only the newest one per frame is needed.
const streams = new Map<string, LiveStreamState>();
const pending = new Map<string, LiveStreamState>();
const listeners = new Map<string, Set<() => void>>();
let frame = 0;
export function publishStream(stream: LiveStreamState) {
  pending.set(stream.mateId, stream);
  if (!frame) frame = requestAnimationFrame(() => {
    frame = 0;
    for (const [mate, snapshot] of pending) {
      streams.set(mate, snapshot);
      listeners.get(mate)?.forEach(fn => fn());
    }
    pending.clear();
  });
}
export function useMateStream<T>(mate: string, select: (s?: LiveStreamState) => T) {
  const subscribe = useCallback((notify: () => void) => {
    const set = listeners.get(mate) ?? new Set<() => void>();
    listeners.set(mate, set); set.add(notify);
    return () => { set.delete(notify); if (!set.size) listeners.delete(mate); };
  }, [mate]);
  return useSyncExternalStore(subscribe, () => select(streams.get(mate)));
}
