// No daemon, shell tool, or board backend. Only `run` opens provider credentials.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomInt, randomUUID } from 'node:crypto';
import type { Context } from '@earendil-works/pi-ai';
import { FleetConfigSchema } from '../../src/config/schema.ts';
import { ModelRouter } from '../../src/router/modelRouter.ts';
import { ChatTurnActivity, turnTranscript, type ChatTurnBlock } from '../../src/harness/turnState.ts';
import { checkVisualRefs, visualError, VisualSpec } from '../../src/board/visualCatalog.ts';
import type { GenerativeUiSpec } from '../../src/board/types.ts';
import fixture from './fixture.json';

export const arms = ['baseline','prompt-only','inline'] as const;
type Arm = typeof arms[number];
const providers = ['anthropic','openai-codex','xai'];
type Trial = { id:string; arm:Arm; provider:string; repetition:number; case:number };
const json = (file:string,v:unknown) => writeFileSync(file,JSON.stringify(v,null,2)+'\n');
const read = <T>(file:string):T => JSON.parse(readFileSync(file,'utf8'));
function shuffle<T>(a:T[]) { for(let i=a.length-1;i>0;i--){const j=randomInt(i+1);[a[i],a[j]]=[a[j]!,a[i]!];} return a; }
function prepare(dir:string) {
  mkdirSync(dir,{recursive:true}); mkdirSync(join(dir,'private')); mkdirSync(join(dir,'review'));
  const trials: Trial[] = [];
  for(const provider of providers) for(const repetition of [1,2]) for(const [i] of fixture.prompts.entries()) for(const arm of arms) trials.push({provider,repetition,case:i+1,arm,id:randomUUID()});
  json(join(dir,'private/trials.json'),shuffle(trials));
  json(join(dir,'fixture.json'),fixture);
  execFileSync('tar',['-xzf',join(import.meta.dir,'packet.tar.gz'),'-C',dir,'private/baseline-renderer.tsx',...arms.map(arm=>`private/${arm}.json`)]);
  const groups=trials.filter(t=>t.arm==='inline').map(t=>({question:fixture.prompts[t.case-1], replies:shuffle(trials.filter(o=>o.case===t.case && o.provider===t.provider && o.repetition===t.repetition).map(o=>o.id))}));
  json(join(dir,'review/groups.json'),groups);
  json(join(dir,'review/ballots.json'),groups.map(g=>({...g,ranking:[],reason:'', answers:g.replies.map(id=>({id,grounded:null,formatFit:null,clearWithoutUI:null,redundant:null,lookupSeconds:null,firstUsefulPart:null,misplacedParts:null,duplicateParts:null,replayLoss:null,approvalSideEffect:null,keyboardOK:null,narrowOK:null}))})));
  console.log(`${trials.length} blinded trial slots prepared; no model results. Gemini: not evaluated (not configured).`);
}
const nativeTypes=new Set(['entity','evidence','diagram','series','timeline','screenshots']);
export function assess(arm:Arm,spec:unknown) {
  if(arm==='baseline') return Array.isArray((spec as GenerativeUiSpec)?.blocks) ? undefined : 'Expected blocks array';
  const issue=visualError(spec); if(issue) return issue;
  try {
    function check(blocks:GenerativeUiSpec['blocks']) {
      for(const b of VisualSpec.parse({blocks}).blocks){if(nativeTypes.has(b.type)) throw Error('Unsupported block'); if(b.type==='tabs') for(const t of b.tabs) check(t.blocks);}
    }
    const blocks=(spec as GenerativeUiSpec).blocks;
    if(arm==='prompt-only') check(blocks);
    else checkVisualRefs(blocks,{entity:(k,id)=>k==='project'?id==='atlas':['c-12','c-13'].includes(id),attachment:(c,id,img)=>c==='c-13' && fixture.toolResults['fleet card c-13'].artifacts.includes(id) && (!img || ['layout-a','layout-b'].includes(id))});
  } catch { return 'Unavailable reference or unsupported block'; }
}
async function main(){
  const [cmd,dir,modelKey] = process.argv.slice(2);
  if(cmd==='prepare' && dir) return prepare(dir);
  if(!['models','run'].includes(cmd??'')) throw Error('Use prepare DIR | models | run DIR PROVIDER/MODEL');
  const router=new ModelRouter(FleetConfigSchema.parse({piAuthPath:process.env.PI_AUTH_PATH}));
  const models=await router.models.getAvailable();
  if(cmd==='models') {for(const m of models.filter(m=>providers.some(p=>m.provider===p || (p==='anthropic' && m.provider.startsWith('anthropic-'))))) console.log(`${m.provider}/${m.id}`); return;}
  const m=models.find(m=>`${m.provider}/${m.id}`===modelKey); if(!dir || !m) throw Error('Specify a model listed by models');
  const provider=m.provider.startsWith('anthropic-')?'anthropic':m.provider;
  if(!providers.includes(provider)) throw Error('Provider not in protocol');
  const lock=join(dir,`private/${provider}.model`); if(existsSync(lock) && readFileSync(lock,'utf8')!==modelKey) throw Error('Different model already pinned'); writeFileSync(lock,modelKey!);
  const trials=read<Trial[]>(join(dir,'private/trials.json'));
  const {prompts,...state}=read<typeof fixture>(join(dir,'fixture.json'));
  for(const t of trials.filter(t=>t.provider===provider)) {
    const out=join(dir,`private/${t.id}.json`); if(existsSync(out) && read<{status:string}>(out).status!=='error') continue;
    const p=read<{mate:string;guide:string}>(join(dir,`private/${t.arm}.json`));
    const ctx:Context={ systemPrompt:p.mate+'\nThis is a frozen simulation. All available state follows. Do not run commands. fleet_ui is the adapter for fleet ui --guide/--spec. No other actions are available.\n'+JSON.stringify(state), messages:[{role:'user',content:prompts[t.case-1]!,timestamp:Date.parse(fixture.asOf)}],tools:[{name:'fleet_ui',description:'Read the guide or submit a native spec as JSON text.',parameters:{type:'object',properties:{guide:{type:'boolean'},spec:{type:'string'}},additionalProperties:false}}]};
    const start=performance.now(), parts:ChatTurnBlock[]=[], issues:string[]=[];
    const presentedAtMs:number[]=[];
    const visualTurn=new ChatTurnActivity(undefined,s=>s);
    let firstEvidenceMs:number|null=null, pending:GenerativeUiSpec|undefined, errorMessage:string|undefined, status='round-limit', attempts=0, totalTokens=0;
    for(let round=0;round<4;round++) {
      const signal=AbortSignal.timeout(90000);
      let reply;
      try { reply=await router.models.completeSimple(m,ctx,{maxTokens:1200,signal}); }
      catch {
        if(!signal.aborted) throw Error(`Provider transport failed on ${t.id}; resume with the same command.`);
        status='timeout'; issues.push('Provider call timed out'); break;
      }
      ctx.messages.push(reply); totalTokens+=reply.usage.output;
      const failure=signal.aborted || reply.stopReason==='aborted' ? 'timeout' : reply.stopReason==='error' ? 'error' : undefined;
      for(const b of reply.content) {
        if(b.type==='text' && b.text.trim()) { parts.push({type:'text',text:b.text}); presentedAtMs.push(Math.round(performance.now()-start)); firstEvidenceMs??=Math.round(performance.now()-start); }
        if(b.type!=='toolCall' || failure) continue;
        let result=p.guide,error=false;
        if(!b.arguments.guide){attempts++;try {
          const spec=JSON.parse(String(b.arguments.spec)) as GenerativeUiSpec; const issue=assess(t.arm,spec);if(issue) throw Error(issue);
          if(t.arm==='inline') {visualTurn.visual(spec);parts.push(visualTurn.blocks([])!.at(-1)!);presentedAtMs.push(Math.round(performance.now()-start));firstEvidenceMs??=Math.round(performance.now()-start);}else pending=spec;
          result='Visual attached.';
        }catch(e){result=e instanceof SyntaxError?'Invalid JSON':String(e);issues.push(result);error=true;}}
        ctx.messages.push({role:'toolResult',toolCallId:b.id,toolName:b.name,content:[{type:'text',text:result}],isError:error,timestamp:Date.now()});
      }
      if(failure){status=failure;errorMessage=reply.errorMessage;issues.push(failure==='timeout'?'Provider call timed out':'Provider returned an error');break;}
      if(reply.stopReason!=='toolUse'){status=reply.stopReason;break;}
    }
    if(pending) presentedAtMs.push(Math.round(performance.now()-start));
    json(out,{...t,modelKey,status,errorMessage,parts,pending,transcript:turnTranscript(parts),attempts,issues,presentedAtMs,firstPublicOutputMs:firstEvidenceMs,totalTokens,elapsedMs:Math.round(performance.now()-start)});
  }
}
if(import.meta.main) await main();
