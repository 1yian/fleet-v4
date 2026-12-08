import { useEffect, useState, type ComponentProps, type ReactNode } from "react";
import { ArrowLeft, CornerDownLeft, FileCode2, GitBranch, GitMerge, Link2, Server, Terminal, XCircle } from "lucide-react";
import { reviewBuilderId } from "../../../src/board/reviewPresentation.ts";
import { readEvidence } from "../../../src/board/types.ts";
import type { CaptainAnswer, Card, CardEntry, ChatMessage, Initiative } from "../types.ts";
import { api } from "../api.ts";
import { AttachmentChips, attachmentEvents, ReplyField } from "./Attachments.tsx";
import { displayText, type Attachment } from "../../../src/attachments.ts";
import { useComposerDraft } from "../composerDrafts.ts";
import { CardStatusLabel } from "./CardStatusGlyph.tsx";
import { queueStatus } from "../queueStatus.ts";
import { DecisionCardSurface } from "./DecisionCardSurface.tsx";
import { MarkdownProse } from "./ChatView.tsx";
import { GenerativeUI } from "./GenerativeUI.tsx";
import { WorkerTrace } from "./WorkerTrace.tsx";
import { Badge, Button, SegmentedControl, SidebarOpenButton } from "./ui.tsx";

interface Props {
  mergeQueue?: import("../types.ts").BootstrapPayload["mergeQueue"]; waitingOnTriggers?:string[]; cardId: string; initialCard?: Card; initiatives?: Initiative[]; boardCards?: Card[]; refreshTick: number;
  sidebarCollapsed?: boolean; onToggleSidebar?: () => void; onBack: () => void;
  onResolve: (cardId: string, payload: CaptainAnswer) => Promise<void>;
  onSnooze: (cardId: string, durationMs: number | null, reason: string) => Promise<void>;
  onUnsnooze: (cardId: string) => Promise<void>;
  onUiStateChange: (cardId: string, patch: Record<string, unknown>) => Promise<void>;
  onOpenCard: (cardId: string) => void;
  onOpenFleetSetup: ComponentProps<typeof WorkerTrace>["onOpenFleetSetup"];
  onRefresh: () => Promise<void>;
}

const Box = ({ title, right, children }: { title: ReactNode; right?: ReactNode; children: ReactNode }) => (
  <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
    <div className="px-4 py-2.5 border-b border-[var(--border-hairline)] flex items-center justify-between text-[12.5px] font-semibold text-[var(--text-primary)]">
      <span className="inline-flex items-center gap-1.5">{title}</span>
      {right}
    </div>
    {children}
  </section>
);

const DepList = ({ title, cards, onOpenCard }: { title: string; cards: Card[]; onOpenCard: (id: string) => void }) => !cards.length ? null : (
  <div>
    <div className="px-4 py-2.5 flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--text-primary)]"><Link2 className="h-3.5 w-3.5 text-[var(--text-muted)]" /> {title} ({cards.length})</div>
    <div className="divide-y divide-[var(--border-hairline)]">
      {cards.map((dep) => (
        <button key={dep.id} type="button" onClick={() => onOpenCard(dep.id)} className="w-full px-4 py-2.5 flex items-center justify-between text-left hover:bg-[var(--bg-hover)] transition-colors cursor-pointer">
          <span className="flex items-center gap-2 min-w-0">
            <span className="font-mono text-[11.5px] text-[var(--text-muted)]">{dep.id}</span>
            <span className="text-[13px] text-[var(--text-primary)] truncate">{dep.title}</span>
          </span>
          <CardStatusLabel card={dep} pill />
        </button>
      ))}
    </div>
  </div>
);

function CardReply({ card, busy, onReply }: { card: Card; busy: boolean; onReply: (text: string, attachments?: string[]) => void }) {
  const composer = useComposerDraft(`card:${card.id}`);
  const {draft,setDraft} = composer;
  const trimmed = draft.text.trim();
  return (
    <form {...attachmentEvents(composer.upload)}
      onSubmit={(e) => {
        e.preventDefault();
        if ((!trimmed && !draft.files?.length) || draft.uploading || busy) return;
        if (!setDraft("", draft, {files:[], error:undefined})) return;
        onReply(trimmed, draft.files?.map(f => f.id));
      }}
      className="fleet-field-shell flex items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2.5 focus-within:border-[var(--border-strong)]"
    >
      <ReplyField composer={composer} label={`Reply on ${card.id}`} placeholder={card.kindSource === "host:review" ? "Guide the reviewer…" : `Reply on ${card.id} (wakes ${card.holder})...`}/>
      <Button type="submit" size="xs" disabled={busy || !!draft.uploading || (!trimmed && !draft.files?.length)}>Reply <CornerDownLeft className="h-3.5 w-3.5" /></Button>
    </form>
  );
}

export function CardDetailView({ mergeQueue, waitingOnTriggers = [], cardId, initialCard, initiatives = [], boardCards = [], refreshTick, sidebarCollapsed, onToggleSidebar, onBack, onResolve, onSnooze, onUnsnooze, onUiStateChange, onOpenCard, onOpenFleetSetup, onRefresh }: Props) {
  const [tab, setTab] = useState<"trace" | "summary">(
    !initialCard?.conversationId || (initialCard.state === "held" && initialCard.holder === "captain") ? "summary" : "trace",
  );
  const [card, setCard] = useState<Card | null>(initialCard ?? null);
  const [entries, setEntries] = useState<CardEntry[]>([]);
  const [needsCards, setNeedsCards] = useState<Card[]>([]);
  const [unblocksCards, setUnblocksCards] = useState<Card[]>([]);
  const [workerLogs, setWorkerLogs] = useState<ChatMessage[]>([]);
  const [diff, setDiff] = useState<{ stat: string; diff: string; files: string[]; dirty: boolean } | null>(null);
  const [diffState, setDiffState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    api.getCardDetail(cardId).then((res) => {
      if (!active) return;
      setCard(res.card); setEntries(res.entries); setNeedsCards(res.needsCards); setUnblocksCards(res.unblocksCards);
      void api.getWorkerLogs(cardId).then((l) => { if (active) setWorkerLogs(l.workerLogs); }).catch(() => {});
    }).catch(() => {});
    return () => { active = false; };
  }, [cardId, refreshTick]);

  if (!card) return <div className="h-full flex items-center justify-center text-[12.5px] text-[var(--text-muted)]">Loading {cardId}...</div>;

  const hasWorker = Boolean(card.conversationId || (card.project && card.kindSource !== "mate:emit" && card.createdBy !== "system:review-question"));
  const isCaptainHeld = card.state === "held" && card.holder === "captain";
  const isOpen = card.state !== "done" && card.state !== "canceled";
  const mateInitiatives = initiatives.filter((i) => i.mate === card.mate);
  const builderId = reviewBuilderId(card);
  const reviewLinks = builderId ? [{ id: builderId, label: "Builder" }] :
    boardCards.filter((child) => reviewBuilderId(child) === card.id).map((child) => ({ id: child.id, label: "Review" }));
  const queued = queueStatus(card, mergeQueue);

  const runAction = async (fn: () => Promise<void>) => {
    setBusy(true); setFeedback(null);
    try { await fn(); await onRefresh(); } catch (err) { setFeedback(err instanceof Error ? err.message : String(err)); } finally { setBusy(false); }
  };

  return (
    <div className="flex flex-col h-full min-w-0 bg-[var(--bg-canvas)]">
      <header className="flex shrink-0 flex-col gap-2 border-b border-[var(--border-hairline)] px-4 py-2 sm:min-h-14 sm:flex-row sm:items-center sm:justify-between sm:px-7">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <SidebarOpenButton show={sidebarCollapsed} onClick={onToggleSidebar} />
          <button type="button" onClick={onBack} aria-label="Back to Home" className="fleet-press inline-grid size-[44px] place-items-center rounded-lg sm:size-8 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"><ArrowLeft className="h-4 w-4" /></button>
          <span className="font-mono text-[12px] text-[var(--text-muted)]">{card.id}</span>
          <h1 className="min-w-0 flex-1 text-[14px] font-semibold tracking-tight text-[var(--text-primary)] [overflow-wrap:anywhere]">{card.title}</h1>
          {waitingOnTriggers.length>0 && <p className="text-xs text-[var(--text-muted)]">Waiting on trigger {waitingOnTriggers.join(", ")}</p>}
          {queued ? <Badge>{queued.label}</Badge> : <CardStatusLabel card={card} pill />}
        </div>
        <div className="flex flex-wrap items-center gap-1.5 shrink-0 empty:hidden">
          {!isCaptainHeld && card.project && card.branchName && isOpen && (
            <Button variant="primary" size="xs" disabled={busy} onClick={() => void runAction(async () => { const r = await api.mergeCard(card.id); setFeedback(r.message); setCard(r.card); })}><GitMerge className="h-3.5 w-3.5" /> Verify & Land</Button>
          )}
          {isOpen && (
            <Button variant="danger" size="xs" disabled={busy} onClick={() => void runAction(async () => { setCard((await api.cancelCard(card.id, "Canceled by captain")).card); setFeedback("Card canceled"); })}><XCircle className="h-3.5 w-3.5" /> Cancel</Button>
          )}
        </div>
      </header>

      {feedback && <div role="status" className="border-b border-[var(--border-subtle)] px-5 py-2 text-[13px] text-[var(--text-secondary)]">{feedback}</div>}

      {reviewLinks.length > 0 && (
        <nav aria-label="Related review cards" className="flex flex-wrap items-center gap-3 px-5 sm:px-7 py-2 border-b border-[var(--border-hairline)]">
          {reviewLinks.map(({ id, label }) => (
            <button key={id} type="button" onClick={() => onOpenCard(id)} className="inline-flex items-center gap-1.5 cursor-pointer text-[12px] text-[var(--text-secondary)] underline decoration-current/40 underline-offset-2 hover:text-[var(--text-primary)]">
              <Link2 className="h-3.5 w-3.5" aria-hidden /> {label}: {id}
            </button>
          ))}
        </nav>
      )}

      {hasWorker && (
        <nav aria-label="Card views" className="flex items-center gap-3 px-5 sm:px-7 py-2 border-b border-[var(--border-hairline)]">
          <SegmentedControl ariaLabel="Card views" size="xs" value={tab} onChange={setTab} options={[{ value: "trace", label: "Worker trace" }, { value: "summary", label: `Summary${isCaptainHeld ? " · Decision" : ""}` }]} />
          {tab === "trace" && <span className="ml-auto text-[12px] text-[var(--text-muted)]">Read only</span>}
        </nav>
      )}

      {hasWorker && tab === "trace" ? (
        card.conversationId ? <WorkerTrace key={card.conversationId} cardId={card.id} conversationId={card.conversationId} onOpenCard={onOpenCard} onOpenFleetSetup={onOpenFleetSetup} /> : <p className="p-6 text-[14px] text-[var(--text-muted)]">No worker conversation yet. See Summary for card status.</p>
      ) : (
        <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-6">
          <div className="fleet-view-enter mx-auto max-w-[820px] space-y-5">
            <div className="flex flex-wrap items-center gap-2 text-[12px] text-[var(--text-muted)]">
              {card.project && <Badge tone="neutral">{card.project}</Badge>}
              {entries.filter(e=>e.by==="system:runner" && typeof e.meta?.tier==="string").slice(-1).map(e=><Badge key={e.id} tone="neutral">tier: {String(e.meta?.tier)}</Badge>)}
              {card.rigor && <Badge tone={card.rigor === "careful" ? "warn" : "neutral"}>rigor: {card.rigor}</Badge>}
              {card.host && <Badge tone="neutral"><Server className="h-3 w-3" /> {card.host}</Badge>}
              {card.branchName && <Badge tone="neutral" className="font-mono"><GitBranch className="h-3 w-3" /> {card.branchName}</Badge>}
              <span>Owner: {card.mate}</span>
            </div>

            {isCaptainHeld && <DecisionCardSurface key={card.cardUi?.promptId ?? card.id} card={card} onResolve={onResolve} onSnooze={onSnooze} onUnsnooze={onUnsnooze} onUiStateChange={onUiStateChange} />}

            <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2">
              <div className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)]">Brief</div>
              <p className="text-[13.5px] leading-relaxed text-[var(--text-primary)] whitespace-pre-wrap m-0">{card.body}</p>
              {card.result && <div className="mt-3 pt-3 border-t border-[var(--border-hairline)] text-[13px] text-[var(--ok)]">Outcome: {card.result}</div>}
            </section>

            {!isCaptainHeld && (card.cardUi?.spec || card.cardUi?.html) && <GenerativeUI spec={card.cardUi.spec} html={card.cardUi.html} uiState={card.cardUi.uiState} onStateChange={(p) => void onUiStateChange(card.id, p)} />}

            {card.prUrl && <a href={card.verify?.pull?.url ?? card.prUrl} target="_blank" rel="noreferrer">GitHub PR {card.verify?.pull?.state} · CI {card.verify?.pull?.ci ?? "pending"}</a>}
            {card.verify && (
              <Box title="Verification" right={<Badge tone={card.verify.status === "failed" ? "danger" : card.verify.status === "running" ? "warn" : "ok"}>{card.verify.status}{card.verify.breakingVerdict ? ` · ${card.verify.breakingVerdict}` : ""}</Badge>}>
                <div className="p-4 space-y-2.5">
                  {(card.verify.verifiedHead || card.verify.verdict || card.verify.proofAccepted) && (
                    <div className="flex flex-wrap items-center gap-2 text-[12px]">
                      {card.verify.verifiedHead && <Badge tone="neutral" className="font-mono">head {card.verify.verifiedHead.slice(0, 8)}</Badge>}
                      {card.verify.verdict && (
                        <Badge tone={card.verify.verdict.code === "clear" ? "ok" : "warn"}>
                          verdict: {card.verify.verdict.code} · {card.verify.verdict.risk} risk
                        </Badge>
                      )}
                      {card.verify.proofAccepted && <Badge tone="ok">live proof accepted</Badge>}
                      {card.verify.reviewRounds > 0 && <span className="text-[var(--text-muted)]">round {card.verify.reviewRounds}</span>}
                    </div>
                  )}
                  {card.verify.reviewNotes && <div className="text-[12.5px] text-[var(--text-secondary)]"><span className="font-medium text-[var(--text-primary)]">Review ({card.verify.reviewerModel || "reviewer"}):</span> {card.verify.reviewNotes}</div>}
                  {card.verify.verdict && card.verify.verdict.findings.length > 0 && (
                    <ul aria-label="Review findings" className="divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
                      {card.verify.verdict.findings.map((f) => (
                        <li key={f.id} className="space-y-1.5 py-3 text-[13px]">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge tone={f.severity === "error" ? "danger" : f.severity === "warning" ? "warn" : "neutral"}>{f.severity}</Badge>
                            <span className="font-mono text-[var(--text-primary)]">{f.id}</span>
                            <span className="font-mono text-[var(--text-muted)] [overflow-wrap:anywhere]">{f.file}:{f.line}</span>
                            <Badge tone="neutral">{f.action}</Badge>
                          </div>
                          <p className="text-[14px] text-[var(--text-primary)]">{f.text}</p>
                        </li>
                      ))}
                    </ul>
                  )}
                  {card.verify.landingMessage && <div className={`text-[12.5px] whitespace-pre-wrap ${card.verify.status === "merged" ? "text-[var(--ok)]" : "text-[var(--text-secondary)]"}`}>{card.verify.pull?.ci === "failed" ? <MarkdownProse text={card.verify.landingMessage} /> : card.verify.landingMessage}</div>}
                </div>
              </Box>
            )}

            {card.worktreePath && (
              <div className="flex items-center gap-2 text-[12.5px] text-[var(--text-muted)]">
                <Button size="xs" disabled={diffState === "loading"} onClick={async () => { setDiffState("loading"); try { setDiff((await api.getCardDiff(cardId)).diff); setDiffState("ready"); } catch { setDiffState("error"); } }}>
                  {diffState === "loading" ? "Loading diff..." : diffState === "ready" ? "Refresh diff" : "Load diff"}
                </Button>
                {diffState === "ready" && !diff?.diff.trim() && "No tracked changes"}
                {diffState === "error" && "Could not load diff. Try again."}
              </div>
            )}

            {diff && diff.diff.trim().length > 0 && (
              <Box title={<><FileCode2 className="h-3.5 w-3.5 text-[var(--text-muted)]" /> Diff ({diff.files.length} files)</>}>
                <pre className="p-3.5 font-mono text-[11.5px] leading-relaxed overflow-x-auto max-h-96 bg-[var(--bg-inset)] m-0">
                  {diff.diff.split("\n").map((l, i) => <div key={i} className={l.startsWith("+") ? "text-[var(--ok)]" : l.startsWith("-") ? "text-[var(--danger)]" : l.startsWith("@@") ? "text-[var(--info)]" : "text-[var(--text-secondary)]"}>{l}</div>)}
                </pre>
              </Box>
            )}

            {mateInitiatives.length > 0 && (
              <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2.5">
                <span className="text-[12.5px] font-medium text-[var(--text-secondary)]">Initiative</span>
                <select aria-label="Card initiative" value={card.initiativeId ?? ""} disabled={busy} onChange={(e) => void runAction(async () => { setCard((await api.assignCardInitiative(card.id, e.target.value || null)).card); })} className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1 text-[12.5px] text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)] cursor-pointer">
                  <option value="">Ungrouped</option>
                  {mateInitiatives.map((init) => <option key={init.id} value={init.id}>{init.title}</option>)}
                </select>
              </div>
            )}

            {(needsCards.length > 0 || unblocksCards.length > 0) && (
              <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] divide-y divide-[var(--border-hairline)] overflow-hidden">
                <DepList title="Needs" cards={needsCards} onOpenCard={onOpenCard} />
                <DepList title="Unblocks" cards={unblocksCards} onOpenCard={onOpenCard} />
              </section>
            )}

            {workerLogs.length > 0 && (
              <Box title={<><Terminal className="h-3.5 w-3.5 text-[var(--text-muted)]" /> Worker Activity</>}>
                <div className="divide-y divide-[var(--border-hairline)]">
                  {workerLogs.map((log) => (
                    <div key={log.id} className="px-4 py-3 space-y-1.5">
                      <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)]"><span className="font-medium capitalize">{log.role}</span><span>{new Date(log.ts).toLocaleTimeString()}</span></div>
                      <div className="text-[12.5px] text-[var(--text-secondary)] whitespace-pre-wrap leading-relaxed">{log.text}</div>
                    </div>
                  ))}
                </div>
              </Box>
            )}

            {entries.length > 0 && (
              <Box title="Timeline">
                <div className="divide-y divide-[var(--border-hairline)]">
                  {entries.map((e) => {
                    const evidence = readEvidence(e);
                    return (
                      <div key={e.id} className="px-4 py-2.5 space-y-1">
                        <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)]">
                          <span><span className="font-medium text-[var(--text-secondary)]">{e.by}</span> · {evidence?.kind ?? e.kind}</span>
                          <span>{new Date(e.createdAt).toLocaleTimeString()}</span>
                        </div>
                        <div className="text-[12.5px] text-[var(--text-primary)] whitespace-pre-wrap">{displayText(e.text,(e.meta?.attachments ?? []) as Attachment[])}<AttachmentChips files={e.meta?.attachments as Attachment[] | undefined}/></div>
                        {evidence && (
                          <div className="text-[11px] text-[var(--text-muted)] wrap-anywhere">
                            <div>{evidence.host} · <code>{evidence.head}</code></div>
                            {evidence.command && <pre className="whitespace-pre-wrap">{evidence.command}{evidence.result && `: ${evidence.result}`}</pre>}
                            {evidence.files.map((file) => (
                              <a key={file.id} className="mr-3 underline" download={file.name} href={`/api/cards/${card.id}/evidence/${file.id}`}>{file.name}</a>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </Box>
            )}

            {isOpen && !isCaptainHeld && (
              <CardReply card={card} busy={busy} onReply={(text, attachments) => void runAction(async () => {
                const r = await api.replyCard(card.id, text, attachments);
                setCard(r.card); setEntries((prev) => [...prev, r.entry]);
              })} />
            )}
          </div>
        </div>
      )}
    </div>
  );
}
