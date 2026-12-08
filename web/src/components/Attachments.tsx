import { Paperclip, X } from 'lucide-react';
import { useRef, type DragEvent, type ClipboardEvent } from 'react';
import { fileSize, imagePreview, type Attachment } from '../../../src/attachments.ts';
import type { useComposerDraft } from '../composerDrafts.ts';

type Composer = ReturnType<typeof useComposerDraft>;
export function attachmentEvents(upload: Composer['upload']) {
  return {
    onDragOver(e: DragEvent) { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); },
    onDrop(e: DragEvent) { if (e.dataTransfer.files.length) { e.preventDefault(); void upload([...e.dataTransfer.files]); } },
    onPaste(e: ClipboardEvent) { if (e.clipboardData.files.length) { e.preventDefault(); void upload([...e.clipboardData.files]); } },
  };
}
export function AttachmentChips({files,remove}: {files?: Attachment[]; remove?: (id: string) => void}) {
  return files?.length ? <div className="flex flex-wrap gap-1 py-1">{files.map(f => {
    const url = `/api/attachments/${encodeURIComponent(f.id)}`;
    return <span key={f.id} className="inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-xs">
      {imagePreview(f.type) && <img src={url} alt="" loading="lazy" className="h-8 w-8 rounded object-cover" />}
      <a href={url} download={f.name}>{f.name} · {fileSize(f.size)}</a>
      {remove && <button type="button" aria-label={`Remove ${f.name}`} onClick={() => remove(f.id)}><X size={14}/></button>}
    </span>;
  })}</div> : null;
}
export function AttachmentPicker({composer}: {composer: Composer}) {
  const input = useRef<HTMLInputElement>(null);
  return <><input hidden ref={input} type="file" multiple onChange={e => { void composer.upload([...e.target.files ?? []]); e.target.value = ''; }}/>
    <button type="button" className="rounded p-1 hover:bg-[var(--bg-hover)]" aria-label="Attach files" title="Attach files" onClick={() => input.current?.click()}><Paperclip size={17}/></button>
    {!!composer.draft.uploading && <small role="status">Uploading…</small>}{composer.draft.error && <small role="alert">{composer.draft.error}</small>}</>;
}
