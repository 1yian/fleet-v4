import type { Card, Initiative, LaneConfig } from "./types.ts";

type TreeCard = Pick<Card, "id" | "initiativeId" | "mate" | "title" | "state" | "holder" | "snoozeUntil" | "needs">;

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

export function isClosed(card: Pick<Card, "state">) {
  return card.state === "done" || card.state === "canceled";
}

export function cardStatus(card: TreeCard) {
  if (card.state !== "held" || card.holder !== "captain") return card.state;
  return card.snoozeUntil && card.snoozeUntil > Date.now() ? "snoozed" : "needs attention";
}

export function navigationTree(
  lanes: LaneConfig[],
  cards: TreeCard[],
  initiatives: Initiative[],
  showClosed: boolean,
) {
  const node = (key: string, title: string): NavNode => ({ key, title, children: [], cardCount: 0 });
  const root = node("mate:firstmate", "First Mate");
  const mates = new Map<string, NavNode>([["firstmate", root]]);

  for (const lane of lanes) {
    if (!mates.has(lane.id)) mates.set(lane.id, { ...node(`mate:${lane.id}`, lane.name), lane });
  }

  const laneParents = new Map<NavNode, NavNode>();
  for (const n of mates.values()) {
    if (n.lane) laneParents.set(n, mates.get(n.lane.parentMateId ?? "firstmate") ?? root);
  }
  const linked = new Set([root]);
  for (const n of laneParents.keys()) {
    const path = new Set<NavNode>();
    let next = n;
    while (!linked.has(next)) {
      if (path.has(next)) {
        laneParents.set(next, root);
        break;
      }
      path.add(next);
      next = laneParents.get(next)!;
    }
    for (const item of path) linked.add(item);
  }
  for (const [child, parent] of laneParents) parent.children.push(child);

  const initNodes = new Map<string, NavNode>();
  for (const init of initiatives) {
    const parentMate = mates.get(init.mate) ?? root;
    const initNode: NavNode = {
      ...node(`initiative:${init.id}`, init.title),
      subtitle: init.summary || undefined,
      initiative: init,
    };
    initNodes.set(init.id, initNode);
    parentMate.children.push(initNode);
  }

  for (const c of cards) {
    if (!showClosed && isClosed(c)) continue;
    const cardNode: NavNode = { ...node(`card:${c.id}`, c.title), card: c };
    const initNode = c.initiativeId ? initNodes.get(c.initiativeId) : undefined;
    if (initNode && initNode.initiative?.mate === c.mate) {
      initNode.children.push(cardNode);
    } else {
      (mates.get(c.mate) ?? root).children.push(cardNode);
    }
  }

  function pruneAndCount(n: NavNode): NavNode | null {
    n.children = n.children.map(pruneAndCount).filter((x): x is NavNode => x !== null);
    if (n.initiative && n.children.length === 0) return null;
    n.cardCount = n.children.reduce((sum, child) => sum + child.cardCount + Number(Boolean(child.card)), 0);
    return n;
  }

  pruneAndCount(root);
  return root;
}
