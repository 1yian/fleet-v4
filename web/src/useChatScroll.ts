import { useCallback, useLayoutEffect, useRef, useState, type UIEvent } from "react";

const endTolerance = 2, repinZone = 48;
const maxTop = (el: HTMLElement) => Math.max(0, el.scrollHeight - el.clientHeight);

export function useChatScroll(empty: boolean, loadEarlier: () => void) {
  const scrollRef = useRef<HTMLDivElement>(null), contentRef = useRef<HTMLDivElement>(null);
  const pinned = useRef(true), lastTop = useRef(0), lastGap = useRef(0);
  const [scrolled, setScrolled] = useState(false), [showScrollBottom, setShowScrollBottom] = useState(false);
  const scrollToBottom = useCallback(() => {
    pinned.current = true;
    lastGap.current = 0;
    setShowScrollBottom(false);
    const vp = scrollRef.current;
    if (!vp) return;
    vp.style.overflowAnchor = "none";
    vp.scrollTop = maxTop(vp);
    lastTop.current = vp.scrollTop;
  }, []);

  const movedUp = useCallback((top: number, max: number) =>
    max - top > endTolerance && top < Math.min(lastTop.current, max) - 1, []);
  const snapshotFollow = useCallback(() => {
    const vp = scrollRef.current;
    return vp && pinned.current && !movedUp(vp.scrollTop, maxTop(vp)) ? scrollToBottom : null;
  }, [movedUp, scrollToBottom]);

  const sync = useCallback((vp: HTMLDivElement, checkDeparture = true) => {
    const max = maxTop(vp);
    const top = Math.max(0, Math.min(vp.scrollTop, max)), gap = max - top;
    if (checkDeparture && pinned.current && movedUp(top, max)) {
      pinned.current = false;
      vp.style.overflowAnchor = "";
    }
    if (!pinned.current && (gap <= endTolerance || (gap <= repinZone && gap < lastGap.current))) scrollToBottom();
    if (pinned.current && gap > endTolerance) vp.scrollTop = max;
    const nextTop = pinned.current ? vp.scrollTop : top;
    lastTop.current = nextTop;
    lastGap.current = pinned.current ? 0 : gap;
    setScrolled(nextTop > 4);
    setShowScrollBottom(!pinned.current && gap > repinZone);
  }, [movedUp, scrollToBottom]);

  useLayoutEffect(() => {
    const vp = scrollRef.current, content = contentRef.current;
    if (!vp || !content) { setScrolled(false); return; }
    scrollToBottom();
    sync(vp);
    const observer = new ResizeObserver(() => sync(vp));
    observer.observe(vp);
    observer.observe(content);
    return () => observer.disconnect();
  }, [empty, scrollToBottom, sync]);

  const syncComposerEdit = useCallback((event: Event) => {
    const vp = scrollRef.current;
    if (vp && pinned.current) sync(vp, event.type === "beforeinput");
  }, [sync]);

  const events = {
    onScroll: (e: UIEvent<HTMLDivElement>) => {
      const vp = e.currentTarget;
      sync(vp);
      if (!pinned.current && vp.scrollTop < 240) loadEarlier();
    },
  };
  return { scrollRef, contentRef, scrollToBottom, snapshotFollow, syncComposerEdit, scrolled, showScrollBottom, events };
}
