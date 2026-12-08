import { useEffect, useState } from "react";
import { ArrowLeft, CheckCircle2, CornerDownLeft, FileCode2, GitBranch, GitMerge, Link2, PanelLeftOpen, Server, Sparkles, Terminal, XCircle } from "lucide-react";
import type { CaptainAnswer, Card, CardEntry, ChatMessage, Initiative } from "../types.ts";
import { api } from "../api.ts";
import { DecisionCardSurface } from "./DecisionCardSurface.tsx";
import { GenerativeUI } from "./GenerativeUI.tsx";
import { WorkerTrace } from "./WorkerTrace.tsx";
import { Badge, Button, SegmentedControl, StatusDot } from "./ui.tsx";

interface Props {
  cardId: string;
  initialCard?: Card;
  initiatives?: Initiative[];
  refreshTick: number;
  sidebarCollapsed?: boolean;
  onToggleSidebar?: () => void;
  onBack: () => void;
  onResolve: (cardId: string, payload: CaptainAnswer) => Promise<void>;
  onSnooze: (cardId: string, durationMs: number | null, reason: string) => Promise<void>;
  onUnsnooze: (cardId: string) => Promise<void>;
  onUiStateChange: (cardId: string, patch: Record<string, unknown>) => Promise<void>;
  onOpenCard: (cardId: string) => void;
  onRefresh: () => Promise<void>;
}

export function CardDetailView({
  cardId,
  initialCard,
  initiatives = [],
  refreshTick,
  sidebarCollapsed,
  onToggleSidebar,
  onBack,
  onResolve,
  onSnooze,
  onUnsnooze,
  onUiStateChange,
  onOpenCard,
  onRefresh,
}: Props) {
  const initiallyCaptainHeld = initialCard?.state === "held" && initialCard?.holder === "captain";
  const [tab, setTab] = useState<"trace" | "summary">(initiallyCaptainHeld ? "summary" : "trace");
  const [card, setCard] = useState<Card | null>(initialCard ?? null);
  const [entries, setEntries] = useState<CardEntry[]>([]);
  const [needsCards, setNeedsCards] = useState<Card[]>([]);
  const [unblocksCards, setUnblocksCards] = useState<Card[]>([]);
  const [workerLogs, setWorkerLogs] = useState<ChatMessage[]>([]);
  const [diff, setDiff] = useState<{ stat: string; diff: string; files: string[]; dirty: boolean } | null>(null);
  const [diffState, setDiffState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [replyText, setReplyText] = useState("");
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
        setNeedsCards(res.needsCards);
        setUnblocksCards(res.unblocksCards);
        void api
          .getWorkerLogs(cardId)
          .then((logs) => {
            if (active) setWorkerLogs(logs.workerLogs);
          })
          .catch(() => {});
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [cardId, refreshTick]);

  if (!card) {
    return (
      <div className="h-full flex items-center justify-center text-[12.5px] text-[var(--text-muted)]">
        Loading {cardId}...
      </div>
    );
  }

  const hasWorker = Boolean(card.project || card.conversationId);
  const isCaptainHeld = card.state === "held" && card.holder === "captain";
  const isOpenMateCard = card.state !== "done" && card.state !== "canceled" && !isCaptainHeld;

  const handleReply = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = replyText.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setFeedback(null);
    try {
      const res = await api.replyCard(card.id, trimmed);
      setReplyText("");
      setCard(res.card);
      setEntries((prev) => [...prev, res.entry]);
      await onRefresh();
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleMerge = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await api.mergeCard(card.id);
      setFeedback(res.message);
      setCard(res.card);
      await onRefresh();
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
      await onRefresh();
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col h-full min-w-0 bg-[var(--bg-canvas)]">
      <header className="h-14 shrink-0 px-5 sm:px-7 border-b border-[var(--border-hairline)] flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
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
          <button
            type="button"
            onClick={onBack}
            className="fleet-press rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            <ArrowLeft className="h-4 w-4" />
          </button>
          <span className="font-mono text-[12px] text-[var(--text-muted)]">{card.id}</span>
          <h1 className="text-[14px] font-semibold tracking-tight text-[var(--text-primary)] truncate">
            {card.title}
          </h1>
          <Badge tone={card.state === "done" ? "ok" : card.state === "running" ? "info" : isCaptainHeld ? "warn" : "neutral"}>
            {card.state}
          </Badge>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {!isCaptainHeld && card.project && card.branchName && card.state !== "done" && card.state !== "canceled" && (
            <Button variant="primary" size="xs" disabled={busy} onClick={() => void handleMerge()}>
              <GitMerge className="h-3.5 w-3.5" />
              Verify & Land
            </Button>
          )}
          {card.state !== "done" && card.state !== "canceled" && (
            <Button variant="danger" size="xs" disabled={busy} onClick={() => void handleCancel()}>
              <XCircle className="h-3.5 w-3.5" />
              Cancel
            </Button>
          )}
        </div>
      </header>

      {feedback && (
        <div role="status" className="border-b border-[var(--border-subtle)] px-5 py-2 text-[13px] text-[var(--text-secondary)]">
          {feedback}
        </div>
      )}

      {hasWorker && (
        <nav aria-label="Card views" className="flex items-center gap-3 px-5 sm:px-7 py-2 border-b border-[var(--border-hairline)]">
          <SegmentedControl
            ariaLabel="Card views"
            size="xs"
            value={tab}
            onChange={setTab}
            options={[
              { value: "trace", label: "Worker trace" },
              { value: "summary", label: `Summary${isCaptainHeld ? " · Decision" : ""}` },
            ]}
          />
          <span className="ml-auto text-[12px] text-[var(--text-muted)]">Read-only trace</span>
        </nav>
      )}

      {hasWorker && tab === "trace" ? (
        card.conversationId ? (
          <WorkerTrace key={card.conversationId} cardId={card.id} conversationId={card.conversationId} />
        ) : (
          <p className="p-6 text-[14px] text-[var(--text-muted)]">
            No worker conversation yet. See Summary for card status.
          </p>
        )
      ) : (
        <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-6">
          <div className="fleet-view-enter mx-auto max-w-[820px] space-y-5">
            <div className="flex flex-wrap items-center gap-2 text-[12px] text-[var(--text-muted)]">
              {card.project && <Badge tone="neutral">{card.project}</Badge>}
              {card.host && (
                <Badge tone="neutral">
                  <Server className="h-3 w-3" />
                  {card.host}
                </Badge>
              )}
              {card.branchName && (
                <Badge tone="neutral" className="font-mono">
                  <GitBranch className="h-3 w-3" />
                  {card.branchName}
                </Badge>
              )}
              <span>Owner: {card.mate}</span>
            </div>

            {isCaptainHeld && (
              <DecisionCardSurface
                key={card.cardUi?.promptId ?? card.id}
                card={card}
                onResolve={onResolve}
                onSnooze={onSnooze}
                onUnsnooze={onUnsnooze}
                onUiStateChange={onUiStateChange}
              />
            )}

          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2">
            <div className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)]">Brief</div>
            <p className="text-[13.5px] leading-relaxed text-[var(--text-primary)] whitespace-pre-wrap m-0">
              {card.body}
            </p>
            {card.result && (
              <div className="mt-3 pt-3 border-t border-[var(--border-hairline)] text-[13px] text-[var(--ok)]">
                Outcome: {card.result}
              </div>
            )}
          </section>

          {!isCaptainHeld && (card.cardUi?.spec || card.cardUi?.html) && (
            <GenerativeUI
              spec={card.cardUi.spec}
              html={card.cardUi.html}
              uiState={card.cardUi.uiState}
              onStateChange={(patch) => void onUiStateChange(card.id, patch)}
            />
          )}

          {card.verify && (
            <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
              <div className="px-4 py-2.5 border-b border-[var(--border-hairline)] flex items-center justify-between">
                <span className="text-[12.5px] font-semibold text-[var(--text-primary)]">Verification</span>
                <Badge tone={card.verify.status === "failed" ? "danger" : "ok"}>
                  {card.verify.status}
                  {card.verify.breakingVerdict ? ` · ${card.verify.breakingVerdict}` : ""}
                </Badge>
              </div>
              <div className="p-4 space-y-2.5">
                {card.verify.checks.map((chk, idx) => (
                  <div
                    key={idx}
                    className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-inset)] p-2.5 text-[12px]"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 font-mono text-[var(--text-primary)]">
                        <CheckCircle2 className={`h-3.5 w-3.5 ${chk.ok ? "text-[var(--ok)]" : "text-[var(--danger)]"}`} />
                        {chk.command}
                      </span>
                      <span className="font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
                        {chk.durationMs}ms
                      </span>
                    </div>
                    {chk.outputTail && (
                      <pre className="mt-1.5 font-mono text-[11px] text-[var(--text-secondary)] whitespace-pre-wrap max-h-36 overflow-y-auto m-0">
                        {chk.outputTail}
                      </pre>
                    )}
                  </div>
                ))}
                {card.verify.reviewNotes && (
                  <div className="text-[12.5px] text-[var(--text-secondary)]">
                    <span className="font-medium text-[var(--text-primary)]">
                      Review ({card.verify.reviewerModel || "reviewer"}):
                    </span>{" "}
                    {card.verify.reviewNotes}
                  </div>
                )}
                {card.verify.landingMessage && (
                  <div className="text-[12.5px] text-[var(--ok)]">{card.verify.landingMessage}</div>
                )}
              </div>
            </section>
          )}

          {card.worktreePath && (
            <div className="flex items-center gap-2 text-[12.5px] text-[var(--text-muted)]">
              <Button
                size="xs"
                disabled={diffState === "loading"}
                onClick={async () => {
                  setDiffState("loading");
                  try {
                    setDiff((await api.getCardDiff(cardId)).diff);
                    setDiffState("ready");
                  } catch {
                    setDiffState("error");
                  }
                }}
              >
                {diffState === "loading" ? "Loading diff..." : diffState === "ready" ? "Refresh diff" : "Load diff"}
              </Button>
              {diffState === "ready" && !diff?.diff.trim() && "No tracked changes"}
              {diffState === "error" && "Could not load diff. Try again."}
            </div>
          )}

          {diff && diff.diff.trim().length > 0 && (
            <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
              <div className="px-4 py-2.5 border-b border-[var(--border-hairline)] flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--text-primary)]">
                  <FileCode2 className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                  Diff ({diff.files.length} files)
                </span>
              </div>
              <pre className="p-3.5 font-mono text-[11.5px] leading-relaxed overflow-x-auto max-h-96 bg-[var(--bg-inset)] m-0">
                {diff.diff.split("\n").map((line, i) => {
                  const cls = line.startsWith("+")
                    ? "text-[var(--ok)]"
                    : line.startsWith("-")
                      ? "text-[var(--danger)]"
                      : line.startsWith("@@")
                        ? "text-[var(--info)]"
                        : "text-[var(--text-secondary)]";
                  return (
                    <div key={i} className={cls}>
                      {line}
                    </div>
                  );
                })}
              </pre>
            </section>
          )}

          {initiatives.filter((i) => i.mate === card.mate).length > 0 && (
            <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2.5">
              <span className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--text-secondary)]">
                <Sparkles className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                Initiative
              </span>
              <select
                aria-label="Card initiative"
                value={card.initiativeId ?? ""}
                onChange={async (e) => {
                  const nextId = e.target.value || null;
                  setBusy(true);
                  try {
                    const res = await api.assignCardInitiative(card.id, nextId);
                    setCard(res.card);
                    await onRefresh();
                  } catch (err) {
                    setFeedback(err instanceof Error ? err.message : String(err));
                  } finally {
                    setBusy(false);
                  }
                }}
                disabled={busy}
                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1 text-[12.5px] text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)] cursor-pointer"
              >
                <option value="">Ungrouped</option>
                {initiatives
                  .filter((i) => i.mate === card.mate)
                  .map((init) => (
                    <option key={init.id} value={init.id}>
                      {init.title}
                    </option>
                  ))}
              </select>
            </div>
          )}

          {(needsCards.length > 0 || unblocksCards.length > 0) && (
            <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] divide-y divide-[var(--border-hairline)] overflow-hidden">
              {needsCards.length > 0 && (
                <div>
                  <div className="px-4 py-2.5 flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--text-primary)]">
                    <Link2 className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                    Needs ({needsCards.length})
                  </div>
                  <div className="divide-y divide-[var(--border-hairline)]">
                    {needsCards.map((dep) => (
                      <button
                        key={dep.id}
                        type="button"
                        onClick={() => onOpenCard(dep.id)}
                        className="w-full px-4 py-2.5 flex items-center justify-between text-left hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                      >
                        <span className="flex items-center gap-2 min-w-0">
                          <StatusDot tone={dep.state === "done" ? "ok" : dep.state === "running" ? "info" : "neutral"} />
                          <span className="font-mono text-[11.5px] text-[var(--text-muted)]">{dep.id}</span>
                          <span className="text-[13px] text-[var(--text-primary)] truncate">{dep.title}</span>
                        </span>
                        <Badge tone={dep.state === "done" ? "ok" : "neutral"}>{dep.state}</Badge>
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {unblocksCards.length > 0 && (
                <div>
                  <div className="px-4 py-2.5 flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--text-primary)]">
                    <Link2 className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                    Unblocks ({unblocksCards.length})
                  </div>
                  <div className="divide-y divide-[var(--border-hairline)]">
                    {unblocksCards.map((dep) => (
                      <button
                        key={dep.id}
                        type="button"
                        onClick={() => onOpenCard(dep.id)}
                        className="w-full px-4 py-2.5 flex items-center justify-between text-left hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                      >
                        <span className="flex items-center gap-2 min-w-0">
                          <StatusDot tone={dep.state === "done" ? "ok" : dep.state === "running" ? "info" : "neutral"} />
                          <span className="font-mono text-[11.5px] text-[var(--text-muted)]">{dep.id}</span>
                          <span className="text-[13px] text-[var(--text-primary)] truncate">{dep.title}</span>
                        </span>
                        <Badge tone={dep.state === "done" ? "ok" : "neutral"}>{dep.state}</Badge>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </section>
          )}

          {workerLogs.length > 0 && (
            <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
              <div className="px-4 py-2.5 border-b border-[var(--border-hairline)] flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--text-primary)]">
                <Terminal className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                Worker Activity
              </div>
              <div className="divide-y divide-[var(--border-hairline)]">
                {workerLogs.map((log) => (
                  <div key={log.id} className="px-4 py-3 space-y-1.5">
                    <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)]">
                      <span className="font-medium capitalize">{log.role}</span>
                      <span>{new Date(log.ts).toLocaleTimeString()}</span>
                    </div>
                    <div className="text-[12.5px] text-[var(--text-secondary)] whitespace-pre-wrap leading-relaxed">
                      {log.text}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {entries.length > 0 && (
            <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
              <div className="px-4 py-2.5 border-b border-[var(--border-hairline)] text-[12.5px] font-semibold text-[var(--text-primary)]">
                Timeline
              </div>
              <div className="divide-y divide-[var(--border-hairline)]">
                {entries.map((e) => (
                  <div key={e.id} className="px-4 py-2.5 space-y-1">
                    <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)]">
                      <span>
                        <span className="font-medium text-[var(--text-secondary)]">{e.by}</span> · {e.kind}
                      </span>
                      <span>{new Date(e.createdAt).toLocaleTimeString()}</span>
                    </div>
                    <div className="text-[12.5px] text-[var(--text-primary)] whitespace-pre-wrap">{e.text}</div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {isOpenMateCard && (
            <form
              onSubmit={handleReply}
              className="flex items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2.5 focus-within:border-[var(--border-strong)]"
            >
              <input
                value={replyText}
                onChange={(e) => setReplyText(e.target.value)}
                placeholder={`Reply on ${card.id} (wakes ${card.holder})...`}
                className="w-full bg-transparent text-[13.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
              />
              <Button type="submit" size="xs" disabled={busy || !replyText.trim()}>
                Reply
                <CornerDownLeft className="h-3.5 w-3.5" />
              </Button>
            </form>
          )}
        </div>
      </div>
      )}
    </div>
  );
}
