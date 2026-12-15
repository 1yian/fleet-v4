import { useCallback, useLayoutEffect, useRef, useState, type UIEvent } from "react";

const endTolerance = 2, repinZone = 48;
const maxTop = (el: HTMLElement) => Math.max(0, el.scrollHeight - el.clientHeight);

export function useChatScroll(empty: boolean, loadEarlier: () => void) {
  const scrollRef = useRef<HTMLDivElement>(null), contentRef = useRef<HTMLDivElement>(null);
  const pinned = useRef(true), lastPosition = useRef({ top: 0, height: 0 }), lastGap = useRef(0);
  const [scrolled, setScrolled] = useState(false), [showScrollBottom, setShowScrollBottom] = useState(false);
  const scrollToBottom = useCallback(() => {
    pinned.current = true;
    lastGap.current = 0;
    setShowScrollBottom(false);
    const vp = scrollRef.current;
    if (!vp) return;
    vp.style.overflowAnchor = "none";
    vp.scrollTop = maxTop(vp);
    lastPosition.current = { top: vp.scrollTop, height: vp.clientHeight };
  }, []);

  const sync = useCallback((vp: HTMLDivElement, fromScroll = false) => {
    const height = vp.clientHeight, max = Math.max(0, vp.scrollHeight - height);
    const top = Math.max(0, Math.min(vp.scrollTop, max)), gap = max - top;
    const previous = lastPosition.current;
    const clampedTop = Math.min(previous.top, previous.top + previous.height - height, max);
    if (fromScroll && pinned.current && gap > endTolerance && top < clampedTop) {
      pinned.current = false;
      vp.style.overflowAnchor = "";
    }
    if (!pinned.current && (gap <= endTolerance || (gap <= repinZone && gap < lastGap.current))) scrollToBottom();
    if (pinned.current && gap > endTolerance) vp.scrollTop = max;
    const nextTop = pinned.current ? vp.scrollTop : top;
    lastPosition.current = { top: nextTop, height };
    lastGap.current = pinned.current ? 0 : gap;
    setScrolled(nextTop > 4);
    setShowScrollBottom(!pinned.current && gap > repinZone);
  }, [scrollToBottom]);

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
      sync(vp, true);
      if (!pinned.current && vp.scrollTop < 240) loadEarlier();
    },
  };
  return { scrollRef, contentRef, scrollToBottom, syncComposerEdit, scrolled, showScrollBottom, events };
}
