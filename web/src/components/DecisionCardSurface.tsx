import { decisionActions } from "../../../src/board/decisionActions.ts";
import { useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, CheckSquare, Clock, Compass, CornerDownLeft, Expand, ExternalLink, GitBranch, KeyRound, Lock, Paperclip } from "lucide-react";
import { api } from "../api.ts";
import { DeferringCards } from "../deferralLock.ts";
import { formEditValues, nextFormEditId, retireSupersededDrafts, useComposerDraft } from "../composerDrafts.ts";
import { ReplyField, attachmentEvents } from "./Attachments.tsx";
import type { CaptainAnswer, Card } from "../types.ts";
import { cardStatus } from "../cardStatus.ts";
import { CardStatusLabel } from "./CardStatusGlyph.tsx";
import { DecisionButtons, RevisionButtons, Visuals } from "./GenerativeUI.tsx";
import { AnnotateToggle, AnnotationsTray, useDomAnnotator, usePinComposer, useReview } from "./annotationSurface.tsx";
import { usePresence } from "./ui.tsx";

interface Props {
  card: Card; embedded?: boolean; resolved?: boolean; onResolve: (cardId: string, payload: CaptainAnswer) => Promise<void>;
  onSnooze: (cardId: string, durationMs: number | null, reason: string) => Promise<void>;
  onUnsnooze?: (cardId: string) => Promise<void>; onUiStateChange: (cardId: string, patch: Record<string, unknown>, promptId?: string) => Promise<Card | void>;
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

export const decisionDraftKey = (cardId: string, promptId?: string): `card:${string}` => `card:${cardId}:${promptId ?? ""}:decision`;

export function DecisionCardSurface(props: Props) {
  const [expanded, setExpanded] = useState(false);
  return <DecisionPrompt key={decisionDraftKey(props.card.id, props.card.cardUi?.promptId)} {...props} viewer={{ expanded, setExpanded }} />;
}

function DecisionPrompt({ card, embedded, resolved, onResolve, onSnooze, onUnsnooze, onUiStateChange, onOpenCard, hidden, deferBusy, onFeedbackPendingChange, viewer }: Props & { viewer: { expanded: boolean; setExpanded: (expanded: boolean) => void } }) {
  const activePrompt = useRef(false);
  useLayoutEffect(() => { activePrompt.current = true; return () => { activePrompt.current = false; }; }, []);
  const headingId = useId(), secretInputId = useId(), composer = useComposerDraft(decisionDraftKey(card.id, card.cardUi?.promptId)), { draft } = composer, reply = draft.text, hasReply = !!reply.trim() || !!draft.files?.length;
  const deferring = useContext(DeferringCards).has(card.id);
  const [busy, setBusy] = useState(false), [showSnooze, setShowSnooze] = useState(false);
  const [secretValue, setSecretValue] = useState(""), [secretError, setSecretError] = useState<string | null>(null);
  const formEdits = useMemo(() => formEditValues(draft.edits), [draft.edits]);
  const formState = useMemo(() => ({
    ...(draft.saved && draft.saved.at > card.updatedAt ? draft.saved.state : card.cardUi?.uiState),
    ...formEdits,
  }), [card.cardUi?.uiState, card.updatedAt, draft.saved, formEdits]);
  const editForm = (patch: Record<string, unknown>) => {
    if (viewingHistory) return;
    const id = nextFormEditId();
    composer.patch((d) => ({ edits: { ...d.edits, ...Object.fromEntries(Object.entries(patch).map(([key, value]) => [key, { value, id }])) } }));
    void composer.enqueue(() => onUiStateChange(card.id, patch, isCaptainHeld ? card.cardUi?.promptId : undefined)).then((saved) => composer.patch((d) => {
      const outstanding = Object.fromEntries(Object.entries(d.edits ?? {}).filter(([key, edit]) => !(key in patch) || edit.id !== id));
      return {
        edits: Object.keys(outstanding).length ? outstanding : undefined,
        ...(saved?.cardUi && saved.cardUi.promptId === card.cardUi?.promptId && saved.updatedAt >= (d.saved?.at ?? 0) ? { saved: { state: saved.cardUi.uiState, at: saved.updatedAt } } : {}),
      };
    }), () => {});
  };
  const review = useReview(card.cardUi?.canvas, { pins: draft.pins ?? [], onChange: (next) => composer.patch(() => ({ pins: next.length ? next : undefined })), version: draft.version, onVersionChange: (version) => composer.patch(() => ({ version: version === card.cardUi?.canvas?.version ? undefined : version })), viewer });
  const { pins: annotations, annotateMode, setAnnotateMode, expanded, setExpanded } = review;
  const { composer: pinComposer, requestPin, cancelPin } = usePinComposer(review);
  const snoozePresence = usePresence(showSnooze, 150);

  const isCaptainHeld = !resolved && card.state === "held" && card.holder === "captain", isSnoozed = cardStatus(card) === "snoozed";
  const draftKey = decisionDraftKey(card.id, card.cardUi?.promptId);
  useEffect(() => { if (isCaptainHeld) retireSupersededDrafts(draftKey); }, [isCaptainHeld, draftKey]);
  useEffect(() => { if (hidden || isSnoozed) setShowSnooze(false); }, [hidden, isSnoozed]);
  const actions = decisionActions(card.cardUi);
  const todo = card.cardUi?.todo;
  const secretRequest = todo?.secretRequest;
  const secretLink = todo?.secretLink;
  const todoSteps = todo?.steps ?? [];
  const pullUrl = card.prUrl ?? undefined;
  const isWorkerVisual = card.cardUi?.visualAuthor === "worker" && Boolean(card.project) && (card.attempts > 0 || Boolean(card.conversationId));
  const targetMateLabel = isWorkerVisual ? "worker" : "First Mate";
  const hasVisual = Boolean(card.cardUi?.openui || card.cardUi?.canvas);
  const isPlanCard = card.attempts === 0 && !card.branchName && hasVisual && !todo;
  const showVisual = !resolved && hasVisual;
  const annotateActive = isCaptainHeld && (!showVisual || annotateMode);
  const latestVersion = card.cardUi?.canvas?.version;
  const viewingHistory = isCaptainHeld && latestVersion !== undefined && review.activeVersion !== latestVersion;
  const handleAnnotateChange = (next: boolean) => {
    setAnnotateMode(next);
    if (!next) cancelPin();
  };
  const domAnnotator = useDomAnnotator(review, annotateActive && !expanded && !hidden, "card", requestPin);
  const feedbackPending = annotations.length > 0 || !!pinComposer;
  useEffect(() => { onFeedbackPendingChange?.(feedbackPending); }, [feedbackPending, onFeedbackPendingChange]);

  const [submitError, setSubmitError] = useState<string | null>(null);
  const [iterateNotice, setIterateNotice] = useState<string | null>(null);
  useEffect(() => { if (annotations.length > 0) setIterateNotice(null); }, [annotations.length]);
  const handleAction = async (actionId?: string) => {
    if (busy || viewingHistory || draft.uploading) return;
    setBusy(true);
    setSubmitError(null);
    setIterateNotice(null);
    const mode = !actionId && annotations.length > 0 ? "iterate" : "resolve";
    try {
      await onResolve(card.id, {
        promptId: card.cardUi?.promptId,
        actionId,
        mode,
        attachments: draft.files?.map((f) => f.id),
        reply: reply.trim() || undefined,
        uiState: formEdits,
        ...(annotations.length ? { annotations } : {}),
      });
      cancelPin();
      composer.patch(() => ({ text: "", files: [], pins: undefined }));
      if (mode === "iterate") {
        if (activePrompt.current) setIterateNotice(`Sent to ${targetMateLabel} - revising in place...`);
      } else if (activePrompt.current) {
        setExpanded(false);
      }
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : "Could not send the decision. Reload the card and try again.");
    } finally { setBusy(false); }
  };
  const handleSaveSecret = async () => {
    const promptId = card.cardUi?.promptId;
    if (busy || viewingHistory || !secretRequest || !secretValue || !promptId) return;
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
      {isPlanCard && (
        <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11.5px] font-medium text-[var(--text-secondary)]">
          <Compass className="h-3 w-3 text-[var(--text-muted)]" /> Plan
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
      {showVisual && review.revisions.length > 0 && (
        <div className="inline-flex items-center gap-1 mr-0.5"><RevisionButtons review={review} /></div>
      )}
      {showVisual && isCaptainHeld && (
        <AnnotateToggle enabled={annotateMode} onChange={handleAnnotateChange} />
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
        <div {...domAnnotator.bindings} className="relative space-y-4">
          {showVisual ? (
            <Visuals
              review={review}
              openui={card.cardUi?.openui}
              canvas={card.cardUi?.canvas}
              uiState={formState}
              reply={reply}
              onReplyChange={(next) => composer.setDraft(next)}
              onStateChange={editForm}
              hidden={hidden}
              targetMateLabel={targetMateLabel}
              title={card.title}
              decision={{
                actions: decisionActions(card.cardUi, true), locked: viewingHistory, error: submitError, onPinRequest: requestPin, onAnnotateModeChange: handleAnnotateChange,
                onResolve: isCaptainHeld ? handleAction : undefined,
              }}
            />
          ) : summaryText && <p className="text-[14.5px] text-[var(--text-primary)] whitespace-pre-wrap leading-relaxed">{summaryText}</p>}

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

          {annotateActive && !expanded && domAnnotator.overlay}
        </div>

        {annotateActive && !expanded && !hidden && pinComposer}
        {isCaptainHeld && !expanded && <AnnotationsTray review={review} />}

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
                disabled={busy || viewingHistory || !secretValue}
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
            {submitError && <p role="alert" className="text-[12.5px] text-[var(--danger)] m-0">{submitError}</p>}
            {iterateNotice && <p role="status" className="text-[12.5px] text-[var(--ok)] m-0">{iterateNotice}</p>}
            <div className="flex items-center justify-between gap-2.5 flex-wrap">
              <div className="flex items-stretch gap-2 flex-wrap min-w-0 max-w-full">
                <DecisionButtons actions={actions} busy={busy || viewingHistory} count={annotations.length} iterateTargetLabel={targetMateLabel} onAction={handleAction} />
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
            <form {...attachmentEvents(composer.upload)} onSubmit={(e) => { e.preventDefault(); if (hasReply || annotations.length > 0) void handleAction(); }} className="fleet-field-shell flex items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 py-2 focus-within:border-[var(--border-strong)] transition-colors">
              <ReplyField composer={composer} label="Decision reply" placeholder={annotations.length > 0 ? `Optional overall note (sent with your ${annotations.length} annotation${annotations.length === 1 ? "" : "s"})...` : secretRequest ? "Need help or link expired? Reply to First Mate (do not paste secrets here)..." : "Send your decision to First Mate..."} />
              <button type="submit" disabled={busy || viewingHistory || !!draft.uploading || (!hasReply && annotations.length === 0)} className="fleet-press inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[12.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40 cursor-pointer">Send <CornerDownLeft className="h-3.5 w-3.5" /></button>
            </form>
          </div>
        )}
      </div>
    </Container>
  );
}
