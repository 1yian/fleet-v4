import { useContext, useEffect, useId, useRef, useState } from "react";
import { ArrowUpRight, Clock, CornerDownLeft, Paperclip } from "lucide-react";
import { FleetOpenUiHost, markdownOpenUi, openUiDeclaredState } from "../../../src/ui/openIntelligentUi.tsx";
import { api, newChatClientId, UnconfirmedChatSend } from "../api.ts";
import { DeferringCards } from "../deferralLock.ts";
import { formEditValues, nextFormEditId, retireSupersededDrafts, unsubmittedPinsAndEdits, useComposerDraft } from "../composerDrafts.ts";
import { ReplyField, attachmentEvents } from "./Attachments.tsx";
import type { Card } from "../types.ts";
import { cardStatus } from "../cardStatus.ts";
import { CardStatusLabel } from "./CardStatusGlyph.tsx";
import { OpenUiSurface, type OpenUiReply } from "./OpenUiSurface.tsx";
import { usePresence } from "./ui.tsx";

interface Props {
  card: Card; embedded?: boolean; onRefresh: () => Promise<void>;
  onSnooze: (cardId: string, durationMs: number | null, reason: string) => Promise<void>;
  onUnsnooze?: (cardId: string) => Promise<void>; onUiStateChange: (cardId: string, patch: Record<string, unknown>, promptId?: string) => Promise<Card | void>;
  onExpandedResolve?: () => void;
  onOpenCard?: (cardId: string) => void;
  hidden?: boolean;
  deferBusy?: boolean;
}

export const SNOOZE_PRESETS: Array<{ label: string; durationMs: () => number | null; reason: string }> = [
  { label: "In 1 hour", durationMs: () => 3600_000, reason: "Deferred 1 hour" },
  { label: "Later today (+3h)", durationMs: () => 3 * 3600_000, reason: "Deferred 3 hours" },
  { label: "Tomorrow 9am", durationMs: () => { const t = new Date(); t.setDate(t.getDate() + 1); t.setHours(9, 0, 0, 0); return Math.max(3600_000, t.getTime() - Date.now()); }, reason: "Deferred until tomorrow 9am" },
  { label: "Next week", durationMs: () => 7 * 86_400_000, reason: "Deferred 1 week" },
  { label: "Park (no timer)", durationMs: () => null, reason: "Parked indefinitely" },
];

type CardDraft = Pick<ReturnType<typeof useComposerDraft>["draft"], "saved" | "edits">;
export const cardUiState = (card: Card, draft: CardDraft): Record<string, unknown> => ({ ...(draft.saved && draft.saved.at > card.updatedAt ? draft.saved.state : card.cardUi?.uiState), ...formEditValues(draft.edits) });
export const submittedCardState = (card: Card, draft: CardDraft): Record<string, unknown> => ({ ...(card.cardUi?.openui ? openUiDeclaredState(card.cardUi.openui) : {}), ...cardUiState(card, draft) });

export const decisionDraftKey = (cardId: string, promptId?: string): `card:${string}` => `card:${cardId}:${promptId ?? ""}:decision`;

export function DecisionCardSurface(props: Props) {
  return <CardPrompt key={decisionDraftKey(props.card.id, props.card.cardUi?.promptId)} {...props} />;
}

const isCaptainHeld = (card: Card) => card.state === "held" && card.holder === "captain";

function CardPrompt({ card, embedded, onRefresh, onSnooze, onUnsnooze, onUiStateChange, onExpandedResolve, onOpenCard, hidden, deferBusy }: Props) {
  const promptId = card.cardUi?.promptId, draftKey = decisionDraftKey(card.id, promptId), headingId = useId();
  const composer = useComposerDraft(draftKey), { draft } = composer;
  const deferring = useContext(DeferringCards).has(card.id);
  const [busy, setBusy] = useState(false), [showSnooze, setShowSnooze] = useState(false), [error, setError] = useState<string>();
  const [expanded, setExpanded] = useState(false);
  const snoozePresence = usePresence(showSnooze, 150);
  const held = isCaptainHeld(card), snoozed = cardStatus(card) === "snoozed";
  useEffect(() => { if (held) retireSupersededDrafts(draftKey); else setExpanded(false); }, [held, draftKey]);
  useEffect(() => { if (hidden || snoozed) setShowSnooze(false); }, [hidden, snoozed]);
  const hasReply = Boolean(draft.text.trim() || draft.files?.length);
  const uiState = cardUiState(card, draft);
  const edit = (patch: Record<string, unknown>) => {
    if (!held) return;
    const id = nextFormEditId();
    composer.patch((d) => ({ edits: { ...d.edits, ...Object.fromEntries(Object.entries(patch).map(([key, value]) => [key, { value, id }])) } }));
    void composer.enqueue(() => onUiStateChange(card.id, patch, promptId)).then((saved) => composer.patch((d) => {
      const remaining = Object.fromEntries(Object.entries(d.edits ?? {}).filter(([key, e]) => !(key in patch) || e.id !== id));
      return { edits: Object.keys(remaining).length ? remaining : undefined, ...(saved?.cardUi && saved.cardUi.promptId === promptId && saved.updatedAt >= (d.saved?.at ?? 0) ? { saved: { state: saved.cardUi.uiState, at: saved.updatedAt } } : {}) };
    }), () => {});
  };
  const submittedFromDialog = expanded && !hidden;
  const completeSubmission = async (result?: Card) => {
    if (submittedFromDialog && result && !isCaptainHeld(result) && onExpandedResolve) {
      setExpanded(false);
      onExpandedResolve();
      void onRefresh();
    } else {
      await onRefresh();
      if (submittedFromDialog) setExpanded(false);
    }
  };
  const unconfirmed = useRef<{ key: string; clientId: string }>(undefined);
  const send = async ({ message, context, annotations, uiState: submitted = {} }: Pick<OpenUiReply, "message" | "annotations"> & Partial<Pick<OpenUiReply, "context" | "uiState">>, iterate = false) => {
    const current = composer.getSnapshot();
    if (!held) throw new Error("This decision prompt is no longer active. Reload the card.");
    if (busy || current.uploading) throw new Error("Wait for the current send or upload to finish.");
    setBusy(true); setError(undefined);
    try {
      const payload = { promptId, mode: iterate ? "iterate" as const : "resolve" as const, reply: [message.trim(), current.text.trim()].filter(Boolean).join("\n"), context, uiState: { ...formEditValues(current.edits), ...submitted }, annotations, attachments: current.files?.map((file) => file.id) };
      const key = JSON.stringify(payload), clientId = unconfirmed.current?.key === key ? unconfirmed.current.clientId : newChatClientId();
      let result;
      try {
        result = await api.resolveCard(card.id, { ...payload, clientId });
      } catch (error) {
        unconfirmed.current = error instanceof UnconfirmedChatSend ? { key, clientId } : undefined;
        throw error;
      }
      unconfirmed.current = undefined;
      const submittedFiles = new Set(current.files?.map((file) => file.id));
      composer.patch((d) => ({ text: d.text === current.text ? "" : d.text, files: d.files?.filter((file) => !submittedFiles.has(file.id)), ...unsubmittedPinsAndEdits(d, current) }));
      await completeSubmission(result?.card);
    } finally { setBusy(false); }
  };
  const response = card.cardUi?.openui ?? markdownOpenUi(card.cardUi?.summary || card.body);
  return <article aria-labelledby={headingId} className={embedded ? "min-w-0 space-y-3" : "min-w-0 rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)]"}>
    <header className={`flex flex-wrap items-start justify-between gap-2 ${embedded ? "" : "rounded-t-2xl border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-4 py-3"}`}>
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-xs text-[var(--text-muted)]">{card.id}</span><CardStatusLabel card={card} pill />
          {card.prUrl && <a href={card.prUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-xs underline">GitHub PR <ArrowUpRight className="size-3" /></a>}
        </div>
        <h3 id={headingId} className="mt-1 break-words text-sm font-semibold">{card.title}</h3>
      </div>
      {onOpenCard && <button type="button" className="fleet-press inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs hover:bg-[var(--bg-hover)]" onClick={() => onOpenCard(card.id)}>Inspect <ArrowUpRight className="size-3" /></button>}
    </header>
    <div className={embedded ? "space-y-3" : "space-y-3 p-4"}>
      <FleetOpenUiHost.Provider value={held && promptId ? {
        saveSecret: card.cardUi?.secretSaved ? undefined : async (scope, name, value) => {
          const { card: result } = await api.saveCardSecret(card.id, promptId, scope, name, value);
          await completeSubmission(result);
        },
        secretLink: (scope, name) => api.cardSecretLink(card.id, promptId, scope, name),
      } : {}}>
        <OpenUiSurface response={response} uiState={uiState} onStateChange={edit} managedState pins={{ pins: draft.pins ?? [], onChange: (pins) => composer.patch(() => ({ pins: pins.length ? pins : undefined })) }} toolbar hidden={hidden} expansion={{ expanded, setExpanded }} title={card.title} onReply={held ? send : undefined} footer={held ? (pins, snapshot) => <>
          {error && <p role="alert" className="text-xs text-[var(--danger)]">{error}</p>}
          <form {...attachmentEvents(composer.upload)} onSubmit={(e) => { e.preventDefault(); if (hasReply || pins.length) void send({ message: "", annotations: pins, uiState: snapshot() }, pins.length > 0).catch((err: unknown) => setError(err instanceof Error ? err.message : "Could not send reply.")); }} className="fleet-field-shell flex min-w-0 items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2">
            <ReplyField composer={composer} label="Decision reply" placeholder={pins.length ? "Optional note with your annotations..." : "Reply to First Mate..."} />
            <button type="submit" disabled={busy || !!draft.uploading || (!hasReply && pins.length === 0)} className="fleet-press inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs hover:bg-[var(--bg-hover)] disabled:opacity-40">Send <CornerDownLeft className="size-3" /></button>
          </form>
        </> : undefined} />
      </FleetOpenUiHost.Provider>
      {card.attachments.length > 0 && <div className="flex flex-wrap gap-2" aria-label="Evidence">{card.attachments.map((att) => <a key={att.id} href={att.url} target="_blank" rel="noopener noreferrer" className="inline-flex max-w-full items-center gap-1 rounded-lg border border-[var(--border-subtle)] px-2 py-1.5 text-xs"><Paperclip className="size-3 shrink-0" /><span className="truncate">{att.name}</span></a>)}</div>}
      {held && <div className="relative flex justify-end">
        <button type="button" disabled={busy || deferBusy || deferring} aria-expanded={snoozed ? undefined : showSnooze} onClick={() => snoozed && onUnsnooze ? void onUnsnooze(card.id) : setShowSnooze(!showSnooze)} className="fleet-press inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] px-3 py-2 text-xs hover:bg-[var(--bg-hover)]"><Clock className="size-4" />{snoozed && onUnsnooze ? "Bring back now" : "Not now"}</button>
        {snoozePresence.mounted && <div data-state={snoozePresence.state} inert={!showSnooze} className="fleet-popover absolute bottom-10 right-0 z-30 w-56 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5 shadow-lg">
          <p className="px-2 py-1 text-xs text-[var(--text-muted)]">Keeps the card held; wakes no agent.</p>
          {SNOOZE_PRESETS.map((preset) => <button key={preset.label} type="button" disabled={deferring} onClick={() => { setShowSnooze(false); void onSnooze(card.id, preset.durationMs(), preset.reason); }} className="w-full rounded-md px-2 py-2 text-left text-sm hover:bg-[var(--bg-hover)]">{preset.label}</button>)}
        </div>}
      </div>}
    </div>
  </article>;
}
