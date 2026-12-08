import { useEffect, useId, useRef, useState } from "react";
import { Check, Ellipsis } from "lucide-react";

type Option = { label: string; checked?: boolean; onSelect: () => void };

export function SidebarOptionsMenu({ options }: { options: Option[] }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const focusLast = useRef(false);

  useEffect(() => {
    if (!open) return;
    const items = menu.current?.querySelectorAll("button");
    items?.[focusLast.current ? items.length - 1 : 0]?.focus();
    const dismiss = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open]);

  const close = () => {
    trigger.current?.focus();
    setOpen(false);
  };

  return (
    <div ref={root} className="relative" onBlur={(event) => {
      if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
    }}>
      <button ref={trigger} type="button" title="Workspace options" aria-label="Workspace options"
        aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined}
        className="fleet-press rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
        onClick={() => { focusLast.current = false; setOpen(!open); }}
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          event.preventDefault();
          focusLast.current = event.key === "ArrowUp";
          setOpen(true);
        }}>
        <Ellipsis className="h-4 w-4" aria-hidden />
      </button>
      {open && (
        <div ref={menu} id={id} role="menu" aria-label="Workspace options"
          className="absolute right-0 top-full z-20 mt-1 min-w-max rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1 shadow-lg"
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              close();
              return;
            }
            const items = Array.from(event.currentTarget.querySelectorAll("button"));
            const current = items.indexOf(document.activeElement as HTMLButtonElement);
            const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
              : event.key === "ArrowDown" ? (current + 1) % items.length
              : event.key === "ArrowUp" ? (current - 1 + items.length) % items.length : null;
            if (next === null) return;
            event.preventDefault();
            items[next]?.focus();
          }}>
          {options.map(({ label, checked, onSelect }) => (
            <button key={label} type="button" role={checked === undefined ? "menuitem" : "menuitemcheckbox"}
              aria-checked={checked} tabIndex={-1}
              className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] focus:bg-[var(--bg-hover)]"
              onClick={() => { close(); onSelect(); }}>
              <span className="h-3.5 w-3.5" aria-hidden>{checked && <Check size={14} />}</span>
              {label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
