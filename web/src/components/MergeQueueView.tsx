import { useState } from 'react';
import type { MergeItem } from '../../../src/board/mergeQueue.ts';
import { api } from '../api.ts';

export function MergeQueueView({project, rows}: {project:string; rows:MergeItem[]}) {
  const [token,setToken] = useState('');
  const [error,setError] = useState('');
  const [busy,setBusy] = useState(false);
  async function change(id:string, action:string) {
    setBusy(true); setError('');
    try { await api.manageQueue(project,id,action,token.trim()); }
    catch(e) { setError(String(e)); } finally { setBusy(false); }
  }
  return <section><h2>Merge queue: {rows.length} · landing: {rows[0]?.id ?? '—'}</h2>
    {rows.length > 0 && <><input type="password" aria-label="Captain operator token" placeholder="Operator token to manage queue" value={token} onChange={e=>setToken(e.target.value)} />
    <ol>{rows.map((r,i)=><li key={r.id} className="flex gap-3 items-center break-all"><span>{i+1}. {r.id} · {r.phase}</span>
      {i>0 && <button disabled={busy || !token} onClick={()=>void change(r.id,'up')}>Move up</button>}
      {r.phase==='blocked' && <button disabled={busy || !token} onClick={()=>void change(r.id,'retry')}>Retry upstream</button>}
      <button disabled={busy || !token} onClick={()=>void change(r.id,'remove')}>Remove</button>
    </li>)}</ol></>}{error && <p role="alert">{error}</p>}
  </section>;
}
