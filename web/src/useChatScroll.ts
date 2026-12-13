import { useCallback, useLayoutEffect, useRef, useState, type UIEvent } from "react";

const endTolerance = 2;
const maxTop = (el: HTMLElement) => Math.max(0, el.scrollHeight - el.clientHeight);
const topOf = (el: HTMLElement) => Math.max(0, Math.min(el.scrollTop, maxTop(el)));
const distance = (el: HTMLElement) => maxTop(el) - topOf(el);

export function useChatScroll(empty: boolean, loadEarlier: () => void) {
  const scrollRef = useRef<HTMLDivElement>(null), contentRef = useRef<HTMLDivElement>(null);
  const pinned = useRef(true), lastTop = useRef(0), lastMax = useRef(0), settling = useRef(false);
  const [scrolled, setScrolled] = useState(false), [showScrollBottom, setShowScrollBottom] = useState(false);
  const scrollToBottom = useCallback(() => {
    pinned.current = true;
    setShowScrollBottom(false);
    const vp = scrollRef.current;
    if (!vp) return;
    vp.style.overflowAnchor = "none";
    vp.scrollTop = maxTop(vp);
    lastTop.current = topOf(vp);
    lastMax.current = maxTop(vp);
  }, []);
  useLayoutEffect(() => {
    const vp = scrollRef.current, content = contentRef.current;
    if (!vp || !content) { setScrolled(false); return; }
    scrollToBottom();
    const observer = new ResizeObserver(() => {
      lastMax.current = maxTop(vp);
      const away = distance(vp) > endTolerance;
      if (pinned.current === away) scrollToBottom();
      else if (!pinned.current) setShowScrollBottom(true);
    });
    observer.observe(vp);
    observer.observe(content);
    return () => observer.disconnect();
  }, [empty, scrollToBottom]);

  const events = {
    onWheel: () => { settling.current = false; },
    onTouchMove: () => { settling.current = false; },
    onPointerDown: () => { settling.current = false; },
    onScroll: (e: UIEvent<HTMLDivElement>) => {
      const vp = e.currentTarget;
      const top = topOf(vp), gap = distance(vp);
      const departed = pinned.current && top < Math.min(lastTop.current, lastMax.current) && gap > endTolerance;
      if (departed && settling.current) { scrollToBottom(); return; }
      if (departed) {
        pinned.current = false;
        vp.style.overflowAnchor = "";
      }
      if (!pinned.current && gap <= endTolerance) scrollToBottom();
      lastTop.current = top;
      lastMax.current = maxTop(vp);
      setScrolled(top > 4);
      if (top < 240 && (gap > 96 || !pinned.current)) loadEarlier();
      setShowScrollBottom(!pinned.current && gap > endTolerance);
    },
  };
  const settle = useCallback(() => {
    settling.current = true;
    requestAnimationFrame(() => { settling.current = false; });
  }, []);
  const interrupt = useCallback(() => { settling.current = false; }, []);
  return { scrollRef, contentRef, scrollToBottom, settle, interrupt, scrolled, showScrollBottom, events };
}
