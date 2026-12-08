import { useState } from "react";
import { Inbox, Moon, PanelLeftClose, Plus, Search, Settings, Sun } from "lucide-react";
import type { Card, DiagnosticsReport, FleetPulse, Initiative, LaneConfig } from "../types.ts";
import { MateTree } from "./MateTree.tsx";
import type { SettingsTab } from "./SettingsView.tsx";
import { Collapsible, StatusDot } from "./ui.tsx";

export type NavView =
  | { kind: "inbox" }
  | { kind: "lane"; laneId: string }
  | { kind: "chat"; mateId: string }
  | { kind: "card"; cardId: string }
  | { kind: "settings"; tab?: SettingsTab; projectId?: string };

interface Props {
  view: NavView;
  onSelect: (view: NavView) => void;
  pulse: FleetPulse;
  lanes: LaneConfig[];
  cards: Card[];
  initiatives: Initiative[];
  diagnostics?: DiagnosticsReport;
  theme: "dark" | "light";
  sseConnected: boolean;
  onToggleTheme: () => void;
  onOpenPalette: () => void;
  onCreateLane: (name: string) => Promise<void>;
  onRenameInitiative?: (id: string, title: string) => Promise<void>;
  onDeleteInitiative?: (id: string) => Promise<void>;
  onClusterInitiatives?: () => Promise<void>;
  onCollapse?: () => void;
}

export function Sidebar({
  view,
  onSelect,
  pulse,
  lanes,
  cards,
  initiatives,
  diagnostics,
  theme,
  sseConnected,
  onToggleTheme,
  onOpenPalette,
  onCreateLane,
  onRenameInitiative,
  onDeleteInitiative,
  onClusterInitiatives,
  onCollapse,
}: Props) {
  const [addingLane, setAddingLane] = useState(false);
  const [newLaneName, setNewLaneName] = useState("");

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
    <aside className="w-[260px] shrink-0 h-full bg-[var(--bg-sidebar)] flex flex-col select-none">
      <div className="h-14 px-3 flex items-center justify-between gap-1">
        <button
          type="button"
          onClick={() => onSelect({ kind: "chat", mateId: "firstmate" })}
          className="fleet-press flex items-center gap-2.5 rounded-lg px-1.5 py-1 text-left cursor-pointer hover:bg-[var(--bg-hover)]"
        >
          <span className="h-6 w-6 rounded-md bg-[var(--accent-bg)] text-[var(--accent-fg)] flex items-center justify-center text-[13px] font-semibold tracking-tighter">
            F
          </span>
          <span className="text-[15px] font-semibold tracking-tight text-[var(--text-primary)]">Fleet</span>
          <StatusDot tone={sseConnected ? "ok" : "warn"} pulse={!sseConnected} />
        </button>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={onOpenPalette}
            title="Command Palette (Cmd+K)"
            className="fleet-press inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 px-2 py-1 text-[12px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:border-[var(--border-strong)] cursor-pointer"
          >
            <Search className="h-3.5 w-3.5" />
            <span className="font-mono text-[11px]">⌘K</span>
          </button>

          {onCollapse && (
            <button
              type="button"
              onClick={onCollapse}
              title="Close sidebar (Cmd+B)"
              aria-label="Close sidebar"
              className="fleet-press hidden md:inline-flex items-center justify-center rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <PanelLeftClose className="h-4 w-4" />
            </button>
          )}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto px-2.5 py-1.5 space-y-5">
        <div className="space-y-0.5">
          <button
            type="button"
            onClick={() => onSelect({ kind: "inbox" })}
            className={`fleet-press w-full flex items-center justify-between rounded-lg px-3 py-2 text-[14px] cursor-pointer ${
              view.kind === "inbox"
                ? "bg-[var(--bg-active)] text-[var(--text-primary)] font-medium"
                : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            <span className="flex items-center gap-2.5">
              <Inbox className="h-4 w-4 text-[var(--text-muted)]" />
              Inbox
            </span>
            <span className="flex items-center gap-1.5 tabular-nums">
              {pulse.needsYou > 0 && (
                <span className="fleet-pop-in rounded-full bg-[var(--warn-soft)] px-2 py-0.5 text-[11.5px] font-medium text-[var(--warn)] leading-none">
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
            <span className="text-[12px] font-medium text-[var(--text-muted)]">Workspace</span>
            <button
              type="button"
              onClick={() => setAddingLane((v) => !v)}
              className={`fleet-press rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer transition-transform ${
                addingLane ? "rotate-45 text-[var(--text-primary)]" : ""
              }`}
              title="New Lane"
            >
              <Plus className="h-4 w-4" />
            </button>
          </div>

          <Collapsible open={addingLane}>
            <form onSubmit={handleAddLane} className="px-1 py-1">
              <input
                value={newLaneName}
                onChange={(e) => setNewLaneName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") setAddingLane(false);
                }}
                placeholder="Lane name..."
                className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1.5 text-[13.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
              />
            </form>
          </Collapsible>

          <MateTree
            view={view}
            onSelect={onSelect}
            lanes={lanes}
            cards={cards}
            initiatives={initiatives}
            onRenameInitiative={onRenameInitiative}
            onDeleteInitiative={onDeleteInitiative}
            onClusterInitiatives={onClusterInitiatives}
          />
        </div>
      </div>

      <div className="p-2.5 border-t border-[var(--border-hairline)] flex items-center gap-1">
        <button
          type="button"
          onClick={() => onSelect({ kind: "settings", tab: "general" })}
          className={`fleet-press flex-1 flex items-center justify-between rounded-lg px-3 py-2 text-[14px] cursor-pointer ${
            view.kind === "settings"
              ? "bg-[var(--bg-active)] text-[var(--text-primary)] font-medium"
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
          className="fleet-press rounded-lg p-2.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
        >
          {theme === "dark" ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
        </button>
      </div>
    </aside>
  );
}
