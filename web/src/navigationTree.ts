import { reviewBuilderId, type ReviewProgress } from "../../src/board/reviewPresentation.ts";
import { cardStatus, STATUS_URGENCY, type CardStatus } from "./cardStatus.ts";
import type { Card, Initiative, LaneConfig, RepoConfig } from "./types.ts";

type TreeCard = Pick<Card, "id" | "initiativeId" | "mate" | "title" | "state" | "holder" | "snoozeUntil" | "needs" | "wait" | "project" | "host" | "runningSince" | "createdAt" | "updatedAt" | "verify" | "branchFrom" | "createdBy">;

export interface Prerequisite {
  id: string;
  title: string;
  exists: boolean;
  problem?: "canceled" | "failed";
}

export interface NavNode {
  key: string;
  title: string;
  card?: TreeCard;
  lane?: LaneConfig;
  project?: { id: string | null; mateId: string; hostId?: string };
  initiative?: Initiative;
  children: NavNode[];
  cardCount: number;
  closedCount: number;
  status?: CardStatus;
  prerequisites?: Prerequisite[];
  railFrom?: string;
  railTo?: string;
}

export const isClosed = (card: Pick<Card, "state">) => card.state === "done" || card.state === "canceled";

const rowRank = (n: NavNode) => n.status === "running" ? 0 : n.status === "captain" ? 1 : n.card && isClosed(n.card) ? 3 : 2;
const compareCards = (a: NavNode, b: NavNode) => rowRank(a) - rowRank(b) || a.card!.createdAt - b.card!.createdAt || a.key.localeCompare(b.key);

// Sort sibling rows. An initiative stays together and acts as a single unit in
// its project; dependencies that cross that boundary are still explicit badges.
function orderRows(rows: NavNode[]): NavNode[] {
  const owner = new Map<string, NavNode>();
  const best = new Map<NavNode, NavNode>();
  const outgoing = new Map<NavNode, Set<NavNode>>();
  const incoming = new Map<NavNode, number>();
  const chainChildren = new Map<NavNode, NavNode[]>();
  for (const row of rows) {
    outgoing.set(row, new Set());
    incoming.set(row, 0);
    if (row.card) owner.set(row.card.id, row);
    for (const leaf of row.card ? [row] : row.children) {
      const current = best.get(row);
      if (!current || compareCards(leaf, current) < 0) best.set(row, leaf);
    }
  }
  const sorted = rows.toSorted((a, b) => compareCards(best.get(a)!, best.get(b)!));
  for (const row of rows) {
    for (const { id } of row.prerequisites ?? []) {
      const parent = owner.get(id);
      if (!parent) continue;
      outgoing.get(parent)!.add(row);
      incoming.set(row, incoming.get(row)! + 1);
    }
    if (row.status !== "waiting") continue;
    if (row.prerequisites?.length !== 1) continue;
    const [need] = row.prerequisites;
    if (!need || need.problem) continue;
    const parent = owner.get(need.id);
    if (!parent?.card || parent === row) continue;
    const children = chainChildren.get(parent) ?? [];
    children.push(row);
    chainChildren.set(parent, children);
  }

  const ordered: NavNode[] = [];
  const remaining = new Set(sorted);
  let continuation: NavNode | undefined;
  while (remaining.size) {
    let next: NavNode | undefined = continuation;
    if (!next) for (const row of remaining) if (incoming.get(row) === 0) { next = row; break; }
    // Cyclic data can't always be ordered. Keep the remaining rows visible
    // without inventing rails.
    if (!next) return ordered.concat([...remaining]);
    remaining.delete(next);
    ordered.push(next);
    for (const child of outgoing.get(next)!) incoming.set(child, incoming.get(child)! - 1);
    const children = chainChildren.get(next);
    const child = children?.length === 1 ? children[0] : undefined;
    continuation = child && remaining.has(child) && incoming.get(child) === 0 ? child : undefined;
    if (continuation) {
      next.railTo = continuation.card!.id;
      continuation.railFrom = next.card!.id;
    }
  }
  return ordered;
}

// History follows active rows in each bucket and does not participate in rails.
function orderWithHistory(rows: NavNode[]): NavNode[] {
  const active: NavNode[] = [];
  const history: NavNode[] = [];
  for (const row of rows) (row.card && isClosed(row.card) ? history : active).push(row);
  history.sort((a, b) => b.card!.updatedAt - a.card!.updatedAt || a.key.localeCompare(b.key));
  return orderRows(active).concat(history);
}

export function navigationTree(
  lanes: readonly LaneConfig[], cards: readonly TreeCard[], initiatives: readonly Initiative[],
  repos: readonly Pick<RepoConfig, "id" | "name" | "hostId">[], showClosed = false,
  reviewProgress?: Readonly<Record<string, ReviewProgress>>,
) {
  const mk = (key: string, title: string, extra?: Partial<NavNode>): NavNode => ({ key, title, children: [], cardCount: 0, closedCount: 0, ...extra });
  // The workspace root collects rows but is not itself a navigable row.
  const root = mk("workspace", "Workspace");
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

  const projectsByMate = new Map<NavNode, Map<string | null, NavNode>>();
  const reposById = new Map(repos.map((repo) => [repo.id, repo]));
  const initById = new Map(initiatives.map((init) => [init.id, init]));
  // Choose one canonical row per ID before assigning projects or initiatives.
  const cardsById = new Map<string, TreeCard>();
  for (const card of cards) {
    const previous = cardsById.get(card.id);
    if (!previous || card.updatedAt >= previous.updatedAt) cardsById.set(card.id, card);
  }
  const reviewsByBuilder = new Map<string, TreeCard[]>();
  for (const card of cardsById.values()) {
    const builderId = reviewBuilderId(card);
    if (!builderId || (!showClosed && isClosed(card))) continue;
    const reviews = reviewsByBuilder.get(builderId) ?? [];
    reviews.push(card);
    reviewsByBuilder.set(builderId, reviews);
  }
  const now = Date.now();
  const laneIds = new Set(lanes.map((lane) => lane.id));
  const cardRow = (c: TreeCard, builder?: TreeCard) => mk(`card:${c.id}`, c.title, {
    card: c, cardCount: 1, closedCount: Number(isClosed(c)),
    status: !builder && !isClosed(c) && c.wait ? "declared-wait" : cardStatus(c, now, laneIds, builder, reviewProgress?.[c.id]),
  });
  for (const c of cardsById.values()) {
    const closed = isClosed(c);
    if (reviewBuilderId(c) || (closed && !showClosed)) continue;
    const mate = mates.get(c.mate) ?? root;
    let projects = projectsByMate.get(mate);
    if (!projects) projectsByMate.set(mate, projects = new Map());
    let group = projects.get(c.project);
    if (!group) {
      const repo = c.project === null ? undefined : reposById.get(c.project);
      const mateId = mate.lane?.id ?? "firstmate";
      group = mk(`project:${JSON.stringify([mateId, c.project])}`, repo?.name ?? c.project ?? "No project", {
        project: { id: c.project, mateId, hostId: repo?.hostId },
      });
      projects.set(c.project, group);
    }
    const leaf = cardRow(c);
    leaf.children = (reviewsByBuilder.get(c.id) ?? []).map((review) => cardRow(review, c)).sort(compareCards);
    if (!closed) {
      leaf.prerequisites = [...new Set(c.needs)].flatMap((id): Prerequisite[] => {
        const need = cardsById.get(id);
        if (need?.state === "done") return [];
        const problem = need?.state === "canceled" ? "canceled" : need?.state === "held" && need.verify?.status === "failed" ? "failed" : undefined;
        return [{ id, title: need?.title ?? id, exists: !!need, problem }];
      });
    }
    group.children.push(leaf);
  }
  for (const [mate, groups] of projectsByMate) {
    for (const group of groups.values()) {
      // Count only the filtered rows that can actually share this initiative header.
      const nodes = new Map<string, NavNode>();
      const rows: NavNode[] = [];
      for (const leaf of group.children) {
        const c = leaf.card!;
        const initiative = c.initiativeId ? initById.get(c.initiativeId) : undefined;
        if (!initiative || initiative.mate !== c.mate) {
          rows.push(leaf);
          continue;
        }
        let node = nodes.get(initiative.id);
        if (!node) {
          node = mk(`${group.key}:initiative:${initiative.id}`, initiative.title, { initiative });
          nodes.set(initiative.id, node);
        }
        node.children.push(leaf);
      }
      for (const node of nodes.values()) {
        if (node.children.length >= 2) {
          node.children = orderWithHistory(node.children);
          rows.push(node);
        } else {
          rows.push(node.children[0]!);
        }
      }
      group.children = orderWithHistory(rows);
    }
    const projects = Array.from(groups.values()).filter((n) => n.project?.id !== null);
    projects.sort((a, b) => a.title.localeCompare(b.title) || a.key.localeCompare(b.key));
    mate.children = mate.children.concat(projects);
    const unassigned = groups.get(null);
    if (unassigned) mate.children.push(unassigned);
  }

  const rollup = (n: NavNode) => {
    let status = n.status;
    for (const child of n.children) {
      const childStatus = rollup(child);
      n.cardCount += child.cardCount;
      n.closedCount += child.closedCount;
      if (childStatus && (!status || STATUS_URGENCY[childStatus] > STATUS_URGENCY[status])) status = childStatus;
    }
    if (!n.card) n.status = status;
    return status;
  };
  rollup(root);
  return root;
}
