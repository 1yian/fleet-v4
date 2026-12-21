import { useCallback, useRef, useState } from "react";
import type { Presence, PresenceAction } from "../board/presence.ts";

export function useCaptainPresence(base = "", preview = false) {
  const [presence, setPresence] = useState<Presence>({ mode: "active", auto: true, revision: -1 });
  const [error, setError] = useState(false);
  const lastSent = useRef({ revision: -1, at: 0 });
  const sync = useCallback((next: Presence) => {
    setPresence(prev => next.revision > prev.revision ? next : prev);
  }, []);
  const change = useCallback(async (request: PresenceAction) => {
    if (preview) return;
    try {
      const result = await fetch(`${base}/api/presence`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(request) });
      if (!result.ok) throw Error();
      sync(await result.json() as Presence);
      setError(false);
    } catch {
      lastSent.current.at = 0;
      if (request.action !== "input") setError(true);
    }
  }, [base, preview, sync]);
  const input = useCallback(() => {
    if (presence.revision < 0 || (lastSent.current.revision === presence.revision && Date.now() - lastSent.current.at < 15_000)) return;
    lastSent.current = { revision: presence.revision, at: Date.now() };
    void change({ action: "input", revision: presence.revision });
  }, [change, presence]);
  return { afk: presence.mode !== "active", auto: presence.auto, error, sync, change, input };
}
