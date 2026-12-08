import { expect, test } from 'bun:test';
import type { EntryRecord } from '@earendil-works/pi-durable';
import { ChatTurnActivity, turnTranscript } from './turnState.ts';

const entry = (id: number, text: string) => ({ id, model: [{ role: 'assistant', content: [{ type: 'text', text }, { type: 'toolCall', name: 'bash', id: `tool-${id}` }] }] }) as unknown as EntryRecord;
test('live, interrupted and persisted snapshots share ordered visual identities', () => {
  const turn = new ChatTurnActivity(undefined, s => s);
  const entries = [entry(1, 'Finding.'), entry(2, 'Second finding.')];
  turn.observe(entries.slice(0,1));
  turn.visual({ blocks: [{ type: 'callout', body: 'First proof' }] });
  const interrupted = turn.blocks([])!;
  turn.observe(entries);
  turn.visual({ blocks: [{ type: 'callout', body: 'Second proof' }] });
  const final = turn.blocks([], { text: 'Interpretation.' })!;
  expect(final.map(b => b.type)).toEqual(['text','visual','text','visual','text']);
  expect(final.slice(0,2)).toEqual(interrupted);
  expect(JSON.parse(JSON.stringify(final))).toEqual(turn.blocks([], { text: 'Interpretation.' }));
  expect(turnTranscript(final)).toMatch(/Finding\.[\s\S]*First proof[\s\S]*Second finding[\s\S]*Second proof[\s\S]*Interpretation/);
});
