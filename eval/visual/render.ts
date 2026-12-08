import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import type { ChatTurnBlock } from '../../src/harness/turnState.ts';
import type { GenerativeUiSpec } from '../../src/board/types.ts';
import fixture from './fixture.json';

const dir=resolve(process.argv[2]??'');
const review=join(dir,'review'), priv=join(dir,'private');
const trials=JSON.parse(readFileSync(join(priv,'trials.json'),'utf8')) as {id:string;arm:string;case:number}[];
const smoke=process.argv[3]==='--smoke';
const dest=smoke?join(dir,'synthetic-smoke'):review;
mkdirSync(dest,{recursive:true});
const dist=join(priv,'styles');execFileSync('bun',['run','build:web','--outDir',dist],{stdio:'ignore'});
const css=readdirSync(join(dist,'assets')).filter(f=>f.endsWith('.css')).map(f=>readFileSync(join(dist,'assets',f),'utf8')).join('\n');
writeFileSync(join(dest,'theme.css'),css);
// Pin the original permissive end renderer for the historical baseline arm.
for(const old of [true,false]) {
 const entry=resolve('eval/visual/view.tsx');
 const build=await Bun.build({entrypoints:[entry],target:'browser',format:'iife',minify:true,define:{'process.env.NODE_ENV':'"production"'},plugins:old?[{name:'baseline',setup(b){b.onLoad({filter:/GenerativeUI\.tsx$/},({path})=>({contents:readFileSync(join(priv,'baseline-renderer.tsx'),'utf8'),loader:'tsx',resolveDir:resolve(path,'..')}));}}]:[]});
 if(!build.success) throw Error(build.logs.join('\n')); writeFileSync(join(dest,old?'surface-1.js':'surface-2.js'),await build.outputs[0]!.text());
}
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH || chromium.executablePath()});
try {
 const page=await browser.newPage();await page.route(/^https?:/,route=>route.abort());
 // Two explicitly synthetic screenshots, constructed only from the fixture descriptions.
 for(const [id,flow] of [['layout-a','column'],['layout-b','row']] as const){await page.setContent(`<div style="display:flex;gap:4px;flex-direction:${flow};width:240px;font:14px system-ui">${['Build','Review'].map(v=>`<b style="padding:12px;background:#ddd">${v}</b>`).join('')}</div>`);await page.locator('div').screenshot({path:join(dest,id+'.png')});}
 let count=0;
 for(const t of trials) {
   if(smoke && (t.case!==16 || count>0)) continue;
   const path=join(priv,t.id+'.json'); if(!smoke && !existsSync(path)) continue;
   const id=smoke?'example':t.id;
   const sample={blocks:[{type:'screenshots',left:{cardId:'c-13',attachmentId:'layout-a',caption:'Stacked rows'},right:{cardId:'c-13',attachmentId:'layout-b',caption:'Side by side lanes'}}]};
   const row=smoke?{parts:[{type:'text',text:'Synthetic plumbing example — not a model reply.'}],pending:sample,transcript:'Stacked rows / side by side lanes.'}:JSON.parse(readFileSync(path,'utf8')) as {status?:string;parts:ChatTurnBlock[];pending?:GenerativeUiSpec;transcript:string};
   if('status' in row && row.status==='error') continue; // Resumable provider failure, not a reviewable reply.
   const question=fixture.prompts[t.case-1];const data=JSON.stringify({question,parts:row.parts,pending:row.pending}).replaceAll('<','\\u003c');
   writeFileSync(join(dest,id+'.txt'),`${question}\n\n${row.transcript}\n`);
   writeFileSync(join(dest,id+'.html'),`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; connect-src 'none'"><link rel="stylesheet" href="theme.css"><style>main{max-width:48rem;margin:auto;padding:1rem}main>*{margin-bottom:1rem}h1{font-weight:bold}body{background:var(--bg-canvas);color:var(--text-primary)}</style><main></main><script type="application/json" id="data">${data}</script><script src="surface-${!smoke&&t.arm==='baseline'?1:2}.js"></script>`);
   for(const w of [390,1024]) {await page.setViewportSize({width:w,height:700}); await page.goto(pathToFileURL(join(dest,id+'.html')).href);await page.locator('h1').waitFor();await page.evaluate(()=>Promise.all([...document.images].map(img=>img.decode())));await page.screenshot({path:join(dest,`${id}-${w}.png`),fullPage:true});}
   count++;
 }
 console.log(`${count} ${smoke?'synthetic (not scored)':'model'} reply packets in ${basename(dest)}`);
}finally{await browser.close();}
