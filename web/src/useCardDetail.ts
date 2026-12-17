import { useCallback, useEffect, useState } from "react";
import { api } from "./api.ts";
import type { Card, CardSnapshot, EntryRecord } from "./types.ts";

export function useCardDetail(id: string, snapshot: CardSnapshot | undefined, refreshTick?: number) {
  const [loaded, setLoaded] = useState<{ card: Card; entries: EntryRecord[] }>();
  const [failure, setFailure] = useState<"failed" | "retrying">(), [attempt, setAttempt] = useState(0);
  const full = snapshot && "body" in snapshot ? snapshot : undefined;
  const version = snapshot?.updatedAt ?? 0, instant = refreshTick === undefined ? full : undefined;
  const setCard = useCallback((card: Card) => {
    setLoaded((prev) => prev && prev.card.updatedAt > card.updatedAt ? prev : { card, entries: prev?.entries ?? [] });
  }, []);
  useEffect(() => {
    if (instant) { setCard(instant); setFailure(undefined); return; }
    let active = true;
    void api.getCardDetail(id).then((res) => {
      if (!active) return;
      if (res.card.updatedAt < version) { setFailure("failed"); return; }
      setLoaded((prev) => prev && prev.card.updatedAt > res.card.updatedAt ? prev : res);
      setFailure(undefined);
    }, () => { if (active) setFailure("failed"); });
    return () => { active = false; };
  }, [id, version, instant, refreshTick, attempt, setCard]);
  const card = instant && (!loaded || instant.updatedAt >= loaded.card.updatedAt) ? instant : loaded?.card ?? full;
  const readOnly = Boolean(card && (card.updatedAt < version || failure));
  return { card, entries: loaded?.entries ?? [], setCard, failed: failure === "failed", readOnly, retry: () => { setFailure("retrying"); setAttempt((n) => n + 1); } };
}
