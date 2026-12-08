import { createContext, memo, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { Check, ChevronRight, Hourglass, Layers, MessageSquare, Pencil, X } from "lucide-react";
import type { Card, HostConfig, Initiative, LaneConfig, RepoConfig } from "../types.ts";
import { isClosed, navigationTree, type NavNode } from "../navigationTree.ts";
import { CARD_STATUS_LABELS } from "../cardStatus.ts";
import { CardStatusGlyph } from "./CardStatusGlyph.tsx";
import type { NavView } from "./Sidebar.tsx";
import { Collapsible } from "./ui.tsx";

const STORAGE_KEY = "fleet-navigation-v1";
const CLOSED_PAGE_SIZE = 10;
export function useNavigationPrefs() {
  const [prefs, setPrefs] = useState<Record<string, boolean>>(() => {
    try {
      const stored: Record<string, boolean> = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") ?? {};
      // Keep open-tree preferences, but discard the old per-project history toggles.
      return Object.fromEntries(Object.entries(stored).filter(([key]) => !key.startsWith("project:") || !key.endsWith("]:closed")));
    } catch { return {}; }
  });
  useEffect(() => {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs)); } catch {}
  }, [prefs]);
  const save = useCallback((key: string, value: boolean) => setPrefs((prev) => ({ ...prev, [key]: value })), []);
  return { prefs, save };
}

const Now = createContext(0);

function RunningClock({ active, children }: { active: boolean; children: ReactNode }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    const tick = () => setNow(Date.now());
    tick();
    const timer = window.setInterval(tick, 1_000);
    return () => window.clearInterval(timer);
  }, [active]);
  return <Now.Provider value={now}>{children}</Now.Provider>;
}

function formatElapsed(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1_000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function TimeLeft({ until }: { until: number }) {
  return <>{formatElapsed(until - useContext(Now))} left</>;
}

function RunningElapsed({ since }: { since: number }) {
  return <span className="ml-auto shrink-0 tabular-nums"><span className="sr-only">Running for </span>{formatElapsed(useContext(Now) - since)}</span>;
}

function isExpanded(n: NavNode, prefs: Record<string, boolean>) {
  if (n.closedSection) return prefs[n.key] === true;
  return (prefs[n.key] ?? (n.initiative ? prefs[`initiative:${n.initiative.id}`] : undefined)) !== false;
}

function RelatedBadge({ needs, onSelect }: { needs: NonNullable<NavNode["prerequisites"]>; onSelect: (v: NavView) => void }) {
  const blocked = needs.some((need) => need.problem);
  return (
    <div className={`mb-1.5 ml-6 mr-2 flex w-fit max-w-[calc(100%-2rem)] flex-wrap items-center gap-x-1 rounded px-1.5 py-0.5 text-[11px] leading-tight font-normal ${blocked ? "bg-[color-mix(in_srgb,var(--danger)_9%,transparent)] text-[var(--danger)]" : "bg-[var(--bg-elevated)] text-[var(--text-muted)]"}`}>
      <Hourglass size={11} className="shrink-0" aria-hidden />
      <span>{blocked ? "Blocked by" : "After"}</span>
      {needs.map(({ id, title, exists, problem }, index) => {
        const label = `${title}${problem ? ` (${problem})` : exists ? "" : " (not on board)"}`;
        return (
          <span key={id} className="whitespace-nowrap" title={label}>
            {exists ? <button type="button" aria-label={`Open prerequisite ${id}: ${label}`} onClick={() => onSelect({ kind: "card", cardId: id })} className="cursor-pointer underline decoration-current/40 underline-offset-2 hover:decoration-current focus-visible:decoration-current">{id}</button> : id}
            {index < needs.length - 1 ? "," : ""}
          </span>
        );
      })}
    </div>
  );
}

export const MateTree = memo(function MateTree({
  triggers, lanes, cards, repos, hosts, localHostId, initiatives, view, onSelect, onRenameInitiative, onDeleteInitiative, prefs, save,
}: {
  lanes: LaneConfig[];
  triggers:import("../types.ts").Trigger[];
  cards: Card[];
  repos: RepoConfig[];
  hosts: HostConfig[];
  localHostId: string;
  initiatives: Initiative[];
  prefs: Record<string, boolean>;
  save: (key: string, value: boolean) => void;
  view: NavView;
  onSelect: (v: NavView) => void;
  onRenameInitiative?: (id: string, title: string) => Promise<void>;
  onDeleteInitiative?: (id: string) => Promise<void>;
}) {
  const [editingInitKey, setEditingInitKey] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [hoveredCard, setHoveredCard] = useState<string | null>(null);
  const [focusedCard, setFocusedCard] = useState<string | null>(null);
  const [closedLimit, setClosedLimit] = useState(CLOSED_PAGE_SIZE);
  const root = useMemo(() => navigationTree(lanes, cards, initiatives, repos), [lanes, cards, initiatives, repos]);
  const shownChildren = useCallback((n: NavNode) => n.closedSection
    ? n.children.slice(0, closedLimit)
    : n.children, [closedLimit]);
  const projectHosts = useMemo(() => new Map(repos.map(({ id, hostId }) => [id, hostId || localHostId])), [repos, localHostId]);
  const hostLabels = useMemo(() => new Map(hosts.map(({ id, label }) => [id, label])), [hosts]);
  const clockActive = useMemo(() => cards.some((card) => card.state === "running" || card.wait), [cards]);
  const visibleCards = useMemo(() => {
    const visible = new Map<string, NavNode>();
    const visit = (n: NavNode) => {
      if (n.card) visible.set(n.card.id, n);
      else if (isExpanded(n, prefs)) shownChildren(n).forEach(visit);
    };
    visit(root);
    return visible;
  }, [root, prefs, shownChildren]);
  const spotlight = (hoveredCard && visibleCards.has(hoveredCard) ? hoveredCard : focusedCard);
  const related = new Set<string>();
  if (spotlight && visibleCards.has(spotlight)) {
    for (const need of visibleCards.get(spotlight)?.prerequisites ?? []) if (visibleCards.has(need.id)) related.add(need.id);
    for (const [id, n] of visibleCards) if (n.prerequisites?.some((need) => need.id === spotlight)) related.add(id);
    related.delete(spotlight);
  }

  const renderChildren = (n: NavNode, expanded: boolean) => {
    const children = shownChildren(n);
    if (!children.length) return null;
    return (
      <Collapsible open={expanded}>
        <ul inert={!expanded} className="ml-2 pl-1 border-l border-[var(--border-hairline)] space-y-0.5 pt-0.5">
          {children.map(row)}
          {children.length < n.children.length && (
            <li>
              <button type="button" onClick={() => setClosedLimit((prev) => prev + CLOSED_PAGE_SIZE)}
                className="w-full rounded-lg px-2 py-1.5 text-left text-[12px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)] cursor-pointer">
                Show older…
              </button>
            </li>
          )}
        </ul>
      </Collapsible>
    );
  };

  const toggleBtn = (n: NavNode, expanded: boolean, prefix = "") => (
    <button
      type="button"
      aria-expanded={expanded}
      aria-label={`${expanded ? "Collapse" : "Expand"} ${prefix}${n.title}`}
      onClick={() => save(n.key, !expanded)}
      className="p-1 shrink-0 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
    >
      <ChevronRight size={14} className={`transition-transform duration-200 ease-[var(--ease-enter)] ${expanded ? "rotate-90" : ""}`} />
    </button>
  );

  const hostLabel = (id: string) => hostLabels.get(id) ?? (id || "local");

  function row(n: NavNode): ReactNode {
    const { card, lane, project, initiative } = n;
    const expanded = isExpanded(n, prefs);

    if (n.closedSection) {
      return (
        <li key={n.key}>
          <button type="button" aria-expanded={expanded} onClick={() => save(n.key, !expanded)}
            className="flex w-full items-center gap-1.5 rounded-lg px-1 py-1.5 text-left text-[12.5px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)] cursor-pointer">
            <ChevronRight size={14} aria-hidden className={`shrink-0 transition-transform duration-200 ${expanded ? "rotate-90" : ""}`} />
            <span>Closed · {n.closedCount}</span>
          </button>
          {renderChildren(n, expanded)}
        </li>
      );
    }

    if (card) {
      const closed = isClosed(card);
      const active = view.kind === "card" && view.cardId === card.id;
      const status = n.status!;
      const needs = n.prerequisites ?? [];
      const pending = needs.filter((need) => !need.satisfied);
      const blocked = pending.filter((need) => need.problem);
      const waiting = card.wait ? `waiting: ${card.wait.reason}` : pending.length && card.state === "waiting"
        ? `${blocked.length ? "Blocked by" : "Starts after"} ${(blocked.length ? blocked : pending).map((need) => need.title).join(", ")}` : null;
      const badgeNeeds = n.railFrom ? needs.filter((need) => need.satisfied) : needs;
      const location = card.host && card.host !== (card.project ? projectHosts.get(card.project) : undefined) ? hostLabel(card.host) : null;
      const runningSince = status === "running" ? card.runningSince : null;
      const highlighted = related.has(card.id);
      const dimmed = related.size > 0 && !highlighted && card.id !== spotlight;
      return (
        <li
          key={n.key}
          data-card-id={card.id}
          onMouseEnter={() => setHoveredCard(card.id)}
          onMouseLeave={() => setHoveredCard(null)}
          onFocus={() => setFocusedCard(card.id)}
          onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setFocusedCard(null); }}
          className={`relative flex flex-col rounded-lg hover:bg-[var(--bg-hover)] ${active ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]" : closed ? "text-[var(--text-muted)] hover:text-[var(--text-secondary)]" : "text-[var(--text-secondary)]"} ${highlighted ? "bg-[var(--bg-hover)] ring-1 ring-inset ring-[var(--border-strong)]" : ""} ${dimmed ? "opacity-50" : ""}`}
        >
          {n.railFrom && <span aria-hidden data-dependency-rail="from" className="pointer-events-none absolute left-[10.5px] top-0 h-[9px] w-px bg-[var(--border-strong)]" />}
          {n.railTo && <span aria-hidden data-dependency-rail="to" className="pointer-events-none absolute left-[10.5px] top-[21px] -bottom-0.5 w-px bg-[var(--border-strong)]" />}
          <button
            type="button"
            aria-current={active ? "page" : undefined}
            onClick={() => onSelect({ kind: "card", cardId: card.id })}
            title={[card.id, n.title, CARD_STATUS_LABELS[status], n.closedProjectLabel, location, waiting ?? (card.needs.length ? `needs ${card.needs.join(", ")}` : null)].filter(Boolean).join(" · ")}
            className="flex min-w-0 items-start gap-1.5 py-1.5 pl-1 pr-2 text-left text-[13.5px] cursor-pointer rounded-lg"
          >
            <CardStatusGlyph status={status} className="mt-0.5" />
            <span className="min-w-0 flex-1">
              <span className="line-clamp-2 leading-snug [overflow-wrap:anywhere]">{n.title}</span>
              {(closed || waiting || location || runningSince != null) && (
                <span className="mt-0.5 flex items-center gap-1.5 text-[11px] leading-tight font-normal text-[var(--text-muted)]">
                  {closed && <span className="truncate">{n.closedProjectLabel}</span>}
                  {waiting && <span className="truncate">{waiting}{card.wait && <> · <TimeLeft until={card.wait.until} /></>}</span>}
                  {location && <span className="truncate">{location}</span>}
                  {runningSince != null && <RunningElapsed since={runningSince} />}
                </span>
              )}
            </span>
          </button>
        {triggers.filter(t => t.state === 'active' && !t.fires && t.spec.link.includes(card.id)).map(t=><button key={t.id} className="ml-8 block text-xs text-[var(--text-muted)]" onClick={()=>onSelect({kind:'trigger',id:t.id,owner:t.owner})}>Waiting on trigger {t.id}</button>)}
          {!!badgeNeeds.length && <RelatedBadge needs={badgeNeeds} onSelect={onSelect} />}
        </li>
      );
    }

    if (initiative) {
      const isEditing = editingInitKey === n.key;
      return (
        <li key={n.key}>
          <div className="group flex items-center rounded-lg hover:bg-[var(--bg-hover)] transition-colors duration-150 text-[var(--text-secondary)]">
            {toggleBtn(n, expanded, "initiative ")}
            {isEditing ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const trimmed = editTitle.trim();
                  setEditingInitKey(null);
                  if (trimmed && onRenameInitiative) void onRenameInitiative(initiative.id, trimmed);
                }}
                className="flex flex-1 min-w-0 items-center gap-1 py-1 pr-1.5"
              >
                <input
                  value={editTitle}
                  onChange={(e) => setEditTitle(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Escape") setEditingInitKey(null); }}
                  autoFocus
                  className="w-full min-w-0 rounded border border-[var(--border-strong)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[12.5px] text-[var(--text-primary)] focus:outline-none"
                />
                <button type="submit" aria-label="Save initiative name" className="p-1 text-[var(--ok)] hover:bg-[var(--bg-active)] rounded cursor-pointer"><Check size={13} /></button>
              </form>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => save(n.key, !expanded)}
                  title={initiative.summary ? `${initiative.title} - ${initiative.summary}` : initiative.title}
                  className="fleet-press flex flex-1 min-w-0 items-center gap-2 py-1.5 pr-1.5 text-left text-[13px] cursor-pointer"
                >
                  <span className="truncate font-medium text-[var(--text-primary)]/90">{n.title}</span>
                  <span title={`${n.cardCount} cards in initiative`} className="ml-auto px-1.5 py-0.5 rounded-md bg-[var(--bg-elevated)] text-[11px] font-mono tabular-nums text-[var(--text-muted)] group-hover:hidden">
                    {n.cardCount}
                  </span>
                </button>
                <div className="hidden group-hover:flex items-center pr-1.5 gap-0.5">
                  {onRenameInitiative && (
                    <button type="button" title="Rename initiative" aria-label={`Rename ${n.title}`} onClick={() => { setEditTitle(initiative.title); setEditingInitKey(n.key); }} className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-active)] cursor-pointer">
                      <Pencil size={12} />
                    </button>
                  )}
                  {onDeleteInitiative && (
                    <button type="button" title="Ungroup cards (keeps all cards)" aria-label={`Ungroup ${n.title}`} onClick={() => void onDeleteInitiative(initiative.id)} className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--danger)] hover:bg-[var(--bg-active)] cursor-pointer">
                      <X size={12} />
                    </button>
                  )}
                </div>
              </>
            )}
          </div>
          {renderChildren(n, expanded)}
        </li>
      );
    }

    const target: NavView | null = project ? (project.id === null ? null : { kind: "project", projectId: project.id, mateId: project.mateId })
      : lane ? { kind: "lane", laneId: lane.id } : { kind: "chat", mateId: "firstmate" };
    const active = project ? view.kind === "project" && view.projectId === project.id && view.mateId === project.mateId
      : (view.kind === "chat" && view.mateId === (lane?.id ?? "firstmate")) || (view.kind === "lane" && view.laneId === lane?.id);
    const status = n.status;
    const statusTip = status ? `Most urgent card: ${CARD_STATUS_LABELS[status]}` : null;
    const EmptyBranchIcon = lane ? Layers : MessageSquare;
    const machine = project?.id != null ? (project.hostId !== undefined ? hostLabel(project.hostId || localHostId) : "Not configured") : null;
    const countTip = n.closedCount ? `${n.cardCount - n.closedCount} active · ${n.closedCount} closed` : `${n.cardCount} active cards`;
    const owner = lane?.id ?? 'firstmate';
    const watches = project ? [] : triggers.filter(t => t.owner === owner);
    const closed = watches.filter(t => t.state === 'fired' || t.state === 'expired');
    const renderTrigger = (t: (typeof watches)[number]) => <button key={t.id} className="block w-full py-1 text-left hover:text-[var(--text-primary)]" onClick={()=>onSelect({kind:'trigger',id:t.id,owner})}>
            ◷ {t.spec.note}<small className="block pl-3">{t.state==='active'?(t.spec.when.startsWith('event:')?'Listening':'Next '+new Date(t.next).toLocaleTimeString()):t.state}{t.last?' · Last '+new Date(t.last).toLocaleTimeString():''}{t.expires?' · '+Math.max(0,Math.ceil((t.expires-Date.now())/60000))+'m left':''}</small>
          </button>;

    return (
      <li key={n.key}>
        <div className={`flex items-center rounded-lg hover:bg-[var(--bg-hover)] transition-colors duration-150 ${active ? "bg-[var(--bg-active)] text-[var(--text-primary)] font-medium" : "text-[var(--text-secondary)]"}`}>
          {target && (n.children.length || !project ? toggleBtn(n, expanded, project ? "project " : "") : <span className="w-[22px] shrink-0" />)}
          <button
            type="button"
            onClick={() => target ? onSelect(target) : save(n.key, !expanded)}
            aria-current={active ? "page" : undefined}
            aria-expanded={target ? undefined : expanded}
            title={[n.title, statusTip, machine].filter(Boolean).join(" · ")}
            className={`fleet-press flex flex-1 min-w-0 items-center gap-1.5 pr-2 text-left text-[13.5px] cursor-pointer ${project ? "py-1" : "py-2"}`}
          >
            {!target && <ChevronRight size={14} aria-hidden className={`ml-1 mr-0.5 shrink-0 text-[var(--text-muted)] transition-transform duration-200 ${expanded ? "rotate-90" : ""}`} />}
            {status ? <CardStatusGlyph status={status} rollup />
              : <EmptyBranchIcon size={14} aria-hidden className="shrink-0 text-[var(--text-secondary)]" />}
            <span className={`truncate ${machine ? "shrink-0 max-w-[65%]" : ""}`}>{n.title}</span>
            {machine && <span className="truncate font-normal text-[11px] text-[var(--text-muted)]">{machine}</span>}
            <span title={countTip} className="ml-auto shrink-0 px-1.5 py-0.5 rounded-md bg-[var(--bg-elevated)] text-[11px] font-mono tabular-nums text-[var(--text-muted)]">{n.cardCount}</span>
          </button>
        </div>
        {!project && expanded && <div className="ml-7 text-xs text-[var(--text-muted)]">
          {watches.filter(t => t.state !== 'fired' && t.state !== 'expired').map(renderTrigger)}
          {closed.length > 0 && <details><summary>Closed triggers · {closed.length}</summary>{closed.map(renderTrigger)}</details>}
          <button className="py-1" onClick={()=>onSelect({kind:'trigger',id:'new',owner})}>+ New trigger</button>
        </div>}
        {renderChildren(n, expanded)}
      </li>
    );
  }

  return (
    <nav aria-label="Mate, project, initiative, and card hierarchy">
      <RunningClock active={clockActive}><ul className="space-y-0.5">{row(root)}</ul></RunningClock>
    </nav>
  );
});
