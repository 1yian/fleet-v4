import type { Card, Initiative, LaneConfig } from "./types.ts";

type TreeCard = Pick<Card, "id" | "initiativeId" | "mate" | "title" | "state" | "holder" | "snoozeUntil" | "needs" | "project" | "host" | "runningSince">;

export interface NavNode {
  key: string;
  title: string;
  subtitle?: string;
  card?: TreeCard;
  lane?: LaneConfig;
  initiative?: Initiative;
  children: NavNode[];
  cardCount: number;
}

export const isClosed = (card: Pick<Card, "state">) => card.state === "done" || card.state === "canceled";

export function cardStatus(card: Pick<Card, "state" | "holder" | "snoozeUntil">) {
  if (card.state !== "held" || card.holder !== "captain") return card.state;
  return card.snoozeUntil && card.snoozeUntil > Date.now() ? "snoozed" : "needs attention";
}

export function navigationTree(lanes: readonly LaneConfig[], cards: readonly TreeCard[], initiatives: readonly Initiative[], showClosed: boolean) {
  const mk = (key: string, title: string, extra?: Partial<NavNode>): NavNode => ({ key, title, children: [], cardCount: 0, ...extra });
  const root = mk("mate:firstmate", "First Mate");
  const mates = new Map<string, NavNode>([["firstmate", root]]);
  for (const lane of lanes) if (!mates.has(lane.id)) mates.set(lane.id, mk(`mate:${lane.id}`, lane.name, { lane }));

  const parents = new Map<NavNode, NavNode>();
  for (const n of mates.values()) if (n.lane) parents.set(n, mates.get(n.lane.parentMateId ?? "firstmate") ?? root);
  const linked = new Set([root]);
  for (const n of parents.keys()) {
    const path = new Set<NavNode>();
    for (let cur = n; !linked.has(cur); cur = parents.get(cur)!) {
      if (path.has(cur)) { parents.set(cur, root); break; }
      path.add(cur);
    }
    for (const item of path) linked.add(item);
  }
  for (const [child, parent] of parents) parent.children.push(child);

  const initNodes = new Map<string, NavNode>();
  for (const init of initiatives) {
    const node = mk(`initiative:${init.id}`, init.title, { subtitle: init.summary || undefined, initiative: init });
    initNodes.set(init.id, node);
    (mates.get(init.mate) ?? root).children.push(node);
  }
  for (const c of cards) {
    if (!showClosed && isClosed(c)) continue;
    const node = mk(`card:${c.id}`, c.title, { card: c });
    const init = c.initiativeId ? initNodes.get(c.initiativeId) : undefined;
    (init?.initiative?.mate === c.mate ? init : (mates.get(c.mate) ?? root)).children.push(node);
  }

  const pruneAndCount = (n: NavNode): NavNode | null => {
    n.children = n.children.map(pruneAndCount).filter((x): x is NavNode => x !== null);
    if (n.initiative && !n.children.length) return null;
    n.cardCount = n.children.reduce((sum, child) => sum + child.cardCount + Number(Boolean(child.card)), 0);
    return n;
  };
  pruneAndCount(root);
  return root;
}
