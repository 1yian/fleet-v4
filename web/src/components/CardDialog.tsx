import { createContext, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { IconButton } from "./ui";

export const cardAction = "fleet-press inline-flex size-10 cursor-pointer items-center justify-center gap-1.5 rounded-lg text-[12.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] sm:h-8 sm:w-auto sm:px-2.5";

export const DialogHost = createContext<HTMLElement | null>(null);

export interface CardNavigation {
  index: number;
  count: number;
  previous?: () => void;
  next?: () => void;
}

const arrow = "fleet-press grid size-11 cursor-pointer place-items-center rounded-full bg-[var(--bg-surface)] text-[var(--text-primary)] hover:text-[var(--brand)] disabled:cursor-default disabled:opacity-40 sm:absolute sm:top-1/2 sm:-translate-y-1/2 sm:shadow-lg";

export function CardDialog({ title, header, navigation, onClose, children }: {
  title: string; header: ReactNode; navigation?: CardNavigation; onClose: () => void; children: ReactNode;
}) {
  const dialog = useRef<HTMLDivElement>(null);
  const [host, setHost] = useState<HTMLElement | null>(null);
  const attach = useCallback((el: HTMLDivElement | null) => { dialog.current = el; setHost(el); }, []);
  useLayoutEffect(() => {
    const root = document.getElementById("root")!, opener = document.activeElement;
    root.inert = true;
    dialog.current?.focus({ preventScroll: true });
    return () => {
      root.inert = false;
      if (opener instanceof HTMLElement) opener.focus({ preventScroll: true });
    };
  }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented || event.repeat || !["Escape", "ArrowLeft", "ArrowRight"].includes(event.key)) return;
      const target = event.target;
      if (!(target instanceof HTMLElement) || (target !== document.body && !dialog.current?.contains(target))) return;
      if (document.querySelector(":popover-open, :modal, [data-fleet-pin-popover]") || dialog.current?.querySelector('[aria-haspopup][aria-expanded="true"]')) return;
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        return;
      }
      if (!navigation || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || target.isContentEditable || target.closest('input, textarea, select, video, audio, [role="slider"], [role="tablist"], [role="radiogroup"], [role="combobox"]')) return;
      const step = event.key === "ArrowLeft" ? navigation.previous : navigation.next;
      if (step) {
        event.preventDefault();
        step();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [navigation, onClose]);
  return createPortal(
    <div className={`fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-2 backdrop-blur-[2px] ${navigation ? "sm:px-16" : "sm:px-6"}`}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
      onPaste={(event) => event.stopPropagation()} onDrop={(event) => event.stopPropagation()}>
      <div ref={attach} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1}
        className={`relative flex max-h-[calc(100dvh-1rem)] w-full max-w-[1024px] flex-col rounded-2xl bg-[var(--bg-surface)] shadow-[var(--shadow-popover)] outline-none ring-1 ring-[var(--border-subtle)] ${navigation ? "sm:max-h-[min(88dvh,100dvh-6rem)]" : "sm:max-h-[88dvh]"}`}>
        <header className="flex shrink-0 flex-wrap items-center gap-0.5 border-b border-[var(--border-subtle)] py-2 pl-4 pr-2 sm:flex-nowrap sm:gap-2 sm:py-3 sm:pl-6 sm:pr-4">
          {header}
          <IconButton size="auto" className={cardAction} aria-label="Close" title="Close" onClick={onClose}><X className="size-5" /></IconButton>
        </header>
        <div className="overflow-y-auto overscroll-contain rounded-b-2xl">
          <div className={`space-y-4 p-4 sm:p-6 ${navigation ? "max-sm:space-y-2 max-sm:py-2" : ""}`}><DialogHost.Provider value={host}>{children}</DialogHost.Provider></div>
        </div>
        {navigation && <nav aria-label="Inbox cards" className="flex shrink-0 items-center justify-between border-t border-[var(--border-subtle)] px-3 py-1 sm:contents">
          <IconButton size="auto" className={`${arrow} sm:-left-14`} aria-label="Previous card" aria-keyshortcuts="ArrowLeft" disabled={!navigation.previous} onClick={navigation.previous}><ChevronLeft className="size-5" /></IconButton>
          <span className="text-xs font-medium tabular-nums text-[var(--text-muted)] sm:absolute sm:top-full sm:left-1/2 sm:mt-3 sm:-translate-x-1/2 sm:rounded-full sm:bg-black/50 sm:px-3 sm:py-1 sm:text-white">{navigation.index + 1} / {navigation.count}</span>
          <IconButton size="auto" className={`${arrow} sm:-right-14`} aria-label="Next card" aria-keyshortcuts="ArrowRight" disabled={!navigation.next} onClick={navigation.next}><ChevronRight className="size-5" /></IconButton>
        </nav>}
      </div>
    </div>, document.body,
  );
}
