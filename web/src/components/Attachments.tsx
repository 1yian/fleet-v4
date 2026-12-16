import { Paperclip, X } from 'lucide-react';
import { useRef, type DragEvent, type ClipboardEvent } from 'react';
import { fileSize, imagePreview, type Attachment } from '../../../src/attachments.ts';
import type { useComposerDraft } from '../composerDrafts.ts';

type Composer = ReturnType<typeof useComposerDraft>;
export function attachmentEvents(upload: Composer['upload']) {
  return {
    onDragOver(e: DragEvent) { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); },
    onDrop(e: DragEvent) { if (e.dataTransfer.files.length) { e.preventDefault(); void upload([...e.dataTransfer.files]); } },
    onPaste(e: ClipboardEvent) {
      const files = e.clipboardData.files.length ? [...e.clipboardData.files]
        : [...e.clipboardData.items].flatMap(item => item.getAsFile() ?? []);
      if (!files.length) return;
      if (!e.clipboardData.getData('text/plain')) e.preventDefault();
      void upload(files);
    },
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
export function ReplyField({composer, label, placeholder}: {composer: Composer; label: string; placeholder: string}) {
  const {draft,remove,setDraft,restoreCursor} = composer;
  return <div className="w-full">
    <AttachmentChips files={draft.files} remove={remove}/>
    <div className="flex items-center gap-2">
      <AttachmentPicker composer={composer}/>
      <input aria-label={label} ref={restoreCursor} value={draft.text} onChange={e => setDraft(e.target.value)} placeholder={placeholder}
        className="w-full bg-transparent text-[13.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"/>
    </div>
  </div>;
}
export function AttachmentPicker({composer}: {composer: Composer}) {
  const input = useRef<HTMLInputElement>(null);
  return <><input hidden ref={input} type="file" multiple onChange={e => { void composer.upload([...e.target.files ?? []]); e.target.value = ''; }}/>
    <button type="button" className="fleet-press fleet-attach inline-grid place-items-center rounded-full p-1 hover:bg-[var(--bg-hover)] cursor-pointer" aria-label="Attach files" title="Attach files" onClick={() => input.current?.click()}><Paperclip size={17}/></button>
    {!!composer.draft.uploading && <small role="status">Uploading…</small>}{composer.draft.error && <small role="alert">{composer.draft.error}</small>}</>;
}
