import type { Card } from "../board/types.ts";
import type { HostConfig, RepoConfig } from "../config/schema.ts";
import type { DecisionLayer } from "../decisions/decide.ts";
import { probeHost } from "./hosts.ts";

export async function choosePlacement(card: Card, repo: RepoConfig, hosts: HostConfig[], reservations: () => Card[], decisions: DecisionLayer) {
  const probes = await Promise.all(hosts.filter(h => h.enabled).map(async host => ({ host, probe: await probeHost(host) })));
  const cards = reservations().filter(c => c.id !== card.id);
  const machines = probes.map(({host, probe}) => ({
    id: host.id, online: probe.reachable, platform: probe.platform, cpus: probe.cpus,
    load: probe.load ?? null, freeMemoryGb: probe.freeMemoryGb ?? null, sandbox: probe.tools.sandboxTool,
    tags: host.tags, maxWorkers: host.maxConcurrentWorkers,
    active: cards.filter(c => c.host === host.id && c.state === "running").map(c => ({id:c.id, project:c.project})),
    queued: cards.filter(c => c.host === host.id && c.state === "queued").length,
  }));
  const text = `${card.title}\n${card.body}`;
  const needs = {browser:/browser|chrom(?:e|ium)|playwright|screenshot/iu.test(text), macSandbox:/seatbelt|sandbox-exec/iu.test(text), linuxSandbox:/bwrap|bubblewrap/iu.test(text), cleoStack:repo.id === "cleo" && /local stack|database|postgres|redis/iu.test(text)};
  const occupancy = (m: typeof machines[number]) => (m.active.length + m.queued) / m.maxWorkers;
  const eligible = machines.filter(m => m.online && m.active.length < m.maxWorkers && (!repo.sandbox || m.sandbox) &&
    (needs.macSandbox === needs.linuxSandbox || m.platform === (needs.macSandbox ? "darwin" : "linux"))).sort((a,b) =>
    occupancy(a) - occupancy(b) || (a.load ?? 0)/a.cpus - (b.load ?? 0)/b.cpus || Number(b.id === repo.hostId) - Number(a.id === repo.hostId) || a.id.localeCompare(b.id));
  const original = eligible.find(m => m.id === card.host);
  if (original) return {host:original.id, reason:card.worktreePath ? "Resuming the existing worktree." : "Dispatch reservation is still eligible."};
  if (!eligible.length) return null;
  const choice = await decisions.decide<string>({
    id:"worker-placement", instructions:"Choose the eligible machine best suited to the card's needs, including browser, sandbox proof and local stack. Balance resource use. Preference is a tie breaker.",
    criteria:Object.fromEntries(eligible.map(m => [m.id, `Run on ${m.id}`])), abstain:"",
    state:{machines, needs, card:{title:card.title, body:card.body, project:repo.id, rigor:card.rigor ?? repo.rigor, preference:repo.hostId}},
  });
  const selected = choice.outcome === "answered" && eligible.find(m => m.id === choice.value);
  const m = selected || eligible[0]!;
  return {host:m.id, reason:`${selected ? `Selected by ${choice.source}` : "Least-loaded eligible machine (fallback)"}: ${m.platform}, ${m.active.length}/${m.maxWorkers} workers.`};
}
