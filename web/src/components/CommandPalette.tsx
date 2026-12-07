import { useEffect, useState } from "react";
import { Brain, Cpu, FolderGit2, Inbox, Layers, MessageSquare, Moon, Search, Sun } from "lucide-react";
import type { Card, LaneConfig } from "../types.ts";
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

interface PaletteItem {
  id: string;
  label: string;
  meta: string;
  icon: React.ReactNode;
  run: () => void;
}

export function CommandPalette({ open, onClose, lanes, cards, theme, onSelect, onToggleTheme }: Props) {
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);

  useEffect(() => {
    if (open) {
      setQuery("");
      setIndex(0);
    }
  }, [open]);

  if (!open) return null;

  const items: PaletteItem[] = [
    {
      id: "inbox",
      label: "Go to Inbox",
      meta: "Needs you",
      icon: <Inbox className="h-3.5 w-3.5" />,
      run: () => onSelect({ kind: "inbox" }),
    },
    {
      id: "firstmate",
      label: "Chat with First Mate",
      meta: "Primary orchestrator",
      icon: <MessageSquare className="h-3.5 w-3.5" />,
      run: () => onSelect({ kind: "chat", mateId: "firstmate" }),
    },
    ...lanes.map((l) => ({
      id: `lane:${l.id}`,
      label: `Lane: ${l.name}`,
      meta: l.id,
      icon: <Layers className="h-3.5 w-3.5" />,
      run: () => onSelect({ kind: "chat", mateId: l.id }),
    })),
    {
      id: "repos",
      label: "Repos, Startup Scripts & Secrets",
      meta: "Settings",
      icon: <FolderGit2 className="h-3.5 w-3.5" />,
      run: () => onSelect({ kind: "repos" }),
    },
    {
      id: "memory",
      label: "Memory & Dreaming",
      meta: "Global & Lane memory",
      icon: <Brain className="h-3.5 w-3.5" />,
      run: () => onSelect({ kind: "memory" }),
    },
    {
      id: "system",
      label: "Router, Jev & System",
      meta: "Diagnostics",
      icon: <Cpu className="h-3.5 w-3.5" />,
      run: () => onSelect({ kind: "system" }),
    },
    {
      id: "theme",
      label: theme === "dark" ? "Switch to Light Mode" : "Switch to Dark Mode",
      meta: "Appearance",
      icon: theme === "dark" ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />,
      run: () => onToggleTheme(),
    },
    ...cards.slice(0, 30).map((c) => ({
      id: `card:${c.id}`,
      label: `${c.id} · ${c.title}`,
      meta: `${c.state} · ${c.mate}`,
      icon: <span className="h-2 w-2 rounded-full bg-zinc-400" />,
      run: () => onSelect({ kind: "card", cardId: c.id }),
    })),
  ];

  const q = query.trim().toLowerCase();
  const filtered = q
    ? items.filter((i) => i.label.toLowerCase().includes(q) || i.meta.toLowerCase().includes(q))
    : items;

  const clampedIdx = Math.min(index, Math.max(0, filtered.length - 1));

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/60 backdrop-blur-[2px] pt-[14vh] px-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-[540px] rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2.5 border-b border-[var(--border-subtle)] px-4 py-3">
          <Search className="h-4 w-4 text-[var(--text-muted)]" />
          <input
            autoFocus
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setIndex(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") onClose();
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setIndex((i) => Math.min(filtered.length - 1, i + 1));
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setIndex((i) => Math.max(0, i - 1));
              }
              if (e.key === "Enter" && filtered[clampedIdx]) {
                e.preventDefault();
                filtered[clampedIdx].run();
                onClose();
              }
            }}
            placeholder="Jump to Mate, Lane, Card, or setting..."
            className="w-full bg-transparent text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
          />
          <span className="font-mono text-[10px] text-[var(--text-muted)]">ESC</span>
        </div>

        <div className="max-h-80 overflow-y-auto p-1.5">
          {filtered.map((item, idx) => (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                item.run();
                onClose();
              }}
              className={`w-full flex items-center justify-between gap-3 rounded-lg px-3 py-2 text-left text-xs transition-colors ${
                idx === clampedIdx
                  ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              }`}
            >
              <span className="flex items-center gap-2.5 min-w-0">
                <span className="text-[var(--text-muted)] shrink-0">{item.icon}</span>
                <span className="truncate">{item.label}</span>
              </span>
              <span className="font-mono text-[10.5px] text-[var(--text-muted)] shrink-0">{item.meta}</span>
            </button>
          ))}
          {filtered.length === 0 && (
            <div className="py-8 text-center text-xs text-[var(--text-muted)]">No matches</div>
          )}
        </div>
      </div>
    </div>
  );
}
