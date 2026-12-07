import { Activity, AlertCircle, ShieldCheck, Zap } from "lucide-react";
import type { AccountStatus, Card, DecisionStats, FleetPulse, LiveBusEvent } from "../types.ts";

interface Props {
  pulse: FleetPulse;
  inbox: Card[];
  events: LiveBusEvent[];
  accounts: AccountStatus[];
  jev: DecisionStats;
  scrubber: { totalRedactions: number; registeredSecrets: number };
  onJumpCard: (cardId: string) => void;
  onOpenInbox: () => void;
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function formatEventLabel(evt: LiveBusEvent): string {
  const cardId = typeof evt.data["cardId"] === "string" ? evt.data["cardId"] : null;
  switch (evt.type) {
    case "card.created":
      return `Created ${cardId ?? "card"}`;
    case "card.claimed":
      return `Worker started ${cardId ?? "card"}`;
    case "card.held":
      return `Card ${cardId ?? ""} held by ${String(evt.data["holder"] ?? "")}`;
    case "card.snoozed":
      return `Deferred ${cardId ?? "card"}`;
    case "card.unsnoozed":
      return `Resurfaced ${cardId ?? "card"}`;
    case "card.done":
      return `Shipped ${cardId ?? "card"}`;
    case "card.canceled":
      return `Canceled ${cardId ?? "card"}`;
    case "security.redacted":
      return `Redacted ${String(evt.data["count"] ?? 1)} secret(s)`;
    case "dream.consolidated":
      return `Dreamed ${String(evt.data["scope"] ?? "global")}`;
    case "dream.updated":
      return `Memory updated (${String(evt.data["scope"] ?? "global")})`;
    case "dream.proactive":
      return `Proactive ${String(evt.data["kind"] ?? "heartbeat")}`;
    case "decision.repeat_bounced":
      return `Repeat decision bounced (${cardId ?? ""})`;
    default:
      return evt.type;
  }
}

const NOISY_EVENTS = new Set([
  "chat.stream",
  "chat.message",
  "chat.ui_state",
  "entry.posted",
  "card.updated",
  "card.ui_updated",
  "worker.log",
]);

export function RightPulse({ pulse, inbox, events, accounts, jev, scrubber, onJumpCard, onOpenInbox }: Props) {
  const healthyAccounts = accounts.filter((a) => a.healthy).length;
  const totalRequests = accounts.reduce((acc, a) => acc + a.requests, 0);
  const filteredEvents = events
    .filter((e) => !NOISY_EVENTS.has(e.type))
    .slice(-14)
    .reverse();

  return (
    <aside className="w-[276px] shrink-0 h-full border-l border-[var(--border-subtle)] bg-[var(--bg-chrome)] flex flex-col overflow-y-auto p-3.5 space-y-5">
      <div className="space-y-2">
        <div className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)]">Fleet Pulse</div>
        <div className="grid grid-cols-2 gap-1.5">
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2">
            <div className="text-[10.5px] text-[var(--text-muted)]">Working</div>
            <div className="mt-0.5 text-base font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">{pulse.working}</div>
          </div>
          <button
            type="button"
            onClick={onOpenInbox}
            className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 text-left hover:border-[var(--border-strong)] transition-colors"
          >
            <div className="text-[10.5px] text-[var(--text-muted)]">Needs You</div>
            <div className="mt-0.5 text-base font-semibold tabular-nums text-amber-600 dark:text-amber-400">{pulse.needsYou}</div>
          </button>
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2">
            <div className="text-[10.5px] text-[var(--text-muted)]">Queued</div>
            <div className="mt-0.5 text-base font-semibold tabular-nums text-sky-600 dark:text-sky-400">{pulse.queued + pulse.waiting}</div>
          </div>
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2">
            <div className="text-[10.5px] text-[var(--text-muted)]">Shipped</div>
            <div className="mt-0.5 text-base font-semibold tabular-nums text-[var(--text-primary)]">{pulse.done}</div>
          </div>
        </div>
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)]">Needs You</span>
          <span className="text-[10.5px] font-mono text-[var(--text-muted)] tabular-nums">{inbox.length}</span>
        </div>
        {inbox.length === 0 ? (
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2.5 text-xs text-[var(--text-muted)]">
            Inbox clear. Fleet running on autopilot.
          </div>
        ) : (
          <div className="space-y-1">
            {inbox.slice(0, 6).map((card) => (
              <button
                key={card.id}
                type="button"
                onClick={() => onJumpCard(card.id)}
                className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 text-left hover:border-amber-500/40 transition-colors"
              >
                <div className="flex items-center gap-1.5">
                  <AlertCircle className="h-3 w-3 text-amber-400 shrink-0" />
                  <span className="text-xs font-medium text-[var(--text-primary)] truncate">{card.title}</span>
                </div>
                <div className="mt-0.5 text-[11px] text-[var(--text-muted)] truncate">
                  {card.cardUi?.recommendation || card.searchDescription || card.body}
                </div>
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="space-y-2">
        <div className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)]">
          Router & Safety
        </div>
        <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] divide-y divide-[var(--border-subtle)] text-xs">
          <div className="flex items-center justify-between px-2.5 py-2">
            <span className="flex items-center gap-1.5 text-[var(--text-secondary)]">
              <Zap className="h-3 w-3 text-sky-400" />
              Accounts
            </span>
            <span className="font-mono text-[11px] text-[var(--text-primary)] tabular-nums">
              {healthyAccounts}/{accounts.length} ok · {totalRequests} req
            </span>
          </div>
          <div className="flex items-center justify-between px-2.5 py-2">
            <span className="text-[var(--text-secondary)]">System One (Jev)</span>
            <span
              className={`font-mono text-[11px] ${
                jev.jevStatus === "ready"
                  ? "text-emerald-600 dark:text-emerald-400"
                  : jev.jevStatus === "key-rejected"
                    ? "text-amber-600 dark:text-amber-400"
                    : "text-[var(--text-muted)]"
              }`}
            >
              {jev.jevStatus === "key-rejected" ? "fallback" : jev.jevStatus} · {jev.answered}
            </span>
          </div>
          <div className="flex items-center justify-between px-2.5 py-2">
            <span className="flex items-center gap-1.5 text-[var(--text-secondary)]">
              <ShieldCheck className="h-3 w-3 text-emerald-400" />
              Secret Shield
            </span>
            <span className="font-mono text-[11px] text-[var(--text-primary)] tabular-nums">
              {scrubber.registeredSecrets} vault · {scrubber.totalRedactions} scrubbed
            </span>
          </div>
        </div>
      </div>

      <div className="space-y-2 flex-1 min-h-0">
        <div className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)]">
          <Activity className="h-3 w-3" />
          Activity
        </div>
        <div className="space-y-1">
          {filteredEvents.map((evt, idx) => (
            <div
              key={`${evt.ts}-${idx}`}
              className="flex items-center justify-between gap-2 rounded-md px-2 py-1 text-[11.5px] hover:bg-[var(--bg-hover)]"
            >
              <span className="text-[var(--text-secondary)] truncate">{formatEventLabel(evt)}</span>
              <span className="font-mono text-[10px] text-[var(--text-muted)] shrink-0 tabular-nums">
                {formatTime(evt.ts)}
              </span>
            </div>
          ))}
          {filteredEvents.length === 0 && (
            <div className="px-2 py-1 text-[11.5px] text-[var(--text-muted)]">Quiet feed</div>
          )}
        </div>
      </div>
    </aside>
  );
}
