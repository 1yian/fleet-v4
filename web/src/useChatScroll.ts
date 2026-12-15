import { useCallback, useLayoutEffect, useRef, useState, type FocusEvent, type KeyboardEvent, type PointerEvent, type TouchEvent, type UIEvent, type WheelEvent } from "react";

const endTolerance = 2, repinZone = 48, intentWindow = 250;
const maxTop = (el: HTMLElement) => Math.max(0, el.scrollHeight - el.clientHeight);

export function useChatScroll(empty: boolean, loadEarlier: () => void) {
  const scrollRef = useRef<HTMLDivElement>(null), contentRef = useRef<HTMLDivElement>(null);
  const pinned = useRef(true), lastGap = useRef(0), touchY = useRef<number | undefined>(undefined);
  const upward = useRef<{ max: number; until: number } | null>(null);
  const [scrolled, setScrolled] = useState(false), [showScrollBottom, setShowScrollBottom] = useState(false);
  const scrollToBottom = useCallback(() => {
    pinned.current = true;
    lastGap.current = 0;
    upward.current = null;
    setShowScrollBottom(false);
    const vp = scrollRef.current;
    if (vp) vp.scrollTop = maxTop(vp);
  }, []);

  const sync = useCallback((vp: HTMLDivElement) => {
    const max = maxTop(vp), top = Math.max(0, Math.min(vp.scrollTop, max)), gap = max - top;
    const intent = upward.current;
    if (pinned.current && gap > endTolerance && intent?.max === max && performance.now() <= intent.until) {
      pinned.current = false;
      upward.current = null;
    }
    if (!pinned.current && (gap <= endTolerance || (gap <= repinZone && gap < lastGap.current))) scrollToBottom();
    if (pinned.current) {
      if (max - vp.scrollTop > endTolerance) vp.scrollTop = max;
      lastGap.current = 0;
    } else {
      lastGap.current = gap;
    }
    setScrolled((pinned.current ? max : top) > 4);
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
    const releaseScrollbar = () => {
      if (upward.current?.until === Infinity) upward.current.until = performance.now() + intentWindow;
    };
    window.addEventListener("pointerup", releaseScrollbar);
    window.addEventListener("pointercancel", releaseScrollbar);
    window.addEventListener("blur", releaseScrollbar);
    return () => {
      observer.disconnect();
      window.removeEventListener("pointerup", releaseScrollbar);
      window.removeEventListener("pointercancel", releaseScrollbar);
      window.removeEventListener("blur", releaseScrollbar);
    };
  }, [empty, scrollToBottom, sync]);

  const recordUpward = (vp: HTMLDivElement, held = false) => {
    if (pinned.current) upward.current = { max: maxTop(vp), until: held ? Infinity : performance.now() + intentWindow };
  };
  const events = {
    onWheel: (e: WheelEvent<HTMLDivElement>) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (e.deltaY < 0) recordUpward(e.currentTarget);
      if (e.deltaY > 0) upward.current = null;
    },
    onTouchStart: (e: TouchEvent<HTMLDivElement>) => { touchY.current = e.touches.length === 1 ? e.touches[0]?.clientY : undefined; },
    onTouchMove: (e: TouchEvent<HTMLDivElement>) => {
      const y = e.touches.length === 1 ? e.touches[0]?.clientY : undefined;
      if (!e.defaultPrevented && y !== undefined && touchY.current !== undefined) {
        if (y > touchY.current) recordUpward(e.currentTarget);
        if (y < touchY.current) upward.current = null;
      }
      touchY.current = y;
    },
    onPointerDown: (e: PointerEvent<HTMLDivElement>) => {
      const vp = e.currentTarget;
      if (e.pointerType !== "mouse" || e.button !== 0 || e.target !== vp) return;
      const gutter = vp.offsetWidth - vp.clientWidth;
      if (gutter > 0 && e.clientX >= vp.getBoundingClientRect().right - gutter) recordUpward(vp, true);
    },
    onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => {
      if (e.defaultPrevented || (e.target as HTMLElement).closest("input, textarea, select, [contenteditable=true]")) return;
      if (["ArrowUp", "PageUp", "Home"].includes(e.key) || (e.key === " " && e.shiftKey && e.target === e.currentTarget)) recordUpward(e.currentTarget);
    },
    onFocus: (e: FocusEvent<HTMLDivElement>) => {
      const vp = e.currentTarget;
      if (e.target === vp) return;
      const gap = maxTop(vp) - vp.scrollTop;
      if (e.target.getBoundingClientRect().top < vp.getBoundingClientRect().top + gap) recordUpward(vp);
    },
    onScroll: (e: UIEvent<HTMLDivElement>) => {
      const vp = e.currentTarget;
      sync(vp);
      if (!pinned.current && vp.scrollTop < 240) loadEarlier();
    },
  };
  return { scrollRef, contentRef, scrollToBottom, scrolled, showScrollBottom, events };
}
