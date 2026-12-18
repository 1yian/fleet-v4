import { useEffect, useRef, useState } from "react";
import type { BrowserFrame, BrowserState } from "../../src/browser/session.ts";

export function useScreencast(cardId?: string) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [state, setState] = useState<BrowserState>(), [displayed, setDisplayed] = useState<string>();
  const [disconnected, setDisconnected] = useState(false), [attempt, setAttempt] = useState(0);
  const [visible, setVisible] = useState(!cardId);
  useEffect(() => {
    if (!cardId || !canvas.current) return;
    const observer = new IntersectionObserver(([entry]) => setVisible(!!entry?.isIntersecting));
    observer.observe(canvas.current);
    return () => observer.disconnect();
  }, [cardId]);
  useEffect(() => {
    if (!visible) { setDisplayed(undefined); return; }
    const stream = new EventSource(cardId ? `/api/browser/stream?cardId=${encodeURIComponent(cardId)}` : "/api/browser/stream");
    let closed = false, decoding = false, surface: string | undefined, latest: BrowserFrame | undefined;
    const draw = async () => {
      if (!latest || decoding || closed) return;
      decoding = true;
      const frame = latest;
      latest = undefined;
      const image = new Image();
      image.src = `data:image/jpeg;base64,${frame.jpeg}`;
      try {
        await image.decode();
        const el = canvas.current;
        if (closed || surface !== frame.surface || !el) return;
        if (el.width !== frame.width) el.width = frame.width;
        if (el.height !== frame.height) el.height = frame.height;
        el.getContext("2d")?.drawImage(image, 0, 0, el.width, el.height);
        setDisplayed(frame.surface);
      } catch { setDisplayed(undefined); }
      finally { decoding = false; if (latest) void draw(); }
    };
    stream.addEventListener("state", (e) => {
      const next = JSON.parse(e.data) as BrowserState;
      if (cardId && next.handoff?.cardId !== cardId) {
        closed = true;
        stream.close();
        setDisplayed(undefined);
      }
      if (surface !== next.surface) setDisplayed(undefined);
      surface = next.surface;
      setState(next); setDisconnected(false);
    });
    stream.addEventListener("frame", (e) => { latest = JSON.parse(e.data) as BrowserFrame; void draw(); });
    stream.onerror = () => { latest = surface = undefined; setDisconnected(true); setDisplayed(undefined); };
    return () => { closed = true; stream.close(); };
  }, [attempt, cardId, visible]);
  return { canvas, state, displayed, disconnected, retry: () => setAttempt((n) => n + 1) };
}
