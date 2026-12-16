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
  const [state, setState] = useState<"closed" | "dragging" | "open" | "closing">("closed");
  const mounted = state !== "closed";
  const close = useCallback(() => setState((current) => current === "closed" ? current : "closing"), []);

  useLayoutEffect(() => {
    const drawer = dialog.current;
    if (!drawer) return;
    drawer.showModal();
    drawer.querySelector<HTMLButtonElement>('[aria-label="Close navigation"]')?.focus({ preventScroll: true });
    return () => {
      drawer.close();
      if (!matchMedia(desktop).matches) trigger.current?.focus({ preventScroll: true });
    };
  }, [mounted]);

  useLayoutEffect(() => {
    if (state !== "closing") return;
    swipe.current?.abort();
    const slide = dialog.current!.querySelector("aside")!.getAnimations()[0];
    const finish = () => setState("closed");
    if (slide) void slide.finished.then(finish, finish);
    else finish();
  }, [state]);

  useEffect(() => {
    const wide = matchMedia(desktop);
    const resize = () => {
      swipe.current?.abort();
      if (wide.matches) setState("closed");
    };
    const start = (event: TouchEvent) => {
      if (wide.matches || !trigger.current || event.touches.length !== 1) return;
      const { clientX: x, clientY: y } = event.touches[0]!, drawer = dialog.current;
      if (x <= 20 || drawer?.dataset.state === "closing" || !canSwipe(event.target, drawer)) return;

      const gesture = new AbortController();
      swipe.current = gesture;
      const { signal } = gesture;
      let width = 0, distance = 0, time = event.timeStamp, velocity = 0;
      const move = (e: TouchEvent) => {
        const touch = e.touches[0]!;
        const dx = (touch.clientX - x) * (drawer ? -1 : 1);
        if (!width) {
          const dy = Math.abs(touch.clientY - y);
          if (Math.max(Math.abs(dx), dy) < 12) return;
          if (dx <= dy * 1.4 || window.getSelection()?.isCollapsed === false) return gesture.abort();
          flushSync(() => setState("dragging"));
          width = dialog.current!.querySelector("aside")!.offsetWidth;
        }
        if (e.cancelable) e.preventDefault();
        velocity = (dx - distance) / Math.max(1, e.timeStamp - time);
        time = e.timeStamp;
        distance = dx;
        const progress = Math.max(0, Math.min(1, distance / width));
        dialog.current!.style.setProperty("--drag", String(drawer ? 1 - progress : progress));
      };
      const finish = (e: TouchEvent) => {
        gesture.abort();
        if (!width) return;
        if (e.type === "touchend" && e.cancelable) e.preventDefault();
        const flick = e.timeStamp - time < 100 && velocity > 0.5 && distance > 30;
        const commit = e.type === "touchend" && (distance > width * 0.35 || flick);
        const open = drawer ? !commit : commit;
        setState(open ? "open" : "closing");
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

  return { trigger, dialog, state, mounted, open: () => setState("open"), close, closeImmediately: () => setState("closed") };
}
