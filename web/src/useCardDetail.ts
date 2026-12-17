import { useCallback, useEffect, useState } from "react";
import { api } from "./api.ts";
import type { Card, DecisionCard, EntryRecord } from "./types.ts";

export function useCardDetail<T extends DecisionCard>(id: string, version: number, fallback: T | undefined, refreshTick?: number) {
  const [loaded, setLoaded] = useState<{ card: Card | T; entries: EntryRecord[] }>();
  const [failure, setFailure] = useState<"failed" | "retrying">(), [attempt, setAttempt] = useState(0);
  const instant = refreshTick === undefined ? fallback : undefined;
  const setCard = useCallback((card: Card | T) => {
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
  const card = instant && (!loaded || instant.updatedAt >= loaded.card.updatedAt) ? instant : loaded?.card ?? fallback;
  const readOnly = Boolean(card && (card.updatedAt < version || failure));
  return { card, entries: loaded?.entries ?? [], setCard, failed: failure === "failed", readOnly, retry: () => { setFailure("retrying"); setAttempt((n) => n + 1); } };
}
