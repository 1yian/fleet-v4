import { useState } from "react";
import { CheckCircle2, Clock, PanelLeftOpen } from "lucide-react";
import type { CaptainAnswer, Card } from "../types.ts";
import { DecisionCardSurface } from "./DecisionCardSurface.tsx";
import { SegmentedControl } from "./ui.tsx";

interface Props {
  inbox: Card[];
  snoozed: Card[];
  sidebarCollapsed?: boolean;
  onToggleSidebar?: () => void;
  onResolve: (cardId: string, payload: CaptainAnswer) => Promise<void>;
  onSnooze: (cardId: string, durationMs: number | null, reason: string) => Promise<void>;
  onUnsnooze: (cardId: string) => Promise<void>;
  onUiStateChange: (cardId: string, patch: Record<string, unknown>) => Promise<void>;
  onOpenCard: (cardId: string) => void;
}

export function InboxView({
  inbox,
  snoozed,
  sidebarCollapsed,
  onToggleSidebar,
  onResolve,
  onSnooze,
  onUnsnooze,
  onUiStateChange,
  onOpenCard,
}: Props) {
  const [tab, setTab] = useState<"active" | "snoozed">("active");
  const list = tab === "active" ? inbox : snoozed;

  return (
    <div className="flex flex-col h-full min-w-0 bg-[var(--bg-canvas)]">
      <header className="h-14 shrink-0 px-5 sm:px-7 border-b border-[var(--border-hairline)] flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          {sidebarCollapsed && onToggleSidebar && (
            <button
              type="button"
              onClick={onToggleSidebar}
              title="Open sidebar (Cmd+B)"
              aria-label="Open sidebar"
              className="fleet-press fleet-pop-in hidden md:inline-flex items-center justify-center rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <PanelLeftOpen className="h-4.5 w-4.5" />
            </button>
          )}
          <h1 className="text-[16px] font-semibold tracking-tight text-[var(--text-primary)]">Inbox</h1>
        </div>
        <SegmentedControl
          ariaLabel="Inbox filter"
          value={tab}
          onChange={setTab}
          options={[
            { value: "active", label: `Needs you (${inbox.length})` },
            {
              value: "snoozed",
              label: (
                <>
                  <Clock className="h-3.5 w-3.5" />
                  Snoozed ({snoozed.length})
                </>
              ),
            },
          ]}
        />
      </header>

      <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-6">
        <div key={tab} className="fleet-view-enter mx-auto max-w-[var(--chat-max-w)] space-y-4">
          {list.length === 0 ? (
            <div className="py-20 text-center space-y-2.5">
              <CheckCircle2 className="mx-auto h-7 w-7 text-[var(--ok)]/85" />
              <div className="text-[15px] font-medium text-[var(--text-primary)]">
                {tab === "active" ? "Nothing waiting on you" : "No snoozed decisions"}
              </div>
              <p className="text-[13.5px] text-[var(--text-muted)]">
                {tab === "active"
                  ? "Decisions and merge approvals appear here and inline in chat."
                  : "Deferred decisions resurface here automatically when due."}
              </p>
            </div>
          ) : (
            list.map((card) => (
              <DecisionCardSurface
                key={card.cardUi?.promptId ?? card.id}
                card={card}
                onResolve={onResolve}
                onSnooze={onSnooze}
                onUnsnooze={onUnsnooze}
                onUiStateChange={onUiStateChange}
                onOpenCard={onOpenCard}
              />
            ))
          )}
        </div>
      </div>
    </div>
  );
}
