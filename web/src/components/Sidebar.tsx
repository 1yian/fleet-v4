import { useState } from "react";
import {
  Brain,
  ChevronDown,
  ChevronRight,
  Cpu,
  FolderGit2,
  Inbox,
  Layers,
  MessageSquare,
  Moon,
  Plus,
  Search,
  Sun,
} from "lucide-react";
import type { Card, FleetPulse, LaneConfig } from "../types.ts";

export type NavView =
  | { kind: "inbox" }
  | { kind: "chat"; mateId: string }
  | { kind: "card"; cardId: string }
  | { kind: "repos" }
  | { kind: "memory" }
  | { kind: "system" };

interface Props {
  view: NavView;
  onSelect: (view: NavView) => void;
  pulse: FleetPulse;
  lanes: LaneConfig[];
  cards: Card[];
  theme: "dark" | "light";
  sseConnected: boolean;
  onToggleTheme: () => void;
  onOpenPalette: () => void;
  onCreateLane: (name: string) => Promise<void>;
}

function statusDot(state: Card["state"], isCaptainHeld: boolean, isSnoozed: boolean): string {
  if (isSnoozed) return "bg-zinc-500";
  if (isCaptainHeld) return "bg-amber-400";
  if (state === "running") return "bg-emerald-400 animate-pulse-soft";
  if (state === "queued" || state === "waiting") return "bg-sky-400";
  if (state === "done") return "bg-emerald-600/70";
  return "bg-zinc-500";
}

export function Sidebar({
  view,
  onSelect,
  pulse,
  lanes,
  cards,
  theme,
  sseConnected,
  onToggleTheme,
  onOpenPalette,
  onCreateLane,
}: Props) {
  const [addingLane, setAddingLane] = useState(false);
  const [newLaneName, setNewLaneName] = useState("");
  const [expandedParents, setExpandedParents] = useState<Record<string, boolean>>({});

  const now = Date.now();
  const topCards = cards.filter((c) => !c.parentId && c.state !== "done" && c.state !== "canceled").slice(0, 18);
  const childrenByParent = new Map<string, Card[]>();
  for (const c of cards) {
    if (c.parentId) {
      const list = childrenByParent.get(c.parentId) ?? [];
      list.push(c);
      childrenByParent.set(c.parentId, list);
    }
  }

  const handleAddLane = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newLaneName.trim();
    if (!trimmed) return;
    await onCreateLane(trimmed);
    setNewLaneName("");
    setAddingLane(false);
  };

  return (
    <aside className="w-[248px] shrink-0 h-full border-r border-[var(--border-subtle)] bg-[var(--bg-chrome)] flex flex-col select-none">
      <div className="h-12 px-3 flex items-center justify-between border-b border-[var(--border-subtle)]">
        <button
          type="button"
          onClick={() => onSelect({ kind: "chat", mateId: "firstmate" })}
          className="flex items-center gap-2 text-left"
        >
          <span className="h-5 w-5 rounded-md bg-[var(--accent-bg)] text-[var(--accent-fg)] flex items-center justify-center text-[11px] font-semibold tracking-tighter">
            F
          </span>
          <span className="text-[13px] font-semibold tracking-tight text-[var(--text-primary)]">Fleet</span>
          <span
            className={`h-1.5 w-1.5 rounded-full ${sseConnected ? "bg-emerald-400" : "bg-amber-400 animate-pulse-soft"}`}
            title={sseConnected ? "Live SSE connected" : "Reconnecting..."}
          />
        </button>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={onOpenPalette}
            title="Command Palette (Cmd+K)"
            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            <Search className="h-3 w-3" />
            <span className="font-mono text-[10px]">⌘K</span>
          </button>
          <button
            type="button"
            onClick={onToggleTheme}
            title="Toggle theme"
            className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            {theme === "dark" ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto px-2 py-2.5 space-y-5">
        <div className="space-y-0.5">
          <button
            type="button"
            onClick={() => onSelect({ kind: "inbox" })}
            className={`w-full flex items-center justify-between rounded-lg px-2.5 py-1.5 text-[13px] transition-colors ${
              view.kind === "inbox"
                ? "bg-[var(--bg-active)] text-[var(--text-primary)] font-medium"
                : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            <span className="flex items-center gap-2">
              <Inbox className="h-3.5 w-3.5" />
              Inbox
            </span>
            <span className="flex items-center gap-1 tabular-nums">
              {pulse.needsYou > 0 && (
                <span className="rounded-full bg-amber-500/20 px-1.5 py-0.2 text-[11px] font-medium text-amber-400">
                  {pulse.needsYou}
                </span>
              )}
              {pulse.snoozed > 0 && (
                <span className="rounded-full bg-zinc-500/15 px-1.5 py-0.2 text-[10.5px] text-[var(--text-muted)]">
                  {pulse.snoozed}z
                </span>
              )}
            </span>
          </button>

          <button
            type="button"
            onClick={() => onSelect({ kind: "chat", mateId: "firstmate" })}
            className={`w-full flex items-center justify-between rounded-lg px-2.5 py-1.5 text-[13px] transition-colors ${
              view.kind === "chat" && view.mateId === "firstmate"
                ? "bg-[var(--bg-active)] text-[var(--text-primary)] font-medium"
                : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            <span className="flex items-center gap-2">
              <MessageSquare className="h-3.5 w-3.5" />
              First Mate
            </span>
            <span className="text-[10.5px] font-mono text-[var(--text-muted)]">primary</span>
          </button>
        </div>

        <div className="space-y-1">
          <div className="flex items-center justify-between px-2.5">
            <span className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)]">Lanes</span>
            <button
              type="button"
              onClick={() => setAddingLane((v) => !v)}
              className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              title="New Lane"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          </div>

          {addingLane && (
            <form onSubmit={handleAddLane} className="px-1.5 py-1">
              <input
                autoFocus
                value={newLaneName}
                onChange={(e) => setNewLaneName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") setAddingLane(false);
                }}
                placeholder="Lane name (e.g. cleo)..."
                className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
              />
            </form>
          )}

          <div className="space-y-0.5">
            {lanes.map((lane) => {
              const active = view.kind === "chat" && view.mateId === lane.id;
              return (
                <button
                  key={lane.id}
                  type="button"
                  onClick={() => onSelect({ kind: "chat", mateId: lane.id })}
                  className={`w-full flex items-center justify-between rounded-lg px-2.5 py-1.5 text-[13px] transition-colors ${
                    active
                      ? "bg-[var(--bg-active)] text-[var(--text-primary)] font-medium"
                      : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <span className="flex items-center gap-2 truncate">
                    <Layers className="h-3.5 w-3.5 shrink-0 opacity-70" />
                    <span className="truncate">{lane.name}</span>
                  </span>
                  <span className="text-[10.5px] font-mono text-[var(--text-muted)]">{lane.id}</span>
                </button>
              );
            })}
            {lanes.length === 0 && !addingLane && (
              <div className="px-2.5 py-1 text-[11.5px] text-[var(--text-muted)]">
                Optional domain mates
              </div>
            )}
          </div>
        </div>

        <div className="space-y-1">
          <div className="flex items-center justify-between px-2.5">
            <span className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)]">
              Active Cards
            </span>
            <span className="text-[10.5px] font-mono text-[var(--text-muted)] tabular-nums">{topCards.length}</span>
          </div>

          <div className="space-y-0.5">
            {topCards.map((card) => {
              const kids = childrenByParent.get(card.id) ?? [];
              const hasKids = kids.length > 0;
              const expanded = expandedParents[card.id] ?? true;
              const isCaptainHeld = card.state === "held" && card.holder === "captain";
              const isSnoozed = isCaptainHeld && card.snoozeUntil !== null && card.snoozeUntil > now;
              const active = view.kind === "card" && view.cardId === card.id;

              return (
                <div key={card.id}>
                  <div
                    className={`group flex items-center gap-1 rounded-lg px-1.5 py-1 transition-colors ${
                      active
                        ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                        : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {hasKids ? (
                      <button
                        type="button"
                        onClick={() => setExpandedParents((p) => ({ ...p, [card.id]: !expanded }))}
                        className="p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      >
                        {expanded ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                      </button>
                    ) : (
                      <span className="w-4 flex items-center justify-center shrink-0">
                        <span className={`h-1.5 w-1.5 rounded-full ${statusDot(card.state, isCaptainHeld, isSnoozed)}`} />
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => onSelect({ kind: "card", cardId: card.id })}
                      className="flex-1 min-w-0 text-left flex items-center justify-between gap-1.5 py-0.5"
                    >
                      <span className="truncate text-[12.5px]">{card.title}</span>
                      {card.children && card.children.total > 0 && (
                        <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)] tabular-nums">
                          {card.children.done}/{card.children.total}
                        </span>
                      )}
                    </button>
                  </div>

                  {hasKids && expanded && (
                    <div className="ml-4 pl-2 border-l border-[var(--border-subtle)] space-y-0.5 my-0.5">
                      {kids.map((child) => {
                        const childHeld = child.state === "held" && child.holder === "captain";
                        const childSnoozed = childHeld && child.snoozeUntil !== null && child.snoozeUntil > now;
                        const childActive = view.kind === "card" && view.cardId === child.id;
                        return (
                          <button
                            key={child.id}
                            type="button"
                            onClick={() => onSelect({ kind: "card", cardId: child.id })}
                            className={`w-full flex items-center gap-2 rounded-md px-2 py-1 text-left text-[12px] transition-colors ${
                              childActive
                                ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                                : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                            }`}
                          >
                            <span
                              className={`h-1.5 w-1.5 rounded-full shrink-0 ${statusDot(child.state, childHeld, childSnoozed)}`}
                            />
                            <span className="truncate">{child.title}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
            {topCards.length === 0 && (
              <div className="px-2.5 py-1 text-[11.5px] text-[var(--text-muted)]">All clear</div>
            )}
          </div>
        </div>
      </div>

      <div className="border-t border-[var(--border-subtle)] p-2 space-y-0.5">
        <button
          type="button"
          onClick={() => onSelect({ kind: "repos" })}
          className={`w-full flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-[12.5px] transition-colors ${
            view.kind === "repos"
              ? "bg-[var(--bg-active)] text-[var(--text-primary)] font-medium"
              : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          }`}
        >
          <FolderGit2 className="h-3.5 w-3.5" />
          Repos & Secrets
        </button>
        <button
          type="button"
          onClick={() => onSelect({ kind: "memory" })}
          className={`w-full flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-[12.5px] transition-colors ${
            view.kind === "memory"
              ? "bg-[var(--bg-active)] text-[var(--text-primary)] font-medium"
              : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          }`}
        >
          <Brain className="h-3.5 w-3.5" />
          Memory & Dreaming
        </button>
        <button
          type="button"
          onClick={() => onSelect({ kind: "system" })}
          className={`w-full flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-[12.5px] transition-colors ${
            view.kind === "system"
              ? "bg-[var(--bg-active)] text-[var(--text-primary)] font-medium"
              : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          }`}
        >
          <Cpu className="h-3.5 w-3.5" />
          Router & System
        </button>
      </div>
    </aside>
  );
}
