import { useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Inbox,
  Layers,
  MessageSquare,
  Moon,
  Plus,
  Search,
  Settings,
  Sun,
} from "lucide-react";
import type { Card, DiagnosticsReport, FleetPulse, LaneConfig } from "../types.ts";
import type { SettingsTab } from "./SettingsView.tsx";
import { StatusDot } from "./ui.tsx";

export type NavView =
  | { kind: "inbox" }
  | { kind: "chat"; mateId: string }
  | { kind: "card"; cardId: string }
  | { kind: "settings"; tab?: SettingsTab };

interface Props {
  view: NavView;
  onSelect: (view: NavView) => void;
  pulse: FleetPulse;
  lanes: LaneConfig[];
  cards: Card[];
  diagnostics?: DiagnosticsReport;
  theme: "dark" | "light";
  sseConnected: boolean;
  onToggleTheme: () => void;
  onOpenPalette: () => void;
  onCreateLane: (name: string) => Promise<void>;
}

function cardTone(state: Card["state"], isCaptainHeld: boolean, isSnoozed: boolean): "ok" | "warn" | "info" | "neutral" {
  if (isSnoozed) return "neutral";
  if (isCaptainHeld) return "warn";
  if (state === "running") return "ok";
  if (state === "queued" || state === "waiting") return "info";
  if (state === "done") return "ok";
  return "neutral";
}

export function Sidebar({
  view,
  onSelect,
  pulse,
  lanes,
  cards,
  diagnostics,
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

  const issueCount = (diagnostics?.issues ?? []).filter((i) => i.severity === "error" || i.severity === "warn").length;
  const hasError = (diagnostics?.issues ?? []).some((i) => i.severity === "error");

  const handleAddLane = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newLaneName.trim();
    if (!trimmed) return;
    await onCreateLane(trimmed);
    setNewLaneName("");
    setAddingLane(false);
  };

  return (
    <aside className="w-[260px] shrink-0 h-full border-r border-[var(--border-hairline)] bg-[var(--bg-sidebar)] flex flex-col select-none">
      <div className="h-14 px-3.5 flex items-center justify-between">
        <button
          type="button"
          onClick={() => onSelect({ kind: "chat", mateId: "firstmate" })}
          className="flex items-center gap-2.5 text-left cursor-pointer group"
        >
          <span className="h-6 w-6 rounded-md bg-[var(--accent-bg)] text-[var(--accent-fg)] flex items-center justify-center text-[13px] font-semibold tracking-tighter">
            F
          </span>
          <span className="text-[15px] font-semibold tracking-tight text-[var(--text-primary)]">Fleet</span>
          <StatusDot tone={sseConnected ? "ok" : "warn"} pulse={!sseConnected} />
        </button>

        <button
          type="button"
          onClick={onOpenPalette}
          title="Command Palette (Cmd+K)"
          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[12px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:border-[var(--border-strong)] transition-colors cursor-pointer"
        >
          <Search className="h-3.5 w-3.5" />
          <span className="font-mono text-[11px]">⌘K</span>
        </button>
      </div>

      <div className="flex-1 overflow-y-auto px-2.5 py-1.5 space-y-6">
        <div className="space-y-0.5">
          <button
            type="button"
            onClick={() => onSelect({ kind: "chat", mateId: "firstmate" })}
            className={`w-full flex items-center justify-between rounded-lg px-3 py-2 text-[14px] transition-colors cursor-pointer ${
              view.kind === "chat" && view.mateId === "firstmate"
                ? "bg-[var(--bg-active)] text-[var(--text-primary)] font-medium shadow-[var(--shadow-card)]"
                : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            <span className="flex items-center gap-2.5">
              <MessageSquare className="h-4 w-4 text-[var(--text-muted)]" />
              First Mate
            </span>
          </button>

          <button
            type="button"
            onClick={() => onSelect({ kind: "inbox" })}
            className={`w-full flex items-center justify-between rounded-lg px-3 py-2 text-[14px] transition-colors cursor-pointer ${
              view.kind === "inbox"
                ? "bg-[var(--bg-active)] text-[var(--text-primary)] font-medium shadow-[var(--shadow-card)]"
                : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            <span className="flex items-center gap-2.5">
              <Inbox className="h-4 w-4 text-[var(--text-muted)]" />
              Inbox
            </span>
            <span className="flex items-center gap-1.5 tabular-nums">
              {pulse.needsYou > 0 && (
                <span className="rounded-full bg-[var(--warn-soft)] px-2 py-0.5 text-[11.5px] font-medium text-[var(--warn)] leading-none">
                  {pulse.needsYou}
                </span>
              )}
              {pulse.snoozed > 0 && (
                <span className="text-[11.5px] text-[var(--text-muted)]">{pulse.snoozed}z</span>
              )}
            </span>
          </button>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between px-3">
            <span className="text-[12px] font-medium text-[var(--text-muted)]">Lanes</span>
            <button
              type="button"
              onClick={() => setAddingLane((v) => !v)}
              className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
              title="New Lane"
            >
              <Plus className="h-4 w-4" />
            </button>
          </div>

          {addingLane && (
            <form onSubmit={handleAddLane} className="px-1 py-1">
              <input
                autoFocus
                value={newLaneName}
                onChange={(e) => setNewLaneName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") setAddingLane(false);
                }}
                placeholder="Lane name..."
                className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1.5 text-[13.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
              />
            </form>
          )}

          {lanes.length > 0 && (
            <div className="space-y-0.5">
              {lanes.map((lane) => {
                const active = view.kind === "chat" && view.mateId === lane.id;
                return (
                  <button
                    key={lane.id}
                    type="button"
                    onClick={() => onSelect({ kind: "chat", mateId: lane.id })}
                    className={`w-full flex items-center justify-between rounded-lg px-3 py-2 text-[14px] transition-colors cursor-pointer ${
                      active
                        ? "bg-[var(--bg-active)] text-[var(--text-primary)] font-medium shadow-[var(--shadow-card)]"
                        : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <span className="flex items-center gap-2.5 truncate">
                      <Layers className="h-4 w-4 shrink-0 text-[var(--text-muted)]" />
                      <span className="truncate">{lane.name}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {topCards.length > 0 && (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between px-3">
              <span className="text-[12px] font-medium text-[var(--text-muted)]">Active</span>
              <span className="font-mono text-[11.5px] text-[var(--text-muted)] tabular-nums">
                {topCards.length}
              </span>
            </div>

            <div className="space-y-0.5">
              {topCards.map((card) => {
                const kids = childrenByParent.get(card.id) ?? [];
                const expanded = expandedParents[card.id] ?? true;
                const isCaptainHeld = card.state === "held" && card.holder === "captain";
                const isSnoozed = isCaptainHeld && card.snoozeUntil !== null && card.snoozeUntil > now;
                const active = view.kind === "card" && view.cardId === card.id;

                return (
                  <div key={card.id}>
                    <div
                      className={`group flex items-center gap-2 rounded-lg px-2.5 py-2 text-[13.5px] transition-colors ${
                        active
                          ? "bg-[var(--bg-active)] text-[var(--text-primary)] font-medium shadow-[var(--shadow-card)]"
                          : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {kids.length > 0 ? (
                        <button
                          type="button"
                          onClick={() => setExpandedParents((p) => ({ ...p, [card.id]: !expanded }))}
                          className="p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                        >
                          {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                        </button>
                      ) : (
                        <span className="pl-1">
                          <StatusDot
                            tone={cardTone(card.state, isCaptainHeld, isSnoozed)}
                            pulse={card.state === "running"}
                          />
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={() => onSelect({ kind: "card", cardId: card.id })}
                        className="flex-1 flex items-center justify-between gap-1.5 min-w-0 text-left cursor-pointer"
                      >
                        <span className="truncate">{card.title}</span>
                        {card.children && card.children.total > 0 && (
                          <span className="font-mono text-[11px] text-[var(--text-muted)] tabular-nums shrink-0">
                            {card.children.done}/{card.children.total}
                          </span>
                        )}
                      </button>
                    </div>

                    {kids.length > 0 && expanded && (
                      <div className="ml-4 pl-2.5 border-l border-[var(--border-hairline)] space-y-0.5 mt-0.5">
                        {kids.map((child) => {
                          const cHeld = child.state === "held" && child.holder === "captain";
                          const cSnoozed = cHeld && child.snoozeUntil !== null && child.snoozeUntil > now;
                          const cActive = view.kind === "card" && view.cardId === child.id;
                          return (
                            <button
                              key={child.id}
                              type="button"
                              onClick={() => onSelect({ kind: "card", cardId: child.id })}
                              className={`w-full flex items-center gap-2 rounded-md px-2.5 py-1.5 text-[13px] text-left transition-colors cursor-pointer ${
                                cActive
                                  ? "bg-[var(--bg-active)] text-[var(--text-primary)] font-medium"
                                  : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                              }`}
                            >
                              <StatusDot
                                tone={cardTone(child.state, cHeld, cSnoozed)}
                                pulse={child.state === "running"}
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
            </div>
          </div>
        )}
      </div>

      <div className="p-2.5 border-t border-[var(--border-hairline)] flex items-center gap-1">
        <button
          type="button"
          onClick={() => onSelect({ kind: "settings", tab: "general" })}
          className={`flex-1 flex items-center justify-between rounded-lg px-3 py-2 text-[14px] transition-colors cursor-pointer ${
            view.kind === "settings"
              ? "bg-[var(--bg-active)] text-[var(--text-primary)] font-medium shadow-[var(--shadow-card)]"
              : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          }`}
        >
          <span className="flex items-center gap-2.5">
            <Settings className="h-4 w-4 text-[var(--text-muted)]" />
            Settings
          </span>
          {issueCount > 0 && <StatusDot tone={hasError ? "danger" : "warn"} />}
        </button>

        <button
          type="button"
          onClick={onToggleTheme}
          title={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
          className="rounded-lg p-2.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
        >
          {theme === "dark" ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
        </button>
      </div>
    </aside>
  );
}
