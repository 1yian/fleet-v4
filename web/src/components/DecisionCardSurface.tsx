import { useEffect, useId, useRef, useState } from "react";
import { ArrowUpRight, Clock, CornerDownLeft, Expand, GitBranch, Paperclip, RefreshCw, Send } from "lucide-react";
import { useComposerDraft } from "../composerDrafts.ts";
import { ReplyField, attachmentEvents } from "./Attachments.tsx";
import type { CanvasAnnotation, CaptainAnswer, Card } from "../types.ts";
import { cardStatus } from "../cardStatus.ts";
import { CardStatusLabel } from "./CardStatusGlyph.tsx";
import { GenerativeUI } from "./GenerativeUI.tsx";
import {
  AnnotationsTray,
  DomAnnotationOverlay,
  PinComposer,
  useDomAnnotator,
  type PendingPin,
} from "./annotationSurface.tsx";
import { usePresence } from "./ui.tsx";

interface Props {
  card: Card; compact?: boolean; resolved?: boolean; onResolve: (cardId: string, payload: CaptainAnswer) => Promise<void>;
  onSnooze: (cardId: string, durationMs: number | null, reason: string) => Promise<void>;
  onUnsnooze?: (cardId: string) => Promise<void>; onUiStateChange: (cardId: string, patch: Record<string, unknown>) => Promise<void>;
  onOpenCard?: (cardId: string) => void;
}

const SNOOZE_PRESETS: Array<{ label: string; durationMs: () => number | null; reason: string }> = [
  { label: "In 1 hour", durationMs: () => 3600_000, reason: "Deferred 1 hour" },
  { label: "Later today (+3h)", durationMs: () => 3 * 3600_000, reason: "Deferred 3 hours" },
  { label: "Tomorrow 9am", durationMs: () => { const t = new Date(); t.setDate(t.getDate() + 1); t.setHours(9, 0, 0, 0); return Math.max(3600_000, t.getTime() - Date.now()); }, reason: "Deferred until tomorrow 9am" },
  { label: "Next week", durationMs: () => 7 * 86_400_000, reason: "Deferred 1 week" },
  { label: "Park (no timer)", durationMs: () => null, reason: "Parked indefinitely" },
];

export function DecisionCardSurface({ card, compact, resolved, onResolve, onSnooze, onUnsnooze, onUiStateChange, onOpenCard }: Props) {
  const headingId = useId(), composer = useComposerDraft(`card:${card.id}`), { draft, setDraft: setReply } = composer, reply = draft.text, hasReply = !!reply.trim() || !!draft.files?.length;
  const [busy, setBusy] = useState(false), [showSnooze, setShowSnooze] = useState(false);
  const [localUiState, setLocalUiState] = useState<Record<string, unknown>>(card.cardUi?.uiState ?? {});
  const [annotations, setAnnotations] = useState<CanvasAnnotation[]>([]);
  const [pendingPin, setPendingPin] = useState<PendingPin | null>(null);
  const [pinDraft, setPinDraft] = useState("");
  const [focusedPinId, setFocusedPinId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [selectedVersion, setSelectedVersion] = useState<number | undefined>(card.cardUi?.canvas?.version);
  const [iterateNotice, setIterateNotice] = useState<string | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const snoozePresence = usePresence(showSnooze, 150);

  useEffect(() => { if (card.cardUi?.canvas?.version) setSelectedVersion(card.cardUi.canvas.version); }, [card.cardUi?.canvas?.version]);

  const isCaptainHeld = !resolved && card.state === "held" && card.holder === "captain", isSnoozed = cardStatus(card) === "snoozed";
  const actions = card.cardUi?.actions ?? [];
  const pullUrl = card.prUrl ?? undefined;
  const targetMateLabel = card.mate === "firstmate" ? "First Mate" : card.mate;
  const hasVisual = Boolean(card.cardUi?.openui || card.cardUi?.canvas);
  const showVisual = !resolved && hasVisual;
  const revisions = card.cardUi?.canvas?.revisions ?? [];
  const activeVersion = selectedVersion ?? card.cardUi?.canvas?.version ?? 1;

  const domAnnotator = useDomAnnotator({
    rootRef: bodyRef,
    enabled: isCaptainHeld && !expanded,
    defaultSource: "card",
    onPinRequest: (pin) => { setPendingPin(pin); setPinDraft(""); setIterateNotice(null); },
  });

  const commitPin = () => {
    const comment = pinDraft.trim();
    if (!pendingPin || !comment) return;
    const next: CanvasAnnotation = {
      id: `pin-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      source: pendingPin.source,
      ...(pendingPin.version ? { version: pendingPin.version } : {}),
      targetLabel: pendingPin.targetLabel,
      ...(pendingPin.selector ? { selector: pendingPin.selector } : {}),
      ...(pendingPin.quote ? { quote: pendingPin.quote } : {}),
      comment,
    };
    setAnnotations((prev) => [...prev, next]);
    setPendingPin(null);
    setPinDraft("");
    setFocusedPinId(next.id);
  };

  const handleAction = async (actionId?: string, override?: { annotations?: CanvasAnnotation[]; reply?: string; uiState?: Record<string, unknown>; mode?: "iterate" | "resolve" }) => {
    if (busy || (!compact && draft.uploading)) return;
    setBusy(true);
    setIterateNotice(null);
    try {
      const pins = override?.annotations ?? annotations;
      const mode = override?.mode ?? "resolve";
      await onResolve(card.id, {
        promptId: card.cardUi?.promptId,
        actionId,
        mode,
        attachments: compact ? undefined : draft.files?.map((f) => f.id),
        reply: override?.reply ?? (compact ? undefined : reply.trim() || undefined),
        uiState: override?.uiState ?? localUiState,
        ...(pins.length ? { annotations: pins } : {}),
      });
      setAnnotations([]);
      setPendingPin(null);
      setPinDraft("");
      if (!compact && !override) setReply("", draft, { files: [] });
      if (mode === "iterate") setIterateNotice(`Sent feedback to ${targetMateLabel} - waiting for revision.`);
    } finally { setBusy(false); }
  };
  const handleSnoozePick = async (durationMs: number | null, reason: string) => { setShowSnooze(false); setBusy(true); try { await onSnooze(card.id, durationMs, reason); } finally { setBusy(false); } };

  const defaultActions = actions.length
    ? actions
    : [{ id: "approve", label: "Approve", style: "primary" as const, isDefault: true, declines: false, effect: "approve" as const }, { id: "decline", label: "Decline", style: "danger" as const, isDefault: false, declines: true, effect: "decline" as const }];

  return (
    <article aria-labelledby={headingId} className="fleet-msg-enter rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] overflow-visible transition-colors">
      <div className="flex items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-3.5 bg-[var(--bg-elevated)]/60 rounded-t-2xl">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="font-mono text-[12px] text-[var(--text-muted)]">{card.id}</span>
            {resolved ? <span className="rounded-full bg-[var(--bg-hover)] px-2 py-0.5 text-[12px] font-medium text-[var(--text-secondary)]">Resolved</span> : <CardStatusLabel card={card} pill />}
            {card.branchName && <span className="inline-flex items-center gap-1 font-mono text-[12px] text-[var(--text-muted)]"><GitBranch className="h-3.5 w-3.5" /> {card.branchName}</span>}
            {pullUrl && (
              <a href={pullUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 text-[12px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] underline underline-offset-2">
                GitHub PR <ArrowUpRight className="h-3 w-3" />
              </a>
            )}
          </div>
          <h3 id={headingId} className="mt-1.5 wrap-anywhere text-[15.5px] font-semibold text-[var(--text-primary)] tracking-tight">{card.title}</h3>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {showVisual && revisions.length > 0 && (
            <div className="inline-flex items-center gap-1 mr-0.5">
              {revisions.map((r) => (
                <button key={r.version} type="button" onClick={() => setSelectedVersion(r.version)} className={`rounded px-1.5 py-0.5 text-[11px] font-mono cursor-pointer ${activeVersion === r.version ? "bg-[var(--brand-soft)] text-[var(--brand)] font-semibold" : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"}`}>
                  v{r.version}
                </button>
              ))}
            </div>
          )}
          {showVisual && (
            <button type="button" onClick={() => setExpanded(true)} className="fleet-press inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[12.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer">
              <Expand className="h-3.5 w-3.5" /> Expand
            </button>
          )}
          {onOpenCard && (
            <button type="button" onClick={() => onOpenCard(card.id)} className="fleet-press inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[12.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer">
              Inspect <ArrowUpRight className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      <div className="p-5 space-y-4">
        <div ref={bodyRef} {...domAnnotator.handlers} className="relative space-y-4">
          {showVisual ? (
            <GenerativeUI
              frameless
              openui={card.cardUi?.openui}
              canvas={card.cardUi?.canvas}
              uiState={localUiState}
              onStateChange={(patch) => { setLocalUiState((p) => ({ ...p, ...patch })); void onUiStateChange(card.id, patch); }}
              annotations={annotations}
              onAnnotationsChange={setAnnotations}
              annotatable={isCaptainHeld}
              expanded={expanded}
              onExpandedChange={setExpanded}
              selectedVersion={activeVersion}
              onSelectVersion={setSelectedVersion}
              onPinRequest={(pin) => { setPendingPin(pin); setPinDraft(""); setIterateNotice(null); }}
              focusedPinId={focusedPinId}
              onFocusPin={setFocusedPinId}
              targetMateLabel={targetMateLabel}
              title={card.title}
              actions={actions}
              onSendAnnotations={isCaptainHeld ? async (payload) => handleAction(undefined, { ...payload, mode: "resolve" }) : undefined}
              onIterate={isCaptainHeld ? async (payload) => handleAction(undefined, { ...payload, mode: "iterate" }) : undefined}
              onApproveAction={isCaptainHeld ? async (actionId, payload) => handleAction(actionId, { ...payload, mode: "resolve" }) : undefined}
            />
          ) : (
            <p className="text-[14.5px] text-[var(--text-primary)] whitespace-pre-wrap leading-relaxed">{card.cardUi?.summary || card.body}</p>
          )}

          {!showVisual && (card.cardUi?.recommendation || card.cardUi?.consequences) && (
            <dl data-section="Recommendation & Consequences" className="grid grid-cols-1 gap-x-6 gap-y-2.5 border-l-2 border-[var(--border-strong)] pl-3 sm:grid-cols-2">
              {card.cardUi.recommendation && <div><dt className="text-[12px] font-medium text-[var(--text-muted)]">Recommendation</dt><dd className="mt-0.5 text-[13.5px] text-[var(--text-secondary)]">{card.cardUi.recommendation}</dd></div>}
              {card.cardUi.consequences && <div><dt className="text-[12px] font-medium text-[var(--text-muted)]">Consequences</dt><dd className="mt-0.5 text-[13.5px] text-[var(--text-secondary)]">{card.cardUi.consequences}</dd></div>}
            </dl>
          )}

          {card.attachments.length > 0 && (
            <div data-section="Evidence" className="space-y-1.5">
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-muted)]"><Paperclip className="h-3 w-3" /> Evidence ({card.attachments.length})</div>
              <div className="flex flex-wrap gap-2">
                {card.attachments.map((att) => <a key={att.id} href={att.url} target="_blank" rel="noreferrer" className="fleet-press inline-flex items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] hover:border-[var(--border-strong)]">{att.mimeType.startsWith("image/") && <img src={att.url} alt={att.name} className="h-7 w-10 rounded object-cover" />}<span className="font-mono text-[11px]">{att.name}</span></a>)}
              </div>
            </div>
          )}

          {isCaptainHeld && !expanded && (
            <DomAnnotationOverlay
              rootRef={bodyRef}
              hoverBox={domAnnotator.hoverBox}
              pins={annotations}
              focusedPinId={focusedPinId}
              onFocusPin={setFocusedPinId}
            />
          )}
        </div>

        {isCaptainHeld && pendingPin && !expanded && (
          <PinComposer
            pendingPin={pendingPin}
            pinNumber={annotations.length + 1}
            draft={pinDraft}
            onDraftChange={setPinDraft}
            onCommit={commitPin}
            onCancel={() => { setPendingPin(null); setPinDraft(""); }}
          />
        )}

        {isCaptainHeld && !expanded && (
          <AnnotationsTray
            pins={annotations}
            focusedPinId={focusedPinId}
            onFocusPin={(p) => setFocusedPinId(p.id)}
            onRemovePin={(id) => setAnnotations((prev) => prev.filter((p) => p.id !== id))}
            onClearAll={() => setAnnotations([])}
          />
        )}

        {iterateNotice && <div role="status" className="text-[12.5px] text-[var(--ok)]">{iterateNotice}</div>}

        {isCaptainHeld && (
          <div className="pt-3 border-t border-[var(--border-subtle)] space-y-3">
            <div className="flex items-center justify-between gap-2.5 flex-wrap">
              <div className="flex items-stretch gap-2 flex-wrap min-w-0 max-w-full">
                {annotations.length > 0 && (
                  <>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleAction(undefined, { mode: "resolve" })}
                      className="fleet-press inline-flex min-h-[44px] sm:min-h-0 max-w-full items-center justify-center gap-1.5 rounded-lg border border-transparent bg-[var(--accent-bg)] px-3.5 py-2 text-center text-[13.5px] leading-snug font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] disabled:opacity-50 cursor-pointer"
                    >
                      <Send className="h-3.5 w-3.5 shrink-0" />
                      <span>Send {annotations.length} annotation{annotations.length === 1 ? "" : "s"}</span>
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleAction(undefined, { mode: "iterate" })}
                      className="fleet-press inline-flex min-h-[44px] sm:min-h-0 max-w-full items-center justify-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-center text-[13px] leading-snug font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50 cursor-pointer"
                    >
                      <RefreshCw className="h-3.5 w-3.5 shrink-0" />
                      <span>Revise in place</span>
                    </button>
                  </>
                )}
                {defaultActions.map((action) => {
                  const isPrimary = annotations.length === 0 && (action.isDefault || action.style === "primary");
                  return (
                    <button
                      key={action.id}
                      type="button"
                      disabled={busy}
                      onClick={() => void handleAction(action.id)}
                      className={`fleet-press inline-flex min-h-[44px] sm:min-h-0 max-w-full items-center justify-center gap-1.5 rounded-lg border px-3.5 py-2 text-center text-[13.5px] leading-snug font-medium [overflow-wrap:anywhere] disabled:opacity-50 cursor-pointer ${isPrimary ? "border-transparent bg-[var(--accent-bg)] text-[var(--accent-fg)] hover:bg-[var(--accent-hover)]" : action.style === "danger" || action.declines ? "border-[var(--border-strong)] text-[var(--danger)] hover:bg-[var(--danger-soft)]" : "border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"}`}
                    >
                      <span className="min-w-0">{action.label}</span>
                      {annotations.length > 0 && <span className="shrink-0 whitespace-nowrap rounded-full bg-[var(--brand-soft)] px-1.5 py-0.5 text-[11px] leading-none font-semibold text-[var(--brand)] tabular-nums">+{annotations.length}</span>}
                    </button>
                  );
                })}
              </div>
              <div className="flex items-center gap-3 ml-auto">
                {annotations.length === 0 && <span className="hidden md:inline text-[11.5px] text-[var(--text-muted)]">Click anything or highlight text to annotate</span>}
                <div className="relative">
                  <button type="button" disabled={busy} aria-expanded={isSnoozed ? undefined : showSnooze} onClick={() => (isSnoozed && onUnsnooze ? void onUnsnooze(card.id) : setShowSnooze((v) => !v))} className="fleet-press inline-flex min-h-[44px] sm:min-h-0 items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] px-3 py-2 text-[13px] leading-snug text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"><Clock className="h-4 w-4 shrink-0" />{isSnoozed && onUnsnooze ? "Bring back now" : "Not now"}</button>
                  {snoozePresence.mounted && (
                    <div data-state={snoozePresence.state} className="fleet-popover absolute right-0 bottom-11 z-30 w-56 rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5" style={{ boxShadow: "var(--shadow-popover)" }}>
                      <div className="px-2.5 py-1.5 text-[11.5px] text-[var(--text-muted)]">Deferral only - keeps card held, wakes no agent</div>
                      {SNOOZE_PRESETS.map((p) => <button key={p.label} type="button" onClick={() => void handleSnoozePick(p.durationMs(), p.reason)} className="fleet-press w-full rounded-lg px-2.5 py-2 text-left text-[13.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer">{p.label}</button>)}
                    </div>
                  )}
                </div>
              </div>
            </div>
            {!compact && (
              <form {...attachmentEvents(composer.upload)} onSubmit={(e) => { e.preventDefault(); if (hasReply || annotations.length > 0) void handleAction(); }} className="fleet-field-shell flex items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 py-2 focus-within:border-[var(--border-strong)] transition-colors">
                <ReplyField composer={composer} label="Decision reply" placeholder={annotations.length > 0 ? `Optional overall note (sent with your ${annotations.length} annotation${annotations.length === 1 ? "" : "s"})...` : "Or reply with direction (wakes worker or Mate)..."} />
                <button type="submit" disabled={busy || !!draft.uploading || (!hasReply && annotations.length === 0)} className="fleet-press inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[12.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40 cursor-pointer">Send <CornerDownLeft className="h-3.5 w-3.5" /></button>
              </form>
            )}
          </div>
        )}
      </div>
    </article>
  );
}
