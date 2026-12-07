import { useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  ArrowUp,
  Check,
  ChevronRight,
  Copy,
  FileText,
  Loader2,
  SlidersHorizontal,
  Terminal,
  Wrench,
  X,
} from "lucide-react";
import type { Card, ChatMessage, ChatToolTrace, DiagnosticsReport } from "../types.ts";
import { GenerativeUI } from "./GenerativeUI.tsx";
import { DecisionCardSurface } from "./DecisionCardSurface.tsx";
import { Button, StatusDot, Textarea } from "./ui.tsx";

interface Props {
  mateId: string;
  mateName: string;
  messages: ChatMessage[];
  streamingText: string;
  streamingThinking: string;
  streamingTools: ChatToolTrace[];
  streamingStartedAt?: number;
  busy: boolean;
  heldCards: Card[];
  charter: string;
  diagnostics?: DiagnosticsReport;
  projectCount: number;
  machineCount: number;
  workingCount: number;
  onSend: (text: string) => Promise<void>;
  onSaveCharter: (content: string) => Promise<void>;
  onChatUiState: (messageId: string, patch: Record<string, unknown>) => Promise<void>;
  onResolveCard: (cardId: string, payload: { actionId?: string; reply?: string; uiState?: Record<string, unknown> }) => Promise<void>;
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

function CodeBlock({ language, code }: { language?: string; code: string }) {
  const [copied, setCopied] = useState(false);
  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {}
  };

  return (
    <div className="my-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-inset)] overflow-hidden">
      <div className="flex items-center justify-between px-3 py-1.5 border-b border-[var(--border-hairline)] bg-[var(--bg-elevated)]/60">
        <span className="font-mono text-[11px] text-[var(--text-muted)]">{language || "text"}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
        >
          {copied ? <Check className="h-3 w-3 text-[var(--ok)]" /> : <Copy className="h-3 w-3" />}
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <pre className="p-3.5 overflow-x-auto font-mono text-[12.5px] leading-[1.6] text-[var(--text-primary)] m-0">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function MarkdownProse({ text }: { text: string }) {
  return (
    <div className="fleet-prose">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          code({ className, children, ...props }) {
            const match = /language-([\w-]+)/u.exec(className || "");
            const raw = String(children).replace(/\n$/u, "");
            const isBlock = Boolean(match) || raw.includes("\n");
            if (isBlock) {
              return <CodeBlock language={match?.[1]} code={raw} />;
            }
            return (
              <code
                className="rounded-md bg-[var(--bg-elevated)] border border-[var(--border-hairline)] px-1.5 py-0.5 font-mono text-[12.5px] text-[var(--text-primary)]"
                {...props}
              >
                {children}
              </code>
            );
          },
          pre({ children }) {
            return <>{children}</>;
          },
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}

function ToolStepItem({ tool }: { tool: ChatToolTrace }) {
  const [expanded, setExpanded] = useState(false);
  const isBash = tool.name === "bash";
  const hasDetails = Boolean(tool.input || tool.output);

  return (
    <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] overflow-hidden">
      <button
        type="button"
        disabled={!hasDetails}
        onClick={() => hasDetails && setExpanded((v) => !v)}
        className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)] transition-colors cursor-pointer disabled:cursor-default"
      >
        <div className="flex items-center gap-2 min-w-0">
          {tool.status === "running" ? (
            <Loader2 className="h-3 w-3 animate-spin text-[var(--brand)] shrink-0" />
          ) : isBash ? (
            <Terminal className="h-3 w-3 text-[var(--text-muted)] shrink-0" />
          ) : (
            <Wrench className="h-3 w-3 text-[var(--text-muted)] shrink-0" />
          )}
          <span className="font-mono text-[11.5px] text-[var(--text-primary)] truncate">
            {tool.summary || tool.name}
          </span>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {tool.durationMs !== undefined && (
            <span className="font-mono text-[10.5px] text-[var(--text-muted)] tabular-nums">
              {formatDuration(tool.durationMs)}
            </span>
          )}
          <StatusDot tone={tool.status === "error" ? "danger" : tool.status === "running" ? "brand" : "ok"} />
          {hasDetails && (
            <ChevronRight
              className={`h-3 w-3 text-[var(--text-muted)] transition-transform ${expanded ? "rotate-90" : ""}`}
            />
          )}
        </div>
      </button>

      {expanded && hasDetails && (
        <div className="border-t border-[var(--border-hairline)] bg-[var(--bg-inset)] p-2.5 space-y-2">
          {tool.input && (
            <div>
              <div className="text-[10px] font-medium uppercase tracking-wider text-[var(--text-muted)] mb-1">
                {isBash ? "Command" : "Input"}
              </div>
              <pre className="m-0 font-mono text-[11.5px] leading-relaxed text-[var(--text-primary)] whitespace-pre-wrap break-words max-h-48 overflow-y-auto">
                {tool.input}
              </pre>
            </div>
          )}
          {tool.output && (
            <div>
              <div className="text-[10px] font-medium uppercase tracking-wider text-[var(--text-muted)] mb-1">
                Output
              </div>
              <pre className="m-0 font-mono text-[11.5px] leading-relaxed text-[var(--text-secondary)] whitespace-pre-wrap break-words max-h-60 overflow-y-auto">
                {tool.output}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function ActivityDrawer({
  thinking,
  tools,
  durationMs,
  live,
}: {
  thinking?: string;
  tools?: ChatToolTrace[];
  durationMs?: number;
  live?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const toolList = tools ?? [];
  const hasThinking = Boolean(thinking && thinking.trim().length > 0);
  const hasTools = toolList.length > 0;
  if (!hasThinking && !hasTools && !live) return null;

  const activeTool = toolList.find((t) => t.status === "running");
  const labelParts: string[] = [];
  if (live) {
    if (activeTool) labelParts.push(activeTool.summary || activeTool.name);
    else if (hasThinking) labelParts.push("Thinking");
    else labelParts.push("Working");
  } else {
    if (hasThinking) labelParts.push(`Thought for ${formatDuration(durationMs)}`);
    if (hasTools) labelParts.push(`${toolList.length} ${toolList.length === 1 ? "step" : "steps"}`);
  }

  return (
    <div className="mb-2">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 -ml-2 text-[12px] text-[var(--text-muted)] hover:text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
      >
        {live ? (
          <Loader2 className="h-3 w-3 animate-spin text-[var(--brand)] shrink-0" />
        ) : (
          <ChevronRight className={`h-3 w-3 transition-transform ${open ? "rotate-90" : ""}`} />
        )}
        <span className="truncate max-w-[420px]">{labelParts.join(" · ") || "Details"}</span>
        {live && <ChevronRight className={`h-3 w-3 transition-transform ${open ? "rotate-90" : ""}`} />}
      </button>

      {open && (
        <div className="mt-2 ml-1 pl-3 border-l border-[var(--border-subtle)] space-y-2.5">
          {hasThinking && (
            <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3 py-2.5">
              <div className="text-[10.5px] font-medium uppercase tracking-wider text-[var(--text-muted)] mb-1">
                Thinking
              </div>
              <div className="text-[12.5px] leading-relaxed text-[var(--text-secondary)] whitespace-pre-wrap max-h-64 overflow-y-auto">
                {thinking}
              </div>
            </div>
          )}
          {hasTools && (
            <div className="space-y-1.5">
              {toolList.map((tool) => (
                <ToolStepItem key={tool.id} tool={tool} />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function ChatView({
  mateId,
  mateName,
  messages,
  streamingText,
  streamingThinking,
  streamingTools,
  streamingStartedAt,
  busy,
  heldCards,
  charter,
  diagnostics,
  projectCount,
  machineCount,
  workingCount,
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
  const endRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    setCharterDraft(charter);
  }, [charter, mateId]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length, streamingText, streamingTools.length, heldCards.length]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [input]);

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const trimmed = input.trim();
    if (!trimmed || busy) return;
    setInput("");
    await onSend(trimmed);
  };

  const handleCharterSave = async () => {
    setSavingCharter(true);
    try {
      await onSaveCharter(charterDraft);
      setSavedNotice(true);
      setTimeout(() => setSavedNotice(false), 1800);
      setShowCharter(false);
    } finally {
      setSavingCharter(false);
    }
  };

  const actionableIssues = (diagnostics?.issues ?? []).filter((i) => i.severity === "error" || i.severity === "warn");

  return (
    <div className="flex flex-col h-full min-w-0 bg-[var(--bg-canvas)]">
      <header className="h-12 shrink-0 px-4 sm:px-6 border-b border-[var(--border-hairline)] flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <h1 className="text-[14px] font-semibold tracking-tight text-[var(--text-primary)] truncate">
            {mateName}
          </h1>
          {workingCount > 0 && (
            <button
              type="button"
              onClick={onOpenInbox}
              className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] transition-colors cursor-pointer"
            >
              <StatusDot tone="ok" pulse />
              <span className="tabular-nums">{workingCount} working</span>
            </button>
          )}
          {savedNotice && <span className="text-[12px] text-[var(--ok)]">Saved</span>}
        </div>

        <div className="flex items-center gap-1">
          {actionableIssues.length > 0 && (
            <button
              type="button"
              onClick={() => onOpenSettings("general")}
              className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-[12px] text-[var(--warn)] hover:bg-[var(--warn-soft)] transition-colors cursor-pointer"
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
            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[12px] transition-colors cursor-pointer ${
              showCharter
                ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            <FileText className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Instructions</span>
          </button>
        </div>
      </header>

      {showCharter && (
        <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 sm:px-6 py-4">
          <div className="mx-auto max-w-[var(--chat-max-w)] space-y-2.5">
            <div className="flex items-center justify-between">
              <div>
                <div className="text-[13px] font-medium text-[var(--text-primary)]">{mateName} instructions</div>
                <div className="text-[12px] text-[var(--text-muted)]">
                  Baseline charter for this mate. Learned preferences evolve automatically in Memory.
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowCharter(false)}
                className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] cursor-pointer"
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
      )}

      <div className="flex-1 overflow-y-auto px-4 sm:px-6 flex flex-col">
        {messages.length === 0 && !busy && heldCards.length === 0 ? (
          <div className="flex-1 flex flex-col items-center justify-center text-center space-y-2.5 pb-12">
            <h2 className="text-[22px] sm:text-[24px] font-semibold tracking-tight text-[var(--text-primary)]">
              {mateId === "firstmate" ? "What are we working on, captain?" : mateName}
            </h2>
            {projectCount === 0 ? (
              <p className="text-[13.5px] text-[var(--text-muted)] max-w-md">
                No projects connected yet. Tell me a repo name or URL to clone one in, or{" "}
                <button
                  type="button"
                  onClick={() => onOpenSettings("projects")}
                  className="text-[var(--text-primary)] underline underline-offset-4 hover:text-[var(--brand)] cursor-pointer"
                >
                  configure in Settings
                </button>
                .
              </p>
            ) : (
              <p className="text-[13px] text-[var(--text-muted)]">
                {projectCount} {projectCount === 1 ? "project" : "projects"} across {machineCount}{" "}
                {machineCount === 1 ? "machine" : "machines"}.
              </p>
            )}
          </div>
        ) : (
          <div className="mx-auto w-full max-w-[var(--chat-max-w)] py-6 sm:py-8 space-y-6">

          {messages.map((msg) => {
            if (msg.role === "system") {
              return (
                <div key={msg.id} className="flex justify-center">
                  <button
                    type="button"
                    disabled={!msg.cardId}
                    onClick={() => msg.cardId && onOpenCard(msg.cardId)}
                    className="inline-flex items-center gap-2 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3 py-1 text-[11.5px] text-[var(--text-muted)] hover:text-[var(--text-secondary)] hover:border-[var(--border-subtle)] transition-colors disabled:cursor-default cursor-pointer"
                  >
                    <span>{msg.text}</span>
                  </button>
                </div>
              );
            }

            if (msg.role === "user") {
              return (
                <div key={msg.id} className="flex justify-end">
                  <div className="max-w-[85%] sm:max-w-[78%] rounded-2xl bg-[var(--bg-message-user)] border border-[var(--border-hairline)] px-4 py-2.5 text-[14px] leading-relaxed text-[var(--text-primary)] whitespace-pre-wrap break-words">
                    {msg.text}
                  </div>
                </div>
              );
            }

            return (
              <div key={msg.id} className="space-y-3">
                <div>
                  <ActivityDrawer thinking={msg.thinking} tools={msg.tools} durationMs={msg.durationMs} />
                  {msg.text && <MarkdownProse text={msg.text} />}
                </div>
                {(msg.ui?.spec || msg.ui?.html) && (
                  <GenerativeUI
                    spec={msg.ui.spec}
                    html={msg.ui.html}
                    uiState={msg.ui.uiState}
                    onStateChange={(patch) => void onChatUiState(msg.id, patch)}
                  />
                )}
              </div>
            );
          })}

          {heldCards.length > 0 && (
            <div className="space-y-3 pt-1">
              {heldCards.map((card) => (
                <DecisionCardSurface
                  key={card.id}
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

          {busy && (
            <div className="space-y-2.5">
              <ActivityDrawer
                thinking={streamingThinking}
                tools={streamingTools}
                durationMs={streamingStartedAt ? Date.now() - streamingStartedAt : undefined}
                live
              />
              {streamingText && <MarkdownProse text={streamingText} />}
            </div>
          )}

          <div ref={endRef} />
          </div>
        )}
      </div>

      <div className="shrink-0 px-4 sm:px-6 pb-4 pt-2">
        <form
          onSubmit={handleSubmit}
          className="mx-auto max-w-[var(--chat-max-w)] rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] focus-within:border-[var(--border-strong)] transition-colors"
          style={{ boxShadow: "var(--shadow-composer)" }}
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
            className="w-full resize-none bg-transparent px-4 pt-3.5 pb-2 text-[14px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none max-h-[200px]"
          />
          <div className="flex items-center justify-between px-3 pb-2.5 pt-1">
            <button
              type="button"
              onClick={() => onOpenSettings("projects")}
              className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-[11.5px] text-[var(--text-muted)] hover:text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
            >
              <SlidersHorizontal className="h-3 w-3" />
              <span>
                {projectCount} {projectCount === 1 ? "project" : "projects"} · {machineCount}{" "}
                {machineCount === 1 ? "machine" : "machines"}
              </span>
            </button>
            <button
              type="submit"
              disabled={busy || !input.trim()}
              aria-label="Send message"
              className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-[var(--accent-bg)] text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] disabled:opacity-25 disabled:cursor-not-allowed transition-all cursor-pointer"
            >
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ArrowUp className="h-4 w-4" />}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
