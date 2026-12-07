import { useEffect, useState } from "react";
import { CheckCircle2, FileCode2, GitBranch, GitMerge, ShieldAlert, Terminal, XCircle } from "lucide-react";
import type { Card, ChatMessage, Entry } from "../types.ts";
import { api } from "../api.ts";
import { DecisionCardSurface } from "./DecisionCardSurface.tsx";
import { GenerativeUI } from "./GenerativeUI.tsx";

interface Props {
  cardId: string;
  onResolve: (cardId: string, payload: { actionId?: string; reply?: string; uiState?: Record<string, unknown> }) => Promise<void>;
  onSnooze: (cardId: string, durationMs: number | null, reason: string) => Promise<void>;
  onUnsnooze: (cardId: string) => Promise<void>;
  onUiStateChange: (cardId: string, patch: Record<string, unknown>) => Promise<void>;
  onOpenCard: (cardId: string) => void;
  refreshTick: number;
}

export function CardDetailView({
  cardId,
  onResolve,
  onSnooze,
  onUnsnooze,
  onUiStateChange,
  onOpenCard,
  refreshTick,
}: Props) {
  const [card, setCard] = useState<Card | null>(null);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [children, setChildren] = useState<Card[]>([]);
  const [workerLogs, setWorkerLogs] = useState<ChatMessage[]>([]);
  const [diff, setDiff] = useState<{ stat: string; diff: string; files: string[]; dirty: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    api
      .getCardDetail(cardId)
      .then((res) => {
        if (!active) return;
        setCard(res.card);
        setEntries(res.entries);
        setChildren(res.children);
        setWorkerLogs(res.workerLogs);
        setDiff(res.diff);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [cardId, refreshTick]);

  if (!card) {
    return (
      <div className="flex-1 flex items-center justify-center text-xs text-[var(--text-muted)]">
        Loading card {cardId}...
      </div>
    );
  }

  const isCaptainHeld = card.state === "held" && card.holder === "captain";

  const handleMerge = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await api.mergeCard(card.id);
      setFeedback(res.message);
      setCard(res.card);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCancel = async () => {
    setBusy(true);
    try {
      const res = await api.cancelCard(card.id, "Canceled by captain");
      setCard(res.card);
      setFeedback("Card canceled");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col h-full min-w-0 bg-[var(--bg-canvas)]">
      <header className="h-12 shrink-0 px-5 border-b border-[var(--border-subtle)] flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <span className="font-mono text-xs text-[var(--text-muted)]">{card.id}</span>
          <h1 className="text-[14px] font-semibold text-[var(--text-primary)] truncate">{card.title}</h1>
          <span className="rounded-full bg-[var(--bg-elevated)] border border-[var(--border-subtle)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]">
            {card.state}
          </span>
        </div>
        <div className="flex items-center gap-2">
          {card.project && card.branchName && card.state !== "done" && card.state !== "canceled" && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleMerge()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-bg)] px-3 py-1 text-xs font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
            >
              <GitMerge className="h-3.5 w-3.5" />
              Verify & Land
            </button>
          )}
          {card.state !== "done" && card.state !== "canceled" && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleCancel()}
              className="inline-flex items-center gap-1 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1 text-xs text-rose-400 hover:bg-rose-500/20 disabled:opacity-50"
            >
              <XCircle className="h-3.5 w-3.5" />
              Cancel
            </button>
          )}
        </div>
      </header>

      <div className="flex-1 overflow-y-auto px-5 py-6">
        <div className="mx-auto max-w-[820px] space-y-5">
          {feedback && (
            <div className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3.5 py-2 text-xs text-[var(--text-primary)]">
              {feedback}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-3 text-xs text-[var(--text-muted)]">
            <span>Mate: <strong className="text-[var(--text-primary)] font-medium">{card.mate}</strong></span>
            <span>Holder: <strong className="text-[var(--text-primary)] font-medium">{card.holder}</strong></span>
            {card.project && <span>Repo: <code className="font-mono text-[var(--text-secondary)]">{card.project}</code></span>}
            {card.branchName && (
              <span className="inline-flex items-center gap-1 font-mono text-[var(--text-secondary)]">
                <GitBranch className="h-3 w-3" />
                {card.branchName}
              </span>
            )}
          </div>

          {isCaptainHeld ? (
            <DecisionCardSurface
              card={card}
              onResolve={onResolve}
              onSnooze={onSnooze}
              onUnsnooze={onUnsnooze}
              onUiStateChange={onUiStateChange}
            />
          ) : (
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3">
              <div className="text-[13.5px] text-[var(--text-primary)] whitespace-pre-wrap leading-relaxed">
                {card.body}
              </div>
              {card.result && (
                <div className="rounded-lg border border-emerald-500/25 bg-emerald-500/5 px-3.5 py-2.5">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-emerald-400">
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    Result
                  </div>
                  <div className="mt-1 text-xs text-[var(--text-primary)] whitespace-pre-wrap">{card.result}</div>
                </div>
              )}
              {(card.cardUi?.spec || card.cardUi?.html) && (
                <GenerativeUI
                  spec={card.cardUi.spec}
                  html={card.cardUi.html}
                  uiState={card.cardUi.uiState}
                  onStateChange={(patch) => void onUiStateChange(card.id, patch)}
                />
              )}
            </div>
          )}

          {card.verify && (
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2.5">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
                  {card.verify.status === "passed" || card.verify.status === "merged" ? (
                    <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                  ) : (
                    <ShieldAlert className="h-4 w-4 text-amber-400" />
                  )}
                  Internal Verification ({card.verify.status})
                </div>
                {card.verify.breakingVerdict && (
                  <span className="font-mono text-[11px] text-[var(--text-muted)]">
                    breaking: {card.verify.breakingVerdict}
                  </span>
                )}
              </div>
              <div className="space-y-1.5">
                {card.verify.checks.map((chk, idx) => (
                  <div
                    key={idx}
                    className="flex items-center justify-between rounded-lg bg-[var(--bg-elevated)] px-3 py-1.5 text-xs"
                  >
                    <code className="font-mono text-[var(--text-primary)]">{chk.command}</code>
                    <span className={chk.ok ? "text-emerald-400" : "text-rose-400"}>
                      {chk.ok ? "PASS" : "FAIL"} · {chk.durationMs}ms
                    </span>
                  </div>
                ))}
              </div>
              {card.verify.reviewVerdict && (
                <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2 text-xs">
                  <div className="font-medium text-[var(--text-secondary)]">
                    Cross-model review ({card.verify.reviewerModel ?? "auto"}):{" "}
                    <span className={card.verify.reviewVerdict === "approved" ? "text-emerald-400" : "text-amber-400"}>
                      {card.verify.reviewVerdict}
                    </span>
                  </div>
                  {card.verify.reviewNotes && (
                    <div className="mt-1 text-[var(--text-muted)]">{card.verify.reviewNotes}</div>
                  )}
                </div>
              )}
            </div>
          )}

          {diff && diff.files.length > 0 && (
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
              <div className="flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 py-2 text-xs">
                <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-secondary)]">
                  <FileCode2 className="h-3.5 w-3.5" />
                  Worktree Diff ({diff.files.length} files)
                </span>
                <span className="font-mono text-[11px] text-[var(--text-muted)]">{diff.stat}</span>
              </div>
              <pre className="p-3 font-mono text-[11px] text-[var(--text-secondary)] overflow-x-auto max-h-64 whitespace-pre">
                {diff.diff}
              </pre>
            </div>
          )}

          {children.length > 0 && (
            <div className="space-y-2">
              <div className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)]">
                Child Cards ({children.filter((c) => c.state === "done").length}/{children.length} done)
              </div>
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] divide-y divide-[var(--border-subtle)]">
                {children.map((child) => (
                  <button
                    key={child.id}
                    type="button"
                    onClick={() => onOpenCard(child.id)}
                    className="w-full flex items-center justify-between px-3.5 py-2.5 text-left hover:bg-[var(--bg-hover)] transition-colors"
                  >
                    <div className="min-w-0">
                      <span className="font-mono text-[11px] text-[var(--text-muted)] mr-2">{child.id}</span>
                      <span className="text-xs font-medium text-[var(--text-primary)]">{child.title}</span>
                    </div>
                    <span className="text-[11px] font-mono text-[var(--text-secondary)]">{child.state}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {workerLogs.length > 0 && (
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
              <div className="flex items-center gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 py-2 text-xs font-medium text-[var(--text-secondary)]">
                <Terminal className="h-3.5 w-3.5" />
                Worker Transcript ({workerLogs.length})
              </div>
              <div className="divide-y divide-[var(--border-subtle)] max-h-72 overflow-y-auto">
                {workerLogs.map((msg) => (
                  <div key={msg.id} className="px-3.5 py-2 text-xs space-y-1">
                    <div className="flex items-center justify-between text-[10.5px] font-mono text-[var(--text-muted)]">
                      <span>{msg.role} {msg.model ? `· ${msg.model}` : ""}</span>
                      <span>{new Date(msg.ts).toLocaleTimeString()}</span>
                    </div>
                    <div className="text-[var(--text-primary)] whitespace-pre-wrap">{msg.text}</div>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="space-y-2">
            <div className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)]">
              Thread ({entries.length})
            </div>
            <div className="space-y-2">
              {entries.map((entry) => (
                <div
                  key={entry.id}
                  className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2.5 space-y-1"
                >
                  <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)]">
                    <span className="font-medium text-[var(--text-secondary)]">
                      {entry.by} · <span className="font-mono">{entry.kind}</span>
                    </span>
                    <span className="font-mono">{new Date(entry.createdAt).toLocaleTimeString()}</span>
                  </div>
                  <div className="text-xs text-[var(--text-primary)] whitespace-pre-wrap leading-relaxed">
                    {entry.text}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
