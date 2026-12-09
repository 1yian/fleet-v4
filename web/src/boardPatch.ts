import type { BootstrapPayload, CaptainDecision, Card, Initiative, FleetPulse, LiveBusEvent } from './types.ts';

function upsert<T extends { id: string; updatedAt: number }>(rows: T[], changed: T) {
  return [changed, ...rows.filter(r => r.id !== changed.id)].sort((a,b) => b.updatedAt-a.updatedAt);
}
export function patchBoard(data: BootstrapPayload, event: LiveBusEvent & {pulse?: FleetPulse}): BootstrapPayload {
  const initiative = event.data.initiative as Initiative | undefined;
  if (event.type === 'initiative.updated' && initiative) return {...data, initiatives: upsert(data.initiatives, initiative)};
  const card = event.data.card as Card | undefined;
  if (!card) return data;
  const cards = upsert(data.cards, card);
  const held = cards.filter(c => c.state === 'held' && c.holder === 'captain');
  const now = Date.now();
  const decision = event.data.decision as Omit<CaptainDecision, 'card'> | undefined;
  const captainDecisions = data.captainDecisions ?? [];
  return {...data, cards, pulse:event.pulse ?? data.pulse,
    captainDecisions: decision && !captainDecisions.some(d => d.seq === decision.seq) ? [...captainDecisions, {...decision, card}] : captainDecisions,
    inbox: held.filter(c => !c.snoozeUntil || c.snoozeUntil <= now), snoozed: held.filter(c => c.snoozeUntil && c.snoozeUntil > now)};
}
