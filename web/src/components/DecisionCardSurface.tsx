import { useState } from "react";
import { ArrowUpRight, Clock, CornerDownLeft, GitBranch, Paperclip, Sparkles } from "lucide-react";
import type { CaptainAnswer, Card } from "../types.ts";
import { GenerativeUI } from "./GenerativeUI.tsx";
import { usePresence } from "./ui.tsx";

interface Props {
  card: Card;
  compact?: boolean;
  onResolve: (cardId: string, payload: CaptainAnswer) => Promise<void>;
  onSnooze: (cardId: string, durationMs: number | null, reason: string) => Promise<void>;
  onUnsnooze?: (cardId: string) => Promise<void>;
  onUiStateChange: (cardId: string, patch: Record<string, unknown>) => Promise<void>;
  onOpenCard?: (cardId: string) => void;
}

function getTomorrow9amMs(): number {
  const now = new Date();
  const target = new Date(now);
  target.setDate(now.getDate() + 1);
  target.setHours(9, 0, 0, 0);
  return Math.max(60 * 60 * 1000, target.getTime() - now.getTime());
}

const SNOOZE_PRESETS: Array<{ label: string; durationMs: () => number | null; reason: string }> = [
  { label: "In 1 hour", durationMs: () => 60 * 60 * 1000, reason: "Deferred 1 hour" },
  { label: "Later today (+3h)", durationMs: () => 3 * 60 * 60 * 1000, reason: "Deferred 3 hours" },
  { label: "Tomorrow 9am", durationMs: getTomorrow9amMs, reason: "Deferred until tomorrow 9am" },
  { label: "Next week", durationMs: () => 7 * 24 * 60 * 60 * 1000, reason: "Deferred 1 week" },
  { label: "Park (no timer)", durationMs: () => null, reason: "Parked indefinitely" },
];

export function DecisionCardSurface({
  card,
  compact,
  onResolve,
  onSnooze,
  onUnsnooze,
  onUiStateChange,
  onOpenCard,
}: Props) {
  const [reply, setReply] = useState("");
  const [busy, setBusy] = useState(false);
  const [showSnooze, setShowSnooze] = useState(false);
  const [localUiState, setLocalUiState] = useState<Record<string, unknown>>(card.cardUi?.uiState ?? {});
  const snoozePresence = usePresence(showSnooze, 150);

  const isCaptainHeld = card.state === "held" && card.holder === "captain";
  const isSnoozed = isCaptainHeld && card.snoozeUntil !== null && card.snoozeUntil > Date.now();
  const actions = card.cardUi?.actions ?? [];

  const handleAction = async (actionId?: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await onResolve(card.id, {
        promptId: card.cardUi?.promptId,
        actionId,
        reply: reply.trim() || undefined,
        uiState: localUiState,
      });
      setReply("");
    } finally {
      setBusy(false);
    }
  };

  const handleSnoozePick = async (durationMs: number | null, reason: string) => {
    setShowSnooze(false);
    setBusy(true);
    try {
      await onSnooze(card.id, durationMs, reason);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fleet-msg-enter rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] overflow-visible transition-colors">
      <div className="flex items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-3.5 bg-[var(--bg-elevated)]/60 rounded-t-2xl">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="font-mono text-[12px] text-[var(--text-muted)]">{card.id}</span>
            <span
              className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[12px] font-medium ${
                isSnoozed
                  ? "bg-zinc-500/15 text-zinc-400"
                  : isCaptainHeld
                    ? "bg-[var(--warn-soft)] text-[var(--warn)]"
                    : card.state === "done"
                      ? "bg-[var(--ok-soft)] text-[var(--ok)]"
                      : card.state === "running"
                        ? "bg-[var(--ok-soft)] text-[var(--ok)]"
                        : "bg-zinc-500/15 text-zinc-400"
              }`}
            >
              {isSnoozed ? "Snoozed" : isCaptainHeld ? "Needs you" : card.state}
            </span>
            {card.branchName && (
              <span className="inline-flex items-center gap-1 font-mono text-[12px] text-[var(--text-muted)]">
                <GitBranch className="h-3.5 w-3.5" />
                {card.branchName}
              </span>
            )}
          </div>
          <h3 className="mt-1.5 text-[15.5px] font-semibold text-[var(--text-primary)] tracking-tight">{card.title}</h3>
        </div>
        {onOpenCard && (
          <button
            type="button"
            onClick={() => onOpenCard(card.id)}
            className="fleet-press inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[12.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] shrink-0 cursor-pointer"
          >
            Inspect
            <ArrowUpRight className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      <div className="p-5 space-y-4">
        <p className="text-[14.5px] text-[var(--text-primary)] whitespace-pre-wrap leading-relaxed">
          {card.cardUi?.summary || card.body}
        </p>

        {(card.cardUi?.recommendation || card.cardUi?.consequences) && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {card.cardUi.recommendation && (
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 py-2.5">
                <div className="flex items-center gap-1.5 text-[12px] font-medium text-[var(--ok)]">
                  <Sparkles className="h-3.5 w-3.5" />
                  Recommendation
                </div>
                <div className="mt-1 text-[13.5px] text-[var(--text-secondary)]">{card.cardUi.recommendation}</div>
              </div>
            )}
            {card.cardUi.consequences && (
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 py-2.5">
                <div className="text-[12px] font-medium text-[var(--text-muted)]">Consequences</div>
                <div className="mt-1 text-[13.5px] text-[var(--text-secondary)]">{card.cardUi.consequences}</div>
              </div>
            )}
          </div>
        )}

        {(card.cardUi?.spec || card.cardUi?.html) && (
          <GenerativeUI
            spec={card.cardUi.spec}
            html={card.cardUi.html}
            uiState={localUiState}
            onStateChange={(patch) => {
              const next = { ...localUiState, ...patch };
              setLocalUiState(next);
              void onUiStateChange(card.id, patch);
            }}
          />
        )}

        {card.attachments.length > 0 && (
          <div className="space-y-1.5">
            <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-muted)]">
              <Paperclip className="h-3 w-3" />
              Evidence ({card.attachments.length})
            </div>
            <div className="flex flex-wrap gap-2">
              {card.attachments.map((att) => (
                <a
                  key={att.id}
                  href={att.url}
                  target="_blank"
                  rel="noreferrer"
                  className="fleet-press inline-flex items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] hover:border-[var(--border-strong)]"
                >
                  {att.mimeType.startsWith("image/") && (
                    <img src={att.url} alt={att.name} className="h-7 w-10 rounded object-cover" />
                  )}
                  <span className="font-mono text-[11px]">{att.name}</span>
                </a>
              ))}
            </div>
          </div>
        )}

        {isCaptainHeld && (
          <div className="pt-3 border-t border-[var(--border-subtle)] space-y-3">
            <div className="flex items-center justify-between gap-2.5 flex-wrap">
              <div className="flex items-center gap-2 flex-wrap">
                {actions.map((action) => (
                  <button
                    key={action.id}
                    type="button"
                    disabled={busy}
                    onClick={() => void handleAction(action.id)}
                    className={`fleet-press rounded-lg px-3.5 py-2 text-[13.5px] font-medium disabled:opacity-50 cursor-pointer ${
                      action.isDefault || action.style === "primary"
                        ? "bg-[var(--accent-bg)] text-[var(--accent-fg)] hover:bg-[var(--accent-hover)]"
                        : action.style === "danger" || action.declines
                          ? "border border-rose-500/30 bg-rose-500/10 text-rose-400 hover:bg-rose-500/20"
                          : "border border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                    }`}
                  >
                    {action.label}
                    {action.effect === "merge" && !action.declines ? " (verify & land)" : ""}
                  </button>
                ))}
                {actions.length === 0 && (
                  <>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleAction("approve")}
                      className="fleet-press rounded-lg bg-[var(--accent-bg)] px-3.5 py-2 text-[13.5px] font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] disabled:opacity-50 cursor-pointer"
                    >
                      Approve
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleAction("decline")}
                      className="fleet-press rounded-lg border border-rose-500/30 bg-rose-500/10 px-3.5 py-2 text-[13.5px] font-medium text-rose-400 hover:bg-rose-500/20 disabled:opacity-50 cursor-pointer"
                    >
                      Decline
                    </button>
                  </>
                )}
              </div>

              <div className="relative">
                {isSnoozed && onUnsnooze ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void onUnsnooze(card.id)}
                    className="fleet-press inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] px-3 py-2 text-[13px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    <Clock className="h-4 w-4" />
                    Bring back now
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setShowSnooze((v) => !v)}
                    className="fleet-press inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] px-3 py-2 text-[13px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    <Clock className="h-4 w-4" />
                    Not now
                  </button>
                )}

                {snoozePresence.mounted && (
                  <div
                    data-state={snoozePresence.state}
                    className="fleet-popover absolute right-0 bottom-11 z-30 w-56 rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5"
                    style={{ boxShadow: "var(--shadow-popover)" }}
                  >
                    <div className="px-2.5 py-1.5 text-[11.5px] text-[var(--text-muted)]">
                      Deferral only - keeps card held, wakes no agent
                    </div>
                    {SNOOZE_PRESETS.map((preset) => (
                      <button
                        key={preset.label}
                        type="button"
                        onClick={() => void handleSnoozePick(preset.durationMs(), preset.reason)}
                        className="fleet-press w-full rounded-lg px-2.5 py-2 text-left text-[13.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {!compact && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (reply.trim()) void handleAction();
                }}
                className="flex items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 py-2 focus-within:border-[var(--border-strong)] transition-colors"
              >
                <input
                  value={reply}
                  onChange={(e) => setReply(e.target.value)}
                  placeholder="Or reply with direction (wakes worker or Mate)..."
                  className="w-full bg-transparent text-[13.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={busy || !reply.trim()}
                  className="fleet-press inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[12.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40 cursor-pointer"
                >
                  Send
                  <CornerDownLeft className="h-3.5 w-3.5" />
                </button>
              </form>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
