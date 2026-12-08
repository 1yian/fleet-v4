import type {
  BootstrapPayload,
  CaptainAnswer,
  Card,
  CardEntry,
  ChatMessage,
  DiagnosticsReport,
  DiscoveredPeer,
  DiscoveredRepo,
  DreamerCheckpoint,
  HostConfig,
  HostProbeResult,
  Initiative,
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
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const data = (await res.json()) as { error?: string };
      if (data.error) msg = data.error;
    } catch {}
    throw new Error(msg);
  }
  return (await res.json()) as T;
}

export const api = {
  bootstrap: () => req<BootstrapPayload>("/api/bootstrap"),
  diagnostics: (probe = false) =>
    req<{ diagnostics: DiagnosticsReport }>(`/api/diagnostics${probe ? "?probe=true" : ""}`),
  getChat: (mateId: string) =>
    req<{ mateId: string; messages: ChatMessage[]; stream: LiveStreamState; charter: string }>(
      `/api/chats/${encodeURIComponent(mateId)}`,
    ),
  sendChat: (mateId: string, text: string) =>
    req<{ message: ChatMessage }>(`/api/chats/${encodeURIComponent(mateId)}/messages`, {
      method: "POST",
      body: JSON.stringify({ text }),
    }),
  patchChatUiState: (mateId: string, messageId: string, patch: Record<string, unknown>) =>
    req<{ message: ChatMessage }>(
      `/api/chats/${encodeURIComponent(mateId)}/messages/${encodeURIComponent(messageId)}/ui-state`,
      { method: "PATCH", body: JSON.stringify({ patch }) },
    ),
  compactChat: (mateId: string) =>
    req<{ message: ChatMessage }>(`/api/chats/${encodeURIComponent(mateId)}/compact`, { method: "POST" }),
  dreamChat: (mateId: string) =>
    req<{ message: ChatMessage }>(`/api/chats/${encodeURIComponent(mateId)}/dream`, { method: "POST" }),
  getCardDetail: (cardId: string) =>
    req<{
      card: Card;
      entries: CardEntry[];
      initiative: Initiative | null;
      needsCards: Card[];
      unblocksCards: Card[];
    }>(`/api/cards/${encodeURIComponent(cardId)}/summary`),
  getWorkerLogs: (cardId: string) =>
    req<{ workerLogs: ChatMessage[] }>(`/api/cards/${encodeURIComponent(cardId)}/worker-logs`),
  getCardDiff: (cardId: string) =>
    req<{
      diff: { stat: string; diff: string; files: string[]; dirty: boolean } | null;
    }>(`/api/cards/${encodeURIComponent(cardId)}/diff`),
  replyCard: (cardId: string, text: string) =>
    req<{ entry: CardEntry; card: Card }>(`/api/cards/${encodeURIComponent(cardId)}/reply`, {
      method: "POST",
      body: JSON.stringify({ text }),
    }),
  createCard: (payload: {
    mate?: string;
    title?: string;
    body: string;
    project?: string | null;
    initiativeId?: string | null;
    branchFrom?: string | null;
    needs?: string[];
  }) => req<{ card: Card }>("/api/cards", { method: "POST", body: JSON.stringify(payload) }),
  addCardNeeds: (cardId: string, needs: string[]) =>
    req<{ card: Card }>(`/api/cards/${encodeURIComponent(cardId)}/needs`, {
      method: "POST",
      body: JSON.stringify({ needs }),
    }),
  assignCardInitiative: (cardId: string, initiativeId: string | null) =>
    req<{ card: Card }>(`/api/cards/${encodeURIComponent(cardId)}/initiative`, {
      method: "PATCH",
      body: JSON.stringify({ initiativeId }),
    }),
  createInitiative: (payload: { mate?: string; title: string; summary?: string; cardIds?: string[] }) =>
    req<{ initiative: Initiative }>("/api/initiatives", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  renameInitiative: (id: string, title: string, summary?: string) =>
    req<{ initiative: Initiative }>(`/api/initiatives/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ title, summary }),
    }),
  deleteInitiative: (id: string) =>
    req<{ ok: boolean }>(`/api/initiatives/${encodeURIComponent(id)}`, { method: "DELETE" }),
  clusterInitiatives: (mate?: string) =>
    req<{ created: number; assigned: number; initiatives: Initiative[] }>("/api/dreamer/cluster", {
      method: "POST",
      body: JSON.stringify({ mate }),
    }),
  resolveCard: (cardId: string, payload: CaptainAnswer) =>
    req<{ card: Card }>(`/api/cards/${encodeURIComponent(cardId)}/resolve`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  snoozeCard: (cardId: string, payload: { snoozeUntil: number | null; reason?: string }) =>
    req<{ card: Card }>(`/api/cards/${encodeURIComponent(cardId)}/snooze`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  unsnoozeCard: (cardId: string) =>
    req<{ card: Card }>(`/api/cards/${encodeURIComponent(cardId)}/unsnooze`, { method: "POST" }),
  patchCardUiState: (cardId: string, patch: Record<string, unknown>) =>
    req<{ card: Card }>(`/api/cards/${encodeURIComponent(cardId)}/ui-state`, {
      method: "PATCH",
      body: JSON.stringify({ patch }),
    }),
  mergeCard: (cardId: string) =>
    req<{ message: string; card: Card }>(`/api/cards/${encodeURIComponent(cardId)}/merge`, { method: "POST" }),
  cancelCard: (cardId: string, reason?: string) =>
    req<{ card: Card }>(`/api/cards/${encodeURIComponent(cardId)}/cancel`, {
      method: "POST",
      body: JSON.stringify({ reason }),
    }),
  discoverHosts: () => req<{ peers: DiscoveredPeer[] }>("/api/hosts/discover"),
  saveHost: (host: Partial<HostConfig> & { sshTarget?: string | null; bootstrap?: boolean }) =>
    req<{ host: HostConfig; probe: HostProbeResult }>("/api/hosts", {
      method: "POST",
      body: JSON.stringify(host),
    }),
  probeHost: (hostId: string) =>
    req<{ probe: HostProbeResult; diagnostics: DiagnosticsReport }>(
      `/api/hosts/${encodeURIComponent(hostId)}/probe`,
      { method: "POST" },
    ),
  bootstrapHost: (hostId: string) =>
    req<{ probe: HostProbeResult; diagnostics: DiagnosticsReport }>(
      `/api/hosts/${encodeURIComponent(hostId)}/bootstrap`,
      { method: "POST" },
    ),
  deleteHost: (hostId: string) =>
    req<{ ok: boolean }>(`/api/hosts/${encodeURIComponent(hostId)}`, { method: "DELETE" }),
  saveLane: (lane: LaneConfig & { charter?: string }) =>
    req<{ lane: LaneConfig; charter: string }>("/api/lanes", { method: "POST", body: JSON.stringify(lane) }),
  deleteLane: (laneId: string) =>
    req<{ ok: boolean }>(`/api/lanes/${encodeURIComponent(laneId)}`, { method: "DELETE" }),
  getCharter: (mateId: string) => req<{ charter: string }>(`/api/charters/${encodeURIComponent(mateId)}`),
  saveCharter: (mateId: string, content: string) =>
    req<{ ok: boolean; charter: string }>(`/api/charters/${encodeURIComponent(mateId)}`, {
      method: "PUT",
      body: JSON.stringify({ content }),
    }),
  discoverRepos: (hostId?: string, path?: string) => {
    const qs = new URLSearchParams();
    if (hostId) qs.set("hostId", hostId);
    if (path) qs.set("path", path);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return req<{ repos: DiscoveredRepo[] }>(`/api/repos/discover${suffix}`);
  },
  saveRepo: (repo: Partial<RepoConfig> & { cloneManaged?: boolean }) =>
    req<{ repo: RepoConfig; freshlyCloned?: boolean }>("/api/repos", {
      method: "POST",
      body: JSON.stringify(repo),
    }),
  cloneRepo: (repoId: string) =>
    req<{ repo: RepoConfig; freshlyCloned: boolean }>(`/api/repos/${encodeURIComponent(repoId)}/clone`, {
      method: "POST",
    }),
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
  overrideMemory: (scope: string, mode: "remember" | "forget", text: string) =>
    req<{ memory: MemoryScope }>("/api/memory/override", { method: "POST", body: JSON.stringify({ scope, mode, text }) }),
  runDreamer: (kind: "heartbeat" | "daily") =>
    req<{ checkpoint: DreamerCheckpoint }>("/api/dreamer/run", { method: "POST", body: JSON.stringify({ kind }) }),
};
