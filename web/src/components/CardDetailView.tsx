import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type ReactElement } from "react";
import { ArrowLeft, Ellipsis, XCircle } from "lucide-react";
import type { CaptainAnswer, Card, ChatMessage, ChatToolTrace, ChatTurnBlock, EntryRecord, LiveStreamState, StructuredAction } from "../types.ts";
import type { Attachment } from "../../../src/attachments.ts";
import { api } from "../api.ts";
import { publishStream } from "../liveStream.ts";
import { formEditValues, useComposerDraft } from "../composerDrafts.ts";
import { CardStatusLabel } from "./CardStatusGlyph.tsx";
import { ChatSubmit, ChatView } from "./ChatView.tsx";
import { DecisionCardSurface, decisionDraftKey } from "./DecisionCardSurface.tsx";
import { GenerativeUI } from "./GenerativeUI.tsx";
import { SidebarOpenButton } from "./ui.tsx";

interface Props {
  cardId: string; initialCard?: Card; refreshTick: number;
  onBack: () => void;
  onResolve: (cardId: string, payload: CaptainAnswer) => Promise<void>;
  onSnooze: (cardId: string, durationMs: number | null, reason: string) => Promise<void>;
  onUnsnooze: (cardId: string) => Promise<void>;
  onUiStateChange: (cardId: string, patch: Record<string, unknown>, promptId?: string) => Promise<Card | void>;
  onOpenCard: (cardId: string) => void;
  onOpenFleetSetup: (tab: NonNullable<StructuredAction["settings"]>, id?: string) => void;
  onRefresh: () => Promise<void>;
}

type WorkerUpdate = {
  cardId: string; conversationId: string; reset: boolean; earlier: number | null;
  serverTime?: number; messages: ChatMessage[]; stream: LiveStreamState;
};

function joinToolResults(rows: readonly ChatMessage[], activeTools: readonly ChatToolTrace[]): ChatMessage[] {
  const results = new Map<string, ChatToolTrace>(), paired = new Set<string>(), nested = new Map<string, ChatToolTrace>(), byParent = new Map<string, ChatToolTrace[]>();
  for (const row of rows) for (const t of row.tools ?? []) if (t.status !== "running") results.set(t.id, t);
  for (const t of [...activeTools, ...results.values()]) if (t.parentCallId) nested.set(t.id, t);
  for (const t of nested.values()) { const ch = byParent.get(t.parentCallId!) ?? []; ch.push(t); byParent.set(t.parentCallId!, ch); }
  return rows.flatMap((row) => {
    const tools = row.tools?.flatMap((call) => {
      if (call.status !== "running") return paired.has(call.id) ? [] : [call];
      const res = results.get(call.id), children = byParent.get(call.id) ?? [];
      for (const child of children) paired.add(child.id);
      if (!res) {
        const live = activeTools.find((t) => t.id === call.id);
        return [{ ...call, output: live?.output || call.output, actions: live?.actions ?? call.actions }, ...children];
      }
      paired.add(call.id);
      return [{ ...call, status: res.status, output: res.output, patch: res.patch, exitCode: res.exitCode, actions: res.actions ?? call.actions, durationMs: res.durationMs ?? Math.max(0, res.startedAt - call.startedAt) }, ...children];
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
    else if (e.kind === "reply" || e.kind === "report") {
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
  const byClient = new Map(board.flatMap((msg) => msg.clientId && !msg.delivery ? [[msg.clientId, msg] as const] : []));
  const traceClients = new Set([...rows, ...chat].flatMap((row) => row.clientId ? [row.clientId] : []));
  const normalize = (text: string) => text.trim().replaceAll(/\s+/gu, " ");
  const assistant = new Map<string, string>(), traceIds = new Set<string>();
  const mirrored = new Set<string>();
  for (const row of rows) {
    traceIds.add(row.id);
    if (row.role === "assistant" && row.text.trim()) {
      const id = row.id.split(":")[0]!;
      assistant.set(id, `${assistant.get(id) ?? ""} ${row.text}`);
    } else if (row.role === "user" && !row.clientId) mirrored.add(`user:${normalize(row.text)}`);
  }
  for (const text of assistant.values()) mirrored.add(`assistant:${normalize(text)}`);
  const brief = normalize(card.body);
  const inTrace = rows.some((row) => row.role === "user" && !byId.has(row.id) && normalize(row.text).includes(brief));
  const messages = [...chat.map((row) => byId.get(row.id) ?? (row.clientId ? byClient.get(row.clientId) : undefined) ?? row), ...board.filter((row) => !traceIds.has(row.id) && (row.delivery || (row.clientId ? !traceClients.has(row.clientId) : !mirrored.delete(`${row.role}:${normalize(row.text)}`))))];
  if (brief && !inTrace) messages.push({ id: `${card.id}-brief`, mateId: card.mate, role: "user", text: card.body, ts: card.createdAt });
  return messages.sort((a, b) => a.ts - b.ts);
}

function CardVisual({ card, isOpen, onUiStateChange }: { card: Card; isOpen: boolean; onUiStateChange: Props["onUiStateChange"] }) {
  const submit = useContext(ChatSubmit);
  return (
    <GenerativeUI
      openui={card.cardUi?.openui}
      canvas={card.cardUi?.canvas}
      uiState={card.cardUi?.uiState}
      onStateChange={(p) => void onUiStateChange(card.id, p).catch(() => {})}
      annotatable={isOpen}
      targetMateLabel={card.id}
      title={card.title}
      onIterate={isOpen && submit ? async ({ annotations, reply, uiState }) => {
        const lines = [reply?.trim(), ...annotations.map((a, i) => `${i + 1}. [${a.targetLabel}]${a.quote ? ` ("${a.quote}")` : ""}: ${a.comment}`), Object.keys(uiState).length ? `Interactive state: ${JSON.stringify(uiState)}` : ""].filter(Boolean);
        if (lines.length) await submit(lines.join("\n"));
      } : undefined}
    />
  );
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
        <div ref={menu} id={id} role="menu" aria-label="Card actions" onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); } }} className="absolute right-0 top-full z-30 mt-1 min-w-[152px] rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1 shadow-[var(--shadow-popover)]">
          <button type="button" role="menuitem" disabled={busy} onClick={() => { close(); onCancel(); }} className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[13px] font-medium text-[var(--danger)] hover:bg-[var(--danger-soft)] focus:bg-[var(--danger-soft)] disabled:opacity-40">
            <XCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" /> Cancel card
          </button>
        </div>
      )}
    </div>
  );
}

export function CardDetailView({ cardId, initialCard, refreshTick, onBack, onResolve, onSnooze, onUnsnooze, onUiStateChange, onOpenCard, onOpenFleetSetup, onRefresh }: Props) {
  const streamKey = `card:${cardId}`;
  const [card, setCard] = useState<Card | null>(initialCard ?? null), [entries, setEntries] = useState<EntryRecord[]>([]);
  const [rows, setRows] = useState<ChatMessage[]>([]), [rawStream, setRawStream] = useState<LiveStreamState>(), [streamTime, setStreamTime] = useState<number>(), [streamStatus, setStreamStatus] = useState<"loading" | "connected" | "reconnecting" | "unavailable">("loading");
  const [earlier, setEarlier] = useState<number | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const revision = useRef(0), conversationId = card?.conversationId ?? null;

  useEffect(() => {
    let active = true;
    api.getCardDetail(cardId).then((res) => { if (active) { setCard(res.card); setEntries(res.entries); } }).catch(() => {});
    return () => { active = false; };
  }, [cardId, refreshTick]);

  useEffect(() => {
    setRows([]); setRawStream(undefined); setEarlier(null); setStreamStatus("loading");
    if (!conversationId) return;
    const events = new EventSource(`/api/events?cardId=${encodeURIComponent(cardId)}`);
    events.addEventListener("worker.stream", (event) => {
      const update = JSON.parse(event.data) as WorkerUpdate;
      if (update.cardId !== cardId || update.conversationId !== conversationId) return;
      if (update.reset) { revision.current += 1; setEarlier(update.earlier); setRows(update.messages); }
      else if (update.messages.length) setRows((prev) => [...prev, ...update.messages]);
      setRawStream(update.stream);
      setStreamTime(update.serverTime ?? Date.now());
      setStreamStatus("connected");
    });
    events.addEventListener("worker.error", () => { setStreamStatus("unavailable"); setRawStream(undefined); });
    events.onerror = () => { setStreamStatus((status) => status === "unavailable" ? status : "reconnecting"); setRawStream(undefined); };
    return () => { revision.current += 1; events.close(); };
  }, [cardId, conversationId]);

  const workerChat = useMemo(() => (conversationId ? buildWorkerChat(rows, rawStream, streamKey) : null), [conversationId, rows, rawStream, streamKey]);

  useEffect(() => {
    if (workerChat) { publishStream(workerChat.liveStream, streamTime ?? Date.now()); return; }
    if (!card) return;
    publishStream({ mateId: streamKey, busy: card.state === "running", partialText: "", activeTools: [], startedAt: card.runningSince ?? card.updatedAt }, Date.now());
  }, [workerChat, streamTime, card, streamKey]);

  useEffect(() => () => { publishStream({ mateId: streamKey, busy: false, partialText: "", activeTools: [] }, Date.now()); }, [streamKey]);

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
  const decisionDraft = useComposerDraft(decisionDraftKey(cardId, promptId)), { pins, edits, version } = decisionDraft.draft, clearDecisionDraft = decisionDraft.patch, latestVersion = card?.cardUi?.canvas?.version;
  const handleSend = useCallback(async (text: string, attachments?: string[], clientId?: string): Promise<void | "no-turn"> => {
    setError(null);
    if (isCaptainHeld && !promptId) throw new Error("This decision prompt is no longer active. Reload the card.");
    if (promptId && version !== undefined && latestVersion !== undefined && version !== latestVersion) throw new Error("Return to the latest revision to send the decision.");
    const res = promptId ? await api.sendCardDecision(cardId, promptId, text, attachments, pins, formEditValues(edits), clientId) : await api.sendCardMessage(cardId, text, attachments, clientId);
    if (promptId) clearDecisionDraft(() => ({ pins: undefined, edits: undefined }));
    if (res !== "accepted" && "card" in res) setCard(res.card);
    await onRefresh();
    if (res === "accepted") return;
    if (!("turn" in res) || !res.turn) return "no-turn";
  }, [cardId, onRefresh, isCaptainHeld, promptId, pins, edits, version, latestVersion, clearDecisionDraft]);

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

  if (!card) return <div className="h-full flex items-center justify-center text-[12.5px] text-[var(--text-muted)]">Loading {cardId}...</div>;

  const isOpen = card.state !== "done" && card.state !== "canceled";
  const inlineItems: Array<{ ts: number; element: ReactElement }> = [];
  if (conversationId && streamStatus !== "connected") {
    const notice = streamStatus === "unavailable" ? "Worker transcript unavailable." : streamStatus === "reconnecting" ? "Reconnecting to worker transcript..." : "Loading worker transcript...";
    inlineItems.push({ ts: Number.MAX_SAFE_INTEGER, element: <p key="transcript-status" role="status" className="text-center text-[13px] text-[var(--text-muted)]">{notice}</p> });
  }
  const planMatchesCurrentUi = Boolean(
    card.plan && card.cardUi
    && card.cardUi.openui === card.plan.openui
    && card.cardUi.canvas?.version === card.plan.canvas?.version,
  );
  const showApprovedPlan = Boolean(card.plan && (card.plan.openui || card.plan.canvas) && (!isCaptainHeld || !planMatchesCurrentUi));
  if (showApprovedPlan && card.plan) {
    const planSelections = Object.keys(card.plan.uiState);
    inlineItems.push({
      ts: card.plan.approvedAt,
      element: (
        <details key={`${card.id}-approved-plan`} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
          <summary className="cursor-pointer select-none px-4 py-2.5 text-[13px] font-medium text-[var(--text-primary)] bg-[var(--bg-elevated)]/50 hover:bg-[var(--bg-hover)]">
            <span>Approved Plan</span>
            {planSelections.length > 0 && <span className="ml-2 text-[12px] font-normal text-[var(--text-muted)]">· {planSelections.length} selection{planSelections.length === 1 ? "" : "s"}</span>}
          </summary>
          <div className="p-4 space-y-3 border-t border-[var(--border-hairline)]">
            <GenerativeUI
              openui={card.plan.openui}
              canvas={card.plan.canvas}
              uiState={card.plan.uiState}
              onStateChange={() => {}}
              annotatable={false}
              title={`${card.title} (Approved Plan)`}
            />
            {planSelections.length > 0 && (
              <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-elevated)]/60 px-3 py-2 text-[12px] text-[var(--text-secondary)]">
                <div className="font-medium text-[var(--text-muted)] mb-1">Approved selections</div>
                <pre className="m-0 font-mono text-[11.5px] whitespace-pre-wrap break-all">{JSON.stringify(card.plan.uiState, null, 2)}</pre>
              </div>
            )}
          </div>
        </details>
      ),
    });
  }
  if (isCaptainHeld) {
    inlineItems.push({ ts: Number.MAX_SAFE_INTEGER, element: <DecisionCardSurface key={card.id} card={card} onResolve={onResolve} onSnooze={onSnooze} onUnsnooze={onUnsnooze} onUiStateChange={onUiStateChange} /> });
  } else if ((card.cardUi?.openui || card.cardUi?.canvas) && !(showApprovedPlan && planMatchesCurrentUi)) {
    inlineItems.push({
      ts: Number.MAX_SAFE_INTEGER,
      element: (
        <CardVisual key={`${card.id}-ui`} card={card} isOpen={isOpen} onUiStateChange={onUiStateChange} />
      ),
    });
  }

  return (
    <ChatView
      mateId={card.id}
      mateName={card.id}
      streamKey={streamKey}
      composerKey={isCaptainHeld ? decisionDraftKey(card.id, promptId) : `card:${card.id}`}
      composerLabel={isCaptainHeld ? "Send decision to First Mate" : undefined}
      messages={messages}
      inlineItems={inlineItems}
      hasEarlier={Boolean(conversationId && earlier !== null)}
      onEarlier={loadEarlier}
      historyHead={rows[0]?.id}
      onSend={handleSend}
      onStop={handleStop}
      onOpenCard={onOpenCard}
      onOpenFleetSetup={onOpenFleetSetup}
      emptyState={<div className="w-full max-w-[var(--chat-max-w)] space-y-2 text-center"><h2 className="text-[24px] sm:text-[28px] font-semibold tracking-tight text-[var(--text-primary)]">{card.title}</h2><p className="text-[14.5px] text-[var(--text-muted)]">{isCaptainHeld ? "Send your decision to First Mate." : `Send a message to ${card.id}.`}</p></div>}
      header={(scrolled) => (
        <>
          <header className={`min-h-14 sm:h-14 shrink-0 px-4 sm:px-7 py-2 sm:py-0 flex items-center justify-between gap-2 border-b transition-colors duration-200 ${scrolled ? "border-[var(--border-hairline)]" : "border-transparent"}`}>
            <div className="flex items-center gap-2 min-w-0 flex-1">
              <SidebarOpenButton />
              <button type="button" onClick={onBack} aria-label="Back to Home" className="fleet-press inline-grid size-[44px] sm:size-8 shrink-0 place-items-center rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"><ArrowLeft className="h-4 w-4" /></button>
              <div className="min-w-0 flex-1 sm:flex sm:items-center sm:gap-2">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="font-mono text-[12px] text-[var(--text-muted)] shrink-0">{card.id}</span>
                  <h1 className="min-w-0 truncate text-[14.5px] sm:text-[15px] font-semibold tracking-tight text-[var(--text-primary)]">{card.title}</h1>
                </div>
                <div className="mt-0.5 sm:mt-0 shrink-0"><CardStatusLabel card={card} pill /></div>
              </div>
            </div>
            {isOpen && <CardActionsMenu busy={busy} onCancel={() => void handleCancel()} />}
          </header>
          {error && <div role="alert" className="border-b border-[var(--border-subtle)] px-5 py-2 text-[13px] text-[var(--danger)]">{error}</div>}
        </>
      )}
    />
  );
}
