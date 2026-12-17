import { cardStatus, type CardStatus } from "./cardStatus.ts";
import type { CardSnapshot, RepoConfig } from "./types.ts";

interface Prerequisite { id: string; title: string; exists: boolean; problem?: "canceled"; }
export interface NavNode {
  key: string; title: string; card?: CardSnapshot; project?: { id: string | null; hostId?: string };
  children: NavNode[]; status?: CardStatus;
  prerequisites?: Prerequisite[]; rail?: { depth: number; through: readonly number[]; incoming?: "straight" | "branch" | "end"; outgoing: boolean };
}

export const isClosed = (card: Pick<CardSnapshot, "state">) => card.state === "done" || card.state === "canceled";
const rowRank = (n: NavNode) => (n.status === "running" ? 0 : n.status === "captain" ? 1 : 2);
const compareCards = (a: NavNode, b: NavNode) => rowRank(a) - rowRank(b) || a.card!.createdAt - b.card!.createdAt || a.key.localeCompare(b.key);

function orderRows(rows: NavNode[]): NavNode[] {
  const owner = new Map<string, NavNode>();
  const outgoing = new Map<NavNode, NavNode[]>(), incoming = new Map<NavNode, number>();
  for (const row of rows) {
    outgoing.set(row, []); incoming.set(row, 0);
    if (row.card) owner.set(row.card.id, row);
  }
  const sorted = rows.toSorted(compareCards);
  for (const row of sorted) {
    for (const { id } of row.prerequisites ?? []) {
      const parent = owner.get(id);
      if (!parent) continue;
      outgoing.get(parent)!.push(row); incoming.set(row, incoming.get(row)! + 1);
    }
  }
  const ordered: NavNode[] = [], remaining = new Set(sorted);
  const branches: { row: NavNode; depth: number; through: readonly number[]; incoming: "straight" | "branch" | "end" }[] = [];
  while (remaining.size) {
    const branch = branches.pop();
    let next = branch?.row;
    if (!next) for (const row of remaining) if (incoming.get(row) === 0) { next = row; break; }
    if (!next) return ordered.concat([...remaining]);
    remaining.delete(next); ordered.push(next);
    for (const child of outgoing.get(next)!) incoming.set(child, incoming.get(child)! - 1);
    const children = outgoing.get(next)!.filter((child) => child.prerequisites?.length === 1);
    const depth = branch?.depth ?? 0, through = branch?.through ?? [];
    if (branch || children.length) next.rail = { depth, through, incoming: branch?.incoming, outgoing: children.length > 0 };
    if (children.length) {
      const childThrough = branch?.incoming === "branch" ? [...through, depth - 1] : through;
      if (children.length === 1) {
        branches.push({ row: children[0]!, depth, through: childThrough, incoming: "straight" });
      } else {
        for (let i = children.length - 1; i >= 0; i--) {
          branches.push({ row: children[i]!, depth: depth + 1, through: childThrough, incoming: i === children.length - 1 ? "end" : "branch" });
        }
      }
    }
  }
  return ordered;
}

function orderWithHistory(rows: NavNode[]): NavNode[] {
  const active: NavNode[] = [], history: NavNode[] = [];
  for (const row of rows) (row.card && isClosed(row.card) ? history : active).push(row);
  history.sort((a, b) => b.card!.updatedAt - a.card!.updatedAt || a.key.localeCompare(b.key));
  return orderRows(active).concat(history);
}

export function navigationTree(
  cards: readonly CardSnapshot[],
  repos: readonly Pick<RepoConfig, "id" | "name" | "hostId">[], showClosed = false,
) {
  const mk = (key: string, title: string, extra?: Partial<NavNode>): NavNode => ({ key, title, children: [], ...extra });
  const root = mk("workspace", "Workspace"), projects = new Map<string | null, NavNode>();
  for (const repo of repos) {
    projects.set(repo.id, mk(`project:${JSON.stringify(repo.id)}`, repo.name, { project: { id: repo.id, hostId: repo.hostId } }));
  }
  const cardsById = new Map<string, CardSnapshot>();
  for (const c of cards) { const prev = cardsById.get(c.id); if (!prev || c.updatedAt >= prev.updatedAt) cardsById.set(c.id, c); }
  const now = Date.now();
  for (const c of cardsById.values()) {
    const closed = isClosed(c);
    if (closed && !showClosed) continue;
    let group = projects.get(c.project);
    if (!group) projects.set(c.project, group = mk(`project:${JSON.stringify(c.project)}`, c.project ?? "No project", { project: { id: c.project } }));
    const leaf = mk(`card:${c.id}`, c.title, { card: c, status: cardStatus(c, now) });
    if (!closed) {
      leaf.prerequisites = [...new Set(c.needs)].flatMap((id): Prerequisite[] => {
        const need = cardsById.get(id);
        if (need?.state === "done" || need?.watch) return [];
        const problem = need?.state === "canceled" ? "canceled" : undefined;
        return [{ id, title: need?.title ?? id, exists: !!need, problem }];
      });
    }
    group.children.push(leaf);
  }
  for (const group of projects.values()) group.children = orderWithHistory(group.children);
  root.children = [...projects.values()].sort((a, b) => Number(a.project!.id === null) - Number(b.project!.id === null) || a.title.localeCompare(b.title) || a.key.localeCompare(b.key));
  return root;
}
