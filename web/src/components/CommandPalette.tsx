import { useEffect, useState } from "react";
import { Cpu, FolderGit2, Inbox, Layers, MessageSquare, Moon, Search, Server, Settings, Sun } from "lucide-react";
import type { Card, LaneConfig } from "../types.ts";
import type { NavView } from "./Sidebar.tsx";
import { usePresence } from "./ui.tsx";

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
  const { mounted, state } = usePresence(open, 170);

  useEffect(() => {
    if (open) {
      setQuery("");
      setIndex(0);
    }
  }, [open]);

  if (!mounted) return null;

  const items: PaletteItem[] = [
    {
      id: "firstmate",
      label: "First Mate",
      meta: "Chat",
      icon: <MessageSquare className="h-3.5 w-3.5" />,
      run: () => onSelect({ kind: "chat", mateId: "firstmate" }),
    },
    {
      id: "inbox",
      label: "Inbox",
      meta: "Decisions",
      icon: <Inbox className="h-3.5 w-3.5" />,
      run: () => onSelect({ kind: "inbox" }),
    },
    ...lanes.map((l) => ({
      id: `lane:${l.id}`,
      label: l.name,
      meta: "Lane",
      icon: <Layers className="h-3.5 w-3.5" />,
      run: () => onSelect({ kind: "lane", laneId: l.id }),
    })),
    {
      id: "settings-general",
      label: "Settings: General & Health",
      meta: "Settings",
      icon: <Settings className="h-3.5 w-3.5" />,
      run: () => onSelect({ kind: "settings", tab: "general" }),
    },
    {
      id: "settings-projects",
      label: "Settings: Projects & Secrets",
      meta: "Settings",
      icon: <FolderGit2 className="h-3.5 w-3.5" />,
      run: () => onSelect({ kind: "settings", tab: "projects" }),
    },
    {
      id: "settings-machines",
      label: "Settings: Machines (SSH & Tailscale)",
      meta: "Settings",
      icon: <Server className="h-3.5 w-3.5" />,
      run: () => onSelect({ kind: "settings", tab: "machines" }),
    },
    {
      id: "settings-lanes",
      label: "Settings: Lanes & Memory",
      meta: "Settings",
      icon: <Layers className="h-3.5 w-3.5" />,
      run: () => onSelect({ kind: "settings", tab: "lanes" }),
    },
    {
      id: "settings-models",
      label: "Settings: Models & Safety",
      meta: "Settings",
      icon: <Cpu className="h-3.5 w-3.5" />,
      run: () => onSelect({ kind: "settings", tab: "models" }),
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
      icon: <span className="h-2 w-2 rounded-full bg-[var(--text-muted)]" />,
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
      data-state={state}
      className="fleet-backdrop fixed inset-0 z-50 flex items-start justify-center bg-black/50 backdrop-blur-[4px] pt-[14vh] px-4"
      onClick={onClose}
    >
      <div
        data-state={state}
        className="fleet-dialog w-full max-w-[560px] rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] overflow-hidden"
        style={{ boxShadow: "var(--shadow-popover)" }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-3 border-b border-[var(--border-hairline)] px-4.5 py-3.5">
          <Search className="h-4.5 w-4.5 text-[var(--text-muted)]" />
          <input
            autoFocus
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setIndex(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") onClose();
              else if (e.key === "ArrowDown") {
                e.preventDefault();
                setIndex((i) => Math.min(filtered.length - 1, i + 1));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setIndex((i) => Math.max(0, i - 1));
              } else if (e.key === "Enter" && filtered[clampedIdx]) {
                e.preventDefault();
                filtered[clampedIdx]!.run();
                onClose();
              }
            }}
            placeholder="Jump to chat, card, or setting..."
            className="w-full bg-transparent text-[15px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
          />
          <span className="font-mono text-[11.5px] text-[var(--text-muted)]">ESC</span>
        </div>
        <div className="max-h-[380px] overflow-y-auto p-2">
          {filtered.length === 0 ? (
            <div className="py-8 text-center text-[13.5px] text-[var(--text-muted)]">No matches</div>
          ) : (
            filtered.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                onMouseEnter={() => setIndex(idx)}
                onClick={() => {
                  item.run();
                  onClose();
                }}
                className={`fleet-press w-full flex items-center justify-between rounded-xl px-3.5 py-2.5 text-left text-[14px] cursor-pointer ${
                  idx === clampedIdx
                    ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                    : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                }`}
              >
                <span className="flex items-center gap-3 min-w-0">
                  <span className="text-[var(--text-muted)] shrink-0">{item.icon}</span>
                  <span className="truncate">{item.label}</span>
                </span>
                <span className="text-[12px] text-[var(--text-muted)] shrink-0 ml-3">{item.meta}</span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
