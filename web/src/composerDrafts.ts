import { useCallback, useSyncExternalStore } from "react";
import type { Attachment } from "../../src/attachments.ts";
import type { VisualAnnotation } from "./types.ts";

let formEditId = 0;
export const nextFormEditId = () => ++formEditId;
export const unsubmittedPinsAndEdits = (current: Draft, sent: Draft): Pick<Draft, "pins" | "edits"> => {
  const pins = current.pins?.filter((pin) => !sent.pins?.some((submitted) => submitted.id === pin.id));
  const edits = Object.fromEntries(Object.entries(current.edits ?? {}).filter(([key, edit]) => sent.edits?.[key]?.id !== edit.id));
  return { pins: pins?.length ? pins : undefined, edits: Object.keys(edits).length ? edits : undefined };
};
export const formEditValues = (edits: Draft["edits"]): Record<string, unknown> => Object.fromEntries(Object.entries(edits ?? {}).map(([key, edit]) => [key, edit.value]));
const saveChains = new Map<string, Promise<unknown>>();
export type DraftKey = `${"chat" | "card"}:${string}`;
type Draft = { readonly text: string; files?: Attachment[]; uploading?: number; error?: string; pins?: VisualAnnotation[]; edits?: Record<string, { readonly value: unknown; readonly id: number }>; saved?: { readonly state: Record<string, unknown>; readonly at: number } };
type Entry = { draft: Draft; timer?: ReturnType<typeof setTimeout>; listeners: Set<() => void> };
const storageKey = (key: DraftKey) => `fleet-composer-draft:${key}`;
const storageKinds = ["sessionStorage", "localStorage"] as const;
const emptyDraft: Draft = { text: "" };
type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem" | "length" | "key">;
const supersededPrefix = (key: string) => /^(card:.+:)[^:]*:decision$/u.exec(key)?.[1];

export function createDraftStore(getStorage: (kind: typeof storageKinds[number]) => DraftStorage, debounceMs = 300) {
  const entries = new Map<DraftKey, Entry>(), retired = new Set<string>();
  const detached: Entry = { draft: emptyDraft, listeners: new Set() };
  const entryFor = (key: DraftKey): Entry => {
    if (retired.has(key)) return detached;
    let entry = entries.get(key);
    if (!entry) {
      let text = "", files: Attachment[] | undefined;
      for (const kind of storageKinds) {
        try {
          const s = getStorage(kind), saved = s.getItem(storageKey(key)), raw = s.getItem(`${storageKey(key)}:files`);
          if (saved !== null || raw !== null) { text = saved ?? ""; files = raw ? JSON.parse(raw) : undefined; break; }
        } catch {}
      }
      entries.set(key, entry = { draft: { text, files }, listeners: new Set() });
    }
    return entry;
  };
  const flush = (key: DraftKey, entry: Entry) => {
    clearTimeout(entry.timer); entry.timer = undefined;
    if (retired.has(key)) return;
    for (const kind of storageKinds) {
      try {
        const s = getStorage(kind);
        if (entry.draft.files?.length) s.setItem(`${storageKey(key)}:files`, JSON.stringify(entry.draft.files)); else s.removeItem(`${storageKey(key)}:files`);
        if (entry.draft.text === "") s.removeItem(storageKey(key)); else s.setItem(storageKey(key), entry.draft.text);
      } catch {}
    }
  };
  return {
    getDraft: (key: DraftKey) => entryFor(key).draft,
    subscribe(key: DraftKey, listener: () => void) { const { listeners } = entryFor(key); listeners.add(listener); return () => { listeners.delete(listener); }; },
    setDraft(key: DraftKey, text: string, expected?: Draft, patch?: Partial<Draft>) {
      if (retired.has(key)) return;
      const entry = entryFor(key);
      if (expected && entry.draft !== expected) return;
      if (!patch && entry.draft.text === text) { if (text === "") flush(key, entry); return; }
      const next = { ...entry.draft, text, ...patch };
      entry.draft = next;
      if (text === "") flush(key, entry);
      else { clearTimeout(entry.timer); entry.timer = setTimeout(() => flush(key, entry), debounceMs); }
      for (const l of entry.listeners) l();
      return next;
    },
    retireSuperseded(key: DraftKey) {
      const prefix = supersededPrefix(key);
      if (!prefix) return;
      for (const [other, entry] of entries) if (other !== key && other.startsWith(prefix) && other.endsWith(":decision")) { clearTimeout(entry.timer); entries.delete(other); retired.add(other); }
      for (const kind of storageKinds) {
        try {
          const s = getStorage(kind), stale: string[] = [];
          for (let i = 0; i < s.length; i++) {
            const name = s.key(i) ?? "", bare = name.replace(/^fleet-composer-draft:/u, "").replace(/:files$/u, "");
            if (name.startsWith("fleet-composer-draft:") && bare !== key && bare.startsWith(prefix) && bare.endsWith(":decision")) { stale.push(name); retired.add(bare); }
          }
          for (const name of stale) s.removeItem(name);
        } catch {}
      }
    },
    flushPending() { for (const [k, e] of entries) if (e.timer !== undefined) flush(k, e); },
  };
}

const store = createDraftStore((kind) => window[kind]);
if (typeof window !== "undefined") window.addEventListener("pagehide", store.flushPending);

export function retireSupersededDrafts(key: DraftKey) {
  store.retireSuperseded(key);
  const prefix = supersededPrefix(key);
  if (prefix) for (const other of saveChains.keys()) if (other !== key && other.startsWith(prefix) && other.endsWith(":decision")) saveChains.delete(other);
}

export function useComposerDraft(key: DraftKey) {
  const subscribe = useCallback((l: () => void) => store.subscribe(key, l), [key]);
  const getSnapshot = useCallback(() => store.getDraft(key), [key]);
  const draft = useSyncExternalStore(subscribe, getSnapshot, () => emptyDraft);
  const setDraft = useCallback((text: string, expected?: Draft, patch?: Partial<Draft>) => store.setDraft(key, text, expected, patch), [key]);
  const restoreCursor = useCallback((el: HTMLInputElement | HTMLTextAreaElement | null) => { if (el?.value) el.setSelectionRange(el.value.length, el.value.length); }, []);
  const update = (fn: (d: Draft) => Partial<Draft>) => { const c = store.getDraft(key); store.setDraft(key, c.text, c, fn(c)); };
  async function upload(files: File[]) {
    if (!files.length) return;
    update((d) => ({ uploading: (d.uploading ?? 0) + 1, error: undefined }));
    try {
      for (const file of files) {
        if (file.size > 100 * 1024 ** 2) throw Error("File exceeds 100 MB");
        const data = new FormData(); data.set("file", file);
        const res = await fetch("/api/attachments", { method: "POST", body: data });
        if (!res.ok) throw Error("Upload failed: " + res.status);
        const attachment: Attachment = await res.json();
        update((d) => ({ files: [...(d.files ?? []), attachment] }));
      }
    } catch (err) { update(() => ({ error: String(err) })); }
    finally { update((d) => ({ uploading: (d.uploading ?? 1) - 1 })); }
  }
  const restoreFailedSend = (sent: Draft) => update((current) => ({
    text: [sent.text, current.text].filter(Boolean).join("\n\n"),
    files: Array.from(new Map([...(sent.files ?? []), ...(current.files ?? [])].map((file) => [file.id, file])).values()),
  }));
  const enqueue = <T,>(task: () => Promise<T>): Promise<T> => { const next = (saveChains.get(key) ?? Promise.resolve()).then(task); saveChains.set(key, next.catch(() => undefined)); return next; };
  return { draft, getSnapshot, setDraft, patch: update, enqueue, restoreCursor, restoreFailedSend, upload, appendTranscript: (text: string) => update((d) => ({ text: d.text && !/\s$/u.test(d.text) ? `${d.text} ${text}` : d.text + text })), remove: (id: string) => update((d) => ({ files: d.files?.filter((f) => f.id !== id) })) };
}
