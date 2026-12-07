import { useState } from "react";
import { CheckCircle2, Clock, Inbox } from "lucide-react";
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
      <header className="h-12 shrink-0 px-5 border-b border-[var(--border-subtle)] flex items-center justify-between">
        <div className="flex items-center gap-2.5">
          <Inbox className="h-4 w-4 text-[var(--text-secondary)]" />
          <h1 className="text-[14px] font-semibold text-[var(--text-primary)]">Inbox</h1>
        </div>
        <div className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5">
          <button
            type="button"
            onClick={() => setTab("active")}
            className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
              tab === "active"
                ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            Needs You ({inbox.length})
          </button>
          <button
            type="button"
            onClick={() => setTab("snoozed")}
            className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
              tab === "snoozed"
                ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Clock className="h-3 w-3" />
            Snoozed ({snoozed.length})
          </button>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto px-5 py-6">
        <div className="mx-auto max-w-[760px] space-y-4">
          {list.length === 0 ? (
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-14 px-6 text-center space-y-2">
              <CheckCircle2 className="mx-auto h-7 w-7 text-emerald-400/80" />
              <div className="text-sm font-medium text-[var(--text-primary)]">
                {tab === "active" ? "Nothing needs you right now" : "No snoozed decisions"}
              </div>
              <p className="text-xs text-[var(--text-muted)]">
                {tab === "active"
                  ? "Cards held by captain appear both here and inline in their Mate chat."
                  : "Hit Not now on any decision card to defer it silently without waking an agent."}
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
