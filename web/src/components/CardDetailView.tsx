import { cardLabel, displayCardRefs } from "../../../src/board/cardIds.ts";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactElement } from "react";
import { ArrowLeft, Ellipsis, XCircle } from "lucide-react";
import { useCardDetail } from "../useCardDetail.ts";
import type { Card, CardSnapshot, ChatMessage, ChatToolTrace, ChatTurnBlock, EntryRecord, LiveStreamState } from "../types.ts";
import type { Attachment } from "../../../src/attachments.ts";
import { api } from "../api.ts";
import { retryClientId, submissionKey, submitOnce } from "../promptSubmissions.ts";
import { syncServerClock } from "../liveStream.ts";
import { unsubmittedPinsAndEdits } from "../composerDrafts.ts";
import { CardStatusLabel } from "./CardStatusGlyph.tsx";
import { CardDialog } from "./CardDialog.tsx";
import { ChatCard, ChatCardPreview, ChatView } from "./ChatView.tsx";
import { CardRefreshNotice, DecisionCardSurface, decisionDraftKey, submittedCardState, useDecisionDraft } from "./DecisionCardSurface.tsx";
import { OpenUiSurface } from "./OpenUiSurface.tsx";
import { SidebarOpenButton } from "./ui.tsx";

interface Props {
  cardId: string; initialCard?: CardSnapshot; refreshTick: number;
  onBack: () => void;
  onSnooze: (cardId: string, durationMs: number | null, reason: string) => Promise<void>;
  onUnsnooze: (cardId: string) => Promise<void>;
  onUiStateChange: (cardId: string, patch: Record<string, unknown>, promptId?: string) => Promise<Card | void>;
  onOpenCard: (cardId: string) => void;
  onRefresh: () => Promise<void>;
}

type WorkerUpdate = {
  cardId: string; conversationId: string; reset: boolean; earlier: number | null;
  serverTime?: number; messages: ChatMessage[]; stream: LiveStreamState;
};

function joinToolResults(rows: readonly ChatMessage[], activeTools: readonly ChatToolTrace[]): ChatMessage[] {
  const results = new Map<string, ChatToolTrace>(), paired = new Set<string>();
  for (const row of rows) for (const t of row.tools ?? []) if (t.status !== "running") results.set(t.id, t);
  return rows.flatMap((row) => {
    const tools = row.tools?.flatMap((call) => {
      if (call.status !== "running") return paired.has(call.id) ? [] : [call];
      const res = results.get(call.id);
      if (!res) {
        const live = activeTools.find((t) => t.id === call.id);
        return [{ ...call, output: live?.output || call.output }];
      }
      paired.add(call.id);
      return [{ ...call, status: res.status, output: res.output, patch: res.patch, exitCode: res.exitCode, durationMs: res.durationMs ?? Math.max(0, res.startedAt - call.startedAt) }];
    });
    return row.tools?.length && !tools?.length && !row.text && !row.thinking ? [] : [{ ...row, tools }];
  });
}

function groupAssistantTurns(rows: readonly ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  let batch: ChatMessage[] = [];
  const flush = () => {
    if (!batch.length) return;
    const first = batch[0]!, last = batch.at(-1)!;
    const activity: NonNullable<ChatMessage["activity"]> = [], tools: ChatToolTrace[] = [], blocks: ChatTurnBlock[] = [], texts: string[] = [];
    for (const row of batch) {
      if (row.thinking?.trim()) activity.push({ type: "thinking", text: row.thinking });
      for (const t of row.tools ?? []) {
        tools.push(t);
        if (!t.parentCallId) activity.push({ type: "tool", callId: t.id });
      }
      if (row.text.trim()) { texts.push(row.text.trim()); blocks.push({ type: "text", partId: row.id, text: row.text }); }
    }
    out.push({
      id: first.id, mateId: first.mateId, role: "assistant", text: texts.join("\n\n"),
      ts: last.ts, startedAt: first.ts, activity,
      tools: tools.length ? tools : undefined, turnContent: blocks.length ? blocks : undefined,
    });
    batch = [];
  };
  for (const row of rows) {
    if (row.role === "assistant") batch.push(row);
    else { flush(); out.push(row); }
  }
  flush();
  return out;
}

function buildWorkerChat(rows: readonly ChatMessage[], rawStream: LiveStreamState | undefined, streamKey: string): { messages: ChatMessage[]; liveStream: LiveStreamState } {
  const joined = joinToolResults(rows, rawStream?.activeTools ?? []);
  const grouped = groupAssistantTurns(joined);
  if (!rawStream?.busy) {
    return { messages: grouped, liveStream: { mateId: streamKey, busy: false, partialText: "", activeTools: [] } };
  }
  const tail = grouped.at(-1);
  if (tail?.role !== "assistant") {
    return { messages: grouped, liveStream: { ...rawStream, mateId: streamKey } };
  }
  const byId = new Map<string, ChatToolTrace>();
  for (const t of tail.tools ?? []) byId.set(t.id, t);
  for (const t of rawStream.activeTools) {
    const prev = byId.get(t.id);
    byId.set(t.id, prev ? { ...prev, status: t.status, output: t.output || prev.output } : t);
  }
  return {
    messages: grouped.slice(0, -1),
    liveStream: {
      ...rawStream,
      mateId: streamKey,
      activity: [...tail.activity ?? [], ...rawStream.activity ?? []],
      activeTools: [...byId.values()],
      turnContent: tail.turnContent,
      startedAt: tail.startedAt ?? rawStream.startedAt,
    },
  };
}

function entryMessages(card: Card, entries: readonly EntryRecord[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const e of entries) {
    if (e.internal || !e.text.trim()) continue;
    const delivery = e.meta?.cardChatDelivery, clientId = e.meta?.chatClientId;
    if (e.by === "captain" && (e.kind === "reply" || e.kind === "decision" || e.kind === "answer")) out.push({ id: e.id, mateId: card.mate, role: "user", text: e.text, ts: e.createdAt, clientId: typeof clientId === "string" ? clientId : undefined, attachments: e.meta?.attachments as Attachment[] | undefined, delivery: delivery === "withdrawn" || delivery === "failed" ? delivery : undefined });
    else if (e.kind === "reply" || e.kind === "answer" || e.kind === "report") {
      const report = e.kind === "report" && e.meta && typeof e.meta.report === "object" && e.meta.report !== null ? e.meta.report as { pr?: unknown } : null;
      const pr = typeof report?.pr === "string" ? report.pr : null;
      const text = pr && !e.text.includes(pr) ? `${e.text}\n\n[GitHub PR](${pr})` : e.text;
      out.push({ id: e.id, mateId: card.mate, role: "assistant", text, ts: e.createdAt });
    }
    else out.push({ id: e.id, mateId: card.mate, role: "system", text: e.text, ts: e.createdAt });
  }
  return out;
}

function mergeCardMessages(card: Card, entries: readonly EntryRecord[], rows: readonly ChatMessage[], chat: readonly ChatMessage[]): ChatMessage[] {
  const board = entryMessages(card, entries), byId = new Map(board.map((msg) => [msg.id, msg]));
  const normalize = (text: string) => text.trim().replaceAll(/\s+/gu, " ");
  const assistant = new Map<string, string>(), traceIds = new Set<string>();
  const mirrored = new Set<string>();
  for (const row of rows) {
    traceIds.add(row.id);
    if (row.role === "assistant" && row.text.trim()) {
      const id = row.id.split(":")[0]!;
      assistant.set(id, `${assistant.get(id) ?? ""} ${row.text}`);
    } else if (row.role === "user") mirrored.add(`user:${normalize(row.text)}`);
  }
  for (const text of assistant.values()) mirrored.add(`assistant:${normalize(text)}`);
  const brief = normalize(card.body);
  const inTrace = rows.some((row) => row.role === "user" && !byId.has(row.id) && normalize(row.text).includes(brief));
  const messages = [...chat.map((row) => byId.get(row.id) ?? row), ...board.filter((row) => !traceIds.has(row.id) && (row.delivery || !mirrored.delete(`${row.role}:${normalize(row.text)}`)))];
  if (brief && !inTrace && (!card.cardUi?.openui || card.attempts > 0 || card.conversationId)) messages.push({ id: `${card.id}-brief`, mateId: card.mate, role: "user", text: card.body, ts: card.createdAt });
  return messages.sort((a, b) => a.ts - b.ts);
}

function CardActionsMenu({ busy, onCancel }: { busy: boolean; onCancel: () => void }) {
  const [open, setOpen] = useState(false), id = useId(), root = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement>(null), menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    menu.current?.querySelector("button")?.focus();
    const dismiss = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open]);
  const close = () => { trigger.current?.focus(); setOpen(false); };
  return (
    <div ref={root} className="relative shrink-0" onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false); }}>
      <button ref={trigger} type="button" disabled={busy} title="Card actions" aria-label="Card actions" aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen((v) => !v)} className="fleet-press inline-grid size-[44px] sm:size-8 place-items-center rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40 cursor-pointer"><Ellipsis className="h-4 w-4" aria-hidden="true" /></button>
      {open && (
        <div ref={menu} id={id} role="menu" aria-label="Card actions" onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); } }} className="fleet-menu absolute right-0 top-full z-30 mt-1 min-w-[152px] rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1 shadow-[var(--shadow-popover)]">
          <button type="button" role="menuitem" disabled={busy} onClick={() => { close(); onCancel(); }} className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[13px] font-medium text-[var(--danger)] hover:bg-[var(--danger-soft)] focus:bg-[var(--danger-soft)] disabled:opacity-40">
            <XCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" /> Cancel card
          </button>
        </div>
      )}
    </div>
  );
}

export function CardDetailView({ cardId, initialCard, refreshTick, onBack, onSnooze, onUnsnooze, onUiStateChange, onOpenCard, onRefresh }: Props) {
  const streamKey = `card:${cardId}`;
  const { card, entries, setCard, failed, readOnly, retry } = useCardDetail<Card>(cardId, initialCard?.updatedAt ?? 0, initialCard && "result" in initialCard ? initialCard : undefined, refreshTick);
  const [rows, setRows] = useState<ChatMessage[]>([]), [rawStream, setRawStream] = useState<LiveStreamState>(), [streamStatus, setStreamStatus] = useState<"loading" | "connected" | "reconnecting" | "unavailable">("loading");
  const [earlier, setEarlier] = useState<number | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const revision = useRef(0), conversationId = card?.conversationId ?? null;

  useEffect(() => {
    setRows([]); setRawStream(undefined); setEarlier(null); setStreamStatus("loading");
    if (!conversationId) return;
    const events = new EventSource(`/api/events?cardId=${encodeURIComponent(cardId)}`);
    events.addEventListener("worker.stream", (event) => {
      const update = JSON.parse(event.data) as WorkerUpdate;
      if (update.cardId !== cardId || update.conversationId !== conversationId) return;
      if (update.reset) { revision.current += 1; setEarlier(update.earlier); setRows(update.messages); }
      else if (update.messages.length) setRows((prev) => [...prev, ...update.messages]);
      syncServerClock(update.serverTime ?? Date.now());
      setRawStream(update.stream);
      setStreamStatus("connected");
    });
    events.addEventListener("worker.error", () => { setStreamStatus("unavailable"); setRawStream(undefined); });
    events.onerror = () => { setStreamStatus((status) => status === "unavailable" ? status : "reconnecting"); setRawStream(undefined); };
    return () => { revision.current += 1; events.close(); };
  }, [cardId, conversationId]);

  const workerChat = useMemo(() => (conversationId ? buildWorkerChat(rows, rawStream, streamKey) : null), [conversationId, rows, rawStream, streamKey]);

  const liveStream = workerChat?.liveStream ?? (card ? { mateId: streamKey, busy: card.state === "running", partialText: "", activeTools: [], startedAt: card.runningSince ?? card.updatedAt } : undefined);

  const loadEarlier = useCallback(async () => {
    if (earlier === null || !conversationId) return;
    const rev = revision.current;
    try {
      const page = await api.getWorkerTrace(cardId, earlier);
      if (rev !== revision.current || page.conversationId !== conversationId) return;
      setEarlier(page.earlier);
      setRows((prev) => [...page.messages, ...prev]);
    } catch (err) {
      if (rev === revision.current) throw err;
    }
  }, [cardId, conversationId, earlier]);

  const isCaptainHeld = card?.state === "held" && card.holder === "captain", promptId = isCaptainHeld ? card.cardUi?.promptId : undefined;
  const draftKey = decisionDraftKey(cardId, promptId);
  const decisionDraft = useDecisionDraft(draftKey, isCaptainHeld && !readOnly), clearDecisionDraft = decisionDraft.patch;
  const [open, setOpen] = useState<"decision" | "plan">(), planHeading = useId();
  const submissionFor = (text: string, attachments?: string[]) => {
    const pins = decisionDraft.getSnapshot().pins ?? [];
    return promptId && card ? submissionKey({ promptId, mode: pins.length ? "iterate" : "resolve", reply: text, uiState: submittedCardState(card, decisionDraft.getSnapshot()), annotations: pins, attachments: attachments ?? [] }) : undefined;
  };
  const handleSend = useCallback(async (text: string, attachments?: string[], clientId?: string): Promise<void> => {
    setError(null);
    if (isCaptainHeld && !promptId) throw new Error("This decision prompt is no longer active. Reload the card.");
    const sent = decisionDraft.getSnapshot(), key = submissionFor(text, attachments);
    const res = promptId && card && key ? await submitOnce(draftKey, key, (id) => api.sendCardDecision(cardId, promptId, text, attachments, sent.pins, submittedCardState(card, sent), id, sent.pins?.length ? "iterate" : undefined), clientId) : await api.sendCardMessage(cardId, text, attachments, clientId);
    if (promptId) clearDecisionDraft((current) => unsubmittedPinsAndEdits(current, sent));
    if (res?.card) setCard(res.card);
    await onRefresh();
  }, [cardId, card, onRefresh, isCaptainHeld, promptId, draftKey, decisionDraft.getSnapshot, clearDecisionDraft]);
  const retryId = (text: string, attachments?: string[]) => {
    const key = submissionFor(text, attachments);
    return key ? retryClientId(draftKey, key) : undefined;
  };

  const handleStop = useCallback(() => {
    void api.stopCard(cardId).then(() => onRefresh()).catch(() => {});
  }, [cardId, onRefresh]);

  const handleCancel = useCallback(async () => {
    setBusy(true); setError(null);
    try { setCard((await api.cancelCard(cardId, "Canceled by captain")).card); await onRefresh(); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }, [cardId, onRefresh]);

  const messages = useMemo(() => card ? mergeCardMessages(card, entries, conversationId ? rows : [], workerChat?.messages ?? []) : [], [card, entries, conversationId, rows, workerChat]);

  if (!card) return <div className="h-full flex items-center justify-center text-[12.5px] text-[var(--text-muted)]">
    {failed ? <p role="alert">Could not load {cardLabel(cardId)}. <button className="underline" onClick={retry}>Try again</button> or <button className="underline" onClick={onBack}>return home</button>.</p> : <p role="status">Loading {cardLabel(cardId)}...</p>}
  </div>;

  const isOpen = card.state !== "done" && card.state !== "canceled";
  const inlineItems: Array<{ ts: number; element: ReactElement }> = [];
  if (conversationId && streamStatus !== "connected") {
    const notice = streamStatus === "unavailable" ? "Worker transcript unavailable." : streamStatus === "reconnecting" ? "Reconnecting to worker transcript..." : "Loading worker transcript...";
    inlineItems.push({ ts: Number.MAX_SAFE_INTEGER, element: <p key="transcript-status" role="status" className="text-center text-[13px] text-[var(--text-muted)]">{notice}</p> });
  }
  const { plan } = card;
  const openDecision = () => setOpen("decision");
  const dismiss = () => setOpen(undefined);
  const canReply = !readOnly && !card.cardUi?.browserHandoff;
  const reviewRequired = Boolean(isCaptainHeld && card.cardUi?.openui && Object.keys(submittedCardState(card, decisionDraft.draft)).length);
  const notice = readOnly && <CardRefreshNotice retry={failed ? retry : undefined} />;
  let dialog: ReactElement | undefined;
  if (plan?.openui) {
    const count = Object.keys(plan.uiState).length;
    inlineItems.push({
      ts: plan.approvedAt,
      element: <ChatCardPreview key={`${card.id}-approved-plan`} heading={planHeading} onOpen={() => setOpen("plan")}>
        <h3 id={planHeading} className="text-[15px] font-semibold tracking-tight text-[var(--text-primary)]">Approved Plan</h3>
        {count > 0 && <p className="mt-1 text-[13.5px] text-[var(--text-secondary)]">{count} selection{count === 1 ? "" : "s"}</p>}
      </ChatCardPreview>,
    });
    if (open === "plan") dialog = <CardDialog title="Approved Plan" header={<h3 className="flex-1 text-[15px] font-semibold tracking-tight text-[var(--text-primary)]">Approved Plan</h3>} onClose={dismiss}>
      <OpenUiSurface reviewStatus="Already answered" response={plan.openui} uiState={plan.uiState} />
      {count > 0 && (
        <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-elevated)]/60 px-3 py-2 text-[12px] text-[var(--text-secondary)]">
          <div className="font-medium text-[var(--text-muted)] mb-1">Approved selections</div>
          <pre className="m-0 font-mono text-[11.5px] whitespace-pre-wrap break-all">{JSON.stringify(plan.uiState, null, 2)}</pre>
        </div>
      )}
    </CardDialog>;
  }
  if (isCaptainHeld || card.cardUi?.openui || card.cardUi?.browserHandoff) {
    inlineItems.push({ ts: Number.MAX_SAFE_INTEGER, element: <ChatCard key={card.id} card={card} onOpen={openDecision} pendingPins={canReply ? decisionDraft.annotations.pins.length : 0} /> });
    if (open === "decision") dialog = <DecisionCardSurface card={card} onDismiss={dismiss} readOnly={readOnly} notice={notice} onRefresh={onRefresh} onSnooze={onSnooze} onUnsnooze={onUnsnooze} onUiStateChange={onUiStateChange} />;
  }

  return <>
    <ChatView
      mateId={card.id}
      mateName={cardLabel(card.id)}
      streamKey={streamKey}
      liveStream={liveStream}
      composerKey={isCaptainHeld ? decisionDraftKey(card.id, promptId) : `card:${card.id}`}
      worker
      composerLabel={isCaptainHeld ? "Send decision to First Mate" : undefined}
      messages={messages}
      inlineItems={inlineItems}
      hasEarlier={Boolean(conversationId && earlier !== null)}
      onEarlier={loadEarlier}
      historyHead={rows[0]?.id}
      onSend={canReply && !reviewRequired ? handleSend : undefined}
      onReviewDraft={canReply && reviewRequired ? openDecision : undefined}
      retryClientId={retryId}
      onStop={readOnly ? undefined : handleStop}
      onOpenCard={onOpenCard}
      emptyState={<div className="w-full max-w-[var(--chat-max-w)] space-y-2 text-center"><h2 className="text-[24px] sm:text-[28px] font-semibold tracking-tight text-[var(--text-primary)]">{displayCardRefs(card.title)}</h2>{!readOnly && <p className="text-[14.5px] text-[var(--text-muted)]">{isCaptainHeld ? "Send your decision to First Mate." : `Send a message to ${cardLabel(card.id)}.`}</p>}</div>}
      header={(scrolled) => (
        <>
          <header className={`min-h-14 sm:h-14 shrink-0 px-4 sm:px-7 py-2 sm:py-0 flex items-center justify-between gap-2 border-b transition-colors duration-200 ${scrolled ? "border-[var(--border-hairline)]" : "border-transparent"}`}>
            <div className="flex items-center gap-2 min-w-0 flex-1">
              <SidebarOpenButton />
              <button type="button" onClick={onBack} aria-label="Back to Home" className="fleet-press inline-grid size-[44px] sm:size-8 shrink-0 place-items-center rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"><ArrowLeft className="h-4 w-4" /></button>
              <div className="min-w-0 flex-1 sm:flex sm:items-center sm:gap-2">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="font-mono text-[12px] text-[var(--text-muted)] shrink-0">{cardLabel(card.id)}</span>
                  <h1 className="min-w-0 truncate text-[14.5px] sm:text-[15px] font-semibold tracking-tight text-[var(--text-primary)]">{displayCardRefs(card.title)}</h1>
                </div>
                <div className="mt-0.5 sm:mt-0 shrink-0"><CardStatusLabel card={card} pill /></div>
              </div>
            </div>
            {isOpen && !readOnly && <CardActionsMenu busy={busy} onCancel={() => void handleCancel()} />}
          </header>
          {readOnly && <div className="border-b border-[var(--border-subtle)] px-5 py-2 text-[13px] text-[var(--text-muted)]">{notice}</div>}
          {error && <div role="alert" className="border-b border-[var(--border-subtle)] px-5 py-2 text-[13px] text-[var(--danger)]">{error}</div>}
        </>
      )}
    />
    {dialog}
  </>;
}
