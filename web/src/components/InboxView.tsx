import { useState } from "react";
import { CheckCircle2, Clock } from "lucide-react";
import type { Card } from "../types.ts";
import { DecisionCardSurface } from "./DecisionCardSurface.tsx";

interface Props {
  inbox: Card[];
  snoozed: Card[];
  onResolve: (cardId: string, payload: { actionId?: string; reply?: string; uiState?: Record<string, unknown> }) => Promise<void>;
  onSnooze: (cardId: string, durationMs: number | null, reason: string) => Promise<void>;
  onUnsnooze: (cardId: string) => Promise<void>;
  onUiStateChange: (cardId: string, patch: Record<string, unknown>) => Promise<void>;
  onOpenCard: (cardId: string) => void;
}

export function InboxView({
  inbox,
  snoozed,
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
      <header className="h-14 shrink-0 px-5 sm:px-7 border-b border-[var(--border-hairline)] flex items-center justify-between">
        <h1 className="text-[15.5px] font-semibold tracking-tight text-[var(--text-primary)]">Inbox</h1>
        <div className="inline-flex items-center gap-0.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5">
          <button
            type="button"
            onClick={() => setTab("active")}
            className={`rounded-md px-3 py-1.5 text-[13px] font-medium transition-colors cursor-pointer ${
              tab === "active"
                ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[var(--shadow-card)]"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            Needs you ({inbox.length})
          </button>
          <button
            type="button"
            onClick={() => setTab("snoozed")}
            className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-[13px] font-medium transition-colors cursor-pointer ${
              tab === "snoozed"
                ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[var(--shadow-card)]"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Clock className="h-3.5 w-3.5" />
            Snoozed ({snoozed.length})
          </button>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-6">
        <div className="mx-auto max-w-[var(--chat-max-w)] space-y-4">
          {list.length === 0 ? (
            <div className="py-20 text-center space-y-2">
              <CheckCircle2 className="mx-auto h-6 w-6 text-[var(--ok)]/80" />
              <div className="text-[14px] font-medium text-[var(--text-primary)]">
                {tab === "active" ? "Nothing waiting on you" : "No snoozed decisions"}
              </div>
              <p className="text-[12.5px] text-[var(--text-muted)]">
                {tab === "active"
                  ? "Decisions and merge approvals appear here and inline in chat."
                  : "Deferred decisions resurface here automatically when due."}
              </p>
            </div>
          ) : (
            list.map((card) => (
              <DecisionCardSurface
                key={card.id}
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
