import type { Card, LaneConfig } from "./types.ts";

type TreeCard = Pick<Card, "id" | "parentId" | "mate" | "title" | "state" | "holder" | "snoozeUntil">;

export interface NavNode {
  key: string;
  title: string;
  card?: TreeCard;
  lane?: LaneConfig;
  children: NavNode[];
  cardCount: number;
}

export function isClosed(card: Pick<Card, "state">) {
  return card.state === "done" || card.state === "canceled";
}

export function cardStatus(card: TreeCard) {
  if (card.state !== "held" || card.holder !== "captain") return card.state;
  return card.snoozeUntil && card.snoozeUntil > Date.now() ? "snoozed" : "needs attention";
}

export function navigationTree(lanes: LaneConfig[], cards: TreeCard[], showClosed: boolean) {
  const node = (key: string, title: string): NavNode => ({ key, title, children: [], cardCount: 0 });
  const root = node("mate:firstmate", "First Mate");
  const mates = new Map([["firstmate", root]]);
  const work = new Map<string, NavNode>();
  for (const lane of lanes) {
    if (!mates.has(lane.id)) mates.set(lane.id, { ...node(`mate:${lane.id}`, lane.name), lane });
  }
  for (const c of cards) {
    work.set(c.id, { ...node(`card:${c.id}`, c.title), card: c });
  }
  const parents = new Map<NavNode, NavNode>();
  for (const n of mates.values()) {
    if (n.lane) parents.set(n, mates.get(n.lane.parentMateId ?? "firstmate") ?? root);
  }
  for (const n of work.values()) {
    const c = n.card!;
    parents.set(n, work.get(c.parentId ?? "") ?? mates.get(c.mate) ?? root);
  }
  const linked = new Set([root]);
  for (const n of parents.keys()) {
    const path = new Set<NavNode>();
    let next = n;
    while (!linked.has(next)) {
      if (path.has(next)) {
        parents.set(next, root);
        break;
      }
      path.add(next);
      next = parents.get(next)!;
    }
    for (const item of path) linked.add(item);
  }
  for (const [child, parent] of parents) parent.children.push(child);
  function filterAndCount(n: NavNode): NavNode[] {
    n.children = n.children.flatMap(filterAndCount);
    if (!showClosed && n.card && isClosed(n.card)) return n.children;
    n.cardCount = n.children.reduce((sum, child) => sum + child.cardCount + Number(Boolean(child.card)), 0);
    return [n];
  }
  filterAndCount(root);
  return root;
}
