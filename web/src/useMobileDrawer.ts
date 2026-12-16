import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";

const desktop = "(min-width: 48rem)";

function canSwipe(target: EventTarget | null, drawer: HTMLDialogElement | null) {
  if (!(target instanceof Element) || window.getSelection()?.isCollapsed === false) return false;
  if (target.closest("input, textarea, select, [contenteditable], [role=slider], canvas, video, audio, [draggable=true], .touch-none")) return false;
  if (target.closest("dialog, [role=dialog], [role=alertdialog], [role=menu], [role=listbox], [popover], .fleet-popover, [data-fleet-pin-popover]") !== drawer) return false;
  if (!drawer && target.closest("button, a, [role=button]")) return false;
  for (let el: Element | null = target; el; el = el.parentElement) {
    if (el.scrollWidth > el.clientWidth && /auto|scroll/.test(getComputedStyle(el).overflowX)) return false;
  }
  return true;
}

export function useMobileDrawer() {
  const trigger = useRef<HTMLButtonElement>(null), dialog = useRef<HTMLDialogElement>(null);
  const swipe = useRef<AbortController | null>(null);
  const [state, setState] = useState<"closed" | "previewing" | "retracting" | "open" | "dragging" | "closing">("closed");
  const modal = state === "open" || state === "dragging" || state === "closing";
  const close = useCallback(() => {
    swipe.current?.abort();
    setState((current) => {
      if (current === "closed") return current;
      if (current === "previewing" || current === "retracting") return "retracting";
      return "closing";
    });
  }, []);

  useLayoutEffect(() => {
    const drawer = dialog.current;
    if (!modal || !drawer) return;
    drawer.showModal();
    drawer.querySelector<HTMLButtonElement>('[aria-label="Close navigation"]')?.focus({ preventScroll: true });
    return () => {
      drawer.close();
      if (!matchMedia(desktop).matches) trigger.current?.focus({ preventScroll: true });
    };
  }, [modal]);

  useLayoutEffect(() => {
    if (state !== "closing" && state !== "retracting") return;
    const slide = dialog.current!.querySelector("aside")!.getAnimations()[0];
    let active = true;
    const finish = () => {
      if (active) setState((current) => current === state ? "closed" : current);
    };
    if (slide) void slide.finished.then(finish, finish);
    else finish();
    return () => { active = false; };
  }, [state]);

  useEffect(() => {
    const wide = matchMedia(desktop);
    const resize = () => {
      swipe.current?.abort();
      if (wide.matches) setState("closed");
    };
    const start = (event: TouchEvent) => {
      if (wide.matches || !trigger.current || event.touches.length !== 1) return;
      const { clientX: x, clientY: y } = event.touches[0]!;
      const drawer = dialog.current?.open ? dialog.current : null;
      if (x <= 20 || drawer?.dataset.state === "closing" || !canSwipe(event.target, drawer)) return;

      const gesture = new AbortController();
      swipe.current = gesture;
      const { signal } = gesture;
      let width = 0, origin = 0, distance = 0, time = event.timeStamp, velocity = 0;
      const move = (e: TouchEvent) => {
        if (!e.cancelable) return finish(e);
        const touch = e.touches[0]!;
        const dx = (touch.clientX - x) * (drawer ? -1 : 1);
        if (!width) {
          const dy = Math.abs(touch.clientY - y);
          if (Math.max(Math.abs(dx), dy) < 12) return;
          if (dx <= dy * 1.4 || window.getSelection()?.isCollapsed === false) return gesture.abort();
          const current = dialog.current;
          if (current) {
            const panel = current.querySelector("aside")!.getBoundingClientRect();
            const visible = panel.right - current.getBoundingClientRect().left;
            origin = drawer ? panel.width - visible : visible;
          }
          flushSync(() => setState(drawer ? "dragging" : "previewing"));
          width = dialog.current!.querySelector("aside")!.getBoundingClientRect().width;
        }
        e.preventDefault();
        velocity = (dx - distance) / Math.max(1, e.timeStamp - time);
        time = e.timeStamp;
        distance = dx;
        const progress = Math.max(0, Math.min(1, (origin + distance) / width));
        dialog.current!.style.setProperty("--drag", String(drawer ? 1 - progress : progress));
      };
      const finish = (e: TouchEvent) => {
        gesture.abort();
        if (!width) return;
        if (e.type === "touchend" && e.cancelable) e.preventDefault();
        const flick = e.timeStamp - time < 100 && velocity > 0.5 && distance > 30;
        const commit = e.type === "touchend" && (origin + distance > width * 0.35 || flick);
        setState(drawer ? (commit ? "closing" : "open") : (commit ? "open" : "retracting"));
      };
      window.addEventListener("touchmove", move, { signal, passive: false });
      window.addEventListener("touchend", finish, { signal, passive: false });
      window.addEventListener("touchcancel", finish, { signal });
      window.addEventListener("touchstart", finish, { signal, passive: true });
    };
    wide.addEventListener("change", resize);
    window.addEventListener("touchstart", start, { passive: true });
    return () => {
      swipe.current?.abort();
      wide.removeEventListener("change", resize);
      window.removeEventListener("touchstart", start);
    };
  }, []);

  const open = () => {
    swipe.current?.abort();
    setState("open");
  };
  const closeImmediately = useCallback(() => {
    swipe.current?.abort();
    setState("closed");
  }, []);
  return { trigger, dialog, state, modal, open, close, closeImmediately };
}
