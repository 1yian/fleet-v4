import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, statSync, utimesSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { attachmentRoute, cleanupAttachments } from './attachments.ts';
import { remoteCleanupScript, remoteUploadScript, rewriteAttachmentRefs } from '../runner/hosts.ts';
import type { Attachment } from '../attachments.ts';

const url = 'http://localhost/api/attachments';
test('upload, preview and expire a private attachment', async () => {
  const root = mkdtempSync(join(tmpdir(),'attachments-test-'));
  try {
    const data = new FormData(); data.set('file',new File(['screenshot'], '../danger name.png',{type:'image/png'}));
    const upload = (origin: string) => attachmentRoute(new Request(url,{method:'POST',headers:{Origin:origin},body:data}),undefined,root);
    expect((await upload('https://different.site')).status).toBe(403);
    expect((await attachmentRoute(new Request(url,{method:'POST',headers:{Origin:'http://localhost'}, body:'wrong'}),undefined,root)).status).toBe(415);
    const result = await upload('http://localhost');
    expect(result.status).toBe(201);
    const f = await result.json() as Attachment;
    expect(f.path).toBe(join(root,f.id,'danger_name.png'));
    expect(await Bun.file(f.path).text()).toBe('screenshot');
    expect(statSync(f.path).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(f.path)).mode & 0o777).toBe(0o700);
    let copied = 0;
    const rewritten = await rewriteAttachmentRefs("Read "+f.path+" then compare "+f.path, async (path,name) => {
      copied++; expect(path).toBe(f.path); return "/remote/tmp/"+name;
    },root);
    expect(copied).toBe(1);
    expect(rewritten).toBe("Read /remote/tmp/danger_name.png then compare /remote/tmp/danger_name.png");
    const preview = () => attachmentRoute(new Request(url+'/'+f.id),f.id,root);
    expect((await preview()).headers.get('Content-Type')).toBe('image/png');
    expect((await attachmentRoute(new Request(url,{headers:{'Sec-Fetch-Site':'same-site'}}),f.id,root)).status).toBe(403);
    cleanupAttachments(Date.now(),root);
    expect(await (await preview()).text()).toBe('screenshot');
    cleanupAttachments(Date.now()+8*86400000,root);
    expect((await preview()).status).toBe(404);
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test('remote receiver saves binary stdin privately under remote TMPDIR and expires old transfers', async () => {
  const root = mkdtempSync(join(tmpdir(),'remote-attachments-'));
  try {
    const env = {...process.env,TMPDIR:root};
    const bytes = new Uint8Array([0,255,99]);
    const proc = Bun.spawn(['/bin/sh','-c',remoteUploadScript('example.png')],{env,stdin:new Blob([bytes]),stdout:'pipe'});
    expect(await proc.exited).toBe(0);
    const path = await new Response(proc.stdout).text();
    expect(path.startsWith(root+'/')).toBe(true);
    expect(await Bun.file(path).bytes()).toEqual(bytes);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    utimesSync(dirname(path),1,1);
    expect(Bun.spawnSync(['/bin/sh','-c',remoteCleanupScript],{env}).exitCode).toBe(0);
    expect(existsSync(path)).toBe(false);
  } finally { rmSync(root,{recursive:true,force:true}); }
});
