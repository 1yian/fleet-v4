import { useState } from "react";
import { CheckCircle2, Clock } from "lucide-react";
import type { CaptainAnswer, Card, LaneConfig, TriggerSummary } from "../types.ts";
import { DecisionCardSurface } from "./DecisionCardSurface.tsx";
import { RoutinesPanel } from "./RoutinesPanel.tsx";
import { SegmentedControl, SidebarOpenButton } from "./ui.tsx";

export function InboxView({ inbox, snoozed, routines, lanes, sidebarCollapsed, onToggleSidebar, onResolve, onSnooze, onUnsnooze, onUiStateChange, onOpenCard }: {
  inbox: Card[]; snoozed: Card[]; routines: TriggerSummary[]; lanes: LaneConfig[]; sidebarCollapsed?: boolean; onToggleSidebar?: () => void;
  onResolve: (cardId: string, payload: CaptainAnswer) => Promise<void>; onSnooze: (cardId: string, durationMs: number | null, reason: string) => Promise<void>;
  onUnsnooze: (cardId: string) => Promise<void>; onUiStateChange: (cardId: string, patch: Record<string, unknown>) => Promise<void>; onOpenCard: (cardId: string) => void;
}) {
  const [tab, setTab] = useState<"active" | "snoozed" | "routines">("active");
  const list = tab === "active" ? inbox : snoozed;
  return (
    <div className="flex flex-col h-full min-w-0 bg-[var(--bg-canvas)]">
      <header className="shrink-0 px-4 sm:px-7 border-b border-[var(--border-hairline)] flex flex-wrap items-center justify-between gap-x-3 gap-y-2 py-2.5 min-h-14">
        <div className="flex items-center gap-2"><SidebarOpenButton show={sidebarCollapsed} onClick={onToggleSidebar} /><h1 className="text-[16px] font-semibold tracking-tight text-[var(--text-primary)]">Inbox</h1></div>
        <nav className="w-full sm:w-auto" aria-label="Inbox views">
          <SegmentedControl ariaLabel="Inbox views" size="xs" value={tab} onChange={setTab} options={[{ value: "active", label: `Needs you (${inbox.length})` }, { value: "snoozed", label: <><Clock aria-hidden className="hidden sm:block h-3.5 w-3.5" /> Snoozed ({snoozed.length})</> }, { value: "routines", label: "Routines" }]} />
        </nav>
      </header>
      <div key={tab} className="flex-1 overflow-y-auto px-4 sm:px-6 py-5 sm:py-6">
        <div className="fleet-view-enter mx-auto max-w-[var(--chat-max-w)] space-y-4">
          {tab === "routines" ? <RoutinesPanel routines={routines} lanes={lanes} /> : list.length === 0 ? (
            <div className="py-20 text-center space-y-2.5">
              <CheckCircle2 className="mx-auto h-7 w-7 text-[var(--ok)]/85" />
              <div className="text-[15px] font-medium text-[var(--text-primary)]">{tab === "active" ? "Nothing waiting on you" : "No snoozed decisions"}</div>
              <p className="text-[13.5px] text-[var(--text-muted)]">{tab === "active" ? "Decisions and merge approvals appear here and inline in chat." : "Deferred decisions resurface here automatically when due."}</p>
            </div>
          ) : list.map((card) => <DecisionCardSurface key={card.cardUi?.promptId ?? card.id} card={card} onResolve={onResolve} onSnooze={onSnooze} onUnsnooze={onUnsnooze} onUiStateChange={onUiStateChange} onOpenCard={onOpenCard} />)}
        </div>
      </div>
    </div>
  );
}
