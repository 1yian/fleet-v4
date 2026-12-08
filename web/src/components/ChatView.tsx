import { useCallback, useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronRight,
  Copy,
  FileText,
  Loader2,
  PanelLeftOpen,
  SlidersHorizontal,
  Terminal,
  Wrench,
  X,
} from "lucide-react";
import type { CaptainAnswer, Card, ChatMessage, ChatToolTrace, ChatTurnBlock, DiagnosticsReport } from "../types.ts";
import { GenerativeUI } from "./GenerativeUI.tsx";
import { DecisionCardSurface } from "./DecisionCardSurface.tsx";
import { Button, Collapsible, ShimmerText, StatusDot, Textarea } from "./ui.tsx";

interface Props {
  mateId: string;
  mateName: string;
  messages: ChatMessage[];
  streamingText: string;
  streamingThinking: string;
  streamingThinkingActive?: boolean;
  streamingTools: ChatToolTrace[];
  streamingTurnContent?: ChatTurnBlock[];
  streamingStartedAt?: number;
  busy: boolean;
  heldCards: Card[];
  charter: string;
  diagnostics?: DiagnosticsReport;
  projectCount: number;
  machineCount: number;
  workingCount: number;
  sidebarCollapsed?: boolean;
  onToggleSidebar?: () => void;
  onSend: (text: string) => Promise<void>;
  onSaveCharter: (content: string) => Promise<void>;
  onChatUiState: (messageId: string, patch: Record<string, unknown>) => Promise<void>;
  onResolveCard: (cardId: string, payload: CaptainAnswer) => Promise<void>;
  onSnoozeCard: (cardId: string, durationMs: number | null, reason: string) => Promise<void>;
  onUnsnoozeCard: (cardId: string) => Promise<void>;
  onCardUiState: (cardId: string, patch: Record<string, unknown>) => Promise<void>;
  onOpenCard: (cardId: string) => void;
  onOpenSettings: (tab?: "general" | "projects" | "machines" | "lanes" | "models") => void;
  onOpenInbox: () => void;
}

function formatDuration(ms?: number): string {
  if (!ms || ms < 100) return "<0.1s";
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatTime(ts?: number): string {
  if (!ts) return "";
  try {
    return new Date(ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  } catch {
    return "";
  }
}

function CopyButton({ text, label = "Copy", compact = false }: { text: string; label?: string; compact?: boolean }) {
  const [copied, setCopied] = useState(false);
  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {}
  };

  return (
    <button
      type="button"
      onClick={handleCopy}
      title={copied ? "Copied" : label}
      aria-label={copied ? "Copied" : label}
      className={`fleet-press inline-flex items-center gap-1.5 rounded-lg text-[12px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer ${
        compact ? "p-1.5" : "px-2 py-1"
      }`}
    >
      {copied ? (
        <Check className="h-3.5 w-3.5 text-[var(--ok)] fleet-pop-in" />
      ) : (
        <Copy className="h-3.5 w-3.5" />
      )}
      {!compact && <span>{copied ? "Copied" : label}</span>}
    </button>
  );
}

function CodeBlock({ language, code }: { language?: string; code: string }) {
  return (
    <div className="my-3.5 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-inset)] overflow-hidden">
      <div className="flex items-center justify-between px-4 py-2 border-b border-[var(--border-hairline)] bg-[var(--bg-elevated)]/45">
        <span className="font-mono text-[12px] text-[var(--text-muted)]">{language || "text"}</span>
        <CopyButton text={code} label="Copy code" />
      </div>
      <pre className="p-4 overflow-x-auto font-mono text-[13.5px] leading-[1.65] text-[var(--text-primary)] m-0">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function MarkdownProse({ text, streaming = false }: { text: string; streaming?: boolean }) {
  return (
    <div className="fleet-prose">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          code({ className, children, ...props }) {
            const match = /language-([\w-]+)/u.exec(className || "");
            const raw = String(children).replace(/\n$/u, "");
            const isBlock = Boolean(match) || String(children).endsWith("\n");
            if (isBlock) {
              return <CodeBlock language={match?.[1]} code={raw} />;
            }
            return (
              <code className="fleet-inline-code" {...props}>
                {children}
              </code>
            );
          },
          pre({ children }) {
            return <>{children}</>;
          },
          a({ href, children, ...props }) {
            return (
              <a href={href} target="_blank" rel="noreferrer" {...props}>
                {children}
              </a>
            );
          },
          table({ children, ...props }) {
            return (
              <div className="fleet-table-wrap">
                <table {...props}>{children}</table>
              </div>
            );
          },
        }}
      >
        {text}
      </ReactMarkdown>
      {streaming && <span className="fleet-streaming-dot" aria-hidden="true" />}
    </div>
  );
}

function ToolStepItem({ tool }: { tool: ChatToolTrace }) {
  const [expanded, setExpanded] = useState(false);
  const [fullOutput, setFullOutput] = useState(false);
  const isBash = tool.name === "bash";
  const hasDetails = Boolean(tool.input || tool.output);

  return (
    <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] overflow-hidden transition-colors">
      <button
        type="button"
        disabled={!hasDetails}
        onClick={() => hasDetails && setExpanded((v) => !v)}
        className="w-full flex items-center justify-between gap-2 px-3 py-2 text-left hover:bg-[var(--bg-hover)] transition-colors cursor-pointer disabled:cursor-default"
      >
        <div className="flex items-center gap-2 min-w-0">
          {tool.status === "running" ? (
            <StatusDot tone="brand" pulse />
          ) : isBash ? (
            <Terminal className="h-3.5 w-3.5 text-[var(--text-muted)] shrink-0" />
          ) : (
            <Wrench className="h-3.5 w-3.5 text-[var(--text-muted)] shrink-0" />
          )}
          <span className="font-mono text-[12.5px] text-[var(--text-primary)] truncate">
            {tool.status === "running" ? (
              <ShimmerText>{tool.summary || tool.name}</ShimmerText>
            ) : (
              tool.summary || tool.name
            )}
          </span>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {tool.durationMs !== undefined && (
            <span className="font-mono text-[11.5px] text-[var(--text-muted)] tabular-nums">
              {formatDuration(tool.durationMs)}
            </span>
          )}
          {tool.status !== "running" && (
            <StatusDot tone={tool.status === "error" ? "danger" : "ok"} />
          )}
          {hasDetails && (
            <ChevronRight
              className={`h-3.5 w-3.5 text-[var(--text-muted)] transition-transform duration-200 ease-[var(--ease-enter)] ${
                expanded ? "rotate-90" : ""
              }`}
            />
          )}
        </div>
      </button>

      {hasDetails && (
        <Collapsible open={expanded}>
          <div className="border-t border-[var(--border-hairline)] bg-[var(--bg-inset)] p-3 space-y-2.5">
            {tool.input && (
              <div>
                <div className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)] mb-1">
                  {isBash ? "Command" : "Input"}
                </div>
                <pre className="m-0 font-mono text-[12.5px] leading-relaxed text-[var(--text-primary)] whitespace-pre-wrap break-words max-h-52 overflow-y-auto">
                  {tool.input}
                </pre>
              </div>
            )}
            {tool.output && (
              <div>
                <div className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)] mb-1">
                  Output
                </div>
                <pre className="m-0 font-mono text-[12.5px] leading-relaxed text-[var(--text-secondary)] whitespace-pre-wrap break-words max-h-64 overflow-y-auto">
                  {fullOutput || tool.output.length <= 1600 ? tool.output : `${tool.output.slice(0, 1600)}...`}
                </pre>
                {tool.output.length > 1600 && (
                  <button
                    type="button"
                    className="mt-1.5 text-xs underline text-[var(--text-muted)] hover:text-[var(--text-secondary)] cursor-pointer"
                    onClick={() => setFullOutput((v) => !v)}
                  >
                    {fullOutput ? "Show less" : "Show full output"}
                  </button>
                )}
              </div>
            )}
          </div>
        </Collapsible>
      )}
    </div>
  );
}

function ActivityDrawer({
  thinking,
  thinkingActive,
  tools,
  durationMs,
  startedAt,
  hasAnswerText,
  live,
}: {
  thinking?: string;
  thinkingActive?: boolean;
  tools?: ChatToolTrace[];
  durationMs?: number;
  startedAt?: number;
  hasAnswerText?: boolean;
  live?: boolean;
}) {
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const [liveElapsed, setLiveElapsed] = useState<number>(0);
  const thinkingBoxRef = useRef<HTMLDivElement>(null);

  const toolList = tools ?? [];
  const hasThinking = Boolean(thinking && thinking.trim().length > 0);
  const hasTools = toolList.length > 0;

  useEffect(() => {
    if (!live || !startedAt) return;
    setLiveElapsed(Math.max(0, Date.now() - startedAt));
    const timer = window.setInterval(() => {
      setLiveElapsed(Math.max(0, Date.now() - startedAt));
    }, 200);
    return () => window.clearInterval(timer);
  }, [live, startedAt]);

  const autoOpen = Boolean(live && (hasThinking || hasTools) && !hasAnswerText);
  const open = userOpen ?? autoOpen;

  useEffect(() => {
    if (live && open && thinkingBoxRef.current) {
      thinkingBoxRef.current.scrollTop = thinkingBoxRef.current.scrollHeight;
    }
  }, [live, open, thinking]);

  if (!hasThinking && !hasTools && !live) return null;

  const activeTool = toolList.find((t) => t.status === "running");
  const labelParts: string[] = [];
  if (live) {
    if (activeTool) labelParts.push(activeTool.summary || activeTool.name);
    else if (thinkingActive || hasThinking) labelParts.push("Thinking");
    else labelParts.push("Working");
    if (liveElapsed >= 1000) labelParts.push(formatDuration(liveElapsed));
  } else {
    if (hasThinking) labelParts.push(durationMs ? `Thought for ${formatDuration(durationMs)}` : "Thinking");
    if (hasTools) {
      if (toolList.length === 1 && toolList[0]?.summary) {
        labelParts.push(toolList[0].summary);
      } else {
        labelParts.push(`${toolList.length} ${toolList.length === 1 ? "step" : "steps"}`);
      }
    }
  }

  const label = labelParts.join(" · ") || "Details";

  return (
    <div className="mb-2.5">
      <button
        type="button"
        onClick={() => setUserOpen(!open)}
        aria-expanded={open}
        className="fleet-press inline-flex max-w-full items-center gap-1.5 rounded-lg px-2.5 py-1 -ml-2.5 text-[13.5px] font-medium text-[var(--text-muted)] hover:text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
      >
        {live ? (
          <StatusDot tone="brand" pulse />
        ) : (
          <ChevronRight
            className={`h-3.5 w-3.5 transition-transform duration-200 ease-[var(--ease-enter)] ${
              open ? "rotate-90" : ""
            }`}
          />
        )}
        <span className="truncate max-w-full">
          {live ? <ShimmerText>{label}</ShimmerText> : label}
        </span>
        {live && (
          <ChevronRight
            className={`h-3.5 w-3.5 transition-transform duration-200 ease-[var(--ease-enter)] ${
              open ? "rotate-90" : ""
            }`}
          />
        )}
      </button>

      <Collapsible open={open}>
        <div className="pt-2 pb-1 ml-1 pl-3.5 border-l border-[var(--border-subtle)] space-y-2.5">
          {hasThinking && (
            <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3.5 py-3">
              <div className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)] mb-1.5">
                Thinking
              </div>
              <div
                ref={thinkingBoxRef}
                className="text-[13.5px] leading-relaxed text-[var(--text-secondary)] whitespace-pre-wrap max-h-64 overflow-y-auto"
              >
                {thinking}
              </div>
            </div>
          )}
          {hasTools && (
            <div className="space-y-2">
              {toolList.map((tool) => (
                <ToolStepItem key={tool.id} tool={tool} />
              ))}
            </div>
          )}
        </div>
      </Collapsible>
    </div>
  );
}

function WakeNotice({ msg }: { msg: ChatMessage }) {
  const [expanded, setExpanded] = useState(false);
  const lines = msg.text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("Fleet inbox for "));
  const cleanLines = lines.map((l) => l.replace(/^[-•]\s*/u, ""));
  const headline = cleanLines[0] ?? msg.text;
  const more = cleanLines.length > 1 ? ` (+${cleanLines.length - 1} more)` : "";
  return (
    <div className="flex flex-col items-start fleet-msg-enter">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
        className="fleet-press inline-flex max-w-full items-center gap-1.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3 py-1.5 text-left text-[12.5px] text-[var(--text-muted)] hover:text-[var(--text-secondary)] hover:border-[var(--border-subtle)] cursor-pointer"
      >
        <ChevronRight
          className={`h-3.5 w-3.5 shrink-0 transition-transform duration-200 ease-[var(--ease-enter)] ${
            expanded ? "rotate-90" : ""
          }`}
        />
        <span className="font-medium text-[var(--text-secondary)] shrink-0">Update</span>
        <span className="truncate">
          {headline}
          {more}
        </span>
      </button>
      <Collapsible open={expanded} className="w-full">
        <div className="mt-1.5 ml-1 pl-3 border-l border-[var(--border-subtle)] space-y-1 text-[12.5px] text-[var(--text-secondary)]">
          {cleanLines.map((line, i) => (
            <div key={i} className="break-words">
              {line}
            </div>
          ))}
        </div>
      </Collapsible>
    </div>
  );
}

function ActivityPill({ text, cardId, onOpenCard }: { text: string; cardId?: string; onOpenCard?: Props["onOpenCard"] }) {
  return (
    <button
      type="button"
      disabled={!cardId || !onOpenCard}
      onClick={() => cardId && onOpenCard?.(cardId)}
      className="fleet-press inline-flex max-w-full items-center gap-2 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3.5 py-1 text-left text-[12.5px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:border-[var(--border-subtle)] disabled:cursor-default cursor-pointer"
    >
      <span className="break-words">{text}</span>
    </button>
  );
}

function TurnContent({ blocks, onOpenCard }: { blocks: ChatTurnBlock[]; onOpenCard?: Props["onOpenCard"] }) {
  return (
    <div className="space-y-3">
      {blocks.map((block, index) =>
        block.type === "card" ? (
          <div key={block.cardId} className="flex">
            <ActivityPill text={block.text} cardId={block.cardId} onOpenCard={onOpenCard} />
          </div>
        ) : (
          <MarkdownProse key={index} text={block.text} />
        ),
      )}
    </div>
  );
}

function groupLegacyDispatches(messages: ChatMessage[]): ChatMessage[] {
  const grouped: ChatMessage[] = [];
  let pending: ChatTurnBlock[] = [];
  let first: ChatMessage | undefined;
  for (const msg of messages) {
    if (msg.role === "system" && msg.id.endsWith("-card") && msg.cardId && msg.text.startsWith(`Dispatched ${msg.cardId}: `)) {
      first ??= msg;
      pending.push({ type: "card", text: msg.text, cardId: msg.cardId });
    } else if (first && msg.role === "assistant") {
      grouped.push({ ...msg, turnContent: [...pending, ...(msg.turnContent ?? [{ type: "text", text: msg.text }])] });
      first = undefined;
      pending = [];
    } else {
      if (first) grouped.push({ ...first, role: "assistant", turnContent: pending });
      first = undefined;
      pending = [];
      grouped.push(msg);
    }
  }
  if (first) grouped.push({ ...first, role: "assistant", turnContent: pending });
  return grouped;
}

function extractMessageText(msg: ChatMessage): string {
  if (msg.text && msg.text.trim()) return msg.text;
  if (msg.turnContent?.length) {
    return msg.turnContent
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text)
      .join("\n\n");
  }
  return "";
}

export function ChatMessages({
  messages,
  animateFromIndex = Infinity,
  onOpenCard,
  onChatUiState,
}: Pick<Props, "messages"> & { animateFromIndex?: number } & Partial<Pick<Props, "onOpenCard" | "onChatUiState">>) {
  const grouped = groupLegacyDispatches(messages);
  let lastAssistantIdx = -1;
  for (let i = grouped.length - 1; i >= 0; i--) {
    if (grouped[i]?.role === "assistant") {
      lastAssistantIdx = i;
      break;
    }
  }

  return grouped.map((msg, idx) => {
    const enterClass = idx >= animateFromIndex ? "fleet-msg-enter" : "";
    if (msg.role === "system") {
      if (msg.id.startsWith("fleet-wake-") || msg.text.startsWith("Fleet inbox for ")) {
        return <WakeNotice key={msg.id} msg={msg} />;
      }
      return (
        <div key={msg.id} className={`flex justify-center ${enterClass}`}>
          <ActivityPill text={msg.text} cardId={msg.cardId} onOpenCard={onOpenCard} />
        </div>
      );
    }

    if (msg.role === "user") {
      return (
        <div key={msg.id} className={`group flex flex-col items-end ${enterClass}`}>
          <div className="fleet-user-message max-w-[88%] sm:max-w-[72%] whitespace-pre-wrap break-words">
            {msg.text}
          </div>
          <div className="mt-1 flex items-center gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity duration-150">
            <CopyButton text={msg.text} label="Copy message" compact />
          </div>
        </div>
      );
    }

    const copyText = extractMessageText(msg);
    const isLatestAssistant = idx === lastAssistantIdx;
    const timeLabel = formatTime(msg.ts);

    return (
      <div key={msg.id} className={`group space-y-3 ${enterClass}`}>
        <div>
          <ActivityDrawer thinking={msg.thinking} tools={msg.tools} durationMs={msg.durationMs} />
          {msg.turnContent ? (
            <TurnContent blocks={msg.turnContent} onOpenCard={onOpenCard} />
          ) : (
            msg.text && <MarkdownProse text={msg.text} />
          )}
        </div>
        {(msg.ui?.spec || msg.ui?.html) && (
          <GenerativeUI
            spec={msg.ui.spec}
            html={msg.ui.html}
            uiState={msg.ui.uiState}
            onStateChange={(patch) => void onChatUiState?.(msg.id, patch)}
          />
        )}
        {copyText && (
          <div
            className={`flex items-center gap-2 pt-0.5 -ml-1.5 transition-opacity duration-150 ${
              isLatestAssistant
                ? "opacity-75 hover:opacity-100"
                : "opacity-0 group-hover:opacity-100 focus-within:opacity-100"
            }`}
          >
            <CopyButton text={copyText} label="Copy response" compact />
            {timeLabel && <span className="text-[11.5px] text-[var(--text-muted)] tabular-nums">{timeLabel}</span>}
          </div>
        )}
      </div>
    );
  });
}

export function LiveReply({
  busy,
  streamingText,
  streamingThinking,
  streamingThinkingActive,
  streamingTools,
  streamingTurnContent,
  streamingStartedAt,
  onOpenCard,
}: Pick<
  Props,
  | "busy"
  | "streamingText"
  | "streamingThinking"
  | "streamingThinkingActive"
  | "streamingTools"
  | "streamingTurnContent"
  | "streamingStartedAt"
> &
  Partial<Pick<Props, "onOpenCard">>) {
  return (
    busy && (
      <div className="space-y-2.5 fleet-msg-enter">
        <ActivityDrawer
          thinking={streamingThinking}
          thinkingActive={streamingThinkingActive}
          tools={streamingTools}
          startedAt={streamingStartedAt}
          hasAnswerText={Boolean(streamingText && streamingText.trim().length > 0)}
          live
        />
        {streamingTurnContent && <TurnContent blocks={streamingTurnContent} onOpenCard={onOpenCard} />}
        {streamingText && <MarkdownProse text={streamingText} streaming />}
      </div>
    )
  );
}

export function ChatView({
  mateId,
  mateName,
  messages,
  streamingText,
  streamingThinking,
  streamingThinkingActive,
  streamingTools,
  streamingTurnContent,
  streamingStartedAt,
  busy,
  heldCards,
  charter,
  diagnostics,
  projectCount,
  machineCount,
  workingCount,
  sidebarCollapsed,
  onToggleSidebar,
  onSend,
  onSaveCharter,
  onChatUiState,
  onResolveCard,
  onSnoozeCard,
  onUnsnoozeCard,
  onCardUiState,
  onOpenCard,
  onOpenSettings,
  onOpenInbox,
}: Props) {
  const [input, setInput] = useState("");
  const [showCharter, setShowCharter] = useState(false);
  const [charterDraft, setCharterDraft] = useState(charter);
  const [savingCharter, setSavingCharter] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const [showScrollBottom, setShowScrollBottom] = useState(false);

  const scrollRef = useRef<HTMLDivElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const pinnedToBottom = useRef(true);
  const didInitialSnap = useRef(false);
  const programmaticScrollUntil = useRef(0);
  const initialMsgCount = useRef<number | null>(null);

  const isEmpty = messages.length === 0 && !busy && heldCards.length === 0;

  if (initialMsgCount.current === null && messages.length > 0) {
    initialMsgCount.current = messages.length;
  }

  useEffect(() => {
    setCharterDraft(charter);
  }, [charter, mateId]);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => {
    const el = scrollRef.current;
    pinnedToBottom.current = true;
    setShowScrollBottom(false);
    if (!el) return;
    if (behavior === "auto") {
      el.scrollTop = el.scrollHeight;
      setScrolled(el.scrollTop > 4);
      return;
    }
    programmaticScrollUntil.current = Date.now() + 700;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }, []);

  useEffect(() => {
    if (isEmpty) {
      setScrolled(false);
      setShowScrollBottom(false);
      pinnedToBottom.current = true;
      didInitialSnap.current = false;
      return;
    }
    if (!didInitialSnap.current) {
      didInitialSnap.current = true;
      scrollToBottom("auto");
      requestAnimationFrame(() => scrollToBottom("auto"));
      return;
    }
    if (pinnedToBottom.current) {
      const mode = streamingText || streamingThinking ? "auto" : "smooth";
      scrollToBottom(mode);
      if (!busy) {
        requestAnimationFrame(() => scrollToBottom("auto"));
      }
    }
  }, [
    isEmpty,
    busy,
    messages.length,
    streamingText,
    streamingThinking,
    streamingTools.length,
    streamingTurnContent?.length,
    heldCards.length,
    scrollToBottom,
  ]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [input]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    setScrolled(el.scrollTop > 4);
    if (Date.now() < programmaticScrollUntil.current) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    pinnedToBottom.current = distanceFromBottom < 96;
    setShowScrollBottom(distanceFromBottom > 180);
  };

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const trimmed = input.trim();
    if (!trimmed || busy) return;
    setInput("");
    pinnedToBottom.current = true;
    await onSend(trimmed);
  };

  const handleCharterSave = async () => {
    setSavingCharter(true);
    try {
      await onSaveCharter(charterDraft);
      setSavedNotice(true);
      window.setTimeout(() => setSavedNotice(false), 1800);
      setShowCharter(false);
    } finally {
      setSavingCharter(false);
    }
  };

  const actionableIssues = (diagnostics?.issues ?? []).filter((i) => i.severity === "error" || i.severity === "warn");

  const quickPrompts =
    projectCount === 0
      ? [
          "Check Fleet health and connected machines",
          "Help me connect my first project",
          "Show what you can do",
        ]
      : [
          "What's the current Fleet status?",
          "Summarize recent work and open cards",
          "Check project and machine health",
        ];

  const composerForm = (
    <form
      onSubmit={handleSubmit}
      className="fleet-composer mx-auto w-full max-w-[var(--chat-max-w)]"
    >
      <textarea
        ref={textareaRef}
        value={input}
        onChange={(e) => setInput(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            void handleSubmit();
          }
        }}
        rows={1}
        placeholder={`Message ${mateName}...`}
        className="w-full min-w-0 resize-none bg-transparent px-1 py-0.5 text-[length:var(--chat-type)] leading-[26px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none max-h-[220px]"
      />
      <div className="flex items-center justify-between gap-2 pt-0.5">
        <button
          type="button"
          onClick={() => onOpenSettings("projects")}
          title={`${projectCount} projects · ${machineCount} machines - project settings`}
          aria-label="Open project settings"
          className="fleet-press inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 -ml-1 text-[12.5px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
        >
          <SlidersHorizontal className="h-3.5 w-3.5" />
          <span>
            {projectCount} {projectCount === 1 ? "project" : "projects"} · {machineCount}{" "}
            {machineCount === 1 ? "machine" : "machines"}
          </span>
        </button>

        <button
          type="submit"
          disabled={busy || !input.trim()}
          aria-label="Send message"
          className={`fleet-press inline-flex h-9 w-9 items-center justify-center rounded-full bg-[var(--accent-bg)] text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] disabled:opacity-25 disabled:cursor-not-allowed cursor-pointer ${
            input.trim() && !busy ? "scale-100" : "scale-95"
          }`}
        >
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <ArrowUp className="h-4.5 w-4.5" />}
        </button>
      </div>
    </form>
  );

  return (
    <div className="fleet-chat relative flex flex-col h-full min-w-0">
      <header
        className={`h-14 shrink-0 px-4 sm:px-6 flex items-center justify-between gap-3 border-b transition-colors duration-200 ${
          scrolled || showCharter ? "border-[var(--border-hairline)]" : "border-transparent"
        }`}
      >
        <div className="flex items-center gap-2 min-w-0">
          {sidebarCollapsed && onToggleSidebar && (
            <button
              type="button"
              onClick={onToggleSidebar}
              title="Open sidebar (Cmd+B)"
              aria-label="Open sidebar"
              className="fleet-press fleet-pop-in hidden md:inline-flex items-center justify-center rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <PanelLeftOpen className="h-4.5 w-4.5" />
            </button>
          )}
          <h1 className="text-[16px] font-semibold tracking-tight text-[var(--text-primary)] truncate px-1">
            {mateName}
          </h1>
          {workingCount > 0 && (
            <button
              type="button"
              onClick={onOpenInbox}
              className="fleet-press inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-0.5 text-[12px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] cursor-pointer"
            >
              <StatusDot tone="ok" pulse />
              <span className="tabular-nums">{workingCount} working</span>
            </button>
          )}
          {savedNotice && (
            <span className="fleet-pop-in rounded-full bg-[var(--ok-soft)] px-2.5 py-0.5 text-[12px] font-medium text-[var(--ok)]">
              Saved
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {actionableIssues.length > 0 && (
            <button
              type="button"
              onClick={() => onOpenSettings("general")}
              className="fleet-press inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[13px] text-[var(--warn)] hover:bg-[var(--warn-soft)] cursor-pointer"
            >
              <StatusDot tone={actionableIssues.some((i) => i.severity === "error") ? "danger" : "warn"} />
              <span className="hidden sm:inline">
                {actionableIssues.length} {actionableIssues.length === 1 ? "issue" : "issues"}
              </span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setShowCharter((v) => !v)}
            title="Edit instructions"
            className={`fleet-press inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[13px] cursor-pointer ${
              showCharter
                ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            <FileText className="h-4 w-4" />
            <span className="hidden sm:inline">Instructions</span>
          </button>
        </div>
      </header>

      <Collapsible open={showCharter}>
        <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 sm:px-6 py-4">
          <div className="mx-auto max-w-[var(--chat-max-w)] space-y-2.5">
            <div className="flex items-center justify-between">
              <div>
                <div className="text-[13.5px] font-medium text-[var(--text-primary)]">{mateName} instructions</div>
                <div className="text-[12.5px] text-[var(--text-muted)]">
                  Baseline charter for this mate. Learned preferences evolve automatically in Memory.
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowCharter(false)}
                className="fleet-press rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <Textarea
              value={charterDraft}
              onChange={(e) => setCharterDraft(e.target.value)}
              rows={6}
              className="font-mono text-[12.5px]"
            />
            <div className="flex justify-end gap-2">
              <Button variant="ghost" size="xs" onClick={() => setShowCharter(false)}>
                Cancel
              </Button>
              <Button variant="primary" size="xs" disabled={savingCharter} onClick={handleCharterSave}>
                {savingCharter ? "Saving..." : "Save"}
              </Button>
            </div>
          </div>
        </div>
      </Collapsible>

      {isEmpty ? (
        <div className="flex-1 overflow-y-auto px-5 sm:px-7 flex flex-col items-center justify-center pb-14">
          <div className="w-full max-w-[var(--chat-max-w)] space-y-6 fleet-view-enter">
            <div className="text-center space-y-2">
              <h2 className="text-[28px] sm:text-[32px] font-semibold tracking-tight text-[var(--text-primary)]">
                {mateId === "firstmate" ? "What are we working on, captain?" : mateName}
              </h2>
              {projectCount === 0 ? (
                <p className="text-[15px] text-[var(--text-muted)] max-w-lg mx-auto leading-relaxed">
                  No projects connected yet. Tell me a repo name or URL to clone one in, or{" "}
                  <button
                    type="button"
                    onClick={() => onOpenSettings("projects")}
                    className="text-[var(--text-primary)] underline underline-offset-4 hover:text-[var(--brand)] transition-colors cursor-pointer"
                  >
                    configure in Settings
                  </button>
                  .
                </p>
              ) : (
                <p className="text-[14.5px] text-[var(--text-muted)]">
                  {projectCount} {projectCount === 1 ? "project" : "projects"} across {machineCount}{" "}
                  {machineCount === 1 ? "machine" : "machines"}.
                </p>
              )}
            </div>

            {composerForm}

            <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
              {quickPrompts.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  onClick={() => void onSend(prompt)}
                  className="fleet-press rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 px-3.5 py-1.5 text-[13px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)] cursor-pointer"
                >
                  {prompt}
                </button>
              ))}
            </div>
          </div>
        </div>
      ) : (
        <>
          <div
            ref={scrollRef}
            onScroll={handleScroll}
            className="flex-1 overflow-y-auto overflow-x-hidden overscroll-y-contain px-5 sm:px-7 flex flex-col"
          >
            <div className="mx-auto w-full max-w-[var(--chat-max-w)] pt-5 pb-14 space-y-7">
              <ChatMessages
                messages={messages}
                animateFromIndex={initialMsgCount.current ?? 0}
                onOpenCard={onOpenCard}
                onChatUiState={onChatUiState}
              />

              {heldCards.length > 0 && (
                <div className="space-y-3 pt-1">
                  {heldCards.map((card) => (
                    <DecisionCardSurface
                      key={card.cardUi?.promptId ?? card.id}
                      card={card}
                      onResolve={onResolveCard}
                      onSnooze={onSnoozeCard}
                      onUnsnooze={onUnsnoozeCard}
                      onUiStateChange={onCardUiState}
                      onOpenCard={onOpenCard}
                    />
                  ))}
                </div>
              )}

              <LiveReply
                busy={busy}
                streamingText={streamingText}
                streamingThinking={streamingThinking}
                streamingThinkingActive={streamingThinkingActive}
                streamingTools={streamingTools}
                streamingTurnContent={streamingTurnContent}
                streamingStartedAt={streamingStartedAt}
                onOpenCard={onOpenCard}
              />

              <div ref={endRef} className="h-1" />
            </div>
          </div>

          <div className="relative shrink-0">
            <button
              type="button"
              onClick={() => scrollToBottom("smooth")}
              data-visible={showScrollBottom ? "true" : "false"}
              aria-label="Scroll to bottom"
              title="Scroll to bottom"
              className="fleet-scroll-btn fleet-press absolute left-1/2 -top-14 z-20 inline-flex h-9 w-9 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:bg-[var(--bg-elevated)] hover:border-[var(--border-strong)] cursor-pointer"
              style={{ boxShadow: "var(--shadow-floating)" }}
            >
              <ArrowDown className="h-4 w-4" />
            </button>

            <div className="fleet-composer-fade px-5 sm:px-7 pb-5 pt-4 -mt-6">
              {composerForm}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
