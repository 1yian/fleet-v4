import { useCallback, useSyncExternalStore } from "react";

import type { Attachment } from "../../src/attachments.ts";
export type DraftKey = `${"chat" | "card"}:${string}`;
type Draft = { readonly text: string; files?: Attachment[]; uploading?: number; error?: string };
type Entry = { draft: Draft; timer?: ReturnType<typeof setTimeout>; listeners: Set<() => void> };
const storageKey = (key: DraftKey) => `fleet-composer-draft:${key}`;
const storageKinds = ["sessionStorage", "localStorage"] as const;
const emptyDraft: Draft = { text: "" };

type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function createDraftStore(getStorage: (kind: typeof storageKinds[number]) => DraftStorage, debounceMs = 300) {
  const entries = new Map<DraftKey, Entry>();

  function entryFor(key: DraftKey): Entry {
    let entry = entries.get(key);
    if (!entry) {
      let text = "";
      let files: Attachment[] | undefined;
      for (const kind of storageKinds) {
        try {
          const saved = getStorage(kind).getItem(storageKey(key));
          const raw = getStorage(kind).getItem(`${storageKey(key)}:files`);
          if (saved !== null || raw !== null) { text = saved ?? ""; files = raw ? JSON.parse(raw) : undefined; break; }
        } catch { /* Storage may be unavailable. */ }
      }
      entry = { draft: { text, files }, listeners: new Set() };
      entries.set(key, entry);
    }
    return entry;
  }

  function flush(key: DraftKey, entry: Entry) {
    clearTimeout(entry.timer);
    entry.timer = undefined;
    const { text } = entry.draft;
    for (const kind of storageKinds) {
      try {
        if (entry.draft.files?.length) getStorage(kind).setItem(`${storageKey(key)}:files`, JSON.stringify(entry.draft.files));
        else getStorage(kind).removeItem(`${storageKey(key)}:files`);
        if (text === "") getStorage(kind).removeItem(storageKey(key));
        else getStorage(kind).setItem(storageKey(key), text);
      } catch { /* Keep the in-memory draft if storage is blocked or full. */ }
    }
  }

  return {
    getDraft: (key: DraftKey) => entryFor(key).draft,
    subscribe(key: DraftKey, listener: () => void) {
      const { listeners } = entryFor(key);
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    setDraft(key: DraftKey, text: string, expected?: Draft, patch?: Partial<Draft>) {
      const entry = entryFor(key);
      if (expected && entry.draft !== expected) return;
      if (!patch && entry.draft.text === text) {
        // An empty composer should also remove any stale persisted copy.
        if (text === "") flush(key, entry);
        return;
      }
      const next = { ...entry.draft, text, ...patch };
      entry.draft = next;
      if (text === "") flush(key, entry); // Cancel the pending write and clear storage before dispatch.
      else {
        clearTimeout(entry.timer);
        entry.timer = setTimeout(() => flush(key, entry), debounceMs);
      }
      for (const listener of entry.listeners) listener();
      return next;
    },
    flushPending() {
      for (const [key, entry] of entries) if (entry.timer !== undefined) flush(key, entry);
    },
  };
}

const store = createDraftStore((kind) => window[kind]);
// In-app navigation keeps the timer alive. A document reload might not.
if (typeof window !== "undefined") window.addEventListener("pagehide", store.flushPending);

export function useComposerDraft(key: DraftKey) {
  const subscribe = useCallback((listener: () => void) => store.subscribe(key, listener), [key]);
  const getSnapshot = useCallback(() => store.getDraft(key), [key]);
  const draft = useSyncExternalStore(subscribe, getSnapshot, () => emptyDraft);
  const setDraft = useCallback((text: string, expected?: Draft, patch?: Partial<Draft>) => store.setDraft(key, text, expected, patch), [key]);
  const restoreCursor = useCallback((el: HTMLInputElement | HTMLTextAreaElement | null) => {
    if (el?.value) el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  const update = (fn: (d: Draft) => Partial<Draft>) => {
    const current = store.getDraft(key);
    store.setDraft(key,current.text,current,fn(current));
  };
  async function upload(files: File[]) {
    if (!files.length) return;
    update(d => ({ uploading: (d.uploading ?? 0) + 1, error: undefined }));
    try {
      for (const file of files) {
        if (file.size > 100 * 1024 ** 2) throw Error("File exceeds 100 MB");
        const data = new FormData(); data.set("file",file);
        const res = await fetch("/api/attachments",{method:"POST",body:data});
        if (!res.ok) throw Error("Upload failed: " + res.status);
        const attachment: Attachment = await res.json();
        update(d => ({ files: [...(d.files ?? []),attachment] }));
      }
    } catch (err) { update(() => ({ error: String(err) })); }
    finally { update(d => ({ uploading: (d.uploading ?? 1) - 1 })); }
  }
  const remove = (id: string) => update(d => ({files: d.files?.filter(f => f.id !== id)}));
  return { draft, setDraft, restoreCursor, upload, remove };
}
