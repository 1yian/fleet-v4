import { useEffect, useRef, useState } from "react";
import { ArrowUp, Brain, FileText, Loader2, Minimize, Sparkles, Wrench, X } from "lucide-react";
import type { Card, ChatMessage } from "../types.ts";
import { GenerativeUI } from "./GenerativeUI.tsx";
import { DecisionCardSurface } from "./DecisionCardSurface.tsx";

interface Props {
  mateId: string;
  mateName: string;
  messages: ChatMessage[];
  streamingText: string;
  streamingTools: Array<{ name: string; done?: boolean }>;
  busy: boolean;
  heldCards: Card[];
  charter: string;
  onSend: (text: string) => Promise<void>;
  onSaveCharter: (content: string) => Promise<void>;
  onCompact: () => Promise<void>;
  onDream: () => Promise<void>;
  onChatUiState: (messageId: string, patch: Record<string, unknown>) => Promise<void>;
  onResolveCard: (cardId: string, payload: { actionId?: string; reply?: string; uiState?: Record<string, unknown> }) => Promise<void>;
  onSnoozeCard: (cardId: string, durationMs: number | null, reason: string) => Promise<void>;
  onUnsnoozeCard: (cardId: string) => Promise<void>;
  onCardUiState: (cardId: string, patch: Record<string, unknown>) => Promise<void>;
  onOpenCard: (cardId: string) => void;
}

function renderInlineMarkdown(text: string): React.ReactNode[] {
  const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  return parts.map((part, idx) => {
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
      return (
        <code
          key={idx}
          className="rounded bg-[var(--bg-elevated)] border border-[var(--border-subtle)] px-1.5 py-0.5 font-mono text-[12px] text-[var(--text-primary)]"
        >
          {part.slice(1, -1)}
        </code>
      );
    }
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return (
        <strong key={idx} className="font-semibold text-[var(--text-primary)]">
          {part.slice(2, -2)}
        </strong>
      );
    }
    return part;
  });
}

function FormattedProse({ text }: { text: string }) {
  return (
    <div className="text-[13.5px] text-[var(--text-primary)] whitespace-pre-wrap leading-[1.65] break-words">
      {renderInlineMarkdown(text)}
    </div>
  );
}

const STARTER_PROMPTS = [
  "Give me a crisp overview of Fleet status with a visual breakdown.",
  "Help me plan a feature split into 2 parallel child cards.",
  "Remember that I prefer concise replies with clear trade-offs.",
];

export function ChatView({
  mateId,
  mateName,
  messages,
  streamingText,
  streamingTools,
  busy,
  heldCards,
  charter,
  onSend,
  onSaveCharter,
  onCompact,
  onDream,
  onChatUiState,
  onResolveCard,
  onSnoozeCard,
  onUnsnoozeCard,
  onCardUiState,
  onOpenCard,
}: Props) {
  const [input, setInput] = useState("");
  const [showCharter, setShowCharter] = useState(false);
  const [charterDraft, setCharterDraft] = useState(charter);
  const [savingCharter, setSavingCharter] = useState(false);
  const [actionMsg, setActionMsg] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setCharterDraft(charter);
  }, [charter, mateId]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length, streamingText, heldCards.length]);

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
      setActionMsg("Charter saved");
      setTimeout(() => setActionMsg(null), 2000);
      setShowCharter(false);
    } finally {
      setSavingCharter(false);
    }
  };

  return (
    <div className="flex flex-col h-full min-w-0 bg-[var(--bg-canvas)]">
      <header className="h-12 shrink-0 px-5 border-b border-[var(--border-subtle)] flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <h1 className="text-[14px] font-semibold text-[var(--text-primary)] truncate">{mateName}</h1>
          <span className="hidden sm:inline-flex rounded-md bg-[var(--bg-elevated)] border border-[var(--border-subtle)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-muted)]">
            {mateId === "firstmate" ? "orchestrator" : `lane:${mateId}`}
          </span>
          {actionMsg && <span className="text-xs text-emerald-400">{actionMsg}</span>}
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setShowCharter((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:border-[var(--border-strong)]"
          >
            <FileText className="h-3.5 w-3.5" />
            Charter
          </button>
          <button
            type="button"
            onClick={async () => {
              await onCompact();
              setActionMsg("Folded archive");
              setTimeout(() => setActionMsg(null), 2000);
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:border-[var(--border-strong)]"
          >
            <Minimize className="h-3.5 w-3.5" />
            Fold
          </button>
          <button
            type="button"
            onClick={async () => {
              await onDream();
              setActionMsg("Dreaming complete");
              setTimeout(() => setActionMsg(null), 2000);
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:border-[var(--border-strong)]"
          >
            <Brain className="h-3.5 w-3.5" />
            Dream
          </button>
        </div>
      </header>

      {showCharter && (
        <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-3.5 space-y-2.5">
          <div className="flex items-center justify-between">
            <div>
              <div className="text-xs font-semibold text-[var(--text-primary)]">
                {mateName} Charter (~/.fleet-v4/charters/{mateId}.md)
              </div>
              <div className="text-[11px] text-[var(--text-muted)]">
                Soft autonomy baseline. Dreaming evolves learned rules in memory; hard limits live in Repos & System.
              </div>
            </div>
            <button
              type="button"
              onClick={() => setShowCharter(false)}
              className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <textarea
            value={charterDraft}
            onChange={(e) => setCharterDraft(e.target.value)}
            rows={7}
            className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-canvas)] p-3 font-mono text-xs text-[var(--text-primary)] focus:outline-none"
          />
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowCharter(false)}
              className="rounded-lg border border-[var(--border-subtle)] px-3 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={savingCharter}
              onClick={() => void handleCharterSave()}
              className="rounded-lg bg-[var(--accent-bg)] px-3 py-1.5 text-xs font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
            >
              {savingCharter ? "Saving..." : "Save Charter"}
            </button>
          </div>
        </div>
      )}

      <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-6">
        <div className="mx-auto max-w-[740px] space-y-6">
          {messages.length === 0 && !busy && heldCards.length === 0 && (
            <div className="pt-12 pb-6 text-center space-y-5">
              <div className="mx-auto h-10 w-10 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] flex items-center justify-center">
                <Sparkles className="h-4 w-4 text-[var(--text-primary)]" />
              </div>
              <div className="space-y-1.5">
                <h2 className="text-lg font-semibold tracking-tight text-[var(--text-primary)]">
                  {mateId === "firstmate" ? "What should the Fleet build next?" : `${mateName} is ready`}
                </h2>
                <p className="text-xs text-[var(--text-secondary)] max-w-md mx-auto leading-relaxed">
                  Chat directly to ship code, split parallel work into Cards, inspect evidence, or shape autonomy rules.
                </p>
              </div>
              <div className="flex flex-wrap justify-center gap-2 pt-2">
                {STARTER_PROMPTS.map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    onClick={() => void onSend(prompt)}
                    className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-1.5 text-xs text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] transition-colors"
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            </div>
          )}

          {messages.map((msg) => {
            const isUser = msg.role === "user";
            return (
              <div key={msg.id} className={isUser ? "flex justify-end" : "space-y-2.5"}>
                {isUser ? (
                  <div className="max-w-[82%] rounded-2xl bg-[var(--bg-elevated)] border border-[var(--border-subtle)] px-4 py-2.5 text-[13.5px] text-[var(--text-primary)] whitespace-pre-wrap leading-relaxed">
                    {msg.text}
                  </div>
                ) : (
                  <div className="space-y-3">
                    <div className="flex items-center gap-2">
                      <span className="text-[11px] font-medium text-[var(--text-muted)]">{mateName}</span>
                      {msg.model && (
                        <span className="font-mono text-[10px] text-[var(--text-muted)]">{msg.model}</span>
                      )}
                    </div>
                    {msg.tools && msg.tools.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {msg.tools.map((tc, idx) => (
                          <span
                            key={tc.id || idx}
                            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--text-muted)]"
                          >
                            <Wrench className="h-2.5 w-2.5" />
                            {tc.name}
                          </span>
                        ))}
                      </div>
                    )}
                    {msg.text && <FormattedProse text={msg.text} />}
                    {msg.ui && (
                      <GenerativeUI
                        spec={msg.ui.spec}
                        html={msg.ui.html}
                        uiState={msg.ui.uiState}
                        onStateChange={(patch) => void onChatUiState(msg.id, patch)}
                      />
                    )}
                  </div>
                )}
              </div>
            );
          })}

          {busy && (
            <div className="space-y-2.5">
              <div className="flex items-center gap-2 text-xs text-[var(--text-muted)]">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>{mateName} is thinking...</span>
              </div>
              {streamingTools.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {streamingTools.map((t, idx) => (
                    <span
                      key={idx}
                      className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]"
                    >
                      <Wrench className="h-2.5 w-2.5" />
                      {t.name}
                    </span>
                  ))}
                </div>
              )}
              {streamingText && (
                <div className="text-[13.5px] text-[var(--text-primary)] whitespace-pre-wrap leading-[1.65]">
                  {streamingText}
                </div>
              )}
            </div>
          )}

          {heldCards.length > 0 && (
            <div className="space-y-3 pt-2">
              <div className="text-[11px] font-medium uppercase tracking-wider text-amber-400">
                Waiting for your decision ({heldCards.length})
              </div>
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

          <div ref={endRef} />
        </div>
      </div>

      <div className="shrink-0 px-4 sm:px-6 pb-4 pt-2">
        <form
          onSubmit={handleSubmit}
          className="mx-auto max-w-[740px] rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3.5 py-2.5 focus-within:border-[var(--text-muted)] transition-colors shadow-sm"
        >
          <textarea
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
            className="w-full resize-none bg-transparent text-[13.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none max-h-40"
          />
          <div className="mt-2 flex items-center justify-between">
            <span className="text-[11px] text-[var(--text-muted)]">
              Enter to send · Shift+Enter newline · ⌘K jump
            </span>
            <button
              type="submit"
              disabled={busy || !input.trim()}
              className="inline-flex h-7 w-7 items-center justify-center rounded-full bg-[var(--accent-bg)] text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] disabled:opacity-35 transition-opacity"
            >
              <ArrowUp className="h-3.5 w-3.5" />
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
