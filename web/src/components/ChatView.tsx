import { cardLabel, displayCardRefs } from "../../../src/board/cardIds.ts";
import { Fragment, memo, createContext, useContext, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from "react";
import { AssistantRuntimeProvider, MessagePrimitive, ThreadPrimitive, useAui, useExternalStoreRuntime, type AppendMessage, type QueueItemState, type ThreadMessageLike } from "@assistant-ui/react";
import { useStickToBottom } from "use-stick-to-bottom";
import { ArrowDown, ChevronRight, GitFork, SlidersHorizontal, Terminal, Wrench } from "lucide-react";
import { serverNow, useMateStream } from "../liveStream.ts";
import { api, newChatClientId, UnconfirmedChatSend } from "../api.ts";
import { attachedText, displayText, type Attachment } from "../../../src/attachments.ts";
import { AttachmentChips, attachmentEvents } from "./Attachments.tsx";
import { ChatComposer } from "./ChatComposer.tsx";
import { useComposerDraft } from "../composerDrafts.ts";
import { cardPreview } from "../../../src/board/snapshot.ts";
import { useCardDetail } from "../useCardDetail.ts";
import { CardDialog } from "./CardDialog.tsx";
import { BrowserCard, pendingBrowserHandoff } from "./BrowserCard.tsx";
import type { Card, CardSnapshot, ChatMessage, ChatToolTrace, ChatTurnBlock, DiagnosticsReport, LiveStreamState } from "../types.ts";
import { OpenUiSurface, type OpenUiReply } from "./OpenUiSurface.tsx";
import { chatOpenUi, FleetOpenUiHost, looksLikeOpenUi } from "../../../src/ui/openIntelligentUi.tsx";
import { CardHeading, CardRefreshNotice, DecisionCardSurface } from "./DecisionCardSurface.tsx";
import { CopyButton, MarkdownProse } from "./MarkdownProse.tsx";
import { Button, Chevron, Collapsible, IconButton, ShimmerText, SidebarOpenButton, StatusDot, WorkingSignal } from "./ui";
import { browserHandoffMessageId, chatCopyText as msgCopyText, isBackgroundMessage } from "../../../src/harness/chatTranscript.ts";

interface ChatProps {
  mateId: string; mateName: string; messages: ChatMessage[]; cards?: CardSnapshot[]; hasEarlier?: boolean; historyHead?: string; onEarlier?: (mateId: string) => Promise<void>;
  streamKey?: string; liveStream?: LiveStreamState; composerLabel?: string; composerKey?: `chat:${string}` | `card:${string}`; worker?: boolean; onStop?: () => void; onWithdraw?: (id: string) => void; onFork?: () => void;
  header?: (scrolled: boolean) => ReactNode; emptyState?: ReactNode; inlineItems?: DecisionRow[];
  diagnostics?: DiagnosticsReport; diagnosticsStale?: boolean; projectCount?: number; machineCount?: number;
  onSend?: (text: string, attachments?: string[], clientId?: string) => Promise<void>;
  onReviewDraft?: () => void;
  retryClientId?: (text: string, attachments?: string[]) => string | undefined;
  onChatUiState?: (messageId: string, patch: Record<string, unknown>) => Promise<void>;
  onCardRefresh?: () => Promise<void>;
  onSnoozeCard?: (cardId: string, durationMs: number | null, reason: string) => Promise<void>;
  onUnsnoozeCard?: (cardId: string) => Promise<void>;
  onCardUiState?: (cardId: string, patch: Record<string, unknown>, promptId?: string) => Promise<Card | void>;
  onOpenCard?: (cardId: string) => void;
  onOpenSettings?: (tab?: "general" | "projects" | "machines" | "models") => void;
}
function ChatCardDialog({ snapshot, onDismiss, ...actions }: { snapshot: CardSnapshot; onDismiss: () => void } & Omit<React.ComponentProps<typeof DecisionCardSurface>, "card" | "onDismiss" | "readOnly" | "notice">) {
  const { card, failed, readOnly, retry } = useCardDetail(snapshot.id, snapshot.updatedAt, "body" in snapshot ? snapshot : undefined);
  if (card) return <DecisionCardSurface card={card} onDismiss={onDismiss} readOnly={readOnly} notice={readOnly && <CardRefreshNotice retry={failed ? retry : undefined} />} {...actions} />;
  return <CardDialog title={displayCardRefs(snapshot.title)} header={<CardHeading card={snapshot} headingId="loading-card-title" />} onClose={onDismiss}>
    {failed ? <p role="alert">Could not load this card. <Button variant="link" onClick={retry}>Try again</Button></p> : <p role="status">Loading card...</p>}
  </CardDialog>;
}

export function ChatCard({ card, onOpen, pendingPins = 0, previous }: { card: CardSnapshot; onOpen: (id: string) => void; pendingPins?: number; previous?: ChatMessage["previousCard"] }) {
  const heading = useId(), summary = useMemo(() => previous ? previous.preview : "body" in card ? cardPreview(card) : card.preview, [card, previous]);
  if ("body" in card ? card.cardUi?.browserHandoff : card.browserHandoff) return <BrowserCard card={card} />;
  const open = () => onOpen(card.id);
  return <ChatCardPreview heading={heading} onOpen={open}>
    <CardHeading card={previous ? { ...card, title: previous.title } : card} headingId={heading} preview />
    {summary && <p className="mt-1 line-clamp-2 text-[13.5px] leading-normal text-[var(--text-secondary)] [overflow-wrap:anywhere]">{summary}</p>}
    {pendingPins > 0 && <Button variant="plain" aria-haspopup="dialog" onClick={open} className="fleet-press mt-2 rounded-full border border-[var(--border-subtle)] px-2 py-0.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]">{pendingPins} pending pin{pendingPins === 1 ? "" : "s"}</Button>}
  </ChatCardPreview>;
}

export function ChatCardPreview({ heading, onOpen, children }: { heading: string; onOpen: () => void; children: ReactNode }) {
  return <article aria-labelledby={heading} onClick={(event) => {
    if (event.target instanceof Element && !event.target.closest("a, button")) onOpen();
  }} className="group flex min-w-0 cursor-pointer items-center gap-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 shadow-[var(--shadow-card)] transition-colors hover:border-[var(--border-strong)] sm:gap-5 sm:px-5">
    <div className="min-w-0 flex-1">{children}</div>
    <Button variant="plain" aria-haspopup="dialog" onClick={onOpen} className="rounded-lg border border-[var(--inbox-pill-border)] bg-[var(--inbox-pill-bg)] px-4 py-2 text-[13px] font-semibold leading-snug text-[var(--inbox-pill-fg)] transition-colors group-hover:bg-[var(--inbox-pill-hover)]">Open</Button>
  </article>;
}

type SubmitChat = (text: string, files?: Attachment[]) => Promise<void>;
const fmtDur = (ms?: number) => (!ms || ms < 100 ? "<0.1s" : ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`);
const chatTime = new Intl.DateTimeFormat([], { hour: "numeric", minute: "2-digit" });
const fmtTime = (ts?: number) => ts ? chatTime.format(ts) : "";

function ToolDetails({ tool }: { tool: ChatToolTrace }) {
  const [full, setFull] = useState(false);
  return <div className="border-t border-[var(--border-hairline)] bg-[var(--bg-inset)] p-3 space-y-2.5">
    {tool.input && <div><div className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)] mb-1">{tool.name === "bash" ? "Command" : "Input"}</div><pre className="m-0 font-mono text-[12.5px] leading-relaxed text-[var(--text-primary)] whitespace-pre-wrap break-words max-h-52 overflow-y-auto">{tool.input}</pre></div>}
    {tool.output && <div><div className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)] mb-1">Output</div><pre className="m-0 font-mono text-[12.5px] leading-relaxed text-[var(--text-secondary)] whitespace-pre-wrap break-words max-h-64 overflow-y-auto">{full || tool.output.length <= 1600 ? tool.output : `${tool.output.slice(0, 1600)}...`}</pre>{tool.output.length > 1600 && <Button variant="link" className="mt-1.5 text-xs text-[var(--text-muted)] hover:text-[var(--text-secondary)]" onClick={() => setFull((v) => !v)}>{full ? "Show less" : "Show full output"}</Button>}</div>}
  </div>;
}

function ToolStepItem({ tool }: { tool: ChatToolTrace }) {
  const [expanded, setExpanded] = useState(false), hasDetails = Boolean(tool.input || tool.output);
  return <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] overflow-hidden transition-colors">
    <Button variant="plain" disabled={!hasDetails} onClick={() => hasDetails && setExpanded((v) => !v)} className="w-full flex items-center justify-between gap-2 px-3 py-2 text-left hover:bg-[var(--bg-hover)] transition-colors disabled:cursor-default">
      <div className="flex items-center gap-2 min-w-0">{tool.status === "running" ? <StatusDot tone="brand" pulse /> : tool.name === "bash" ? <Terminal className="h-3.5 w-3.5 text-[var(--text-muted)] shrink-0" /> : <Wrench className="h-3.5 w-3.5 text-[var(--text-muted)] shrink-0" />}<ShimmerText active={tool.status === "running"} className="font-mono text-[12.5px] text-[var(--text-primary)] truncate">{tool.summary || tool.name}</ShimmerText></div>
      <div className="flex items-center gap-2 shrink-0">{tool.durationMs !== undefined && <span className="font-mono text-[11.5px] text-[var(--text-muted)] tabular-nums">{fmtDur(tool.durationMs)}</span>}{tool.status !== "running" && <StatusDot tone={tool.status === "error" ? "danger" : "ok"} />}{hasDetails && <Chevron open={expanded} className="text-[var(--text-muted)]" />}</div>
    </Button>
    {hasDetails && <Collapsible open={expanded}><div className={expanded ? undefined : "invisible"}><ToolDetails tool={tool} /></div></Collapsible>}
  </div>;
}

const ActivityChoices = createContext<Set<string | number> | null>(null);
function ActivityTranscript({ children }: { children: ReactNode }) { const [choices] = useState(() => new Set<string | number>()); return <ActivityChoices.Provider value={choices}>{children}</ActivityChoices.Provider>; }

type Trace = Pick<ChatMessage, "activity" | "thinking" | "tools" | "startedAt">;

const visibleTools = (trace?: Trace) => trace?.tools?.filter((tool) => tool.name !== "yield") ?? [];

function orderedSteps(trace: Trace): (string | ChatToolTrace)[] {
  const { activity, thinking } = trace, tools = visibleTools(trace);
  if (!activity?.length) return thinking?.trim() ? [thinking, ...tools] : tools;
  const calls = new Map<string, ChatToolTrace[]>();
  for (const tool of tools) {
    const id = tool.parentCallId ?? tool.id;
    const group = calls.get(id) ?? [];
    group.push(tool);
    calls.set(id, group);
  }
  const steps: (string | ChatToolTrace)[] = [];
  for (const block of activity) {
    if (block.type === "thinking") steps.push(block.text);
    else {
      steps.push(...calls.get(block.callId) ?? []);
      calls.delete(block.callId);
    }
  }
  for (const group of calls.values()) steps.push(...group);
  return steps;
}

function ActivityDrawer({ background = [], trace, choiceId, mateName, live, localClock, thinkingActive }: {
  background?: ChatMessage[]; trace?: Trace; choiceId?: string | number; mateName: string; live?: boolean; localClock?: boolean; thinkingActive?: boolean;
}) {
  const choices = useContext(ActivityChoices), startedAt = trace?.startedAt, first = background[0];
  const owned = background.find((m) => !m.fleetWake && m.startedAt !== undefined);
  const backgroundId = owned?.startedAt ?? (first?.fleetWake ? first.id : first?.startedAt ?? first?.id);
  const id = !trace ? backgroundId : choiceId ?? (localClock && startedAt !== undefined ? `local:${startedAt}` : startedAt);
  const [state, setState] = useState(() => id !== undefined && choices?.has(id) ? "open" : "initial");
  const open = state === "open";
  useEffect(() => { if (open && id !== undefined) choices?.add(id); }, [open, id, choices]);
  const [elapsed, setElapsed] = useState(0), boxRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!live || !startedAt) return;
    const tick = () => setElapsed(Math.max(0, (localClock ? performance.now() : serverNow()) - startedAt));
    tick();
    const timer = window.setInterval(tick, 250);
    return () => window.clearInterval(timer);
  }, [live, startedAt, localClock]);
  const lastBlock = trace?.activity?.at(-1);
  useEffect(() => { if (live && open && boxRef.current) boxRef.current.scrollTop = Number.MAX_SAFE_INTEGER; }, [live, open, lastBlock?.type === "thinking" ? lastBlock.text : undefined]);
  const wakes = background.filter((m) => m.fleetWake);
  const count = background.reduce((n, m) => n + visibleTools(m).length, visibleTools(trace).length);
  const hasThinking = (t: Trace) => t.thinking?.trim() || t.activity?.some((b) => b.type === "thinking");
  const thought = (trace && hasThinking(trace)) || background.some(hasThinking);
  if (!live && !thought && !count && !wakes.length) return null;
  const active = trace?.tools?.find((t) => t.status === "running");
  const status = active ? active.summary || active.name : thinkingActive || thought ? "Thinking" : "Working";
  const label = live ? status + (elapsed >= 1000 ? ` · ${fmtDur(elapsed)}` : "")
    : "Thinking" + (count ? ` · ${count} ${count === 1 ? "step" : "steps"}` : "");
  const time = wakes.length ? chatTime.formatRange(wakes[0]!.ts, wakes.at(-1)!.ts).replace(/\s*\u2013\s*/gu, "-") : "";
  const toggle = () => {
    if (id !== undefined) { if (open) choices?.delete(id); else choices?.add(id); }
    setState(open ? "closed" : "open");
  };
  const steps = (source: Trace, prefix: string) => orderedSteps(source).map((step, index, all) => {
    if (typeof step !== "string") return <ToolStepItem key={prefix + step.id} tool={step} />;
    return <div key={`${prefix}:thought:${index}`} className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3.5 py-3">
      <div className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)] mb-1.5">Thinking</div>
      <div ref={live && source === trace && index === all.length - 1 ? boxRef : undefined} className="text-[13.5px] leading-relaxed text-[var(--text-secondary)] whitespace-pre-wrap [overflow-wrap:anywhere] max-h-64 overflow-y-auto">{step}</div>
    </div>;
  });
  return <div data-activity-drawer={live ? "live" : "history"} className={trace ? "mb-2.5" : undefined}>
    <Button variant="plain" onClick={toggle} aria-expanded={open} className={`fleet-press inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 -ml-2.5 text-left text-[13.5px] font-medium text-[var(--text-muted)] hover:text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer ${time ? "w-[calc(100%+1.25rem)]" : "max-w-full"}`}>
      {live ? <WorkingSignal /> : <Chevron open={open} />}
      <ShimmerText active={Boolean(live)} className="truncate">{label}</ShimmerText>
      {live && <Chevron open={open} />}
      {time && <span className="ml-auto max-w-[52%] shrink-0 truncate pl-1.5 text-[11.5px] font-normal tabular-nums">{time}</span>}
    </Button>
    <Collapsible open={open}>{state !== "initial" && <div className={`pt-2 pb-1 ml-1 pl-3.5 border-l border-[var(--border-subtle)] space-y-2.5 ${open ? "" : "invisible"}`}>
      {background.map((msg) => <Fragment key={msg.id}>
        {msg.fleetWake && <FleetWakeRow msg={msg} wake={msg.fleetWake} mateName={mateName} />}
        {steps(msg, msg.id)}
      </Fragment>)}
      {trace && steps(trace, "turn")}
    </div>}</Collapsible>
  </div>;
}

const sendOpenUiReply = (send?: SubmitChat) => send && (({ message, context, uiState }: OpenUiReply) => send([
  message.trim(),
  Object.keys(uiState).length ? `Interactive state: ${JSON.stringify(uiState)}` : undefined,
  context === undefined ? undefined : `Context: ${JSON.stringify(context)}`,
].filter(Boolean).join("\n")));

const deferImages = (raw: string) => raw.replace(/!\[([^\]]*)\]\([^)]*\)/gu, "$1");
const CardsAfterPart = createContext<ReadonlyMap<string, ReactElement[]>>(new Map());

function TurnContent({ blocks = [], text, live, state, patch, onSend, worker }: { state?: Record<string, unknown>; patch?: (p: Record<string, unknown>) => void; blocks?: ChatTurnBlock[]; text?: string; live?: boolean; onSend?: SubmitChat; worker?: boolean }) {
  const cardsAfterPart = useContext(CardsAfterPart);
  const render = (raw: string, key: string | number, streaming = false, visual = false) => {
    const code = worker ? undefined : streaming ? (looksLikeOpenUi(raw) ? raw : undefined) : chatOpenUi(raw) ?? (visual ? raw : undefined);
    if (!code) return <MarkdownProse key={key} text={raw} streaming={streaming} provisional={live} />;
    const prefix = key === "tail" ? "" : `${key}/`;
    const scoped = prefix ? Object.fromEntries(Object.entries(state ?? {}).filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k.slice(prefix.length), v])) : state;
    return <OpenUiSurface key={key} response={live ? deferImages(code) : code} isStreaming={streaming} inert={live} uiState={scoped} onReply={sendOpenUiReply(onSend)} onStateChange={(next) => patch?.(prefix ? Object.fromEntries(Object.entries(next).map(([k, v]) => [prefix + k, v])) : next)} />;
  };
  return <div className="space-y-3">
    {blocks.map((b, i) => b.type === "visual" ? b.payload.openui ? render(b.payload.openui, b.partId, false, true) : <MarkdownProse key={b.partId} text={b.fallbackText} provisional={live} />
      : b.type === "text" ? <Fragment key={b.partId ?? i}>{render(b.text, b.partId ?? i)}{b.partId && cardsAfterPart.get(b.partId)}</Fragment> : null)}
    {text ? render(text, "tail", live) : null}
  </div>;
}

function FleetWakeRow({ msg, wake, mateName }: { msg: ChatMessage; wake: NonNullable<ChatMessage["fleetWake"]>; mateName: string }) {
  const status = wake.status === "screening" ? "Screening" : wake.status === "pending" ? "Delivering" : wake.status === "skipped" ? "Skipped" : `Delivered to ${mateName}`;
  const firstNote = msg.text.split("\n", 1)[0]?.replace(/^- /u, "");
  return <details data-fleet-wake className="group/wake text-[12px] leading-5 text-[var(--text-muted)]">
    <summary className="-mx-1.5 flex min-w-0 cursor-pointer list-none flex-wrap items-center gap-x-1 rounded-lg px-1.5 py-1 transition-colors hover:bg-[var(--bg-hover)] @min-[32rem]:flex-nowrap [&::-webkit-details-marker]:hidden">
      <ChevronRight aria-hidden="true" className="mr-0.5 size-3 shrink-0 opacity-65 transition-transform duration-150 group-open/wake:rotate-90" />
      <span className="shrink-0">Fleet wake</span>
      <span className="min-w-0 truncate before:mr-1 before:content-['·'] before:opacity-60">{status}</span>
      <time className="ml-auto shrink-0 pl-1.5 text-[11.5px] tabular-nums @min-[32rem]:order-last" dateTime={new Date(msg.ts).toISOString()}>{fmtTime(msg.ts)}</time>
      {firstNote && <span className="min-w-0 basis-full truncate pl-[18px] text-[var(--text-secondary)] group-open/wake:hidden @min-[32rem]:flex-1 @min-[32rem]:pl-0 @min-[32rem]:before:mr-1 @min-[32rem]:before:content-['·'] @min-[32rem]:before:opacity-60">{displayCardRefs(firstNote)}</span>}
    </summary>
    <div className="mt-1.5 ml-1.5 space-y-1.5 border-l border-[var(--border-hairline)] py-0.5 pl-3 leading-relaxed [overflow-wrap:anywhere]">
      {wake.status === "skipped" && <p><strong className="font-medium text-[var(--text-secondary)]">Skip reason:</strong> {displayCardRefs(wake.reason ?? "")}</p>}
      <p className="whitespace-pre-wrap text-[var(--text-secondary)]">{displayCardRefs(msg.text)}</p>
    </div>
  </details>;
}

const isHiddenMessage = (m: ChatMessage) => !m.fleetWake && (m.role === "system"
  ? (m.id.endsWith("-card") && !!m.cardId && displayCardRefs(m.text).startsWith(`Dispatched ${cardLabel(m.cardId)}: `)) || m.text.startsWith("Background board update for ")
  : m.role === "assistant" && !msgCopyText(m) && !m.tools?.length && !m.thinking && !m.activity?.length && !m.ui && !!m.turnContent?.length && m.turnContent.every((b) => b.type === "card"));
const isPendingDelivery = (m: ChatMessage) => m.delivery === "steer" || m.delivery === "followUp";
const messageKey = (m: ChatMessage) => m.clientId ?? m.id;
type OptimisticSend = { message: ChatMessage & { clientId: string }; thinkingSince: number };
function WithdrawButton({ id }: { id: string }) {
  const aui = useAui();
  return <Button variant="link" className="ml-2" onClick={() => aui.thread().composer().queueItem({ id }).remove()}>Remove</Button>;
}
const MessageRow = memo(function MessageRow({ msg, background, mateName, animate, last, onOpenCard, onChatUiState, onSend, sentFiles, worker }: { sentFiles?: ReadonlyMap<string, Attachment[]>; msg: ChatMessage; background?: ChatMessage[]; mateName: string; animate: boolean; last: boolean; worker?: boolean } & Pick<ChatProps, "onOpenCard" | "onChatUiState"> & { onSend?: SubmitChat }) {
  const enter = animate ? "fleet-msg-enter" : "";
  const drawer = <ActivityDrawer background={background} trace={msg} choiceId={worker ? undefined : msg.id} mateName={mateName} />;
  if (msg.role === "system") {
    if (msg.forkHandback) {
      const hb = msg.forkHandback;
      return <>{drawer}<article data-fork-handback={hb.forkId} className={`rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3.5 text-[13.5px] shadow-[var(--shadow-card)] ${enter}`}>
        <div className="mb-2 flex flex-wrap items-center gap-1.5 text-[12px] text-[var(--text-muted)]">
          <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-secondary)]"><GitFork className="h-3.5 w-3.5" aria-hidden />Fork handed back</span>
          <span aria-hidden className="opacity-50">·</span>
          <span className="font-medium text-[var(--text-primary)]">{hb.title}</span>
          {hb.project && <span className="rounded-full bg-[var(--bg-elevated)] px-2 py-0.5 text-[11px]">{hb.project}{hb.branchName ? ` · ${hb.branchName}` : ""}</span>}
          {hb.cardId && onOpenCard && <Button variant="plain" onClick={() => onOpenCard(hb.cardId!)} className="rounded-full border border-[var(--border-subtle)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]">{cardLabel(hb.cardId)}</Button>}
        </div>
        <MarkdownProse text={msg.text} />
      </article></>;
    }
    return <>{drawer}<div className={`flex justify-center ${enter}`}><Button variant="plain" disabled={!msg.cardId || !onOpenCard} onClick={() => msg.cardId && onOpenCard?.(msg.cardId)} className="fleet-press inline-flex max-w-full items-center gap-2 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3.5 py-1 text-left text-[12.5px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:border-[var(--border-subtle)] disabled:cursor-default"><span className="break-words">{displayCardRefs(msg.text)}</span></Button></div></>;
  }
  if (msg.role === "user") {
    const reply = msg.cardReply;
    const sent = msg.attachments?.length ? undefined : sentFiles?.get(msg.clientId ?? ""), files = msg.attachments?.length ? msg.attachments : sent;
    const lines = msg.text.split("\n"), footer = sent ? lines.length - sent.length - 1 : -1;
    const body = displayCardRefs(footer >= 0 && lines[footer] === "Attached files:" && lines.slice(footer + 1).every((line) => line.startsWith("- ")) ? lines.slice(0, footer).join("\n").trimEnd() : displayText(msg.text, files ?? []));
    return <div className={`group flex flex-col items-end ${enter}`}>
      <div className="fleet-user-message max-w-[88%] sm:max-w-[72%] whitespace-pre-wrap break-words">
        {reply && !reply.kind && <div className="mb-1 text-[11.5px] font-medium leading-snug text-[var(--text-secondary)]">From card {cardLabel(reply.id)} · {displayCardRefs(reply.title)}</div>}
        {reply?.kind
          ? <div><span className="font-medium text-[var(--text-secondary)]">{reply.kind === "picked" ? "You picked:" : "You decided:"}</span>{body ? ` ${body}` : ""}</div>
          : body}
        <AttachmentChips files={files} />
        {reply?.kind && <div className="mt-1 whitespace-normal text-[11.5px] leading-snug text-[var(--text-muted)] [overflow-wrap:anywhere]">
          <span className="font-mono">{cardLabel(reply.id)}</span> · {displayCardRefs(reply.title)}
        </div>}
      </div>
      {msg.delivery && <small className="text-[var(--text-muted)]">{msg.delivery === "steer" ? <><span aria-hidden="true" className="mr-1.5 inline-block h-1.5 w-1.5 rounded-full bg-current align-middle opacity-60" />Steering · delivered at next step</> : msg.delivery === "followUp" ? "Queued · after this turn" : msg.delivery === "failed" ? "Not sent" : "Withdrawn"}{onSend && isPendingDelivery(msg) && <WithdrawButton id={msg.id} />}</small>}
      <div className="mt-1 flex items-center gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity duration-150"><CopyButton text={msg.text} label="Copy message" compact /></div>
    </div>;
  }
  const copy = worker ? msg.text : msgCopyText(msg), time = fmtTime(msg.ts);
  const patch = (p: Record<string, unknown>) => void onChatUiState?.(msg.id, p);
  return <div className={`group space-y-3 ${enter}`}>
    <div>{drawer}<TurnContent blocks={msg.turnContent} state={msg.ui?.uiState} patch={patch} text={msg.turnContent ? undefined : msg.text} onSend={onSend} worker={worker || msg.role !== "assistant"} /></div>
    {!worker && msg.ui?.openui && <OpenUiSurface response={msg.ui.openui} uiState={msg.ui.uiState} onStateChange={patch} onReply={sendOpenUiReply(onSend)} />}
    {copy && <div className={`flex items-center gap-2 pt-0.5 -ml-1.5 transition-opacity duration-150 ${last ? "opacity-100" : "opacity-0 group-hover:opacity-100 focus-within:opacity-100"}`}><CopyButton text={displayCardRefs(copy)} label="Copy response" compact />{time && <span className="text-[11.5px] text-[var(--text-muted)] tabular-nums">{time}</span>}</div>}
  </div>;
});

type DecisionRow = { ts: number; element: ReactElement };
const noDecisions: DecisionRow[] = [];
type TimelineRow = DecisionRow | { ts: number; msg: ChatMessage; background: boolean };
type TranscriptRow = ThreadMessageLike & { id: string; element: ReactElement };
function transcriptRows({ rows, entering, lastAssistant, pending, thinkingSince, sendId, sentFiles, live, ...rest }: {
  rows: TimelineRow[]; entering: ReadonlySet<string>; lastAssistant?: ChatMessage; worker: boolean; pending: ChatMessage[];
  thinkingSince?: number; sendId?: string; sentFiles: ReadonlyMap<string, Attachment[]>; live?: LiveStreamState;
} & Pick<ChatProps, "mateName" | "onChatUiState" | "onOpenCard"> & { onSend?: SubmitChat }): TranscriptRow[] {
  const output: TranscriptRow[] = [], placed = new Set<string>();
  const pushMessage = (msg: ChatMessage, background?: ChatMessage[], queued = false) => output.push({
    id: messageKey(msg), role: msg.role, content: msg.text, createdAt: new Date(msg.ts),
    element: <MessageRow msg={msg} background={background} animate={queued || (msg.role !== "assistant" && entering.has(msg.id))} last={msg === lastAssistant} sentFiles={sentFiles} {...rest} />,
  });
  let background: ChatMessage[] = [];
  const flushBackground = () => {
    if (!background.length) return;
    output.push({ id: "activity:" + background[0]!.id, role: "system", content: "", element: <ActivityDrawer background={background} mateName={rest.mateName} /> });
    background = [];
  };
  for (const row of rows) {
    const owner = "msg" in row && row.msg.role !== "user" && row.msg.replyTo ? pending.find((p) => p.clientId === row.msg.replyTo && !placed.has(p.id)) : undefined;
    if (owner) {
      flushBackground();
      placed.add(owner.id);
      pushMessage(owner, undefined, true);
    }
    if ("msg" in row && row.background) {
      if (live?.wakeId && row.msg.fleetWake?.status === "pending") flushBackground();
      background.push(row.msg);
      continue;
    }
    if (!("msg" in row) || row.msg.role !== "assistant") flushBackground();
    if ("msg" in row) {
      if (rest.worker) pushMessage(row.msg, background.length ? background : undefined);
      else {
        background = background.filter((m) => m.fleetWake?.status === "quiet" || m.fleetWake?.status === "skipped");
        flushBackground();
        pushMessage(row.msg);
      }
      background = [];
    } else output.push({ id: "decision:" + (row.element.key ?? row.ts), role: "system", content: "", element: row.element });
  }
  const waiting = pending.filter((msg) => !placed.has(msg.id));
  const owner = live?.input === undefined ? undefined : waiting.find((msg) => msg.clientId === live.input);
  if (owner) pushMessage(owner, undefined, true);
  const pushWaiting = () => { for (const msg of waiting) if (msg !== owner) pushMessage(msg, undefined, true); };
  if (!live) pushWaiting();
  if (live || thinkingSince !== undefined) output.push({
    id: "live-reply", role: "assistant", status: { type: "running" }, content: live?.partialText ?? "",
    element: <MateReply live={live} thinkingSince={thinkingSince} sendId={sendId} background={background} {...rest} />,
  });
  else flushBackground();
  if (live) pushWaiting();
  return output;
}

const liveSnapshot = (state?: LiveStreamState) => state?.busy ? state : undefined;
const convertRow = ({ id, role, content, createdAt, status }: TranscriptRow): ThreadMessageLike => ({ id, role, content, createdAt, status });

function MateReply({ live: s, background, thinkingSince, sendId, onSend, worker, mateName }: { live?: LiveStreamState; background: ChatMessage[]; thinkingSince?: number; sendId?: string; mateName: string; onSend?: SubmitChat; worker?: boolean }) {
  const owned = useRef<number | undefined>(undefined), ownedInput = useRef<string | undefined>(undefined), anchor = useRef<number | undefined>(undefined);
  if (!s) { owned.current = thinkingSince; ownedInput.current = undefined; }
  else if (sendId !== undefined && s.input === sendId) {
    if (ownedInput.current !== sendId) { owned.current = thinkingSince; ownedInput.current = sendId; anchor.current = undefined; }
  } else if (ownedInput.current === undefined || s.input !== ownedInput.current) { owned.current = undefined; ownedInput.current = undefined; }
  const own = owned.current;
  if (!s || own === undefined) anchor.current = undefined;
  else if (anchor.current === undefined) anchor.current = s.startedAt;
  if (!s && thinkingSince === undefined) return background.length ? <ActivityDrawer key={background[0]!.id} background={background} mateName={mateName} /> : null;
  const atStart = !s || (!s.partialText && !s.turnContent?.length && !s.activeTools.length), local = !s || (own !== undefined && (s.startedAt === undefined || s.startedAt === anchor.current));
  const wakeChoice = s?.wakeId ? `wake:${s.wakeId}` : undefined;
  const key = wakeChoice ?? (local ? `local:${own ?? thinkingSince}` : `live:${s.startedAt ?? "pending"}`);
  return <div className="space-y-2.5 fleet-msg-enter">
    <ActivityDrawer key={key} background={background} trace={{ activity: s?.activity, tools: s?.activeTools, startedAt: local ? (own ?? thinkingSince) : s.startedAt }} choiceId={wakeChoice ?? s?.startedAt} localClock={local} thinkingActive={s?.thinkingActive || (local && thinkingSince !== undefined && atStart)} live mateName={mateName} />
    <TurnContent blocks={s?.turnContent} text={s?.partialText} onSend={onSend} worker={worker} live />
  </div>;
}

const sendFailureMessage = (err: unknown, rejected: string) => err instanceof UnconfirmedChatSend ? "Could not confirm delivery. Check the conversation before resending." : rejected;

export function ChatView(p: ChatProps) {
  const streamKey = p.streamKey ?? p.mateId, composerKey = p.composerKey ?? `chat:${p.mateId}`;
  const mateStream = useMateStream(streamKey, liveSnapshot);
  const live = p.liveStream ? liveSnapshot(p.liveStream) : mateStream, streamStartedAt = live?.startedAt, liveInput = live?.input, loadingEarlier = useRef(false);
  const chatRef = useRef<HTMLDivElement>(null), initialTail = useRef<string | undefined>(undefined);
  const [optimistic, setOptimistic] = useState<OptimisticSend[]>([]), sentFiles = useRef(new Map<string, Attachment[]>());
  const { messages, mateId, cards, inlineItems, onCardRefresh, onSnoozeCard, onUnsnoozeCard, onCardUiState, onOpenCard } = p;
  const [openId, setOpenId] = useState<string>();
  const openCard = cards?.find((card) => card.id === openId);
  const { delivered, pending, confirmed, replied } = useMemo(() => {
    const delivered: ChatMessage[] = [], pending: ChatMessage[] = [], confirmed = new Map<string, ChatMessage>(), replied = new Set<string>();
    for (const msg of messages) {
      if (msg.clientId) confirmed.set(msg.clientId, msg);
      if (msg.replyTo) replied.add(msg.replyTo);
      (isPendingDelivery(msg) || (streamStartedAt !== undefined && (msg.delivery === "withdrawn" || msg.delivery === "failed") && msg.ts >= streamStartedAt) ? pending : delivered).push(msg);
    }
    for (const { message } of optimistic) {
      if (!confirmed.has(message.clientId)) pending.push(message);
    }
    delivered.sort((a, b) => a.ts - b.ts);
    return { delivered, pending, confirmed, replied };
  }, [messages, streamStartedAt, optimistic]);
  const active = live && (p.worker || !messages.some((msg) => msg.role !== "user" && (live.input ? msg.replyTo === live.input : live.startedAt !== undefined && msg.startedAt === live.startedAt)));
  const busy = Boolean(active && !live.wakeId);
  const storedDone = useCallback(({ message }: OptimisticSend) => {
    const saved = confirmed.get(message.clientId);
    return !!saved && !(saved.role === "user" && saved.awaitingReply);
  }, [confirmed]);
  const waitsForTurn = useCallback((send: OptimisticSend) => !storedDone(send) && !replied.has(send.message.clientId), [storedDone, replied]);
  const waiting = optimistic.find((send) => waitsForTurn(send) && send.message.clientId === liveInput) ?? optimistic.find(waitsForTurn), thinkingSince = waiting?.thinkingSince, sendId = waiting?.message.clientId;
  useLayoutEffect(() => {
    if (!optimistic.some(storedDone)) return;
    setOptimistic((prev) => prev.filter((send) => !storedDone(send)));
  }, [optimistic, storedDone]);
  const decisions = inlineItems ?? noDecisions;
  const worker = p.worker === true;
  const embedCard = useMemo(() => {
    const chat = new Map(delivered.map(msg => [messageKey(msg), msg]));
    const inlineByReply = new Map<string, Set<string>>(), asks = new Map<string, ChatMessage[]>();
    let surfaced = new Set<string>();
    for (const msg of delivered) {
      if (msg.role === "user" || msg.fleetWake) surfaced = new Set();
      if (msg.role !== "assistant") continue;
      if (msg.cardId && msg.id.startsWith("inbox-")) {
        surfaced.add(msg.cardId);
        const rows = asks.get(msg.cardId) ?? [];
        rows.push(msg);
        asks.set(msg.cardId, rows);
      } else if (surfaced.size && !msg.id.startsWith("browser-")) {
        inlineByReply.set(messageKey(msg), surfaced);
        surfaced = new Set();
      }
    }
    inlineByReply.set("live-reply", surfaced);
    return (id: string, rowId: string) => {
      const card = cards?.find((candidate) => candidate.id === id);
      if (!card || inlineByReply.get(rowId)?.has(id)) return null;
      const canonical = browserHandoffMessageId(id);
      if (pendingBrowserHandoff(card) && rowId !== canonical && chat.has(canonical)) return null;
      const ts = chat.get(rowId)?.ts ?? Infinity;
      const next = asks.get(id)?.find(msg => msg.ts > ts);
      const previous = next && (next.previousCard ?? { title: card.title });
      return <ChatCard key={`${rowId}:${id}`} card={card} previous={previous} onOpen={setOpenId} />;
    };
  }, [cards, delivered]);
  const isEmpty = delivered.length === 0 && pending.length === 0 && !active && thinkingSince === undefined && !p.hasEarlier && decisions.length === 0;
  initialTail.current ??= messages.findLast((msg) => !isPendingDelivery(msg))?.id;
  const { hasEarlier, onEarlier, historyHead } = p;
  const [failedPage, setFailedPage] = useState<{ load: ChatProps["onEarlier"]; head?: string }>();
  const earlierFailed = hasEarlier && failedPage?.load === onEarlier && failedPage?.head === historyHead && failedPage !== undefined;
  const loadEarlier = useCallback((retry = false) => {
    if (!hasEarlier || !onEarlier || loadingEarlier.current || (earlierFailed && !retry)) return;
    loadingEarlier.current = true;
    void onEarlier(mateId).then(() => setFailedPage(undefined), () => setFailedPage({ load: onEarlier, head: historyHead })).finally(() => { loadingEarlier.current = false; });
  }, [hasEarlier, onEarlier, mateId, historyHead, earlierFailed]);
  const { scrollRef, contentRef, scrollToBottom, state: stick } = useStickToBottom({ initial: "instant", resize: "instant", nearBottomOffset: 47 });
  const [scrolled, setScrolled] = useState(false);
  useLayoutEffect(() => {
    const vp = scrollRef.current, content = contentRef.current;
    if (!vp || !content) { setScrolled(false); return; }
    void scrollToBottom("instant");
    const observer = new ResizeObserver((entries) => {
      if (stick.isAtBottom && entries.some((entry) => entry.target === vp)) stick.scrollTop = stick.calculatedTargetScrollTop;
      setScrolled(vp.scrollTop > 4);
    });
    observer.observe(vp);
    observer.observe(content);
    return () => observer.disconnect();
  }, [isEmpty, scrollRef, contentRef, scrollToBottom, stick]);
  useEffect(() => {
    const vp = scrollRef.current, content = contentRef.current;
    if (!hasEarlier || !vp || !content) return;
    const observer = new ResizeObserver(() => { if (vp.scrollHeight <= vp.clientHeight) loadEarlier(); });
    observer.observe(vp);
    observer.observe(content);
    return () => observer.disconnect();
  }, [hasEarlier, isEmpty, loadEarlier, scrollRef, contentRef]);
  useLayoutEffect(() => {
    const vp = scrollRef.current, content = contentRef.current;
    if (!vp || !content || CSS.supports("overflow-anchor", "auto")) return;
    let first: HTMLElement | null = null, offset = 0;
    const topOf = (row: HTMLElement) => row.getBoundingClientRect().top - vp.getBoundingClientRect().top + vp.scrollTop;
    const keepPageAnchor = () => {
      const next = content.querySelector<HTMLElement>("[data-transcript-row]:not(:empty)");
      if (first && first !== next && content.contains(first) && !stick.isAtBottom) stick.scrollTop += topOf(first) - offset;
      first = next;
      if (first) offset = topOf(first);
    };
    keepPageAnchor();
    const observer = new MutationObserver(keepPageAnchor);
    observer.observe(content, { childList: true });
    return () => observer.disconnect();
  }, [isEmpty, scrollRef, contentRef, stick]);
  const onTranscriptScroll = (vp: HTMLDivElement) => {
    setScrolled(vp.scrollTop > 4);
    if (vp.scrollTop < 240 && !stick.isNearBottom) loadEarlier();
  };
  const showScrollBottom = !stick.isAtBottom;
  const jumpToLatest = useCallback(() => {
    const vp = scrollRef.current;
    if (vp) stick.scrollTop = vp.scrollHeight;
    void scrollToBottom("instant");
  }, [scrollRef, scrollToBottom, stick]);
  const [followSubmission, setFollowSubmission] = useState(false);
  useLayoutEffect(() => {
    if (followSubmission) {
      jumpToLatest();
      setFollowSubmission(false);
    }
  }, [followSubmission, jumpToLatest]);
  const defaultStop = useCallback(() => { void api.stopChat(p.mateId); }, [p.mateId]);
  const { onSend, onReviewDraft, retryClientId } = p;
  const canCompose = Boolean(onSend || onReviewDraft);
  const stopChat = canCompose ? p.onStop ?? defaultStop : undefined;
  useEffect(() => {
    if (!busy || !stopChat) return;
    const onKeyDown = (e: KeyboardEvent) => { if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.repeat || (e.target !== document.body && !(e.target instanceof Node && chatRef.current?.contains(e.target)))) return; e.preventDefault(); stopChat(); };
    window.addEventListener("keydown", onKeyDown); return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, stopChat]);
  const isFirstMate = p.mateId === "firstmate" && !p.header;
  const issues = (p.diagnostics?.issues ?? []).filter((i) => i.severity === "error" || i.severity === "warn");
  const issueLabel = `${issues.length} ${issues.length === 1 ? "issue" : "issues"}${p.diagnosticsStale ? " (last known)" : ""}`;
  const projectCount = p.projectCount ?? 0, machineCount = p.machineCount ?? 0;
  const prompts = projectCount === 0 ? ["Check Fleet health and connected machines", "Help me connect my first project", "Show what you can do"] : ["What's the current Fleet status?", "Summarize recent work and open cards", "Check project and machine health"];
  const projectLabel = `${projectCount} ${projectCount === 1 ? "project" : "projects"}`, machineLabel = `${machineCount} ${machineCount === 1 ? "machine" : "machines"}`;
  const [sendError, setSendError] = useState<string>();
  const dock = useRef<HTMLDivElement>(null), launchTop = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    const top = launchTop.current;
    launchTop.current = undefined;
    const form = dock.current?.querySelector("form");
    if (!form || top === undefined || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const offset = top - form.getBoundingClientRect().top;
    form.animate([{ translate: `0 ${offset}px` }, { translate: "0 0" }], { duration: 360, easing: "cubic-bezier(.22,.8,.2,1)" });
  }, [isEmpty]);
  const submit = useCallback<SubmitChat>(async (text, attachments) => {
    if (!onSend) return;
    if (isEmpty) launchTop.current = dock.current?.querySelector("form")?.getBoundingClientRect().top;
    jumpToLatest();
    const clientId = retryClientId?.(text, attachments?.map((file) => file.id)) ?? newChatClientId(), started = performance.now();
    const message = { id: clientId, clientId, mateId, role: "user", text: attachedText(text, attachments ?? []), attachments, ts: Date.now() } as const;
    if (attachments?.length && p.streamKey) sentFiles.current.set(clientId, attachments);
    setOptimistic((prev) => [...prev, { message, thinkingSince: started }]);
    try {
      await onSend(text, attachments?.map((file) => file.id), clientId);
    } catch (error) {
      sentFiles.current.delete(clientId);
      setOptimistic((prev) => prev.filter((send) => send.message.clientId !== clientId));
      throw error;
    }
  }, [mateId, onSend, retryClientId, p.streamKey, jumpToLatest, isEmpty]);
  const draftComposer = useComposerDraft(composerKey);
  const submitDraft = (text: string, source: "draft" | "voice" = "draft") => {
    const sent = draftComposer.getSnapshot(), dictated = source === "voice";
    if (!canCompose || (!dictated && (sent.uploading || (!text.trim() && !sent.files?.length)))) return;
    if (onReviewDraft) {
      if (dictated) draftComposer.appendTranscript(text);
      else if (text !== sent.text && !draftComposer.setDraft(text, sent)) return;
      setSendError(undefined);
      onReviewDraft();
      return;
    }
    if (!dictated && !draftComposer.setDraft("", sent, { files: [], error: undefined })) return;
    setSendError(undefined);
    void submit(dictated ? text : text.trim(), dictated ? undefined : sent.files).catch((err) => {
      if (dictated) draftComposer.appendTranscript(text);
      else draftComposer.restoreFailedSend(sent);
      setSendError(sendFailureMessage(err, "Message not sent. Your draft is ready to resend."));
    });
  };
  const animateAfterId = initialTail.current;
  const timeline = useMemo(() => {
    const anchor = delivered.findIndex((msg) => msg.id === animateAfterId);
    const rows = delivered.filter((msg) => !isHiddenMessage(msg)).map((msg) => ({ ts: msg.ts, msg, background: isBackgroundMessage(msg) }));
    return {
      rows: decisions.length ? [...rows, ...decisions].sort((a, b) => a.ts - b.ts) : rows,
      entering: new Set(anchor < 0 ? [] : delivered.slice(anchor + 1).map((msg) => msg.id)),
      lastAssistant: delivered.findLast((msg) => msg.role === "assistant"),
    };
  }, [delivered, decisions, animateAfterId]);
  const liveBlocks = active ? live.turnContent : undefined;
  const { ordered, cardsAfterPart } = useMemo(() => {
    const cardsAfterPart = new Map<string, ReactElement[]>(), ordered: TimelineRow[] = [];
    let blocks = liveBlocks;
    for (let i = timeline.rows.length - 1; i >= 0; i--) {
      const row = timeline.rows[i]!, msg = "msg" in row ? row.msg : undefined;
      if (msg?.afterPartId && msg.cardId && blocks?.some(b => b.type === "text" && b.partId === msg.afterPartId)) {
        const card = embedCard(msg.cardId, messageKey(msg));
        if (card) {
          const group = cardsAfterPart.get(msg.afterPartId) ?? [];
          group.unshift(card);
          cardsAfterPart.set(msg.afterPartId, group);
          continue;
        }
      }
      ordered.push(row);
      blocks = msg?.turnContent;
    }
    return { ordered: ordered.reverse(), cardsAfterPart };
  }, [timeline.rows, liveBlocks, embedCard]);
  const rows = transcriptRows({ ...timeline, rows: ordered, pending, thinkingSince, sendId, sentFiles: sentFiles.current, live: active ? live : undefined, worker, mateName: p.mateName, onOpenCard: p.onOpenCard, onChatUiState: p.onChatUiState, onSend: onSend ? submit : undefined });
  const rowById = new Map(rows.map((row) => [row.id, row]));
  const dispatch = (message: AppendMessage) => submitDraft(message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join(""));
  const queueItems = (mode: "steer" | "followUp"): QueueItemState[] => pending.filter((msg) => msg.delivery === mode).map((msg) => ({ id: msg.id, prompt: msg.text, parts: [{ type: "text", text: msg.text }] }));
  const runtime = useExternalStoreRuntime({
    messages: rows, convertMessage: convertRow, isRunning: busy,
    isSendDisabled: !canCompose || !!draftComposer.draft.uploading,
    onNew: async (message) => dispatch(message),
    queue: {
      items: queueItems("followUp"), steerItems: queueItems("steer"),
      enqueue: dispatch, steer: dispatch,
      move: () => {}, edit: () => {}, remove: (id) => { if (onSend) { if (p.onWithdraw) p.onWithdraw(id); else void api.withdrawChat(mateId, id); } },
    },
    onCancel: async () => stopChat?.(),
  });
  const composer = <ChatComposer key={composerKey} composer={draftComposer} runtime={runtime} label={p.composerLabel ?? "Message " + p.mateName} busy={busy} submit={submitDraft} sendVoice={(text) => submitDraft(text, "voice")} notice={sendError} />;
  return <AssistantRuntimeProvider runtime={runtime}><ThreadPrimitive.Root {...(canCompose && attachmentEvents(draftComposer.upload))} ref={chatRef} className="fleet-chat @container relative flex flex-col h-full min-w-0">
    {p.header ? p.header(scrolled) : (
      <header className={`h-14 shrink-0 px-4 sm:px-7 flex items-center justify-between gap-2 border-b transition-colors duration-200 ${scrolled ? "border-[var(--border-hairline)]" : "border-transparent"}`}>
        <div className="flex items-center gap-2 min-w-0">
          <SidebarOpenButton />
          <h1 className="text-[16px] font-semibold tracking-tight text-[var(--text-primary)] truncate">{p.mateName}</h1>
        </div>
        {isFirstMate && (p.onOpenSettings || p.onFork) && (
          <div className="flex shrink-0 items-center gap-1">
            {p.onOpenSettings && issues.length > 0 && <Button variant="plain" onClick={() => p.onOpenSettings!("general")} aria-label={issueLabel} title={issueLabel} className="fleet-press inline-flex items-center gap-1.5 rounded-lg px-1.5 @min-[28rem]:px-2.5 py-1.5 text-[13px] text-[var(--warn)] hover:bg-[var(--warn-soft)]"><StatusDot tone={issues.some((i) => i.severity === "error") ? "danger" : "warn"} /><span className="hidden @min-[28rem]:inline">{issueLabel}</span></Button>}
            {p.onFork && <Button variant="plain" onClick={p.onFork} title="Fork session into parallel 1-on-1 chat" aria-label="Fork session" className="fleet-press inline-flex size-9 @min-[28rem]:h-8 @min-[28rem]:w-auto items-center justify-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] @min-[28rem]:px-2.5 text-[12.5px] font-medium text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"><GitFork aria-hidden="true" className="size-3.5" /><span className="hidden @min-[28rem]:inline">Fork</span></Button>}
            {p.onOpenSettings && <Button variant="plain" onClick={() => p.onOpenSettings!("projects")} title={`${projectLabel} · ${machineLabel} - project settings`} aria-label="Open project settings" className="fleet-press inline-flex h-11 md:h-8 items-center gap-1.5 rounded-full px-2.5 text-[12.5px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"><SlidersHorizontal aria-hidden="true" className="hidden size-3.5 @min-[24rem]:block" /><span className="whitespace-nowrap text-left leading-tight"><span className="block @min-[28rem]:inline">{projectLabel}</span><span className="hidden @min-[28rem]:inline"> · </span>{machineLabel}</span></Button>}
          </div>
        )}
      </header>
    )}
    <div className={`flex min-h-0 flex-1 flex-col ${isEmpty ? "fleet-welcome items-center justify-center gap-6 overflow-y-auto px-5 pb-14 sm:px-7" : ""}`}>
      {isEmpty ? (
        p.emptyState !== undefined ? p.emptyState : (
          <div className="w-full max-w-[var(--chat-max-w)] space-y-2 text-center">
            <h2 className="text-[28px] sm:text-[32px] font-semibold tracking-tight text-[var(--text-primary)]">{isFirstMate ? "What are we working on, captain?" : p.mateName}</h2>
            {isFirstMate ? (
              projectCount === 0
                ? <p className="text-[15px] text-[var(--text-muted)] max-w-lg mx-auto leading-relaxed">No projects connected yet. Tell me a repo name or URL to clone one in, or <Button variant="link" onClick={() => p.onOpenSettings?.("projects")} className="text-[var(--text-primary)] underline-offset-4 hover:text-[var(--brand)] transition-colors">configure in Settings</Button>.</p>
                : <p className="text-[14.5px] text-[var(--text-muted)]">{projectLabel} across {machineLabel}.</p>
            ) : (
              <p className="text-[14.5px] text-[var(--text-muted)]">Start a conversation with {p.mateName}.</p>
            )}
          </div>
        )
      ) : <ThreadPrimitive.Viewport ref={scrollRef} autoScroll={false} scrollToBottomOnRunStart={false} scrollToBottomOnInitialize={false} scrollToBottomOnThreadSwitch={false} onScroll={(e) => onTranscriptScroll(e.currentTarget)} style={{ overflowAnchor: stick.isAtBottom ? "none" : "auto" }} tabIndex={0} className="flex-1 overflow-y-auto overflow-x-hidden overscroll-y-none px-5 sm:px-7 flex flex-col">
        <div ref={contentRef} className="fleet-transcript mx-auto w-full max-w-[var(--chat-max-w)] pt-5 pb-14 space-y-7">
          {earlierFailed && <p role="alert" className="text-center text-[13px] text-[var(--text-muted)]">Could not load earlier messages. <Button variant="link" onClick={() => loadEarlier(true)} className="underline-offset-4">Retry</Button></p>}
          <ActivityTranscript key={streamKey}>
            <CardsAfterPart.Provider value={cardsAfterPart}>
              <ThreadPrimitive.Messages>{({ message }) => <MessagePrimitive.Root data-transcript-row className="empty:hidden">
                <FleetOpenUiHost.Provider value={worker ? {} : { card: (id) => embedCard(id, message.id) }}>{rowById.get(message.id)?.element}</FleetOpenUiHost.Provider>
              </MessagePrimitive.Root>}</ThreadPrimitive.Messages>
            </CardsAfterPart.Provider>
          </ActivityTranscript>
          <div className="h-1" />
        </div>
        <div className="sticky bottom-0 z-20 h-0 shrink-0 self-center">
          <IconButton size="auto" onClick={jumpToLatest} data-visible={showScrollBottom ? "true" : "false"} inert={!showScrollBottom} aria-hidden={!showScrollBottom} aria-label="Jump to latest" title="Jump to latest" className="fleet-scroll-btn fleet-press absolute left-1/2 -top-16 inline-flex h-9 w-9 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:bg-[var(--bg-elevated)] hover:border-[var(--border-strong)]" style={{ boxShadow: "var(--shadow-floating)" }}><ArrowDown className="h-4 w-4" /></IconButton>
        </div>
      </ThreadPrimitive.Viewport>}
      {canCompose && <div ref={dock} className="relative w-full shrink-0">
        <div className={isEmpty ? undefined : "fleet-composer-fade px-5 sm:px-7 pb-5 pt-4 -mt-6"}>{composer}</div>
      </div>}
      {onSend && isEmpty && isFirstMate && <div className="fleet-prompts flex w-full max-w-[var(--chat-max-w)] flex-wrap items-center justify-center gap-2 pt-1">{prompts.map((prompt) => <Button variant="plain" key={prompt} onClick={() => { setSendError(undefined); void submit(prompt).catch((err) => setSendError(sendFailureMessage(err, "Message not sent. Try again."))); }} className="fleet-press rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 px-3.5 py-1.5 text-[13px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)]">{prompt}</Button>)}</div>}
    </div>
  </ThreadPrimitive.Root>
    {openCard && onCardRefresh && onSnoozeCard && onCardUiState && <ChatCardDialog key={openCard.id} snapshot={openCard} onDismiss={() => setOpenId(undefined)} onRefresh={() => { setFollowSubmission(true); return onCardRefresh(); }} onSnooze={onSnoozeCard} onUnsnooze={onUnsnoozeCard} onUiStateChange={onCardUiState} onOpenCard={onOpenCard} />}
  </AssistantRuntimeProvider>;
}
