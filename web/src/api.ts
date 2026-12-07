import type {
  BootstrapPayload,
  Card,
  ChatMessage,
  DreamerCheckpoint,
  Entry,
  LaneConfig,
  LiveStreamState,
  MemoryScope,
  RepoConfig,
  SecretMeta,
} from "./types.ts";

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...init?.headers,
    },
  });
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error ?? `Request failed (${res.status})`);
  }
  return data;
}

export const api = {
  bootstrap: () => req<BootstrapPayload>("/api/bootstrap"),
  getChat: (mateId: string) =>
    req<{
      mateId: string;
      messages: ChatMessage[];
      stream: LiveStreamState;
      optchat: { profile: string; totalRecords: number; foldedThrough: number; lastFoldAt: number | null; view: string };
      charter: string;
    }>(`/api/chat/${encodeURIComponent(mateId)}`),
  sendChat: (mateId: string, text: string) =>
    req<{ message: ChatMessage }>(`/api/chat/${encodeURIComponent(mateId)}/message`, {
      method: "POST",
      body: JSON.stringify({ text }),
    }),
  patchChatUiState: (mateId: string, messageId: string, uiState: Record<string, unknown>) =>
    req<{ message: ChatMessage }>(
      `/api/chat/${encodeURIComponent(mateId)}/messages/${encodeURIComponent(messageId)}/ui-state`,
      { method: "PATCH", body: JSON.stringify({ uiState }) },
    ),
  compactChat: (mateId: string) =>
    req<{ message: ChatMessage }>(`/api/chat/${encodeURIComponent(mateId)}/compact`, { method: "POST" }),
  dreamChat: (mateId: string) =>
    req<{ message: ChatMessage }>(`/api/chat/${encodeURIComponent(mateId)}/dream`, { method: "POST" }),

  getCardDetail: (cardId: string) =>
    req<{
      card: Card;
      entries: Entry[];
      children: Card[];
      diff: { stat: string; diff: string; files: string[]; dirty: boolean } | null;
      workerLogs: ChatMessage[];
    }>(`/api/cards/${encodeURIComponent(cardId)}`),
  createCard: (payload: {
    mate?: string;
    title?: string;
    body: string;
    project?: string | null;
    parentId?: string | null;
    branchFrom?: string | null;
    needs?: string[];
  }) => req<{ card: Card }>("/api/cards", { method: "POST", body: JSON.stringify(payload) }),
  resolveCard: (cardId: string, payload: { actionId?: string; reply?: string; uiState?: Record<string, unknown> }) =>
    req<{ card: Card }>(`/api/cards/${encodeURIComponent(cardId)}/resolve`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  snoozeCard: (cardId: string, payload: { snoozeUntil?: number | null; durationMs?: number; reason?: string }) =>
    req<{ card: Card }>(`/api/cards/${encodeURIComponent(cardId)}/snooze`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  unsnoozeCard: (cardId: string) =>
    req<{ card: Card }>(`/api/cards/${encodeURIComponent(cardId)}/unsnooze`, { method: "POST" }),
  patchCardUiState: (cardId: string, uiState: Record<string, unknown>) =>
    req<{ card: Card }>(`/api/cards/${encodeURIComponent(cardId)}/ui-state`, {
      method: "PATCH",
      body: JSON.stringify({ uiState }),
    }),
  mergeCard: (cardId: string) =>
    req<{ message: string; card: Card }>(`/api/cards/${encodeURIComponent(cardId)}/merge`, { method: "POST" }),
  cancelCard: (cardId: string, reason?: string) =>
    req<{ card: Card }>(`/api/cards/${encodeURIComponent(cardId)}/cancel`, {
      method: "POST",
      body: JSON.stringify({ reason }),
    }),

  saveLane: (lane: LaneConfig & { charter?: string }) =>
    req<{ lane: LaneConfig }>("/api/lanes", { method: "POST", body: JSON.stringify(lane) }),
  deleteLane: (laneId: string) =>
    req<{ ok: boolean }>(`/api/lanes/${encodeURIComponent(laneId)}`, { method: "DELETE" }),
  saveCharter: (mateId: string, content: string) =>
    req<{ mateId: string; content: string }>(`/api/charters/${encodeURIComponent(mateId)}`, {
      method: "PUT",
      body: JSON.stringify({ content }),
    }),

  saveRepo: (repo: RepoConfig) =>
    req<{ repo: RepoConfig }>("/api/repos", { method: "POST", body: JSON.stringify(repo) }),
  deleteRepo: (repoId: string) =>
    req<{ ok: boolean }>(`/api/repos/${encodeURIComponent(repoId)}`, { method: "DELETE" }),
  testRepoStartup: (repoId: string) =>
    req<{ result: { ok: boolean; exitCode: number; durationMs: number; scrubbedOutput: string; redactionCount: number } }>(
      `/api/repos/${encodeURIComponent(repoId)}/test-startup`,
      { method: "POST" },
    ),

  setSecret: (scope: string, name: string, value: string) =>
    req<{ secret: SecretMeta }>("/api/secrets", { method: "POST", body: JSON.stringify({ scope, name, value }) }),
  deleteSecret: (scope: string, name: string) =>
    req<{ ok: boolean }>(`/api/secrets/${encodeURIComponent(scope)}/${encodeURIComponent(name)}`, {
      method: "DELETE",
    }),

  getMemory: () => req<{ scopes: MemoryScope[]; checkpoints: DreamerCheckpoint[] }>("/api/memory"),
  memoryOverride: (scope: string, note: string, mode: "remember" | "forget") =>
    req<{ snapshot: MemoryScope }>("/api/memory/override", {
      method: "POST",
      body: JSON.stringify({ scope, note, mode }),
    }),
  runDreamer: (kind: "heartbeat" | "daily") =>
    req<{ result: { checkpoint: DreamerCheckpoint; wakeFirstMate: boolean; wakeSummary: string } }>(
      "/api/dreamer/run",
      { method: "POST", body: JSON.stringify({ kind }) },
    ),
};
