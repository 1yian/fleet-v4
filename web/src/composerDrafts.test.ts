import { expect, test } from "bun:test";
import { createDraftStore } from "./composerDrafts.ts";

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}

function setup(debounceMs?: number) {
  const storage = { sessionStorage: memoryStorage(), localStorage: memoryStorage() };
  const open = () => createDraftStore((kind) => storage[kind], debounceMs);
  return { ...storage, open, store: open() };
}

const mate = "chat:firstmate";
const mateKey = `fleet-composer-draft:${mate}`;

test("drafts are scoped and restore on remount, reload and a fresh session", () => {
  const { store, open, sessionStorage } = setup();
  const updates: string[] = [];
  const unsubscribe = store.subscribe(mate, () => updates.push(store.getDraft(mate).text));
  store.setDraft(mate, "First Mate\n draft ");
  unsubscribe(); // Navigate away before the debounce.
  store.setDraft("chat:planning", "Lane draft");
  store.setDraft("card:planning", "Card reply draft");
  expect(updates).toEqual(["First Mate\n draft "]);
  expect(store.getDraft(mate).text).toBe("First Mate\n draft ");
  expect(sessionStorage.getItem(mateKey)).toBeNull();

  store.flushPending(); // Reload before the debounce, via pagehide.
  const reloaded = open();
  expect(reloaded.getDraft(mate).text).toBe("First Mate\n draft ");
  expect(reloaded.getDraft("chat:planning").text).toBe("Lane draft");
  expect(reloaded.getDraft("card:planning").text).toBe("Card reply draft");
  sessionStorage.removeItem(mateKey);
  expect(open().getDraft(mate).text).toBe("First Mate\n draft ");
});

test("attachment-only drafts survive navigation and reload, and clearing drops their IDs", () => {
  const {store,open} = setup();
  const files = [{id:"uuid",name:"cat.png",size:42,type:"image/png",path:"/tmp/uuid/cat.png"}];
  const sent = store.setDraft(mate,"",undefined,{files});
  store.setDraft("chat:lane","another draft");
  expect(store.getDraft(mate).files).toEqual(files);
  expect(open().getDraft(mate).files).toEqual(files);
  store.setDraft(mate,"",sent,{files:[]});
  expect(open().getDraft(mate).files).toBeUndefined();
});

test("typing defers writes and saves the latest edit to both stores", async () => {
  const { store, sessionStorage, localStorage } = setup(10);
  store.setDraft(mate, "partial");
  store.setDraft(mate, "latest");
  expect(sessionStorage.getItem(mateKey)).toBeNull();
  expect(localStorage.getItem(mateKey)).toBeNull();
  await Bun.sleep(30);
  expect(sessionStorage.getItem(mateKey)).toBe("latest");
  expect(localStorage.getItem(mateKey)).toBe("latest");
});

test("clearing cancels pending writes and an old send cannot clear a newer draft", () => {
  const { store, open, sessionStorage, localStorage } = setup();
  const sent = store.setDraft(mate, "about to send");
  store.flushPending();
  store.setDraft(mate, "new draft while sending");
  store.setDraft(mate, "", sent);
  expect(store.getDraft(mate).text).toBe("new draft while sending");

  store.setDraft(mate, "");
  expect(sessionStorage.getItem(mateKey)).toBeNull();
  expect(localStorage.getItem(mateKey)).toBeNull();
  store.flushPending();
  expect(open().getDraft(mate).text).toBe("");
});

test("an already empty composer removes stale persisted copies", () => {
  const { store, open, sessionStorage, localStorage } = setup();
  expect(store.getDraft(mate).text).toBe("");
  sessionStorage.setItem(mateKey, "stale");
  localStorage.setItem(mateKey, "stale");
  store.setDraft(mate, "");
  expect(sessionStorage.getItem(mateKey)).toBeNull();
  expect(localStorage.getItem(mateKey)).toBeNull();
  expect(open().getDraft(mate).text).toBe("");
});

test("unavailable storage does not lose the in-app draft", () => {
  const store = createDraftStore(() => { throw new Error("Storage blocked"); });
  expect(store.getDraft(mate).text).toBe("");
  store.setDraft(mate, "in memory");
  store.flushPending();
  expect(store.getDraft(mate).text).toBe("in memory");
});
