import { memo, useMemo, useState, type ReactNode } from "react";
import {
  BellRing,
  Check,
  ChevronRight,
  CircleCheck,
  CircleX,
  Clock3,
  Layers,
  MessageSquare,
  PauseCircle,
  Pencil,
  PlayCircle,
  Sparkles,
  X,
} from "lucide-react";
import type { Card, Initiative, LaneConfig } from "../types.ts";
import { cardStatus, isClosed, navigationTree, type NavNode } from "../navigationTree.ts";
import type { NavView } from "./Sidebar.tsx";
import { Collapsible } from "./ui.tsx";

const storageKey = "fleet-navigation-v1";

function readPrefs(): Record<string, boolean> {
  try {
    return (JSON.parse(localStorage.getItem(storageKey) ?? "{}") as Record<string, boolean>) ?? {};
  } catch {
    return {};
  }
}

const states = {
  running: [PlayCircle, "var(--ok)"],
  waiting: [Clock3, "var(--info)"],
  queued: [Clock3, "var(--info)"],
  held: [PauseCircle, "var(--text-secondary)"],
  "needs attention": [BellRing, "var(--warn)"],
  done: [CircleCheck, "var(--text-muted)"],
  canceled: [CircleX, "var(--text-muted)"],
  snoozed: [Clock3, "var(--text-muted)"],
} as const;

export const MateTree = memo(function MateTree({
  lanes,
  cards,
  initiatives,
  view,
  onSelect,
  onRenameInitiative,
  onDeleteInitiative,
  onClusterInitiatives,
}: {
  lanes: LaneConfig[];
  cards: Card[];
  initiatives: Initiative[];
  view: NavView;
  onSelect: (v: NavView) => void;
  onRenameInitiative?: (id: string, title: string) => Promise<void>;
  onDeleteInitiative?: (id: string) => Promise<void>;
  onClusterInitiatives?: () => Promise<void>;
}) {
  const [prefs, setPrefs] = useState(readPrefs);
  const [editingInitId, setEditingInitId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [clustering, setClustering] = useState(false);

  const showClosed = prefs.closed === true;
  const root = useMemo(
    () => navigationTree(lanes, cards, initiatives, showClosed),
    [lanes, cards, initiatives, showClosed],
  );

  const ungroupedCount = useMemo(
    () => cards.filter((c) => !c.initiativeId && (showClosed || !isClosed(c))).length,
    [cards, showClosed],
  );

  function save(key: string, value: boolean) {
    const next = { ...prefs, [key]: value };
    setPrefs(next);
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
    } catch {}
  }

  async function commitRename(id: string) {
    const trimmed = editTitle.trim();
    setEditingInitId(null);
    if (!trimmed || !onRenameInitiative) return;
    await onRenameInitiative(id, trimmed);
  }

  function row(n: NavNode): ReactNode {
    const { card, lane, initiative } = n;
    const expanded = prefs[n.key] !== false;

    if (initiative) {
      const isEditing = editingInitId === initiative.id;
      return (
        <li key={n.key}>
          <div className="group flex items-center rounded-lg hover:bg-[var(--bg-hover)] transition-colors duration-150 text-[var(--text-secondary)]">
            <button
              type="button"
              aria-expanded={expanded}
              aria-label={`${expanded ? "Collapse" : "Expand"} initiative ${n.title}`}
              onClick={() => save(n.key, !expanded)}
              className="p-1.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <ChevronRight
                size={14}
                className={`transition-transform duration-200 ease-[var(--ease-enter)] ${expanded ? "rotate-90" : ""}`}
              />
            </button>

            {isEditing ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void commitRename(initiative.id);
                }}
                className="flex flex-1 min-w-0 items-center gap-1 py-1 pr-1.5"
              >
                <input
                  value={editTitle}
                  onChange={(e) => setEditTitle(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") setEditingInitId(null);
                  }}
                  autoFocus
                  className="w-full min-w-0 rounded border border-[var(--border-strong)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[12.5px] text-[var(--text-primary)] focus:outline-none"
                />
                <button
                  type="submit"
                  aria-label="Save initiative name"
                  className="p-1 text-[var(--ok)] hover:bg-[var(--bg-active)] rounded cursor-pointer"
                >
                  <Check size={13} />
                </button>
              </form>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => save(n.key, !expanded)}
                  title={initiative.summary ? `${initiative.title} - ${initiative.summary}` : initiative.title}
                  className="fleet-press flex flex-1 min-w-0 items-center gap-2 py-1.5 pr-1.5 text-left text-[13px] cursor-pointer"
                >
                  <Sparkles size={13.5} className="shrink-0 text-[var(--text-muted)]" />
                  <span className="truncate font-medium text-[var(--text-primary)]/90">{n.title}</span>
                  <span
                    title={`${n.cardCount} cards in initiative`}
                    className="ml-auto px-1.5 py-0.5 rounded-md bg-[var(--bg-elevated)] text-[11px] font-mono tabular-nums text-[var(--text-muted)] group-hover:hidden"
                  >
                    {n.cardCount}
                  </span>
                </button>
                <div className="hidden group-hover:flex items-center pr-1.5 gap-0.5">
                  {onRenameInitiative && (
                    <button
                      type="button"
                      title="Rename initiative"
                      aria-label={`Rename ${n.title}`}
                      onClick={() => {
                        setEditTitle(initiative.title);
                        setEditingInitId(initiative.id);
                      }}
                      className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-active)] cursor-pointer"
                    >
                      <Pencil size={12} />
                    </button>
                  )}
                  {onDeleteInitiative && (
                    <button
                      type="button"
                      title="Ungroup cards (keeps all cards)"
                      aria-label={`Ungroup ${n.title}`}
                      onClick={() => void onDeleteInitiative(initiative.id)}
                      className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--danger)] hover:bg-[var(--bg-active)] cursor-pointer"
                    >
                      <X size={12} />
                    </button>
                  )}
                </div>
              </>
            )}
          </div>
          {n.children.length > 0 && (
            <Collapsible open={expanded}>
              <ul className="ml-3 pl-1.5 border-l border-[var(--border-hairline)] space-y-0.5 pt-0.5">
                {n.children.map(row)}
              </ul>
            </Collapsible>
          )}
        </li>
      );
    }

    const target: NavView = card
      ? { kind: "card", cardId: card.id }
      : lane
        ? { kind: "lane", laneId: lane.id }
        : { kind: "chat", mateId: "firstmate" };
    const active = card
      ? view.kind === "card" && view.cardId === card.id
      : (view.kind === "chat" && view.mateId === (lane?.id ?? "firstmate")) ||
        (view.kind === "lane" && view.laneId === lane?.id);
    const status = card ? cardStatus(card) : null;
    const [Icon, color] = status ? states[status] : [lane ? Layers : MessageSquare, "var(--text-secondary)"];
    const needsTip = card && card.needs.length > 0 ? `needs ${card.needs.join(", ")}` : null;

    return (
      <li key={n.key}>
        <div
          className={`flex items-center rounded-lg hover:bg-[var(--bg-hover)] transition-colors duration-150 ${
            active ? "bg-[var(--bg-active)] text-[var(--text-primary)] font-medium" : "text-[var(--text-secondary)]"
          }`}
        >
          {n.children.length ? (
            <button
              type="button"
              aria-expanded={expanded}
              aria-label={`${expanded ? "Collapse" : "Expand"} ${n.title}`}
              onClick={() => save(n.key, !expanded)}
              className="p-1.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <ChevronRight
                size={14}
                className={`transition-transform duration-200 ease-[var(--ease-enter)] ${expanded ? "rotate-90" : ""}`}
              />
            </button>
          ) : (
            <span className="w-[26px] shrink-0" />
          )}
          <button
            type="button"
            onClick={() => onSelect(target)}
            aria-current={active ? "page" : undefined}
            title={[card?.id, n.title, status, needsTip].filter(Boolean).join(" · ")}
            className="fleet-press flex flex-1 min-w-0 items-center gap-2 py-2 pr-2.5 text-left text-[13.5px] cursor-pointer"
          >
            <Icon size={15} style={{ color }} className={`shrink-0 ${status === "running" ? "animate-pulse-soft" : ""}`} />
            <span className="sr-only">{status}</span>
            <span className="truncate">{n.title}</span>
            {!card && (
              <span
                title={`${n.cardCount} cards in this branch`}
                className="ml-auto px-1.5 py-0.5 rounded-md bg-[var(--bg-elevated)] text-[11px] font-mono tabular-nums text-[var(--text-muted)]"
              >
                {n.cardCount}
              </span>
            )}
          </button>
        </div>
        {n.children.length > 0 && (
          <Collapsible open={expanded}>
            <ul className="ml-3 pl-1.5 border-l border-[var(--border-hairline)] space-y-0.5 pt-0.5">
              {n.children.map(row)}
            </ul>
          </Collapsible>
        )}
      </li>
    );
  }

  return (
    <nav aria-label="Mate, initiative, and card hierarchy">
      <ul className="space-y-0.5">{row(root)}</ul>
      <div className="mt-3 px-2.5 flex items-center justify-between gap-2">
        <label className="flex gap-2 items-center text-[12.5px] text-[var(--text-muted)] hover:text-[var(--text-secondary)] transition-colors cursor-pointer select-none">
          <input
            type="checkbox"
            checked={showClosed}
            onChange={(e) => save("closed", e.target.checked)}
            className="accent-[var(--brand)] cursor-pointer"
          />
          Show done &amp; canceled
        </label>
        {onClusterInitiatives && ungroupedCount >= 2 && (
          <button
            type="button"
            disabled={clustering}
            onClick={async () => {
              setClustering(true);
              try {
                await onClusterInitiatives();
              } finally {
                setClustering(false);
              }
            }}
            title="Ask Dreaming to group related cards into Initiatives"
            className="fleet-press inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11.5px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50 cursor-pointer"
          >
            <Sparkles size={12} className={clustering ? "animate-pulse-soft" : ""} />
            {clustering ? "Grouping..." : "Group"}
          </button>
        )}
      </div>
    </nav>
  );
});
