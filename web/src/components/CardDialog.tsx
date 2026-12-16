import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Expand, Shrink, X } from "lucide-react";

export const cardAction = "fleet-press inline-flex size-10 cursor-pointer items-center justify-center gap-1.5 rounded-lg text-[12.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] sm:h-8 sm:w-auto sm:px-2.5";

export function ExpandButton({ expanded = false, onClick }: { expanded?: boolean; onClick: () => void }) {
  const Icon = expanded ? Shrink : Expand, label = expanded ? "Collapse" : "Expand";
  return <button type="button" className={cardAction} title={label} aria-label={label} onClick={onClick}>
    <Icon className="size-4" /><span className="hidden sm:inline">{label}</span>
  </button>;
}

export function CardDialog({ title, header, expanded, onClose, children }: {
  title: string; header: ReactNode; expanded: boolean; onClose: () => void; children: ReactNode;
}) {
  const dialog = useRef<HTMLDivElement>(null);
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
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented || event.repeat || document.querySelector(":popover-open, :modal")) return;
      event.preventDefault();
      onClose();
    };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [onClose]);
  return createPortal(
    <div className={`fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-[2px] motion-safe:transition-[padding] motion-safe:duration-200 ${expanded ? "" : "p-2 sm:p-6"}`}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
      onPaste={(event) => event.stopPropagation()} onDrop={(event) => event.stopPropagation()}>
      <div ref={dialog} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1}
        className={`flex w-full flex-col overflow-hidden bg-[var(--bg-surface)] outline-none motion-safe:transition-[max-width,min-height,max-height,border-radius] motion-safe:duration-200 ${expanded ? "min-h-dvh max-h-dvh max-w-[100vw]" : "min-h-0 max-h-[calc(100dvh-1rem)] max-w-4xl rounded-2xl shadow-[var(--shadow-popover)] ring-1 ring-[var(--border-subtle)] sm:max-h-[88dvh]"}`}>
        <header className="flex shrink-0 flex-wrap items-center gap-0.5 border-b border-[var(--border-subtle)] py-2 pl-4 pr-2 sm:flex-nowrap sm:gap-2 sm:py-3 sm:pl-6 sm:pr-4">
          {header}
          <button type="button" className={cardAction} aria-label="Close" title="Close" onClick={onClose}><X className="size-5" /></button>
        </header>
        <div className="overflow-y-auto overscroll-contain">
          <div className="mx-auto max-w-5xl space-y-4 p-4 sm:p-6">{children}</div>
        </div>
      </div>
    </div>, document.body,
  );
}
