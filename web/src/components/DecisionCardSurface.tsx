import { cardLabel, displayCardRefs } from "../../../src/board/cardIds.ts";
import { useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowUpRight, Clock, CornerDownLeft, MessageSquareText, Paperclip } from "lucide-react";
import { Streamdown, type StreamdownProps } from "streamdown/core";
import { FleetOpenUiHost, markdownOpenUi, openUiDeclaredState } from "../../../src/ui/openIntelligentUi.tsx";
import { api } from "../api.ts";
import { submissionKey, submitOnce } from "../promptSubmissions.ts";
import { DeferringCards } from "../deferralLock.ts";
import { formEditValues, nextFormEditId, retireSupersededDrafts, unsubmittedPinsAndEdits, useComposerDraft } from "../composerDrafts.ts";
import { ReplyField, attachmentEvents } from "./Attachments.tsx";
import type { Card, CardQa, CardSnapshot, DecisionCard, VisualAnnotation } from "../types.ts";
import { cardStatus } from "../cardStatus.ts";
import { CardStatusLabel } from "./CardStatusGlyph.tsx";
import { OpenUiSurface, type OpenUiReply } from "./OpenUiSurface.tsx";
import { CardDialog, cardAction, type CardNavigation } from "./CardDialog.tsx";

interface Props {
  card: DecisionCard; onDismiss: () => void; onRefresh: () => Promise<void>;
  onSnooze: (cardId: string, durationMs: number | null, reason: string) => Promise<void>;
  onUnsnooze?: (cardId: string) => Promise<void>; onUiStateChange: (cardId: string, patch: Record<string, unknown>, promptId?: string) => Promise<Card | void>;
  navigation?: CardNavigation;
  readOnly?: boolean;
  notice?: ReactNode;
  onOpenCard?: (cardId: string) => void;
}

export const SNOOZE_PRESETS: Array<{ label: string; durationMs: () => number | null; reason: string }> = [
  { label: "In 1 hour", durationMs: () => 3600_000, reason: "Deferred 1 hour" },
  { label: "Later today (+3h)", durationMs: () => 3 * 3600_000, reason: "Deferred 3 hours" },
  { label: "Tomorrow 9am", durationMs: () => { const t = new Date(); t.setDate(t.getDate() + 1); t.setHours(9, 0, 0, 0); return Math.max(3600_000, t.getTime() - Date.now()); }, reason: "Deferred until tomorrow 9am" },
  { label: "Next week", durationMs: () => 7 * 86_400_000, reason: "Deferred 1 week" },
  { label: "Park (no timer)", durationMs: () => null, reason: "Parked indefinitely" },
];

type CardDraft = Pick<ReturnType<typeof useComposerDraft>["draft"], "saved" | "edits">;
export const cardUiState = (card: DecisionCard, draft: CardDraft): Record<string, unknown> => ({ ...(draft.saved && draft.saved.at > card.updatedAt ? draft.saved.state : card.cardUi?.uiState), ...formEditValues(draft.edits) });
export const submittedCardState = (card: DecisionCard, draft: CardDraft): Record<string, unknown> => ({ ...(card.cardUi?.openui ? openUiDeclaredState(card.cardUi.openui) : {}), ...cardUiState(card, draft) });

export const decisionDraftKey = (cardId: string, promptId?: string): `card:${string}` => `card:${cardId}:${promptId ?? ""}:decision`;

export function useDecisionDraft(key: ReturnType<typeof decisionDraftKey>, active: boolean) {
  useEffect(() => { if (active) retireSupersededDrafts(key); }, [active, key]);
  const composer = useComposerDraft(key);
  const annotations = {
    pins: composer.draft.pins ?? [],
    onChange: (pins: VisualAnnotation[]) => composer.patch(() => ({ pins: pins.length ? pins : undefined })),
  };
  return { ...composer, annotations };
}

export function DecisionCardSurface(props: Props) {
  return <CardPrompt key={decisionDraftKey(props.card.id, props.card.cardUi?.promptId)} {...props} />;
}

export function CardRefreshNotice({ retry }: { retry?: () => void }) {
  return retry ? <p role="alert">Could not refresh this card. Showing the last loaded version. <button type="button" className="cursor-pointer underline underline-offset-4" onClick={retry}>Try again</button></p>
    : <p role="status">Refreshing card...</p>;
}

const qaMarkdownComponents: StreamdownProps["components"] = {
  strong: ({ node: _node, ...props }) => <strong {...props} />,
  code: ({ node: _node, className, ...props }) => <code className={className || "fleet-inline-code"} {...props} />,
  a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noreferrer" />,
  table: ({ node: _node, children, ...props }) => <div className="fleet-table-wrap"><table {...props}>{children}</table></div>,
};

function CardQaThread({ qa }: { qa?: readonly CardQa[] }) {
  const [expanded, setExpanded] = useState(false);
  if (!qa?.length) return null;
  const hiddenCount = Math.max(0, qa.length - 2);
  const visible = hiddenCount > 0 && !expanded ? qa.slice(-2) : qa;
  return (
    <section aria-label="First Mate replies" data-card-qa className="overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-inset)]">
      <div className="flex items-center justify-between gap-2 border-b border-[var(--border-hairline)] px-3.5 py-2">
        <div className="flex items-center gap-1.5 text-[12px] font-semibold tracking-tight text-[var(--text-primary)]">
          <MessageSquareText aria-hidden="true" className="size-3.5 shrink-0 text-[var(--inbox-accent)]" />
          <span>{qa.length === 1 ? "First Mate replied" : `First Mate replies (${qa.length})`}</span>
        </div>
        {hiddenCount > 0 && (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="cursor-pointer rounded-md px-1.5 py-0.5 text-[11.5px] font-medium text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            {expanded ? "Hide earlier" : `Show ${hiddenCount} earlier`}
          </button>
        )}
      </div>
      <div className="divide-y divide-[var(--border-hairline)]">
        {visible.map((item) => (
          <div key={item.id} className="px-3.5 py-3">
            {item.question && (
              <div className="mb-2 border-l-2 border-[var(--border-strong)] pl-2.5">
                <div className="text-[11px] font-medium text-[var(--text-muted)]">You asked</div>
                <p className="m-0 mt-0.5 whitespace-pre-wrap text-[13px] leading-[1.45] text-[var(--text-secondary)] [overflow-wrap:anywhere]">{displayCardRefs(item.question)}</p>
              </div>
            )}
            <div className="min-w-0 text-[var(--text-primary)]">
              <Streamdown className="fleet-prose fleet-qa-prose" components={qaMarkdownComponents} controls={false} linkSafety={{ enabled: false }}>{displayCardRefs(item.answer)}</Streamdown>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

const isCaptainHeld = (card: DecisionCard) => card.state === "held" && card.holder === "captain";

function CardPrompt({ card, onDismiss, onRefresh, onSnooze, onUnsnooze, onUiStateChange, navigation, onOpenCard, readOnly, notice }: Props) {
  const promptId = card.cardUi?.promptId, draftKey = decisionDraftKey(card.id, promptId), headingId = useId(), snoozeId = useId();
  const held = !readOnly && isCaptainHeld(card), snoozed = cardStatus(card) === "snoozed";
  const composer = useDecisionDraft(draftKey, held), { draft } = composer;
  const deferring = useContext(DeferringCards).has(card.id);
  const [busy, setBusy] = useState(false), [error, setError] = useState<string>();
  const dismiss = useRef<(() => void) | undefined>(onDismiss);
  useLayoutEffect(() => {
    dismiss.current = onDismiss;
    return () => { dismiss.current = undefined; };
  }, [onDismiss]);
  const canReply = held && !card.cardUi?.browserHandoff;
  const hasReply = Boolean(draft.text.trim() || draft.files?.length);
  const program = card.cardUi?.openui;
  const loadReview = Boolean(!isCaptainHeld(card) && program && promptId);
  const [review, setReview] = useState<Awaited<ReturnType<typeof api.getCardReview>> | null>();
  useEffect(() => {
    if (!loadReview) return;
    const request = new AbortController();
    void api.getCardReview(card.id, request.signal).then(
      (result) => { if (!request.signal.aborted) setReview(result); },
      () => { if (!request.signal.aborted) setReview(null); },
    );
    return () => request.abort();
  }, [loadReview, card.id, program]);
  const matchingReview = review && review.promptId === promptId && review.openui === program;
  const answer = matchingReview ? review.submittedState : undefined;
  const reviewStatus = held ? undefined : !loadReview ? "Read only" : review === undefined ? "Loading saved answer..." : !matchingReview ? "Saved answer unavailable" : answer ? "Already answered" : "Read only";
  const uiState = held ? cardUiState(card, draft) : answer ?? card.cardUi?.uiState;
  const edit = (patch: Record<string, unknown>) => {
    if (!held) return;
    const id = nextFormEditId();
    composer.patch((d) => ({ edits: { ...d.edits, ...Object.fromEntries(Object.entries(patch).map(([key, value]) => [key, { value, id }])) } }));
    void composer.enqueue(() => onUiStateChange(card.id, patch, promptId)).then((saved) => composer.patch((d) => {
      const remaining = Object.fromEntries(Object.entries(d.edits ?? {}).filter(([key, e]) => !(key in patch) || e.id !== id));
      return { edits: Object.keys(remaining).length ? remaining : undefined, ...(saved?.cardUi && saved.cardUi.promptId === promptId && saved.updatedAt >= (d.saved?.at ?? 0) ? { saved: { state: saved.cardUi.uiState, at: saved.updatedAt } } : {}) };
    }), () => {});
  };
  const defer = async (preset?: typeof SNOOZE_PRESETS[number]) => {
    setError(undefined);
    try {
      if (preset) await onSnooze(card.id, preset.durationMs(), preset.reason);
      else await onUnsnooze?.(card.id);
      dismiss.current?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update this card.");
    }
  };
  const send = async ({ message, context, annotations, uiState: submitted = {} }: Pick<OpenUiReply, "message" | "annotations"> & Partial<Pick<OpenUiReply, "context" | "uiState">>, iterate = false) => {
    const current = composer.getSnapshot();
    if (!held) throw new Error("This decision prompt is no longer active. Reload the card.");
    if (current.uploading) throw new Error("Wait for the current send or upload to finish.");
    setBusy(true); setError(undefined);
    try {
      const payload = { promptId, mode: iterate ? "iterate" as const : "resolve" as const, reply: [message.trim(), current.text.trim()].filter(Boolean).join("\n"), context, uiState: { ...formEditValues(current.edits), ...submitted }, annotations, attachments: current.files?.map((file) => file.id) };
      const result = await submitOnce(draftKey, submissionKey({ ...payload, annotations: annotations ?? [], attachments: payload.attachments ?? [] }), (clientId) => api.resolveCard(card.id, { ...payload, clientId }));
      const submittedFiles = new Set(current.files?.map((file) => file.id));
      composer.patch((d) => ({ text: d.text === current.text ? "" : d.text, files: d.files?.filter((file) => !submittedFiles.has(file.id)), ...unsubmittedPinsAndEdits(d, current) }));
      if (iterate || result?.outcome === "decision") dismiss.current?.();
      await onRefresh();
    } finally { setBusy(false); }
  };
  const qa = card.cardUi?.qa;
  const response = card.cardUi?.openui ?? markdownOpenUi(card.cardUi?.summary || card.body);
  const frame = (body: ReactNode, annotate: ReactNode) => {
    const header = <>
      <CardHeading card={card} headingId={headingId} />
      {annotate}
      {onOpenCard && <button type="button" className={cardAction} aria-label="Inspect" title="Inspect" onClick={() => { onDismiss(); onOpenCard(card.id); }}>
        <span className="hidden sm:inline">Inspect</span><ArrowUpRight className="size-4" />
      </button>}
    </>;
    const content = readOnly && isCaptainHeld(card) ? <fieldset disabled className="contents">{body}</fieldset> : body;
    return <CardDialog title={displayCardRefs(card.title)} header={header} navigation={navigation} onClose={onDismiss}>{notice}<CardQaThread qa={qa} />{content}</CardDialog>;
  };
  if (card.cardUi?.browserHandoff) return frame(<p className="whitespace-pre-wrap text-sm text-[var(--text-primary)]">{card.body}</p>, null);
  return <FleetOpenUiHost.Provider value={held && promptId ? {
    saveSecret: card.cardUi?.secretSaved ? undefined : async (scope, name, value) => {
      await api.saveCardSecret(card.id, promptId, scope, name, value);
      dismiss.current?.();
      await onRefresh();
    },
    secretLink: (scope, name) => api.cardSecretLink(card.id, promptId, scope, name),
  } : {}}>
    <OpenUiSurface reviewStatus={reviewStatus} response={response} uiState={uiState} onStateChange={edit} managedState
      pins={readOnly ? undefined : composer.annotations}
      frame={frame} onReply={canReply ? send : undefined} footer={(pins, snapshot) => <>
        {canReply && <>
          {error && <p role="alert" className="text-xs text-[var(--danger)]">{error}</p>}
          <form {...attachmentEvents(composer.upload)} onSubmit={(e) => { e.preventDefault(); if (hasReply || pins.length) void send({ message: "", annotations: pins, uiState: snapshot() }, pins.length > 0).catch((err: unknown) => setError(err instanceof Error ? err.message : "Could not send reply.")); }} className="fleet-field-shell flex min-w-0 items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2">
            <ReplyField composer={composer} label="Decision reply" placeholder={pins.length ? "Optional note with your annotations..." : "Reply to First Mate..."} />
            <button type="submit" disabled={busy || !!draft.uploading || (!hasReply && pins.length === 0)} className="fleet-press inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs hover:bg-[var(--bg-hover)] disabled:opacity-40">Send <CornerDownLeft className="size-3" /></button>
          </form>
        </>}
        {card.attachments.length > 0 && <div className="flex flex-wrap gap-2" aria-label="Evidence">{card.attachments.map((att) => <a key={att.id} href={att.url} target="_blank" rel="noopener noreferrer" className="inline-flex max-w-full items-center gap-1 rounded-lg border border-[var(--border-subtle)] px-2 py-1.5 text-xs"><Paperclip className="size-3 shrink-0" /><span className="truncate">{att.name}</span></a>)}</div>}
        {held && <div className="flex justify-end">
          <button type="button" disabled={busy || deferring} popoverTarget={snoozed ? undefined : snoozeId} onClick={snoozed ? () => void defer() : undefined}
            className="fleet-press inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] px-3 py-2 text-xs hover:bg-[var(--bg-hover)]">
            <Clock className="size-4" />{snoozed ? "Bring back now" : "Not now"}
          </button>
          <div id={snoozeId} popover="auto" className="m-auto max-h-[90dvh] w-56 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5 text-[var(--text-primary)] shadow-lg supports-[bottom:anchor(top)]:inset-auto supports-[bottom:anchor(top)]:right-[anchor(right)] supports-[bottom:anchor(top)]:bottom-[anchor(top)] supports-[bottom:anchor(top)]:mb-2">
            <p className="px-2 py-1 text-xs text-[var(--text-muted)]">Keeps the card held; wakes no agent.</p>
            {SNOOZE_PRESETS.map((preset) => <button key={preset.label} type="button" disabled={deferring} popoverTarget={snoozeId} popoverTargetAction="hide" onClick={() => void defer(preset)} className="w-full cursor-pointer rounded-md px-2 py-2 text-left text-sm hover:bg-[var(--bg-hover)]">{preset.label}</button>)}
          </div>
        </div>}
      </>} />
  </FleetOpenUiHost.Provider>;
}

export function CardHeading({ card, headingId, preview }: { card: CardSnapshot; headingId: string; preview?: boolean }) {
  const pr = card.prUrl && <a href={card.prUrl} target="_blank" rel="noopener noreferrer" className="inline-flex shrink-0 items-center gap-0.5 rounded-full border border-[var(--border-subtle)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]">PR <ArrowUpRight className="size-3" /></a>;
  return <div className={preview ? "" : "contents sm:block sm:min-w-0 sm:flex-1"}>
    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-[var(--text-muted)] sm:gap-x-2 max-sm:[&>span]:text-[11px]">
      <span className="font-mono">{cardLabel(card.id)}</span>
      <CardStatusLabel card={card} pill />
      {preview && pr}
    </div>
    <div className={`flex min-w-0 items-center gap-2 ${preview ? "mt-2" : "max-sm:order-last max-sm:w-full sm:mt-1"}`}>
      <h3 id={headingId} className="line-clamp-2 text-[15px] font-semibold leading-snug tracking-tight text-[var(--text-primary)] [overflow-wrap:anywhere]">{displayCardRefs(card.title)}</h3>
      {!preview && pr}
    </div>
  </div>;
}
