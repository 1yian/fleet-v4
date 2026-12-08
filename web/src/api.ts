import type {
  BootstrapPayload, CaptainAnswer, Card, CardEntry, ChatMessage, DiagnosticsReport,
  DiscoveredPeer, DiscoveredRepo, DreamerCheckpoint, HostConfig, HostProbeResult,
  Initiative, LaneConfig, LiveStreamState, MemoryScope, RepoConfig, SecretMeta,
} from "./types.ts";

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { ...init, headers: { "Content-Type": "application/json", ...init?.headers } });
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

const enc = encodeURIComponent;
const send = <T>(method: string, path: string, body?: unknown) =>
  req<T>(path, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });

export type RoutingStatus = Awaited<ReturnType<import("../../src/router/modelRouter.ts").ModelRouter["routingStatus"]>>;
export const api = {
  routing: () => req<RoutingStatus>("/api/models"),
  saveRoute: (tier:string, route:unknown, token:string) => req(`/api/models/${enc(tier)}`,{method:"PUT",headers:{Authorization:`Bearer ${token}`},body:JSON.stringify(route)}),
  manageQueue:(project:string,id:string,action:string,token:string)=>req(`/api/queue/${enc(project)}`,{method:"POST",headers:{Authorization:`Bearer ${token}`},body:JSON.stringify({id,action})}),
  triggerDetail:(id:string)=>req<{log:Array<{occurrence:string;time:number;result:string;tail:string}>}>(`/api/triggers/${enc(id)}`),
  trigger:(id:string,op:string,token:string,spec?:unknown,owner?:string)=>req<{id:string}>(`/api/triggers/${enc(id)}`,{method:'POST',headers:{Authorization:`Bearer ${token}`},body:JSON.stringify({op,spec,owner})}),
  bootstrap: () => req<BootstrapPayload>("/api/bootstrap"),
  diagnostics: (probe = false) => req<{ diagnostics: DiagnosticsReport }>(`/api/diagnostics${probe ? "?probe=true" : ""}`),
  getChat: (mateId: string, page: {before?: string; from?: string} = {}) => req<{ mateId: string; messages: ChatMessage[]; hasEarlier: boolean; reset?: boolean; stream: LiveStreamState; charter: string }>(`/api/chats/${enc(mateId)}?${new URLSearchParams({limit: '16', ...page})}`),
  stopChat: (mateId: string) => send("POST", `/api/chats/${enc(mateId)}/stop`),
  withdrawChat: (mateId: string, id: string) => send("DELETE", `/api/chats/${enc(mateId)}/messages/${enc(id)}`),
  sendChat: (mateId: string, text: string, whenBusy?: "steer" | "followUp", attachments?: string[]) => send<{ message: ChatMessage }>("POST", `/api/chats/${enc(mateId)}/messages`, { text, whenBusy, attachments }),
  patchChatUiState: (mateId: string, messageId: string, patch: Record<string, unknown>) =>
    send<{ message: ChatMessage }>("PATCH", `/api/chats/${enc(mateId)}/messages/${enc(messageId)}/ui-state`, { patch }),
  compactChat: (mateId: string) => send<{ message: ChatMessage }>("POST", `/api/chats/${enc(mateId)}/compact`),
  dreamChat: (mateId: string) => send<{ message: ChatMessage }>("POST", `/api/chats/${enc(mateId)}/dream`),
  getCardDetail: (cardId: string) =>
    req<{ card: Card; entries: CardEntry[]; initiative: Initiative | null; needsCards: Card[]; unblocksCards: Card[] }>(`/api/cards/${enc(cardId)}/summary`),
  getWorkerLogs: (cardId: string) => req<{ workerLogs: ChatMessage[] }>(`/api/cards/${enc(cardId)}/worker-logs`),
  getCardDiff: (cardId: string) => req<{ diff: { stat: string; diff: string; files: string[]; dirty: boolean } | null }>(`/api/cards/${enc(cardId)}/diff`),
  replyCard: (cardId: string, text: string, attachments?: string[]) => send<{ entry: CardEntry; card: Card }>("POST", `/api/cards/${enc(cardId)}/reply`, { text, attachments }),
  createCard: (payload: { mate?: string; title?: string; body: string; project?: string | null; initiativeId?: string | null; branchFrom?: string | null; needs?: string[] }) =>
    send<{ card: Card }>("POST", "/api/cards", payload),
  addCardNeeds: (cardId: string, needs: string[]) => send<{ card: Card }>("POST", `/api/cards/${enc(cardId)}/needs`, { needs }),
  assignCardInitiative: (cardId: string, initiativeId: string | null) => send<{ card: Card }>("PATCH", `/api/cards/${enc(cardId)}/initiative`, { initiativeId }),
  createInitiative: (payload: { mate?: string; title: string; summary?: string; cardIds: string[] }) => send<{ initiative: Initiative }>("POST", "/api/initiatives", payload),
  renameInitiative: (id: string, title: string, summary?: string) => send<{ initiative: Initiative }>("PATCH", `/api/initiatives/${enc(id)}`, { title, summary }),
  deleteInitiative: (id: string) => send<{ ok: boolean }>("DELETE", `/api/initiatives/${enc(id)}`),
  resolveCard: (cardId: string, payload: CaptainAnswer) => send<{ card: Card }>("POST", `/api/cards/${enc(cardId)}/resolve`, payload),
  snoozeCard: (cardId: string, payload: { snoozeUntil: number | null; reason?: string }) => send<{ card: Card }>("POST", `/api/cards/${enc(cardId)}/snooze`, payload),
  unsnoozeCard: (cardId: string) => send<{ card: Card }>("POST", `/api/cards/${enc(cardId)}/unsnooze`),
  patchCardUiState: (cardId: string, patch: Record<string, unknown>) => send<{ card: Card }>("PATCH", `/api/cards/${enc(cardId)}/ui-state`, { patch }),
  mergeCard: (cardId: string) => send<{ message: string; card: Card }>("POST", `/api/cards/${enc(cardId)}/merge`),
  cancelCard: (cardId: string, reason?: string) => send<{ card: Card }>("POST", `/api/cards/${enc(cardId)}/cancel`, { reason }),
  discoverHosts: () => req<{ peers: DiscoveredPeer[] }>("/api/hosts/discover"),
  saveHost: (host: Partial<HostConfig> & { sshTarget?: string | null; bootstrap?: boolean }) => send<{ host: HostConfig; probe: HostProbeResult }>("POST", "/api/hosts", host),
  probeHost: (hostId: string) => send<{ probe: HostProbeResult; diagnostics: DiagnosticsReport }>("POST", `/api/hosts/${enc(hostId)}/probe`),
  bootstrapHost: (hostId: string) => send<{ probe: HostProbeResult; diagnostics: DiagnosticsReport }>("POST", `/api/hosts/${enc(hostId)}/bootstrap`),
  deleteHost: (hostId: string) => send<{ ok: boolean }>("DELETE", `/api/hosts/${enc(hostId)}`),
  saveLane: (lane: LaneConfig & { charter?: string }) => send<{ lane: LaneConfig; charter: string }>("POST", "/api/lanes", lane),
  deleteLane: (laneId: string) => send<{ ok: boolean }>("DELETE", `/api/lanes/${enc(laneId)}`),
  getCharter: (mateId: string) => req<{ charter: string }>(`/api/charters/${enc(mateId)}`),
  saveCharter: (mateId: string, content: string) => send<{ ok: boolean; charter: string }>("PUT", `/api/charters/${enc(mateId)}`, { content }),
  discoverRepos: (hostId?: string, path?: string) => {
    const qs = new URLSearchParams();
    if (hostId) qs.set("hostId", hostId);
    if (path) qs.set("path", path);
    return req<{ repos: DiscoveredRepo[] }>(`/api/repos/discover${qs.toString() ? `?${qs.toString()}` : ""}`);
  },
  saveRepo: (repo: Partial<RepoConfig> & { cloneManaged?: boolean }) => send<{ repo: RepoConfig; freshlyCloned?: boolean }>("POST", "/api/repos", repo),
  cloneRepo: (repoId: string) => send<{ repo: RepoConfig; freshlyCloned: boolean }>("POST", `/api/repos/${enc(repoId)}/clone`),
  deleteRepo: (repoId: string) => send<{ ok: boolean }>("DELETE", `/api/repos/${enc(repoId)}`),
  testRepoStartup: (repoId: string) =>
    send<{ result: { ok: boolean; exitCode: number; durationMs: number; scrubbedOutput: string; redactionCount: number } }>("POST", `/api/repos/${enc(repoId)}/test-startup`),
  setSecret: (scope: string, name: string, value: string) => send<{ secret: SecretMeta }>("POST", "/api/secrets", { scope, name, value }),
  deleteSecret: (scope: string, name: string) => send<{ ok: boolean }>("DELETE", `/api/secrets/${enc(scope)}/${enc(name)}`),
  getMemory: () => req<{ scopes: MemoryScope[]; checkpoints: DreamerCheckpoint[] }>("/api/memory"),
  overrideMemory: (scope: string, mode: "remember" | "forget", text: string) => send<{ memory: MemoryScope }>("POST", "/api/memory/override", { scope, mode, text }),
  runDreamer: (kind: "heartbeat" | "daily") => send<{ checkpoint: DreamerCheckpoint }>("POST", "/api/dreamer/run", { kind }),
};
