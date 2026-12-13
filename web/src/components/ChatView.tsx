import { Component, Fragment, memo, createContext, useContext, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from "react";
import ReactMarkdown, { type ExtraProps } from "react-markdown";
import remarkGfm from "remark-gfm";
import { ArrowDown, ArrowUp, Check, ChevronRight, Copy, SlidersHorizontal, Terminal, Wrench } from "lucide-react";
import { serverNow, useMateStream } from "../liveStream.ts";
import { api, newChatClientId, UnconfirmedChatSend } from "../api.ts";
import { attachedText, displayText, type Attachment } from "../../../src/attachments.ts";
import { useChatScroll } from "../useChatScroll.ts";
import { AttachmentChips, AttachmentPicker, attachmentEvents } from "./Attachments.tsx";
import { VoiceMic, type VoiceMicHandle, type VoicePhase } from "./VoiceMic.tsx";
import { useComposerDraft } from "../composerDrafts.ts";
import type { CanvasAnnotation, CaptainAnswer, CaptainDecision, Card, ChatMessage, ChatToolTrace, ChatTurnBlock, DiagnosticsReport, StructuredAction } from "../types.ts";
import { GenerativeUI } from "./GenerativeUI.tsx";
import { DecisionCardSurface } from "./DecisionCardSurface.tsx";
import { Chevron, Collapsible, ShimmerText, SidebarOpenButton, StatusDot } from "./ui.tsx";
import { chatCopyText as msgCopyText, isBackgroundMessage } from "../../../src/harness/chatTranscript.ts";
import { bindInlineDecisions, placeDecisions, type ResolvedDecision } from "../inlineDecisions.ts";

interface ChatProps {
  mateId: string; mateName: string; messages: ChatMessage[]; cards?: Card[]; captainDecisions?: CaptainDecision[]; previousReplyTs?: number; hasEarlier?: boolean; historyHead?: string; onEarlier?: (mateId: string) => Promise<void>;
  streamKey?: string; composerLabel?: string; composerKey?: `chat:${string}` | `card:${string}`; onStop?: () => void;
  header?: (scrolled: boolean) => ReactNode; emptyState?: ReactNode; inlineItems?: DecisionRow[];
  diagnostics?: DiagnosticsReport; projectCount?: number; machineCount?: number;
  onSend: (text: string, attachments?: string[], clientId?: string) => Promise<void>;
  onChatUiState?: (messageId: string, patch: Record<string, unknown>) => Promise<void>;
  onResolveCard?: (cardId: string, payload: CaptainAnswer) => Promise<void>;
  onSnoozeCard?: (cardId: string, durationMs: number | null, reason: string) => Promise<void>;
  onUnsnoozeCard?: (cardId: string) => Promise<void>;
  onCardUiState?: (cardId: string, patch: Record<string, unknown>, promptId?: string) => Promise<Card | void>;
  onOpenCard?: (cardId: string) => void;
  onOpenSettings?: (tab?: "general" | "projects" | "machines" | "lanes" | "models") => void;
  onOpenFleetSetup?: (tab: NonNullable<StructuredAction["settings"]>, id?: string) => void;
}
type SubmitChat = (text: string, files?: Attachment[]) => Promise<void>;
export const ChatSubmit = createContext<SubmitChat | undefined>(undefined);
type FleetNav = Pick<ChatProps, "onOpenCard" | "onOpenFleetSetup">;
type DecisionHandlers = Pick<ChatProps, "onResolveCard" | "onSnoozeCard" | "onUnsnoozeCard" | "onCardUiState" | "onOpenCard">;
type FleetTool = { tool: ChatToolTrace; actions: readonly StructuredAction[] };
const renderDecisionCard = (d: ResolvedDecision, h: DecisionHandlers) => (
  <DecisionCardSurface key={`decision-${d.seq}`} card={d.card} resolved={d.resolved} onResolve={h.onResolveCard!} onSnooze={h.onSnoozeCard!} onUnsnooze={h.onUnsnoozeCard} onUiStateChange={h.onCardUiState!} onOpenCard={h.onOpenCard} />
);
const fmtDur = (ms?: number) => (!ms || ms < 100 ? "<0.1s" : ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`);
const chatTime = new Intl.DateTimeFormat([], { hour: "numeric", minute: "2-digit" });
const fmtTime = (ts?: number) => ts ? chatTime.format(ts) : "";

function CopyButton({ text, label = "Copy", compact = false }: { text: string; label?: string; compact?: boolean }) {
  const [copied, setCopied] = useState(false);
  return <button type="button" onClick={async () => { try { await navigator.clipboard.writeText(text); setCopied(true); window.setTimeout(() => setCopied(false), 1600); } catch {} }} title={copied ? "Copied" : label} aria-label={copied ? "Copied" : label} className={`fleet-press inline-flex items-center gap-1.5 rounded-lg text-[12px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer ${compact ? "p-1.5" : "px-2 py-1"}`}>{copied ? <Check className="h-3.5 w-3.5 text-[var(--ok)] fleet-pop-in" /> : <Copy className="h-3.5 w-3.5" />}{!compact && <span>{copied ? "Copied" : label}</span>}</button>;
}

const MarkdownDecisions = createContext<{ placements: ReadonlyMap<string, ResolvedDecision>; handlers: DecisionHandlers } | null>(null);

function MarkdownDiv({ node, children, ...props }: React.ComponentProps<"div"> & ExtraProps) {
  const context = useContext(MarkdownDecisions), decision = context?.placements.get(String(node?.properties.fleetDecision));
  return decision && context ? <div className="fleet-inline-decision py-1">{renderDecisionCard(decision, context.handlers)}</div> : <div {...props}>{children}</div>;
}

const MarkdownProse = memo(function MarkdownProse({ text, streaming = false, placement, decisionHandlers }: { text: string; streaming?: boolean; placement?: ReturnType<typeof placeDecisions>; decisionHandlers?: DecisionHandlers }) {
  if (streaming) return <div className="fleet-prose whitespace-pre-wrap break-words">{text}<span className="fleet-streaming-dot" aria-hidden="true" /></div>;
  return <MarkdownDecisions.Provider value={placement && decisionHandlers ? { placements: placement.placements, handlers: decisionHandlers } : null}><div className="fleet-prose"><ReactMarkdown remarkPlugins={placement ? [remarkGfm, placement.plugin] : [remarkGfm]} components={{
    div: MarkdownDiv,
    code({ className, children, ...props }) {
      const match = /language-([\w-]+)/u.exec(className || ""), raw = String(children).replace(/\n$/u, "");
      if (match || String(children).endsWith("\n")) return <div className="my-3.5 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-inset)] overflow-hidden"><div className="flex items-center justify-between px-4 py-2 border-b border-[var(--border-hairline)] bg-[var(--bg-elevated)]/45"><span className="font-mono text-[12px] text-[var(--text-muted)]">{match?.[1] || "text"}</span><CopyButton text={raw} label="Copy code" /></div><pre className="p-4 overflow-x-auto font-mono text-[13.5px] leading-[1.65] text-[var(--text-primary)] m-0"><code>{raw}</code></pre></div>;
      return <code className="fleet-inline-code" {...props}>{children}</code>;
    },
    pre: ({ children }) => <>{children}</>,
    a: ({ href, children, ...props }) => <a href={href} target="_blank" rel="noreferrer" {...props}>{children}</a>,
    table: ({ children, ...props }) => <div className="fleet-table-wrap"><table {...props}>{children}</table></div>,
  }}>{placement?.text ?? text}</ReactMarkdown></div></MarkdownDecisions.Provider>;
});

function ToolDetails({ tool }: { tool: ChatToolTrace }) {
  const [full, setFull] = useState(false);
  return <div className="border-t border-[var(--border-hairline)] bg-[var(--bg-inset)] p-3 space-y-2.5">
    {tool.input && <div><div className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)] mb-1">{tool.name === "bash" ? "Command" : "Input"}</div><pre className="m-0 font-mono text-[12.5px] leading-relaxed text-[var(--text-primary)] whitespace-pre-wrap break-words max-h-52 overflow-y-auto">{tool.input}</pre></div>}
    {tool.output && <div><div className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)] mb-1">Output</div><pre className="m-0 font-mono text-[12.5px] leading-relaxed text-[var(--text-secondary)] whitespace-pre-wrap break-words max-h-64 overflow-y-auto">{full || tool.output.length <= 1600 ? tool.output : `${tool.output.slice(0, 1600)}...`}</pre>{tool.output.length > 1600 && <button type="button" className="mt-1.5 text-xs underline text-[var(--text-muted)] hover:text-[var(--text-secondary)] cursor-pointer" onClick={() => setFull((v) => !v)}>{full ? "Show less" : "Show full output"}</button>}</div>}
  </div>;
}

function ToolStepItem({ tool }: { tool: ChatToolTrace }) {
  const [expanded, setExpanded] = useState(false), hasDetails = Boolean(tool.input || tool.output);
  return <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] overflow-hidden transition-colors">
    <button type="button" disabled={!hasDetails} onClick={() => hasDetails && setExpanded((v) => !v)} className="w-full flex items-center justify-between gap-2 px-3 py-2 text-left hover:bg-[var(--bg-hover)] transition-colors cursor-pointer disabled:cursor-default">
      <div className="flex items-center gap-2 min-w-0">{tool.status === "running" ? <StatusDot tone="brand" pulse /> : tool.name === "bash" ? <Terminal className="h-3.5 w-3.5 text-[var(--text-muted)] shrink-0" /> : <Wrench className="h-3.5 w-3.5 text-[var(--text-muted)] shrink-0" />}<ShimmerText active={tool.status === "running"} className="font-mono text-[12.5px] text-[var(--text-primary)] truncate">{tool.summary || tool.name}</ShimmerText></div>
      <div className="flex items-center gap-2 shrink-0">{tool.durationMs !== undefined && <span className="font-mono text-[11.5px] text-[var(--text-muted)] tabular-nums">{fmtDur(tool.durationMs)}</span>}{tool.status !== "running" && <StatusDot tone={tool.status === "error" ? "danger" : "ok"} />}{hasDetails && <Chevron open={expanded} className="text-[var(--text-muted)]" />}</div>
    </button>
    {hasDetails && <Collapsible open={expanded}><div className={expanded ? undefined : "invisible"}><ToolDetails tool={tool} /></div></Collapsible>}
  </div>;
}

const ActivityChoices = createContext<Set<string | number> | null>(null);
function ActivityTranscript({ children }: { children: ReactNode }) { const [choices] = useState(() => new Set<string | number>()); return <ActivityChoices.Provider value={choices}>{children}</ActivityChoices.Provider>; }

type Trace = Pick<ChatMessage, "activity" | "thinking" | "tools" | "startedAt"> & { choiceId?: number };

function orderedSteps({ activity, thinking, tools = [] }: Trace): (string | ChatToolTrace)[] {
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

function ActivityDrawer({ background = [], trace, mateName, live, localClock, thinkingActive, ...nav }: {
  background?: ChatMessage[]; trace?: Trace; mateName: string; live?: boolean; localClock?: boolean; thinkingActive?: boolean;
} & FleetNav) {
  const choices = useContext(ActivityChoices), startedAt = trace?.startedAt, first = background[0];
  const owned = background.find((m) => !m.fleetWake && m.startedAt !== undefined);
  const backgroundId = owned?.startedAt ?? (first?.fleetWake ? first.id : first?.startedAt ?? first?.id);
  const id = !trace ? backgroundId : live && trace.choiceId === undefined && startedAt !== undefined ? `local:${startedAt}` : trace.choiceId ?? startedAt ?? backgroundId;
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
  const count = background.reduce((n, m) => n + (m.tools?.length ?? 0), trace?.tools?.length ?? 0);
  const hasThinking = (t: Trace) => t.thinking?.trim() || t.activity?.some((b) => b.type === "thinking");
  const thought = (trace && hasThinking(trace)) || background.some(hasThinking);
  if (!live && !thought && !count && !wakes.length) return null;
  const active = trace?.tools?.find((t) => t.status === "running");
  const status = active ? (active.actions?.length ? "Working" : active.summary || active.name) : thinkingActive || thought ? "Thinking" : "Working";
  const label = live ? status + (elapsed >= 1000 ? ` · ${fmtDur(elapsed)}` : "")
    : "Thinking" + (count ? ` · ${count} ${count === 1 ? "step" : "steps"}` : "");
  const time = wakes.length ? chatTime.formatRange(wakes[0]!.ts, wakes.at(-1)!.ts).replace(/\s*\u2013\s*/gu, "-") : "";
  const toggle = () => {
    if (id !== undefined) { if (open) choices?.delete(id); else choices?.add(id); }
    setState(open ? "closed" : "open");
  };
  const steps = (source: Trace, prefix: string) => orderedSteps(source).map((step, index, all) => {
    if (typeof step !== "string") return step.actions?.length
      ? <FleetToolChips key={prefix + step.id} tool={step} actions={step.actions} {...nav} />
      : <ToolStepItem key={prefix + step.id} tool={step} />;
    return <div key={`${prefix}:thought:${index}`} className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3.5 py-3">
      <div className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)] mb-1.5">Thinking</div>
      <div ref={live && source === trace && index === all.length - 1 ? boxRef : undefined} className="text-[13.5px] leading-relaxed text-[var(--text-secondary)] whitespace-pre-wrap [overflow-wrap:anywhere] max-h-64 overflow-y-auto">{step}</div>
    </div>;
  });
  return <div data-activity-drawer={live ? "live" : "history"} className={trace ? "mb-2.5" : undefined}>
    <button type="button" onClick={toggle} aria-expanded={open} className={`fleet-press inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 -ml-2.5 text-left text-[13.5px] font-medium text-[var(--text-muted)] hover:text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer ${time ? "w-[calc(100%+1.25rem)]" : "max-w-full"}`}>
      {live ? <StatusDot tone="brand" pulse /> : <Chevron open={open} />}
      <ShimmerText active={Boolean(live)} className="truncate">{label}</ShimmerText>
      {live && <Chevron open={open} />}
      {time && <span className="ml-auto max-w-[52%] shrink-0 truncate pl-1.5 text-[11.5px] font-normal tabular-nums">{time}</span>}
    </button>
    <Collapsible open={open}>{state !== "initial" && <div className={`pt-2 pb-1 ml-1 pl-3.5 border-l border-[var(--border-subtle)] space-y-2.5 ${open ? "" : "invisible"}`}>
      {background.map((msg) => <Fragment key={msg.id}>
        {msg.fleetWake && <FleetWakeRow msg={msg} wake={msg.fleetWake} mateName={mateName} />}
        {steps(msg, msg.id)}
      </Fragment>)}
      {trace && steps(trace, "turn")}
    </div>}</Collapsible>
  </div>;
}

function FleetToolChips({ tool, actions, onOpenCard, onOpenFleetSetup }: FleetTool & FleetNav) {
  const [open, setOpen] = useState(false), hasDetails = Boolean(tool.input || tool.output);
  return <div>
    <div className="flex flex-wrap items-center gap-1.5">
      {actions.map((a, i) => {
        const navigate = a.cardId && onOpenCard ? () => onOpenCard(a.cardId!) : a.settings && onOpenFleetSetup ? () => onOpenFleetSetup(a.settings!, a.targetId) : undefined;
        const tone = a.tone === "error" ? "border-[var(--danger)] bg-[var(--danger-soft)] text-[var(--danger)]" : a.tone === "quiet" ? "border-[var(--border-hairline)] text-[var(--text-muted)]" : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]";
        const style = `inline-flex max-w-full items-center gap-2 rounded-full border px-3 py-1 text-left text-[12.5px] ${tone}`, label = <span className="break-words min-w-0">{a.text}</span>;
        return navigate ? <button key={i} type="button" className={`fleet-press cursor-pointer hover:bg-[var(--bg-hover)] ${style}`} onClick={navigate}>{label}</button> : <span key={i} className={style}>{label}</span>;
      })}
      {hasDetails && <button type="button" className="fleet-press shrink-0 rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] cursor-pointer" aria-expanded={open} aria-label="Fleet command details" title="Fleet command details" onClick={() => setOpen(!open)}><Chevron open={open} /></button>}
    </div>
    {hasDetails && <Collapsible open={open}><div className={`mt-1.5 overflow-hidden rounded-xl border border-[var(--border-hairline)] ${open ? "" : "invisible"}`}><ToolDetails tool={tool} /></div></Collapsible>}
  </div>;
}

function formatChatAnnotations(annotations: CanvasAnnotation[], reply?: string, uiState?: Record<string, unknown>): string {
  const lines: string[] = [];
  if (reply?.trim()) lines.push(reply.trim());
  if (annotations.length) {
    lines.push("Annotations on visual:");
    annotations.forEach((a, i) => lines.push(`${i + 1}. [${a.targetLabel}]${a.quote ? ` ("${a.quote}")` : ""}: ${a.comment}`));
  }
  if (uiState && Object.keys(uiState).length) lines.push(`Interactive state: ${JSON.stringify(uiState)}`);
  return lines.join("\n");
}

function chatVisual({ openui, canvas, uiState }: NonNullable<ChatMessage["ui"]>, mateName?: string, onSend?: SubmitChat, onStateChange?: (p: Record<string, unknown>) => void, partId?: string) {
  const prefix = partId === undefined ? "" : partId + "/";
  return <GenerativeUI
    key={partId}
    openui={openui}
    canvas={canvas}
    uiState={prefix ? Object.fromEntries(Object.entries(uiState ?? {}).filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k.slice(prefix.length), v])) : uiState}
    onStateChange={(patch) => onStateChange?.(prefix ? Object.fromEntries(Object.entries(patch).map(([k, v]) => [prefix + k, v])) : patch)}
    annotatable={Boolean(onSend)}
    targetMateLabel={mateName ?? "First Mate"}
    onIterate={onSend ? async ({ annotations, reply, uiState }) => { await onSend(formatChatAnnotations(annotations, reply, uiState)); } : undefined}
  />;
}

function TurnContent({ blocks = [], text, live, state, patch, mateName, onSend, inlineDecisions, decisionHandlers }: { state?: Record<string, unknown>; patch?: (p: Record<string, unknown>) => void; blocks?: ChatTurnBlock[]; text?: string; live?: boolean; mateName?: string; onSend?: SubmitChat; inlineDecisions?: ReadonlyMap<string, ResolvedDecision>; decisionHandlers?: DecisionHandlers }) {
  const renderedDecisions = new Set<number>();
  const renderProse = (rawText: string, key: string | number, streaming = false) => {
    const placement = inlineDecisions?.size && !streaming ? placeDecisions(rawText, (id) => {
      const decision = inlineDecisions.get(id);
      if (!decision || renderedDecisions.has(decision.seq)) return;
      renderedDecisions.add(decision.seq);
      return decision;
    }) : undefined;
    return <MarkdownProse key={key} text={rawText} streaming={streaming} placement={placement} decisionHandlers={decisionHandlers} />;
  };
  return <div className="space-y-3">
    {blocks.map((b, i) => b.type === "visual" ? chatVisual({ ...b.payload, uiState: state }, mateName, onSend, patch, b.partId)
      : b.type === "text" ? renderProse(b.text, b.partId ?? i) : null)}
    {text ? renderProse(text, "tail", live) : null}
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
      {firstNote && <span className="min-w-0 basis-full truncate pl-[18px] text-[var(--text-secondary)] group-open/wake:hidden @min-[32rem]:flex-1 @min-[32rem]:pl-0 @min-[32rem]:before:mr-1 @min-[32rem]:before:content-['·'] @min-[32rem]:before:opacity-60">{firstNote}</span>}
    </summary>
    <div className="mt-1.5 ml-1.5 space-y-1.5 border-l border-[var(--border-hairline)] py-0.5 pl-3 leading-relaxed [overflow-wrap:anywhere]">
      {wake.status === "skipped" && <p><strong className="font-medium text-[var(--text-secondary)]">Skip reason:</strong> {wake.reason}</p>}
      <p className="whitespace-pre-wrap text-[var(--text-secondary)]">{msg.text}</p>
    </div>
  </details>;
}

const isHiddenMessage = (m: ChatMessage) => !m.fleetWake && (m.role === "system"
  ? (m.id.endsWith("-card") && !!m.cardId && m.text.startsWith(`Dispatched ${m.cardId}: `)) || m.text.startsWith("Background board update for ")
  : m.role === "assistant" && !msgCopyText(m) && !m.tools?.length && !m.thinking && !m.activity?.length && !m.ui && !!m.turnContent?.length && m.turnContent.every((b) => b.type === "card"));
const isPendingDelivery = (m: ChatMessage) => m.delivery === "steer" || m.delivery === "followUp";
const messageKey = (m: ChatMessage) => m.clientId ?? m.id;
type OptimisticSend = { message: ChatMessage & { clientId: string }; thinkingSince: number };
const MessageRow = memo(function MessageRow({ msg, background, mateName, animate, last, onOpenCard, onOpenFleetSetup, onChatUiState, onSend, sentFiles, inlineDecisions, decisionHandlers }: { sentFiles?: ReadonlyMap<string, Attachment[]>; msg: ChatMessage; background?: ChatMessage[]; mateName: string; animate: boolean; last: boolean; inlineDecisions?: ReadonlyMap<string, ResolvedDecision>; decisionHandlers?: DecisionHandlers } & FleetNav & Pick<Partial<ChatProps>, "onChatUiState"> & { onSend?: SubmitChat }) {
  const enter = animate ? "fleet-msg-enter" : "";
  const drawer = <ActivityDrawer background={background} trace={msg} mateName={mateName} onOpenCard={onOpenCard} onOpenFleetSetup={onOpenFleetSetup} />;
  if (msg.role === "system") {
    return <>{drawer}<div className={`flex justify-center ${enter}`}><button type="button" disabled={!msg.cardId || !onOpenCard} onClick={() => msg.cardId && onOpenCard?.(msg.cardId)} className="fleet-press inline-flex max-w-full items-center gap-2 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3.5 py-1 text-left text-[12.5px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:border-[var(--border-subtle)] disabled:cursor-default cursor-pointer"><span className="break-words">{msg.text}</span></button></div></>;
  }
  if (msg.role === "user") {
    const reply = msg.cardReply;
    const sent = msg.attachments?.length ? undefined : sentFiles?.get(msg.clientId ?? ""), files = msg.attachments?.length ? msg.attachments : sent;
    const lines = msg.text.split("\n"), footer = sent ? lines.length - sent.length - 1 : -1;
    const body = footer >= 0 && lines[footer] === "Attached files:" && lines.slice(footer + 1).every((line) => line.startsWith("- ")) ? lines.slice(0, footer).join("\n").trimEnd() : displayText(msg.text, files ?? []);
    return <div className={`group flex flex-col items-end ${enter}`}>
      <div className="fleet-user-message max-w-[88%] sm:max-w-[72%] whitespace-pre-wrap break-words">
        {reply && !reply.kind && <div className="mb-1 text-[11.5px] font-medium leading-snug text-[var(--text-secondary)]">From card {reply.id} · {reply.title}</div>}
        {reply?.kind
          ? <div><span className="font-medium text-[var(--text-secondary)]">{reply.kind === "picked" ? "You picked:" : "You decided:"}</span>{body ? ` ${body}` : ""}</div>
          : body}
        <AttachmentChips files={files} />
        {reply?.kind && <div className="mt-1 whitespace-normal text-[11.5px] leading-snug text-[var(--text-muted)] [overflow-wrap:anywhere]">
          <span className="font-mono">{reply.id}</span> · {reply.title}
        </div>}
      </div>
      {msg.delivery && <small className="text-[var(--text-muted)]">{msg.delivery === "steer" ? <><span aria-hidden="true" className="mr-1.5 inline-block h-1.5 w-1.5 rounded-full bg-current align-middle opacity-60" />Steering · delivered at next step</> : msg.delivery === "followUp" ? "Queued · after this turn" : msg.delivery === "failed" ? "Not sent" : "Withdrawn"}{isPendingDelivery(msg) && <button type="button" className="ml-2 underline" onClick={() => void api.withdrawChat(msg.mateId, msg.id)}>Remove</button>}</small>}
      <div className="mt-1 flex items-center gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity duration-150"><CopyButton text={msg.text} label="Copy message" compact /></div>
    </div>;
  }
  const copy = msgCopyText(msg), time = fmtTime(msg.ts);
  const patch = (p: Record<string, unknown>) => void onChatUiState?.(msg.id, p);
  return <div className={`group space-y-3 ${enter}`}>
    <div>{drawer}<TurnContent blocks={msg.turnContent} state={msg.ui?.uiState} patch={patch} text={msg.turnContent ? undefined : msg.text} mateName={mateName} onSend={onSend} inlineDecisions={inlineDecisions} decisionHandlers={decisionHandlers} /></div>
    {(msg.ui?.openui || msg.ui?.canvas) && chatVisual(msg.ui, mateName, onSend, patch)}
    {copy && <div className={`flex items-center gap-2 pt-0.5 -ml-1.5 transition-opacity duration-150 ${last ? "opacity-100" : "opacity-0 group-hover:opacity-100 focus-within:opacity-100"}`}><CopyButton text={copy} label="Copy response" compact />{time && <span className="text-[11.5px] text-[var(--text-muted)] tabular-nums">{time}</span>}</div>}
  </div>;
});

type DecisionRow = { ts: number; element: ReactElement };
const ChatMessages = memo(function ChatMessages({ messages, decisions, inlineByMessage, decisionHandlers, animateAfterId, streamKey, pending, thinkingSince, sendId, sentFiles, ...rest }: { messages: ChatMessage[]; decisions: DecisionRow[]; inlineByMessage: ReadonlyMap<string, ReadonlyMap<string, ResolvedDecision>>; decisionHandlers: DecisionHandlers; animateAfterId?: string; streamKey: string; pending: ChatMessage[]; thinkingSince?: number; sendId?: string; sentFiles?: ReadonlyMap<string, Attachment[]> } & Pick<ChatProps, "mateName"> & FleetNav & Pick<Partial<ChatProps>, "onChatUiState"> & { onSend?: SubmitChat }) {
  const streamBusy = useMateStream(streamKey, (s) => !!s?.busy), liveInput = useMateStream(streamKey, (s) => (s?.busy ? s.input : undefined));
  const anchor = animateAfterId ? messages.findIndex((m) => m.id === animateAfterId) : -1, entering = anchor < 0 ? null : new Set(messages.slice(anchor + 1).map((m) => m.id)), lastAssistant = messages.findLast((m) => m.role === "assistant");
  const rows = [...messages.filter((msg) => !isHiddenMessage(msg)).map((msg) => ({ ts: msg.ts, msg })), ...decisions].sort((a, b) => a.ts - b.ts);
  const output: ReactElement[] = [], placed = new Set<string>();
  const pendingRow = (msg: ChatMessage) => <MessageRow key={messageKey(msg)} msg={msg} mateName={rest.mateName} animate last={false} onOpenCard={rest.onOpenCard} onOpenFleetSetup={rest.onOpenFleetSetup} onChatUiState={rest.onChatUiState} sentFiles={sentFiles} />;
  let background: ChatMessage[] = [];
  for (const row of rows) {
    const owner = "msg" in row && row.msg.role !== "user" && row.msg.replyTo ? pending.find((p) => p.clientId === row.msg.replyTo && !placed.has(p.id)) : undefined;
    if (owner) {
      if (background.length) { output.push(<ActivityDrawer key={background[0]!.id} background={background} {...rest} />); background = []; }
      placed.add(owner.id);
      output.push(pendingRow(owner));
    }
    if ("msg" in row && isBackgroundMessage(row.msg)) {
      background.push(row.msg);
      continue;
    }
    if (background.length && (!("msg" in row) || row.msg.role !== "assistant")) {
      output.push(<ActivityDrawer key={background[0]!.id} background={background} {...rest} />);
      background = [];
    }
    if ("msg" in row) {
      const { msg } = row;
      output.push(<MessageRow key={messageKey(msg)} msg={msg} background={background.length ? background : undefined} animate={entering?.has(msg.id) ?? false} last={msg === lastAssistant} inlineDecisions={inlineByMessage.get(msg.id)} decisionHandlers={decisionHandlers} sentFiles={sentFiles} {...rest} />);
    } else output.push(row.element);
    background = [];
  }
  const reply = <MateReply key="tail" thinkingSince={thinkingSince} sendId={sendId} streamKey={streamKey} background={background} mateName={rest.mateName} onOpenCard={rest.onOpenCard} onOpenFleetSetup={rest.onOpenFleetSetup} />;
  const waiting = pending.filter((msg) => !placed.has(msg.id)), queued = waiting.map(pendingRow);
  if (!streamBusy) return [...output, ...queued, reply];
  const ownerAt = liveInput === undefined ? -1 : waiting.findIndex((msg) => msg.clientId === liveInput);
  return ownerAt < 0 ? [...output, reply, ...queued] : [...output, queued[ownerAt]!, reply, ...queued.filter((_, i) => i !== ownerAt)];
});

function MateReply({ streamKey, background, thinkingSince, sendId, ...nav }: { streamKey: string; background: ChatMessage[]; thinkingSince?: number; sendId?: string; mateName: string } & FleetNav) {
  const stream = useMateStream(streamKey, (state) => state), s = stream?.busy ? stream : undefined, owned = useRef<number | undefined>(undefined), ownedInput = useRef<string | undefined>(undefined), anchor = useRef<number | undefined>(undefined);
  if (!s) { owned.current = thinkingSince; ownedInput.current = undefined; }
  else if (sendId !== undefined && s.input === sendId) {
    if (ownedInput.current !== sendId) { owned.current = thinkingSince; ownedInput.current = sendId; anchor.current = undefined; }
  } else if (ownedInput.current === undefined || s.input !== ownedInput.current) { owned.current = undefined; ownedInput.current = undefined; }
  const own = owned.current;
  if (!s || own === undefined) anchor.current = undefined;
  else if (anchor.current === undefined) anchor.current = s.startedAt;
  if (!s && thinkingSince === undefined) return background.length ? <ActivityDrawer key={background[0]!.id} background={background} {...nav} /> : null;
  const atStart = !s || (!s.partialText && !s.turnContent?.length && !s.activeTools.length), local = !s || (own !== undefined && (s.startedAt === undefined || s.startedAt === anchor.current));
  return <div className="space-y-2.5 fleet-msg-enter">
    <ActivityDrawer key={local ? `local:${own ?? thinkingSince}` : `live:${s.startedAt ?? "pending"}`} background={background} trace={{ activity: s?.activity, tools: s?.activeTools, startedAt: local ? (own ?? thinkingSince) : s.startedAt, choiceId: s?.startedAt }} localClock={local} thinkingActive={s?.thinkingActive || (local && thinkingSince !== undefined && atStart)} live {...nav} />
    <TurnContent blocks={s?.turnContent} text={s?.partialText} live />
  </div>;
}

const sendFailureMessage = (err: unknown, rejected: string) => err instanceof UnconfirmedChatSend ? "Could not confirm delivery. Check the conversation before resending." : rejected;

function ChatComposer({ chat, stopChat, composer }: { composer: ReturnType<typeof useComposerDraft>; chat: { label: string; onSend: SubmitChat; busy: boolean; onInput: () => void }; stopChat: () => void }) {
  const { draft, setDraft, restoreCursor, restoreFailedSend } = composer, [sendError, setSendError] = useState<string>(), textarea = useRef<HTMLTextAreaElement>(null);
  const [voice, setVoice] = useState<VoicePhase>("idle"), voiceMic = useRef<VoiceMicHandle>(null);
  const dictating = voice !== "idle", voiceSend = voice === "recording", input = draft.text;
  const attachTextarea = useCallback((el: HTMLTextAreaElement | null) => { textarea.current = el; restoreCursor(el); }, [restoreCursor]);
  useEffect(() => { const el = textarea.current; if (!el || CSS.supports("field-sizing", "content")) return; const probe = el.cloneNode() as HTMLTextAreaElement; probe.value = el.value; probe.removeAttribute("id"); probe.tabIndex = -1; probe.setAttribute("aria-hidden", "true"); Object.assign(probe.style, { position: "fixed", visibility: "hidden", pointerEvents: "none", height: "auto", width: `${el.offsetWidth}px` }); document.body.append(probe); const fit = Math.min(probe.scrollHeight, 220); probe.remove(); el.style.height = `${fit}px`; }, [input]);
  const trimmed = input.trim();
  const canSend = voiceSend || (!dictating && (!!trimmed || !!draft.files?.length));
  const stopping = chat.busy && !canSend;
  const submit = async (text: string, files: Attachment[] | undefined, restore: () => void) => {
    setSendError(undefined);
    try { await chat.onSend(text, files); } catch (err) {
      restore();
      setSendError(sendFailureMessage(err, "Message not sent. Your draft is ready to resend."));
    }
  };
  return <form onSubmit={(e) => {
    e.preventDefault();
    if (voiceSend) { voiceMic.current?.send(); return; }
    if (!canSend || draft.uploading || !setDraft("", draft, { files: [], error: undefined })) return;
    void submit(trimmed, draft.files, () => restoreFailedSend(draft));
  }} className="fleet-composer fleet-field-shell mx-auto w-full max-w-[var(--chat-max-w)]">
    {sendError && <p role="alert" className="px-1 text-[12.5px] text-[var(--danger)]">{sendError}</p>}
    <AttachmentChips files={draft.files} remove={composer.remove} />
    <textarea ref={attachTextarea} value={input} readOnly={dictating} onInput={chat.onInput} onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => { if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return; e.preventDefault(); if (canSend) e.currentTarget.form?.requestSubmit(); }} rows={1} aria-label={chat.label} placeholder={`${chat.label}...`} className="[field-sizing:content] block w-full min-w-0 resize-none bg-transparent px-1 py-0.5 text-[length:var(--chat-type)] leading-[26px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none max-h-[220px]" />
    <div className="flex items-center justify-between gap-2 pt-0.5">
      <AttachmentPicker composer={composer} />
      <div className="ml-auto"><VoiceMic onText={composer.appendTranscript} onPhase={setVoice} sendControl={voiceMic} onSendText={text => void submit(text, undefined, () => composer.appendTranscript(text))} /></div>
      {voiceSend && chat.busy && <button type="button" onClick={stopChat} aria-label="Stop reply" title="Stop reply (Esc)" className="fleet-press grid size-11 sm:size-9 shrink-0 place-items-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"><span aria-hidden="true" className="size-3 rounded-[2px] bg-current" /></button>}
      <button type={stopping ? "button" : "submit"} onClick={stopping ? stopChat : undefined} disabled={!stopping && !voiceSend && (!canSend || !!draft.uploading)} aria-label={stopping ? "Stop" : voiceSend ? "Send dictated message" : "Send message"} aria-keyshortcuts={stopping ? "Escape" : "Enter"} title={stopping ? "Stop (Esc)" : voiceSend ? "Stop recording and send (Enter)" : chat.busy ? "Steer after the current step (Enter) · Stop (Esc)" : "Send message (Enter)"} className="fleet-press grid size-[44px] sm:size-9 shrink-0 place-items-center rounded-full bg-[var(--accent-bg)] text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] disabled:opacity-25 disabled:cursor-not-allowed cursor-pointer">
        <ArrowUp aria-hidden="true" className={`col-start-1 row-start-1 h-4.5 w-4.5 transition-opacity duration-150 motion-reduce:transition-none ${stopping ? "opacity-0" : "opacity-100"}`} />
        <span aria-hidden="true" className={`col-start-1 row-start-1 h-3 w-3 rounded-[2px] bg-current transition-opacity duration-150 motion-reduce:transition-none ${stopping ? "opacity-100" : "opacity-0"}`} />
      </button>
    </div>
  </form>;
}

type AnchorProps = { first?: string; viewport: React.RefObject<HTMLDivElement | null>; children: React.ReactNode };
class PreservePageAnchor extends Component<AnchorProps> {
  getSnapshotBeforeUpdate(prev: AnchorProps) { const vp = this.props.viewport.current; if (!vp || prev.first === this.props.first) return null; const top = vp.getBoundingClientRect().top; for (const row of vp.firstElementChild?.children ?? []) { const r = row.getBoundingClientRect(); if (r.bottom >= top) return { row, y: r.top }; } return null; }
  componentDidUpdate(_: AnchorProps, __: unknown, anchor: { row: Element; y: number } | null) { const vp = this.props.viewport.current; if (anchor?.row.isConnected && vp) vp.scrollTop += anchor.row.getBoundingClientRect().top - anchor.y; }
  render() { return this.props.children; }
}

export function ChatView(p: ChatProps) {
  const streamKey = p.streamKey ?? p.mateId, composerKey = p.composerKey ?? `chat:${p.mateId}`;
  const busy = useMateStream(streamKey, (s) => !!s?.busy), streamStartedAt = useMateStream(streamKey, (s) => (s?.busy ? s.startedAt : undefined)), liveInput = useMateStream(streamKey, (s) => (s?.busy ? s.input : undefined)), loadingEarlier = useRef(false);
  const chatRef = useRef<HTMLDivElement>(null), initialTail = useRef<string | undefined>(undefined);
  const [optimistic, setOptimistic] = useState<OptimisticSend[]>([]), sentFiles = useRef(new Map<string, Attachment[]>());
  const { messages, mateId, cards, captainDecisions, previousReplyTs, inlineItems, onResolveCard, onSnoozeCard, onUnsnoozeCard, onCardUiState, onOpenCard } = p;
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
    return { delivered, pending, confirmed, replied };
  }, [messages, streamStartedAt, optimistic]);
  const storedDone = useCallback(({ message }: OptimisticSend) => {
    const saved = confirmed.get(message.clientId);
    return !!saved && !(saved.role === "user" && saved.awaitingReply);
  }, [confirmed]);
  const waitsForTurn = useCallback((send: OptimisticSend) => !storedDone(send) && !(replied.has(send.message.clientId) && liveInput !== send.message.clientId), [storedDone, replied, liveInput]);
  const waiting = optimistic.find((send) => waitsForTurn(send) && send.message.clientId === liveInput) ?? optimistic.find(waitsForTurn), thinkingSince = waiting?.thinkingSince, sendId = waiting?.message.clientId;
  useLayoutEffect(() => {
    if (!optimistic.some(storedDone)) return;
    setOptimistic((prev) => prev.filter((send) => !storedDone(send)));
  }, [optimistic, storedDone]);
  const decisionHandlers = useMemo<DecisionHandlers>(() => ({ onResolveCard, onSnoozeCard, onUnsnoozeCard, onCardUiState, onOpenCard }), [onResolveCard, onSnoozeCard, onUnsnoozeCard, onCardUiState, onOpenCard]);
  const firstMessage = delivered[0] ?? messages[0];
  const { inlineByMessage, decisions } = useMemo(() => {
    const { inlineByMessage, floating } = bindInlineDecisions({ mateId, messages: delivered, firstMessage, previousReplyTs, cards: cards ?? [], captainDecisions: captainDecisions ?? [] });
    const decisions: DecisionRow[] = [
      ...floating.map((d) => ({ ts: d.ts, element: renderDecisionCard(d, decisionHandlers) })),
      ...(inlineItems ?? []),
    ];
    return { inlineByMessage, decisions };
  }, [mateId, delivered, firstMessage, previousReplyTs, cards, captainDecisions, decisionHandlers, inlineItems]);
  const isEmpty = delivered.length === 0 && pending.length === 0 && !busy && thinkingSince === undefined && !p.hasEarlier && decisions.length === 0;
  initialTail.current ??= messages.findLast((msg) => !isPendingDelivery(msg))?.id;
  const { hasEarlier, onEarlier, historyHead } = p;
  const [failedPage, setFailedPage] = useState<{ load: ChatProps["onEarlier"]; head?: string }>();
  const earlierFailed = hasEarlier && failedPage?.load === onEarlier && failedPage?.head === historyHead && failedPage !== undefined;
  const loadEarlier = useCallback((retry = false) => {
    if (!hasEarlier || !onEarlier || loadingEarlier.current || (earlierFailed && !retry)) return;
    loadingEarlier.current = true;
    void onEarlier(mateId).then(() => setFailedPage(undefined), () => setFailedPage({ load: onEarlier, head: historyHead })).finally(() => { loadingEarlier.current = false; });
  }, [hasEarlier, onEarlier, mateId, historyHead, earlierFailed]);
  const { scrollRef, contentRef, scrollToBottom, settle, interrupt, scrolled, showScrollBottom, events } = useChatScroll(isEmpty, loadEarlier);
  useEffect(() => {
    const vp = scrollRef.current, content = contentRef.current;
    if (!hasEarlier || !vp || !content) return;
    const fill = () => { if (vp.scrollHeight <= vp.clientHeight) loadEarlier(); };
    const observer = new ResizeObserver(fill);
    observer.observe(vp); observer.observe(content);
    return () => observer.disconnect();
  }, [hasEarlier, isEmpty, loadEarlier, p.messages.length]);
  const defaultStop = useCallback(() => { void api.stopChat(p.mateId); }, [p.mateId]);
  const stopChat = p.onStop ?? defaultStop;
  useEffect(() => {
    if (!busy) return;
    const onKeyDown = (e: KeyboardEvent) => { if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || e.repeat || (e.target !== document.body && !(e.target instanceof Node && chatRef.current?.contains(e.target)))) return; e.preventDefault(); stopChat(); };
    window.addEventListener("keydown", onKeyDown); return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, stopChat]);
  const isFirstMate = p.mateId === "firstmate" && !p.header;
  const issues = (p.diagnostics?.issues ?? []).filter((i) => i.severity === "error" || i.severity === "warn");
  const projectCount = p.projectCount ?? 0, machineCount = p.machineCount ?? 0;
  const prompts = projectCount === 0 ? ["Check Fleet health and connected machines", "Help me connect my first project", "Show what you can do"] : ["What's the current Fleet status?", "Summarize recent work and open cards", "Check project and machine health"];
  const projectLabel = `${projectCount} ${projectCount === 1 ? "project" : "projects"}`, machineLabel = `${machineCount} ${machineCount === 1 ? "machine" : "machines"}`;
  const [starterError, setStarterError] = useState<string>();
  const submit = useCallback<SubmitChat>(async (text, attachments) => {
    const clientId = newChatClientId(), started = performance.now();
    const message = { id: clientId, clientId, mateId, role: "user", text: attachedText(text, attachments ?? []), attachments, ts: Date.now() } as const;
    if (attachments?.length && p.streamKey) sentFiles.current.set(clientId, attachments);
    setOptimistic((prev) => [...prev, { message, thinkingSince: started }]);
    try {
      await p.onSend(text, attachments?.map((file) => file.id), clientId);
    } catch (error) {
      sentFiles.current.delete(clientId);
      setOptimistic((prev) => prev.filter((send) => send.message.clientId !== clientId));
      throw error;
    }
  }, [mateId, p.onSend, p.streamKey]);
  const draftComposer = useComposerDraft(composerKey), composer = <ChatComposer key={composerKey} composer={draftComposer} chat={{ label: p.composerLabel ?? `Message ${p.mateName}`, onSend: (text, files) => { scrollToBottom(); return submit(text, files); }, busy, onInput: settle }} stopChat={stopChat} />;
  return <ChatSubmit.Provider value={submit}><div {...attachmentEvents(draftComposer.upload)} onKeyDownCapture={interrupt} ref={chatRef} className="fleet-chat @container relative flex flex-col h-full min-w-0">
    {p.header ? p.header(scrolled) : (
      <header className={`h-14 shrink-0 px-4 sm:px-7 flex items-center justify-between gap-2 border-b transition-colors duration-200 ${scrolled ? "border-[var(--border-hairline)]" : "border-transparent"}`}>
        <div className="flex items-center gap-2 min-w-0">
          <SidebarOpenButton />
          <h1 className="text-[16px] font-semibold tracking-tight text-[var(--text-primary)] truncate">{p.mateName}</h1>
        </div>
        {isFirstMate && p.onOpenSettings && (
          <div className="flex shrink-0 items-center">
            {issues.length > 0 && <button type="button" onClick={() => p.onOpenSettings!("general")} aria-label={`${issues.length} ${issues.length === 1 ? "issue" : "issues"}`} className="fleet-press inline-flex items-center gap-1.5 rounded-lg px-1.5 @min-[28rem]:px-2.5 py-1.5 text-[13px] text-[var(--warn)] hover:bg-[var(--warn-soft)] cursor-pointer"><StatusDot tone={issues.some((i) => i.severity === "error") ? "danger" : "warn"} /><span className="hidden @min-[28rem]:inline">{issues.length} {issues.length === 1 ? "issue" : "issues"}</span></button>}
            <button type="button" onClick={() => p.onOpenSettings!("projects")} title={`${projectLabel} · ${machineLabel} - project settings`} aria-label="Open project settings" className="fleet-press inline-flex h-11 md:h-8 items-center gap-1.5 rounded-full px-2.5 text-[12.5px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"><SlidersHorizontal aria-hidden="true" className="hidden size-3.5 @min-[24rem]:block" /><span className="whitespace-nowrap text-left leading-tight"><span className="block @min-[28rem]:inline">{projectLabel}</span><span className="hidden @min-[28rem]:inline"> · </span>{machineLabel}</span></button>
          </div>
        )}
      </header>
    )}
    <div className={`flex min-h-0 flex-1 flex-col ${isEmpty ? "fleet-view-enter items-center justify-center gap-6 overflow-y-auto px-5 pb-14 sm:px-7" : ""}`}>
      {isEmpty ? (
        p.emptyState !== undefined ? p.emptyState : (
          <div className="w-full max-w-[var(--chat-max-w)] space-y-2 text-center">
            <h2 className="text-[28px] sm:text-[32px] font-semibold tracking-tight text-[var(--text-primary)]">{isFirstMate ? "What are we working on, captain?" : p.mateName}</h2>
            {isFirstMate ? (
              projectCount === 0
                ? <p className="text-[15px] text-[var(--text-muted)] max-w-lg mx-auto leading-relaxed">No projects connected yet. Tell me a repo name or URL to clone one in, or <button type="button" onClick={() => p.onOpenSettings?.("projects")} className="text-[var(--text-primary)] underline underline-offset-4 hover:text-[var(--brand)] transition-colors cursor-pointer">configure in Settings</button>.</p>
                : <p className="text-[14.5px] text-[var(--text-muted)]">{projectLabel} across {machineLabel}.</p>
            ) : (
              <p className="text-[14.5px] text-[var(--text-muted)]">Start a conversation with {p.mateName}.</p>
            )}
          </div>
        )
      ) : <div ref={scrollRef} {...events} className="flex-1 overflow-y-auto overflow-x-hidden overscroll-y-none px-5 sm:px-7 flex flex-col">
        <div ref={contentRef} className="mx-auto w-full max-w-[var(--chat-max-w)] pt-5 pb-14 space-y-7">
          {earlierFailed && <p role="alert" className="text-center text-[13px] text-[var(--text-muted)]">Could not load earlier messages. <button type="button" onClick={() => loadEarlier(true)} className="cursor-pointer underline underline-offset-4">Retry</button></p>}
          <ActivityTranscript key={streamKey}>
            <PreservePageAnchor first={p.historyHead ?? delivered[0]?.id} viewport={scrollRef}><ChatMessages streamKey={streamKey} thinkingSince={thinkingSince} sendId={sendId} pending={pending} sentFiles={sentFiles.current} mateName={p.mateName} messages={delivered} decisions={decisions} inlineByMessage={inlineByMessage} decisionHandlers={decisionHandlers} animateAfterId={initialTail.current} onOpenCard={p.onOpenCard} onOpenFleetSetup={p.onOpenFleetSetup} onChatUiState={p.onChatUiState} onSend={submit} /></PreservePageAnchor>
          </ActivityTranscript>
          <div className="h-1" />
        </div>
        <div className="sticky bottom-0 z-20 h-0 shrink-0 self-center">
          <button type="button" onClick={scrollToBottom} data-visible={showScrollBottom ? "true" : "false"} inert={!showScrollBottom} aria-hidden={!showScrollBottom} aria-label="Jump to latest" title="Jump to latest" className="fleet-scroll-btn fleet-press absolute left-1/2 -top-16 inline-flex h-9 w-9 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:bg-[var(--bg-elevated)] hover:border-[var(--border-strong)] cursor-pointer" style={{ boxShadow: "var(--shadow-floating)" }}><ArrowDown className="h-4 w-4" /></button>
        </div>
      </div>}
      <div className="relative w-full shrink-0">
        <div className={isEmpty ? undefined : "fleet-composer-fade px-5 sm:px-7 pb-5 pt-4 -mt-6"}>{composer}</div>
      </div>
      {isEmpty && isFirstMate && starterError && <p role="alert" className="px-1 text-[12.5px] text-[var(--danger)]">{starterError}</p>}
      {isEmpty && isFirstMate && <div className="flex w-full max-w-[var(--chat-max-w)] flex-wrap items-center justify-center gap-2 pt-1">{prompts.map((prompt) => <button key={prompt} type="button" onClick={() => { setStarterError(undefined); void submit(prompt).catch((err) => setStarterError(sendFailureMessage(err, "Message not sent. Try again."))); }} className="fleet-press rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 px-3.5 py-1.5 text-[13px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)] cursor-pointer">{prompt}</button>)}</div>}
    </div>
  </div></ChatSubmit.Provider>;
}
