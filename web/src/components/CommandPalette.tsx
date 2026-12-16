import { cardKey, cardLabel, displayCardRefs } from "../../../src/board/cardIds.ts";
import { useLayoutEffect, useRef, useState } from "react";
import { Cpu, FolderGit2, Globe, House, Inbox, Brain, Moon, Repeat, Search, Server, Settings, Sun } from "lucide-react";
import type { Card, RepoConfig } from "../types.ts";
import { cardStatus, CARD_STATUS_LABELS } from "../cardStatus.ts";
import { CardStatusGlyph } from "./CardStatusGlyph.tsx";
import { usePresence } from "./ui.tsx";
import type { NavView } from "./Sidebar.tsx";

interface Props { open: boolean; onClose: () => void; lanes: LaneConfig[]; cards: Card[]; theme: "dark" | "light"; onSelect: (view: NavView) => void; onToggleTheme: () => void; }
export function CommandPalette(props: Props) {
  const { mounted } = usePresence(props.open);
  return mounted ? <PaletteDialog {...props} /> : null;
}

function PaletteDialog({ open, onClose, lanes, cards, theme, onSelect, onToggleTheme }: Props) {
  const statusOf = useContext(BoardCardStatus), [query, setQuery] = useState(""), [index, setIndex] = useState(0);
  const dialogRef = useRef<HTMLDialogElement>(null), inputRef = useRef<HTMLInputElement>(null), activeRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!open) return;
    setQuery(""); setIndex(0);
    const dialog = dialogRef.current!;
    dialog.showModal();
    inputRef.current?.focus();
    return () => dialog.close();
  }, [open]);

  const ic = "size-4";
  const items = [
    { id: "home", label: "Home", meta: "Chat", icon: <House className={ic} />, run: () => onSelect({ kind: "chat", mateId: "firstmate" }) },
    { id: "inbox", label: "Inbox", meta: "Decisions", icon: <Inbox className={ic} />, run: () => onSelect({ kind: "inbox" }) },
    { id: "routines", label: "Routines", meta: "Triggers", icon: <Repeat className={ic} />, run: () => onSelect({ kind: "routines" }) },
    { id: "browser", label: "Browser", meta: "First Mate", icon: <Globe className={ic} />, run: () => onSelect({ kind: "browser" }) },
    ...repos.map((r) => ({ id: `project:${r.id}`, label: r.name, meta: "Project", icon: <FolderGit2 className={ic} />, run: () => onSelect({ kind: "project", projectId: r.id }) })),
    { id: "s-general", label: "Settings: General & Health", meta: "Settings", icon: <Settings className={ic} />, run: () => onSelect({ kind: "settings", tab: "general" }) },
    { id: "s-projects", label: "Settings: Projects & Secrets", meta: "Settings", icon: <FolderGit2 className={ic} />, run: () => onSelect({ kind: "settings", tab: "projects" }) },
    { id: "s-machines", label: "Settings: Machines (SSH & Tailscale)", meta: "Settings", icon: <Server className={ic} />, run: () => onSelect({ kind: "settings", tab: "machines" }) },
    { id: "s-memory", label: "Settings: Memory", meta: "Settings", icon: <Brain className={ic} />, run: () => onSelect({ kind: "settings", tab: "memory" }) },
    { id: "s-accounts", label: "Settings: Accounts", meta: "Settings", icon: <Cpu className={ic} />, run: () => onSelect({ kind: "settings", tab: "accounts" }) },
    { id: "s-models", label: "Settings: Model routing", meta: "Settings", icon: <Cpu className={ic} />, run: () => onSelect({ kind: "settings", tab: "models" }) },
    { id: "theme", label: theme === "dark" ? "Switch to Light Mode" : "Switch to Dark Mode", meta: "Appearance", icon: theme === "dark" ? <Sun className={ic} /> : <Moon className={ic} />, run: onToggleTheme },
  ];

  const filtered = items.filter((item) => matches(item.label, item.meta));
  const limit = filtered.length + 30;
  for (const c of cards) {
    if (filtered.length >= limit && c.id !== key) continue;
    const status = cardStatus(c), label = `${cardLabel(c.id)} · ${displayCardRefs(c.title)}`, meta = `${CARD_STATUS_LABELS[status]} · ${c.project ?? "No project"}`;
    if (c.id !== key && !matches(label, meta)) continue;
    const item = { id: `card:${c.id}`, label, meta, icon: <CardStatusGlyph status={status} decorative />, run: () => onSelect({ kind: "card", cardId: c.id }) };
    if (c.id === key) filtered.unshift(item);
    else filtered.push(item);
  }
  const clamped = Math.min(index, Math.max(0, filtered.length - 1)), activeId = filtered[clamped]?.id;
  useLayoutEffect(() => { activeRef.current?.scrollIntoView({ block: "nearest" }); }, [activeId]);

  return (
    <dialog ref={dialogRef} inert={!open} aria-label="Command palette" onCancel={(e) => { e.preventDefault(); onClose(); }} onClick={(e) => { if (e.target === e.currentTarget) onClose(); }} className="fleet-dialog fixed inset-x-0 top-[min(14dvh,6rem)] mx-auto w-[calc(100%-2rem)] max-w-[580px] max-h-[75dvh] overflow-hidden rounded-[20px] border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[var(--shadow-popover)]">
      <div className="flex max-h-[75dvh] flex-col">
        <div className="fleet-search fleet-field-shell flex items-center gap-3 border-b border-[var(--border-subtle)] px-5 py-4">
          <Search className="size-5 shrink-0 text-[var(--brand)]" />
          <input ref={inputRef} role="combobox" aria-label="Search commands" aria-expanded="true" aria-controls="fleet-palette-results" aria-activedescendant={activeId ? `fleet-command-${activeId}` : undefined} value={query} onChange={(e) => { setQuery(e.target.value); setIndex(0); }} onKeyDown={(e) => { if (e.nativeEvent.isComposing) return; if (e.key === "ArrowDown") { e.preventDefault(); setIndex(Math.min(Math.max(0, filtered.length - 1), clamped + 1)); } else if (e.key === "ArrowUp") { e.preventDefault(); setIndex(Math.max(0, clamped - 1)); } else if (e.key === "Enter" && filtered[clamped]) { e.preventDefault(); filtered[clamped]!.run(); onClose(); } }} placeholder="Jump to chat, card, or setting..." className="w-full min-w-0 bg-transparent text-[16px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none" />
          <button type="button" aria-label="Close command palette" onClick={onClose} className="fleet-press rounded-md border border-[var(--border-subtle)] px-1.5 py-0.5 text-[12px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] cursor-pointer">Esc</button>
        </div>
        {filtered.length === 0 && <p role="status" className="py-6 text-center text-[14px] text-[var(--text-secondary)]">No matching commands</p>}
        <div id="fleet-palette-results" role="listbox" aria-label="Commands" className="min-h-0 max-h-[380px] overflow-y-auto p-2">
          {filtered.map((item, idx) => (
            <button key={item.id} id={`fleet-command-${item.id}`} ref={idx === clamped ? activeRef : undefined} type="button" role="option" aria-selected={idx === clamped} tabIndex={-1} onMouseDown={(e) => e.preventDefault()} onClick={() => { item.run(); onClose(); }} className={`fleet-press w-full flex items-center justify-between rounded-xl px-3.5 py-2.5 text-left text-[14px] cursor-pointer ${idx === clamped ? "bg-[var(--bg-active)] text-[var(--brand)] font-medium" : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"}`}>
              <span className="flex items-center gap-3 min-w-0"><span className="shrink-0">{item.icon}</span><span className="truncate">{item.label}</span></span>
              <span className="text-[12px] text-[var(--text-muted)] font-normal max-w-[40%] shrink-0 truncate ml-3">{item.meta}</span>
            </button>
          ))}
        </div>
      </div>
    </dialog>
  );
}
