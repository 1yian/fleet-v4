import { useComposerDraft } from "../composerDrafts.ts";
import { ReplyField, attachmentEvents } from "./Attachments.tsx";
import { useId, useState } from "react";
import { ArrowUpRight, Clock, CornerDownLeft, GitBranch, Paperclip } from "lucide-react";
import type { CaptainAnswer, Card } from "../types.ts";
import { cardStatus } from "../cardStatus.ts";
import { CardStatusLabel } from "./CardStatusGlyph.tsx";
import { GenerativeUI } from "./GenerativeUI.tsx";
import { usePresence } from "./ui.tsx";

interface Props {
  card: Card;
  compact?: boolean;
  resolved?: boolean;
  onResolve: (cardId: string, payload: CaptainAnswer) => Promise<void>;
  onSnooze: (cardId: string, durationMs: number | null, reason: string) => Promise<void>;
  onUnsnooze?: (cardId: string) => Promise<void>;
  onUiStateChange: (cardId: string, patch: Record<string, unknown>) => Promise<void>;
  onOpenCard?: (cardId: string) => void;
}

const getTomorrow9amMs = () => {
  const now = new Date();
  const target = new Date(now);
  target.setDate(now.getDate() + 1);
  target.setHours(9, 0, 0, 0);
  return Math.max(3600_000, target.getTime() - now.getTime());
};

const SNOOZE_PRESETS: Array<{ label: string; durationMs: () => number | null; reason: string }> = [
  { label: "In 1 hour", durationMs: () => 3600_000, reason: "Deferred 1 hour" },
  { label: "Later today (+3h)", durationMs: () => 3 * 3600_000, reason: "Deferred 3 hours" },
  { label: "Tomorrow 9am", durationMs: getTomorrow9amMs, reason: "Deferred until tomorrow 9am" },
  { label: "Next week", durationMs: () => 7 * 86_400_000, reason: "Deferred 1 week" },
  { label: "Park (no timer)", durationMs: () => null, reason: "Parked indefinitely" },
];

export function DecisionCardSurface({ card, compact, resolved, onResolve, onSnooze, onUnsnooze, onUiStateChange, onOpenCard }: Props) {
  const headingId = useId();
  const composer = useComposerDraft(`card:${card.id}`);
  const {draft, setDraft:setReply} = composer;
  const reply = draft.text;
  const hasReply = !!reply.trim() || !!draft.files?.length;
  const [busy, setBusy] = useState(false);
  const [showSnooze, setShowSnooze] = useState(false);
  const [localUiState, setLocalUiState] = useState<Record<string, unknown>>(card.cardUi?.uiState ?? {});
  const snoozePresence = usePresence(showSnooze, 150);

  const isCaptainHeld = !resolved && card.state === "held" && card.holder === "captain";
  const isSnoozed = cardStatus(card) === "snoozed";
  const actions = card.cardUi?.actions ?? [];
  const mergeApproval = !!card.cardUi?.mergeApprovalHead;
  const deferMerge = mergeApproval ? actions.find((action) => action.id === "not-now") : undefined;
  const pullUrl = mergeApproval ? card.verify?.pull?.url ?? card.prUrl : undefined;
  const githubApproval = card.verify?.pull?.hold?.kind === "approval" ? card.verify.pull.url : undefined;

  const handleAction = async (actionId?: string) => {
    if (busy || (!compact && draft.uploading)) return;
    setBusy(true);
    try {
      await onResolve(card.id, { promptId: card.cardUi?.promptId, actionId, attachments: compact ? undefined : draft.files?.map(f => f.id), reply: compact ? undefined : reply.trim() || undefined, uiState: localUiState });
      if (!compact) setReply("",draft,{files:[]});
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
    <article aria-labelledby={headingId} className="fleet-msg-enter rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] overflow-visible transition-colors">
      <div className="flex items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-3.5 bg-[var(--bg-elevated)]/60 rounded-t-2xl">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="font-mono text-[12px] text-[var(--text-muted)]">{card.id}</span>
            {resolved ? <span className="rounded-full bg-[var(--bg-hover)] px-2 py-0.5 text-[12px] font-medium text-[var(--text-secondary)]">Resolved</span> : <CardStatusLabel card={card} pill />}
            {card.branchName && (
              <span className="inline-flex items-center gap-1 font-mono text-[12px] text-[var(--text-muted)]">
                <GitBranch className="h-3.5 w-3.5" /> {card.branchName}
              </span>
            )}
          </div>
          <h3 id={headingId} className="mt-1.5 wrap-anywhere text-[15.5px] font-semibold text-[var(--text-primary)] tracking-tight">{card.title}</h3>
        </div>
        {onOpenCard && (
          <button type="button" onClick={() => onOpenCard(card.id)} className="fleet-press inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[12.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] shrink-0 cursor-pointer">
            Inspect <ArrowUpRight className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      <div className="p-5 space-y-4">
        <p className="text-[14.5px] text-[var(--text-primary)] whitespace-pre-wrap leading-relaxed">{(githubApproval && card.verify?.landingMessage) || card.cardUi?.summary || card.body}</p>
        {pullUrl && !githubApproval && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px]">
            <a href={pullUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-[var(--text-primary)] underline underline-offset-2">View GitHub PR <ArrowUpRight className="h-3.5 w-3.5" /></a>
            {card.verify?.pull && <span className="text-[var(--text-secondary)]">GitHub CI: {card.verify.pull.ci}</span>}
          </div>
        )}

        {!githubApproval && (card.cardUi?.recommendation || card.cardUi?.consequences) && (
          <dl className="grid grid-cols-1 gap-x-6 gap-y-3 border-l-2 border-[var(--border-strong)] pl-3 sm:grid-cols-2">
            {card.cardUi.recommendation && (
              <div>
                <dt className="text-[13px] font-medium text-[var(--text-primary)]">Recommendation</dt>
                <dd className="mt-1 text-[14px] text-[var(--text-secondary)]">{card.cardUi.recommendation}</dd>
              </div>
            )}
            {card.cardUi.consequences && (
              <div>
                <dt className="text-[13px] font-medium text-[var(--text-primary)]">Consequences</dt>
                <dd className="mt-1 text-[14px] text-[var(--text-secondary)]">{card.cardUi.consequences}</dd>
              </div>
            )}
          </dl>
        )}

        {!resolved && !githubApproval && (card.cardUi?.spec || card.cardUi?.html) && (
          <GenerativeUI
            spec={card.cardUi.spec}
            html={card.cardUi.html}
            uiState={localUiState}
            onStateChange={(patch) => {
              setLocalUiState((prev) => ({ ...prev, ...patch }));
              void onUiStateChange(card.id, patch);
            }}
          />
        )}

        {card.attachments.length > 0 && (
          <div className="space-y-1.5">
            <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-muted)]"><Paperclip className="h-3 w-3" /> Evidence ({card.attachments.length})</div>
            <div className="flex flex-wrap gap-2">
              {card.attachments.map((att) => (
                <a key={att.id} href={att.url} target="_blank" rel="noreferrer" className="fleet-press inline-flex items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] hover:border-[var(--border-strong)]">
                  {att.mimeType.startsWith("image/") && <img src={att.url} alt={att.name} className="h-7 w-10 rounded object-cover" />}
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
                {githubApproval ? <a href={githubApproval} target="_blank" rel="noreferrer" className="fleet-press inline-flex items-center gap-1 rounded-lg bg-[var(--accent-bg)] px-3.5 py-2 text-[13.5px] font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-hover)]">Review on GitHub <ArrowUpRight className="h-3.5 w-3.5" /></a> : (actions.length ? actions : [
                  { id: "approve", label: "Approve", style: "primary" as const, isDefault: true },
                  { id: "decline", label: "Decline", style: "danger" as const, declines: true },
                ]).filter((action) => action !== deferMerge).map((action) => (
                  <button
                    key={action.id}
                    type="button"
                    disabled={busy}
                    onClick={() => void handleAction(action.id)}
                    className={`fleet-press min-h-[44px] sm:min-h-0 rounded-lg px-3.5 py-2 text-[13.5px] font-medium disabled:opacity-50 cursor-pointer ${
                      action.isDefault || action.style === "primary"
                        ? "bg-[var(--accent-bg)] text-[var(--accent-fg)] hover:bg-[var(--accent-hover)]"
                        : action.style === "danger" || action.declines
                          ? "border border-[var(--border-strong)] text-[var(--danger)] hover:bg-[var(--danger-soft)]"
                          : "border border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                    }`}
                  >
                    {action.label}{!mergeApproval && "effect" in action && action.effect === "merge" && !action.declines ? " (verify & land)" : ""}
                  </button>
                ))}
              </div>
              <div className="relative">
                <button
                  type="button"
                  disabled={busy}
                  aria-expanded={isSnoozed ? undefined : showSnooze}
                  onClick={() => (isSnoozed && onUnsnooze ? void onUnsnooze(card.id) : setShowSnooze((v) => !v))}
                  className="fleet-press inline-flex min-h-[44px] sm:min-h-0 items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] px-3 py-2 text-[13px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  <Clock className="h-4 w-4" />
                  {isSnoozed && onUnsnooze ? "Bring back now" : deferMerge?.label ?? "Not now"}
                </button>
                {snoozePresence.mounted && (
                  <div data-state={snoozePresence.state} className="fleet-popover absolute right-0 bottom-11 z-30 w-56 rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5" style={{ boxShadow: "var(--shadow-popover)" }}>
                    <div className="px-2.5 py-1.5 text-[11.5px] text-[var(--text-muted)]">Deferral only - keeps card held, wakes no agent</div>
                    {SNOOZE_PRESETS.map((p) => (
                      <button key={p.label} type="button" onClick={() => void handleSnoozePick(p.durationMs(), p.reason)} className="fleet-press w-full rounded-lg px-2.5 py-2 text-left text-[13.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer">
                        {p.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
            {!compact && !githubApproval && (
              <form {...attachmentEvents(composer.upload)}
                onSubmit={(e) => {
                  e.preventDefault();
                  if (hasReply) void handleAction();
                }}
                className="fleet-field-shell flex items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 py-2 focus-within:border-[var(--border-strong)] transition-colors"
              >
                <ReplyField composer={composer} label="Decision reply" placeholder="Or reply with direction (wakes worker or Mate)..."/>
                <button type="submit" disabled={busy || !!draft.uploading || !hasReply} className="fleet-press inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[12.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40 cursor-pointer">
                  Send <CornerDownLeft className="h-3.5 w-3.5" />
                </button>
              </form>
            )}
          </div>
        )}
      </div>
    </article>
  );
}
