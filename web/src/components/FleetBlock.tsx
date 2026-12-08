import { createContext, useContext } from 'react';
import type { Block } from '../../../src/board/visualCatalog.ts';
import type { Card } from '../types.ts';

type Kind = 'card' | 'project';
export const VisualAccess = createContext<{ cards: readonly Pick<Card,'id'|'title'|'attachments'>[]; projects: readonly {id:string; name:string}[]; open:(kind:Kind,id:string)=>void } | null>(null);
type Native = Extract<Block,{type:'entity'|'evidence'|'diagram'|'timeline'|'series'|'screenshots'}>;
export function FleetBlock({block:b}: {block:Native}) {
  const access = useContext(VisualAccess);
  const card = (id:string) => access?.cards.find(c => c.id === id);
  const attachment = (id:string, att:string) => card(id)?.attachments.find(a => a.id === att);
  const link = (kind:Kind,id:string,label:string) => <button className="underline" type="button" onClick={() => access?.open(kind,id)}>{label}</button>;
  switch (b.type) {
    case 'entity': {
      const name = b.kind === 'card' ? card(b.id)?.title : access?.projects.find(p => p.id === b.id)?.name;
      return name ? link(b.kind,b.id,`${name} (${b.id})`) : <span>{b.id} · unavailable</span>;
    }
    case 'evidence': {
      const att = attachment(b.cardId,b.attachmentId);
      return <p>{b.claim} — {att ? link('card',b.cardId,`${att.name} on ${b.cardId}`) : `Evidence unavailable (${b.cardId}/${b.attachmentId})`}</p>;
    }
    case 'screenshots': return <div className="grid gap-2 sm:grid-cols-2">{[b.left,b.right].map((ref,i) => {
      const a = attachment(ref.cardId,ref.attachmentId);
      const file = a?.url.split('/').pop();
      const src = a && file && /^[a-zA-Z0-9_-][a-zA-Z0-9._-]*\.(png|jpe?g|webp)$/i.test(file) && /^image\/(png|jpeg|webp)$/.test(a.mimeType) && a.url === `/api/attachments/${ref.cardId}/${file}` ? a.url : undefined;
      return <figure key={i}>{src ? <img loading="lazy" alt={ref.caption} src={src}/> : <span>Image unavailable</span>}<figcaption>{ref.caption}</figcaption></figure>;
    })}</div>;
    case 'timeline': return <ol className="border-l pl-4 space-y-2">{b.milestones.map((m,i) => <li key={i}><strong>{m.at}</strong> · {m.label}</li>)}</ol>;
    case 'diagram': return <figure><figcaption>Paths between {b.nodes.join(', ')}</figcaption><ul>{b.edges.map((e,i) => <li key={i} className="flex flex-wrap gap-2 items-center py-1"><span className="rounded border px-2">{e.from}</span> → <span className="rounded border px-2">{e.to}</span>{e.label && <small>{e.label}</small>}</li>)}</ul></figure>;
    case 'series': {
      const values = b.samples.filter((v): v is number => v !== null);
      const min = Math.min(...values), max = Math.max(...values);
      const x = (i:number) => 5 + 290*i/Math.max(1,b.samples.length-1);
      const y = (v:number) => 55 - 50*(max === min ? 0.5 : (v-min)/(max-min));
      return <figure><figcaption>{b.unit} · every {b.intervalHours}h from {b.start}</figcaption><svg aria-hidden="true" viewBox="0 0 300 60" className="w-full max-h-32">{b.samples.map((v,i) => {
        const prev = b.samples[i-1];
        return v === null ? null : <g key={i}>{prev != null && <line x1={x(i-1)} y1={y(prev)} x2={x(i)} y2={y(v)} stroke="currentColor"/>}<circle cx={x(i)} cy={y(v)} r="2" fill="currentColor"/></g>;
      })}</svg><details><summary>Sample values</summary><ol>{b.samples.map((v,i) => <li key={i}>+{i*b.intervalHours}h: {v === null ? 'missing' : `${v} ${b.unit}`}</li>)}</ol></details></figure>;
    }
  }
}
