import { createRoot } from 'react-dom/client';
import { MarkdownProse } from '../../web/src/components/ChatView.tsx';
import { GenerativeUI } from '../../web/src/components/GenerativeUI.tsx';
import { VisualAccess } from '../../web/src/components/FleetBlock.tsx';
import type { ChatTurnBlock } from '../../src/harness/turnState.ts';
import type { GenerativeUiSpec } from '../../src/board/types.ts';
import fixture from './fixture.json';

const {question,parts,pending}=JSON.parse(document.querySelector('#data')!.textContent!) as {question:string;parts:ChatTurnBlock[];pending?:GenerativeUiSpec};
const cards=['c-12','c-13'].map((id,i)=>({id,title:i?'Release':'Bound retries',attachments:i?fixture.toolResults['fleet card c-13'].artifacts.map(k=>({id:k,name:k,size:0,createdAt:0,mimeType:'image/png',url:`/api/attachments/c-13/${k}.png` })):[]}));
// File-only replay: map the two registered synthetic images to bundled raster assets.
new MutationObserver(() => document.querySelectorAll<HTMLImageElement>('img[src^="/api/attachments/c-13/layout-"]').forEach(img=>{
  const file=img.getAttribute('src')?.split('/').pop();
  if(file==='layout-a.png'||file==='layout-b.png') img.src=file;
})).observe(document.body,{subtree:true,childList:true});
createRoot(document.querySelector('main')!).render(<VisualAccess.Provider value={{cards,projects:[{id:'atlas',name:'Atlas'}],open:(kind,id)=>{document.querySelector('output')!.textContent=`${kind}: ${id}`;}}}><h1>{question}</h1>{parts.map((b,i)=>b.type==='text'?<MarkdownProse key={i} text={b.text}/>:b.type==='visual'?<GenerativeUI key={b.partId} spec={b.payload}/>:null)}{pending && <GenerativeUI spec={pending}/>}<output/></VisualAccess.Provider>);
