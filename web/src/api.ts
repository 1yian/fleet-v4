import type { AccountStatus, BootstrapPayload, VisualAnnotation, CaptainAnswer, Card, ChatMessage, DiagnosticsReport, DiscoveredRepo, DreamerCheckpoint, EntryRecord, HostConfig, HostProbeResult, Initiative, LiveStreamState, MemoryScope, RepoConfig, SecretMeta, SessionFork, SourceConfig } from "./types.ts";

export class HttpError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export class UnconfirmedChatSend extends Error {}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { ...init, headers: { "Content-Type": "application/json", ...init?.headers } });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try { const d = (await res.json()) as { error?: string }; if (d.error) msg = d.error; } catch {}
    throw new HttpError(msg, res.status);
  }
  return (await res.json()) as T;
}

const enc = encodeURIComponent;
const projectModels = (project: string) => `/api/models/projects/${enc(project)}`;
const send = <T>(method: string, path: string, body?: unknown) =>
  req<T>(path, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });

export const newChatClientId = () => Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) => n.toString(16).padStart(8, "0")).join("");

type CardChatReceipt = Awaited<ReturnType<import("../../src/harness/runtime.ts").FleetRuntime["getCardChatReceipt"]>>;
type CardDecisionResult = { card?: Card; outcome?: CardChatReceipt["outcome"] };

async function sendChatMessage<T>(path: string, body: object, clientId = newChatClientId(), receiptPath = path, fromReceipt?: (receipt: CardChatReceipt) => T): Promise<T | undefined> {
  try {
    return await send<T>("POST", path, { ...body, clientId });
  } catch (err) {
    if (err instanceof HttpError && err.status < 500) throw err;
    const started = Date.now(), deadline = started + 30_000;
    for (let remaining = deadline - Date.now(); remaining > 0; remaining = deadline - Date.now()) {
      const receipt = await req<CardChatReceipt>(`${receiptPath}/receipt/${clientId}`, {
        cache: "no-store", signal: AbortSignal.timeout(Math.min(2_000, remaining)),
      }).catch(() => undefined);
      if (receipt?.stored === true) return fromReceipt?.(receipt);
      if (receipt?.stored === false && Date.now() - started >= 1_000) throw err;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new UnconfirmedChatSend();
  }
}

const resolveCard = (cardId: string, payload: CaptainAnswer) => sendChatMessage<CardDecisionResult>(`/api/cards/${enc(cardId)}/resolve`, payload, payload.clientId, `/api/cards/${enc(cardId)}/messages`, ({ outcome }) => ({ outcome }));

export type RoutingStatus = Awaited<ReturnType<import("../../src/harness/runtime.ts").FleetRuntime["routingStatus"]>>;
export const api = {
  takeBrowser: (cardId?: string) => send("POST", "/api/browser/control", { action: "take", mobile: window.matchMedia("(max-width: 767px)").matches, cardId }),
  handBackBrowser: () => send("POST", "/api/browser/control", { action: "done" }),
  browserCommand: (body: import("../../src/browser/session.ts").BrowserCommand) => send("POST", "/api/browser/command", body),
  browserInput: (body: import("../../src/browser/session.ts").BrowserInput) => send("POST", "/api/browser/input", body),
  voice: () => req<import("../../src/server/voice.ts").VoiceStatus>("/api/voice"),
  setVoice: (body: import("../../src/server/voice.ts").VoiceChange) => send<{ ok: boolean }>("POST", "/api/voice", body),
  discord: () => req<import("../../src/discord/types.ts").DiscordStatus>("/api/discord"),
  saveDiscord: (patch: Partial<import("../../src/discord/types.ts").DiscordConfig>) => send<import("../../src/discord/types.ts").DiscordStatus>("PUT", "/api/discord", patch),
  setDiscordToken: (token: string) => send<import("../../src/discord/types.ts").DiscordStatus>("POST", "/api/discord/token", { token }),
  reconnectDiscord: () => send<import("../../src/discord/types.ts").DiscordStatus>("POST", "/api/discord/reconnect", {}),
  routing: () => req<RoutingStatus>("/api/models"),
  grokSettings: (project: string) => req<Awaited<ReturnType<typeof import("../../src/router/grokBuild.ts").grokSettings>>>(projectModels(project), { cache: "no-store" }),
  saveGrokRoute: (project: string, tier: string, key: string | null) => send("PUT", `${projectModels(project)}/${enc(tier)}`, { key }),
  grokConnect: (project: string) => send<{ id: string }>("POST", "/api/accounts/login", { provider: "grok-build", project }),
  grokChallenge: (id: string) => req<{ state: string; url?: string; error?: string }>(`/api/accounts/login/${enc(id)}`, { cache: "no-store" }),
  grokCancel: (id: string) => send("DELETE", `/api/accounts/login/${enc(id)}`),
  grokDisconnect: (project: string) => send("DELETE", projectModels(project)),
  saveRoute: (tier: string, route: { chain?: string[] | null; useTypeSafe?: boolean }) => send("PUT", `/api/models/${enc(tier)}`, route),
  bootstrap: () => req<BootstrapPayload>("/api/bootstrap"),
  accounts: () => req<{ accounts: AccountStatus[] }>("/api/accounts"),
  diagnostics: (probe = false) => req<{ diagnostics: DiagnosticsReport }>(`/api/diagnostics${probe ? "?probe=true" : ""}`),
  getChat: (mateId: string, page: { before?: string; from?: string } = {}) => req<{ mateId: string; messages: ChatMessage[]; hasEarlier: boolean; reset?: boolean; serverTime: number; seq: number; stream: LiveStreamState; charter: string }>(`/api/chats/${enc(mateId)}?${new URLSearchParams(page)}`),
  stopChat: (mateId: string) => send("POST", `/api/chats/${enc(mateId)}/stop`),
  withdrawChat: (mateId: string, id: string) => send("DELETE", `/api/chats/${enc(mateId)}/messages/${enc(id)}`),
  sendChat: (mateId: string, text: string, whenBusy?: "steer" | "followUp", attachments?: string[], clientId?: string) => sendChatMessage<{ message: ChatMessage }>(`/api/chats/${enc(mateId)}/messages`, { text, whenBusy, attachments }, clientId),
  patchChatUiState: (mateId: string, messageId: string, patch: Record<string, unknown>) => send<{ message: ChatMessage }>("PATCH", `/api/chats/${enc(mateId)}/messages/${enc(messageId)}/ui-state`, { patch }),
  createFork: (input: { title?: string; project?: string | null; prompt?: string }) => send<{ fork: SessionFork }>("POST", "/api/forks", input),
  getFork: (forkId: string, page: { before?: string; from?: string } = {}) => req<{ fork: SessionFork; mateId: string; messages: ChatMessage[]; hasEarlier: boolean; reset?: boolean; serverTime: number; seq: number; stream: LiveStreamState }>(`/api/forks/${enc(forkId)}?${new URLSearchParams(page)}`),
  sendForkMessage: (forkId: string, text: string, whenBusy?: "steer" | "followUp", attachments?: string[], clientId?: string) => sendChatMessage<{ message: ChatMessage }>(`/api/forks/${enc(forkId)}/messages`, { text, whenBusy, attachments }, clientId),
  stopFork: (forkId: string) => send("POST", `/api/forks/${enc(forkId)}/stop`),
  withdrawForkMessage: (forkId: string, id: string) => send("DELETE", `/api/forks/${enc(forkId)}/messages/${enc(id)}`),
  patchForkUiState: (forkId: string, messageId: string, patch: Record<string, unknown>) => send<{ message: ChatMessage }>("PATCH", `/api/forks/${enc(forkId)}/messages/${enc(messageId)}/ui-state`, { patch }),
  compactFork: (forkId: string) => send<{ message: ChatMessage }>("POST", `/api/forks/${enc(forkId)}/compact`),
  finishFork: (forkId: string, opts?: { note?: string; wakeFirstMate?: boolean }) => send<{ fork: SessionFork; summary: string }>("POST", `/api/forks/${enc(forkId)}/finish`, opts ?? {}),
  promoteFork: (forkId: string, opts?: { dispatch?: boolean; body?: string }) => send<{ fork: SessionFork; card: Card }>("POST", `/api/forks/${enc(forkId)}/promote`, opts ?? {}),
  getCardDetail: (cardId: string) => req<{ card: Card; entries: EntryRecord[]; initiative: Initiative | null; needsCards: Card[]; unblocksCards: Card[] }>(`/api/cards/${enc(cardId)}/summary`),
  getCardReview: (cardId: string, signal: AbortSignal) => req<{ promptId?: string; openui?: string; submittedState?: Record<string, unknown> }>(`/api/cards/${enc(cardId)}/summary?review=1`, { signal }),
  getWorkerLogs: (cardId: string) => req<{ workerLogs: ChatMessage[] }>(`/api/cards/${enc(cardId)}/worker-logs`),
  getCardDiff: (cardId: string) => req<{ diff: { stat: string; diff: string; files: string[]; dirty: boolean } | null }>(`/api/cards/${enc(cardId)}/diff`),
  getWorkerTrace: (cardId: string, through: number) => req<{ cardId: string; conversationId: string; messages: ChatMessage[]; earlier: number | null }>(`/api/cards/${enc(cardId)}/trace?through=${through}`),
  sendCardMessage: (cardId: string, text: string, attachments?: string[], clientId?: string) => sendChatMessage<{ card: Card }>(`/api/cards/${enc(cardId)}/messages`, { text, attachments }, clientId),
  sendCardDecision: (cardId: string, promptId: string, reply: string, attachments?: string[], annotations?: VisualAnnotation[], uiState?: Record<string, unknown>, clientId?: string, mode?: "iterate") => resolveCard(cardId, { promptId, reply, attachments, clientId, ...(mode ? { mode } : {}), ...(annotations?.length ? { annotations } : {}), ...(uiState && Object.keys(uiState).length ? { uiState } : {}) }),
  stopCard: (cardId: string) => send<{ ok: boolean }>("POST", `/api/cards/${enc(cardId)}/stop`),
  replyCard: (cardId: string, text: string, attachments?: string[]) => send<{ entry: EntryRecord; card: Card }>("POST", `/api/cards/${enc(cardId)}/reply`, { text, attachments }),
  assignCardInitiative: (cardId: string, initiativeId: string | null) => send<{ card: Card }>("PATCH", `/api/cards/${enc(cardId)}/initiative`, { initiativeId }),
  renameInitiative: (id: string, title: string, summary?: string) => send<{ initiative: Initiative }>("PATCH", `/api/initiatives/${enc(id)}`, { title, summary }),
  deleteInitiative: (id: string) => send<{ ok: boolean }>("DELETE", `/api/initiatives/${enc(id)}`),
  resolveCard,
  snoozeCard: (cardId: string, payload: { snoozeUntil: number | null; reason?: string }) => send<{ card: Card }>("POST", `/api/cards/${enc(cardId)}/snooze`, payload),
  unsnoozeCard: (cardId: string) => send<{ card: Card }>("POST", `/api/cards/${enc(cardId)}/unsnooze`),
  patchCardUiState: (cardId: string, patch: Record<string, unknown>, promptId?: string) => send<{ card: Card }>("PATCH", `/api/cards/${enc(cardId)}/ui-state`, { patch, promptId }),
  cancelCard: (cardId: string, reason?: string) => send<{ card: Card }>("POST", `/api/cards/${enc(cardId)}/cancel`, { reason }),
  saveHost: (host: Partial<HostConfig> & { sshTarget?: string | null; bootstrap?: boolean }) => send<{ host: HostConfig; probe: HostProbeResult }>("POST", "/api/hosts", host),
  probeHost: (hostId: string) => send<{ probe: HostProbeResult; diagnostics: DiagnosticsReport }>("POST", `/api/hosts/${enc(hostId)}/probe`),
  bootstrapHost: (hostId: string) => send<{ probe: HostProbeResult; diagnostics: DiagnosticsReport }>("POST", `/api/hosts/${enc(hostId)}/bootstrap`),
  deleteHost: (hostId: string) => send<{ ok: boolean }>("DELETE", `/api/hosts/${enc(hostId)}`),
  getCharter: (path: string) => req<{ charter: string }>(path),
  saveCharter: (path: string, content: string) => send<{ ok: boolean; charter: string }>("PUT", path, { content }),
  discoverRepos: (hostId?: string, path?: string) => {
    const qs = new URLSearchParams();
    if (hostId) qs.set("hostId", hostId);
    if (path) qs.set("path", path);
    return req<{ repos: DiscoveredRepo[] }>(`/api/repos/discover${qs.size ? `?${qs}` : ""}`);
  },
  saveRepo: (repo: Partial<RepoConfig> & { cloneManaged?: boolean }) => send<{ repo: RepoConfig; freshlyCloned?: boolean }>("POST", "/api/repos", repo),
  cloneRepo: (repoId: string) => send<{ repo: RepoConfig; freshlyCloned: boolean }>("POST", `/api/repos/${enc(repoId)}/clone`),
  deleteRepo: (repoId: string) => send<{ ok: boolean }>("DELETE", `/api/repos/${enc(repoId)}`),
  testRepoStartup: (repoId: string) => send<{ result: { ok: boolean; exitCode: number; durationMs: number; scrubbedOutput: string; redactionCount: number } }>("POST", `/api/repos/${enc(repoId)}/test-startup`),
  saveSource: (source: { id?: string; name: string; notes: string; newSecret?: { name: string; value: string } }) => send<{ source: SourceConfig }>("POST", "/api/sources", source),
  deleteSource: (id: string) => send<{ ok: boolean }>("DELETE", `/api/sources/${enc(id)}`),
  deleteSourceSecret: (id: string, name: string) => send<{ ok: boolean }>("DELETE", `/api/sources/${enc(id)}/secrets/${enc(name)}`),
  setSecret: (scope: string, name: string, value: string) => send<{ secret: SecretMeta }>("POST", "/api/secrets", { scope, name, value }),
  saveCardSecret: (cardId: string, promptId: string, scope: string, name: string, value: string) => send<{ secret: SecretMeta }>("POST", `/api/cards/${enc(cardId)}/secrets/${enc(scope)}/${enc(name)}`, { promptId, value }),
  cardSecretLink: (cardId: string, promptId: string, scope: string, name: string) => `/api/cards/${enc(cardId)}/secrets/${enc(scope)}/${enc(name)}/open-link?prompt=${enc(promptId)}`,
  deleteSecret: (scope: string, name: string) => send<{ ok: boolean }>("DELETE", `/api/secrets/${enc(scope)}/${enc(name)}`),
  getMemory: () => req<{ scopes: MemoryScope[]; checkpoints: DreamerCheckpoint[] }>("/api/memory"),
  overrideMemory: (scope: string, mode: "remember" | "forget", text: string) => send<{ memory: MemoryScope }>("POST", "/api/memory/override", { scope, mode, text }),
  runDreamer: (kind: "heartbeat" | "daily") => send<{ checkpoint: DreamerCheckpoint }>("POST", "/api/dreamer/run", { kind }),
};
