import { memo, useMemo, useState, type ReactNode } from "react";
import {
  BellRing,
  ChevronRight,
  CircleCheck,
  CircleX,
  Clock3,
  Layers,
  MessageSquare,
  PauseCircle,
  PlayCircle,
} from "lucide-react";
import type { Card, LaneConfig } from "../types.ts";
import { cardStatus, navigationTree, type NavNode } from "../navigationTree.ts";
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
  view,
  onSelect,
}: {
  lanes: LaneConfig[];
  cards: Card[];
  view: NavView;
  onSelect: (v: NavView) => void;
}) {
  const [prefs, setPrefs] = useState(readPrefs);
  const showClosed = prefs.closed === true;
  const root = useMemo(() => navigationTree(lanes, cards, showClosed), [lanes, cards, showClosed]);

  function save(key: string, value: boolean) {
    const next = { ...prefs, [key]: value };
    setPrefs(next);
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
    } catch {}
  }

  function row(n: NavNode): ReactNode {
    const { card, lane } = n;
    const expanded = prefs[n.key] !== false;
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
            title={[card?.id, n.title, status].filter(Boolean).join(" · ")}
            className="fleet-press flex flex-1 min-w-0 items-center gap-2 py-2 pr-2.5 text-left text-[13.5px] cursor-pointer"
          >
            <Icon size={15} style={{ color }} className={`shrink-0 ${status === "running" ? "animate-pulse-soft" : ""}`} />
            <span className="sr-only">{status}</span>
            <span className="truncate">{n.title}</span>
            {(!card || n.cardCount > 0) && (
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
    <nav aria-label="Mate and card hierarchy">
      <ul className="space-y-0.5">{row(root)}</ul>
      <label className="mt-3 px-2.5 flex gap-2 items-center text-[12.5px] text-[var(--text-muted)] hover:text-[var(--text-secondary)] transition-colors cursor-pointer select-none">
        <input
          type="checkbox"
          checked={showClosed}
          onChange={(e) => save("closed", e.target.checked)}
          className="accent-[var(--brand)] cursor-pointer"
        />
        Show done &amp; canceled
      </label>
    </nav>
  );
});
