import { useContext, useEffect, useId, useRef, useState } from "react";
import { ArrowUpRight, CheckSquare, Clock, CornerDownLeft, Expand, ExternalLink, GitBranch, KeyRound, Lock, Paperclip, Send } from "lucide-react";
import { api } from "../api.ts";
import { DeferringCards } from "../deferralLock.ts";
import { useComposerDraft } from "../composerDrafts.ts";
import { ReplyField, attachmentEvents } from "./Attachments.tsx";
import type { CanvasAnnotation, CaptainAnswer, Card } from "../types.ts";
import { cardStatus } from "../cardStatus.ts";
import { CardStatusLabel } from "./CardStatusGlyph.tsx";
import { GenerativeUI } from "./GenerativeUI.tsx";
import {
  AnnotateToggle,
  AnnotationsTray,
  DomAnnotationOverlay,
  PinComposer,
  useDomAnnotator,
  type PendingPin,
} from "./annotationSurface.tsx";
import { usePresence } from "./ui.tsx";

interface Props {
  card: Card; compact?: boolean; embedded?: boolean; resolved?: boolean; onResolve: (cardId: string, payload: CaptainAnswer) => Promise<void>;
  onSnooze: (cardId: string, durationMs: number | null, reason: string) => Promise<void>;
  onUnsnooze?: (cardId: string) => Promise<void>; onUiStateChange: (cardId: string, patch: Record<string, unknown>) => Promise<void>;
  onOpenCard?: (cardId: string) => void;
  hidden?: boolean;
  deferBusy?: boolean;
  onFeedbackPendingChange?: (pending: boolean) => void;
}

export const SNOOZE_PRESETS: Array<{ label: string; durationMs: () => number | null; reason: string }> = [
  { label: "In 1 hour", durationMs: () => 3600_000, reason: "Deferred 1 hour" },
  { label: "Later today (+3h)", durationMs: () => 3 * 3600_000, reason: "Deferred 3 hours" },
  { label: "Tomorrow 9am", durationMs: () => { const t = new Date(); t.setDate(t.getDate() + 1); t.setHours(9, 0, 0, 0); return Math.max(3600_000, t.getTime() - Date.now()); }, reason: "Deferred until tomorrow 9am" },
  { label: "Next week", durationMs: () => 7 * 86_400_000, reason: "Deferred 1 week" },
  { label: "Park (no timer)", durationMs: () => null, reason: "Parked indefinitely" },
];

export function DecisionCardSurface({ card, compact, embedded, resolved, onResolve, onSnooze, onUnsnooze, onUiStateChange, onOpenCard, hidden, deferBusy, onFeedbackPendingChange }: Props) {
  const headingId = useId(), secretInputId = useId(), composer = useComposerDraft(`card:${card.id}`), { draft, setDraft: setReply } = composer, reply = draft.text, hasReply = !!reply.trim() || !!draft.files?.length;
  const deferring = useContext(DeferringCards).has(card.id);
  const [busy, setBusy] = useState(false), [showSnooze, setShowSnooze] = useState(false);
  const [secretValue, setSecretValue] = useState(""), [secretError, setSecretError] = useState<string | null>(null);
  const [localUiState, setLocalUiState] = useState<Record<string, unknown>>(card.cardUi?.uiState ?? {});
  const [annotations, setAnnotations] = useState<CanvasAnnotation[]>([]);
  const [pendingPin, setPendingPin] = useState<PendingPin | null>(null);
  const [pinDraft, setPinDraft] = useState("");
  const [focusedPinId, setFocusedPinId] = useState<string | null>(null);
  const [annotating, setAnnotating] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [selectedVersion, setSelectedVersion] = useState<number | undefined>(card.cardUi?.canvas?.version);
  const bodyRef = useRef<HTMLDivElement>(null);
  const selectVisualPin = useRef<(pin: CanvasAnnotation) => void>(null);
  const snoozePresence = usePresence(showSnooze, 150);

  useEffect(() => { if (card.cardUi?.canvas?.version) setSelectedVersion(card.cardUi.canvas.version); }, [card.cardUi?.canvas?.version]);

  const isCaptainHeld = !resolved && card.state === "held" && card.holder === "captain", isSnoozed = cardStatus(card) === "snoozed";
  useEffect(() => { if (hidden || isSnoozed) setShowSnooze(false); }, [hidden, isSnoozed]);
  const actions = card.cardUi?.actions ?? [];
  const todo = card.cardUi?.todo;
  const secretRequest = todo?.secretRequest;
  const secretLink = todo?.secretLink;
  const todoSteps = todo?.steps ?? [];
  const pullUrl = card.prUrl ?? undefined;
  const targetMateLabel = card.mate === "firstmate" ? "First Mate" : card.mate;
  const hasVisual = Boolean(card.cardUi?.openui || card.cardUi?.canvas);
  const showVisual = !resolved && hasVisual;
  const revisions = card.cardUi?.canvas?.revisions ?? [];
  const activeVersion = selectedVersion ?? card.cardUi?.canvas?.version ?? 1;
  const annotateActive = isCaptainHeld && (!showVisual || annotating);
  const handleAnnotateChange = (next: boolean) => {
    setAnnotating(next);
    if (!next) {
      setPendingPin(null);
      setPinDraft("");
    }
  };

  const domAnnotator = useDomAnnotator({
    rootRef: bodyRef,
    enabled: annotateActive && !expanded && !hidden,
    defaultSource: "card",
    onPinRequest: (pin) => { setPendingPin(pin); setPinDraft(""); },
  });

  const feedbackPending = annotations.length > 0 || !!pendingPin;
  useEffect(() => { onFeedbackPendingChange?.(feedbackPending); }, [feedbackPending, onFeedbackPendingChange]);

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

  const handleAction = async (actionId?: string, override?: { annotations?: CanvasAnnotation[]; reply?: string; uiState?: Record<string, unknown> }) => {
    if (busy || (!compact && draft.uploading)) return;
    setBusy(true);
    try {
      const pins = override?.annotations ?? annotations;
      await onResolve(card.id, {
        promptId: card.cardUi?.promptId,
        actionId,
        mode: "resolve",
        attachments: compact ? undefined : draft.files?.map((f) => f.id),
        reply: override?.reply ?? (compact ? undefined : reply.trim() || undefined),
        uiState: override?.uiState ?? localUiState,
        ...(pins.length ? { annotations: pins } : {}),
      });
      setAnnotations([]);
      setPendingPin(null);
      setPinDraft("");
      if (!compact && !override) setReply("", draft, { files: [] });
    } finally { setBusy(false); }
  };
  const handleSaveSecret = async () => {
    const promptId = card.cardUi?.promptId;
    if (busy || !secretRequest || !secretValue || !promptId) return;
    setBusy(true);
    setSecretError(null);
    try {
      await api.saveCardSecret(card.id, promptId, secretValue);
      setSecretValue("");
    } catch (err) {
      setSecretError(err instanceof Error ? err.message : "Could not save secret. Try again.");
    } finally { setBusy(false); }
  };

  const handleSnoozePick = async (durationMs: number | null, reason: string) => { setShowSnooze(false); setBusy(true); try { await onSnooze(card.id, durationMs, reason); } finally { setBusy(false); } };

  const defaultActions = actions.length || todo
    ? actions
    : [{ id: "approve", label: "Approve", style: "primary" as const, isDefault: true, declines: false, effect: "approve" as const }, { id: "decline", label: "Decline", style: "danger" as const, isDefault: false, declines: true, effect: "decline" as const }];

  const summaryText = todo ? card.cardUi?.summary?.trim() : (card.cardUi?.summary || card.body);

  const metaBadges = (
    <div className="flex items-center gap-2 flex-wrap">
      <span className="font-mono text-[12px] text-[var(--text-muted)]">{card.id}</span>
      {!embedded && (resolved ? <span className="rounded-full bg-[var(--bg-hover)] px-2 py-0.5 text-[12px] font-medium text-[var(--text-secondary)]">Resolved</span> : <CardStatusLabel card={card} pill />)}
      {todo && (
        <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11.5px] font-medium text-[var(--text-secondary)]">
          <CheckSquare className="h-3 w-3 text-[var(--text-muted)]" /> To-do
        </span>
      )}
      {card.branchName && <span className="inline-flex items-center gap-1 font-mono text-[12px] text-[var(--text-muted)]"><GitBranch className="h-3.5 w-3.5" /> {card.branchName}</span>}
      {pullUrl && (
        <a href={pullUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 text-[12px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] underline underline-offset-2">
          GitHub PR <ArrowUpRight className="h-3 w-3" />
        </a>
      )}
    </div>
  );

  const toolbar = (
    <div className="flex flex-wrap items-center gap-1 sm:gap-1.5 min-w-0 max-w-full">
      {showVisual && revisions.length > 0 && (
        <div className="inline-flex items-center gap-1 mr-0.5">
          {revisions.map((r) => (
            <button key={r.version} type="button" onClick={() => setSelectedVersion(r.version)} className={`rounded px-1.5 py-0.5 text-[11px] font-mono cursor-pointer ${activeVersion === r.version ? "bg-[var(--brand-soft)] text-[var(--brand)] font-semibold" : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"}`}>
              v{r.version}
            </button>
          ))}
        </div>
      )}
      {showVisual && isCaptainHeld && (
        <AnnotateToggle enabled={annotating} onChange={handleAnnotateChange} />
      )}
      {showVisual && (
        <button type="button" onClick={() => setExpanded(true)} className="fleet-press inline-flex items-center gap-1 rounded-lg px-2 sm:px-2.5 py-1.5 text-[12.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer">
          <Expand className="h-3.5 w-3.5" /> Expand
        </button>
      )}
      {onOpenCard && (
        <button type="button" onClick={() => onOpenCard(card.id)} className="fleet-press inline-flex items-center gap-1 rounded-lg px-2 sm:px-2.5 py-1.5 text-[12.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer">
          Inspect <ArrowUpRight className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );

  const Container = embedded ? "div" : "article";

  return (
    <Container
      aria-labelledby={embedded ? undefined : headingId}
      className={embedded ? "mt-4 pt-3.5 border-t border-[var(--border-subtle)] space-y-4 overflow-visible" : "fleet-msg-enter rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] overflow-visible transition-colors"}
    >
      {embedded ? (
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
          {metaBadges}
          {toolbar}
        </div>
      ) : (
        <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2.5 border-b border-[var(--border-subtle)] px-5 py-3.5 bg-[var(--bg-elevated)]/60 rounded-t-2xl">
          <div className="min-w-0 flex-1 basis-[220px]">
            {metaBadges}
            <h3 id={headingId} className="mt-1.5 wrap-anywhere text-[15.5px] font-semibold text-[var(--text-primary)] tracking-tight">{card.title}</h3>
          </div>
          {toolbar}
        </div>
      )}

      <div className={embedded ? "space-y-4" : "p-5 space-y-4"}>
        <div ref={bodyRef} {...domAnnotator.handlers} className="relative space-y-4">
          {showVisual ? (
            <GenerativeUI
              frameless
              selectPinRef={selectVisualPin}
              openui={card.cardUi?.openui}
              canvas={card.cardUi?.canvas}
              uiState={localUiState}
              onStateChange={(patch) => { setLocalUiState((p) => ({ ...p, ...patch })); void onUiStateChange(card.id, patch); }}
              annotations={annotations}
              onAnnotationsChange={setAnnotations}
              annotatable={isCaptainHeld}
              annotateMode={annotating}
              onAnnotateModeChange={handleAnnotateChange}
              expanded={expanded}
              hidden={hidden}
              onExpandedChange={setExpanded}
              selectedVersion={activeVersion}
              onSelectVersion={setSelectedVersion}
              onPinRequest={(pin) => { setPendingPin(pin); setPinDraft(""); }}
              focusedPinId={focusedPinId}
              onFocusPin={setFocusedPinId}
              targetMateLabel={targetMateLabel}
              title={card.title}
              actions={actions}
              onSendAnnotations={isCaptainHeld ? async (payload) => handleAction(undefined, payload) : undefined}
              onApproveAction={isCaptainHeld ? async (actionId, payload) => handleAction(actionId, payload) : undefined}
            />
          ) : (
            <>
              {summaryText && <p className="text-[14.5px] text-[var(--text-primary)] whitespace-pre-wrap leading-relaxed">{summaryText}</p>}
            </>
          )}

          {todoSteps.length > 0 && (
            <ol data-section="Steps" className="list-none p-0 space-y-2.5">
              {todoSteps.map((step, idx) => (
                <li key={idx} className="flex items-start gap-2.5">
                  <span aria-hidden="true" className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-[var(--border-strong)] bg-[var(--bg-elevated)] font-mono text-[11px] font-medium text-[var(--text-secondary)] tabular-nums">
                    {idx + 1}
                  </span>
                  <span className="min-w-0 text-[14px] leading-relaxed text-[var(--text-primary)] [overflow-wrap:anywhere]">{step}</span>
                </li>
              ))}
            </ol>
          )}

          {!isCaptainHeld && secretRequest && (
            <div className="inline-flex flex-wrap items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-elevated)]/50 px-3 py-1.5 text-[12px] text-[var(--text-muted)]">
              <Lock className="h-3.5 w-3.5 shrink-0" />
              <span>Secret target:</span>
              <code className="fleet-inline-code text-[11px]">{secretRequest.scope}/{secretRequest.name}</code>
            </div>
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

          {annotateActive && !expanded && (
            <DomAnnotationOverlay
              rootRef={bodyRef}
              hoverBox={domAnnotator.hoverBox}
              pins={annotations}
              focusedPinId={focusedPinId}
              onFocusPin={setFocusedPinId}
            />
          )}
        </div>

        {annotateActive && pendingPin && !expanded && !hidden && (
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
            onFocusPin={(p) => {
              if (selectVisualPin.current) selectVisualPin.current(p);
              else setFocusedPinId(p.id);
            }}
            onRemovePin={(id) => setAnnotations((prev) => prev.filter((p) => p.id !== id))}
            onClearAll={() => setAnnotations([])}
          />
        )}

        {isCaptainHeld && secretLink && (
          <form
            data-fleet-no-annotate
            method="POST"
            action={`/api/cards/${encodeURIComponent(card.id)}/open-link?prompt=${encodeURIComponent(card.cardUi?.promptId ?? "")}`}
            target="_blank"
            rel="noopener"
            className="flex flex-wrap items-center gap-2.5"
          >
            <button
              type="submit"
              className="fleet-press inline-flex min-h-[44px] sm:min-h-0 max-w-full items-center justify-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3.5 py-2 text-[13.5px] leading-snug font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              <ExternalLink className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
              <span>Open link</span>
            </button>
            <span className="text-[12px] text-[var(--text-muted)] [overflow-wrap:anywhere]">
              Opens secret <code className="fleet-inline-code text-[11px]">{secretLink.scope}/{secretLink.name}</code> in a new tab on click
            </span>
          </form>
        )}

        {isCaptainHeld && secretRequest && (
          <form
            data-fleet-no-annotate
            onSubmit={(e) => { e.preventDefault(); void handleSaveSecret(); }}
            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/65 p-3.5 space-y-2.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
              <label htmlFor={secretInputId} className="inline-flex items-center gap-1.5 text-[13px] font-medium text-[var(--text-primary)]">
                <KeyRound className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
                <span>Secret value</span>
              </label>
              <div className="inline-flex flex-wrap items-center gap-1.5 text-[11.5px] text-[var(--text-muted)]">
                <span className="rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-secondary)]">
                  scope: {secretRequest.scope}
                </span>
                <code className="fleet-inline-code text-[11px]">{secretRequest.name}</code>
              </div>
            </div>
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
              <input
                id={secretInputId}
                type="password"
                autoComplete="new-password"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                disabled={busy}
                value={secretValue}
                onChange={(e) => { setSecretValue(e.target.value); if (secretError) setSecretError(null); }}
                placeholder="Paste secret value..."
                className="min-h-[44px] sm:min-h-0 flex-1 min-w-0 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-[13.5px] text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--brand)]"
              />
              <button
                type="submit"
                disabled={busy || !secretValue}
                className="fleet-press inline-flex min-h-[44px] sm:min-h-0 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-transparent bg-[var(--accent-bg)] px-4 py-2 text-[13.5px] font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] disabled:opacity-45 cursor-pointer"
              >
                <Lock className="h-3.5 w-3.5 shrink-0" />
                <span>{busy ? "Saving..." : "Save secret"}</span>
              </button>
            </div>
            {secretError && <p role="alert" className="text-[12.5px] text-[var(--danger)] m-0">{secretError}</p>}
            <p className="text-[12px] text-[var(--text-muted)] m-0">
              Write-only: saves straight to Fleet secrets. Never stored in chat, card history, or agent transcripts.
            </p>
          </form>
        )}

        {isCaptainHeld && (
          <div className="pt-3 border-t border-[var(--border-subtle)] space-y-3">
            <div className="flex items-center justify-between gap-2.5 flex-wrap">
              <div className="flex items-stretch gap-2 flex-wrap min-w-0 max-w-full">
                {annotations.length > 0 && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleAction()}
                    className="fleet-press inline-flex min-h-[44px] sm:min-h-0 max-w-full items-center justify-center gap-1.5 rounded-lg border border-transparent bg-[var(--accent-bg)] px-3.5 py-2 text-center text-[13.5px] leading-snug font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] disabled:opacity-50 cursor-pointer"
                  >
                    <Send className="h-3.5 w-3.5 shrink-0" />
                    <span>Send {annotations.length} annotation{annotations.length === 1 ? "" : "s"}</span>
                  </button>
                )}
                {defaultActions.map((action) => {
                  const isPrimary = annotations.length === 0 && (action.isDefault || action.style === "primary");
                  return (
                    <button
                      key={`${action.id}:${isPrimary ? "primary" : "secondary"}`}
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
                {annotateActive && annotations.length === 0 && !secretRequest && <span className="hidden md:inline text-[11.5px] text-[var(--text-muted)]">Click anything or highlight text to annotate</span>}
                <div className="relative">
                  <button type="button" disabled={busy || deferBusy || deferring} aria-expanded={isSnoozed ? undefined : showSnooze} onClick={() => (isSnoozed && onUnsnooze ? void onUnsnooze(card.id) : setShowSnooze((v) => !v))} className="fleet-press inline-flex min-h-[44px] sm:min-h-0 items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] px-3 py-2 text-[13px] leading-snug text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"><Clock className="h-4 w-4 shrink-0" />{isSnoozed && onUnsnooze ? "Bring back now" : "Not now"}</button>
                  {snoozePresence.mounted && (
                    <div data-state={snoozePresence.state} inert={!showSnooze} className="fleet-popover absolute right-0 bottom-11 z-30 w-56 rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5" style={{ boxShadow: "var(--shadow-popover)" }}>
                      <div className="px-2.5 py-1.5 text-[11.5px] text-[var(--text-muted)]">Deferral only - keeps card held, wakes no agent</div>
                      {SNOOZE_PRESETS.map((p) => <button key={p.label} type="button" disabled={deferring} onClick={() => void handleSnoozePick(p.durationMs(), p.reason)} className="fleet-press w-full rounded-lg px-2.5 py-2 text-left text-[13.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer">{p.label}</button>)}
                    </div>
                  )}
                </div>
              </div>
            </div>
            {!compact && (
              <form {...attachmentEvents(composer.upload)} onSubmit={(e) => { e.preventDefault(); if (hasReply || annotations.length > 0) void handleAction(); }} className="fleet-field-shell flex items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 py-2 focus-within:border-[var(--border-strong)] transition-colors">
                <ReplyField composer={composer} label="Decision reply" placeholder={annotations.length > 0 ? `Optional overall note (sent with your ${annotations.length} annotation${annotations.length === 1 ? "" : "s"})...` : secretRequest ? "Need help or link expired? Reply to First Mate (do not paste secrets here)..." : "Or reply with direction (wakes worker or Mate)..."} />
                <button type="submit" disabled={busy || !!draft.uploading || (!hasReply && annotations.length === 0)} className="fleet-press inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[12.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40 cursor-pointer">Send <CornerDownLeft className="h-3.5 w-3.5" /></button>
              </form>
            )}
          </div>
        )}
      </div>
    </Container>
  );
}
