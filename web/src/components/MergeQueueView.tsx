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
  const active = rows.filter(row => row.phase !== 'pending');
  const disabled = busy || !token.trim();
  return <section><h2>Merge queue: {rows.length} · next: {active[0]?.id ?? '—'}</h2>
    {rows.length > 0 && <><input type="password" aria-label="Captain operator token" placeholder="Operator token to manage queue" value={token} onChange={e=>setToken(e.target.value)} />
    <ul>{rows.map((row, index) => {
      const reorderable = row.phase !== 'pending' && row.phase !== 'builder';
      return <li key={row.id} className="flex flex-wrap gap-3 items-center break-all">
        <span>{row.phase !== 'pending' && `#${index + 1} · `}{row.id} · {row.phase}</span>
        {reorderable && index > 0 && !(index === 1 && active[0]?.phase === 'builder') && <button disabled={disabled} onClick={() => void change(row.id, 'up')}>Move up</button>}
        {reorderable && index < active.length - 1 && <button disabled={disabled} onClick={() => void change(row.id, 'down')}>Move down</button>}
        {(row.phase === 'builder' || (row.phase === 'ready' && index < active.length - 1)) && <button disabled={disabled} onClick={() => void change(row.id, 'yield')}>Yield</button>}
        {row.phase === 'blocked' && <button disabled={disabled} onClick={() => void change(row.id, 'retry')}>Retry upstream</button>}
        <button disabled={disabled} onClick={() => void change(row.id, 'remove')}>Remove</button>
      </li>;
    })}</ul></>}{error && <p role="alert">{error}</p>}
  </section>;
}
