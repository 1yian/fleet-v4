import { useEffect, useState } from "react";
import { api } from "./api.ts";
import type { Card, CardSnapshot, EntryRecord } from "./types.ts";

export function useCardDetail(id: string, snapshot: CardSnapshot | undefined, refreshTick?: number) {
  const [loaded, setCard] = useState<Card>();
  const [entries, setEntries] = useState<EntryRecord[]>([]);
  const [failed, setFailed] = useState(false), [attempt, setAttempt] = useState(0);
  const full = snapshot && "body" in snapshot ? snapshot : undefined;
  const version = snapshot?.updatedAt ?? 0, instant = refreshTick === undefined ? full : undefined;
  useEffect(() => {
    if (instant) { setCard(instant); return; }
    let active = true;
    setFailed(false);
    void api.getCardDetail(id).then((res) => {
      if (!active) return;
      if (res.card.updatedAt < version) { setFailed(true); return; }
      setCard(res.card);
      setEntries(res.entries);
    }, () => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [id, version, instant, refreshTick, attempt]);
  const card = loaded && (loaded.updatedAt > version || (!full && loaded.updatedAt === version)) ? loaded : full;
  return { card, entries, setCard, failed, retry: () => setAttempt((n) => n + 1) };
}
