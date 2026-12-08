import { afterEach,beforeEach,expect,test } from 'bun:test';
import { mkdtempSync,mkdirSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CardStore } from './store.ts';
import { EventBus } from './bus.ts';
let home:string,board:CardStore;
beforeEach(()=>{home=mkdtempSync(join(tmpdir(),'fleet-triggers-'));mkdirSync(join(home,'board'));board=new CardStore(home,new EventBus());});
afterEach(()=>{board.close();rmSync(home,{recursive:true,force:true});});
const tick=(now:number,exitCode=0)=>board.triggers.tick(async()=>({exitCode,stdout:'raw',stderr:''}),()=>'<redacted>',()=>now);
test('missed intervals coalesce, occurrence and wake survive reopen',async()=>{
  const t=board.triggers.add('firstmate',{when:'every:1m',note:'ready',repeat:true},0);
  board.close();board=new CardStore(home,new EventBus());await tick(900000);await tick(900000);
  expect(board.triggers.get(t.id).fires).toBe(1);expect(board.nextWakeBatch('firstmate')?.notes).toEqual(['ready']);
});
test('checks back off, scrub output and expire without waking',async()=>{
  const t=board.triggers.add('a',{when:'check:false',every:'1s',until:'3s',note:'ready'},0);
  await tick(0,1);expect(board.triggers.get(t.id).next).toBe(2000);expect(board.triggers.log(t.id)[0]?.['tail']).toBe('<redacted>');await tick(3000);expect(board.triggers.get(t.id).state).toBe('expired');expect(board.nextWakeBatch('a')).toBeNull();
});
test('board event dispatch and cursor commit together, creates Keep/Pause FYI',async()=>{
  const t=board.triggers.add('a',{when:'event:card.done project=p',do:'dispatch',project:'p',note:'follow up',body:'Review {{event.card.id}}',repeat:true});
  expect(board.listInbox()[0]?.cardUi?.actions.map(a=>a.label)).toEqual(['Keep','Pause']);
  const c=board.create({mate:'a',project:'p',title:'source',body:''});board.closeCard(c.id,'done','a');
  board.close();board=new CardStore(home,new EventBus());await tick(Date.now());await tick(Date.now());
  expect(board.triggers.get(t.id).fires).toBe(1);expect(board.list().filter(x=>x.body===`Review ${c.id}`)).toHaveLength(1);
});
test('links suppress stale chase only until first fire; owners isolated',async()=>{
  const c=board.create({mate:'a',holder:'a',state:'held',createdBy:'a',title:'wait',body:''});const now=Date.now();
  const t=board.triggers.add('a',{when:'every:1m',note:'ready',link:[c.id],repeat:true},now);
  expect(()=>board.triggers.manage(t.id,'pause','b')).toThrow();expect(board.triggers.list('b')).toEqual([]);
  const chase=()=>board.enqueueStaleChases(()=>null,{baseMs:1,now:now+10000});expect(chase()).toBe(0);await tick(now+60000);expect(chase()).toBe(1);
});
