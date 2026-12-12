import { useEffect, useId, useRef, useState } from "react";
import {
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Eye,
  ListChecks,
  Moon,
  MoreVertical,
  Paperclip,
  RefreshCw,
  RotateCcw,
  Sparkles,
  X,
} from "lucide-react";
import type { CaptainAnswer, Card, CardAction, InboxRowIcon } from "../types.ts";
import { DecisionCardSurface, SNOOZE_PRESETS } from "./DecisionCardSurface.tsx";
import { SegmentedControl, SidebarOpenButton, usePresence } from "./ui.tsx";

const DEFAULT_VISIBLE = 5;

const FALLBACK_ACTIONS: readonly CardAction[] = [
  { id: "approve", label: "Approve", style: "primary", isDefault: true, declines: false, effect: "approve" },
  { id: "decline", label: "Decline", style: "danger", isDefault: false, declines: true, effect: "decline" },
];

function formatUpdatedAgo(updatedAt: number, now: number): string {
  const mins = Math.max(0, Math.floor((now - updatedAt) / 60_000));
  if (mins === 0) return "Updated just now";
  if (mins === 1) return "Updated 1 minute ago";
  if (mins < 60) return `Updated ${mins} minutes ago`;
  const hrs = Math.floor(mins / 60);
  return hrs === 1 ? "Updated 1 hour ago" : `Updated ${hrs} hours ago`;
}

function formatSnoozeUntil(snoozeUntil: number | null): string {
  if (snoozeUntil === null) return "Parked";
  const d = new Date(snoozeUntil);
  return `Snoozed until ${d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`;
}

function rowSummary(card: Card): string {
  const titleNorm = card.title.trim().toLowerCase();
  const uiSummary = card.cardUi?.summary?.trim();
  if (uiSummary && uiSummary.toLowerCase() !== titleNorm) return uiSummary;
  const steps = card.cardUi?.todo?.steps ?? [];
  if (steps.length > 0) return steps.join(" ");
  const body = card.body.trim();
  return body && body.toLowerCase() !== titleNorm ? body : "";
}

function resolveRowActions(card: Card): { primary: CardAction | null; secondary: readonly CardAction[] } {
  const todo = card.cardUi?.todo;
  const declared = card.cardUi?.actions ?? [];
  const list = declared.length > 0 || todo ? declared : FALLBACK_ACTIONS;
  if (todo?.secretRequest || list.length === 0) return { primary: null, secondary: list };
  const primary = list.find((a) => a.isDefault) ?? list.find((a) => a.style === "primary") ?? list[0]!;
  return { primary, secondary: list.filter((a) => a.id !== primary.id) };
}

function RowPillIcon({ icon }: { icon?: InboxRowIcon }) {
  if (icon === "approve") return <Check aria-hidden className="h-3.5 w-3.5 shrink-0" strokeWidth={2.4} />;
  if (icon === "reply") return <Sparkles aria-hidden className="h-3.5 w-3.5 shrink-0" />;
  if (icon === "view") return <Eye aria-hidden className="h-3.5 w-3.5 shrink-0" />;
  if (icon === "task") return <ListChecks aria-hidden className="h-3.5 w-3.5 shrink-0" />;
  return null;
}

function TitleWithDot({ title, showDot }: { title: string; showDot: boolean }) {
  if (!showDot) return <>{title}</>;
  const idx = title.lastIndexOf(" ");
  const head = idx >= 0 ? title.slice(0, idx + 1) : "";
  const tail = idx >= 0 ? title.slice(idx + 1) : title;
  return (
    <>
      {head}
      <span className="whitespace-nowrap">
        {tail}
        <span aria-hidden="true" className="ml-2 inline-block h-[7px] w-[7px] rounded-full bg-[var(--inbox-accent)] align-middle -translate-y-[1px]" />
      </span>
    </>
  );
}

function InboxRow({
  card,
  snoozedTab,
  isExpanded,
  openPopover,
  onToggleExpand,
  onTogglePopover,
  onResolve,
  onSnooze,
  onUnsnooze,
  onUiStateChange,
  onOpenCard,
}: {
  card: Card;
  snoozedTab: boolean;
  isExpanded: boolean;
  openPopover: "snooze" | "menu" | null;
  onToggleExpand: () => void;
  onTogglePopover: (kind: "snooze" | "menu" | null) => void;
  onResolve: (cardId: string, payload: CaptainAnswer) => Promise<void>;
  onSnooze: (cardId: string, durationMs: number | null, reason: string) => Promise<void>;
  onUnsnooze: (cardId: string) => Promise<void>;
  onUiStateChange: (cardId: string, patch: Record<string, unknown>) => Promise<void>;
  onOpenCard: (cardId: string) => void;
}) {
  const headingId = useId();
  const [busy, setBusy] = useState(false);
  const actionsRef = useRef<HTMLDivElement>(null);
  const snoozePresence = usePresence(openPopover === "snooze", 150);
  const menuPresence = usePresence(openPopover === "menu", 150);

  useEffect(() => {
    if (!openPopover) return;
    const onPointerDown = (e: PointerEvent) => {
      if (actionsRef.current && !actionsRef.current.contains(e.target as Node)) onTogglePopover(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onTogglePopover(null);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [openPopover, onTogglePopover]);

  const { primary, secondary } = resolveRowActions(card);
  const openOnly = snoozedTab || !primary;
  const summary = rowSummary(card);
  const chipCount = card.attachments.length + (card.prUrl ? 1 : 0) + (card.cardUi?.todo?.secretLink ? 1 : 0);

  const runAction = async (actionId: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await onResolve(card.id, {
        promptId: card.cardUi?.promptId,
        actionId,
        mode: "resolve",
        uiState: card.cardUi?.uiState ?? {},
      });
    } finally {
      setBusy(false);
    }
  };

  const runSnooze = async (durationMs: number | null, reason: string) => {
    onTogglePopover(null);
    if (busy) return;
    setBusy(true);
    try {
      await onSnooze(card.id, durationMs, reason);
    } finally {
      setBusy(false);
    }
  };

  const runUnsnooze = async () => {
    onTogglePopover(null);
    if (busy) return;
    setBusy(true);
    try {
      await onUnsnooze(card.id);
    } finally {
      setBusy(false);
    }
  };

  return (
    <article
      aria-labelledby={headingId}
      data-inbox-row={card.id}
      data-expanded={isExpanded ? "true" : "false"}
      className={`relative px-4 py-4 sm:px-5 sm:py-[18px] transition-colors first:rounded-t-[15px] last:rounded-b-[15px] ${isExpanded ? "bg-[var(--inbox-row-hover)]/75" : "hover:bg-[var(--inbox-row-hover)]"}`}
    >
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 sm:gap-5">
        <div
          role="button"
          tabIndex={0}
          aria-expanded={isExpanded}
          onClick={() => {
            onTogglePopover(null);
            onToggleExpand();
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              onTogglePopover(null);
              onToggleExpand();
            }
          }}
          className="min-w-0 flex-1 text-left cursor-pointer rounded-md focus-visible:outline-2 focus-visible:outline-[var(--brand)] focus-visible:outline-offset-2"
        >
          <h3 id={headingId} className="m-0 text-[14.5px] sm:text-[15px] font-semibold leading-[1.38] tracking-[-0.01em] text-[var(--text-primary)] [overflow-wrap:anywhere]">
            <TitleWithDot title={card.title} showDot={!snoozedTab} />
          </h3>
          {!isExpanded && summary && (
            <p className="mt-1 mb-0 text-[13.5px] leading-[1.48] text-[var(--text-secondary)] line-clamp-3 [overflow-wrap:anywhere]">
              {summary}
              {chipCount > 0 && (
                <span className="ml-1.5 inline-flex items-center gap-1 rounded-full border border-[var(--border-hairline)] bg-[var(--inbox-chip-bg)] px-1.5 py-[1px] text-[11px] font-medium text-[var(--text-muted)] align-baseline tabular-nums">
                  <Paperclip aria-hidden className="h-2.5 w-2.5 shrink-0" />
                  {chipCount}
                </span>
              )}
            </p>
          )}
          {!isExpanded && !summary && chipCount > 0 && (
            <div className="mt-1.5">
              <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border-hairline)] bg-[var(--inbox-chip-bg)] px-1.5 py-[1px] text-[11px] font-medium text-[var(--text-muted)] tabular-nums">
                <Paperclip aria-hidden className="h-2.5 w-2.5 shrink-0" />
                {chipCount}
              </span>
            </div>
          )}
          {snoozedTab && (
            <div className="mt-1.5 inline-flex items-center gap-1.5 text-[11.5px] text-[var(--text-muted)]">
              <Moon aria-hidden className="h-3 w-3 shrink-0" />
              <span>{formatSnoozeUntil(card.snoozeUntil)}</span>
            </div>
          )}
        </div>

        <div ref={actionsRef} className="relative flex items-center justify-between sm:justify-end gap-2 shrink-0">
          {isExpanded ? (
            <button
              type="button"
              onClick={onToggleExpand}
              className="fleet-press inline-flex min-h-[38px] sm:min-h-0 items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <X aria-hidden className="h-3.5 w-3.5" />
              <span>Close</span>
            </button>
          ) : (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  onTogglePopover(null);
                  if (openOnly) onToggleExpand();
                  else void runAction(primary.id);
                }}
                className="fleet-press inline-flex min-h-[38px] sm:min-h-0 min-w-[104px] sm:min-w-[118px] max-w-[190px] items-center justify-center gap-1.5 rounded-full border border-[var(--inbox-pill-border)] bg-[var(--inbox-pill-bg)] px-3.5 py-1.5 text-[13px] font-semibold leading-snug text-[var(--inbox-pill-fg)] hover:bg-[var(--inbox-pill-hover)] disabled:opacity-50 cursor-pointer"
              >
                <RowPillIcon icon={card.cardUi?.rowIcon} />
                <span className="truncate">{openOnly ? "Open" : primary.label}</span>
              </button>

              <div className="inline-flex items-center gap-0.5">
                <button
                  type="button"
                  disabled={busy}
                  title={snoozedTab ? "Bring back now" : "Not now"}
                  aria-label={snoozedTab ? "Bring back now" : "Not now"}
                  aria-expanded={snoozedTab ? undefined : openPopover === "snooze"}
                  onClick={() => {
                    if (snoozedTab) void runUnsnooze();
                    else onTogglePopover(openPopover === "snooze" ? null : "snooze");
                  }}
                  className={`fleet-press inline-grid size-[38px] sm:size-8 place-items-center rounded-full text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50 cursor-pointer ${openPopover === "snooze" ? "bg-[var(--bg-hover)] text-[var(--text-primary)]" : ""}`}
                >
                  {snoozedTab ? <RotateCcw aria-hidden className="h-4 w-4" /> : <Moon aria-hidden className="h-4 w-4" />}
                  <span className="sr-only">{snoozedTab ? "Bring back now" : "Not now"}</span>
                </button>

                <button
                  type="button"
                  disabled={busy}
                  title="More actions"
                  aria-label="More actions"
                  aria-expanded={openPopover === "menu"}
                  onClick={() => onTogglePopover(openPopover === "menu" ? null : "menu")}
                  className={`fleet-press inline-grid size-[38px] sm:size-8 place-items-center rounded-full text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50 cursor-pointer ${openPopover === "menu" ? "bg-[var(--bg-hover)] text-[var(--text-primary)]" : ""}`}
                >
                  <MoreVertical aria-hidden className="h-4 w-4" />
                </button>
              </div>

              {snoozePresence.mounted && (
                <div
                  data-state={snoozePresence.state}
                  className="fleet-popover absolute right-0 top-10 z-30 w-56 rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5"
                  style={{ boxShadow: "var(--shadow-popover)" }}
                >
                  <div className="px-2.5 py-1.5 text-[11.5px] text-[var(--text-muted)]">Deferral only - keeps card held, wakes no agent</div>
                  {SNOOZE_PRESETS.map((p) => (
                    <button
                      key={p.label}
                      type="button"
                      onClick={() => void runSnooze(p.durationMs(), p.reason)}
                      className="fleet-press w-full rounded-lg px-2.5 py-2 text-left text-[13.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
              )}

              {menuPresence.mounted && (
                <div
                  data-state={menuPresence.state}
                  className="fleet-popover absolute right-0 top-10 z-30 w-52 rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5"
                  style={{ boxShadow: "var(--shadow-popover)" }}
                >
                  <button
                    type="button"
                    onClick={() => {
                      onTogglePopover(null);
                      onToggleExpand();
                    }}
                    className="fleet-press w-full rounded-lg px-2.5 py-2 text-left text-[13.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                  >
                    Expand card
                  </button>
                  {!snoozedTab && secondary.map((act) => (
                    <button
                      key={act.id}
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        onTogglePopover(null);
                        void runAction(act.id);
                      }}
                      className={`fleet-press w-full rounded-lg px-2.5 py-2 text-left text-[13.5px] hover:bg-[var(--bg-hover)] cursor-pointer ${act.style === "danger" || act.declines ? "text-[var(--danger)]" : "text-[var(--text-primary)]"}`}
                    >
                      {act.label}
                    </button>
                  ))}
                  {snoozedTab && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void runUnsnooze()}
                      className="fleet-press w-full rounded-lg px-2.5 py-2 text-left text-[13.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                    >
                      Bring back now
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      onTogglePopover(null);
                      onOpenCard(card.id);
                    }}
                    className="fleet-press w-full rounded-lg px-2.5 py-2 text-left text-[13.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                  >
                    Open card details
                  </button>
                  {card.prUrl && (
                    <a
                      href={card.prUrl}
                      target="_blank"
                      rel="noreferrer"
                      onClick={() => onTogglePopover(null)}
                      className="fleet-press flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left text-[13.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                    >
                      <span>Open GitHub PR</span>
                      <ArrowUpRight aria-hidden className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                    </a>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {isExpanded && (
        <DecisionCardSurface
          embedded
          card={card}
          onResolve={onResolve}
          onSnooze={onSnooze}
          onUnsnooze={onUnsnooze}
          onUiStateChange={onUiStateChange}
          onOpenCard={onOpenCard}
        />
      )}
    </article>
  );
}

export function InboxView({
  inbox,
  snoozed,
  refreshTick,
  onRefresh,
  onResolve,
  onSnooze,
  onUnsnooze,
  onUiStateChange,
  onOpenCard,
}: {
  inbox: Card[];
  snoozed: Card[];
  refreshTick?: number;
  onRefresh?: () => Promise<void>;
  onResolve: (cardId: string, payload: CaptainAnswer) => Promise<void>;
  onSnooze: (cardId: string, durationMs: number | null, reason: string) => Promise<void>;
  onUnsnooze: (cardId: string) => Promise<void>;
  onUiStateChange: (cardId: string, patch: Record<string, unknown>) => Promise<void>;
  onOpenCard: (cardId: string) => void;
}) {
  const [tab, setTab] = useState<"active" | "snoozed">("active");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [openPopover, setOpenPopover] = useState<{ cardId: string; kind: "snooze" | "menu" } | null>(null);
  const [listMode, setListMode] = useState<"default" | "all" | "collapsed">("default");
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number>(Date.now);
  const [now, setNow] = useState<number>(Date.now);
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    setLastUpdatedAt(Date.now());
  }, [refreshTick, inbox, snoozed]);

  useEffect(() => {
    const activeList = tab === "active" ? inbox : snoozed;
    if (expandedId && !activeList.some((c) => c.id === expandedId)) setExpandedId(null);
  }, [tab, inbox, snoozed, expandedId]);

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const list = tab === "active" ? inbox : snoozed;
  const visibleList =
    listMode === "collapsed" ? [] : listMode === "all" ? list : list.slice(0, DEFAULT_VISIBLE);
  const hiddenCount = Math.max(0, list.length - visibleList.length);

  const switchTab = (next: "active" | "snoozed") => {
    setTab(next);
    setExpandedId(null);
    setOpenPopover(null);
    setListMode("default");
  };

  const handleRefresh = async () => {
    if (refreshing || !onRefresh) return;
    setRefreshing(true);
    try {
      await onRefresh();
      setLastUpdatedAt(Date.now());
      setNow(Date.now());
    } finally {
      setRefreshing(false);
    }
  };

  const handleToggleCollapse = () => {
    if (listMode === "collapsed") setListMode("default");
    else if (hiddenCount > 0) setListMode("all");
    else setListMode("collapsed");
  };

  return (
    <div className="flex flex-col h-full min-w-0 bg-[var(--bg-canvas)]">
      <header className="h-14 shrink-0 px-4 sm:px-7 border-b border-transparent flex items-center gap-2">
        <SidebarOpenButton />
        <h1 className="m-0 text-[15px] font-semibold tracking-tight text-[var(--text-secondary)]">
          Inbox
        </h1>
      </header>
      <div className="flex-1 overflow-y-auto px-4 sm:px-8 pt-1 sm:pt-3 pb-10">
        <div className="fleet-view-enter mx-auto max-w-[860px] space-y-6">
          <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3 sm:gap-5">
            <h2 className="m-0 text-[25px] sm:text-[31px] font-bold leading-[1.2] tracking-[-0.028em] text-[var(--text-primary)]">
              {inbox.length === 0 ? (
                <>
                  You&apos;re all caught up
                  {snoozed.length > 0 && (
                    <>
                      , with{" "}
                      <button
                        type="button"
                        onClick={() => switchTab("snoozed")}
                        className="inline p-0 border-0 bg-transparent font-inherit text-[var(--inbox-accent)] hover:opacity-80 transition-opacity cursor-pointer"
                      >
                        {snoozed.length} snoozed
                      </button>
                    </>
                  )}
                  .
                </>
              ) : (
                <>
                  You have{" "}
                  <button
                    type="button"
                    onClick={() => switchTab("active")}
                    className="inline p-0 border-0 bg-transparent font-inherit text-[var(--inbox-accent)] hover:opacity-80 transition-opacity cursor-pointer"
                  >
                    {inbox.length} {inbox.length === 1 ? "card" : "cards"}
                  </button>
                  {snoozed.length > 0 && (
                    <>
                      {" "}and{" "}
                      <button
                        type="button"
                        onClick={() => switchTab("snoozed")}
                        className="inline p-0 border-0 bg-transparent font-inherit text-[var(--inbox-accent)] hover:opacity-80 transition-opacity cursor-pointer"
                      >
                        {snoozed.length} snoozed
                      </button>
                    </>
                  )}
                  <br className="hidden sm:inline" />
                  <span className="sm:hidden"> </span>to catch up on.
                </>
              )}
            </h2>

            <button
              type="button"
              disabled={refreshing}
              onClick={() => void handleRefresh()}
              className="fleet-press self-start sm:self-auto inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--inbox-refresh-bg)] px-2.5 py-1.5 text-[12px] font-medium text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:border-[var(--border-subtle)] cursor-pointer"
            >
              <span>{formatUpdatedAgo(lastUpdatedAt, now)}</span>
              <RefreshCw aria-hidden className={`h-3 w-3 shrink-0 ${refreshing ? "animate-spin" : ""}`} />
            </button>
          </div>

          <section key={tab} className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
              <div className="text-[13.5px] font-medium text-[var(--text-secondary)]">
                {tab === "active" ? "Needs you" : "Snoozed"}
              </div>
              <nav aria-label="Inbox views">
                <SegmentedControl
                  ariaLabel="Inbox views"
                  size="xs"
                  value={tab}
                  onChange={switchTab}
                  options={[
                    { value: "active", label: `Needs you (${inbox.length})` },
                    {
                      value: "snoozed",
                      label: (
                        <>
                          <Moon aria-hidden className="hidden sm:block h-3.5 w-3.5" /> Snoozed ({snoozed.length})
                        </>
                      ),
                    },
                  ]}
                />
              </nav>
            </div>

            {list.length === 0 ? (
              <div className="rounded-2xl border border-[var(--inbox-list-border)] bg-[var(--inbox-row-bg)] py-16 px-6 text-center space-y-2.5">
                <CheckCircle2 className="mx-auto h-7 w-7 text-[var(--ok)]/85" />
                <div className="text-[15px] font-medium text-[var(--text-primary)]">
                  {tab === "active" ? "Nothing waiting on you" : "No snoozed decisions"}
                </div>
                <p className="text-[13.5px] text-[var(--text-muted)] m-0">
                  {tab === "active"
                    ? "Decisions and merge approvals appear here and inline in chat."
                    : "Deferred decisions resurface here automatically when due."}
                </p>
              </div>
            ) : (
              <>
                {visibleList.length > 0 && (
                  <div className="rounded-2xl border border-[var(--inbox-list-border)] bg-[var(--inbox-row-bg)] divide-y divide-[var(--inbox-divider)] overflow-visible">
                    {visibleList.map((card) => {
                      const rowKey = card.cardUi?.promptId ?? card.id;
                      const isExpanded = expandedId === card.id;
                      const rowPopover = openPopover?.cardId === card.id ? openPopover.kind : null;
                      return (
                        <InboxRow
                          key={rowKey}
                          card={card}
                          snoozedTab={tab === "snoozed"}
                          isExpanded={isExpanded}
                          openPopover={rowPopover}
                          onToggleExpand={() => setExpandedId((prev) => (prev === card.id ? null : card.id))}
                          onTogglePopover={(kind) => setOpenPopover(kind ? { cardId: card.id, kind } : null)}
                          onResolve={onResolve}
                          onSnooze={onSnooze}
                          onUnsnooze={onUnsnooze}
                          onUiStateChange={onUiStateChange}
                          onOpenCard={onOpenCard}
                        />
                      );
                    })}
                  </div>
                )}

                <div>
                  <button
                    type="button"
                    onClick={handleToggleCollapse}
                    className="fleet-press inline-flex items-center gap-1.5 rounded-lg px-1.5 py-1 text-[13px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                  >
                    {listMode === "collapsed" || hiddenCount > 0 ? (
                      <ChevronDown aria-hidden className="h-4 w-4" />
                    ) : (
                      <ChevronUp aria-hidden className="h-4 w-4" />
                    )}
                    <span>
                      {listMode === "collapsed"
                        ? `Show ${list.length} ${list.length === 1 ? "card" : "cards"}`
                        : hiddenCount > 0
                          ? `Show ${hiddenCount} more`
                          : "Show less"}
                    </span>
                  </button>
                </div>
              </>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
