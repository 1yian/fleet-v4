import { useCallback, useSyncExternalStore } from "react";
import type { Attachment } from "../../src/attachments.ts";
import type { CanvasAnnotation } from "../../src/board/types.ts";
import type { Card } from "./types.ts";
import type { PendingPin } from "./components/annotationSurface.tsx";

export type DraftKey = `${"chat" | "card" | "pin" | "secret"}:${string}`;
export const annotationDraftKey = (cardId: string, promptId?: string): DraftKey => `pin:${cardId}:${promptId ?? ""}`;
export const secretDraftKey = (cardId: string, promptId?: string): DraftKey => `secret:${cardId}:${promptId ?? ""}`;
const persistsKey = (key: DraftKey) => key.startsWith("chat:") || key.startsWith("card:");
type Draft = { readonly text: string; files?: Attachment[]; annotations?: CanvasAnnotation[]; pin?: PendingPin; uploading?: number; error?: string };
type Entry = { draft: Draft; timer?: ReturnType<typeof setTimeout>; listeners: Set<() => void> };
const storageKey = (key: DraftKey) => `fleet-composer-draft:${key}`;
const storageKinds = ["sessionStorage", "localStorage"] as const;
const emptyDraft: Draft = { text: "" };
type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function createDraftStore(getStorage: (kind: typeof storageKinds[number]) => DraftStorage, debounceMs = 300) {
  const entries = new Map<DraftKey, Entry>();
  const entryFor = (key: DraftKey): Entry => {
    let entry = entries.get(key);
    if (!entry) {
      let text = "", files: Attachment[] | undefined;
      if (persistsKey(key)) {
        for (const kind of storageKinds) {
          try {
            const s = getStorage(kind), saved = s.getItem(storageKey(key)), raw = s.getItem(`${storageKey(key)}:files`);
            if (saved !== null || raw !== null) { text = saved ?? ""; files = raw ? JSON.parse(raw) : undefined; break; }
          } catch {}
        }
      }
      entries.set(key, entry = { draft: { text, files }, listeners: new Set() });
    }
    return entry;
  };
  const flush = (key: DraftKey, entry: Entry) => {
    clearTimeout(entry.timer); entry.timer = undefined;
    if (!persistsKey(key)) return;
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
    discardExcept(prefix: string, keep: ReadonlySet<DraftKey>) {
      for (const [key, entry] of entries) {
        if (!key.startsWith(prefix) || keep.has(key)) continue;
        clearTimeout(entry.timer); entry.timer = undefined; entry.draft = { text: "" };
        if (entry.listeners.size) for (const l of entry.listeners) l(); else entries.delete(key);
      }
    },
    flushPending() { for (const [k, e] of entries) if (e.timer !== undefined) flush(k, e); },
  };
}

const store = createDraftStore((kind) => window[kind]);
if (typeof window !== "undefined") window.addEventListener("pagehide", store.flushPending);

export const discardSecretDraftsExcept = (cards: readonly Card[]) => store.discardExcept("secret:", new Set(cards.filter((c) => c.cardUi?.todo?.secretRequest).map((c) => secretDraftKey(c.id, c.cardUi?.promptId))));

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
  return { draft, setDraft, setAnnotations: (annotations: CanvasAnnotation[]) => update(() => ({ annotations })), setPin: (pin?: PendingPin) => update(() => ({ pin })), restoreCursor, restoreFailedSend, upload, appendTranscript: (text: string) => update((d) => ({ text: d.text && !/\s$/u.test(d.text) ? `${d.text} ${text}` : d.text + text })), remove: (id: string) => update((d) => ({ files: d.files?.filter((f) => f.id !== id) })) };
}
