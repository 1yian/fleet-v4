import { useContext, useLayoutEffect, useRef, useState } from "react";
import { Cpu, FolderGit2, House, Inbox, Layers, Moon, Search, Server, Settings, Sun } from "lucide-react";
import type { Card, LaneConfig } from "../types.ts";
import { CARD_STATUS_LABELS } from "../cardStatus.ts";
import { BoardCardStatus } from "../cardStatusContext.ts";
import { CardStatusGlyph } from "./CardStatusGlyph.tsx";
import type { NavView } from "./Sidebar.tsx";

interface Props {
  open: boolean;
  onClose: () => void;
  lanes: LaneConfig[];
  cards: Card[];
  theme: "dark" | "light";
  onSelect: (view: NavView) => void;
  onToggleTheme: () => void;
}

export function CommandPalette({ open, ...props }: Props) {
  return open ? <PaletteDialog {...props} /> : null;
}

function PaletteDialog({ onClose, lanes, cards, theme, onSelect, onToggleTheme }: Omit<Props, "open">) {
  const statusOf = useContext(BoardCardStatus);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const activeRef = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    const dialog = dialogRef.current!;
    dialog.showModal();
    inputRef.current?.focus();
    return () => dialog.close();
  }, []);

  const ic = "h-3.5 w-3.5";
  const items = [
    { id: "home", label: "Home", meta: "Chat", icon: <House className={ic} />, run: () => onSelect({ kind: "chat", mateId: "firstmate" }) },
    { id: "inbox", label: "Inbox", meta: "Decisions", icon: <Inbox className={ic} />, run: () => onSelect({ kind: "inbox" }) },
    ...lanes.map((l) => ({ id: `lane:${l.id}`, label: l.name, meta: "Lane", icon: <Layers className={ic} />, run: () => onSelect({ kind: "lane", laneId: l.id }) })),
    { id: "s-general", label: "Settings: General & Health", meta: "Settings", icon: <Settings className={ic} />, run: () => onSelect({ kind: "settings", tab: "general" }) },
    { id: "s-projects", label: "Settings: Projects & Secrets", meta: "Settings", icon: <FolderGit2 className={ic} />, run: () => onSelect({ kind: "settings", tab: "projects" }) },
    { id: "s-machines", label: "Settings: Machines (SSH & Tailscale)", meta: "Settings", icon: <Server className={ic} />, run: () => onSelect({ kind: "settings", tab: "machines" }) },
    { id: "s-lanes", label: "Settings: Lanes & Memory", meta: "Settings", icon: <Layers className={ic} />, run: () => onSelect({ kind: "settings", tab: "lanes" }) },
    { id: "s-accounts", label: "Settings: Accounts", meta: "Settings", icon: <Cpu className={ic} />, run: () => onSelect({ kind: "settings", tab: "accounts" }) },
    { id: "s-models", label: "Settings: Model routing", meta: "Settings", icon: <Cpu className={ic} />, run: () => onSelect({ kind: "settings", tab: "models" }) },
    { id: "theme", label: theme === "dark" ? "Switch to Light Mode" : "Switch to Dark Mode", meta: "Appearance", icon: theme === "dark" ? <Sun className={ic} /> : <Moon className={ic} />, run: onToggleTheme },
    ...cards.slice(0, 30).map((c) => {
      const status = statusOf(c);
      return {
        id: `card:${c.id}`, label: `${c.id} · ${c.title}`, meta: `${CARD_STATUS_LABELS[status]} · ${c.mate}`,
        icon: <CardStatusGlyph status={status} decorative />,
        run: () => onSelect({ kind: "card", cardId: c.id }),
      };
    }),
  ];

  const q = query.trim().toLowerCase();
  const filtered = q ? items.filter((i) => i.label.toLowerCase().includes(q) || i.meta.toLowerCase().includes(q)) : items;
  const clamped = Math.min(index, Math.max(0, filtered.length - 1));
  const activeId = filtered[clamped]?.id;
  useLayoutEffect(() => { activeRef.current?.scrollIntoView({ block: "nearest" }); }, [activeId]);

  return (
    <dialog ref={dialogRef} aria-label="Command palette"
      onCancel={(e) => { e.preventDefault(); onClose(); }}
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
      className="fixed inset-x-0 top-[min(14dvh,6rem)] mx-auto w-[calc(100%-2rem)] max-w-[560px] max-h-[75dvh] rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[var(--shadow-popover)] backdrop:bg-black/45">
      <div className="fleet-view-enter flex max-h-[75dvh] flex-col">
        <div className="flex items-center gap-3 border-b border-[var(--border-hairline)] px-4.5 py-3.5">
          <Search className="h-4.5 w-4.5 text-[var(--text-muted)]" />
          <input
            ref={inputRef}
            role="combobox"
            aria-label="Search commands"
            aria-expanded="true"
            aria-controls="fleet-palette-results"
            aria-activedescendant={activeId ? `fleet-command-${activeId}` : undefined}
            value={query}
            onChange={(e) => { setQuery(e.target.value); setIndex(0); }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "ArrowDown") { e.preventDefault(); setIndex(Math.min(Math.max(0, filtered.length - 1), clamped + 1)); }
              else if (e.key === "ArrowUp") { e.preventDefault(); setIndex(Math.max(0, clamped - 1)); }
              else if (e.key === "Enter" && filtered[clamped]) { e.preventDefault(); filtered[clamped]!.run(); onClose(); }
            }}
            placeholder="Jump to chat, card, or setting..."
            className="w-full bg-transparent text-[15px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
          />
          <span className="font-mono text-[11.5px] text-[var(--text-muted)]">ESC</span>
        </div>
        {filtered.length === 0 && <p role="status" className="py-6 text-center text-[14px] text-[var(--text-secondary)]">No matching commands</p>}
        <div id="fleet-palette-results" role="listbox" aria-label="Commands" className="min-h-0 max-h-[380px] overflow-y-auto p-2">
          {filtered.map((item, idx) => (
              <button
                key={item.id}
                id={`fleet-command-${item.id}`}
                ref={idx === clamped ? activeRef : undefined}
                type="button"
                role="option"
                aria-selected={idx === clamped}
                tabIndex={-1}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => { item.run(); onClose(); }}
                className={`fleet-press w-full flex items-center justify-between rounded-xl px-3.5 py-2.5 text-left text-[14px] cursor-pointer ${idx === clamped ? "bg-[var(--bg-active)] text-[var(--text-primary)]" : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"}`}
              >
                <span className="flex items-center gap-3 min-w-0">
                  <span className="text-[var(--text-muted)] shrink-0">{item.icon}</span>
                  <span className="truncate">{item.label}</span>
                </span>
                <span className="text-[12px] text-[var(--text-muted)] shrink-0 ml-3">{item.meta}</span>
              </button>
          ))}
        </div>
      </div>
    </dialog>
  );
}
