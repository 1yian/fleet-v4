import { Component, memo, createContext, useContext, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import ReactMarkdown, { type ExtraProps } from "react-markdown";
import remarkGfm from "remark-gfm";
import { ArrowDown, ArrowUp, Check, ChevronRight, Copy, SlidersHorizontal, Terminal, Wrench } from "lucide-react";
import { serverNow, useMateStream } from "../liveStream.ts";
import { api, UnconfirmedChatSend } from "../api.ts";
import { displayText } from "../../../src/attachments.ts";
import { AttachmentChips, AttachmentPicker, attachmentEvents } from "./Attachments.tsx";
import { VoiceMic, type VoiceMicHandle, type VoicePhase } from "./VoiceMic.tsx";
import { useComposerDraft } from "../composerDrafts.ts";
import type { CanvasAnnotation, CaptainAnswer, CaptainDecision, Card, ChatMessage, ChatToolTrace, ChatTurnBlock, DiagnosticsReport, StructuredAction, VisualPayload } from "../types.ts";
import { GenerativeUI } from "./GenerativeUI.tsx";
import { DecisionCardSurface } from "./DecisionCardSurface.tsx";
import { Chevron, Collapsible, ShimmerText, SidebarOpenButton, StatusDot } from "./ui.tsx";
import { chatCopyText as msgCopyText, isBackgroundMessage } from "../../../src/harness/chatTranscript.ts";
import { bindInlineDecisions, placeDecisions, type ResolvedDecision } from "../inlineDecisions.ts";

interface ChatProps {
  mateId: string; mateName: string; messages: ChatMessage[]; cards?: Card[]; captainDecisions?: CaptainDecision[]; previousReplyTs?: number; hasEarlier?: boolean; historyHead?: string; onEarlier?: (mateId: string) => Promise<void>;
  streamKey?: string; composerKey?: `chat:${string}` | `card:${string}`; onStop?: () => void;
  header?: (scrolled: boolean) => ReactNode; emptyState?: ReactNode; inlineItems?: Array<{ ts: number; element: ReactElement }>;
  diagnostics?: DiagnosticsReport; projectCount?: number; machineCount?: number;
  onSend: (text: string, attachments?: string[]) => Promise<void>;
  onChatUiState?: (messageId: string, patch: Record<string, unknown>) => Promise<void>;
  onResolveCard?: (cardId: string, payload: CaptainAnswer) => Promise<void>;
  onSnoozeCard?: (cardId: string, durationMs: number | null, reason: string) => Promise<void>;
  onUnsnoozeCard?: (cardId: string) => Promise<void>;
  onCardUiState?: (cardId: string, patch: Record<string, unknown>) => Promise<void>;
  onOpenCard?: (cardId: string) => void;
  onOpenSettings?: (tab?: "general" | "projects" | "machines" | "lanes" | "models") => void;
  onOpenFleetSetup?: (tab: NonNullable<StructuredAction["settings"]>, id?: string) => void;
}
export type FleetNav = Partial<Pick<ChatProps, "onOpenCard" | "onOpenFleetSetup">>;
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

export const MarkdownProse = memo(function MarkdownProse({ text, streaming = false, placement, decisionHandlers }: { text: string; streaming?: boolean; placement?: ReturnType<typeof placeDecisions>; decisionHandlers?: DecisionHandlers }) {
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
    {hasDetails && <Collapsible open={expanded}><ToolDetails tool={tool} /></Collapsible>}
  </div>;
}

const ActivityChoices = createContext<Set<number> | null>(null);
export function ActivityTranscript({ children }: { children: React.ReactNode }) { const [choices] = useState(() => new Set<number>()); return <ActivityChoices.Provider value={choices}>{children}</ActivityChoices.Provider>; }

export function ActivityDrawer({ thinking, thinkingActive, tools = [], hiddenSummaries, durationMs, startedAt, live, now = Date.now }: { thinking?: string; thinkingActive?: boolean; tools?: ChatToolTrace[]; hiddenSummaries?: ReadonlySet<string>; durationMs?: number; startedAt?: number; live?: boolean; now?: () => number }) {
  const choices = useContext(ActivityChoices), [open, setOpen] = useState(() => startedAt !== undefined && !!choices?.has(startedAt)), [elapsed, setElapsed] = useState(0), boxRef = useRef<HTMLDivElement>(null);
  const hasThinking = Boolean(thinking?.trim()), hasTools = tools.length > 0;
  useEffect(() => { if (!live || !startedAt) return; const tick = () => setElapsed(Math.max(0, now() - startedAt)); tick(); const t = window.setInterval(tick, 250); return () => window.clearInterval(t); }, [live, startedAt, now]);
  useEffect(() => { if (live && open && boxRef.current) boxRef.current.scrollTop = Number.MAX_SAFE_INTEGER; }, [live, open, thinking]);
  if (!hasThinking && !hasTools && !live) return null;
  const active = tools.find((t) => t.status === "running"), activeLabel = active && (hiddenSummaries?.has(active.id) ? "Working" : active.summary || active.name);
  const toolLabel = tools.length === 1 && !hiddenSummaries?.has(tools[0]!.id) ? tools[0]!.summary : undefined;
  const parts = live ? [activeLabel || (thinkingActive || hasThinking ? "Thinking" : "Working"), ...(elapsed >= 1000 ? [fmtDur(elapsed)] : [])] : [...(hasThinking ? [durationMs ? `Thought for ${fmtDur(durationMs)}` : "Thinking"] : []), ...(hasTools ? [toolLabel || `${tools.length} ${tools.length === 1 ? "step" : "steps"}`] : [])];
  if (hasThinking && !hasTools) parts.push(thinking!.trim().split(/(?<=[.!?])\s|\n/)[0] || "");
  const label = parts.join(" · ") || "Details";
  return <div className="mb-2.5">
    <button type="button" onClick={() => { if (startedAt !== undefined && choices) { if (open) choices.delete(startedAt); else choices.add(startedAt); } setOpen(!open); }} aria-expanded={open} className="fleet-press inline-flex max-w-full items-center gap-1.5 rounded-lg px-2.5 py-1 -ml-2.5 text-[13.5px] font-medium text-[var(--text-muted)] hover:text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer">{live ? <StatusDot tone="brand" pulse /> : <Chevron open={open} />}<ShimmerText active={Boolean(live)} className="truncate max-w-full">{label}</ShimmerText>{live && <Chevron open={open} />}</button>
    <Collapsible open={open}><div className="pt-2 pb-1 ml-1 pl-3.5 border-l border-[var(--border-subtle)] space-y-2.5">
      {hasThinking && (!live || open) && <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3.5 py-3"><div className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)] mb-1.5">Thinking</div><div ref={boxRef} className="text-[13.5px] leading-relaxed text-[var(--text-secondary)] whitespace-pre-wrap max-h-64 overflow-y-auto">{thinking}</div></div>}
      {hasTools && (!live || open) && <div className="space-y-2">{tools.map((tool) => <ToolStepItem key={tool.id} tool={tool} />)}</div>}
    </div></Collapsible>
  </div>;
}

function splitTools(tools: ChatToolTrace[] = []) {
  const fleet: FleetTool[] = [], other: ChatToolTrace[] = [], hiddenSummaries = new Set<string>();
  for (const tool of tools) {
    if (tool.actions?.length) { fleet.push({ tool, actions: tool.actions }); hiddenSummaries.add(tool.id); }
    else other.push(tool);
  }
  return { fleet, other, hiddenSummaries };
}

export function FleetToolChips({ tool, actions, onOpenCard, onOpenFleetSetup }: FleetTool & FleetNav) {
  const [open, setOpen] = useState(false);
  return <div className="my-2.5">
    <div className="flex flex-wrap items-center gap-1.5">
      {actions.map((a, i) => {
        const navigate = a.cardId && onOpenCard ? () => onOpenCard(a.cardId!) : a.settings && onOpenFleetSetup ? () => onOpenFleetSetup(a.settings!, a.targetId) : undefined;
        const tone = a.tone === "error" ? "border-[var(--danger)] bg-[var(--danger-soft)] text-[var(--danger)]" : a.tone === "quiet" ? "border-[var(--border-hairline)] text-[var(--text-muted)]" : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]";
        const style = `inline-flex max-w-full items-center gap-2 rounded-full border px-3 py-1 text-left text-[12.5px] ${tone}`, label = <span className="break-words min-w-0">{a.text}</span>;
        return navigate ? <button key={i} type="button" className={`fleet-press cursor-pointer hover:bg-[var(--bg-hover)] ${style}`} onClick={navigate}>{label}</button> : <span key={i} className={style}>{label}</span>;
      })}
      <button type="button" className="fleet-press shrink-0 rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] cursor-pointer" aria-expanded={open} aria-label="Fleet command details" title="Fleet command details" onClick={() => setOpen(!open)}><Chevron open={open} /></button>
    </div>
    <Collapsible open={open}><div className="mt-1.5 overflow-hidden rounded-xl border border-[var(--border-hairline)]"><ToolDetails tool={tool} /></div></Collapsible>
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

function TurnContent({ blocks = [], fleet, nav, text, live, state, patch, mateName, onSend, inlineDecisions, decisionHandlers }: { state?: Record<string, unknown>; patch?: (p: Record<string, unknown>) => void; blocks?: ChatTurnBlock[]; fleet: FleetTool[]; nav: FleetNav; text?: string; live?: boolean; mateName?: string; onSend?: ChatProps["onSend"]; inlineDecisions?: ReadonlyMap<string, ResolvedDecision>; decisionHandlers?: DecisionHandlers }) {
  const refs = new Set(blocks.flatMap((b) => (b.type === "tools" ? [b.callId] : []))), anchor = (t: ChatToolTrace) => t.parentCallId ?? t.id, chips = (tools: FleetTool[]) => tools.map((f) => <FleetToolChips key={f.tool.id} {...f} {...nav} />);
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
  const renderVisual = (partId: string, payload: VisualPayload) => (
    <GenerativeUI
      key={partId}
      openui={payload.openui}
      canvas={payload.canvas}
      uiState={Object.fromEntries(Object.entries(state ?? {}).filter(([k]) => k.startsWith(partId + "/")).map(([k, v]) => [k.slice(partId.length + 1), v]))}
      onStateChange={(p) => patch?.(Object.fromEntries(Object.entries(p).map(([k, v]) => [partId + "/" + k, v])))}
      annotatable={Boolean(onSend)}
      targetMateLabel={mateName ?? "First Mate"}
      onIterate={onSend ? async ({ annotations, reply, uiState }) => { await onSend(formatChatAnnotations(annotations, reply, uiState)); } : undefined}
    />
  );
  return <div className="space-y-3">
    {chips(fleet.filter(({ tool }) => !refs.has(anchor(tool))))}
    {blocks.map((b, i) => b.type === "tools" ? (() => { const t = fleet.filter(({ tool }) => anchor(tool) === b.callId); return t.length ? <div key={b.callId}>{chips(t)}</div> : null; })()
      : b.type === "visual" ? renderVisual(b.partId, b.payload)
      : b.type === "text" ? renderProse(b.text, b.partId ?? i) : null)}
    {text ? renderProse(text, "tail", live) : null}
  </div>;
}

function FleetWakeRow({ msg, wake, mateName, enter }: { msg: ChatMessage; wake: NonNullable<ChatMessage["fleetWake"]>; mateName: string; enter: string }) {
  const status = wake.status === "screening" ? "Screening" : wake.status === "pending" ? "Delivering" : wake.status === "skipped" ? "Skipped" : `Delivered to ${mateName}`;
  const firstNote = msg.text.split("\n", 1)[0]?.replace(/^- /u, "");
  return <div className={`space-y-1 ${enter}`}>
    <details data-fleet-wake className="group/wake text-[11.5px] leading-5 text-[var(--text-muted)]/80">
      <summary className="-mx-1.5 flex min-w-0 cursor-pointer list-none flex-nowrap items-center gap-x-1 rounded-lg px-1.5 py-1 transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-muted)] group-open/wake:text-[var(--text-muted)] sm:py-0.5 [&::-webkit-details-marker]:hidden">
        <ChevronRight aria-hidden="true" className="mr-0.5 size-3 shrink-0 opacity-65 transition-transform duration-150 group-open/wake:rotate-90" />
        <span className="shrink-0">Fleet wake</span>
        <span className="shrink-0 before:mr-1 before:content-['·'] before:opacity-60">{status}</span>
        <time className="order-last ml-auto shrink-0 pl-1.5 text-[11px] tabular-nums opacity-85" dateTime={new Date(msg.ts).toISOString()}>{fmtTime(msg.ts)}</time>
        <span className={`min-w-0 flex-1 truncate opacity-85 group-open/wake:hidden ${firstNote ? "before:mr-1 before:content-['·'] before:opacity-60" : ""}`}>{firstNote}</span>
      </summary>
      <div className="mt-1.5 ml-1.5 space-y-1.5 border-l border-[var(--border-hairline)] py-0.5 pl-3 text-[12px] leading-relaxed text-[var(--text-muted)] [overflow-wrap:anywhere]">
        {wake.status === "skipped" && <p><strong className="font-medium text-[var(--text-secondary)]">Skip reason:</strong> {wake.reason}</p>}
        <p className="whitespace-pre-wrap text-[var(--text-secondary)]">{msg.text}</p>
      </div>
    </details>
    {(msg.thinking?.trim() || !!msg.tools?.length) && <div className="ml-1.5 border-l border-[var(--border-hairline)] pl-3"><ActivityDrawer startedAt={msg.startedAt} thinking={msg.thinking} tools={msg.tools} durationMs={msg.durationMs} /></div>}
  </div>;
}

function cardDecisionDisplay(msg: ChatMessage) {
  if (!msg.cardReply?.kind) return null;
  const body = displayText(msg.text, msg.attachments ?? []);
  const label = msg.cardReply.kind === "picked" ? "You picked:" : "You decided:";
  return { label, body };
}

const isHiddenMessage = (m: ChatMessage) => !m.fleetWake && (m.role === "system"
  ? (m.id.endsWith("-card") && !!m.cardId && m.text.startsWith(`Dispatched ${m.cardId}: `)) || m.text.startsWith("Background board update for ")
  : m.role === "assistant" && !msgCopyText(m) && !m.tools?.length && !m.thinking && !m.ui && !!m.turnContent?.length && m.turnContent.every((b) => b.type === "card"));
const isPendingDelivery = (m: ChatMessage) => m.delivery === "steer" || m.delivery === "followUp";
const MessageRow = memo(function MessageRow({ msg, mateName, animate, last, onOpenCard, onOpenFleetSetup, onChatUiState, onSend, inlineDecisions, decisionHandlers }: { msg: ChatMessage; mateName: string; animate: boolean; last: boolean; inlineDecisions?: ReadonlyMap<string, ResolvedDecision>; decisionHandlers?: DecisionHandlers } & FleetNav & Partial<Pick<ChatProps, "onChatUiState" | "onSend">>) {
  const enter = animate ? "fleet-msg-enter" : "";
  if (msg.fleetWake) return <FleetWakeRow msg={msg} wake={msg.fleetWake} mateName={mateName} enter={enter} />;
  if (msg.role === "system") {
    return <div className={`flex justify-center ${enter}`}><button type="button" disabled={!msg.cardId || !onOpenCard} onClick={() => msg.cardId && onOpenCard?.(msg.cardId)} className="fleet-press inline-flex max-w-full items-center gap-2 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3.5 py-1 text-left text-[12.5px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:border-[var(--border-subtle)] disabled:cursor-default cursor-pointer"><span className="break-words">{msg.text}</span></button></div>;
  }
  if (msg.role === "user") {
    const decision = cardDecisionDisplay(msg);
    const body = decision ? decision.body : displayText(msg.text, msg.attachments ?? []);
    return <div className={`group flex flex-col items-end ${enter}`}>
      <div className="fleet-user-message max-w-[88%] sm:max-w-[72%] whitespace-pre-wrap break-words">
        {decision ? (
          <>
            <div><span className="font-medium text-[var(--text-secondary)]">{decision.label}</span>{body ? ` ${body}` : ""}</div>
            <AttachmentChips files={msg.attachments} />
            <div className="mt-1 whitespace-normal text-[11.5px] leading-snug text-[var(--text-muted)] [overflow-wrap:anywhere]">
              <span className="font-mono">{msg.cardReply!.id}</span> · {msg.cardReply!.title}
            </div>
          </>
        ) : (
          <>
            {msg.cardReply && <div className="mb-1 text-[11.5px] font-medium leading-snug text-[var(--text-secondary)]">From card {msg.cardReply.id} · {msg.cardReply.title}</div>}
            {body}<AttachmentChips files={msg.attachments} />
          </>
        )}
      </div>
      {msg.delivery && <small className="text-[var(--text-muted)]">{msg.delivery === "steer" ? <><span aria-hidden="true" className="mr-1.5 inline-block h-1.5 w-1.5 rounded-full bg-current align-middle opacity-60" />Steering · delivered at next step</> : msg.delivery === "followUp" ? "Queued · after this turn" : msg.delivery === "failed" ? "Not sent" : "Withdrawn"}{(msg.delivery === "steer" || msg.delivery === "followUp") && <button type="button" className="ml-2 underline" onClick={() => void api.withdrawChat(msg.mateId, msg.id)}>Remove</button>}</small>}
      <div className="mt-1 flex items-center gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity duration-150"><CopyButton text={msg.text} label="Copy message" compact /></div>
    </div>;
  }
  const copy = msgCopyText(msg), time = fmtTime(msg.ts);
  const { fleet, other, hiddenSummaries } = splitTools(msg.tools);
  return <div className={`group space-y-3 ${enter}`}>
    <div><ActivityDrawer startedAt={msg.startedAt} thinking={msg.thinking} tools={other} hiddenSummaries={hiddenSummaries} durationMs={msg.durationMs} /><TurnContent fleet={fleet} blocks={msg.turnContent} state={msg.ui?.uiState} patch={(p) => void onChatUiState?.(msg.id, p)} nav={{ onOpenCard, onOpenFleetSetup }} text={msg.turnContent ? undefined : msg.text} mateName={mateName} onSend={onSend} inlineDecisions={inlineDecisions} decisionHandlers={decisionHandlers} /></div>
    {(msg.ui?.openui || msg.ui?.canvas) && (
      <GenerativeUI
        openui={msg.ui.openui}
        canvas={msg.ui.canvas}
        uiState={msg.ui.uiState}
        onStateChange={(p) => void onChatUiState?.(msg.id, p)}
        annotatable={Boolean(onSend)}
        targetMateLabel={mateName}
        onIterate={onSend ? async ({ annotations, reply, uiState }) => { await onSend(formatChatAnnotations(annotations, reply, uiState)); } : undefined}
      />
    )}
    {copy && <div className={`flex items-center gap-2 pt-0.5 -ml-1.5 transition-opacity duration-150 ${last ? "opacity-100" : "opacity-0 group-hover:opacity-100 focus-within:opacity-100"}`}><CopyButton text={copy} label="Copy response" compact />{time && <span className="text-[11.5px] text-[var(--text-muted)] tabular-nums">{time}</span>}</div>}
  </div>;
});

function FleetActivityGroup({ messages, children }: { messages: ChatMessage[]; children: React.ReactNode }) {
  const wakes = messages.filter((m) => m.fleetWake), skipped = wakes.filter((m) => m.fleetWake?.status === "skipped").length;
  const label = wakes.length ? `${wakes.length} Fleet ${wakes.length === 1 ? "wake" : "wakes"} · ${skipped} skipped` : "Background activity";
  const time = chatTime.formatRange(messages[0]!.ts, messages.at(-1)!.ts).replace(/\s*\u2013\s*/gu, "-");
  return <details data-fleet-activity className="group/activity text-[11.5px] leading-5 text-[var(--text-muted)]/80">
    <summary className="-mx-1.5 flex min-w-0 cursor-pointer list-none flex-nowrap items-center gap-x-1 rounded-lg px-1.5 py-1 transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-muted)] group-open/activity:text-[var(--text-muted)] sm:py-0.5 [&::-webkit-details-marker]:hidden">
      <ChevronRight aria-hidden="true" className="mr-0.5 size-3 shrink-0 opacity-65 transition-transform duration-150 group-open/activity:rotate-90" />
      <span className="min-w-0 truncate">{label}</span>
      <span className="ml-auto shrink-0 pl-1.5 text-[11px] tabular-nums opacity-85">{time}</span>
    </summary>
    <div className="mt-1.5 ml-1.5 space-y-1.5 border-l border-[var(--border-hairline)] py-0.5 pl-3">{children}</div>
  </details>;
}

type DecisionRow = { ts: number; element: React.ReactElement };
const ChatMessages = memo(function ChatMessages({ messages, decisions, inlineByMessage, decisionHandlers, animateAfterId, mateId, ...rest }: { messages: ChatMessage[]; decisions: DecisionRow[]; inlineByMessage: ReadonlyMap<string, ReadonlyMap<string, ResolvedDecision>>; decisionHandlers: DecisionHandlers; animateAfterId?: string } & Pick<ChatProps, "mateId" | "mateName"> & FleetNav & Partial<Pick<ChatProps, "onChatUiState" | "onSend">>) {
  const anchor = animateAfterId ? messages.findIndex((m) => m.id === animateAfterId) : -1, entering = anchor < 0 ? null : new Set(messages.slice(anchor + 1).map((m) => m.id)), lastAssistant = messages.findLast((m) => m.role === "assistant");
  const render = (msg: ChatMessage) => <MessageRow key={msg.id} msg={msg} animate={entering?.has(msg.id) ?? false} last={msg === lastAssistant} inlineDecisions={inlineByMessage.get(msg.id)} decisionHandlers={decisionHandlers} {...rest} />;
  const rows = [...messages.filter((msg) => !isHiddenMessage(msg)).map((msg) => ({ ts: msg.ts, msg })), ...decisions].sort((a, b) => a.ts - b.ts);
  const output: React.ReactElement[] = [];
  let background: ChatMessage[] = [];
  const flush = () => {
    const first = background[0];
    if (!first) return;
    output.push(background.length === 1 ? render(first) : <FleetActivityGroup key={first.id} messages={background}>{background.map(render)}</FleetActivityGroup>);
    background = [];
  };
  for (const row of rows) {
    if ("msg" in row && mateId === "firstmate" && isBackgroundMessage(row.msg)) {
      background.push(row.msg);
      if (row.msg.fleetWake?.status === "delivered") flush();
    } else {
      flush();
      output.push("msg" in row ? render(row.msg) : row.element);
    }
  }
  flush();
  return output;
});

const composerAction = (busy: boolean, text: string, trigger: "button" | "enter" | "escape" = "button") => trigger === "escape" ? (busy ? "stop" : "none") : text.trim() ? "send" : busy && trigger === "button" ? "stop" : "none";

function MateReply({ streamKey, ...nav }: { streamKey: string } & FleetNav) {
  const s = useMateStream(streamKey, (state) => state);
  if (!s?.busy) return null;
  const { fleet, other, hiddenSummaries } = splitTools(s.activeTools);
  return <div className="space-y-2.5 fleet-msg-enter"><ActivityDrawer thinking={s.partialThinking} thinkingActive={s.thinkingActive} tools={other} hiddenSummaries={hiddenSummaries} startedAt={s.startedAt} key={s.startedAt} now={serverNow} live /><TurnContent fleet={fleet} blocks={s.turnContent} nav={nav} text={s.partialText} live /></div>;
}

function ChatComposer({ chat, stopChat, onSubmit, composer }: { composer: ReturnType<typeof useComposerDraft>; chat: { label: string; onSend: ChatProps["onSend"]; busy: boolean }; stopChat: () => void; onSubmit: () => void }) {
  const { draft, setDraft, restoreCursor, restoreFailedSend } = composer, [preview, setPreview] = useState<string>(), [sendError, setSendError] = useState<string>(), textarea = useRef<HTMLTextAreaElement>(null);
  const [voice, setVoice] = useState<VoicePhase>("idle"), voiceMic = useRef<VoiceMicHandle>(null);
  const live = voice !== "idle", voiceSend = voice === "recording", input = preview ? `${draft.text}${draft.text && !/\s$/u.test(draft.text) ? " " : ""}${preview}` : draft.text;
  const attachTextarea = useCallback((el: HTMLTextAreaElement | null) => { textarea.current = el; restoreCursor(el); }, [restoreCursor]);
  useEffect(() => {
    const el = textarea.current;
    if (!el) return;
    if (!CSS.supports("field-sizing", "content")) { el.style.height = "auto"; el.style.height = `${Math.min(el.scrollHeight, 220)}px`; }
    if (live) el.scrollTop = el.scrollHeight;
  }, [input, live]);
  const content = draft.files?.length ? "attachment" : draft.text;
  const action = voiceSend ? "send" : composerAction(chat.busy, live ? "" : content), stopping = action === "stop";
  const submit = async (text: string, files: string[] | undefined, restore: () => void) => {
    setSendError(undefined); onSubmit();
    try { await chat.onSend(text, files); } catch (err) {
      restore();
      setSendError(err instanceof UnconfirmedChatSend ? "Could not confirm delivery. Check the conversation before resending." : "Message not sent. Your draft is ready to resend.");
    }
  };
  return <form onSubmit={(e) => {
    e.preventDefault();
    if (voiceSend) { voiceMic.current?.send(); return; }
    if (live) return;
    const trimmed = draft.text.trim();
    if ((!trimmed && !draft.files?.length) || draft.uploading || !setDraft("", draft, { files: [], error: undefined })) return;
    void submit(trimmed, draft.files?.map(f => f.id), () => restoreFailedSend(draft));
  }} className="fleet-composer fleet-field-shell mx-auto w-full max-w-[var(--chat-max-w)]">
    {sendError && <p role="alert" className="px-1 text-[12.5px] text-[var(--danger)]">{sendError}</p>}
    <AttachmentChips files={draft.files} remove={composer.remove} />
    <textarea ref={attachTextarea} value={input} readOnly={live} onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => { if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return; e.preventDefault(); if (voiceSend || (!live && composerAction(chat.busy, content, "enter") === "send")) e.currentTarget.form?.requestSubmit(); }} rows={1} aria-label={`Message ${chat.label}`} placeholder={`Message ${chat.label}...`} className="[field-sizing:content] block w-full min-w-0 resize-none bg-transparent px-1 py-0.5 text-[length:var(--chat-type)] leading-[26px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none max-h-[220px]" />
    <div className="flex items-center justify-between gap-2 pt-0.5">
      <AttachmentPicker composer={composer} />
      <div className="ml-auto"><VoiceMic onText={composer.appendTranscript} onPreview={setPreview} onPhase={setVoice} sendControl={voiceMic} onSendText={text => void submit(text, undefined, () => composer.appendTranscript(text))} /></div>
      {voiceSend && chat.busy && <button type="button" onClick={stopChat} aria-label="Stop reply" title="Stop reply (Esc)" className="fleet-press grid size-11 sm:size-9 shrink-0 place-items-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"><span aria-hidden="true" className="size-3 rounded-[2px] bg-current" /></button>}
      <button type={stopping ? "button" : "submit"} onClick={stopping ? stopChat : undefined} disabled={action === "none" || (!voiceSend && !stopping && !!draft.uploading)} aria-label={stopping ? "Stop" : voiceSend ? "Send dictated message" : "Send message"} aria-keyshortcuts={stopping ? "Escape" : "Enter"} title={stopping ? "Stop (Esc)" : voiceSend ? "Stop recording and send (Enter)" : chat.busy ? "Steer after the current step (Enter) · Stop (Esc)" : "Send message (Enter)"} className="fleet-press grid size-[44px] sm:size-9 shrink-0 place-items-center rounded-full bg-[var(--accent-bg)] text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] disabled:opacity-25 disabled:cursor-not-allowed cursor-pointer">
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
  const busy = useMateStream(streamKey, (s) => !!s?.busy), streamStartedAt = useMateStream(streamKey, (s) => (s?.busy ? s.startedAt : undefined)), loadingEarlier = useRef(false), [scrolled, setScrolled] = useState(false), [showScrollBottom, setShowScrollBottom] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null), contentRef = useRef<HTMLDivElement>(null), chatRef = useRef<HTMLDivElement>(null), pinned = useRef(true), lastScrollTop = useRef(0), initialTail = useRef<string | undefined>(undefined);
  const delivered: ChatMessage[] = [], pending: ChatMessage[] = [];
  for (const msg of p.messages) (isPendingDelivery(msg) || (streamStartedAt !== undefined && (msg.delivery === "withdrawn" || msg.delivery === "failed") && msg.ts >= streamStartedAt) ? pending : delivered).push(msg);
  const decisionHandlers: DecisionHandlers = { onResolveCard: p.onResolveCard, onSnoozeCard: p.onSnoozeCard, onUnsnoozeCard: p.onUnsnoozeCard, onCardUiState: p.onCardUiState, onOpenCard: p.onOpenCard };
  const { inlineByMessage, floating } = bindInlineDecisions({
    mateId: p.mateId,
    messages: delivered,
    firstMessage: delivered[0] ?? p.messages[0],
    previousReplyTs: p.previousReplyTs,
    cards: p.cards ?? [],
    captainDecisions: p.captainDecisions ?? [],
  });
  const decisions: DecisionRow[] = [
    ...floating.map((d) => ({ ts: d.ts, element: renderDecisionCard(d, decisionHandlers) })),
    ...(p.inlineItems ?? []),
  ];
  const isEmpty = p.messages.length === 0 && !busy && !p.hasEarlier && decisions.length === 0;
  initialTail.current ??= delivered.at(-1)?.id;
  const scrollToBottom = useCallback(() => { pinned.current = true; setShowScrollBottom(false); const vp = scrollRef.current; if (vp) { vp.scrollTop = vp.scrollHeight; lastScrollTop.current = vp.scrollTop; } }, []);
  useLayoutEffect(() => {
    pinned.current = true; setShowScrollBottom(false);
    const vp = scrollRef.current, content = contentRef.current;
    if (!vp || !content) { setScrolled(false); return; }
    const follow = () => { if (!pinned.current) return; vp.scrollTop = vp.scrollHeight; lastScrollTop.current = vp.scrollTop; };
    follow(); const ro = new ResizeObserver(follow); ro.observe(vp); ro.observe(content); return () => ro.disconnect();
  }, [isEmpty]);
  const { hasEarlier, onEarlier, mateId, historyHead } = p;
  const [failedPage, setFailedPage] = useState<{ load: ChatProps["onEarlier"]; head?: string }>();
  const earlierFailed = hasEarlier && failedPage?.load === onEarlier && failedPage?.head === historyHead && failedPage !== undefined;
  const loadEarlier = useCallback((retry = false) => {
    if (!hasEarlier || !onEarlier || loadingEarlier.current || (earlierFailed && !retry)) return;
    loadingEarlier.current = true;
    void onEarlier(mateId).then(() => setFailedPage(undefined), () => setFailedPage({ load: onEarlier, head: historyHead })).finally(() => { loadingEarlier.current = false; });
  }, [hasEarlier, onEarlier, mateId, historyHead, earlierFailed]);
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
    if (composerAction(busy, "", "escape") !== "stop") return;
    const onKeyDown = (e: KeyboardEvent) => { if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || e.repeat || (e.target !== document.body && !(e.target instanceof Node && chatRef.current?.contains(e.target)))) return; e.preventDefault(); stopChat(); };
    window.addEventListener("keydown", onKeyDown); return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, stopChat]);
  const isFirstMate = p.mateId === "firstmate" && !p.header;
  const issues = (p.diagnostics?.issues ?? []).filter((i) => i.severity === "error" || i.severity === "warn");
  const projectCount = p.projectCount ?? 0, machineCount = p.machineCount ?? 0;
  const prompts = projectCount === 0 ? ["Check Fleet health and connected machines", "Help me connect my first project", "Show what you can do"] : ["What's the current Fleet status?", "Summarize recent work and open cards", "Check project and machine health"];
  const projectLabel = `${projectCount} ${projectCount === 1 ? "project" : "projects"}`, machineLabel = `${machineCount} ${machineCount === 1 ? "machine" : "machines"}`;
  const draftComposer = useComposerDraft(composerKey), composer = <ChatComposer composer={draftComposer} chat={{ label: p.mateName, onSend: p.onSend, busy }} stopChat={stopChat} onSubmit={scrollToBottom} />;
  return <div {...attachmentEvents(draftComposer.upload)} ref={chatRef} className="fleet-chat @container relative flex flex-col h-full min-w-0">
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
                : <p className="text-[14.5px] text-[var(--text-muted)]">{projectCount} {projectCount === 1 ? "project" : "projects"} across {machineCount} {machineCount === 1 ? "machine" : "machines"}.</p>
            ) : (
              <p className="text-[14.5px] text-[var(--text-muted)]">Start a conversation with {p.mateName}.</p>
            )}
          </div>
        )
      ) : <div ref={scrollRef} onScroll={() => {
        const el = scrollRef.current; if (!el) return;
        setScrolled(el.scrollTop > 4); const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
        if (dist <= 1) pinned.current = true;
        else if (el.scrollTop < lastScrollTop.current) pinned.current = false;
        lastScrollTop.current = el.scrollTop;
        if (el.scrollTop < 240 && (dist > 96 || !pinned.current)) loadEarlier();
        setShowScrollBottom(!pinned.current);
      }} className="flex-1 overflow-y-auto overflow-x-hidden overscroll-y-contain px-5 sm:px-7 flex flex-col">
        <div ref={contentRef} className="mx-auto w-full max-w-[var(--chat-max-w)] pt-5 pb-14 space-y-7">
          {earlierFailed && <p role="alert" className="text-center text-[13px] text-[var(--text-muted)]">Could not load earlier messages. <button type="button" onClick={() => loadEarlier(true)} className="cursor-pointer underline underline-offset-4">Retry</button></p>}
          <ActivityTranscript key={streamKey}>
            <PreservePageAnchor first={p.historyHead ?? delivered[0]?.id} viewport={scrollRef}><ChatMessages mateId={p.mateId} mateName={p.mateName} messages={delivered} decisions={decisions} inlineByMessage={inlineByMessage} decisionHandlers={decisionHandlers} animateAfterId={initialTail.current} onOpenCard={p.onOpenCard} onOpenFleetSetup={p.onOpenFleetSetup} onChatUiState={p.onChatUiState} onSend={p.onSend} /></PreservePageAnchor>
            <MateReply streamKey={streamKey} onOpenCard={p.onOpenCard} onOpenFleetSetup={p.onOpenFleetSetup} />
            {pending.map((msg) => <MessageRow key={msg.id} msg={msg} mateName={p.mateName} animate last={false} onOpenCard={p.onOpenCard} onOpenFleetSetup={p.onOpenFleetSetup} onChatUiState={p.onChatUiState} />)}
          </ActivityTranscript>
          <div className="h-1" />
        </div>
      </div>}
      <div className="relative w-full shrink-0">
        {!isEmpty && <button type="button" onClick={scrollToBottom} data-visible={showScrollBottom ? "true" : "false"} tabIndex={showScrollBottom ? 0 : -1} aria-hidden={!showScrollBottom} aria-label="Jump to latest" title="Jump to latest" className="fleet-scroll-btn fleet-press absolute left-1/2 -top-14 z-20 inline-flex h-9 w-9 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:bg-[var(--bg-elevated)] hover:border-[var(--border-strong)] cursor-pointer" style={{ boxShadow: "var(--shadow-floating)" }}><ArrowDown className="h-4 w-4" /></button>}
        <div className={isEmpty ? undefined : "fleet-composer-fade px-5 sm:px-7 pb-5 pt-4 -mt-6"}>{composer}</div>
      </div>
      {isEmpty && isFirstMate && <div className="flex w-full max-w-[var(--chat-max-w)] flex-wrap items-center justify-center gap-2 pt-1">{prompts.map((prompt) => <button key={prompt} type="button" onClick={() => void p.onSend(prompt)} className="fleet-press rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 px-3.5 py-1.5 text-[13px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)] cursor-pointer">{prompt}</button>)}</div>}
    </div>
  </div>;
}
