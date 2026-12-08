import { memo, useEffect, useMemo, useState, type ReactNode } from "react";
import { BellRing, Check, ChevronRight, CircleCheck, CircleX, Clock3, Layers, MessageSquare, PauseCircle, Pencil, PlayCircle, X } from "lucide-react";
import type { Card, Initiative, LaneConfig, RepoConfig } from "../types.ts";
import { cardStatus, navigationTree, type NavNode } from "../navigationTree.ts";
import type { NavView } from "./Sidebar.tsx";
import { Collapsible } from "./ui.tsx";

const STORAGE_KEY = "fleet-navigation-v1";
const readPrefs = (): Record<string, boolean> => {
  try { return (JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") as Record<string, boolean>) ?? {}; } catch { return {}; }
};

const STATES = {
  running: [PlayCircle, "var(--ok)"],
  waiting: [Clock3, "var(--info)"],
  queued: [Clock3, "var(--info)"],
  held: [PauseCircle, "var(--text-secondary)"],
  "needs attention": [BellRing, "var(--warn)"],
  done: [CircleCheck, "var(--text-muted)"],
  canceled: [CircleX, "var(--text-muted)"],
  snoozed: [Clock3, "var(--text-muted)"],
} as const;

function formatElapsed(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1_000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export const MateTree = memo(function MateTree({
  lanes, cards, repos, initiatives, view, onSelect, onRenameInitiative, onDeleteInitiative,
}: {
  lanes: LaneConfig[];
  cards: Card[];
  repos: RepoConfig[];
  initiatives: Initiative[];
  view: NavView;
  onSelect: (v: NavView) => void;
  onRenameInitiative?: (id: string, title: string) => Promise<void>;
  onDeleteInitiative?: (id: string) => Promise<void>;
}) {
  const [prefs, setPrefs] = useState(readPrefs);
  const [editingInitId, setEditingInitId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const showClosed = prefs.closed === true;
  const root = useMemo(() => navigationTree(lanes, cards, initiatives, showClosed), [lanes, cards, initiatives, showClosed]);
  const projectHosts = useMemo(() => new Map(repos.map(({ id, hostId }) => [id, hostId])), [repos]);
  const hasRunning = cards.some((card) => card.state === "running");
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!hasRunning) return;
    const tick = () => setNow(Date.now());
    tick();
    const timer = window.setInterval(tick, 1_000);
    return () => window.clearInterval(timer);
  }, [hasRunning]);

  const save = (key: string, value: boolean) => {
    const next = { ...prefs, [key]: value };
    setPrefs(next);
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(next)); } catch {}
  };

  const renderChildren = (n: NavNode, expanded: boolean) =>
    n.children.length > 0 && (
      <Collapsible open={expanded}>
        <ul className="ml-2 pl-1 border-l border-[var(--border-hairline)] space-y-0.5 pt-0.5">{n.children.map(row)}</ul>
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
    const { card, lane, initiative } = n;
    const expanded = prefs[n.key] !== false;

    if (initiative) {
      const isEditing = editingInitId === initiative.id;
      return (
        <li key={n.key}>
          <div className="group flex items-center rounded-lg hover:bg-[var(--bg-hover)] transition-colors duration-150 text-[var(--text-secondary)]">
            {toggleBtn(n, expanded, "initiative ")}
            {isEditing ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const trimmed = editTitle.trim();
                  setEditingInitId(null);
                  if (trimmed && onRenameInitiative) void onRenameInitiative(initiative.id, trimmed);
                }}
                className="flex flex-1 min-w-0 items-center gap-1 py-1 pr-1.5"
              >
                <input
                  value={editTitle}
                  onChange={(e) => setEditTitle(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Escape") setEditingInitId(null); }}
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
                    <button type="button" title="Rename initiative" aria-label={`Rename ${n.title}`} onClick={() => { setEditTitle(initiative.title); setEditingInitId(initiative.id); }} className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-active)] cursor-pointer">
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

    const target: NavView = card ? { kind: "card", cardId: card.id } : lane ? { kind: "lane", laneId: lane.id } : { kind: "chat", mateId: "firstmate" };
    const active = card
      ? view.kind === "card" && view.cardId === card.id
      : (view.kind === "chat" && view.mateId === (lane?.id ?? "firstmate")) || (view.kind === "lane" && view.laneId === lane?.id);
    const status = card ? cardStatus(card) : null;
    const [Icon, color] = status ? STATES[status] : [lane ? Layers : MessageSquare, "var(--text-secondary)"];
    const needsTip = card?.needs.length ? `needs ${card.needs.join(", ")}` : null;
    const project = card?.project;
    const host = card?.host || (project ? projectHosts.get(project) : null);
    const location = [project, host].filter(Boolean).join(" · ");
    const elapsed = status === "running" && card?.runningSince != null ? formatElapsed(now - card.runningSince) : null;

    return (
      <li key={n.key}>
        <div className={`flex items-center rounded-lg hover:bg-[var(--bg-hover)] transition-colors duration-150 ${active ? "bg-[var(--bg-active)] text-[var(--text-primary)] font-medium" : "text-[var(--text-secondary)]"}`}>
          {n.children.length ? toggleBtn(n, expanded) : <span className={`${card ? "w-1" : "w-[22px]"} shrink-0`} />}
          <button
            type="button"
            onClick={() => onSelect(target)}
            aria-current={active ? "page" : undefined}
            title={[card?.id, n.title, status, location, needsTip].filter(Boolean).join(" · ")}
            className={`fleet-press flex flex-1 min-w-0 gap-1.5 pr-2 text-left text-[13.5px] cursor-pointer ${card ? "items-start py-1.5" : "items-center py-2"}`}
          >
            <Icon size={15} style={{ color }} className={`shrink-0 ${card ? "mt-0.5" : ""} ${status === "running" ? "animate-pulse-soft" : ""}`} />
            <span className="sr-only">{status}</span>
            {card ? (
              <span className="min-w-0 flex-1">
                <span className="line-clamp-2 leading-snug [overflow-wrap:anywhere]">{n.title}</span>
                {(location || elapsed) && (
                  <span className="mt-0.5 flex items-center gap-1.5 text-[11px] leading-tight font-normal text-[var(--text-muted)]">
                    {location && <span className="truncate">{location}</span>}
                    {elapsed && <span className="ml-auto shrink-0 tabular-nums"><span className="sr-only">Running for </span>{elapsed}</span>}
                  </span>
                )}
              </span>
            ) : <span className="truncate">{n.title}</span>}
            {!card && <span title={`${n.cardCount} cards in this branch`} className="ml-auto px-1.5 py-0.5 rounded-md bg-[var(--bg-elevated)] text-[11px] font-mono tabular-nums text-[var(--text-muted)]">{n.cardCount}</span>}
          </button>
        </div>
        {renderChildren(n, expanded)}
      </li>
    );
  }

  return (
    <nav aria-label="Mate, initiative, and card hierarchy">
      <ul className="space-y-0.5">{row(root)}</ul>
      <div className="mt-3 px-2.5 flex items-center">
        <label className="flex gap-2 items-center text-[12.5px] text-[var(--text-muted)] hover:text-[var(--text-secondary)] transition-colors cursor-pointer select-none">
          <input type="checkbox" checked={showClosed} onChange={(e) => save("closed", e.target.checked)} className="accent-[var(--brand)] cursor-pointer" />
          Show done &amp; canceled
        </label>
      </div>
    </nav>
  );
});
