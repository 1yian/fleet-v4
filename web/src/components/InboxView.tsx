import { useContext, useEffect, useId, useRef, useState, type ComponentProps, type ReactNode } from "react";
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Eye,
  ListChecks,
  MessageCircle,
  Moon,
  MoreVertical,
  Paperclip,
  RefreshCw,
  RotateCcw,
  X,
} from "lucide-react";
import { quickResolveAction } from "../../../src/board/quickResolve.ts";
import { useComposerDraft } from "../composerDrafts.ts";
import { DeferringCards } from "../deferralLock.ts";
import type { Card, InboxRowIcon } from "../types.ts";
import { DecisionCardSurface, SNOOZE_PRESETS } from "./DecisionCardSurface.tsx";
import { SegmentedControl, SidebarOpenButton, usePresence } from "./ui.tsx";

const ROW_ICON_GLYPHS: Record<InboxRowIcon, typeof Check> = {
  approve: Check,
  reply: MessageCircle,
  view: Eye,
  task: ListChecks,
};

function formatUpdatedAgo(updatedAt: number, now: number): string {
  const mins = Math.max(0, Math.floor((now - updatedAt) / 60_000));
  if (mins === 0) return "Updated just now";
  if (mins === 1) return "Updated 1 minute ago";
  if (mins < 60) return `Updated ${mins} minutes ago`;
  const hrs = Math.floor(mins / 60);
  return hrs === 1 ? "Updated 1 hour ago" : `Updated ${hrs} hours ago`;
}

type InboxActions = Required<Pick<ComponentProps<typeof DecisionCardSurface>,
  "onResolve" | "onSnooze" | "onUnsnooze" | "onUiStateChange" | "onOpenCard"
>>;
type Popover = "snooze" | "menu";
const promptKey = (card: Card) => card.cardUi?.promptId ?? card.id;

function TitleWithDot({ title, showDot }: { title: string; showDot: boolean }) {
  if (!showDot) return <>{title}</>;
  const chars = Array.from(title);
  const tail = chars.pop() ?? "";
  return (
    <>
      {chars.join("")}
      <span className="whitespace-nowrap">
        {tail}
        <span aria-hidden="true" className="ml-2 inline-block h-[7px] w-[7px] rounded-full bg-[var(--inbox-accent)] align-middle -translate-y-[1px]" />
      </span>
    </>
  );
}

function InboxRow({ card, snoozedTab, visible, first, last, isExpanded, openPopover, onToggleExpand, onTogglePopover, actions }: {
  card: Card;
  snoozedTab: boolean;
  visible: boolean;
  first: boolean;
  last: boolean;
  isExpanded: boolean;
  openPopover: Popover | null;
  onToggleExpand: () => void;
  onTogglePopover: (kind: Popover | null) => void;
  actions: InboxActions;
}) {
  const { onResolve, onSnooze, onUnsnooze, onOpenCard } = actions;
  const headingId = useId();
  const deferring = useContext(DeferringCards).has(card.id);
  const [busy, setBusy] = useState(false), [actionError, setActionError] = useState<string | null>(null), [mounted, setMounted] = useState(false), [feedbackPending, setFeedbackPending] = useState(false);
  const actionsRef = useRef<HTMLDivElement>(null), snoozeTriggerRef = useRef<HTMLButtonElement>(null), menuTriggerRef = useRef<HTMLButtonElement>(null);
  const snoozePresence = usePresence(openPopover === "snooze", 150);
  const menuPresence = usePresence(openPopover === "menu", 150);

  useEffect(() => {
    if (!openPopover) return;
    const onPointerDown = (e: PointerEvent) => {
      if (actionsRef.current && !actionsRef.current.contains(e.target as Node)) onTogglePopover(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (actionsRef.current?.contains(document.activeElement)) (openPopover === "snooze" && snoozeTriggerRef.current ? snoozeTriggerRef.current : menuTriggerRef.current)?.focus();
      onTogglePopover(null);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [openPopover, onTogglePopover]);

  useEffect(() => {
    if (isExpanded) setMounted(true);
  }, [isExpanded]);

  const { draft } = useComposerDraft(`card:${card.id}`);
  const hasDraft = !!draft.text.trim() || !!draft.files?.length || !!draft.uploading;
  const eligibleAction = quickResolveAction(card.cardUi);
  const quickAction = snoozedTab || hasDraft || feedbackPending ? null : eligibleAction;
  const icon = snoozedTab || quickAction !== eligibleAction ? undefined : card.cardUi?.rowIcon;
  const Glyph = icon && ROW_ICON_GLYPHS[icon];
  const steps = card.cardUi?.todo?.steps;
  const summary = card.cardUi?.summary?.trim() || (steps?.length ? steps.join(" ") : card.body.trim());
  const chipCount = card.attachments.length + (card.prUrl ? 1 : 0) + (card.cardUi?.todo?.secretLink ? 1 : 0);

  const run = async (action: () => Promise<void>, failure: string) => {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    try {
      await action();
    } catch (err) {
      setActionError(err instanceof Error && err.message ? err.message : failure);
    } finally {
      setBusy(false);
    }
  };

  const runQuickAction = (actionId: string) =>
    run(() => onResolve(card.id, { promptId: card.cardUi?.promptId, actionId, mode: "resolve" }), "Could not complete that action. Try again.");

  const runSnooze = (durationMs: number | null, reason: string) => {
    onTogglePopover(null);
    return run(() => onSnooze(card.id, durationMs, reason), "Could not snooze that card. Try again.");
  };

  const runUnsnooze = () => {
    onTogglePopover(null);
    return run(() => onUnsnooze(card.id), "Could not bring that card back. Try again.");
  };

  const toggleRow = () => {
    onTogglePopover(null);
    onToggleExpand();
  };

  const trigger = (kind: Popover, label: string, Icon: typeof Moon) => {
    const snooze = kind === "snooze", bringBack = snooze && snoozedTab;
    const open = openPopover === kind;
    return (
      <button
        ref={snooze ? snoozeTriggerRef : menuTriggerRef}
        type="button"
        disabled={busy || (snooze && deferring)}
        title={label}
        aria-label={label}
        aria-expanded={bringBack ? undefined : open}
        onClick={() => bringBack ? void runUnsnooze() : onTogglePopover(open ? null : kind)}
        className={`fleet-press inline-grid size-[38px] sm:size-8 place-items-center rounded-full text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50 cursor-pointer ${open ? "bg-[var(--bg-hover)] text-[var(--text-primary)]" : ""}`}
      >
        <Icon aria-hidden className="h-4 w-4" />
        {snooze && <span className="sr-only">{label}</span>}
      </button>
    );
  };

  const itemClass = "fleet-press w-full rounded-lg px-2.5 py-2 text-left text-[13.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer";
  const popover = (kind: Popover, content: () => ReactNode) => {
    const presence = kind === "snooze" ? snoozePresence : menuPresence;
    return presence.mounted && (
      <div
        data-state={presence.state}
        inert={openPopover !== kind}
        className={`fleet-popover absolute right-0 top-10 z-30 ${kind === "snooze" ? "w-56" : "w-52"} rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5`}
        style={{ boxShadow: "var(--shadow-popover)" }}
      >
        {content()}
      </div>
    );
  };

  return (
    <article
      aria-labelledby={headingId}
      data-inbox-row={card.id}
      data-expanded={isExpanded ? "true" : "false"}
      hidden={!visible}
      className={`relative px-4 py-4 sm:px-5 sm:py-[18px] transition-colors ${first ? "rounded-t-[15px]" : "border-t border-[var(--inbox-divider)]"} ${last ? "rounded-b-[15px]" : ""} ${isExpanded ? "bg-[var(--inbox-row-hover)]/75" : "hover:bg-[var(--inbox-row-hover)]"}`}
    >
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 sm:gap-5">
        <div
          role="button"
          tabIndex={0}
          aria-expanded={isExpanded}
          onClick={toggleRow}
          onKeyDown={(e) => {
            if (e.key !== "Enter" && e.key !== " ") return;
            e.preventDefault();
            toggleRow();
          }}
          className="min-w-0 flex-1 text-left cursor-pointer rounded-md focus-visible:outline-2 focus-visible:outline-[var(--brand)] focus-visible:outline-offset-2"
        >
          <h3 id={headingId} className="m-0 text-[14.5px] sm:text-[15px] font-semibold leading-[1.38] tracking-[-0.01em] text-[var(--text-primary)] [overflow-wrap:anywhere]">
            <TitleWithDot title={card.title} showDot={!snoozedTab} />
          </h3>
          {!isExpanded && summary && (
            <p className="mt-1 mb-0 text-[13.5px] leading-[1.48] text-[var(--text-secondary)] line-clamp-3 [overflow-wrap:anywhere]">{summary}</p>
          )}
          {!isExpanded && chipCount > 0 && (
            <div className="mt-1.5">
              <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border-hairline)] bg-[var(--inbox-chip-bg)] px-1.5 py-[1px] text-[11px] font-medium text-[var(--text-muted)] tabular-nums">
                <Paperclip aria-hidden className="h-2.5 w-2.5 shrink-0" />
                {chipCount}
              </span>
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
                  if (quickAction) void runQuickAction(quickAction.id);
                  else onToggleExpand();
                }}
                className="fleet-press inline-flex min-h-[38px] sm:min-h-0 min-w-[104px] sm:min-w-[118px] max-w-[190px] items-center justify-center gap-1.5 rounded-full border border-[var(--inbox-pill-border)] bg-[var(--inbox-pill-bg)] px-3.5 py-1.5 text-[13px] font-semibold leading-snug text-[var(--inbox-pill-fg)] hover:bg-[var(--inbox-pill-hover)] disabled:opacity-50 cursor-pointer"
              >
                {Glyph && <Glyph aria-hidden data-row-icon={icon} className="h-3.5 w-3.5 shrink-0" strokeWidth={icon === "approve" ? 2.4 : 2} />}
                <span className="truncate">{quickAction ? quickAction.label : "Open"}</span>
              </button>

              <div className="inline-flex items-center gap-0.5">
                {trigger("snooze", snoozedTab ? "Bring back now" : "Not now", snoozedTab ? RotateCcw : Moon)}
                {trigger("menu", "More actions", MoreVertical)}
              </div>

              {popover("snooze", () => <>
                <div className="px-2.5 py-1.5 text-[11.5px] text-[var(--text-muted)]">Deferral only - keeps card held, wakes no agent</div>
                {SNOOZE_PRESETS.map((p) => (
                  <button key={p.label} type="button" disabled={deferring} className={itemClass} onClick={() => void runSnooze(p.durationMs(), p.reason)}>
                    {p.label}
                  </button>
                ))}
              </>)}

              {popover("menu", () => <>
                <button type="button" className={itemClass} onClick={() => { onTogglePopover(null); onOpenCard(card.id); }}>
                  Details
                </button>
                <button type="button" className={itemClass} disabled={busy || deferring} onClick={() => {
                  if (snoozedTab) return void runUnsnooze();
                  snoozeTriggerRef.current?.focus();
                  onTogglePopover("snooze");
                }}>
                  {snoozedTab ? "Bring back now" : "Snooze"}
                </button>
              </>)}
            </>
          )}
        </div>
      </div>

      {actionError && <p role="alert" className="mt-2 mb-0 text-[12.5px] text-[var(--danger)]">{actionError}</p>}

      {(isExpanded || mounted) && (
        <div hidden={!isExpanded}>
          <DecisionCardSurface
            embedded
            hidden={!isExpanded}
            onFeedbackPendingChange={setFeedbackPending}
            card={card}
            {...actions}
            deferBusy={busy}
            onSnooze={(_cardId, durationMs, reason) => runSnooze(durationMs, reason)}
            onUnsnooze={runUnsnooze}
          />
        </div>
      )}
    </article>
  );
}

export function InboxView({ inbox, snoozed, updatedAt, refreshFailed, onRefresh, ...actions }: InboxActions & {
  inbox: Card[];
  snoozed: Card[];
  updatedAt: number;
  refreshFailed: boolean;
  onRefresh: () => Promise<void>;
}) {
  const [tab, setTab] = useState<"active" | "snoozed">("active");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [openPopover, setOpenPopover] = useState<{ cardId: string; promptKey: string; kind: Popover } | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [now, setNow] = useState<number>(Date.now);
  const [refreshing, setRefreshing] = useState(false);

  const list = tab === "active" ? inbox : snoozed;
  useEffect(() => {
    if (expandedId && !list.some((c) => c.id === expandedId)) setExpandedId(null);
    if (openPopover && (collapsed || !list.some((c) => c.id === openPopover.cardId && promptKey(c) === openPopover.promptKey))) {
      setOpenPopover(null);
    }
  }, [list, expandedId, collapsed, openPopover]);

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const switchTab = (next: "active" | "snoozed") => {
    setTab(next);
    setExpandedId(null);
    setOpenPopover(null);
    setCollapsed(false);
  };

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await onRefresh();
      setNow(Date.now());
    } finally {
      setRefreshing(false);
    }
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
              {inbox.length === 0 ? "You're all caught up" : (
                <>You have{" "}<span className="text-[var(--inbox-accent)]">{inbox.length} {inbox.length === 1 ? "card" : "cards"}</span></>
              )}
              {snoozed.length > 0 && (
                <>{inbox.length ? <>{" "}and </> : ", with "}<span className="text-[var(--inbox-accent)]">{snoozed.length} snoozed</span></>
              )}
              {inbox.length === 0 ? "." : (
                <><br className="hidden sm:inline" /><span className="sm:hidden"> </span>to catch up on.</>
              )}
            </h2>

            <button
              type="button"
              disabled={refreshing}
              onClick={() => void handleRefresh()}
              className={`fleet-press self-start sm:self-auto inline-flex shrink-0 items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[12px] font-medium cursor-pointer ${refreshFailed ? "border-[var(--danger)]/40 bg-[var(--danger-soft)] text-[var(--danger)]" : "border-[var(--border-hairline)] bg-[var(--inbox-refresh-bg)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:border-[var(--border-subtle)]"}`}
            >
              <span>{refreshFailed ? "Refresh failed - retry" : formatUpdatedAgo(updatedAt, now)}</span>
              <RefreshCw aria-hidden className={`h-3 w-3 shrink-0 ${refreshing ? "animate-spin" : ""}`} />
            </button>
          </div>

          <section className="space-y-3">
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

            {list.length === 0 && (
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
            )}

            <div
              hidden={collapsed || list.length === 0}
              className="rounded-2xl border border-[var(--inbox-list-border)] bg-[var(--inbox-row-bg)] overflow-visible"
            >
              {[...inbox, ...snoozed].map((card, index) => {
                const key = promptKey(card);
                const deferred = index >= inbox.length;
                const visible = deferred === (tab === "snoozed") && !collapsed;
                const rowPopover = visible && openPopover?.cardId === card.id && openPopover.promptKey === key ? openPopover.kind : null;
                return (
                  <InboxRow
                    key={key}
                    card={card}
                    snoozedTab={deferred}
                    visible={visible}
                    first={list[0]?.id === card.id}
                    last={list[list.length - 1]?.id === card.id}
                    isExpanded={visible && expandedId === card.id}
                    openPopover={rowPopover}
                    onToggleExpand={() => setExpandedId((prev) => (prev === card.id ? null : card.id))}
                    onTogglePopover={(kind) => setOpenPopover(kind ? { cardId: card.id, promptKey: key, kind } : null)}
                    actions={actions}
                  />
                );
              })}
            </div>

            {list.length > 0 && (
              <div>
                <button
                  type="button"
                  onClick={() => setCollapsed((v) => !v)}
                  className="fleet-press inline-flex items-center gap-1.5 rounded-lg px-1.5 py-1 text-[13px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                >
                  {collapsed ? (
                    <ChevronDown aria-hidden className="h-4 w-4" />
                  ) : (
                    <ChevronUp aria-hidden className="h-4 w-4" />
                  )}
                  <span>
                    {collapsed
                      ? `Show ${list.length} ${list.length === 1 ? "card" : "cards"}`
                      : "Show less"}
                  </span>
                </button>
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
