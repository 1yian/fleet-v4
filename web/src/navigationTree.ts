import { cardStatus, STATUS_URGENCY, type CardStatus } from "./cardStatus.ts";
import type { Card, Initiative, LaneConfig, RepoConfig } from "./types.ts";

type TreeCard = Pick<Card, "id" | "initiativeId" | "mate" | "title" | "state" | "holder" | "snoozeUntil" | "needs" | "project" | "host" | "runningSince">;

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
}

export const isClosed = (card: Pick<Card, "state">) => card.state === "done" || card.state === "canceled";

export function navigationTree(
  lanes: readonly LaneConfig[], cards: readonly TreeCard[], initiatives: readonly Initiative[],
  repos: readonly Pick<RepoConfig, "id" | "name" | "hostId">[], showClosed: boolean,
) {
  const mk = (key: string, title: string, extra?: Partial<NavNode>): NavNode => ({ key, title, children: [], cardCount: 0, closedCount: 0, ...extra });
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

  const projectsByMate = new Map<NavNode, Map<string | null, NavNode>>();
  const reposById = new Map(repos.map((repo) => [repo.id, repo]));
  const initById = new Map(initiatives.map((init, index) => [init.id, { init, index }]));
  const initByProject = new Map<NavNode, Map<string, NavNode>>();
  const now = Date.now();
  for (const c of cards) {
    const closed = isClosed(c);
    if (!showClosed && closed) continue;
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
    const leaf = mk(`card:${c.id}`, c.title, { card: c, status: cardStatus(c, now), cardCount: 1, closedCount: Number(closed) });
    const initiative = c.initiativeId ? initById.get(c.initiativeId)?.init : undefined;
    if (initiative?.mate === c.mate) {
      // A cross-project initiative is shown in each bucket with only that bucket's cards.
      let nodes = initByProject.get(group);
      if (!nodes) initByProject.set(group, nodes = new Map());
      let node = nodes.get(initiative.id);
      if (!node) {
        node = mk(`${group.key}:initiative:${initiative.id}`, initiative.title, { initiative });
        nodes.set(initiative.id, node);
      }
      node.children.push(leaf);
    } else {
      group.children.push(leaf);
    }
  }
  for (const [group, nodes] of initByProject) {
    const ordered = Array.from(nodes.entries()).sort(([a], [b]) => initById.get(a)!.index - initById.get(b)!.index);
    group.children = [...ordered.map(([, node]) => node), ...group.children];
  }
  for (const [mate, groups] of projectsByMate) {
    const projects = Array.from(groups.values()).filter((n) => n.project?.id !== null);
    projects.sort((a, b) => a.title.localeCompare(b.title) || a.key.localeCompare(b.key));
    mate.children = mate.children.concat(projects);
    const unassigned = groups.get(null);
    if (unassigned) mate.children.push(unassigned);
  }

  const rollup = (n: NavNode) => {
    for (const child of n.children) {
      rollup(child);
      n.cardCount += child.cardCount;
      n.closedCount += child.closedCount;
      if (child.status && (!n.status || STATUS_URGENCY[child.status] > STATUS_URGENCY[n.status])) n.status = child.status;
    }
  };
  rollup(root);
  return root;
}
