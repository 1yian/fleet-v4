// Run `bun run build:web && bun e2e/visual-replies.ts` (set CHROME_PATH for system Chrome).
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import { createFleetInstance } from '../src/cli.ts';
import { ConfigStore } from '../src/config/store.ts';
import { RepoConfigSchema } from '../src/config/schema.ts';
import { startFleetHttpServer } from '../src/server/http.ts';
import type { LiveStreamState } from '../src/harness/runtime.ts';
import type { GenerativeUiSpec } from '../src/board/types.ts';
import { installFauxE2eProviders } from './fauxModels.ts';

const dir = mkdtempSync(join(tmpdir(),'fleet-visual-proof-')), home = join(dir,'home');
process.env.HOME = dir; // Diagnostics and shell startup must not inspect the operator's SSH config.
process.env.FLEET_HOME = home;
new ConfigStore(home).update({piAuthPath:join(home,'no-auth'),piTiersPath:join(home,'no-tiers')});
const question='Walk through the visual proof.', narration=['First, inspect the release.', 'Next, compare the samples.', 'Hold release for review.'];
const specs: GenerativeUiSpec[]=[];
const runtime=await createFleetInstance({fleetHome:home,peerDiscovery:false,startScheduler:false,beforeStart:inst=>installFauxE2eProviders(inst.router.models,{scenario:(text,round)=>{
  if(!text.includes(question)) return;
  const spec=specs[round];
  return spec ? fauxAssistantMessage([fauxText(narration[round]!),fauxToolCall('bash',{command:`fleet ui --spec '${JSON.stringify(spec)}'`})],{stopReason:'toolUse'}) : fauxAssistantMessage(narration[2]!);
}})});
const server=startFleetHttpServer(runtime,{host:'127.0.0.1',port:0}), base=`http://127.0.0.1:${server.port}`;
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH || chromium.executablePath()});
try {
  await runtime.start();
  runtime.configStore.upsertRepo(RepoConfigSchema.parse({id:'atlas',name:'Atlas workspace',path:dir}));
  const card=runtime.cards.create({title:'Release proof',body:'Isolated attachment fixture.',mate:'firstmate',project:'atlas',state:'held',holder:'captain'});
  const page=await browser.newPage();
  const ids:string[]=[];
  for(const name of ['stacked','lanes']) {
    await page.setContent(`<div style="display:flex;gap:8px;flex-direction:${name==='lanes'?'row':'column'}"><b>Build</b><b>Review</b></div>`);
    const bytes=await page.locator('div').screenshot();
    const res=await page.request.post(`${base}/api/cards/${card.id}/attachments`,{data:{name:name+'.png',mime:'image/png',contentBase64:bytes.toString('base64')}});
    assert(res.ok()); ids.push((await res.json()).card.attachments.at(-1).id);
  }
  const ref=(i:number,caption:string)=>({cardId:card.id,attachmentId:ids[i],caption});
  specs.push({title:'Evidence panel',blocks:[{type:'entity',kind:'card',id:card.id},{type:'entity',kind:'project',id:'atlas'},
    {type:'evidence',claim:'Original layout recorded',cardId:card.id,attachmentId:ids[0]},
    {type:'screenshots',left:ref(0,'Stacked rows'),right:ref(1,'Parallel lanes')},
    {type:'checklist',stateKey:'reviewed',items:[{id:'seen',label:'Evidence inspected'}]}]},
    {title:'Sequence panel',blocks:[{type:'diagram',nodes:['build','review'],edges:[{from:'build',to:'review',label:'requires review'}]},
    {type:'series',start:'2026-12-05T12:00:00Z',intervalHours:24,unit:'minutes',samples:[12,null,17]},
    {type:'timeline',milestones:[{at:'10:20 UTC',label:'Build completed'}]}]});
  const invalid=Bun.spawn([join(runtime.configStore.shimsDir,'mate','fleet'),'ui','--spec',JSON.stringify({blocks:[{type:'evidence',claim:'Missing proof',cardId:card.id,attachmentId:'absent'}]})],{env:{PATH:process.env.PATH,FLEET_HOME:home,FLEET_API_URL:base},stdout:'pipe'});
  const rejected=await new Response(invalid.stdout).text(); assert.notEqual(await invalid.exited,0);assert(rejected.includes(`Unavailable attachment: ${card.id}/absent`));
  console.log('AXI rejected nonexistent attachment:',card.id+'/absent');
  const streams:LiveStreamState[]=[];const unsubscribe=runtime.bus.subscribe(e=>{if(e.type==='chat.stream')streams.push(e.data.stream as LiveStreamState);});
  await page.goto(base); await page.locator('textarea').first().waitFor();
  const msg=await runtime.sendChatMessage('firstmate',question);unsubscribe();
  const publicParts=(blocks:typeof msg.turnContent)=>blocks?.filter(b=>b.type==='visual'||b.type==='text')??[];
  const labels=(blocks:typeof msg.turnContent)=>publicParts(blocks).map(b=>b.type==='text'?b.text:b.payload.title);
  const order=[narration[0],'Evidence panel',narration[1],'Sequence panel',narration[2]];
  assert.deepEqual(labels(msg.turnContent),order);
  const saved=runtime.getChatHistory('firstmate').find(m=>m.id===msg.id)!;
  assert.deepEqual(saved.turnContent,msg.turnContent);
  for(const n of [2,4])assert(streams.some(s=>JSON.stringify(labels(s.turnContent))===JSON.stringify(order.slice(0,n))));
  const live=streams.find(s=>labels(s.turnContent).length===4&&s.partialText===narration[2]);
  assert(live,'stream should publish both complete visuals and final text');
  assert.deepEqual(publicParts(live.turnContent).map(b=>b.partId),publicParts(saved.turnContent).slice(0,4).map(b=>b.partId));
  console.log('Live order:',[...labels(live.turnContent),live.partialText]);
  console.log('Saved parts:',publicParts(saved.turnContent).map(b=>[b.partId,b.type]));
  console.log('Fallback:',saved.text);assert(saved.text.includes('Stacked rows')&&saved.text.includes('requires review'));
  const checkbox=page.getByRole('button',{name:'Evidence inspected'});
  const patch=page.waitForResponse(r=>r.url().endsWith('/ui-state')&&r.request().method()==='PATCH');await checkbox.click(); assert((await patch).ok());
  const state=runtime.getChatHistory('firstmate').find(m=>m.id===msg.id)?.ui?.uiState;
  assert.deepEqual(state,{[publicParts(saved.turnContent)[1]!.partId+'/reviewed']:{seen:true}});console.log('Saved uiState:',state);
  for(const width of [390,1024]) {
    await page.setViewportSize({width,height:850});await page.reload();await checkbox.waitFor();
    const body=await page.locator('main').innerText();let pos=-1;for(const label of order){pos=body.indexOf(label!,pos+1);assert(pos>=0,`missing or misplaced ${label}`);}
    assert(await checkbox.locator('.line-through').count());
    await page.getByText('Sample values',{exact:true}).click();assert(await page.getByText('+24h: missing',{exact:true}).isVisible());
    for(const t of ['requires review','10:20 UTC · Build completed','stacked.png on '+card.id]) assert(await page.getByText(t,{exact:true}).isVisible(), `missing ${t}`);
    assert((await page.getByText('Original layout recorded',{exact:false}).last().innerText()).includes('stacked.png'));
    for(const caption of ['Stacked rows','Parallel lanes']){const img=page.getByRole('img',{name:caption});await img.scrollIntoViewIfNeeded();assert(await img.evaluate(async(el:HTMLImageElement)=>{await el.decode();return el.src.startsWith(location.origin+'/api/attachments/')&&el.naturalWidth>0;}));}
    await page.screenshot({path:join(dir,`chat-${width}.png`)});
    for(const [link,title] of [[`Release proof (${card.id})`,'Release proof'],['Atlas workspace (atlas)','Atlas workspace']] as const){await page.getByRole('button',{name:link,exact:true}).click();await page.getByRole('heading',{name:title,level:1,exact:true}).waitFor();await page.reload();await checkbox.waitFor();}
    console.log(`${width}px: order, state, images, disclosure, evidence, diagram, timeline, card/project navigation passed`);
  }
  console.log('Isolated proof:',dir,base);
} finally {await browser.close();server.stop(true);await runtime.stop();}
