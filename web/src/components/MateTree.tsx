import { createContext, memo, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { Check, ChevronRight, Layers, MessageSquare, Pencil, X } from "lucide-react";
import type { Card, HostConfig, Initiative, LaneConfig, RepoConfig } from "../types.ts";
import { navigationTree, type NavNode } from "../navigationTree.ts";
import { CARD_STATUS_LABELS } from "../cardStatus.ts";
import { CardStatusGlyph } from "./CardStatusGlyph.tsx";
import type { NavView } from "./Sidebar.tsx";
import { Collapsible } from "./ui.tsx";

const STORAGE_KEY = "fleet-navigation-v1";
export function useNavigationPrefs() {
  const [prefs, setPrefs] = useState<Record<string, boolean>>(() => {
    try { return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") ?? {}; } catch { return {}; }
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

function RunningElapsed({ since }: { since: number }) {
  return <span className="ml-auto shrink-0 tabular-nums"><span className="sr-only">Running for </span>{formatElapsed(useContext(Now) - since)}</span>;
}

export const MateTree = memo(function MateTree({
  lanes, cards, repos, hosts, localHostId, initiatives, view, onSelect, onRenameInitiative, onDeleteInitiative, prefs, save,
}: {
  lanes: LaneConfig[];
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
  const showClosed = prefs.closed === true;
  const root = useMemo(() => navigationTree(lanes, cards, initiatives, repos, showClosed), [lanes, cards, initiatives, repos, showClosed]);
  const projectHosts = useMemo(() => new Map(repos.map(({ id, hostId }) => [id, hostId || localHostId])), [repos, localHostId]);
  const hostLabels = useMemo(() => new Map(hosts.map(({ id, label }) => [id, label])), [hosts]);
  const hasRunning = useMemo(() => cards.some((card) => card.state === "running"), [cards]);

  const renderChildren = (n: NavNode, expanded: boolean) =>
    n.children.length > 0 && (
      <Collapsible open={expanded}>
        <ul inert={!expanded} className="ml-2 pl-1 border-l border-[var(--border-hairline)] space-y-0.5 pt-0.5">{n.children.map(row)}</ul>
      </Collapsible>
    );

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

  function row(n: NavNode): ReactNode {
    const { card, lane, project, initiative } = n;
    const expanded = (prefs[n.key] ?? (initiative ? prefs[`initiative:${initiative.id}`] : undefined)) !== false;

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

    const target: NavView | null = card ? { kind: "card", cardId: card.id }
      : project ? (project.id === null ? null : { kind: "project", projectId: project.id, mateId: project.mateId })
        : lane ? { kind: "lane", laneId: lane.id } : { kind: "chat", mateId: "firstmate" };
    const active = card ? view.kind === "card" && view.cardId === card.id
      : project ? view.kind === "project" && view.projectId === project.id && view.mateId === project.mateId
        : (view.kind === "chat" && view.mateId === (lane?.id ?? "firstmate")) || (view.kind === "lane" && view.laneId === lane?.id);
    const status = n.status;
    const statusTip = status ? `${card ? "" : "Most urgent card: "}${CARD_STATUS_LABELS[status]}` : null;
    const EmptyBranchIcon = lane ? Layers : MessageSquare;
    const needsTip = card?.needs.length ? `needs ${card.needs.join(", ")}` : null;
    const projectHost = card?.project ? projectHosts.get(card.project) : undefined;
    const hostLabel = (id: string) => hostLabels.get(id) ?? (id || "local");
    const location = card?.host && card.host !== projectHost ? hostLabel(card.host) : null;
    const machine = project?.id != null ? (project.hostId !== undefined ? hostLabel(project.hostId || localHostId) : "Not configured") : null;
    const runningSince = status === "running" ? card?.runningSince : null;
    const countTip = n.closedCount ? `${n.cardCount - n.closedCount} active · ${n.closedCount} closed` : `${n.cardCount} active cards`;

    return (
      <li key={n.key}>
        <div className={`flex items-center rounded-lg hover:bg-[var(--bg-hover)] transition-colors duration-150 ${active ? "bg-[var(--bg-active)] text-[var(--text-primary)] font-medium" : "text-[var(--text-secondary)]"}`}>
          {target && (n.children.length ? toggleBtn(n, expanded, project ? "project " : "") : <span className={`${card ? "w-1" : "w-[22px]"} shrink-0`} />)}
          <button
            type="button"
            onClick={() => target ? onSelect(target) : save(n.key, !expanded)}
            aria-current={active ? "page" : undefined}
            aria-expanded={target ? undefined : expanded}
            title={[card?.id, n.title, statusTip, machine ?? location, needsTip].filter(Boolean).join(" · ")}
            className={`fleet-press flex flex-1 min-w-0 gap-1.5 pr-2 text-left text-[13.5px] cursor-pointer ${card ? "items-start py-1.5" : `items-center ${project ? "py-1" : "py-2"}`}`}
          >
            {!target && <ChevronRight size={14} aria-hidden className={`ml-1 mr-0.5 shrink-0 text-[var(--text-muted)] transition-transform duration-200 ${expanded ? "rotate-90" : ""}`} />}
            {status ? <CardStatusGlyph status={status} rollup={!card} className={card ? "mt-0.5" : ""} />
              : <EmptyBranchIcon size={14} aria-hidden className="shrink-0 text-[var(--text-secondary)]" />}
            {card ? (
              <span className="min-w-0 flex-1">
                <span className="line-clamp-2 leading-snug [overflow-wrap:anywhere]">{n.title}</span>
                {(location || runningSince != null) && (
                  <span className="mt-0.5 flex items-center gap-1.5 text-[11px] leading-tight font-normal text-[var(--text-muted)]">
                    {location && <span className="truncate">{location}</span>}
                    {runningSince != null && <RunningElapsed since={runningSince} />}
                  </span>
                )}
              </span>
            ) : <span className={`truncate ${machine ? "shrink-0 max-w-[65%]" : ""}`}>{n.title}</span>}
            {machine && <span className="truncate font-normal text-[11px] text-[var(--text-muted)]">{machine}</span>}
            {!card && <span title={countTip} className="ml-auto shrink-0 px-1.5 py-0.5 rounded-md bg-[var(--bg-elevated)] text-[11px] font-mono tabular-nums text-[var(--text-muted)]">{n.cardCount}</span>}
          </button>
        </div>
        {renderChildren(n, expanded)}
      </li>
    );
  }

  return (
    <nav aria-label="Mate, project, initiative, and card hierarchy">
      <RunningClock active={hasRunning}><ul className="space-y-0.5">{row(root)}</ul></RunningClock>
      <div className="mt-3 px-2.5 flex items-center">
        <label className="flex gap-2 items-center text-[12.5px] text-[var(--text-muted)] hover:text-[var(--text-secondary)] transition-colors cursor-pointer select-none">
          <input type="checkbox" checked={showClosed} onChange={(e) => save("closed", e.target.checked)} className="accent-[var(--brand)] cursor-pointer" />
          Show done &amp; canceled
        </label>
      </div>
    </nav>
  );
});
