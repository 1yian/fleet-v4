import { useCallback, useSyncExternalStore } from 'react';
import type { LiveStreamState } from './types.ts';

const streams = new Map<string, LiveStreamState>();
const pending = new Map<string, LiveStreamState>();
const listeners = new Map<string, Set<() => void>>();
let frame = 0;
let serverOffset = 0;
export const serverNow = () => performance.now() + serverOffset;
export function syncServerClock(serverTime: number) { serverOffset = serverTime - performance.now(); }
export function publishStream(stream: LiveStreamState, serverTime: number) {
  syncServerClock(serverTime);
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
export function retireStream(mate: string, input: string) {
  const current = pending.get(mate) ?? streams.get(mate);
  if (current?.busy && current.input === input) publishStream({ mateId: mate, busy: false, partialText: "", activeTools: [] }, serverNow());
}
