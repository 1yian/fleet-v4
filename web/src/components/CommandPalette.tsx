import { cardKey, cardLabel, displayCardRefs } from "../../../src/board/cardIds.ts";
import { useLayoutEffect, useRef, useState } from "react";
import { Coffee, Keyboard, Cpu, FolderGit2, GitFork, Globe, House, Inbox, Brain, Moon, Repeat, Search, Server, Settings, Sun } from "lucide-react";
import type { CardSnapshot, RepoConfig, SessionFork } from "../types.ts";
import { cardStatus, CARD_STATUS_LABELS } from "../cardStatus.ts";
import { CardStatusGlyph } from "./CardStatusGlyph.tsx";
import { usePresence } from "./ui.tsx";
import type { NavView } from "./Sidebar.tsx";

interface Props { onPresence: (action: "afk" | "back") => void; open: boolean; onClose: () => void; repos: RepoConfig[]; cards: CardSnapshot[]; forks: SessionFork[]; theme: "dark" | "light"; onSelect: (view: NavView) => void; onOpenForkDialog: () => void; onToggleTheme: () => void; }
export function CommandPalette(props: Props) {
  const { mounted } = usePresence(props.open);
  return mounted ? <PaletteDialog {...props} /> : null;
}

function PaletteDialog({ onPresence, open, onClose, repos, cards, forks, theme, onSelect, onOpenForkDialog, onToggleTheme }: Props) {
  const [query, setQuery] = useState(""), [index, setIndex] = useState(0);
  const dialogRef = useRef<HTMLDialogElement>(null), inputRef = useRef<HTMLInputElement>(null), activeRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!open) return;
    setQuery(""); setIndex(0);
    const dialog = dialogRef.current!;
    dialog.showModal();
    inputRef.current?.focus();
    return () => dialog.close();
  }, [open]);

  const q = query.trim().toLowerCase(), key = cardKey(q);
  const matches = (label: string, meta: string) => !q || label.toLowerCase().includes(q) || meta.toLowerCase().includes(q);
  const ic = "h-3.5 w-3.5";
  const items = [
    { id: "home", label: "Home", meta: "Chat", icon: <House className={ic} />, run: () => onSelect({ kind: "chat", mateId: "firstmate" }) },
    { id: "inbox", label: "Inbox", meta: "Decisions", icon: <Inbox className={ic} />, run: () => onSelect({ kind: "inbox" }) },
    { id: "routines", label: "Routines", meta: "Triggers", icon: <Repeat className={ic} />, run: () => onSelect({ kind: "routines" }) },
    { id: "browser", label: "Browser", meta: "First Mate", icon: <Globe className={ic} />, run: () => onSelect({ kind: "browser" }) },
    { id: "afk", label: "Go AFK", meta: "Availability", icon: <Coffee className={ic} />, run: () => onPresence("afk") },
    { id: "back", label: "I'm back", meta: "Availability", icon: <Keyboard className={ic} />, run: () => onPresence("back") },
    { id: "fork-new", label: "Fork current session", meta: "Session", icon: <GitFork className={ic} />, run: onOpenForkDialog },
    ...forks.map((f) => ({ id: `fork:${f.id}`, label: f.title, meta: `${f.status === "archived" ? "Archived fork" : "Fork"}${f.project ? ` · ${f.project}` : ""}`, icon: <GitFork className={ic} />, run: () => onSelect({ kind: "fork", forkId: f.id }) })),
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
    <dialog ref={dialogRef} inert={!open} aria-label="Command palette" onCancel={(e) => { e.preventDefault(); onClose(); }} onClick={(e) => { if (e.target === e.currentTarget) onClose(); }} className="fleet-dialog fixed inset-x-0 top-[min(14dvh,6rem)] mx-auto w-[calc(100%-2rem)] max-w-[560px] max-h-[75dvh] rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[var(--shadow-popover)] backdrop:bg-black/45">
      <div className="flex max-h-[75dvh] flex-col">
        <div className="flex items-center gap-3 border-b border-[var(--border-hairline)] px-4.5 py-3.5">
          <Search className="h-4.5 w-4.5 text-[var(--text-muted)]" />
          <input ref={inputRef} role="combobox" aria-label="Search commands" aria-expanded="true" aria-controls="fleet-palette-results" aria-activedescendant={activeId ? `fleet-command-${activeId}` : undefined} value={query} onChange={(e) => { setQuery(e.target.value); setIndex(0); }} onKeyDown={(e) => { if (e.nativeEvent.isComposing) return; if (e.key === "ArrowDown") { e.preventDefault(); setIndex(Math.min(Math.max(0, filtered.length - 1), clamped + 1)); } else if (e.key === "ArrowUp") { e.preventDefault(); setIndex(Math.max(0, clamped - 1)); } else if (e.key === "Enter" && filtered[clamped]) { e.preventDefault(); filtered[clamped]!.run(); onClose(); } }} placeholder="Jump to chat, card, or setting..." className="w-full bg-transparent text-[15px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none" />
          <span className="font-mono text-[11.5px] text-[var(--text-muted)]">ESC</span>
        </div>
        {filtered.length === 0 && <p role="status" className="py-6 text-center text-[14px] text-[var(--text-secondary)]">No matching commands</p>}
        <div id="fleet-palette-results" role="listbox" aria-label="Commands" className="min-h-0 max-h-[380px] overflow-y-auto p-2">
          {filtered.map((item, idx) => (
            <button key={item.id} id={`fleet-command-${item.id}`} ref={idx === clamped ? activeRef : undefined} type="button" role="option" aria-selected={idx === clamped} tabIndex={-1} onMouseDown={(e) => e.preventDefault()} onClick={() => { item.run(); onClose(); }} className={`fleet-press w-full flex flex-col items-start sm:flex-row sm:items-center sm:justify-between rounded-xl px-3.5 py-2.5 text-left text-[14px] cursor-pointer ${idx === clamped ? "bg-[var(--bg-active)] text-[var(--text-primary)]" : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"}`}>
              <span className="flex items-center gap-3 min-w-0 max-w-full"><span className="text-[var(--text-muted)] shrink-0">{item.icon}</span><span className="truncate">{item.label}</span></span>
              <span className="text-[12px] text-[var(--text-muted)] max-w-full truncate pl-[26px] sm:pl-3 sm:max-w-[55%] sm:shrink-0">{item.meta}</span>
            </button>
          ))}
        </div>
      </div>
    </dialog>
  );
}
