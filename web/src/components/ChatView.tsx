import { Component, memo, createContext, useContext, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { ArrowDown, ArrowUp, Check, ChevronRight, Copy, SlidersHorizontal, Terminal, Wrench } from "lucide-react";
import { useMateStream } from "../liveStream.ts";
import { api } from "../api.ts";
import { displayText } from "../../../src/attachments.ts";
import { AttachmentChips, AttachmentPicker, attachmentEvents } from "./Attachments.tsx";
import { useComposerDraft } from "../composerDrafts.ts";
import type { CaptainAnswer, Card, ChatMessage, ChatToolTrace, ChatTurnBlock, DiagnosticsReport } from "../types.ts";
import { fleetToolActions, type FleetAction } from "../../../src/axi/chatActions.ts";
import { GenerativeUI } from "./GenerativeUI.tsx";
import { DecisionCardSurface } from "./DecisionCardSurface.tsx";
import { Collapsible, ShimmerText, SidebarOpenButton, StatusDot } from "./ui.tsx";

interface Props {
  mateId: string; mateName: string; messages: ChatMessage[]; streamingText: string; streamingThinking: string;
  streamingThinkingActive?: boolean; streamingTools: ChatToolTrace[]; streamingTurnContent?: ChatTurnBlock[];
  streamingStartedAt?: number; busy: boolean; heldCards: Card[]; diagnostics?: DiagnosticsReport;
  projectCount: number; machineCount: number; workingCount: number; sidebarCollapsed?: boolean;
  onToggleSidebar?: () => void; onSend: (text: string, mode?: "steer", attachments?: string[]) => Promise<void>;
  onChatUiState: (messageId: string, patch: Record<string, unknown>) => Promise<void>;
  onResolveCard: (cardId: string, payload: CaptainAnswer) => Promise<void>;
  onSnoozeCard: (cardId: string, durationMs: number | null, reason: string) => Promise<void>;
  onUnsnoozeCard: (cardId: string) => Promise<void>;
  onCardUiState: (cardId: string, patch: Record<string, unknown>) => Promise<void>;
  onOpenCard: (cardId: string) => void;
  onOpenSettings: (tab?: "general" | "projects" | "machines" | "lanes" | "models") => void;
  onOpenInbox: () => void;
  onOpenFleetSetup: (tab: NonNullable<FleetAction["settings"]>, id?: string) => void;
}

const fmtDur = (ms?: number) => (!ms || ms < 100 ? "<0.1s" : ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`);
const fmtTime = (ts?: number) => { try { return ts ? new Date(ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : ""; } catch { return ""; } };
const Chevron = ({ open, className = "" }: { open: boolean; className?: string }) => (
  <ChevronRight className={`h-3.5 w-3.5 transition-transform duration-200 ease-[var(--ease-enter)] ${open ? "rotate-90" : ""} ${className}`} />
);

function CopyButton({ text, label = "Copy", compact = false }: { text: string; label?: string; compact?: boolean }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={async () => { try { await navigator.clipboard.writeText(text); setCopied(true); window.setTimeout(() => setCopied(false), 1600); } catch {} }}
      title={copied ? "Copied" : label} aria-label={copied ? "Copied" : label}
      className={`fleet-press inline-flex items-center gap-1.5 rounded-lg text-[12px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer ${compact ? "p-1.5" : "px-2 py-1"}`}
    >
      {copied ? <Check className="h-3.5 w-3.5 text-[var(--ok)] fleet-pop-in" /> : <Copy className="h-3.5 w-3.5" />}
      {!compact && <span>{copied ? "Copied" : label}</span>}
    </button>
  );
}

export const MarkdownProse = memo(function MarkdownProse({ text, streaming = false }: { text: string; streaming?: boolean }) {
  if (streaming) return <div className="fleet-prose whitespace-pre-wrap break-words">{text}<span className="fleet-streaming-dot" aria-hidden="true" /></div>;
  return (
    <div className="fleet-prose">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          code({ className, children, ...props }) {
            const match = /language-([\w-]+)/u.exec(className || "");
            const raw = String(children).replace(/\n$/u, "");
            if (match || String(children).endsWith("\n")) {
              return (
                <div className="my-3.5 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-inset)] overflow-hidden">
                  <div className="flex items-center justify-between px-4 py-2 border-b border-[var(--border-hairline)] bg-[var(--bg-elevated)]/45">
                    <span className="font-mono text-[12px] text-[var(--text-muted)]">{match?.[1] || "text"}</span>
                    <CopyButton text={raw} label="Copy code" />
                  </div>
                  <pre className="p-4 overflow-x-auto font-mono text-[13.5px] leading-[1.65] text-[var(--text-primary)] m-0"><code>{raw}</code></pre>
                </div>
              );
            }
            return <code className="fleet-inline-code" {...props}>{children}</code>;
          },
          pre: ({ children }) => <>{children}</>,
          a: ({ href, children, ...props }) => <a href={href} target="_blank" rel="noreferrer" {...props}>{children}</a>,
          table: ({ children, ...props }) => <div className="fleet-table-wrap"><table {...props}>{children}</table></div>,
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});

function ToolDetails({ tool }: { tool: ChatToolTrace }) {
  const [full, setFull] = useState(false);
  const isBash = tool.name === "bash";
  return (
    <div className="border-t border-[var(--border-hairline)] bg-[var(--bg-inset)] p-3 space-y-2.5">
      {tool.input && (
        <div>
          <div className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)] mb-1">{isBash ? "Command" : "Input"}</div>
          <pre className="m-0 font-mono text-[12.5px] leading-relaxed text-[var(--text-primary)] whitespace-pre-wrap break-words max-h-52 overflow-y-auto">{tool.input}</pre>
        </div>
      )}
      {tool.output && (
        <div>
          <div className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)] mb-1">Output</div>
          <pre className="m-0 font-mono text-[12.5px] leading-relaxed text-[var(--text-secondary)] whitespace-pre-wrap break-words max-h-64 overflow-y-auto">
            {full || tool.output.length <= 1600 ? tool.output : `${tool.output.slice(0, 1600)}...`}
          </pre>
          {tool.output.length > 1600 && <button type="button" className="mt-1.5 text-xs underline text-[var(--text-muted)] hover:text-[var(--text-secondary)] cursor-pointer" onClick={() => setFull((v) => !v)}>{full ? "Show less" : "Show full output"}</button>}
        </div>
      )}
    </div>
  );
}

function ToolStepItem({ tool }: { tool: ChatToolTrace }) {
  const [expanded, setExpanded] = useState(false);
  const isBash = tool.name === "bash";
  const hasDetails = Boolean(tool.input || tool.output);
  return (
    <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] overflow-hidden transition-colors">
      <button type="button" disabled={!hasDetails} onClick={() => hasDetails && setExpanded((v) => !v)} className="w-full flex items-center justify-between gap-2 px-3 py-2 text-left hover:bg-[var(--bg-hover)] transition-colors cursor-pointer disabled:cursor-default">
        <div className="flex items-center gap-2 min-w-0">
          {tool.status === "running" ? <StatusDot tone="brand" pulse /> : isBash ? <Terminal className="h-3.5 w-3.5 text-[var(--text-muted)] shrink-0" /> : <Wrench className="h-3.5 w-3.5 text-[var(--text-muted)] shrink-0" />}
          <span className="font-mono text-[12.5px] text-[var(--text-primary)] truncate">{tool.status === "running" ? <ShimmerText>{tool.summary || tool.name}</ShimmerText> : tool.summary || tool.name}</span>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {tool.durationMs !== undefined && <span className="font-mono text-[11.5px] text-[var(--text-muted)] tabular-nums">{fmtDur(tool.durationMs)}</span>}
          {tool.status !== "running" && <StatusDot tone={tool.status === "error" ? "danger" : "ok"} />}
          {hasDetails && <Chevron open={expanded} className="text-[var(--text-muted)]" />}
        </div>
      </button>
      {hasDetails && (
        <Collapsible open={expanded}>
          <ToolDetails tool={tool} />
        </Collapsible>
      )}
    </div>
  );
}

// Live replies become transcript rows when committed. Keep the reader's choice
// across that hand-off, scoped to this mounted transcript and this message.
const ActivityChoices = createContext<Set<number> | null>(null);
export function ActivityTranscript({ children }: { children: React.ReactNode }) {
  const [choices] = useState(() => new Set<number>());
  return <ActivityChoices.Provider value={choices}>{children}</ActivityChoices.Provider>;
}

function ActivityDrawer({ thinking, thinkingActive, tools = [], hiddenSummaries, durationMs, startedAt, live }: { thinking?: string; thinkingActive?: boolean; tools?: ChatToolTrace[]; hiddenSummaries?: ReadonlySet<string>; durationMs?: number; startedAt?: number; live?: boolean }) {
  const choices = useContext(ActivityChoices);
  const [open, setOpen] = useState(() => startedAt !== undefined && !!choices?.has(startedAt));
  const toggle = () => {
    if (startedAt !== undefined && choices) {
      if (open) choices.delete(startedAt); else choices.add(startedAt);
    }
    setOpen(!open);
  };
  const [elapsed, setElapsed] = useState(0);
  const boxRef = useRef<HTMLDivElement>(null);
  const hasThinking = Boolean(thinking?.trim());
  const hasTools = tools.length > 0;

  useEffect(() => {
    if (!live || !startedAt) return;
    const tick = () => setElapsed(Math.max(0, Date.now() - startedAt));
    tick();
    const t = window.setInterval(tick, 1000);
    return () => window.clearInterval(t);
  }, [live, startedAt]);

  useEffect(() => { if (live && open && boxRef.current) boxRef.current.scrollTop = Number.MAX_SAFE_INTEGER; }, [live, open, thinking]);
  if (!hasThinking && !hasTools && !live) return null;

  const active = tools.find((t) => t.status === "running");
  const activeLabel = active && (hiddenSummaries?.has(active.id) ? "Working" : active.summary || active.name);
  const singleTool = tools.length === 1 ? tools[0] : undefined;
  const toolLabel = singleTool && !hiddenSummaries?.has(singleTool.id) ? singleTool.summary : undefined;
  const parts = live
    ? [activeLabel || (thinkingActive || hasThinking ? "Thinking" : "Working"), ...(elapsed >= 1000 ? [fmtDur(elapsed)] : [])]
    : [...(hasThinking ? [durationMs ? `Thought for ${fmtDur(durationMs)}` : "Thinking"] : []), ...(hasTools ? [toolLabel || `${tools.length} ${tools.length === 1 ? "step" : "steps"}`] : [])];
  if (hasThinking && !hasTools) parts.push(thinking!.trim().split(/(?<=[.!?])\s|\n/)[0] || "");
  const label = parts.join(" · ") || "Details";

  return (
    <div className="mb-2.5">
      <button type="button" onClick={toggle} aria-expanded={open} className="fleet-press inline-flex max-w-full items-center gap-1.5 rounded-lg px-2.5 py-1 -ml-2.5 text-[13.5px] font-medium text-[var(--text-muted)] hover:text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer">
        {live ? <StatusDot tone="brand" pulse /> : <Chevron open={open} />}
        <span className="truncate max-w-full">{live ? <ShimmerText>{label}</ShimmerText> : label}</span>
        {live && <Chevron open={open} />}
      </button>
      <Collapsible open={open}>
        <div className="pt-2 pb-1 ml-1 pl-3.5 border-l border-[var(--border-subtle)] space-y-2.5">
          {hasThinking && (!live || open) && (
            <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3.5 py-3">
              <div className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)] mb-1.5">Thinking</div>
              <div ref={boxRef} className="text-[13.5px] leading-relaxed text-[var(--text-secondary)] whitespace-pre-wrap max-h-64 overflow-y-auto">{thinking}</div>
            </div>
          )}
          {hasTools && (!live || open) && <div className="space-y-2">{tools.map((tool) => <ToolStepItem key={tool.id} tool={tool} />)}</div>}
        </div>
      </Collapsible>
    </div>
  );
}

export { ActivityDrawer };

function WakeNotice({ msg, enter }: { msg: ChatMessage; enter: string }) {
  const [expanded, setExpanded] = useState(false);
  const lines = msg.text.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("Fleet inbox for ")).map((l) => l.replace(/^[-•]\s*/u, ""));
  return (
    <div className={`flex flex-col items-start ${enter}`}>
      <button type="button" onClick={() => setExpanded((v) => !v)} aria-expanded={expanded} className="fleet-press inline-flex max-w-full items-center gap-1.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3 py-1.5 text-left text-[12.5px] text-[var(--text-muted)] hover:text-[var(--text-secondary)] hover:border-[var(--border-subtle)] cursor-pointer">
        <Chevron open={expanded} className="shrink-0" />
        <span className="font-medium text-[var(--text-secondary)] shrink-0">Update</span>
        <span className="truncate">{lines[0] ?? msg.text}{lines.length > 1 ? ` (+${lines.length - 1} more)` : ""}</span>
      </button>
      <Collapsible open={expanded} className="w-full">
        <div className="mt-1.5 ml-1 pl-3 border-l border-[var(--border-subtle)] space-y-1 text-[12.5px] text-[var(--text-secondary)]">
          {lines.map((line, i) => <div key={i} className="break-words">{line}</div>)}
        </div>
      </Collapsible>
    </div>
  );
}

const ActivityPill = ({ text, cardId, onOpenCard }: { text: string; cardId?: string; onOpenCard?: Props["onOpenCard"] }) => (
  <button type="button" disabled={!cardId || !onOpenCard} onClick={() => cardId && onOpenCard?.(cardId)} className="fleet-press inline-flex max-w-full items-center gap-2 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3.5 py-1 text-left text-[12.5px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:border-[var(--border-subtle)] disabled:cursor-default cursor-pointer">
    <span className="break-words">{text}</span>
  </button>
);

export type FleetNav = Partial<Pick<Props, "onOpenCard" | "onOpenFleetSetup">>;
type FleetTool = { tool: ChatToolTrace; actions: FleetAction[] };

function splitTools(tools: ChatToolTrace[] = []) {
  const fleet: FleetTool[] = [];
  const other: ChatToolTrace[] = [];
  const hiddenSummaries = new Set<string>();
  for (const tool of tools) {
    const { actions, hasOtherCommands, hasHiddenFleetCalls } = fleetToolActions(tool, "mate");
    if (actions.length) fleet.push({ tool, actions });
    // Keep the full shell step in activity when it includes anything not
    // represented by a setup chip, without exposing Fleet calls in the label.
    if (!actions.length || hasOtherCommands || hasHiddenFleetCalls) {
      other.push(tool);
      if (actions.length || hasHiddenFleetCalls) hiddenSummaries.add(tool.id);
    }
  }
  return { fleet, other, hiddenSummaries };
}

export function FleetToolChips({ tool, actions, onOpenCard, onOpenFleetSetup }: FleetTool & FleetNav) {
  const [open, setOpen] = useState(false);
  return (
    <div className="my-2.5">
      <div className="flex flex-wrap items-center gap-1.5">
        {actions.map((a, i) => {
          const id = a.cardId, settings = a.settings;
          const navigate = id && onOpenCard ? () => onOpenCard(id) : settings && onOpenFleetSetup ? () => onOpenFleetSetup(settings, a.targetId) : undefined;
          const tone = a.tone === "error" ? "border-[var(--danger)] bg-[var(--danger-soft)] text-[var(--danger)]" : a.tone === "quiet" ? "border-[var(--border-hairline)] text-[var(--text-muted)]" : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]";
          const style = `inline-flex max-w-full items-center gap-2 rounded-full border px-3 py-1 text-left text-[12.5px] ${tone}`;
          const label = <>{a.tone === "running" && <StatusDot tone="brand" pulse />}<span className="break-words min-w-0">{a.text}</span></>;
          return navigate ? <button key={i} type="button" className={`fleet-press cursor-pointer hover:bg-[var(--bg-hover)] ${style}`} onClick={navigate}>{label}</button> : <span key={i} className={style}>{label}</span>;
        })}
        <button type="button" className="fleet-press shrink-0 rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] cursor-pointer" aria-expanded={open} aria-label="Fleet command details" title="Fleet command details" onClick={() => setOpen(!open)}>
          <Chevron open={open} />
        </button>
      </div>
      <Collapsible open={open}>
        <div className="mt-1.5 overflow-hidden rounded-xl border border-[var(--border-hairline)]">
          <ToolDetails tool={tool} />
        </div>
      </Collapsible>
    </div>
  );
}

function TurnContent({ blocks = [], fleet, nav, text, live, state, patch }: { state?: Record<string, unknown>; patch?: (p: Record<string, unknown>) => void; blocks?: ChatTurnBlock[]; fleet: FleetTool[]; nav: FleetNav; text?: string; live?: boolean }) {
  const refs = new Set(blocks.flatMap((b) => b.type === "tools" ? [b.callId] : []));
  const anchor = (t: ChatToolTrace) => t.parentCallId ?? t.id;
  const chips = (tools: FleetTool[]) => tools.map((f) => <FleetToolChips key={f.tool.id} {...f} {...nav} />);
  const chipBlock = (callId: string) => {
    const tools = fleet.filter(({ tool }) => anchor(tool) === callId);
    return tools.length ? <div key={callId}>{chips(tools)}</div> : null;
  };
  return (
    <div className="space-y-3">
      {chips(fleet.filter(({ tool }) => !refs.has(anchor(tool))))}
      {blocks.map((b, i) => b.type === "tools"
        ? chipBlock(b.callId)
        : b.type === "visual"
          ? <GenerativeUI key={b.partId} spec={b.payload} uiState={Object.fromEntries(Object.entries(state ?? {}).filter(([k]) => k.startsWith(b.partId + "/")).map(([k,v]) => [k.slice(b.partId.length + 1),v]))} onStateChange={p => patch?.(Object.fromEntries(Object.entries(p).map(([k,v]) => [b.partId + "/" + k,v])))} />
        // Legacy card blocks were dispatch pills, not captain decision cards.
        : b.type === "text" ? <MarkdownProse key={b.partId ?? i} text={b.text} /> : null)}
      {text && <MarkdownProse text={text} streaming={live} />}
    </div>
  );
}

const msgCopyText = (m: ChatMessage) => m.text?.trim() ? m.text : (m.turnContent?.filter((b): b is { type: "text"; text: string } => b.type === "text").map((b) => b.text).join("\n\n") ?? "");

export const ChatMessages = memo(function ChatMessages({ messages, animateAfterId, onOpenCard, onOpenFleetSetup, onChatUiState }: Pick<Props, "messages"> & { animateAfterId?: string } & FleetNav & Partial<Pick<Props, "onChatUiState">>) {
  const anchor = animateAfterId ? messages.findIndex(msg => msg.id === animateAfterId) : -1;
  const entering = anchor < 0 ? null : new Set(messages.slice(anchor + 1).map(msg => msg.id));
  let lastAssistant = -1;
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i]?.role === "assistant") { lastAssistant = i; break; }
  return messages.map((msg, idx) => {
    return <MessageRow key={msg.id} msg={msg} animate={entering?.has(msg.id) ?? false} last={idx === lastAssistant} onOpenCard={onOpenCard} onOpenFleetSetup={onOpenFleetSetup} onChatUiState={onChatUiState} />;
  });
});

const MessageRow = memo(function MessageRow({ msg, animate, last, onOpenCard, onOpenFleetSetup, onChatUiState }: {msg: ChatMessage; animate: boolean; last: boolean} & FleetNav & Partial<Pick<Props, "onChatUiState">>) {
    const enter = animate ? "fleet-msg-enter" : "";
    if (msg.role === "system") {
      if (msg.id.endsWith("-card") && msg.cardId && msg.text.startsWith(`Dispatched ${msg.cardId}: `)) return null;
      return msg.id.startsWith("fleet-wake-") || msg.text.startsWith("Fleet inbox for ")
        ? <WakeNotice key={msg.id} msg={msg} enter={enter} />
        : <div key={msg.id} className={`flex justify-center ${enter}`}><ActivityPill text={msg.text} cardId={msg.cardId} onOpenCard={onOpenCard} /></div>;
    }
    if (msg.role === "user") {
      return (
        <div key={msg.id} className={`group flex flex-col items-end ${enter}`}>
          <div className="fleet-user-message max-w-[88%] sm:max-w-[72%] whitespace-pre-wrap break-words">{displayText(msg.text,msg.attachments ?? [])}<AttachmentChips files={msg.attachments}/></div>
          {msg.delivery && <small className="text-[var(--text-muted)]">
            {msg.delivery === "steer" ? <><span aria-hidden="true" className="mr-1.5 inline-block h-1.5 w-1.5 rounded-full bg-current align-middle opacity-60" />Steering · delivered at next step</> : msg.delivery === "followUp" ? "Queued · after this turn" : msg.delivery === "failed" ? "Not sent" : "Withdrawn"}
            {(msg.delivery === "steer" || msg.delivery === "followUp") && <button type="button" className="ml-2 underline" onClick={() => void api.withdrawChat(msg.mateId, msg.id)}>Remove</button>}
          </small>}
          <div className="mt-1 flex items-center gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity duration-150"><CopyButton text={msg.text} label="Copy message" compact /></div>
        </div>
      );
    }
    const copy = msgCopyText(msg);
    const time = fmtTime(msg.ts);
    if (!copy && !msg.tools?.length && !msg.thinking && !msg.ui && msg.turnContent?.length && msg.turnContent.every((b) => b.type === "card")) return null;
    const { fleet, other, hiddenSummaries } = splitTools(msg.tools);
    return (
      <div key={msg.id} className={`group space-y-3 ${enter}`}>
        <div>
          <ActivityDrawer startedAt={msg.startedAt} thinking={msg.thinking} tools={other} hiddenSummaries={hiddenSummaries} durationMs={msg.durationMs} />
          <TurnContent fleet={fleet} blocks={msg.turnContent} state={msg.ui?.uiState} patch={p => void onChatUiState?.(msg.id,p)} nav={{ onOpenCard, onOpenFleetSetup }} text={msg.turnContent ? undefined : msg.text} />
        </div>
        {(msg.ui?.spec || msg.ui?.html) && <GenerativeUI spec={msg.ui.spec} html={msg.ui.html} uiState={msg.ui.uiState} onStateChange={(p) => void onChatUiState?.(msg.id, p)} />}
        {copy && (
          <div className={`flex items-center gap-2 pt-0.5 -ml-1.5 transition-opacity duration-150 ${last ? "opacity-100" : "opacity-0 group-hover:opacity-100 focus-within:opacity-100"}`}>
            <CopyButton text={copy} label="Copy response" compact />
            {time && <span className="text-[11.5px] text-[var(--text-muted)] tabular-nums">{time}</span>}
          </div>
        )}
      </div>
    );
});

export function LiveReply({ busy, streamingText, streamingThinking, streamingThinkingActive, streamingTools, streamingTurnContent, streamingStartedAt, onOpenCard, onOpenFleetSetup }: Pick<Props, "busy" | "streamingText" | "streamingThinking" | "streamingThinkingActive" | "streamingTools" | "streamingTurnContent" | "streamingStartedAt"> & FleetNav) {
  const { fleet, other, hiddenSummaries } = splitTools(streamingTools);
  return busy ? (
    <div className="space-y-2.5 fleet-msg-enter">
      <ActivityDrawer thinking={streamingThinking} thinkingActive={streamingThinkingActive} tools={other} hiddenSummaries={hiddenSummaries} startedAt={streamingStartedAt} key={streamingStartedAt} live />
      <TurnContent fleet={fleet} blocks={streamingTurnContent} nav={{ onOpenCard, onOpenFleetSetup }} text={streamingText} live />
    </div>
  ) : null;
}

export function composerAction(busy: boolean, text: string, trigger: "button" | "enter" | "escape" = "button") {
  if (trigger === "escape") return busy ? "stop" : "none";
  if (text.trim()) return "send";
  return busy && trigger === "button" ? "stop" : "none";
}

function MateReply({mateId, ...nav}: {mateId: string} & FleetNav) {
  const s = useMateStream(mateId, state => state);
  return <LiveReply busy={!!s?.busy} streamingText={s?.partialText ?? ""} streamingThinking={s?.partialThinking ?? ""} streamingThinkingActive={s?.thinkingActive} streamingTools={s?.activeTools ?? []} streamingTurnContent={s?.turnContent} streamingStartedAt={s?.startedAt} {...nav} />;
}

function ChatComposer({ chat, stopChat, onSubmit, composer }: {
  composer: ReturnType<typeof useComposerDraft>;
  chat: Pick<Props, "mateId" | "mateName" | "busy" | "projectCount" | "machineCount" | "onSend" | "onOpenSettings">;
  stopChat: () => void;
  onSubmit: () => void;
}) {
  const p = chat;
  const { draft, setDraft, restoreCursor } = composer;
  const input = draft.text;
  const [sendFailed, setSendFailed] = useState(false);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const attachTextarea = useCallback((el: HTMLTextAreaElement | null) => {
    textarea.current = el;
    restoreCursor(el);
  }, [restoreCursor]);
  useEffect(() => {
    const el = textarea.current;
    if (!el || CSS.supports("field-sizing", "content")) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [input]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = input.trim();
    if ((!trimmed && !draft.files?.length) || draft.uploading) return;
    if (!setDraft("", draft, {files:[], error:undefined})) return;
    setSendFailed(false);
    onSubmit();
    // The POST can fail after the user message was recorded (e.g. the mate turn
    // fails). Don't turn a potentially sent message back into a draft.
    try { await p.onSend(trimmed, "steer", draft.files?.map(f => f.id)); }
    catch { setSendFailed(true); }
  };

  const content = draft.files?.length ? "attachment" : input;
  const action = composerAction(p.busy, content);
  const stopping = action === "stop";
  return (
    <form onSubmit={handleSubmit} className="fleet-composer fleet-field-shell mx-auto w-full max-w-[var(--chat-max-w)]">
      {sendFailed && <p role="alert" className="px-1 text-[12.5px] text-[var(--danger)]">Chat request failed. Check the conversation before resending.</p>}
      <AttachmentChips files={draft.files} remove={composer.remove}/>
      <textarea
        ref={attachTextarea} value={input} onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
          e.preventDefault();
          if (composerAction(p.busy, content, "enter") === "send") e.currentTarget.form?.requestSubmit();
        }}
        rows={1} aria-label={`Message ${p.mateName}`} placeholder={`Message ${p.mateName}...`}
        className="[field-sizing:content] block w-full min-w-0 resize-none bg-transparent px-1 py-0.5 text-[length:var(--chat-type)] leading-[26px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none max-h-[220px]"
      />
      <div className="flex items-center justify-between gap-2 pt-0.5">
        <AttachmentPicker composer={composer}/>
        <button type="button" onClick={() => p.onOpenSettings("projects")} title={`${p.projectCount} projects · ${p.machineCount} machines - project settings`} aria-label="Open project settings" className="fleet-press inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 -ml-1 text-[12.5px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer">
          <SlidersHorizontal className="h-3.5 w-3.5" />
          <span>{p.projectCount} {p.projectCount === 1 ? "project" : "projects"} · {p.machineCount} {p.machineCount === 1 ? "machine" : "machines"}</span>
        </button>
        <button
          type={stopping ? "button" : "submit"}
          onClick={stopping ? stopChat : undefined}
          disabled={action === "none" || (!stopping && !!draft.uploading)}
          aria-label={stopping ? "Stop" : "Send message"}
          aria-keyshortcuts={stopping ? "Escape" : "Enter"}
          title={stopping ? "Stop (Esc)" : p.busy ? "Steer after the current step (Enter) · Stop (Esc)" : "Send message (Enter)"}
          className="fleet-press grid size-[44px] sm:size-9 shrink-0 place-items-center rounded-full bg-[var(--accent-bg)] text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] disabled:opacity-25 disabled:cursor-not-allowed cursor-pointer"
        >
          <ArrowUp aria-hidden="true" className={`col-start-1 row-start-1 h-4.5 w-4.5 transition-opacity duration-150 motion-reduce:transition-none ${stopping ? "opacity-0" : "opacity-100"}`} />
          <span aria-hidden="true" className={`col-start-1 row-start-1 h-3 w-3 rounded-[2px] bg-current transition-opacity duration-150 motion-reduce:transition-none ${stopping ? "opacity-100" : "opacity-0"}`} />
        </button>
      </div>
    </form>
  );
}

// Take the snapshot at commit time, not when the page request starts: the
// reader can keep scrolling (and the reply can keep growing) during the fetch.
type AnchorProps = { first?: string; viewport: React.RefObject<HTMLDivElement | null>; children: React.ReactNode };
class PreservePageAnchor extends Component<AnchorProps> {
  getSnapshotBeforeUpdate(prev: AnchorProps) {
    const viewport = this.props.viewport.current;
    if (!viewport || prev.first === this.props.first) return null;
    const top = viewport.getBoundingClientRect().top;
    const rows = viewport.firstElementChild?.children ?? [];
    for (const row of rows) {
      const rect = row.getBoundingClientRect();
      if (rect.bottom >= top) return {row, y: rect.top};
    }
    return null;
  }
  componentDidUpdate(_: AnchorProps, __: unknown, anchor: {row: Element; y: number} | null) {
    const viewport = this.props.viewport.current;
    if (anchor?.row.isConnected && viewport) viewport.scrollTop += anchor.row.getBoundingClientRect().top - anchor.y;
  }
  render() { return this.props.children; }
}

type ChatProps = Omit<Props, "busy" | `streaming${string}`> & {hasEarlier?: boolean; onEarlier: (mateId:string) => Promise<void>};
export function ChatView(p: ChatProps) {
  const busy = useMateStream(p.mateId, s => !!s?.busy);
  const loadingEarlier = useRef(false);
  const [scrolled, setScrolled] = useState(false);
  const [showScrollBottom, setShowScrollBottom] = useState(false);

  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const chatRef = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const initialTail = useRef<string | undefined>(undefined);
  const isEmpty = p.messages.length === 0 && !busy && p.heldCards.length === 0;
  initialTail.current ??= p.messages.at(-1)?.id;

  const scrollToBottom = useCallback(() => {
    pinned.current = true;
    setShowScrollBottom(false);
    const viewport = scrollRef.current;
    if (viewport) viewport.scrollTop = viewport.scrollHeight;
  }, []);

  useLayoutEffect(() => {
    pinned.current = true;
    setShowScrollBottom(false);
    const viewport = scrollRef.current;
    const content = contentRef.current;
    if (!viewport || !content) { setScrolled(false); return; }
    const follow = () => {
      if (pinned.current) viewport.scrollTop = viewport.scrollHeight;
    };
    follow();
    // Resize delivery runs before paint and covers streamed Markdown, the
    // final reply, lazy content, and the composer changing viewport height.
    const observer = new ResizeObserver(follow);
    observer.observe(viewport);
    observer.observe(content);
    return () => observer.disconnect();
  }, [isEmpty]);

  const stopChat = useCallback(() => { void api.stopChat(p.mateId); }, [p.mateId]);
  const escapeStops = composerAction(busy, "", "escape") === "stop";
  useEffect(() => {
    if (!escapeStops) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || e.repeat) return;
      // Allow Escape after focus leaves the composer, but not in another UI surface.
      if (e.target !== document.body && !(e.target instanceof Node && chatRef.current?.contains(e.target))) return;
      e.preventDefault();
      stopChat();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [escapeStops, stopChat, chatRef]);

  const issues = (p.diagnostics?.issues ?? []).filter((i) => i.severity === "error" || i.severity === "warn");
  const prompts = p.projectCount === 0
    ? ["Check Fleet health and connected machines", "Help me connect my first project", "Show what you can do"]
    : ["What's the current Fleet status?", "Summarize recent work and open cards", "Check project and machine health"];

  const draftComposer = useComposerDraft(`chat:${p.mateId}`);
  const composer = <ChatComposer composer={draftComposer} chat={{ ...p, busy }} stopChat={stopChat} onSubmit={scrollToBottom} />;

  return (
    <div {...attachmentEvents(draftComposer.upload)} ref={chatRef} className="fleet-chat relative flex flex-col h-full min-w-0">
      <header className={`h-14 shrink-0 px-4 sm:px-6 flex items-center justify-between gap-3 border-b transition-colors duration-200 ${scrolled ? "border-[var(--border-hairline)]" : "border-transparent"}`}>
        <div className="flex items-center gap-2 min-w-0">
          <SidebarOpenButton show={p.sidebarCollapsed} onClick={p.onToggleSidebar} />
          <h1 className="text-[16px] font-semibold tracking-tight text-[var(--text-primary)] truncate px-1">{p.mateName}</h1>
          {p.workingCount > 0 && (
            <button type="button" onClick={p.onOpenInbox} className="fleet-press inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-0.5 text-[12px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] cursor-pointer">
              <StatusDot tone="ok" pulse /><span className="tabular-nums">{p.workingCount} working</span>
            </button>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          {issues.length > 0 && (
            <button type="button" onClick={() => p.onOpenSettings("general")} className="fleet-press inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[13px] text-[var(--warn)] hover:bg-[var(--warn-soft)] cursor-pointer">
              <StatusDot tone={issues.some((i) => i.severity === "error") ? "danger" : "warn"} />
              <span className="hidden sm:inline">{issues.length} {issues.length === 1 ? "issue" : "issues"}</span>
            </button>
          )}
        </div>
      </header>

      {isEmpty ? (
        <div className="flex-1 overflow-y-auto px-5 sm:px-7 flex flex-col items-center justify-center pb-14">
          <div className="w-full max-w-[var(--chat-max-w)] space-y-6 fleet-view-enter">
            <div className="text-center space-y-2">
              <h2 className="text-[28px] sm:text-[32px] font-semibold tracking-tight text-[var(--text-primary)]">{p.mateId === "firstmate" ? "What are we working on, captain?" : p.mateName}</h2>
              {p.projectCount === 0 ? (
                <p className="text-[15px] text-[var(--text-muted)] max-w-lg mx-auto leading-relaxed">
                  No projects connected yet. Tell me a repo name or URL to clone one in, or{" "}
                  <button type="button" onClick={() => p.onOpenSettings("projects")} className="text-[var(--text-primary)] underline underline-offset-4 hover:text-[var(--brand)] transition-colors cursor-pointer">configure in Settings</button>.
                </p>
              ) : <p className="text-[14.5px] text-[var(--text-muted)]">{p.projectCount} {p.projectCount === 1 ? "project" : "projects"} across {p.machineCount} {p.machineCount === 1 ? "machine" : "machines"}.</p>}
            </div>
            {composer}
            <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
              {prompts.map((prompt) => (
                <button key={prompt} type="button" onClick={() => void p.onSend(prompt)} className="fleet-press rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 px-3.5 py-1.5 text-[13px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)] cursor-pointer">{prompt}</button>
              ))}
            </div>
          </div>
        </div>
      ) : (
        <>
          <div
            ref={scrollRef}
            onScroll={() => {
              const el = scrollRef.current;
              if (!el) return;
              setScrolled(el.scrollTop > 4);
              const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
              pinned.current = dist <= 1;
              if (el.scrollTop < 240 && dist > 96 && p.hasEarlier && !loadingEarlier.current) {
                loadingEarlier.current = true;
                void p.onEarlier(p.mateId).catch(() => {}).finally(() => { loadingEarlier.current = false; });
              }
              setShowScrollBottom(!pinned.current);
            }}
            className="flex-1 overflow-y-auto overflow-x-hidden overscroll-y-contain px-5 sm:px-7 flex flex-col"
          >
            <div ref={contentRef} className="mx-auto w-full max-w-[var(--chat-max-w)] pt-5 pb-14 space-y-7">
              <ActivityTranscript key={p.mateId}>
              <PreservePageAnchor first={p.messages[0]?.id} viewport={scrollRef}>
              <ChatMessages messages={p.messages} animateAfterId={initialTail.current} onOpenCard={p.onOpenCard} onOpenFleetSetup={p.onOpenFleetSetup} onChatUiState={p.onChatUiState} />
              </PreservePageAnchor>
              {p.heldCards.length > 0 && (
                <div className="space-y-3 pt-1">
                  {p.heldCards.map((card) => (
                    <DecisionCardSurface key={card.cardUi?.promptId ?? card.id} card={card} onResolve={p.onResolveCard} onSnooze={p.onSnoozeCard} onUnsnooze={p.onUnsnoozeCard} onUiStateChange={p.onCardUiState} onOpenCard={p.onOpenCard} />
                  ))}
                </div>
              )}
              <MateReply mateId={p.mateId} onOpenCard={p.onOpenCard} onOpenFleetSetup={p.onOpenFleetSetup} />
              </ActivityTranscript>
              <div className="h-1" />
            </div>
          </div>
          <div className="relative shrink-0">
            <button type="button" onClick={scrollToBottom} data-visible={showScrollBottom ? "true" : "false"} tabIndex={showScrollBottom ? 0 : -1} aria-hidden={!showScrollBottom} aria-label="Jump to latest" title="Jump to latest" className="fleet-scroll-btn fleet-press absolute left-1/2 -top-14 z-20 inline-flex h-9 w-9 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:bg-[var(--bg-elevated)] hover:border-[var(--border-strong)] cursor-pointer" style={{ boxShadow: "var(--shadow-floating)" }}>
              <ArrowDown className="h-4 w-4" />
            </button>
            <div className="fleet-composer-fade px-5 sm:px-7 pb-5 pt-4 -mt-6">{composer}</div>
          </div>
        </>
      )}
    </div>
  );
}
