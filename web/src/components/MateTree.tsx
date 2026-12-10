import { createContext, memo, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { Check, Hourglass, Pencil, X } from "lucide-react";
import type { Card, HostConfig, Initiative, LaneConfig, RepoConfig } from "../types.ts";
import { isClosed, navigationTree, type NavNode } from "../navigationTree.ts";
import { CARD_STATUS_LABELS } from "../cardStatus.ts";
import { CardStatusGlyph, WatchLabel } from "./CardStatusGlyph.tsx";
import type { NavView } from "./Sidebar.tsx";
import { Chevron, Collapsible } from "./ui.tsx";

const STORAGE_KEY = "fleet-navigation-v1", SHOW_CLOSED_KEY = "show-closed-cards", CLOSED_PAGE_SIZE = 10;

export function useNavigationPrefs() {
  const [prefs, setPrefs] = useState<Record<string, boolean>>(() => {
    try {
      const stored: Record<string, boolean> = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") ?? {};
      return Object.fromEntries(Object.entries(stored).filter(([k]) => k !== "closed" && !(k.startsWith("project:") && k.endsWith("]:closed"))));
    } catch { return {}; }
  });
  useEffect(() => { try { localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs)); } catch {} }, [prefs]);
  const save = useCallback((key: string, value: boolean) => setPrefs((p) => ({ ...p, [key]: value })), []);
  const setShowClosed = useCallback((value: boolean) => save(SHOW_CLOSED_KEY, value), [save]);
  return { prefs, save, showClosed: prefs[SHOW_CLOSED_KEY] === true, setShowClosed };
}

const Now = createContext(0);
function RunningClock({ active, children }: { active: boolean; children: ReactNode }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => { if (!active) return; setNow(Date.now()); const t = window.setInterval(() => setNow(Date.now()), 1_000); return () => window.clearInterval(t); }, [active]);
  return <Now.Provider value={now}>{children}</Now.Provider>;
}

const formatElapsed = (ms: number) => { const s = Math.max(0, Math.floor(ms / 1_000)); if (s < 60) return `${s}s`; const m = Math.floor(s / 60); return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`; };
const CardTime = ({ since, tooltip }: { since: number; tooltip: string }) => {
  const label = formatElapsed(useContext(Now) - since);
  return <span title={`${tooltip} · Running for ${label}`} className="shrink-0 whitespace-nowrap text-[11px] font-normal tabular-nums text-[var(--text-muted)]"><span className="sr-only">Running for </span>{label}</span>;
};
const isExpanded = (n: NavNode, prefs: Record<string, boolean>) => (prefs[n.key] ?? (n.initiative ? prefs[`initiative:${n.initiative.id}`] : undefined)) !== false;

function RelatedBadge({ needs, onSelect }: { needs: NonNullable<NavNode["prerequisites"]>; onSelect: (v: NavView) => void }) {
  const blocked = needs.some((n) => n.problem);
  return (
    <div className={`mb-1.5 ml-6 mr-2 flex w-fit max-w-[calc(100%-2rem)] flex-wrap items-center gap-x-1 rounded px-1.5 py-0.5 text-[11px] leading-tight font-normal ${blocked ? "bg-[color-mix(in_srgb,var(--danger)_9%,transparent)] text-[var(--danger)]" : "bg-[var(--bg-elevated)] text-[var(--text-muted)]"}`}>
      <Hourglass size={11} className="shrink-0" aria-hidden /><span>{blocked ? "Blocked by" : "After"}</span>
      {needs.map(({ id, title, exists, problem }, i) => {
        const label = `${title}${problem ? ` (${problem})` : exists ? "" : " (not on board)"}`;
        return <span key={id} className="whitespace-nowrap" title={label}>{exists ? <button type="button" aria-label={`Open prerequisite ${id}: ${label}`} onClick={() => onSelect({ kind: "card", cardId: id })} className="cursor-pointer underline decoration-current/40 underline-offset-2 hover:decoration-current focus-visible:decoration-current">{id}</button> : id}{i < needs.length - 1 ? "," : ""}</span>;
      })}
    </div>
  );
}

const DEPENDENCY_STEP = 16, DOT_RADIUS = 7, ROW_PADDING_TOP = 6, DOT_MARGIN_TOP = 2;
const dotInset = (depth: number) => 4 + depth * DEPENDENCY_STEP;
const dotX = (depth: number) => dotInset(depth) + DOT_RADIUS;
const dotY = ROW_PADDING_TOP + DOT_MARGIN_TOP + DOT_RADIUS;

function DependencyRail({ rail }: { rail: NonNullable<NavNode["rail"]> }) {
  const { depth, through, incoming, outgoing } = rail;
  const line = "absolute bg-[var(--border-strong)]";
  const vertical = `${line} w-px`;
  const straight = incoming === "straight";
  return <span aria-hidden data-dependency-rail className="pointer-events-none absolute inset-x-0 top-0 -bottom-0.5" style={{ maskImage: `radial-gradient(circle at ${dotX(depth)}px ${dotY}px, transparent 4.5px, black 5.5px)` }}>
    {through.map((axis) => <span key={axis} className={`${vertical} inset-y-0`} style={{ left: dotX(axis) - 0.5 }} />)}
    {incoming && !straight && <>
      <span className={`${vertical} top-0 ${incoming === "branch" ? "bottom-0" : ""}`} style={{ left: dotX(depth - 1) - 0.5, height: incoming === "end" ? dotY : undefined }} />
      <span className={`${line} h-px`} style={{ left: dotX(depth - 1), top: dotY - 0.5, width: DEPENDENCY_STEP }} />
    </>}
    {(straight || outgoing) && <span className={`${vertical} ${straight ? "top-0" : ""} ${outgoing ? "bottom-0" : ""}`} style={{ left: dotX(depth) - 0.5, top: straight ? undefined : dotY, height: outgoing ? undefined : dotY }} />}
  </span>;
}

export const MateTree = memo(function MateTree({ lanes, cards, repos, hosts, initiatives, view, onSelect, onRenameInitiative, onDeleteInitiative, prefs, save, showClosed }: {
  lanes: LaneConfig[]; cards: Card[];
  repos: RepoConfig[]; hosts: HostConfig[]; initiatives: Initiative[]; prefs: Record<string, boolean>; save: (k: string, v: boolean) => void;
  showClosed: boolean; view: NavView; onSelect: (v: NavView) => void;
  onRenameInitiative?: (id: string, title: string) => Promise<void>; onDeleteInitiative?: (id: string) => Promise<void>;
}) {
  const [editingInitKey, setEditingInitKey] = useState<string | null>(null), [editTitle, setEditTitle] = useState(""), [closedLimits, setClosedLimits] = useState<Record<string, number>>({});
  const shownChildren = useCallback((n: NavNode) => {
    if (!n.project && !n.initiative) return n.children;
    const h = n.children.findIndex((r) => r.card && isClosed(r.card));
    return h < 0 ? n.children : n.children.slice(0, h + (closedLimits[n.key] ?? CLOSED_PAGE_SIZE));
  }, [closedLimits]);
  const root = useMemo(() => navigationTree(lanes, cards, initiatives, repos, showClosed), [lanes, cards, initiatives, repos, showClosed]);
  const hostLabels = useMemo(() => new Map(hosts.map(({ id, label }) => [id, label])), [hosts]);
  const clockActive = useMemo(() => cards.some((c) => c.state === "running"), [cards]);
  const hostLabel = (id: string) => hostLabels.get(id) ?? (id || "local");

  const renderChildren = (n: NavNode, expanded: boolean) => {
    const children = shownChildren(n);
    if (!children.length) return null;
    return (
      <Collapsible open={expanded}>
        <ul inert={!expanded} style={n.initiative ? { marginLeft: dotX(0) - 0.5 } : undefined} className="ml-2 pl-1 border-l border-[var(--border-hairline)] space-y-0.5 pt-0.5">
          {children.map(row)}
          {children.length < n.children.length && <li><button type="button" onClick={() => setClosedLimits((p) => ({ ...p, [n.key]: (p[n.key] ?? CLOSED_PAGE_SIZE) + CLOSED_PAGE_SIZE }))} className="w-full rounded-lg px-2 py-1.5 text-left text-[12px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)] cursor-pointer">Show older…</button></li>}
        </ul>
      </Collapsible>
    );
  };
  const toggleBtn = (n: NavNode, expanded: boolean, prefix = "") => (
    <button type="button" aria-expanded={expanded} aria-label={`${expanded ? "Collapse" : "Expand"} ${prefix}${n.title}`} onClick={() => save(n.key, !expanded)} className="self-stretch pl-1 pr-2 shrink-0 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"><Chevron open={expanded} size={14} /></button>
  );

  function row(n: NavNode): ReactNode {
    const { card, lane, project, initiative, rail } = n, expanded = isExpanded(n, prefs);
    if (card) {
      const active = view.kind === "card" && view.cardId === card.id, status = n.status!, needs = n.prerequisites ?? [];
      const prerequisite = rail?.incoming ? needs[0]! : undefined;
      const waiting = prerequisite ? (prerequisite.problem ? `Blocked by ${prerequisite.title} (${prerequisite.problem})` : `Starts after ${prerequisite.title}`) : null;
      const detail = prerequisite?.problem ? waiting : null;
      const runningSince = (status === "running" || status === "in-review") && card.runningSince != null ? card.runningSince : null;
      const tooltip = [card.id, n.title, CARD_STATUS_LABELS[status], card.host ? hostLabel(card.host) : null, waiting, detail !== waiting ? detail : null].filter(Boolean).join(" · ");
      return (
        <li key={n.key} data-card-id={card.id} className={`relative flex flex-col ${isClosed(card) ? "text-[var(--text-muted)]" : "text-[var(--text-secondary)]"}`}>
          <div className={`grid grid-cols-[minmax(0,1fr)_auto] items-center rounded-lg hover:bg-[var(--bg-hover)] ${active ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]" : ""}`}>
            <button type="button" aria-current={active ? "page" : undefined} onClick={() => onSelect({ kind: "card", cardId: card.id })} title={tooltip} style={{ paddingLeft: dotInset(rail?.depth ?? 0), paddingTop: ROW_PADDING_TOP }} className="flex min-w-0 items-start gap-1.5 min-h-[44px] md:min-h-0 pb-1.5 pr-2 text-left text-[13.5px] cursor-pointer rounded-lg">
              <span style={{ marginTop: DOT_MARGIN_TOP }} className="flex shrink-0"><CardStatusGlyph status={status} /></span>
              <span className="min-w-0 flex-1">
                <span className="flex items-baseline gap-1.5 leading-snug"><span className="min-w-0 flex-1 line-clamp-2 [overflow-wrap:anywhere]">{n.title}</span>{runningSince !== null && <CardTime since={runningSince} tooltip={tooltip} />}</span>
                {status === "watching" && <span className="block text-[11px] text-[var(--text-muted)]"><WatchLabel card={card} /></span>}
                {status === "in-review" && <span className="block text-[11px] text-[var(--brand)]">In review</span>}
                {status === "ready-to-merge" && <span className="block text-[11px] text-[var(--ok)]">Ready to merge</span>}
                {detail && <span className="mt-0.5 block truncate text-[11px] leading-tight font-normal text-[var(--text-muted)]">{detail}</span>}
                {waiting && waiting !== detail && <span className="sr-only">{waiting}</span>}
              </span>
            </button>
            {!!n.children.length && toggleBtn(n, expanded)}
          </div>
          {rail && <DependencyRail rail={rail} />}
          {!prerequisite && !!needs.length && <RelatedBadge needs={needs} onSelect={onSelect} />}
          {renderChildren(n, expanded)}
        </li>
      );
    }
    if (initiative) {
      const status = n.status;
      const allClosed = n.cardCount > 0 && n.closedCount === n.cardCount;
      const tooltip = [initiative.title, status ? CARD_STATUS_LABELS[status] : null, initiative.summary || null].filter(Boolean).join(" · ");
      return (
        <li key={n.key} data-initiative-id={initiative.id} data-initiative-status={status}>
          <div className="group flex items-center rounded-lg hover:bg-[var(--bg-hover)] transition-colors duration-150 text-[var(--text-secondary)]">
            {editingInitKey === n.key ? (
              <form onSubmit={(e) => { e.preventDefault(); const t = editTitle.trim(); setEditingInitKey(null); if (t && onRenameInitiative) void onRenameInitiative(initiative.id, t); }} className="flex flex-1 min-w-0 items-center gap-1 py-1 pl-2 pr-1.5">
                <input value={editTitle} onChange={(e) => setEditTitle(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") setEditingInitKey(null); }} autoFocus className="w-full min-w-0 rounded border border-[var(--border-strong)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[12.5px] text-[var(--text-primary)] focus:outline-none" />
                <button type="submit" aria-label="Save initiative name" className="p-1 text-[var(--ok)] hover:bg-[var(--bg-active)] rounded cursor-pointer"><Check size={13} /></button>
              </form>
            ) : (
              <>
                <button type="button" onClick={() => save(n.key, !expanded)} aria-expanded={expanded} title={tooltip} style={{ paddingLeft: dotInset(0) }} className="fleet-press flex flex-1 min-w-0 items-center gap-1.5 py-1.5 pr-1.5 text-left text-[13px] cursor-pointer">
                  {status && <span className="flex shrink-0"><CardStatusGlyph status={status} rollup /></span>}
                  <span className={`truncate font-medium ${allClosed ? "text-[var(--text-muted)]" : "text-[var(--text-primary)]/90"}`}>{n.title}</span>
                </button>
                <div className="hidden group-hover:flex group-focus-within:flex items-center pr-1.5 gap-0.5">
                  {onRenameInitiative && <button type="button" title="Rename initiative" aria-label={`Rename ${n.title}`} onClick={() => { setEditTitle(initiative.title); setEditingInitKey(n.key); }} className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-active)] cursor-pointer"><Pencil size={12} /></button>}
                  {onDeleteInitiative && <button type="button" title="Ungroup cards (keeps all cards)" aria-label={`Ungroup ${n.title}`} onClick={() => void onDeleteInitiative(initiative.id)} className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--danger)] hover:bg-[var(--bg-active)] cursor-pointer"><X size={12} /></button>}
                </div>
              </>
            )}
            {toggleBtn(n, expanded, "initiative ")}
          </div>
          {renderChildren(n, expanded)}
        </li>
      );
    }
    const target: NavView | null = project ? (project.id === null ? null : { kind: "project", projectId: project.id, mateId: project.mateId }) : lane ? { kind: "lane", laneId: lane.id } : null;
    const active = project ? view.kind === "project" && view.projectId === project.id && view.mateId === project.mateId : lane && ((view.kind === "chat" && view.mateId === lane.id) || (view.kind === "lane" && view.laneId === lane.id));
    const machine = project?.id != null ? (project.hostId !== undefined ? (project.hostId ? hostLabel(project.hostId) : "Automatic") : "Not configured") : null;
    return (
      <li key={n.key}>
        <div className={`flex items-center rounded-lg hover:bg-[var(--bg-hover)] transition-colors duration-150 ${active ? "bg-[var(--bg-active)] text-[var(--text-primary)] font-medium" : "text-[var(--text-secondary)]"}`}>
          <button type="button" onClick={() => (target ? onSelect(target) : save(n.key, !expanded))} aria-current={active ? "page" : undefined} aria-expanded={target ? undefined : expanded} data-project-id={project?.id ?? undefined} data-mate-id={project?.mateId} title={[n.title, machine].filter(Boolean).join(" · ")} className={`fleet-press flex flex-1 min-w-0 items-center gap-1.5 px-2 text-left text-[13.5px] cursor-pointer ${project ? "py-1" : "py-2"}`}>
            <span className={`truncate ${machine ? "shrink-0 max-w-[65%]" : ""}`}>{n.title}</span>
            {machine && <span className="truncate font-normal text-[11px] text-[var(--text-muted)]">{machine}</span>}
            {!target && <span className="ml-auto shrink-0 text-[var(--text-muted)]"><Chevron open={expanded} size={14} /></span>}
          </button>
          {target && (n.children.length > 0 || lane) && toggleBtn(n, expanded, project ? "project " : "")}
        </div>
        {renderChildren(n, expanded)}
      </li>
    );
  }
  return <nav aria-label="Lane, project, initiative, and card hierarchy"><RunningClock active={clockActive}><ul className="space-y-0.5">{root.children.map(row)}</ul></RunningClock></nav>;
});
