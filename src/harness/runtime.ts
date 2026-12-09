import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { AssistantEntry, createRegistry, Harness, type Conversation, type ConversationId, type EntryId, type Extension, type LiveState, type SubmissionId, type ToolRegistration } from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createNodePhotonImages } from "@earendil-works/pi-durable/images/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createCodingTools } from "@earendil-works/pi-durable/tools";
import { encode as encodeToon } from "@toon-format/toon";
import { attachedText, type Attachment } from "../attachments.ts";
import { runAxi, type ActionReply, type AxiBackend, type AxiPrincipal, type AxiResult, type AxiSetupInput } from "../axi/engine.ts";
import { skillsFor, type Skill } from "../axi/skills.ts";
import { MAX_WORKER_ATTEMPTS, WORKER_ACTIVE_LEASE_MS, WORKER_TOOL_LEASE_MS, type CardStore } from "../board/store.ts";
import {
  decisionProject, formatReportEvidence, latestWorkerReport, mentionedInitiative, readEvidence, readReport,
  referencedCards, REPORT_EFFECTS, reportAdvice, visualError,
  type Card, type CardAction, type CardUiPayload, type EventBus, type GenerativeUiSpec, type MergeItem, type PendingRepoChange, type VerifySummary, type WorkerReport,
} from "../board/types.ts";
import { HostConfigSchema, MERGE_POLICIES, RepoConfigSchema, type HostConfig, type MergePolicy, type RepoConfig } from "../config/schema.ts";
import { expandHome, type ConfigStore } from "../config/store.ts";
import type { DecisionLayer } from "../decisions/decide.ts";
import { DREAM_EVERY_N_CARDS, DREAM_EVERY_N_TURNS, InitiativeGrouping, type DreamingService } from "../memory/dreaming.ts";
import type { ModelRouter } from "../router/modelRouter.ts";
import {
  bootstrapRemoteHost, createRemoteWorkerExecutionEnv, discoverGitReposOnHost, inspectRepoOnHost, probeHost,
  provisionSkills, remoteAttachmentRefs, remoteCleanupScript, remoteSkillsRoot, runOnHost, shellQuote,
  type DiscoveredPeer, type DiscoveredRepo, type HostProbeResult, type PeerDiscovery,
} from "../runner/hosts.ts";
import { createWorkerExecutionEnv, ensureRoleShims, resolveGitCommonDir, roleShimsDir } from "../runner/sandbox.ts";
import { applyUpstream, fetchOriginBase, InvalidPull, landBranchOnBase, mechanicalRebase, publishLandedBase, PullDelivery, pullBody, readReviewChange, runInternalVerification, runProjectCheck, type LandingOutcome } from "../runner/verify.ts";
import { choosePlacement, cleanupWorktree, ensureManagedClone, initializeReplica, provisionWorktree, publishPrivateBranch, transferBranch } from "../runner/worktree.ts";
import type { SecretScrubber } from "../security/secretScrubber.ts";
import type { SecretStore } from "../security/secretStore.ts";
import { cleanupAttachments, resolveAttachments } from "../server/attachments.ts";
import { DiagnosticsEngine, type DiagnosticsReport } from "../system/diagnostics.ts";
import { CaptainInbox, createHistoryExtension, createPiBaseExtension, createWebFetchExtension, OptChatArchive, waitForMateInput, type BusyMode, type ConversationMeta } from "./fleetExtension.ts";
import { holdVerificationFailure, hostCheckGate, liveHostEvidence, pendingReviewFindings, recordHostEvidence, recordReviewAnswer, restoreReviewTools, ReviewWorkerTools, routeFindings, runReviewRound } from "./review.ts";
import { ChatTurnActivity, ChatTurnStream, checkpointWorktree, generationSnapshot, MateTurns, monitorWorker, olderWorkerTrace, progressSignature, restoreCheckpointCommit, turnTranscript, watchWorkerTrace, workerNudge, workerSettlement, type ChatTurnBlock } from "./turnState.ts";

const LANDING_REBASE = "system:landing-rebase", BUILDER_GRACE_MS = 2 * 60_000, LANDING_REBASE_TIMEOUT_MS = 10 * 60_000, MAX_SAME_BASE_ATTEMPTS = 3;
const PROMPT = (f: string) => readFileSync(resolve(import.meta.dirname, "../../prompts", f), "utf8");
const slugify = (raw: string) => raw.toLowerCase().replaceAll(/[^a-z0-9_-]/gu, "-").replace(/^-|-$/gu, "");
const fail = (message: string): ActionReply => ({ status: "failed", message });
const pend = (message: string): ActionReply => ({ status: "pending", message });

export interface ChatToolTrace {
  readonly parentCallId?: string; readonly patch?: string; readonly exitCode?: number;
  readonly id: string; readonly name: string; readonly summary: string; readonly status: "running" | "done" | "error";
  readonly input: string; readonly output: string; readonly startedAt: number; readonly durationMs?: number;
}
export interface ChatMessage {
  readonly attachments?: Attachment[]; readonly awaitingReply?: string; readonly delivery?: BusyMode | "withdrawn" | "failed";
  readonly id: string; readonly mateId: string; readonly role: "user" | "assistant" | "system"; readonly text: string;
  readonly ts: number; readonly startedAt?: number; readonly model?: string; readonly thinking?: string; readonly durationMs?: number;
  readonly tools?: ChatToolTrace[]; readonly cardId?: string; readonly turnContent?: ChatTurnBlock[];
  readonly ui?: { readonly spec?: GenerativeUiSpec; readonly html?: string; readonly uiState?: Record<string, unknown> };
}
export interface LiveStreamState {
  readonly mateId: string; readonly busy: boolean; readonly partialText: string; readonly partialThinking: string;
  readonly thinkingActive?: boolean; readonly activeTools: ChatToolTrace[]; readonly turnContent?: ChatTurnBlock[];
  readonly model?: string; readonly startedAt?: number;
}

function summarizeToolCall(name: string, args: Record<string, unknown>): string {
  const s = (k: string) => (typeof args[k] === "string" ? args[k] : "");
  if (name === "bash") return s("command").trim().split("\n")[0] ? `$ ${s("command").trim().split("\n")[0]!.slice(0, 88)}` : "Run shell command";
  if (name === "read" || name === "write" || name === "edit") return `${name[0]!.toUpperCase()}${name.slice(1)} ${s("path") ? s("path").slice(0, 72) : "file"}`;
  return name === "codemode" ? "Run codemode script" : name === "zoom" ? `Zoom history #${String(args["id"] ?? "")}` : name === "web_fetch" ? (s("url") ? `Fetch ${s("url").slice(0, 72)}` : "Fetch web page") : name.replaceAll("_", " ");
}

function extractBlocks(content: unknown, kind: "text" | "thinking"): string {
  if (kind === "text" && typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content.flatMap((b) => (b && typeof b === "object" && (b as { type?: unknown }).type === kind && typeof (b as Record<string, unknown>)[kind] === "string" ? [((b as Record<string, unknown>)[kind] as string).trim()] : [])).filter(Boolean).join(kind === "thinking" ? "\n\n" : "\n").trim();
}

const isMergeChoice = (a: CardAction) => !a.declines && (a.effect === "merge" || (a.effect === "reply" && /^(?:approve & merge|merge|merge it)$/iu.test(a.label.trim())));
const isMergeApproval = (a: CardAction) => isMergeChoice(a) || (!a.declines && a.effect === "approve");
const pendingMergeHead = (card: Card, repo?: RepoConfig): string | undefined => card.verify?.status === "passed" && card.branchName && card.worktreePath && (card.cardUi?.mergeApprovalHead || repo?.mergePolicy === "ask_always" || (repo?.mergePolicy === "ask_on_breaking" && card.verify.breakingVerdict !== "non_breaking")) ? card.verify.verifiedHead : undefined;

async function generateCardTitle(router: ModelRouter, rawPrompt: string): Promise<{ title: string; searchDescription: string }> {
  const clean = rawPrompt.replaceAll(/\s+/gu, " ").trim();
  const fallback = { title: clean.length > 36 ? `${clean.slice(0, 33).trim()}...` : clean || "New task", searchDescription: clean.slice(0, 100) || "Fleet task" };
  try {
    const out = await router.completeText("titles", { systemPrompt: PROMPT("thread-title.md"), prompt: `Task:\n${clean.slice(0, 800)}`, timeoutMs: 12_000 });
    const p = out?.text ? (JSON.parse(out.text.replace(/^```(?:json)?\s*/u, "").replace(/\s*```$/u, "").trim()) as { title?: string; searchDescription?: string }) : null;
    return { title: p?.title?.trim().slice(0, 36) || fallback.title, searchDescription: p?.searchDescription?.trim().slice(0, 100) || fallback.searchDescription };
  } catch { return fallback; }
}

type GateOptions = { initiatedBy?: string };
type GateCheckpoint = Pick<Card, "epoch" | "state" | "holder"> & { options: GateOptions; settlingWorker?: boolean };
const parkedGate = pend("Merge gate parked for daemon restart.");
const MATE_COMPACT_TOKENS = 256_000, MATE_CACHE_COLD_MS = 5 * 60_000, MATE_COLD_MIN_TOKENS = 24_000;

export class FleetRuntime {
  readonly configStore: ConfigStore; readonly secretStore: SecretStore; readonly scrubber: SecretScrubber;
  readonly bus: EventBus; readonly cards: CardStore; readonly router: ModelRouter;
  readonly decisions: DecisionLayer; readonly dreaming: DreamingService;
  readonly diagnostics: DiagnosticsEngine; readonly optchat: OptChatArchive;
  private readonly reviewTools = new ReviewWorkerTools((s) => this.scrub(s), () => this.router);
  private readonly captainInboxes = new Map<string, CaptainInbox>();
  private readonly mateTurns: MateTurns;
  private readonly pollIntervalMs: number; private readonly compactTokenThreshold: number; private readonly cacheColdMs: number;
  private readonly coldCompactMinTokens: number; private readonly dreamEveryNTurns: number; private readonly dreamEveryNCards: number;
  private readonly mateContext = new Map<string, { tokens: number; lastTurnAt: number }>();
  private readonly mateDreamInFlight = new Set<string>();
  private stopDreamCardWatch?: () => void; private harness!: Harness; private codemodeSandbox: CodemodeSandbox | null = null;
  private mateExtensions: Extension[] = []; private reviewExtensions: Extension[] = []; private workerExtensions: Extension[] = [];
  private dreamerRemovedTools: ToolRegistration[] = [];
  private roleToolNames: Record<"mate" | "worker" | "dreamer", string[]> = { mate: [], worker: [], dreamer: [] };
  private readonly axiTokens = new Map<string, AxiPrincipal>(); private readonly convAxiToken = new Map<string, string>();
  private readonly terminateConvs = new Set<string>(); private readonly yieldedConvs = new Set<string>(); private operatorToken = "";
  private readonly mateConversations = new Map<string, ConversationId>(); private readonly conversationMeta = new Map<string, ConversationMeta>();
  private readonly recentMateCards = new Map<string, string[]>(); private readonly visualSink = new Map<string, (spec: GenerativeUiSpec) => void>();
  private readonly activeTurnTools = new Map<string, Map<string, ChatToolTrace>>(); private readonly chatMessages = new Map<string, ChatMessage[]>();
  private readonly liveStreams = new Map<string, LiveStreamState>(); private readonly mergeGates = new Map<string, Promise<ActionReply>>();
  private readonly activeWorkers = new Map<string, Promise<void>>(); private readonly deferredCleanup = new Set<string>();
  private readonly workerCheckpoints = new Map<string, () => void>(); private readonly activeWorkerAborts = new Map<string, () => Promise<void>>();
  private readonly workerLeaseRenewers = new Map<string, (leaseMs: number, immediate?: boolean) => void>();
  private readonly workerLogByCard = new Map<string, ChatMessage[]>(); private readonly dreamerAlerts = new Map<string, string[]>();
  private readonly landingProjects = new Set<string>(); private readonly upstreamScans = new Map<string, Promise<void>>();
  private readonly nextPullPoll = new Map<string, number>(); private readonly placementRetries = new Map<string, number>();
  private dreamingBusy = false; private lastUpstreamPoll = 0; private backgroundTicks = new Set<Promise<void>>();
  private pollTimer: ReturnType<typeof setInterval> | null = null; private stopped = false; private draining = false;
  private stopGrouping?: () => void; private lastChaseAt = 0; private lastAttachmentCleanup = 0;
  private placementLock: Promise<unknown> = Promise.resolve();
  private readonly chatLogDir: string; private readonly convMapPath: string; private readonly hostId: string;

  constructor(deps: {
    readonly configStore: ConfigStore; readonly secretStore: SecretStore; readonly scrubber: SecretScrubber;
    readonly bus: EventBus; readonly cards: CardStore; readonly router: ModelRouter; readonly decisions: DecisionLayer; readonly dreaming: DreamingService;
    readonly peerDiscovery?: PeerDiscovery; readonly pollIntervalMs?: number; readonly wakeCoalesceMs?: number; readonly minWakeGapMs?: number;
    readonly compactTokenThreshold?: number; readonly cacheColdMs?: number; readonly coldCompactMinTokens?: number; readonly dreamEveryNTurns?: number; readonly dreamEveryNCards?: number;
  }) {
    this.configStore = deps.configStore; this.secretStore = deps.secretStore; this.scrubber = deps.scrubber;
    this.bus = deps.bus; this.cards = deps.cards; this.router = deps.router; this.decisions = deps.decisions; this.dreaming = deps.dreaming;
    this.pollIntervalMs = deps.pollIntervalMs ?? 1_000; this.compactTokenThreshold = deps.compactTokenThreshold ?? MATE_COMPACT_TOKENS;
    this.cacheColdMs = deps.cacheColdMs ?? MATE_CACHE_COLD_MS; this.coldCompactMinTokens = deps.coldCompactMinTokens ?? MATE_COLD_MIN_TOKENS;
    this.dreamEveryNTurns = deps.dreamEveryNTurns ?? DREAM_EVERY_N_TURNS; this.dreamEveryNCards = deps.dreamEveryNCards ?? DREAM_EVERY_N_CARDS;
    this.mateTurns = new MateTurns(deps.minWakeGapMs, deps.wakeCoalesceMs);
    this.diagnostics = new DiagnosticsEngine(deps);
    this.optchat = new OptChatArchive(deps.configStore.fleetHome);
    this.chatLogDir = join(deps.configStore.fleetHome, "harness", "chats");
    this.convMapPath = join(deps.configStore.fleetHome, "harness", "conversations.json");
    mkdirSync(this.chatLogDir, { recursive: true });
    this.hostId = deps.configStore.getLocalHost().id;
    if (existsSync(this.convMapPath)) try { for (const [k, v] of Object.entries(JSON.parse(readFileSync(this.convMapPath, "utf8")) as Record<string, number>)) this.mateConversations.set(k, Number(v) as ConversationId); } catch {}
  }

  private scrub = (s: string) => this.scrubber.scrubText(s);
  private homeHost = (repo: RepoConfig) => this.configStore.getHost(repo.cloneHostId ?? repo.hostId);
  private cardHost = (card: Card, repo: RepoConfig) => this.configStore.getHost(card.host ?? repo.cloneHostId ?? repo.hostId);
  private sameCard = (card: Pick<Card, "id" | "epoch" | "state" | "holder">): Card | null => { const live = this.cards.get(card.id); return live && live.epoch === card.epoch && live.state === card.state && live.holder === card.holder ? live : null; };
  private async notifyConfig(kind: string, id: string) { await this.diagnostics.run(); this.bus.publish("config.updated", { kind, id }); }
  private closeAndCleanup(cardId: string, result: string, by: string) { const closed = this.cards.closeCard(cardId, result, by); if (closed) this.cleanupCardWorktreeIfPresent(closed.card); return closed; }
  private setVerify(id: string, verify: VerifySummary, prUrl?: string) { this.cards.updateExecution(id, { ...(prUrl ? { prUrl } : {}), verify: { ...verify, updatedAt: Date.now() } }); }
  private holdFail(card: Pick<Card, "id" | "mate">, by: string, reason: string, extra?: { initiatedBy?: string; failed?: boolean; verify?: VerifySummary }): ActionReply {
    const message = this.scrub(reason);
    if (extra?.verify) this.setVerify(card.id, { ...extra.verify, status: "failed", landingMessage: message });
    this.cards.hold(card.id, card.mate, { by, reason: message, initiatedBy: extra?.initiatedBy, failed: extra?.failed });
    return fail(message);
  }
  private saveConvMap = () => writeFileSync(this.convMapPath, JSON.stringify(Object.fromEntries([...this.mateConversations].map(([k, v]) => [k, Number(v)])), null, 2), "utf8");
  private chatFilePath = (mateId: string) => join(this.chatLogDir, `${mateId.replaceAll(/[^A-Za-z0-9_-]/gu, "_")}.json`);
  getChatHistory(mateId: string): ChatMessage[] { let msgs = this.chatMessages.get(mateId); if (!msgs) { msgs = []; const p = this.chatFilePath(mateId); if (existsSync(p)) try { msgs = JSON.parse(readFileSync(p, "utf8")) as ChatMessage[]; } catch {} this.chatMessages.set(mateId, msgs); } return msgs; }
  private saveChat(mateId: string, list: ChatMessage[]) { const path = this.chatFilePath(mateId); writeFileSync(`${path}.tmp`, JSON.stringify(list.filter((m, i) => m.awaitingReply || i >= list.length - 300)), "utf8"); renameSync(`${path}.tmp`, path); }
  private appendChatMessage(mateId: string, msg: ChatMessage): ChatMessage { const list = this.getChatHistory(mateId), i = list.findIndex((m) => m.id === msg.id); if (i < 0) list.push(msg); else list[i] = msg; this.saveChat(mateId, list); this.bus.publish("chat.message", { mateId, message: msg }); return msg; }
  updateChatMessageUiState(mateId: string, messageId: string, patch: Record<string, unknown>): ChatMessage | null { const list = this.getChatHistory(mateId), idx = list.findIndex((m) => m.id === messageId); if (idx < 0) return null; const cur = list[idx]!, updated: ChatMessage = { ...cur, ui: { ...cur.ui, uiState: { ...cur.ui?.uiState, ...patch } } }; list[idx] = updated; this.saveChat(mateId, list); this.bus.publish("chat.ui_state", { mateId, messageId, uiState: updated.ui?.uiState }); return updated; }
  private async workerConversation(cardId: string) { const card = this.cards.get(cardId); if (!card?.conversationId) throw new Error("No worker conversation for this card."); const conv = await this.harness.conversation(Number(card.conversationId) as ConversationId, BACKGROUND_CONTEXT); if (!conv) throw new Error("Worker transcript unavailable."); return { conv, owner: { cardId, conversationId: card.conversationId, mateId: card.mate } }; }
  async steerReviewer(cardId: string, text: string) { const id = this.cards.get(cardId)?.conversationId; if (id && this.reviewTools.assignments.has(id)) await (await this.workerConversation(cardId)).conv.submit({ type: "input", content: `Captain guidance: ${this.scrub(text)}`, whenBusy: "steer" }, BACKGROUND_CONTEXT); }
  watchWorkerTrace = async (cardId: string, publish: (event: unknown) => void) => { const { conv, owner } = await this.workerConversation(cardId); return watchWorkerTrace(conv, owner, this.scrubber, publish); };
  olderWorkerTrace = async (cardId: string, through: number) => { const { conv, owner } = await this.workerConversation(cardId); return olderWorkerTrace(conv, owner, through, this.scrubber); };
  getWorkerLogs = (cardId: string): ChatMessage[] => this.workerLogByCard.get(cardId) ?? [];
  private appendWorkerLog(cardId: string, msg: ChatMessage) { const list = this.workerLogByCard.get(cardId) ?? []; list.push(msg); this.workerLogByCard.set(cardId, list.slice(-200)); this.bus.publish("worker.log", { cardId, message: msg }); }
  getLiveStream = (mateId: string): LiveStreamState => this.liveStreams.get(mateId) ?? { mateId, busy: false, partialText: "", partialThinking: "", activeTools: [] };
  private setLiveStream(state: LiveStreamState) { this.liveStreams.set(state.mateId, state); this.bus.publish("chat.stream", { stream: state }); }
  private recordUsageFromMessage(provider: string, tier: string, msg: { readonly role?: string; readonly usage?: { input: number; output: number; cacheRead: number; cost?: { total: number } } } | undefined) { if (msg?.role === "assistant" && msg.usage) this.router.recordUsage(provider, { inputTokens: msg.usage.input, outputTokens: msg.usage.output, cacheReadTokens: msg.usage.cacheRead, costUsd: msg.usage.cost?.total }, tier); }
  runDiagnostics = (opts?: { readonly probeRemoteHosts?: boolean }): Promise<DiagnosticsReport> => this.diagnostics.run(opts);
  discoverPeers = (): DiscoveredPeer[] => this.diagnostics.discoverPeers();
  discoverReposOnHost = (hostId?: string, searchPath?: string): Promise<DiscoveredRepo[]> => discoverGitReposOnHost(this.configStore.getHost(hostId), searchPath ? [searchPath] : undefined);
  async probeHostById(hostId: string, bootstrap = false): Promise<HostProbeResult> { const host = this.configStore.getHost(hostId), probe = bootstrap ? await bootstrapRemoteHost(host) : await probeHost(host); this.diagnostics.recordHostProbe(probe); this.bus.publish(bootstrap ? "host.bootstrapped" : "host.probed", { hostId: host.id, reachable: probe.reachable, ...(bootstrap ? { shimsInstalled: probe.shimsInstalled } : {}) }); return probe; }
  bootstrapHostById = (hostId: string) => this.probeHostById(hostId, true);
  async addAndBootstrapHost(input: { readonly id?: string; readonly label?: string; readonly sshTarget: string; readonly fleetHome?: string; readonly maxConcurrentWorkers?: number; readonly heavyCommandSlots?: number; readonly tags?: readonly string[] }): Promise<{ readonly host: HostConfig; readonly probe: HostProbeResult }> {
    const clean = input.sshTarget.trim(), id = (input.id?.trim() || clean.replace(/^[^@]+@/u, "").split(".")[0] || "remote").toLowerCase().replaceAll(/[^a-z0-9_.-]/gu, "-");
    const host = HostConfigSchema.parse({ id, label: input.label?.trim() || id, sshTarget: clean, fleetHome: input.fleetHome?.trim() || "~/.fleet-v4", enabled: true, tags: input.tags ? [...input.tags] : ["ssh"], maxConcurrentWorkers: input.maxConcurrentWorkers ?? 8, heavyCommandSlots: input.heavyCommandSlots ?? 2 });
    this.configStore.upsertHost(host); const probe = await this.bootstrapHostById(host.id); this.bus.publish("config.updated", { kind: "host", id: host.id }); return { host, probe };
  }

  async addOrCloneRepo(input: Partial<Omit<RepoConfig, "path" | "lastSync" | "cowPaths">> & { readonly source: string; readonly cowPaths?: readonly string[]; readonly useDirectPath?: boolean }): Promise<{ readonly repo: RepoConfig; readonly freshlyCloned: boolean; readonly cloneOrigin: string }> {
    const host = this.configStore.getHost(input.cloneHostId ?? (input.id && this.configStore.getRepo(input.id)?.cloneHostId) ?? input.hostId), rawSource = input.source.trim();
    const derivedName = input.name?.trim() || rawSource.replace(/\.git$/iu, "").split(/[/:]/u).filter(Boolean).pop() || "repo", id = slugify(input.id?.trim() || derivedName);
    const needsInspect = !(input.baseBranch?.trim() && input.cowPaths?.length), insp = needsInspect && !/^(?:https?:\/\/|ssh:\/\/|git@|git:\/\/)/iu.test(rawSource) ? await inspectRepoOnHost(host, rawSource) : null;
    const managedPath = input.useDirectPath ? rawSource : this.configStore.managedRepoPath(id, host.id);
    const draft = RepoConfigSchema.parse({ publishToOrigin: input.publishToOrigin, id, name: input.name?.trim() || derivedName, source: rawSource, path: managedPath, hostId: input.hostId || "", cloneHostId: host.id, delivery: input.delivery, mergeMethod: input.mergeMethod, prCiTimeoutMs: input.prCiTimeoutMs, baseBranch: input.baseBranch?.trim() || insp?.baseBranch || "main", mergePolicy: input.mergePolicy ?? "ask_on_breaking", rigor: input.rigor ?? "standard", review_reviewer_per_round: input.review_reviewer_per_round ?? "same", sandbox: input.sandbox ?? true, cowPaths: input.cowPaths?.length ? [...input.cowPaths] : insp?.suggestedCowPaths.length ? [...insp.suggestedCowPaths] : ["node_modules", ".venv", "target"], hostChecks: input.hostChecks, startupScript: input.startupScript ?? "", maxReviewRounds: input.maxReviewRounds ?? 2 });
    if (input.useDirectPath) { const repo = this.configStore.upsertRepo(draft); await this.notifyConfig("repo", repo.id); return { repo, freshlyCloned: false, cloneOrigin: rawSource }; }
    const cloned = await ensureManagedClone({ repo: draft, host, managedPath });
    if (!cloned.ok) throw new Error(`Could not clone ${rawSource} into Fleet on ${host.id}: ${cloned.error}`);
    const post = needsInspect ? await inspectRepoOnHost(host, cloned.managedPath) : null;
    const repo = this.configStore.upsertRepo({ ...draft, path: cloned.managedPath, baseBranch: input.baseBranch?.trim() || cloned.baseBranch || post?.baseBranch || "main", cowPaths: input.cowPaths?.length ? [...input.cowPaths] : draft.cowPaths.length ? draft.cowPaths : [...(post?.suggestedCowPaths ?? ["node_modules", ".venv", "target"])] });
    await this.notifyConfig("repo", repo.id);
    return { repo, freshlyCloned: cloned.freshlyCloned, cloneOrigin: cloned.cloneOrigin };
  }

  async start(beforeResume?: () => void): Promise<void> {
    ensureRoleShims(this.configStore.shimsDir);
    const secretsDir = join(this.configStore.fleetHome, "secrets"), tokenPath = join(secretsDir, "axi.token");
    mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
    this.operatorToken = `flt_${randomBytes(18).toString("base64url")}`;
    writeFileSync(tokenPath, this.operatorToken, { mode: 0o600 });
    chmodSync(tokenPath, 0o600);
    this.axiTokens.set(this.operatorToken, { role: "mate", mateId: "firstmate", captain: true });

    const diagPromise = this.diagnostics.run();
    const [storage, images] = await Promise.all([openNodeSqliteStorage(join(this.configStore.fleetHome, "harness", "durable.db")), createNodePhotonImages().catch(() => undefined)]);
    const registry = createRegistry();
    const updateTools = (convId: string, mutate: (map: Map<string, ChatToolTrace>) => void) => {
      const map = this.activeTurnTools.get(convId); if (!map) return;
      mutate(map);
      const m = this.conversationMeta.get(convId);
      if (m?.role === "mate") this.setLiveStream({ ...this.getLiveStream(m.mateId), busy: true, activeTools: [...map.values()] });
    };
    const renewIfWorker = (convId: string, ms: number) => { const m = this.conversationMeta.get(convId); if (m?.role === "worker" && m.cardId) this.workerLeaseRenewers.get(m.cardId)?.(ms, true); };

    const baseExt = createPiBaseExtension({
      router: this.router, fleetHome: this.configStore.fleetHome, scrubber: this.scrubber,
      firstmatePrompt: PROMPT("firstmate.md"), lanePrompt: PROMPT("lane.md"), workerPrompt: PROMPT("worker.md"), dreamerPrompt: PROMPT("dreamer-proactive.md"),
      callbacks: {
        getMeta: (id) => this.conversationMeta.get(id), getEcosystemSnapshot: () => this.diagnostics.renderEcosystemSnapshot(),
        onToolStart: (convId, info) => { renewIfWorker(convId, WORKER_TOOL_LEASE_MS); updateTools(convId, (map) => { const shell = info.name === "bash" && typeof info.args.command === "string" ? this.scrub(info.args.command) : undefined; map.set(info.id, { id: info.id, name: info.name, parentCallId: info.parentCallId, status: "running", summary: this.scrub(summarizeToolCall(info.name, shell === undefined ? info.args : { command: shell })), input: shell ?? this.scrub(JSON.stringify(info.args, null, 2)).slice(0, 4000), output: "", startedAt: Date.now() }); }); },
        onToolEnd: (convId, info) => { renewIfWorker(convId, WORKER_ACTIVE_LEASE_MS); updateTools(convId, (map) => { const prev = map.get(info.id), now = Date.now(); map.set(info.id, { id: info.id, name: info.name, parentCallId: prev?.parentCallId, summary: prev?.summary ?? info.name, status: info.isError ? "error" : "done", input: prev?.input ?? "", output: this.scrub(info.output).slice(0, 6000), startedAt: prev?.startedAt ?? now, durationMs: prev ? Math.max(1, now - prev.startedAt) : 1 }); }); },
        consumeTerminateTurn: (convId) => this.terminateConvs.delete(convId),
      },
    });
    const codingExt = createCodingTools(images ? { images } : undefined), webExt = createWebFetchExtension(this.scrubber);
    const historyExt = createHistoryExtension({ optchat: this.optchat, scrubber: this.scrubber, getMeta: (id) => this.conversationMeta.get(id), onYield: (convId) => { this.yieldedConvs.add(convId); } });
    this.codemodeSandbox = new CodemodeSandbox();
    const codemodeExt = createCodemodeExtension({ sandbox: this.codemodeSandbox });
    for (const ext of [baseExt, this.reviewTools.extension, codingExt, codemodeExt, webExt, historyExt]) registry.install(ext);
    this.mateExtensions = [baseExt, codingExt, codemodeExt, webExt, historyExt];
    this.reviewExtensions = [codingExt, codemodeExt];
    this.workerExtensions = [baseExt, codingExt, codemodeExt, webExt];
    this.dreamerRemovedTools = (codingExt.tools ?? []).filter((t) => t.name === "write" || t.name === "edit");
    const toolNamesOf = (exts: readonly Extension[]) => exts.flatMap((e) => (e.tools ?? []).filter((t) => !t.name.startsWith("pi.codemode.")).map((t) => t.name));
    this.roleToolNames = { mate: toolNamesOf(this.mateExtensions), worker: toolNamesOf(this.workerExtensions), dreamer: toolNamesOf(this.workerExtensions).filter((n) => n !== "write" && n !== "edit") };

    this.harness = await Harness.open(storage, {
      models: this.router.models, registry,
      env: ({ conversationId, cwd }) => {
        const convKey = String(conversationId), m = this.conversationMeta.get(convKey), a = this.reviewTools.assignments.get(convKey);
        if (a || cwd?.endsWith(".review")) {
          if (!a?.launch || a.worktree !== cwd || a.verdict) throw new Error("No open reviewer sandbox.");
          return createRemoteWorkerExecutionEnv({ host: a.host, worktreePath: cwd, baseBranch: "", review: a.launch });
        }
        const axiToken = this.convAxiToken.get(convKey) ?? "";
        if (m?.role === "worker" && m.worktreePath) {
          const canonical = m.repoId ? this.configStore.getRepo(m.repoId) : undefined;
          const host = this.configStore.getHost((m.cardId && this.cards.get(m.cardId)?.host) || canonical?.cloneHostId), repo = canonical && this.configStore.executionRepo(canonical, host.id);
          const extraEnv = { ...(repo && this.secretStore.getEnvForRepo(repo.id)), FLEET_CARD: m.cardId ?? "", FLEET_WORKTREE: m.worktreePath, FLEET_BRANCH: m.branchName ?? "", FLEET_API_URL: host.sshTarget ? this.diagnostics.getRemoteApiUrl() : this.diagnostics.getLocalApiUrl(), FLEET_AXI_TOKEN: axiToken };
          return host.sshTarget
            ? createRemoteWorkerExecutionEnv({ host, worktreePath: m.worktreePath, baseBranch: repo?.baseBranch ?? "main", extraEnv, sandboxRepo: repo?.sandbox ? repo.path : undefined, skillsRoot: m.skills?.length ? remoteSkillsRoot(m.worktreePath) : undefined })
            : createWorkerExecutionEnv({ enabled: repo?.sandbox ?? true, worktreePath: m.worktreePath, gitCommonDir: resolveGitCommonDir(m.worktreePath), mainRepoPath: repo?.path ?? null, skillDirs: m.skills?.map((s) => s.dir), otherRepoPaths: this.configStore.get().repos.filter((r) => r.id !== repo?.id && !this.homeHost(r).sshTarget).map((r) => r.path), fleetHome: this.configStore.fleetHome, workspacesRoot: this.configStore.workspacesDir, shimsDir: this.configStore.shimsDir, baseBranch: repo?.baseBranch ?? "main" }, extraEnv);
        }
        return new NodeExecutionEnv({ cwd: cwd ?? homedir(), shellEnv: { ...process.env, PATH: `${roleShimsDir(this.configStore.shimsDir, m?.role === "dreamer" ? "dreamer" : "mate")}:${process.env["PATH"] ?? ""}`, FLEET_HOME: this.configStore.fleetHome, FLEET_API_URL: this.diagnostics.getLocalApiUrl(), FLEET_AXI_TOKEN: axiToken || this.operatorToken } });
      },
      settings: { afterFailedRun: "continue", stream: { timeoutMs: 120_000 }, retry: { maxRetries: 2 }, progress: { partialIntervalMs: 40, outputIntervalMs: 40, persistWithinMs: 1_000 }, toolExecution: "parallel" },
    }, BACKGROUND_CONTEXT);
    for (const [mate, id] of this.mateConversations) this.bindMate(mate, String(id));
    this.stopGrouping = new InitiativeGrouping(this.cards, this.decisions, this.router, this.bus, this.scrubber).start();
    for (const file of readdirSync(this.chatLogDir).filter((f) => f.endsWith(".json"))) {
      for (const msg of this.getChatHistory(file.slice(0, -5)).filter((m) => m.awaitingReply)) {
        const note = this.getChatHistory(msg.mateId).find((m) => m.id === `${msg.id}-resume`)?.text ?? `Fleet restarted before replying. Continuing: ${msg.text}`;
        this.appendChatMessage(msg.mateId, { id: `${msg.id}-resume`, mateId: msg.mateId, role: "system", text: note, ts: Date.now() });
        void this.mateTurns.run(msg.mateId, () => this.runMateTurn(msg.mateId, msg, note)).catch((e) => this.bus.publish("chat.resume_error", { mateId: msg.mateId, reason: this.scrub(String(e)) }));
      }
    }
    beforeResume?.();
    await this.resumeWorkers(this.resumeMergeGates());
    this.harness.resume();
    this.dreaming.seedScheduleIfNew();
    await diagPromise;
    this.stopDreamCardWatch = this.bus.subscribe((e) => {
      if (this.stopped || (e.type !== "card.done" && e.type !== "card.canceled")) return;
      const card = typeof e.data["cardId"] === "string" ? this.cards.get(e.data["cardId"]) : undefined;
      if (card && card.createdBy !== "system:review" && this.dreaming.recordCardClosed(card.mate, this.dreamEveryNCards)) this.scheduleMateDream(card.mate);
    });
    this.cleanOldAttachments();
    this.pollTimer = setInterval(() => { void this.tick(); }, this.pollIntervalMs);
  }

  getRegisteredTools = (role: "mate" | "worker" | "dreamer" = "mate"): readonly string[] => this.roleToolNames[role];
  routingStatus = async () => { const c = await this.decisions.activeClassifier(); return this.router.routingStatus(c ? `${c.provider}/${c.id}` : null); };
  getOperatorToken = () => this.operatorToken;

  mintAxiToken(principal: AxiPrincipal): string {
    if (principal.convId) { const prev = this.convAxiToken.get(principal.convId); if (prev) this.axiTokens.delete(prev); }
    const token = `flt_${randomBytes(18).toString("base64url")}`;
    this.axiTokens.set(token, principal);
    if (principal.convId) this.convAxiToken.set(principal.convId, token);
    return token;
  }
  revokeConvAxiToken(convId: string) { const prev = this.convAxiToken.get(convId); if (prev) this.axiTokens.delete(prev); this.convAxiToken.delete(convId); }

  async executeAxi(token: string | null, args: readonly string[]): Promise<AxiResult> {
    const principal = token ? this.axiTokens.get(token.trim()) : undefined;
    if (!principal) return { exitCode: 1, stdout: `${encodeToon({ error: "Unauthorized: invalid or missing Fleet AXI token." })}\n` };
    if (principal.role === "worker") {
      const live = this.cards.get(principal.cardId);
      if (!live || live.epoch !== principal.epoch) return { exitCode: 1, stdout: `${encodeToon({ error: "Worker token expired for this card epoch." })}\n` };
    }
    const res = await runAxi(principal, this.createAxiBackend(principal), args);
    return { exitCode: res.exitCode, stdout: this.scrub(res.stdout) };
  }

  private touchMateCard(mateId: string, card: Card) { if (card.project && card.kindSource !== "mate:emit") this.recentMateCards.set(mateId, [card.id, ...(this.recentMateCards.get(mateId) ?? []).filter((id) => id !== card.id)].slice(0, 20)); }

  private createAxiBackend(principal: AxiPrincipal): AxiBackend {
    return {
      getPulse: () => this.cards.getPulse(), listQueue: (project) => this.cards.mergeQueue.list(project),
      manageQueue: (mate, project, id, action) => this.manageQueue(project, id, action, mate), listCards: (filter) => this.cards.list(filter),
      getCardDetail: (cardId) => {
        const card = this.cards.get(cardId); if (!card) return null;
        if (principal.role === "mate") this.touchMateCard(principal.mateId, card);
        const init = card.initiativeId ? this.cards.getInitiative(card.initiativeId) : null;
        return { card, entries: this.cards.listEntries(cardId, false), initiative: init ? { id: init.id, title: init.title } : null, unblocks: this.cards.listDependents(cardId).map((d) => ({ id: d.id, title: d.title, state: d.state })) };
      },
      getModels: async () => { const { rows, accounts } = await this.routingStatus(); return { routing: rows, accounts }; },
      getAccounts: () => this.router.getAccountStatuses(),
      getStatus: async (probe) => {
        const r = await this.diagnostics.run({ probeRemoteHosts: probe });
        return {
          status: r.overallStatus, server: r.server.url, setup: `${r.setupProgress.completed}/${r.setupProgress.total}`,
          hosts: r.hosts.map((h) => ({ id: h.hostId, ssh: h.sshTarget ?? "local", reachable: h.reachable, os: `${h.platform}/${h.arch}`, cpus: h.cpus, ram_gb: h.memoryGb })),
          repos: r.repos.map((rp) => ({ id: rp.id, host: rp.hostId, branch: rp.baseBranch, merge: rp.mergePolicy, rigor: rp.rigor, sandbox: rp.sandbox, cloned: rp.cloneExists, lastSync: this.configStore.getRepo(rp.id)?.lastSync ?? null })),
          issues: r.issues.map((i) => ({ severity: i.severity, title: i.title, detail: i.detail })),
        };
      },
      dispatchCard: (p, args) => this.handleToolDispatch(p.convId ?? "", { ...args, mate: args.mate ?? p.mateId }, p.mateId),
      assignInitiative: (id, initiative) => this.cards.assignCardInitiative(id, initiative),
      addNeeds: (cardId, needs) => { try { const u = this.cards.addNeeds(cardId, needs); return { status: "updated", card: u.id, needs: u.needs, message: `Updated ${u.id} dependencies: needs=[${u.needs.join(", ")}] (state=${u.state}).` }; } catch (err) { return fail(`Failed to add dependencies: ${err instanceof Error ? err.message : String(err)}`); } },
      routeHold: (id, mate, command, summary) => {
        const card = this.cards.get(id);
        if (card?.state !== "held" || card.holder !== mate || this.mergeGates.has(id)) throw new Error("Only the current holder may route this hold.");
        if (command === "return") { if (mate === card.mate || !summary?.trim()) throw new Error("Return an escalated card with a guidance summary."); return this.cards.hold(id, card.mate, { by: mate, reason: this.scrub(summary) })!; }
        const parent = this.cards.parentMate(mate);
        if (parent) return this.cards.hold(id, parent, { by: mate, reason: this.scrub(summary || "Needs your judgment.") })!;
        if (card.verify?.awaitingReviewAnswers) throw new Error("Use fleet emit --card <id> --review-finding <fid> for review questions.");
        const text = this.scrub(summary?.trim() || card.cardUi?.summary?.trim() || latestWorkerReport(this.cards.listEntries(id, false), card.epoch)?.entry.text?.trim() || card.title);
        return this.cards.hold(id, "captain", { cardUi: { ...(card.cardUi ?? { actions: [], uiState: {} }), summary: text, uiState: card.cardUi?.uiState ?? {} }, reason: text, by: mate })!;
      },
      emitCard: (p, args) => this.handleToolEmitCard(p.convId ?? "", args, p.mateId),
      settleReview: (p, cardId, findingId, declined, answer) => {
        const card = this.cards.get(cardId);
        return card && card.holder === p.mateId && !this.mergeGates.has(cardId) && recordReviewAnswer(this.cards, card, findingId, p.mateId, declined, this.scrub(answer))
          ? { status: "updated", card: cardId, message: `Recorded decision for ${findingId}.` } : fail(`No matching review question held by ${p.mateId} on ${cardId}.`);
      },
      closeCard: (p, cardId, result) => {
        const ex = this.cards.get(cardId); if (!ex) return { status: "not_found", message: `Card ${cardId} not found.` };
        this.touchMateCard(p.mateId, ex);
        if (ex.state === "done") return { status: "already_done", message: `Card ${cardId} already done (no-op).` };
        const clean = this.scrub(result), closed = this.closeAndCleanup(cardId, clean, p.mateId);
        return closed ? { status: "done", result: clean, message: `Card ${cardId} marked done.${closed.unlocked.length ? ` Unblocked: ${closed.unlocked.map((c) => c.id).join(", ")}.` : ""}` } : { status: "not_found", message: `Card ${cardId} not found.` };
      },
      cancelCard: (p, cardId, reason, cancelExclusiveNeeds) => {
        const ex = this.cards.get(cardId); if (!ex) return { status: "not_found", message: `Card ${cardId} not found.` };
        this.touchMateCard(p.mateId, ex);
        if (ex.state === "canceled") return { status: "already_canceled", message: `Card ${cardId} already canceled (no-op).` };
        const clean = this.scrub(reason), res = this.cards.cancelCard(cardId, clean, p.mateId, { cancelExclusiveNeeds });
        if (!res) return { status: "not_found", message: `Card ${cardId} not found.` };
        for (const c of [res.card, ...res.canceledDeps]) this.cleanupCardWorktreeIfPresent(c);
        const notes = [res.canceledDeps.length ? `${res.canceledDeps.length} exclusive prerequisite(s) canceled` : "", res.impactedDependents.length ? `${res.impactedDependents.length} waiting dependent(s) woken for review` : ""].filter(Boolean);
        return { status: "canceled", reason: clean, message: `Card ${cardId} canceled${notes.length ? ` (${notes.join("; ")})` : ""}.` };
      },
      recordEvidence: async (p, cardId, args) => {
        const card = this.cards.get(cardId), repo = card?.project ? this.configStore.getRepo(card.project) : undefined;
        return !repo || !card?.worktreePath || card.state === "done" || card.state === "canceled" ? fail(`Card ${cardId} does not have an active repo worktree.`) : recordHostEvidence({ cards: this.cards, dir: this.configStore.evidenceDir, cardId: card.id, worktree: card.worktreePath, worktreeHost: this.cardHost(card, repo), by: p.captain ? "captain" : `mate:${p.mateId}`, args, scrub: this.scrub });
      },
      requestMerge: (p, cardId) => { const c = this.cards.get(cardId); if (c) this.touchMateCard(p.mateId, c); return this.runMergeGate(cardId, { initiatedBy: p.mateId }); },
      runSetup: (p, args) => this.handleToolSetup(p.convId ?? "", args, p.mateId),
      attachUi: (p, payload) => {
        const cleanSpec = payload.spec ? (JSON.parse(this.scrub(JSON.stringify(payload.spec))) as GenerativeUiSpec) : undefined, cleanHtml = payload.html ? this.scrub(payload.html) : undefined;
        const invalid = cleanSpec && visualError(cleanSpec);
        if (invalid) throw new Error(invalid);
        if (p.role === "worker") { this.cards.updateCardUi(p.cardId, { spec: cleanSpec, html: cleanHtml }); return `Visual attached to card ${p.cardId}.`; }
        const sink = p.convId && this.visualSink.get(p.convId);
        if (!sink || !cleanSpec || cleanHtml) throw new Error("Native visuals require an active mate turn");
        sink(cleanSpec);
        return "Generative UI attached to this turn.";
      },
      workerReport: (p, report, ui) => {
        if (this.mergeGates.has(p.cardId)) return fail(`Merge gate in progress for ${p.cardId}.`);
        const opt = (text?: string) => (text === undefined ? undefined : this.scrub(text));
        const clean: WorkerReport = { ...report, summary: opt(report.summary)!, evidence: opt(report.evidence), needs: opt(report.needs), pr: opt(report.pr) === report.pr ? report.pr : undefined, replyTo: opt(report.replyTo), checks: report.checks?.map((c) => ({ ...c, command: opt(c.command)! })) };
        const cardUi = ui && (ui.actions?.length || ui.spec || ui.html) ? { summary: clean.summary, recommendation: clean.needs, actions: ui.actions?.map((a) => ({ ...a, id: opt(a.id)!, label: opt(a.label)! })) ?? [], spec: ui.spec && (JSON.parse(this.scrub(JSON.stringify(ui.spec))) as GenerativeUiSpec), html: opt(ui.html), uiState: {} } : undefined;
        const card = this.cards.recordWorkerReport(p.cardId, p.epoch, clean, { cardUi });
        if (!card) return fail(`Card ${p.cardId} is no longer running for this worker.`);
        if (REPORT_EFFECTS[report.status] !== "continue") this.terminateConvs.add(p.convId);
        return { status: "reported", report: report.status, card: card.id, state: card.state, message: `Reported ${report.status}. ${card.id} is now ${card.state}. ${reportAdvice(report.status, card.state)}` };
      },
      dreamerAlert: async (p, prompt) => {
        const clean = this.scrub(prompt.trim()), sent = this.dreamerAlerts.get(p.convId);
        if (!clean) return "Skipped empty alert.";
        if (sent?.length) return "Already notified First Mate during this run.";
        sent?.push(clean);
        if (!this.dreaming.shouldDeliverWake(clean)) return "Alert matched the previous proactive update; suppressed duplicate wake.";
        this.cards.enqueueSystemWake("firstmate", "dream.alert", `Proactive Dreamer alert:\n${clean}`, { source: "dreamer" });
        return "Notified First Mate via durable inbox.";
      },
    };
  }

  async stopAtQuietPoint(timeoutMs = 600_000): Promise<void> { this.draining = true; let timer: ReturnType<typeof setTimeout> | undefined; try { await Promise.race([this.mateTurns.drain(), new Promise<void>((r) => { timer = setTimeout(r, timeoutMs); })]); } finally { clearTimeout(timer); } await this.stop(); }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    for (const [mateId, history] of this.chatMessages) { const tools = this.getLiveStream(mateId).activeTools.filter((t) => t.status === "running").map((t) => t.summary); for (const input of history.filter((m) => m.awaitingReply)) this.appendChatMessage(mateId, { id: `${input.id}-resume`, mateId, role: "system", ts: Date.now(), text: `Fleet restarted before replying.${tools.length ? ` Tool work may be incomplete: ${tools.join(", ")}.` : ""} Continuing: ${input.text}` }); }
    this.stopGrouping?.(); this.stopDreamCardWatch?.(); await Promise.allSettled([...this.backgroundTicks, ...this.upstreamScans.values()]);
    if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; }
    for (const checkpoint of this.workerCheckpoints.values()) checkpoint();
    await this.harness?.close(BACKGROUND_CONTEXT); await Promise.allSettled([...this.activeWorkers.values(), ...this.mergeGates.values()]);
    await this.codemodeSandbox?.close().catch(() => {}); this.codemodeSandbox = null;
  }

  private async handleToolSetup(convId: string, args: AxiSetupInput, fallbackMateId = "firstmate"): Promise<ActionReply> {
    const action = args.action.trim().toLowerCase(), mp = MERGE_POLICIES.includes(args.mergePolicy as MergePolicy) ? (args.mergePolicy as MergePolicy) : undefined;
    if (action === "scan_machines") { const p = this.discoverPeers(); return { status: "ok", machines: p, message: p.length ? "Discovered machines." : "No additional Tailscale or SSH machines discovered." }; }
    if (action === "scan_repos") { const r = await this.discoverReposOnHost(args.hostId, args.searchPath); return { status: "ok", repos: r, message: r.length ? "Found git repositories." : `No git repositories found on ${args.hostId || this.hostId}.` }; }
    if (action === "add_machine") {
      const sshTarget = args.sshTarget?.trim() || args.id?.trim();
      if (!sshTarget) return fail("Provide ssh_target (e.g. build-box or user@host).");
      const { host, probe } = await this.addAndBootstrapHost({ id: args.id, label: args.name, sshTarget, maxConcurrentWorkers: args.maxConcurrentWorkers });
      return { status: probe.reachable ? "ok" : "failed", id: host.id, message: probe.reachable ? `Connected and bootstrapped machine '${host.id}' (${probe.platform}/${probe.arch}, ${probe.cpus} cores, ${probe.memoryGb}GB RAM, ${probe.latencyMs}ms).` : `Added machine '${host.id}', but SSH probe failed: ${probe.error ?? "unreachable"}.` };
    }
    if (action === "remove_machine" || action === "remove_repo" || action === "remove_lane") {
      if (!args.id) return fail("Provide id to remove.");
      const kind = action === "remove_machine" ? "host" : action === "remove_repo" ? "repo" : "lane";
      const ok = kind === "host" ? this.configStore.deleteHost(args.id) : kind === "repo" ? this.configStore.deleteRepo(args.id) : this.configStore.deleteLane(args.id);
      if (!ok) return fail(`Could not remove '${args.id}'.`);
      await this.notifyConfig(kind, args.id);
      return { status: "ok", id: args.id, message: `Removed ${kind === "host" ? "machine" : kind === "repo" ? "project" : "lane"} '${args.id}'.` };
    }
    if (action === "add_repo") {
      if (!args.source?.trim()) return fail("Provide source (a git URL or local path) to clone into Fleet.");
      const res = await this.addOrCloneRepo({ id: args.id, name: args.name, source: args.source, hostId: args.hostId, baseBranch: args.baseBranch, mergePolicy: mp, sandbox: args.sandbox, cowPaths: args.cowPaths, startupScript: args.startupScript });
      return { status: "ok", id: res.repo.id, message: `Project '${res.repo.id}' is ready on machine '${res.repo.cloneHostId}' (${res.freshlyCloned ? "freshly cloned" : "updated"} Fleet copy from ${res.cloneOrigin}, branch=${res.repo.baseBranch}, rigor=${res.repo.rigor}).` };
    }
    if (action === "update_repo") {
      const existing = args.id ? this.configStore.getRepo(args.id) : undefined;
      if (!existing) return fail(args.id ? `Project '${args.id}' not found.` : "Provide id of the project to update.");
      const rigor = args.rigor as RepoConfig["rigor"] | undefined, mergeMethod = args.mergeMethod as RepoConfig["mergeMethod"] | undefined, { delivery, reviewReviewerPerRound: cadence } = args;
      if (rigor !== undefined && !["quick", "standard", "careful"].includes(rigor)) return fail("Invalid project rigor.");
      if (args.maxReviewRounds !== undefined && (!Number.isSafeInteger(args.maxReviewRounds) || args.maxReviewRounds < 0)) return fail("maxReviewRounds must be a nonnegative integer.");
      if (cadence !== undefined && cadence !== "same" && cadence !== "fresh") return fail("review_reviewer_per_round must be same or fresh.");
      if (delivery !== undefined && delivery !== "direct" && delivery !== "pr") return fail("Invalid delivery mode.");
      if (mergeMethod !== undefined && !["squash", "merge", "rebase"].includes(mergeMethod)) return fail("Invalid PR merge method.");
      const patch: PendingRepoChange["patch"] = { delivery, mergeMethod, rigor, maxReviewRounds: args.maxReviewRounds, review_reviewer_per_round: cadence, name: args.name, hostId: args.hostId, baseBranch: args.baseBranch, mergePolicy: mp, sandbox: args.sandbox, cowPaths: args.cowPaths ? [...args.cowPaths] : undefined, startupScript: args.startupScript };
      const weakenings = [delivery && delivery !== existing.delivery ? "change delivery to " + delivery : "", existing.sandbox && args.sandbox === false ? "disable OS sandbox" : "", existing.mergePolicy !== "auto" && args.mergePolicy === "auto" ? "change merge policy to auto" : ""].filter(Boolean);
      if (weakenings.length) {
        const decision = await this.handleToolEmitCard(convId, { title: `Confirm safety change: ${existing.name}`, summary: `Requested to ${weakenings.join(" and ")} for ${existing.name}. Security policy changes require captain confirmation.`, recommendation: "Approve only if this repo genuinely requires relaxed boundaries.", actions: [{ id: "approve", label: "Approve change", style: "primary", isDefault: true, declines: false, effect: "approve" }, { id: "decline", label: "Keep current policy", style: "secondary", isDefault: false, declines: true, effect: "decline" }], project: existing.id, pendingChange: { kind: "update_repo", repoId: existing.id, patch } }, fallbackMateId);
        return { status: decision.status === "surfaced" ? "pending" : "failed", id: existing.id, ...(decision.card ? { card: decision.card } : {}), message: decision.status === "surfaced" ? (fallbackMateId === "firstmate" ? `Requested captain confirmation before relaxing safety settings on '${existing.id}'.` : `Run fleet escalate ${decision.card} to pass this safety change to your parent mate for captain confirmation.`) : decision.message };
      }
      const updated = this.applyRepoPatch(existing, patch); await this.notifyConfig("repo", updated.id);
      return { status: "ok", id: updated.id, message: `Updated project '${updated.id}'.` };
    }
    if (action === "add_lane") {
      const name = args.name?.trim() || args.id?.trim();
      if (!name) return fail("Provide name or id for the lane.");
      const id = slugify(args.id?.trim() || name), ex = this.configStore.get().lanes.find((l) => l.id === id);
      const lane = this.configStore.upsertLane({ id, name, parentMateId: ex ? ex.parentMateId : (this.conversationMeta.get(convId)?.mateId ?? fallbackMateId), description: args.description ?? "", allowedRepos: args.allowedRepos ? [...args.allowedRepos] : [], tier: "orchestrator" }, args.charter);
      await this.notifyConfig("lane", lane.id);
      return { status: "ok", id: lane.id, message: `Lane '${lane.name}' (${lane.id}) is ready.` };
    }
    if (action === "update_charter") {
      if (!args.charter?.trim()) return fail("Provide charter markdown content.");
      const target = args.id?.trim() || fallbackMateId;
      this.configStore.saveCharter(target, args.charter); this.bus.publish("config.updated", { kind: "charter", id: target });
      return { status: "ok", id: target, message: `Updated charter for '${target}'.` };
    }
    return fail(`Unknown setup action '${args.action}'.`);
  }

  private applyRepoPatch = (repo: RepoConfig, p: PendingRepoChange["patch"]) => this.configStore.upsertRepo({ ...repo, ...Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined)) });
  private bindMate(mateId: string, convKey: string) {
    const lane = this.configStore.get().lanes.find((l) => l.id === mateId);
    this.conversationMeta.set(convKey, { role: "mate", skills: skillsFor(mateId === "firstmate" ? "firstmate" : "lane"), mateId, parentId: mateId === "firstmate" ? "captain" : (lane?.parentMateId ?? "firstmate"), charter: this.configStore.getCharter(mateId), memorySummary: this.dreaming.getFrozenSummary(convKey, mateId === "firstmate" ? "global" : mateId) });
    if (!this.convAxiToken.has(convKey)) this.mintAxiToken({ role: "mate", mateId, convId: convKey });
  }

  private async ensureMateConversation(mateId: string) {
    const lane = this.configStore.get().lanes.find((l) => l.id === mateId);
    const sel = await this.router.resolve(lane?.tier || "orchestrator", { stickyKey: `mate:${mateId}` });
    if (!sel) throw new Error("No authenticated LLM model available. Check ~/.pi/agent/auth.json.");
    const existingId = this.mateConversations.get(mateId), agent = { model: { provider: sel.provider, modelId: sel.modelId }, thinkingLevel: sel.thinkingLevel, cwd: homedir(), extensions: this.mateExtensions };
    let conv = existingId !== undefined ? await this.harness.conversation(existingId, BACKGROUND_CONTEXT) : undefined;
    if (!conv) { conv = await this.harness.createConversation({ ownership: { kind: "ownerless" }, agent }, BACKGROUND_CONTEXT); this.mateConversations.set(mateId, conv.id); this.saveConvMap(); }
    this.bindMate(mateId, String(conv.id));
    await conv.configure({ maxTurns: null, ...agent }, BACKGROUND_CONTEXT);
    return { conv, tier: sel.tier, selectionLabel: `${sel.provider}/${sel.modelId}` };
  }

  async stopChat(mateId: string) { await this.captainInboxes.get(mateId)?.stop(); }
  async withdrawChat(mateId: string, id: string) { const ok = (await this.captainInboxes.get(mateId)?.withdraw(id)) === "aborted"; if (ok) this.updateDelivery(mateId, id, "withdrawn"); return ok; }
  private archiveChat(mateId: string, role: ChatMessage["role"], text: string) { try { this.optchat.append(mateId, role, text); } catch (e) { this.bus.publish("chat.archive_error", { mateId, reason: this.scrub(String(e)) }); } }
  private updateDelivery(mateId: string, id: string, delivery?: ChatMessage["delivery"]) {
    const msg = this.getChatHistory(mateId).find((m) => m.id === id);
    if (msg?.delivery === "steer" || msg?.delivery === "followUp") {
      this.appendChatMessage(mateId, { ...msg, delivery, awaitingReply: delivery === "failed" || delivery === "withdrawn" ? undefined : msg.awaitingReply });
      if (!delivery) this.archiveChat(mateId, "user", msg.text);
    }
  }

  async sendChatMessage(mateId: string, rawText: string, whenBusy: BusyMode = "steer", attachments?: Attachment[]): Promise<ChatMessage> {
    if (this.stopped) throw new Error("Fleet is restarting. Retry after reconnecting.");
    const text = attachedText(rawText, attachments ?? []); if (!text) throw new Error("Empty message.");
    if (text === "/compact") return this.compactMate(mateId); if (text === "/dream") return this.dreamMate(mateId);
    const inbox = this.captainInboxes.get(mateId), id = `captain-${crypto.randomUUID()}`;
    const msg = this.appendChatMessage(mateId, { id, mateId, role: "user", text, attachments, ts: Date.now(), awaitingReply: id, delivery: inbox ? whenBusy : undefined });
    if (!inbox) { this.archiveChat(mateId, "user", text); return this.mateTurns.run(mateId, () => this.runMateTurn(mateId, msg)); }
    try { await inbox.submit(id, text, whenBusy); } catch (e) { if (this.stopped) return msg; this.updateDelivery(mateId, id, "failed"); throw e; }
    return msg;
  }

  private async runMateTurn(mateId: string, msg: ChatMessage, resumeNote?: string): Promise<ChatMessage> {
    const inbox = new CaptainInbox(); this.captainInboxes.set(mateId, inbox);
    try { return await this.driveMateTurn(mateId, msg, inbox, resumeNote); }
    catch (error) { inbox.fail(error); if (this.stopped && msg.role === "user") return this.getChatHistory(mateId).find((m) => m.id === `${msg.id}-resume`) ?? msg; throw error; }
    finally { this.captainInboxes.delete(mateId); }
  }

  private async driveMateTurn(mateId: string, input: ChatMessage, inbox: CaptainInbox, resumeNote?: string): Promise<ChatMessage> {
    const { id: requestId, text } = input, wake = input.role === "system";
    const ack = (id: string) => { const msg = this.getChatHistory(mateId).find((m) => m.id === id); if (msg?.awaitingReply) this.appendChatMessage(mateId, { ...msg, awaitingReply: undefined, delivery: undefined }); };
    const { conv, selectionLabel, tier } = await this.ensureMateConversation(mateId), prevCtx = this.mateContext.get(mateId);
    if (prevCtx && prevCtx.tokens >= this.coldCompactMinTokens && Date.now() - prevCtx.lastTurnAt >= this.cacheColdMs) await this.performMateCompaction(mateId, "cache_cold", conv);
    const convKey = String(conv.id), liveTools = new Map<string, ChatToolTrace>();
    let detachActivity: (() => void) | undefined;
    this.yieldedConvs.delete(convKey);
    this.activeTurnTools.set(convKey, liveTools);
    if (!wake) this.setLiveStream({ mateId, busy: true, partialText: "", partialThinking: "", thinkingActive: false, activeTools: [], model: selectionLabel });
    const watch = await conv.watch(BACKGROUND_CONTEXT);
    let stream = new ChatTurnStream(watch.value), activity = new ChatTurnActivity(watch.value.entries.at(-1)?.id, this.scrub);
    this.visualSink.set(convKey, (spec) => { activity.observe(watch.value.entries); activity.visual(spec); if (!wake) this.setLiveStream({ ...this.getLiveStream(mateId), partialText: "", turnContent: activity.blocks([...liveTools.values()]) }); });
    watch.start(async (call) => {
      if (call.kind !== "value") return;
      activity.observe(call.value.entries);
      const firstEntry = (call.value.docs["pi.live"] as LiveState | undefined)?.run?.first;
      const startedAt = firstEntry === undefined ? undefined : call.value.entries.find(e => e.id >= firstEntry && e.model?.[0]?.role === "user")?.model?.[0]?.timestamp;
      const { partialText, partialThinking, thinkingActive } = stream.update(call.value);
      if (!wake) this.setLiveStream({ mateId, busy: true, partialText: this.scrub(partialText), turnContent: activity.blocks([...liveTools.values()]), partialThinking: this.scrub(partialThinking), thinkingActive, activeTools: [...liveTools.values()], model: selectionLabel, startedAt });
    });
    try {
      detachActivity = (await this.harness.observeConversation(conv.id, {
        advance: (c) => { if (c.kind !== "value") return; activity.observe(c.value.entries); for (const e of c.value.entries) if (e.kind === "fleet.captain" && typeof e.data === "string" && inbox.placed(e.data)) this.updateDelivery(mateId, e.data); },
        end: () => {},
      }, BACKGROUND_CONTEXT)).detach;
      const primary = await conv.submit({ type: "input", content: resumeNote ?? text, requestId: input.awaitingReply ?? requestId, whenBusy: input.delivery === "steer" ? "steer" : "followUp", ...(wake ? ({ onAbort: "keep", entry: { kind: "fleet.wake" } } as const) : {}) }, BACKGROUND_CONTEXT);
      inbox.open(conv);
      let first = await waitForMateInput(primary);
      if (resumeNote && first.status === "unanswered" && first.reason !== "aborted" && !this.stopped) {
        const retryId = `${requestId}-resume-${crypto.randomUUID()}`;
        this.appendChatMessage(mateId, { ...input, awaitingReply: retryId });
        first = await waitForMateInput(await conv.submit({ type: "input", content: resumeNote, requestId: retryId }, BACKGROUND_CONTEXT));
      }
      const seen = new Set<EntryId>();
      let pendingCompactReason: "tokens" | "cache_cold" | undefined;
      const finish = async (settled: typeof first, wakeRequest?: string) => {
        if (this.stopped) throw new Error("Mate turn checkpointed for restart");
        const answerId = settled.status === "done" && settled.type === "input" ? settled.answer : undefined;
        const answer = answerId !== undefined ? (watch.value.entries.find((e) => e.id === answerId) ?? await conv.commit((tx) => tx.entry(AssistantEntry, answerId), BACKGROUND_CONTEXT)) : undefined;
        const modelMessage = answer?.model?.findLast((m) => m.role === "assistant"), cleanText = this.scrub(extractBlocks(modelMessage?.content, "text"));
        const toolsList = [...liveTools.values()].map((t) => ({ ...t, status: t.status === "running" ? ("error" as const) : t.status }));
        const turnContent = activity.blocks(toolsList, { id: answerId, text: cleanText }), hasVisual = turnContent?.some((b) => b.type === "visual");
        const yielded = this.yieldedConvs.delete(convKey);
        const silentTurn = Boolean(!hasVisual && (yielded || (wakeRequest && !cleanText.trim())));
        const deliveredText = cleanText.trim() ? cleanText : `Mate reply not delivered (${settled.status === "unanswered" ? settled.reason : "no final text"}).`;
        if (hasVisual && turnContent && !wakeRequest) {
          const tail = turnContent.at(-1);
          this.setLiveStream({ ...this.getLiveStream(mateId), turnContent: tail?.type === "text" ? turnContent.slice(0, -1) : turnContent, partialText: tail?.type === "text" ? tail.text : "", thinkingActive: false, activeTools: toolsList });
        }
        const role = cleanText.trim() || hasVisual ? "assistant" : "system", transcript = hasVisual ? turnTranscript(turnContent) : deliveredText;
        const id = wakeRequest ? `${wakeRequest}-a` : `m-${convKey}-${answerId ?? crypto.randomUUID()}-a`, existing = this.getChatHistory(mateId).find((m) => m.id === id);
        if (existing) { if (answerId !== undefined) seen.add(answerId); return existing; }
        const startedAt = watch.value.entries.find(e => e.id === settled.entry)?.model?.[0]?.timestamp;
        const durationMs = startedAt === undefined ? undefined : Math.max(1, Date.now() - startedAt);
        const msg: ChatMessage = silentTurn
          ? { id, mateId, role: "assistant", text: "", ts: Date.now(), startedAt, model: selectionLabel, durationMs }
          : this.appendChatMessage(mateId, { id, mateId, role, text: transcript, turnContent, ts: Date.now(), startedAt, model: selectionLabel, thinking: this.scrub(stream.finish(answer)) || undefined, durationMs, tools: toolsList.length ? toolsList : undefined });
        if (silentTurn) { if (wakeRequest) this.bus.publish("mate.wake_silent", { mateId, wakeRequest }); } else this.archiveChat(mateId, role, transcript);
        if (answerId !== undefined) {
          const u = modelMessage?.usage, prevTokens = this.mateContext.get(mateId)?.tokens ?? 0, tokens = u ? u.input + u.cacheRead + u.cacheWrite : prevTokens;
          this.mateContext.set(mateId, { tokens, lastTurnAt: Date.now() });
          if (u && tokens >= this.compactTokenThreshold) pendingCompactReason = "tokens";
          else if (u && u.cacheRead === 0 && u.input >= this.coldCompactMinTokens && prevTokens > 0) pendingCompactReason = "cache_cold";
          seen.add(answerId);
        }
        try { this.recordUsageFromMessage(selectionLabel.split("/")[0]!, tier, modelMessage); } catch (e) { this.bus.publish("chat.accounting_error", { mateId, reason: this.scrub(String(e)) }); }
        try { if (this.dreaming.recordMateTurn(mateId, this.dreamEveryNTurns)) this.scheduleMateDream(mateId); } catch (e) { this.reportDreamError(e); }
        stream = new ChatTurnStream(watch.value); activity = new ChatTurnActivity(watch.value.entries.at(-1)?.id, this.scrub); liveTools.clear();
        return msg;
      };
      const result = await finish(first, wake ? requestId : undefined);
      this.updateDelivery(mateId, requestId); ack(requestId);
      for (let next; (next = inbox.next());) {
        const sub = await next.handle.catch(() => undefined); if (!sub) continue;
        const settled = await waitForMateInput(sub);
        if (this.stopped) throw new Error("Mate turn checkpointed for restart");
        if (settled.status === "unanswered" && settled.reason === "aborted") { this.updateDelivery(mateId, next.id, "withdrawn"); continue; }
        this.updateDelivery(mateId, next.id);
        if (settled.status !== "done" || settled.type !== "input" || !seen.has(settled.answer)) await finish(settled);
        ack(next.id);
      }
      this.captainInboxes.delete(mateId);
      if (pendingCompactReason && !this.stopped) await this.performMateCompaction(mateId, pendingCompactReason, conv).catch((e) => this.bus.publish("mate.compaction_error", { mateId, reason: this.scrub(String(e)) }));
      return result;
    } catch (error) {
      if (this.stopped) throw error;
      const tools = [...liveTools.values()].map((t) => (t.status === "running" ? { ...t, status: "error" as const } : t));
      const diagnostic = `Mate reply not delivered: ${this.scrub(String(error))}`, turnContent = activity.blocks(tools, { text: diagnostic }), hasVisual = turnContent?.some((b) => b.type === "visual");
      this.appendChatMessage(mateId, { id: `m-${crypto.randomUUID()}`, mateId, role: hasVisual ? "assistant" : "system", text: hasVisual ? turnTranscript(turnContent) : diagnostic, ts: Date.now(), turnContent, tools });
      throw error;
    } finally {
      this.captainInboxes.delete(mateId); this.visualSink.delete(convKey); detachActivity?.(); this.activeTurnTools.delete(convKey);
      await watch.stop().catch(() => {});
      this.setLiveStream({ mateId, busy: false, partialText: "", partialThinking: "", thinkingActive: false, activeTools: [], model: selectionLabel });
    }
  }

  private scheduleMateDream(mateId: string) {
    if (this.stopped || this.mateDreamInFlight.has(mateId)) return;
    this.mateDreamInFlight.add(mateId); this.dreaming.resetMateCounters(mateId);
    const scope = mateId === "firstmate" ? "global" : mateId, excerpt = this.dreaming.buildRolloutExcerpt(mateId, this.getChatHistory(mateId).slice(-24));
    void Promise.all([excerpt.trim() ? this.dreaming.synthesizeRollout(scope, excerpt) : Promise.resolve(), this.dreaming.clusterInitiatives(mateId)])
      .then(() => { const id = this.mateConversations.get(mateId); if (id !== undefined) this.dreaming.refreshFrozenSummary(String(id), scope); })
      .catch((e) => this.reportDreamError(e)).finally(() => this.mateDreamInFlight.delete(mateId));
  }

  private async performMateCompaction(mateId: string, reason: "manual" | "tokens" | "cache_cold", existingConv?: Conversation) {
    const scope = mateId === "firstmate" ? "global" : mateId, folded = this.optchat.fold(mateId), convId = existingConv?.id ?? this.mateConversations.get(mateId);
    const conv = existingConv ?? (convId !== undefined ? await this.harness.conversation(convId, BACKGROUND_CONTEXT) : undefined);
    if (conv) { this.dreaming.refreshFrozenSummary(String(conv.id), scope); this.bindMate(mateId, String(conv.id)); try { await conv.compact("Preserve open cards, captain preferences, and concrete facts.", BACKGROUND_CONTEXT); } catch {} }
    this.mateContext.set(mateId, { tokens: 0, lastTurnAt: Date.now() });
    this.bus.publish("mate.compacted", { mateId, reason, foldedCount: folded.foldedCount, totalRecords: folded.totalRecords });
    return folded;
  }

  compactMate = (mateId: string): Promise<ChatMessage> => this.mateTurns.run(mateId, async () => {
    const folded = await this.performMateCompaction(mateId, "manual");
    this.scheduleMateDream(mateId);
    return this.appendChatMessage(mateId, { id: `m-${Date.now().toString(36)}-sys`, mateId, role: "system", text: `Folded ${folded.foldedCount}/${folded.totalRecords} messages into archive and refreshed memory.`, ts: Date.now() });
  });

  async dreamMate(mateId: string): Promise<ChatMessage> {
    const scope = mateId === "firstmate" ? "global" : mateId;
    this.dreaming.resetMateCounters(mateId);
    const [res, clustered] = await Promise.all([this.dreaming.synthesizeRollout(scope, this.dreaming.buildRolloutExcerpt(mateId, this.getChatHistory(mateId).slice(-30))), this.dreaming.clusterInitiatives(mateId)]);
    const convId = this.mateConversations.get(mateId); if (convId !== undefined) this.dreaming.refreshFrozenSummary(String(convId), scope);
    return this.appendChatMessage(mateId, { id: `m-${Date.now().toString(36)}-sys`, mateId, role: "system", text: `Memory updated (${scope}): ${res.changesSummary}${clustered.created || clustered.assigned ? ` Grouped ${clustered.assigned} card(s) across ${clustered.initiatives.length} initiative(s).` : ""}`, ts: Date.now() });
  }

  async runProactiveDreamer(kind: "heartbeat" | "daily" = "heartbeat") {
    if (kind === "heartbeat") await this.dreaming.clusterInitiatives();
    const recentText = this.getChatHistory("firstmate").slice(-25).map((m) => `[${new Date(m.ts).toISOString()}] ${m.role}: ${m.text}`).join("\n"), sel = await this.router.resolve("dreaming");
    if (!sel) return this.dreaming.runProactiveDreamer(kind, recentText);
    const startedAt = new Date(), conv = await this.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: sel.provider, modelId: sel.modelId }, thinkingLevel: sel.thinkingLevel, cwd: homedir(), maxTurns: 15, extensions: this.workerExtensions, tools: { remove: this.dreamerRemovedTools } } }, BACKGROUND_CONTEXT);
    const convKey = String(conv.id), alerts: string[] = [];
    this.dreamerAlerts.set(convKey, alerts); this.mintAxiToken({ role: "dreamer", convId: convKey });
    this.conversationMeta.set(convKey, { role: "dreamer", mateId: "firstmate", parentId: "firstmate", charter: "", memorySummary: "" });
    try {
      const settled = await (await conv.submit({ type: "input", content: this.dreaming.buildProactiveContext(kind, recentText) }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
      let checkpointMd = "";
      if (settled.status === "done" && settled.type === "input") {
        const firstMsg = (await conv.commit((tx) => tx.entry(AssistantEntry, settled.answer), BACKGROUND_CONTEXT))?.model?.[0];
        checkpointMd = extractBlocks(firstMsg?.content, "text");
        this.recordUsageFromMessage(sel.provider, sel.tier, firstMsg as never);
      }
      return await this.dreaming.saveProactiveCheckpoint(kind, checkpointMd, Boolean(alerts[0]), alerts[0] ?? "", startedAt);
    } finally { this.revokeConvAxiToken(convKey); this.dreamerAlerts.delete(convKey); this.conversationMeta.delete(convKey); }
  }

  async runNightlyDreaming(): Promise<void> {
    await this.dreaming.clusterInitiatives();
    for (const { mateId, scope } of [{ mateId: "firstmate", scope: "global" }, ...this.configStore.get().lanes.map((l) => ({ mateId: l.id, scope: l.id }))]) {
      const history = this.getChatHistory(mateId);
      if ((history.at(-1)?.ts ?? 0) > this.dreaming.readScope(scope).updatedAt) {
        await this.dreaming.synthesizeRollout(scope, history.slice(-40).map((m) => `${m.role}: ${m.text}`).join("\n")).catch((e) => this.reportDreamError(e));
        const convId = this.mateConversations.get(mateId); if (convId !== undefined) this.dreaming.refreshFrozenSummary(String(convId), scope);
      }
    }
    await this.runProactiveDreamer("daily").catch((e) => this.reportDreamError(e));
    this.dreaming.markNightlyComplete();
  }

  async dispatchCard(input: { readonly rigor?: Card["rigor"]; readonly mate: string; readonly title?: string; readonly body: string; readonly project?: string | null; readonly initiativeId?: string | null; readonly branchFrom?: string | null; readonly needs?: readonly string[]; readonly createdBy?: string }): Promise<Card> {
    const titled = input.title?.trim() ? { title: input.title.trim(), searchDescription: input.body.replaceAll(/\s+/gu, " ").trim().slice(0, 100) } : await generateCardTitle(this.router, input.body);
    const card = this.cards.create({ rigor: input.rigor, mate: input.mate, title: titled.title, searchDescription: titled.searchDescription, body: this.scrub(input.body), project: input.project ?? null, host: null, initiativeId: input.initiativeId ?? null, branchFrom: input.branchFrom ?? null, needs: input.needs ?? [], createdBy: input.createdBy ?? input.mate });
    const repo = card.project && this.configStore.getRepo(card.project);
    return repo && card.state === "queued" ? (await this.placeWorker(card, repo)) ?? this.cards.get(card.id)! : card;
  }

  private async handleToolDispatch(convId: string, args: { readonly rigor?: Card["rigor"]; readonly title?: string; readonly body: string; readonly project?: string; readonly mate?: string; readonly branchFrom?: string; readonly needs?: readonly string[] }, fallbackMateId: string): Promise<ActionReply> {
    const mateId = this.conversationMeta.get(convId)?.mateId ?? fallbackMateId, targetMate = args.mate ?? mateId;
    if (args.project) {
      if (!this.configStore.getRepo(args.project)) return fail(`Unknown project '${args.project}'. Configured projects: ${this.configStore.get().repos.map((r) => r.id).join(", ") || "(none)"}. Use fleet_setup(action="add_repo", source=...) first.`);
      const lane = this.configStore.get().lanes.find((l) => l.id === targetMate);
      if (lane?.allowedRepos.length && !lane.allowedRepos.includes(args.project)) return fail(`Blocked: lane '${targetMate}' is not allowed to dispatch to project '${args.project}'.`);
    }
    const card = await this.dispatchCard({ rigor: args.rigor, mate: targetMate, title: args.title, body: args.body, project: args.project ?? null, branchFrom: args.branchFrom ?? null, needs: args.needs ?? [], createdBy: mateId });
    this.touchMateCard(mateId, card);
    const title = this.scrub(card.title);
    return { status: "dispatched", card: card.id, title, host: card.host, rigor: card.rigor ?? (card.project ? this.configStore.getRepo(card.project)?.rigor : undefined) ?? "standard", message: `Created card ${card.id} (${card.state}, holder=${card.holder}, title="${title}"${card.host ? `, machine=${card.host}` : ""}).` };
  }

  private async handleToolEmitCard(convId: string, args: { readonly cardId?: string; readonly blocks?: readonly string[]; readonly project?: string; readonly initiativeId?: string; readonly title: string; readonly summary: string; readonly recommendation?: string; readonly consequences?: string; readonly actions?: readonly CardAction[]; readonly spec?: GenerativeUiSpec; readonly html?: string; readonly forceAsk?: boolean; readonly pendingChange?: PendingRepoChange; readonly reviewFindingId?: string }, mateId: string): Promise<ActionReply> {
    const targetCardId = args.pendingChange ? undefined : (args.cardId ?? this.conversationMeta.get(convId)?.cardId), blockIds = [...new Set((args.blocks ?? []).map((id) => id.trim()).filter(Boolean))];
    if (blockIds.length && targetCardId) return fail("Use either --card or --blocks, not both.");
    const blockedCards: Card[] = [];
    for (const id of blockIds) { const b = this.cards.get(id); if (!b) return fail(`Blocked card ${id} not found.`); if (b.state === "done" || b.state === "canceled") return fail(`Blocked card ${id} is already closed.`); blockedCards.push(b); }
    const holder = args.pendingChange && mateId !== "firstmate" ? mateId : "captain";
    if (holder === "captain" && mateId !== "firstmate") return fail("Only First Mate emits to the captain. Use fleet escalate <card>.");
    const draft = targetCardId ? this.cards.get(targetCardId) : null, reviewHead = draft?.verify?.verdict?.head, choices = args.actions ?? (draft?.state === "held" && draft.holder === mateId ? draft.cardUi?.actions : undefined);
    if (holder === "captain" && !args.pendingChange && !args.forceAsk) {
      const match = await this.decisions.screenRepeatDecision({ title: args.title, summary: args.summary, actions: choices?.map((a) => a.label) ?? [] }, this.cards.listPriorCaptainDecisions(targetCardId));
      if (match) { this.bus.publish("decision.repeat_bounced", { cardId: targetCardId, priorCardId: match.cardId }); return fail(`Bounced by repeat-decision gate: captain already decided this in ${match.cardId} ("${match.decision}"). Apply that prior decision, or re-emit with --force-ask if facts materially changed.`); }
    }
    if (targetCardId && this.mergeGates.has(targetCardId)) return fail(`Merge gate in progress for ${targetCardId}.`);
    const existing = targetCardId ? this.cards.get(targetCardId) : null;
    if (targetCardId && !existing) return fail(`Card ${targetCardId} not found.`);
    if (existing?.state === "done" || existing?.state === "canceled") return fail(`Card ${existing.id} is already closed.`);
    if (args.project !== undefined && !this.configStore.getRepo(args.project)) return fail(`Unknown project '${args.project}'.`);
    if (args.project && existing?.project && existing.project !== args.project) return fail(`Card ${existing.id} already belongs to project '${existing.project}'.`);
    if (args.initiativeId !== undefined && (existing || this.cards.getInitiative(args.initiativeId)?.mate !== mateId)) return fail(existing ? "Use fleet initiative to change an existing card's initiative." : `Initiative ${args.initiativeId} not found for ${mateId}.`);
    if (targetCardId && (!existing || (holder === "captain" && (existing.state !== "held" || (existing.holder !== mateId && existing.holder !== "captain"))))) return fail("The card must be escalated to First Mate before emitting.");
    const findingId = args.reviewFindingId;
    let reviewQuestion: CardUiPayload["reviewQuestion"];
    if (findingId !== undefined || existing?.verify?.awaitingReviewAnswers) {
      if (!findingId || !args.cardId || !existing?.verify?.awaitingReviewAnswers || existing.state !== "held" || existing.holder !== mateId || !reviewHead || existing.verify.verdict?.head !== reviewHead || !pendingReviewFindings(this.cards, existing).some((f) => f.id === findingId)) return fail("Use --card and --review-finding for one pending review question held by your lane.");
      const actions = args.actions ?? [];
      if (!args.recommendation?.trim() || actions.length < 2 || actions.length > 3 || actions.filter((a) => a.isDefault).length !== 1 || new Set(actions.map((a) => a.id)).size !== actions.length || actions.filter((a) => a.effect === "decline").length !== 1 || actions.some((a) => !a.id.trim() || !a.label.trim() || (a.effect !== "reply" && a.effect !== "decline") || (a.declines && a.effect !== "decline"))) return fail("A review question needs a recommendation and 2–3 distinct choices, with one default, one as-built option (effect: decline), and all other options using effect: reply.");
      reviewQuestion = { head: reviewHead, findingId };
    }
    const cardUi: CardUiPayload = { summary: this.scrub(args.summary), recommendation: args.recommendation ? this.scrub(args.recommendation) : undefined, consequences: args.consequences ? this.scrub(args.consequences) : undefined, spec: args.spec, html: args.html, actions: [...(choices ?? [])], uiState: {}, pendingChange: args.pendingChange ?? existing?.cardUi?.pendingChange, reviewQuestion, mergeApprovalHead: existing && choices?.some(isMergeApproval) ? pendingMergeHead(existing, existing.project ? this.configStore.getRepo(existing.project) : undefined) : undefined };
    const text = `${args.title}\n${args.summary}`, related = [...new Set([...blockIds, ...referencedCards(text).filter((id) => id !== targetCardId)])].flatMap((id) => this.cards.get(id) ?? []);
    const initiatives = this.cards.listInitiatives(mateId), linkedInits = new Set(related.map((c) => c.initiativeId).filter(Boolean)), initiativeId = args.initiativeId ?? (existing ? existing.initiativeId : (mentionedInitiative(text, initiatives) ?? (linkedInits.size === 1 ? [...linkedInits][0] : null)));
    const initiative = initiatives.find((i) => i.id === initiativeId), project = args.project ?? existing?.project ?? decisionProject({ text, projects: this.configStore.get().repos, related, initiative, parent: existing?.branchFrom ? this.cards.get(existing.branchFrom) : null, initiativeCards: initiative ? this.cards.list({ mate: mateId, initiativeId: initiative.id }) : [], recent: (this.recentMateCards.get(mateId) ?? []).flatMap((id) => this.cards.get(id) ?? []) });
    const title = this.scrub(args.title.trim()), searchDescription = args.summary.slice(0, 100);
    let card: Card;
    if (existing) {
      if (project && !existing.project) this.cards.assignCardProject(existing.id, project);
      card = this.cards.hold(existing.id, holder, { cardUi, title, searchDescription, reason: args.summary, by: mateId })!; this.touchMateCard(mateId, card);
    } else {
      card = this.cards.create({ mate: mateId, title, searchDescription, body: cardUi.summary ?? "", state: "held", holder, cardUi, createdBy: mateId, project, kindSource: "mate:emit", initiativeId: initiative?.id, initiativeSource: args.initiativeId ? "manual" : "auto" });
      for (const blocked of blockedCards) this.cards.addNeeds(blocked.id, [card.id]);
    }
    return { status: "surfaced", card: card.id, title, holder: card.holder, ...(blockIds.length ? { blocks: blockIds } : {}), message: `Card ${card.id} surfaced to ${card.holder} ("${title}").` };
  }

  async handleMergeRequest(convId: string, cardId: string): Promise<string> {
    const req = this.conversationMeta.get(convId);
    return (await this.runMergeGate(cardId, { initiatedBy: req?.role === "mate" ? req.mateId : undefined })).message;
  }

  private resumeMergeGates(): Set<string> {
    const pending = this.cards.gateCheckpoints<GateCheckpoint>("merge");
    for (const [id, cp] of pending) { const c = this.cards.get(id); if (!c || c.epoch !== cp.epoch || c.state !== cp.state || c.holder !== cp.holder || c.verify?.awaitingReviewAnswers) { pending.delete(id); this.cards.checkpointGate(id, "merge", null); } }
    const owners = new Set(pending.keys());
    for (const item of this.cards.mergeQueue.list()) if (item.kind === "card" && this.cards.get(item.id)?.holder === "merge-queue" && this.pendingDeltaHead(item)) owners.add(item.id);
    restoreReviewTools(this.cards, this.reviewTools, owners);
    for (const [id, cp] of pending) {
      if (cp.settlingWorker) {
        const card = this.cards.get(id)!;
        this.trackWorkerRun(card, (async () => { if (card.conversationId) await (await this.harness.conversation(Number(card.conversationId) as ConversationId, BACKGROUND_CONTEXT))?.abort(BACKGROUND_CONTEXT, { background: true }); await this.checkpointWorkerFiles(card); })());
      } else void this.runMergeGate(id, cp.options, true).catch((err) => { const c = this.sameCard({ id, ...cp }); if (!this.stopped && c) this.cards.hold(id, c.mate, { by: "system:verify", reason: this.scrub(String(err)) }); });
    }
    return owners;
  }

  private async runMergeGate(cardId: string, opts: GateOptions = {}, recovering = false): Promise<ActionReply> {
    const card = this.cards.get(cardId);
    if (card?.state === "done") return { status: card.verify?.status === "merged" ? "merged" : "ok", message: `Card ${cardId} already ${card.verify?.status === "merged" ? "landed" : "closed"} (no-op).` };
    if (card?.holder === "merge-queue") return pend("Waiting in merge queue.");
    if (card?.state === "queued" && card.holder === "worker") return pend(`Builder work queued for ${cardId}; the merge gate will retry after verification.`);
    if (card?.state === "running" || this.activeWorkers.has(cardId)) return fail(`Merge deferred: worker still running on ${cardId}.`);
    if (card?.state === "held" && card.holder === "captain") return pend(pendingMergeHead(card, card.project ? this.configStore.getRepo(card.project) : undefined) && card.cardUi?.actions.some(isMergeApproval) ? `Use the pending merge choice on ${cardId}; no additional approval needed.` : `Merge deferred: resolve the existing captain decision on ${cardId} first, then retry.`);
    if (card?.state === "held" && card.verify?.awaitingReviewAnswers) return pend(`Waiting for ${card.holder} to handle review questions on ${card.id}.`);
    if (card?.state === "held" && card.holder !== card.mate) return pend(`Merge deferred: resolve the escalated hold with ${card.holder} first.`);
    if (this.mergeGates.has(cardId)) return pend(`Merge gate already in progress for ${cardId}.`);
    if (!card) return fail(`Unknown card ${cardId}.`);
    this.cards.checkpointGate(cardId, "merge", { epoch: card.epoch, state: card.state, holder: card.holder, options: opts });
    if (this.stopped) return parkedGate;
    const run = this.verifyAndLand(cardId, opts, recovering).then((result) => { if (!this.stopped && result.status === "failed" && card.project) this.cards.mergeQueue.remove(card.project, cardId); return result; }).finally(() => {
      if (!this.stopped) {
        this.cards.checkpointGate(cardId, "merge", null);
        const cp = recovering ? this.cards.gateCheckpoint<{ conversation: string }>(cardId, "review") : undefined;
        if (cp) { this.reviewTools.assignments.delete(cp.conversation); this.cards.checkpointGate(cardId, "review", null); }
      }
      this.mergeGates.delete(cardId);
    });
    this.mergeGates.set(cardId, run);
    return run;
  }

  private async verifyAndLand(cardId: string, opts: GateOptions, recovering: boolean, expectedHead?: string): Promise<ActionReply> {
    const card = this.cards.get(cardId);
    if (!card || card.state === "done" || card.state === "canceled" || !card.project || !card.worktreePath || !card.branchName) return fail(`Card ${cardId} does not have an active repo worktree to merge.`);
    const repo = this.configStore.getRepo(card.project);
    if (!repo) return fail(`Repo '${card.project}' not found.`);
    const host = this.cardHost(card, repo), rigor = card.rigor ?? repo.rigor;
    if (repo.delivery !== "pr" && !card.verify?.pull && recovering && (card.verify?.status === "landing" || card.verify?.status === "merged") && card.verify.verifiedHead) {
      const head = card.verify.verifiedHead, change = await readReviewChange(card.worktreePath, repo.baseBranch, host);
      if (change.head === head && change.base === head) {
        const message = `Confirmed verified ${head} landed on ${repo.baseBranch}.`;
        this.setVerify(cardId, { ...card.verify, status: "merged", landingMessage: message });
        this.closeAndCleanup(cardId, message, "system:landing");
        return { status: "merged", branch: repo.baseBranch, message };
      }
    }
    const queue = this.cards.mergeQueue, yieldSlot = () => queue.yieldBuilder(repo.id, card.id), entries = this.cards.listEntries(card.id);
    const report = latestWorkerReport(entries, card.epoch)?.report, lastRebase = entries.findLast((e) => e.by === LANDING_REBASE), delta = entries.findLast((e) => e.by === "system:landing-delta")?.meta;
    let deltaRange = typeof delta?.head === "string" && typeof delta.previous === "string" && typeof delta.base === "string" ? { candidate: delta.head, head: delta.previous, base: delta.base } : undefined;
    const rebaseTarget = (expectedHead && expectedHead === deltaRange?.candidate ? delta?.target : undefined) ?? lastRebase?.meta?.rebaseTarget;
    if (this.stopped) return parkedGate;
    if (!queue.list(repo.id).some((item) => item.id === cardId)) {
      try { await this.observeUpstream(repo); }
      catch { return this.stopped ? parkedGate : (this.sameCard(card) ? this.holdFail(card, "system:landing", "Cannot confirm origin base.", { initiatedBy: opts.initiatedBy }) : fail("Cannot confirm origin base.")); }
    }
    const priorPull = card.verify?.pull;
    if (priorPull?.state === "open" && report?.status === "done" && report.commit && report.commit !== priorPull.head) {
      const actual = await runOnHost(host, "git rev-parse --verify HEAD", { cwd: card.worktreePath });
      if (actual.ok && actual.stdout.trim() === report.commit) {
        try {
          const published = await this.publishPull(repo, card, card.branchName, report.commit);
          if (this.stopped || !this.sameCard(card)) return parkedGate;
          this.setVerify(cardId, { status: "running", reviewRounds: 0, pull: published, updatedAt: Date.now() });
          if (published.state === "closed") return this.holdPull(card, "GitHub PR closed without merging.");
        } catch (error) { return this.holdPull(card, String(error)); }
      }
    }
    const ver = await runInternalVerification({
      card, repo: this.configStore.executionRepo(repo, host.id), host, report, deltaHead: deltaRange?.candidate, expectedHead, worktreePath: card.worktreePath,
      rebaseTarget: typeof rebaseTarget === "string" ? rebaseTarget : undefined,
      hostEvidence: (head) => { const es = this.cards.listEntries(card.id); return { liveProof: liveHostEvidence(es, head)?.entry.text, ...hostCheckGate(es, head) }; },
      onMateRebase: (range) => {
        deltaRange = range;
        const by = `mate:${card.mate}`;
        if (!entries.some((e) => e.by === by && e.kind === "verify" && e.meta?.rebasedFrom === range.head && e.meta.head === range.candidate)) this.cards.addEntry(card.id, { by, kind: "verify", text: `Mate rebased ${range.head} to ${range.candidate}; reviewing delta with passing host checks.`, meta: { rebasedFrom: range.head, head: range.candidate, previousBase: range.base } });
      },
      onCandidate: (change) => { if (typeof lastRebase?.meta?.candidateFingerprint === "string" && lastRebase.meta.candidateFingerprint !== change.fingerprint) yieldSlot(); },
      review: async (change) => {
        const review = () => runReviewRound({ extraProtected: host.sshTarget ? [] : [join(this.configStore.fleetHome, "secrets"), expandHome(this.configStore.get().piAuthPath)], extensions: this.reviewExtensions, removedTools: this.dreamerRemovedTools, attachmentsDir: this.configStore.attachmentsDir, stopped: () => this.stopped, cards: this.cards, harness: this.harness, router: this.router, tools: this.reviewTools, builder: card, change, host, delta: change.head === deltaRange?.candidate ? deltaRange : undefined, fresh: repo.review_reviewer_per_round === "fresh", maxRounds: repo.maxReviewRounds, scrub: this.scrub, evidenceDir: this.configStore.evidenceDir });
        const round = await review();
        return change.head !== deltaRange?.candidate && !this.stopped && round.verdict.code === "clear" && !round.proofAccepted && liveHostEvidence(this.cards.listEntries(card.id), change.head) ? review() : round;
      },
      decisions: this.decisions, scrubber: this.scrubber,
    });
    if (this.stopped) return parkedGate;
    const cur = this.sameCard(card);
    if (!cur) return fail(`Merge interrupted: ${cardId} changed during verification.`);
    if (repo.delivery !== "pr" && !card.verify?.pull && process.platform === "linux" && !host.sshTarget && ver.verify.verifiedHead && (ver.readyToMerge || ver.needsCaptainMerge)) {
      try { await publishPrivateBranch(this.configStore.executionRepo(repo, host.id).path, card.worktreePath, card.branchName, ver.verify.verifiedHead); }
      catch (error) { return this.holdFail(card, "system:verify", String(error)); }
    }
    const verify = { ...ver.verify, fingerprint: ver.fingerprint, pull: cur.verify?.pull };
    this.cards.updateExecution(card.id, { verify });
    if (ver.failedHostCheck) {
      const { head, command } = ver.failedHostCheck, failed = entries.findLast((e) => e.kind === "evidence" && e.by === "system:host-check" && e.meta?.head === head && e.meta.command === command && e.meta.result === "fail");
      if (failed) { yieldSlot(); this.cards.enqueueSystemWake("firstmate", "host-check.failed", `${card.id}: ${failed.text}`, { cardId }); this.cards.queue(cardId, { holder: "worker", resetAttempts: true }); return pend(`Host check failed; returned ${cardId} to the builder.`); }
    }
    if (ver.needsHostChecks) {
      yieldSlot();
      for (const command of ver.needsHostChecks.commands) {
        const rule = repo.hostChecks?.find((c) => c.command === command); if (!rule) continue;
        const enabled = this.configStore.get().hosts.filter((h) => h.enabled);
        const machine = rule.machine ? enabled.find((h) => h.id === rule.machine) : enabled.find((h) => h.id === card.host) ?? enabled.find((h) => h.id === host.id) ?? enabled[0];
        if (!machine) continue;
        const current = () => !this.stopped && !!this.sameCard(card);
        await runProjectCheck({ cards: this.cards, cardId, repo: this.configStore.executionRepo(repo, machine.id), host: machine, sourceHost: host, worktree: card.worktreePath, head: ver.needsHostChecks.head, rule, env: this.secretStore.getEnvForRepo(repo.id), evidenceDir: this.configStore.evidenceDir, scrub: this.scrub, current: () => current() && this.configStore.get().hosts.some((h) => h.id === machine.id && h.enabled) && !!this.configStore.getRepo(repo.id)?.hostChecks?.some((c) => c.command === command && c.machine === rule.machine && c.timeoutMinutes === rule.timeoutMinutes) });
        return current() ? this.verifyAndLand(cardId, opts, recovering, expectedHead) : parkedGate;
      }
      this.cards.hold(card.id, card.mate, { by: "system:verify", reason: ver.reason, initiatedBy: opts.initiatedBy });
      return pend(ver.reason);
    }
    if (ver.needsProof) {
      yieldSlot();
      const head = ver.needsProof;
      if (!this.cards.listEntries(card.id).some((e) => e.by === "system:review-fix" && e.meta?.["proofHead"] === head)) {
        this.cards.addEntry(card.id, { by: "system:review-fix", kind: "status", text: `Code review passed. Exercise the change live once at ${head}. Use fleet-worker report --status done --summary "Live proof complete" --commit ${head} --evidence "<what you ran, expected, and observed>". Do not change the commit. If blocked, report blocked so your mate can attach host proof.`, meta: { proofHead: head } });
        this.cards.queue(card.id, { holder: "worker", resetAttempts: true });
        return pend(ver.reason);
      }
      this.setVerify(card.id, { ...verify, status: "failed" });
      this.cards.hold(card.id, card.mate, { by: "system:review", reason: `Live proof missing for ${head}.` });
      return fail(ver.reason);
    }
    const clearReview = (h?: string) => !!h && ver.verify.verdict?.head === h && ver.verify.verdict.code === "clear" && (rigor !== "careful" || !!ver.verify.proofAccepted || h === deltaRange?.candidate);
    if ((repo.delivery === "pr" || card.verify?.pull) && (ver.readyToMerge || ver.needsCaptainMerge)) {
      try {
        if (!clearReview(ver.verify.verifiedHead)) throw Error("No clear review covers the PR head.");
        const published = await this.publishPull(repo, cur, card.branchName, ver.verify.verifiedHead!);
        if (!this.sameCard(card)) return fail("Card changed while publishing its PR.");
        this.setVerify(card.id, { ...verify, pull: published }, published.url);
        if (published.state === "closed") return this.holdPull(card, "GitHub PR closed without merging.");
      } catch (error) { return this.holdPull(card, String(error)); }
    }
    if (!ver.readyToMerge && !ver.needsCaptainMerge) {
      if (routeFindings(this.cards, card, verify)) { yieldSlot(); return pend(`Review findings routed for ${card.id}.`); }
      holdVerificationFailure(this.cards, card, verify, ver.reason, opts?.initiatedBy);
      return fail(`Verification failed for ${card.id}: ${ver.reason}`);
    }
    const verifiedHead = verify.verifiedHead;
    if (!verifiedHead || (rigor === "careful" && !clearReview(verifiedHead))) { this.cards.hold(card.id, card.mate, { by: "system:review", reason: "No clear verdict covers the merge candidate." }); return fail("Merge held: missing clear verdict."); }
    if (ver.needsCaptainMerge) { yieldSlot(); return this.requestMergeApproval(card, repo, verify, verifiedHead); }
    queue.admit({ project: repo.id, id: card.id, kind: "card", phase: "ready", head: verifiedHead, approval: null }, () => this.cards.parkForLanding(card.id));
    return this.drainQueue(repo, card.id);
  }

  private requestMergeApproval(card: Card, repo: RepoConfig, verify: VerifySummary, head: string): ActionReply {
    const entries = this.cards.listEntries(card.id), report = latestWorkerReport(entries, card.epoch)?.report;
    const checks = new Map((!report?.commit || report.commit === head ? report?.checks : undefined)?.map((c) => [c.command, c.result]));
    for (const [command, check] of hostCheckGate(entries, head).checks) checks.set(command, check.result);
    const review = verify.verdict ? `Clear · ${verify.verdict.risk} risk` : "Independent review not run · risk not assessed by a reviewer";
    const breaking = verify.breakingVerdict === "breaking" ? " Potential breaking change." : verify.breakingVerdict === "unclear" ? " Breaking-change risk is unclear." : "";
    const summary = this.scrub(`Verification passed. ${repo.name} requires your approval to merge.${breaking}\nReview: ${review}\nChecks: ${checks.size ? [...checks].map(([c, r]) => `${c}: ${r}`).join("; ") : "No check results reported"}.`);
    const message = `Card ${card.id} verified green; waiting on captain approval in the inbox.`;
    this.cards.hold(card.id, "captain", { cardUi: { summary, recommendation: `Merge ${card.branchName} into ${repo.baseBranch}.`, mergeApprovalHead: head, uiState: {}, actions: [{ id: "merge", label: "Approve & merge", style: "primary", isDefault: true, declines: false, effect: "merge" }, { id: "not-now", label: "Not now", style: "secondary", isDefault: false, declines: false, effect: "reply" }] }, reason: message, by: "system:verify" });
    return pend(message);
  }

  private observeUpstream(repo: RepoConfig): Promise<void> {
    const existing = this.upstreamScans.get(repo.id); if (existing) return existing;
    const scan = this.snapshotUpstream(repo).finally(() => this.upstreamScans.delete(repo.id)); this.upstreamScans.set(repo.id, scan); return scan;
  }

  private async snapshotUpstream(repo: RepoConfig): Promise<void> {
    const host = this.homeHost(repo); if (!host.enabled) return;
    const blocked = () => this.cards.mergeQueue.list(repo.id).some((i) => i.kind === "upstream" && i.phase === "blocked");
    const { candidate: head, state } = await fetchOriginBase(repo, host).catch((error) => { if (!blocked()) this.recordSync(repo, "STUCK: cannot confirm origin base"); throw error; });
    if (this.stopped) return;
    if (!blocked()) this.recordSync(repo, state);
    if (head && !this.cards.mergeQueue.list(repo.id).some((i) => i.id === `origin/${repo.baseBranch}@${head}`)) this.cards.mergeQueue.admit({ project: repo.id, kind: "upstream", id: `origin/${repo.baseBranch}@${head}`, phase: "ready", head, approval: null });
  }

  manageQueue(project: string, id: string, action: string, mate?: string): boolean {
    const queue = this.cards.mergeQueue, rows = queue.list(project), index = rows.findIndex((r) => r.id === id), item = rows[index], card = item?.kind === "card" ? this.cards.get(id) : null;
    if (!item || this.landingProjects.has(project) || (mate && mate !== "firstmate" && card?.mate !== mate)) return false;
    const activeCount = rows.filter((r) => r.phase !== "pending").length;
    if (action === "yield" && item.phase === "builder") return queue.yieldBuilder(project, id);
    if (action === "up" || action === "down" || action === "yield") {
      if (item.phase === "pending" || item.phase === "builder" || (action === "yield" && item.phase !== "ready")) return false;
      const to = action === "up" ? index - 1 : action === "down" ? index + 1 : activeCount - 1;
      return to >= 0 && to < activeCount && !(to === 0 && rows[0]?.phase === "builder") && queue.move(project, index, to);
    }
    if (action === "remove") {
      const withBuilder = item.phase === "builder" || item.phase === "pending";
      if (withBuilder && (card?.state === "running" || this.activeWorkers.has(id) || this.mergeGates.has(id))) return false;
      queue.remove(project, id, () => { if (card && (card.holder === "merge-queue" || (withBuilder && card.state === "queued"))) this.cards.hold(id, card.mate, { by: "captain", reason: "Removed from merge queue." }); });
      return true;
    }
    if (action === "retry" && item.phase === "blocked") { queue.admit({ ...item, phase: "ready" }); return true; }
    return false;
  }

  private queueBuilderOutstanding = (card: Card) => card.state !== "held" || this.activeWorkers.has(card.id) || this.mergeGates.has(card.id) || !!card.verify?.awaitingReviewAnswers || !!card.cardUi?.actions.some(isMergeChoice);
  private builderShouldYield(card: Card): boolean {
    if (card.verify?.awaitingReviewAnswers || card.cardUi?.actions.some(isMergeChoice)) return true;
    const entries = this.cards.listEntries(card.id, false), rebase = entries.findLastIndex((e) => e.by === LANDING_REBASE), note = entries[rebase];
    if (entries.slice(rebase + 1).some((e) => e.by === "system:review-fix" || e.by === "captain" || (e.by === card.mate && ["reply", "answer", "escalation"].includes(e.kind)))) return true;
    if (note && note.meta?.mechanical !== false) return Date.now() - note.createdAt >= LANDING_REBASE_TIMEOUT_MS;
    const since = note?.createdAt ?? card.runningSince; return since == null || Date.now() - since >= BUILDER_GRACE_MS;
  }
  private nextLanding = (repo: RepoConfig, rows = this.cards.mergeQueue.list(repo.id)) => (repo.delivery === "pr" && rows.find((r) => r.kind === "upstream")) || rows.find((r) => r.phase !== "pending");

  private async drainQueue(repo: RepoConfig, requested?: string): Promise<ActionReply> {
    if (this.landingProjects.has(repo.id)) return pend("Waiting in merge queue.");
    this.landingProjects.add(repo.id);
    try {
      const queue = this.cards.mergeQueue; let requestedResult: ActionReply | undefined;
      while (!this.stopped) {
        const rows = queue.list(repo.id);
        for (const row of rows) if (row.phase === "pending") { const c = this.cards.get(row.id); if (!c || !this.queueBuilderOutstanding(c)) queue.remove(repo.id, row.id); }
        const item = this.nextLanding(repo, rows); if (!item) break;
        if (item.kind === "upstream") {
          if (item.phase === "blocked") break;
          try { await applyUpstream(repo, this.homeHost(repo), item.head); }
          catch (error) { const reason = this.scrub(`STUCK: ${repo.id} ${item.id}: ${error instanceof Error ? error.message : "Cannot integrate upstream."}`); queue.admit({ ...item, phase: "blocked" }, () => this.cards.enqueueSystemWake("firstmate", "merge_queue.blocked", reason, { project: repo.id, reason }, false)); this.recordSync(repo, reason); break; }
          this.recordSync(repo, `integrated origin ${item.head}`); queue.remove(repo.id, item.id); continue;
        }
        const card = this.cards.get(item.id);
        if (!card || card.state === "done" || card.state === "canceled") { queue.remove(repo.id, item.id); continue; }
        if (item.phase === "builder") { if (!this.queueBuilderOutstanding(card)) queue.remove(repo.id, item.id); else if (this.builderShouldYield(card)) queue.yieldBuilder(repo.id, item.id); else break; continue; }
        if (card.holder !== "merge-queue") { queue.remove(repo.id, item.id); continue; }
        const result = await this.landApproved(repo, item, card), prDelivery = repo.delivery === "pr" || Boolean(card.verify?.pull);
        if (!this.stopped && result.status === "failed") queue.remove(repo.id, item.id);
        if (requested === item.id) { if (!prDelivery) return result; requestedResult = result; }
        if (result.status === "pending" && prDelivery && queue.list(repo.id).some((r) => r.id === item.id && r.phase === "ready")) break;
      }
      return requestedResult ?? pend("Waiting in merge queue.");
    } finally { this.landingProjects.delete(repo.id); }
  }

  private pendingDeltaHead(item: MergeItem): string | undefined { const delta = this.cards.listEntries(item.id).findLast((e) => e.by === "system:landing-delta")?.meta; return delta?.previous === item.head && typeof delta.head === "string" ? delta.head : undefined; }

  private async reverifyQueuedHead(repo: RepoConfig, item: MergeItem, expectedHead?: string): Promise<ActionReply> {
    const queue = this.cards.mergeQueue, result = await this.verifyAndLand(item.id, {}, false, expectedHead), next = queue.list(repo.id).find((r) => r.id === item.id), current = this.cards.get(item.id);
    if (this.stopped) return parkedGate;
    if (result.status === "pending" && next?.phase === "ready" && current?.holder === "merge-queue" && current.verify?.status === "passed" && current.verify.verifiedHead === next.head) return queue.list(repo.id)[0]?.id === item.id ? this.landApproved(repo, next, current) : result;
    queue.remove(repo.id, item.id); return result;
  }

  private async landApproved(repo: RepoConfig, item: MergeItem, card: Card): Promise<ActionReply> {
    const queue = this.cards.mergeQueue, host = this.homeHost(repo), owner = this.configStore.getHost(card.host ?? host.id), replica = this.configStore.executionRepo(repo, owner.id);
    const deltaHead = this.pendingDeltaHead(item);
    if (deltaHead) return this.reverifyQueuedHead(repo, item, deltaHead);
    let verify = card.verify;
    const verifiedHead = item.head;
    if (!verify || verify.verifiedHead !== verifiedHead || !card.branchName || !card.worktreePath) { this.cards.hold(card.id, card.mate, { by: "system:landing", reason: "Queued approval no longer matches the card." }); return fail("Invalid queued approval."); }
    const gate = hostCheckGate(this.cards.listEntries(card.id), verifiedHead);
    if (gate.failed || gate.missing.length) return this.reverifyQueuedHead(repo, item);
    if (item.approval && !verify.pendingRebase) {
      const candidate = await runOnHost(owner, "git rev-parse --verify HEAD && git status --porcelain", { cwd: card.worktreePath });
      if (this.stopped) return parkedGate;
      if (!this.sameCard(card)) return fail("Card changed before landing.");
      if (item.approval !== verifiedHead || !candidate.ok || candidate.stdout.trim() !== verifiedHead) return this.reverifyQueuedHead(repo, item);
    }
    const prDelivery = repo.delivery === "pr" || Boolean(verify.pull);
    let rebaseKey = "", landing: LandingOutcome;
    if (verify.pendingRebase) landing = { status: "behind", message: verify.landingMessage ?? "Resuming mechanical rebase checks.", rebaseTarget: verify.pendingRebase.target };
    else if (prDelivery) {
      if (verify.pull && verify.pull.head !== verifiedHead) {
        try {
          const published = await this.publishPull(repo, card, card.branchName, verifiedHead);
          if (!this.sameCard(card)) return fail("Card changed while publishing its PR.");
          verify = { ...verify, pull: published };
          this.cards.updateExecution(card.id, { verify });
        } catch (error) { return this.holdPull(card, String(error)); }
      }
      const result = await this.advancePull(repo, { ...card, verify }, verifiedHead, item);
      if (result.status !== "rebase") return result;
      rebaseKey = result.key;
      verify = this.cards.get(card.id)?.verify ?? verify;
      const base = await fetchOriginBase(repo, host).catch(() => null);
      if (this.stopped) return parkedGate;
      if (!this.sameCard(card)) return fail("Card changed while fetching the PR base.");
      if (!base?.originHead) return this.parkPull(item, card, rebaseKey, `${result.message} Cannot confirm origin base.${base ? ` ${base.state}` : ""}`);
      landing = { status: "behind", message: result.message, rebaseTarget: base.originHead };
    } else {
      this.setVerify(card.id, { ...verify, status: "landing" });
      if (owner.id !== host.id) await this.saveManagedBranch(card);
      landing = await landBranchOnBase({ repo, host, transferred: owner.id !== host.id, worktreePath: card.worktreePath, branchName: owner.id === host.id ? card.branchName : `fleet-managed/${card.id}`, verifiedHead, queued: true });
    }
    if (landing.status === "merged") {
      const current = this.configStore.getRepo(repo.id);
      const error = current?.publishToOrigin && current.path === repo.path && current.baseBranch === repo.baseBranch && current.hostId === repo.hostId ? await publishLandedBase(current, host) : null;
      this.setVerify(card.id, { ...verify, status: "merged", landingMessage: error ?? landing.message });
      if (error) return this.holdFail(card, "system:landing", error);
      this.closeAndCleanup(card.id, landing.message, "system:landing");
      return { status: "merged", branch: repo.baseBranch || "main", message: landing.message };
    }
    if (this.stopped) return parkedGate;
    if (!this.sameCard(card)) return fail(`Merge interrupted: ${card.id} changed during landing.`);
    this.cards.updateExecution(card.id, { verify });
    if (landing.status === "behind" || landing.status === "conflict") {
      const target = landing.rebaseTarget, rebases = this.cards.listEntries(card.id).filter((e) => e.by === LANDING_REBASE);
      if (target && rebases.filter((e) => e.meta?.rebaseTarget === target).length >= MAX_SAME_BASE_ATTEMPTS) {
        const reason = `Builder could not reconcile the same base after ${MAX_SAME_BASE_ATTEMPTS} attempts. ${landing.message}`;
        return prDelivery ? this.parkPull(item, card, rebaseKey, reason) : this.holdFail(card, "system:landing", reason, { verify });
      }
      let resumePullBuilder = false;
      if (landing.status === "behind" && target) {
        let rb: Awaited<ReturnType<typeof mechanicalRebase>>;
        try {
          if (owner.id !== host.id) await transferBranch({ host, path: repo.path }, { host: owner, path: replica.path }, repo.baseBranch);
          rb = await mechanicalRebase(replica, owner, card.worktreePath, card.branchName, verifiedHead, target, verify.pendingRebase, (pendingRebase) => this.setVerify(card.id, { ...verify, pendingRebase, status: "landing", landingMessage: landing.message }));
        } catch (err) {
          if (this.stopped) return parkedGate;
          const reason = this.scrub(String(err));
          return prDelivery ? this.parkPull(item, card, rebaseKey, `${landing.message} ${reason}`) : this.holdFail(card, "system:landing", reason);
        }
        if (this.stopped) return parkedGate;
        if (prDelivery && rb.conflict && card.conversationId) resumePullBuilder = Boolean(await this.harness.conversation(Number(card.conversationId) as ConversationId, BACKGROUND_CONTEXT));
        if (!this.sameCard(card)) return fail("Card changed during mechanical rebase.");
        if (rb.after) {
          const { before, after } = rb, reason = prDelivery ? `${landing.message} ` : "";
          if (prDelivery && after.head === before.head) return this.parkPull(item, card, rebaseKey, `${landing.message} Branch already contains the fetched base; waiting for GitHub to refresh.`);
          const rebasedGate = hostCheckGate(this.cards.listEntries(card.id), after.head);
          if (!rebasedGate.failed && !rebasedGate.missing.length && after.fingerprint === (verify.fingerprint ?? before.fingerprint)) {
            if (!prDelivery && process.platform === "linux" && !owner.sshTarget) {
              try { await publishPrivateBranch(replica.path, card.worktreePath, card.branchName, after.head); }
              catch (error) { const msg = this.scrub(String(error)); return prDelivery ? this.parkPull(item, card, rebaseKey, `${landing.message} Rebased locally, but could not publish the rebased branch: ${msg}`) : this.holdFail(card, "system:landing", msg); }
            }
            const carried = { ...verify, status: "passed" as const, pendingRebase: undefined, verifiedHead: after.head, verdict: verify.verdict && { ...verify.verdict, head: after.head }, landingMessage: landing.message, updatedAt: Date.now() };
            const carryVerification = () => { this.cards.updateExecution(card.id, { verify: carried }); this.cards.addEntry(card.id, { by: "system:landing", kind: "verify", text: `${reason}Identical change: carried clear verdict from ${before.head} to ${after.head}.` }); };
            if (item.approval && after.head !== item.head) {
              let result: ActionReply = parkedGate;
              queue.remove(repo.id, card.id, () => { carryVerification(); result = this.requestMergeApproval(card, repo, carried, after.head); });
              return result;
            }
            const next = { ...item, head: after.head };
            queue.admit(next, carryVerification);
            return this.stopped ? parkedGate : this.landApproved(repo, next, this.cards.get(card.id)!);
          }
          this.cards.addEntry(card.id, { by: "system:landing-delta", kind: "verify", text: `${reason}Rechecking mechanical rebase at ${after.head}.`, meta: { head: after.head, previous: before.head, base: before.base, target: after.base } });
          return this.reverifyQueuedHead(repo, item, after.head);
        }
        landing = { ...landing, message: prDelivery ? `${landing.message} ${this.scrub(rb.issue)}` : this.scrub(rb.issue) };
      }
      const onto = target ? `the new base commit ${target} (${repo.baseBranch})` : `the latest ${repo.baseBranch} base (fetch it from origin if configured)`;
      const instruction = `${landing.message} Rebase your branch onto ${onto} in this worktree. Resolve any conflicts preserving both the upstream changes and the task's intent; do not overwrite or push the base branch. Re-run the relevant checks, leave the rebased commits on the card branch with a clean worktree, and use fleet-worker report --status done with the new HEAD and check results so the gate can re-review and land. If you cannot safely resolve the rebase, report blocked with concrete evidence and stop.`;
      const record = () => this.cards.addEntry(card.id, { by: LANDING_REBASE, kind: "status", text: instruction, meta: { head: verifiedHead, rebaseTarget: target, candidateFingerprint: verify.fingerprint, mechanical: false } });
      if (prDelivery && !resumePullBuilder) { record(); return this.parkPull(item, card, rebaseKey, landing.message); }
      queue.remove(repo.id, item.id, () => { record(); this.setVerify(card.id, { status: "running", reviewRounds: verify.reviewRounds, pull: verify.pull, landingMessage: landing.message, updatedAt: Date.now() }); this.cards.queue(card.id, { holder: "worker", resetAttempts: true }); });
      return pend(`${landing.message} Builder queued for rebase.`);
    }
    return this.holdFail(card, "system:landing", landing.message);
  }

  private async publishPull(repo: RepoConfig, card: Card, branch: string, head: string) {
    const entries = this.cards.listEntries(card.id), report = latestWorkerReport(entries, card.epoch)?.report, fleetUrl = this.diagnostics.getRemoteApiUrl();
    const reports = [report && formatReportEvidence(report), ...entries.flatMap((entry) => { const p = readEvidence(entry); return p?.head === head ? [entry.text, ...p.files.filter((f) => f.mime.startsWith("image/")).map((f) => `${fleetUrl}/api/cards/${card.id}/evidence/${f.id}`)] : []; })].filter(Boolean).join("\n\n");
    const owner = this.cardHost(card, repo), home = this.homeHost(repo);
    if (process.platform === "linux" && !owner.sshTarget) await publishPrivateBranch(this.configStore.executionRepo(repo, owner.id).path, card.worktreePath!, branch, head);
    await this.saveManagedBranch(card);
    return new PullDelivery(repo, home, branch).publish(head, card, this.scrub(pullBody(card, reports, fleetUrl)), card.host && card.host !== home.id ? `fleet-managed/${card.id}` : branch);
  }

  private notifyPull(card: Card, message: string) { const url = card.verify?.pull?.url ?? card.prUrl; this.cards.enqueueSystemWake("firstmate", "pr.blocked", `${card.id}${url ? " " + url : ""}: ${message}`, { cardId: card.id, reason: message }); }
  private holdPull(card: Card, reason: string) {
    const message = this.scrub(reason), verify = this.cards.get(card.id)?.verify;
    if (verify) this.setVerify(card.id, { ...verify, pendingRebase: undefined, pull: verify.pull && { ...verify.pull, hold: undefined }, status: "failed", landingMessage: message });
    this.cards.updateCardUi(card.id, { actions: [] });
    this.cards.hold(card.id, card.mate, { by: "system:landing", reason: message, failed: true, initiatedBy: "firstmate" });
    this.notifyPull(card, message);
    return { status: "failed", message } as const;
  }
  private parkPull(item: MergeItem, card: Card, key: string, reason: string, kind: "approval" | "blocked" | "pending" = "blocked") {
    const message = this.scrub(reason), verify = this.cards.get(card.id)!.verify!;
    this.cards.mergeQueue.remove(item.project, item.id, () => {
      this.setVerify(card.id, { ...verify, pull: { ...verify.pull!, hold: { kind, key, approval: item.approval } }, pendingRebase: undefined, landingMessage: message });
      this.cards.updateCardUi(card.id, { actions: [] });
      this.cards.hold(card.id, kind === "approval" ? "captain" : card.mate, { by: "system:landing", reason: message, initiatedBy: kind === "pending" ? card.mate : "firstmate" });
      if (kind !== "pending") this.notifyPull(card, message);
    });
    return { status: "pending", message } as const;
  }

  private async advancePull(repo: RepoConfig, card: Card, head: string, mode: MergeItem | "checks" | "watch", attempt?: { refusal: string | null }): Promise<{ status: "pending" | "failed" | "merged"; message: string; branch?: string } | { status: "rebase"; message: string; key: string }> {
    const pending = { status: "pending", message: "Waiting on GitHub PR." } as const, item = typeof mode === "object" ? mode : undefined, verify = card.verify, saved = verify?.pull, branchName = card.branchName;
    if (!saved || !branchName || !verify) return this.holdPull(card, "Missing verified pull request.");
    const prUrl = saved.url, current = () => !this.stopped && (!!item || !this.mergeGates.has(card.id)) && !!this.sameCard(card);
    try {
      const pull = new PullDelivery(repo, this.homeHost(repo), branchName), status = await pull.inspect(prUrl, saved.publishedAt ?? verify.updatedAt);
      if (!current()) return pending;
      const { state, ci } = status, pendingSince = state === "open" && (ci === "pending" || status.calculating) ? saved.pendingSince ?? Date.now() : undefined, observed = { ...saved, state, ci, pendingSince };
      if (saved.state !== state || saved.ci !== ci || saved.pendingSince !== pendingSince) this.cards.updateExecution(card.id, { verify: { ...verify, pull: observed } });
      if (state === "closed") return this.holdPull(card, "GitHub PR closed without merging.");
      if (mode === "watch" && state === "open") return pending;
      if (status.head !== head) return this.holdPull(card, "GitHub PR head differs from the verified commit.");
      if (state === "merged") {
        const message = `Merged ${prUrl} via GitHub.`;
        this.setVerify(card.id, { ...verify, status: "merged", pull: { ...observed, hold: undefined }, landingMessage: message });
        const closed = this.cards.closeCard(card.id, message, "system:landing");
        const warn = (reason: string) => { this.cards.addEntry(card.id, { by: "system:landing", kind: "status", text: reason }); this.cards.enqueueSystemWake(card.mate, "pr.followup", reason, { cardId: card.id }); };
        await this.observeUpstream(repo).catch(() => warn(`${card.id} merged; origin fetch failed. Fleet will retry sync.`));
        await pull.deleteBranch(head).catch(() => warn(`${card.id} merged; check remote branch cleanup for ${branchName}.`));
        if (closed) try { this.cleanupCardWorktreeIfPresent(closed.card); } catch { warn(`${card.id} merged; check worktree cleanup for ${branchName}.`); }
        return { status: "merged", branch: repo.baseBranch, message };
      }
      const pendingReason = ci === "pending" ? "GitHub CI is still pending." : "GitHub has not finished calculating mergeability.";
      const timedOut = pendingSince !== undefined && Date.now() - pendingSince >= (repo.prCiTimeoutMs ?? 30 * 60_000), timeoutReason = pendingReason + " Wait timed out; Fleet will retry when the PR state changes.";
      if (!item && saved.hold) {
        if (saved.hold.key !== status.key) {
          this.cards.mergeQueue.admit({ project: repo.id, id: card.id, kind: "card", phase: "ready", head, approval: saved.hold.approval }, () => { this.cards.updateExecution(card.id, { verify: { ...verify, pull: { ...observed, hold: undefined }, landingMessage: undefined } }); this.cards.parkForLanding(card.id); });
        } else if (saved.hold.kind === "pending" && timedOut) {
          this.setVerify(card.id, { ...verify, pull: { ...observed, hold: { ...saved.hold, kind: "blocked" } }, landingMessage: timeoutReason });
          this.cards.addEntry(card.id, { by: "system:landing", kind: "status", text: timeoutReason });
          this.notifyPull(card, timeoutReason);
        }
        return pending;
      }
      if (status.rebase) return item ? { status: "rebase", message: status.rebase, key: status.key } : pending;
      if (ci === "failed") {
        const message = this.scrub(`Required GitHub checks failed: ${status.failed.map((c) => `${c.name} (${c.link || prUrl + "/checks"})`).join(", ")}. Fix them on the same branch and report the checks.`);
        const rounds = this.cards.listEntries(card.id).filter((e) => e.by === "system:review-fix" && e.meta?.ciFix).length;
        if (rounds >= 2) return item ? this.parkPull(item, card, status.key, "CI fix limit reached. " + message) : this.holdPull(card, "CI fix limit reached. " + message);
        const route = () => { this.setVerify(card.id, { ...verify, pull: observed, landingMessage: message }); this.cards.updateCardUi(card.id, { actions: [] }); this.cards.hold(card.id, card.mate, { by: "system:landing", reason: message, initiatedBy: card.mate }); this.cards.addEntry(card.id, { by: "system:review-fix", kind: "status", text: message, meta: { ciFix: rounds + 1 } }); this.cards.queue(card.id, { holder: "worker", resetAttempts: true }); };
        if (this.cards.mergeQueue.list(repo.id).some((r) => r.id === card.id)) this.cards.mergeQueue.remove(repo.id, card.id, route); else route();
        return { status: "pending", message };
      }
      if (!item) return pending;
      if (status.approval) return this.parkPull(item, card, status.key, status.approval, "approval");
      if (attempt?.refusal) return this.parkPull(item, card, status.key, attempt.refusal);
      if (pendingSince !== undefined) return timedOut ? this.parkPull(item, card, status.key, timeoutReason) : this.parkPull(item, card, status.key, pendingReason, "pending");
      if (attempt) return this.parkPull(item, card, status.key, "GitHub accepted the merge request; waiting for it to complete.", "pending");
      const refusal = await pull.merge(prUrl, head);
      return current() ? this.advancePull(repo, { ...card, verify: { ...verify, pull: observed } }, head, item, { refusal }) : pending;
    } catch (error) {
      if (!current()) return pending;
      if (item && !(error instanceof InvalidPull)) return this.parkPull(item, card, "", attempt?.refusal ?? (error instanceof Error ? error.message : String(error)));
      return error instanceof InvalidPull ? this.holdPull(card, error.message) : pending;
    }
  }

  async resolveCaptainCard(cardId: string, input: { readonly promptId?: string; readonly actionId?: string; readonly reply?: string; readonly attachments?: string[]; readonly uiState?: Record<string, unknown> }): Promise<Card | null> {
    const card = this.cards.get(cardId);
    if (!card || card.state !== "held" || card.holder !== "captain" || card.verify?.pull?.hold?.kind === "approval") return card;
    if (card.cardUi?.promptId && input.promptId !== undefined && input.promptId !== card.cardUi.promptId) return card;
    const action = card.cardUi?.actions.find((a) => a.id === input.actionId);
    if (input.actionId && !action && input.actionId !== "reply" && (card.cardUi?.actions.length || (input.actionId !== "approve" && input.actionId !== "decline"))) return card;
    const mergeApprovalHead = card.cardUi?.mergeApprovalHead;
    if (mergeApprovalHead && action?.id === "not-now") return this.cards.snooze(cardId, null, "Merge approval deferred");
    const attachments = resolveAttachments(input.attachments);
    if (attachments.length) input = { ...input, reply: attachedText(input.reply ?? "", attachments) };
    if (input.uiState) this.cards.updateUiState(cardId, input.uiState);
    const summary = input.reply ? `${action?.label ?? input.actionId ?? "Reply"}: ${input.reply}` : (action?.label ?? input.actionId ?? "Reply");
    const rq = card.cardUi?.reviewQuestion;
    if (rq) {
      if (input.promptId !== card.cardUi?.promptId || rq.head !== card.verify?.verdict?.head || (!action && !input.reply?.trim())) return card;
      if (recordReviewAnswer(this.cards, card, rq.findingId, "captain", action?.effect === "decline", this.scrub(`${card.cardUi?.summary}\nCaptain chose: ${summary}`))) this.cards.updateCardUi(cardId, { actions: [], reviewQuestion: undefined });
      return this.cards.get(cardId);
    }
    const pending = card.cardUi?.pendingChange, standalone = card.kindSource === "mate:emit" || !!pending || (!card.project && !card.conversationId);
    const repo = card.project ? this.configStore.getRepo(card.project) : undefined, verifiedHead = pendingMergeHead(card, repo);
    const decision = { attachments, promptId: input.promptId, actionId: input.actionId, uiState: input.uiState };
    if (!standalone && action && isMergeApproval(action) && (mergeApprovalHead || verifiedHead)) {
      if (!repo || !verifiedHead || input.promptId !== card.cardUi?.promptId || (mergeApprovalHead && mergeApprovalHead !== verifiedHead)) return card;
      this.cards.mergeQueue.admit({ project: repo.id, id: cardId, kind: "card", phase: "ready", head: verifiedHead, approval: verifiedHead }, () => {
        this.cards.addEntry(cardId, { by: "captain", kind: "decision", text: summary, meta: { ...decision, mergeApprovalHead: verifiedHead } }, null);
        this.cards.updateCardUi(cardId, { actions: [], mergeApprovalHead: undefined });
        this.cards.parkForLanding(cardId);
      });
      await this.drainQueue(repo, cardId);
      return this.cards.get(cardId);
    }
    const waitingDeps = standalone ? this.cards.listDependents(cardId).filter((d) => d.state === "waiting") : [];
    const declining = action?.effect === "decline" || action?.declines;
    this.cards.addEntry(cardId, { by: "captain", kind: "decision", text: summary, meta: decision }, standalone && waitingDeps.length > 0 && !declining ? null : undefined);
    if (card.cardUi) this.cards.updateCardUi(cardId, { actions: [], mergeApprovalHead: undefined });
    if (!standalone && card.project && action?.id === "review-carefully") {
      this.cards.updateExecution(cardId, { rigor: "careful" });
      this.cards.hold(cardId, card.mate, { by: "captain", initiatedBy: card.mate });
      await this.runMergeGate(cardId);
      return this.cards.get(cardId);
    }
    const resumeOrHold = (reason: string) => {
      if (card.directResume && card.conversationId) {
        this.cards.queue(cardId);
        const claimed = !this.stopped && !this.activeWorkers.has(cardId) ? this.cards.claimCard(cardId) : null;
        if (claimed) void this.runWorkerCard(claimed, reason);
      } else this.cards.hold(cardId, card.mate, { reason, by: "captain", initiatedBy: card.mate });
    };
    if (declining) { if (standalone) this.cards.cancelCard(cardId, `Declined by captain: ${summary}`, "captain"); else resumeOrHold(`Captain declined: ${summary}`); return this.cards.get(cardId); }
    const propagate = () => { for (const dep of waitingDeps) this.cards.addEntry(dep.id, { by: "captain", kind: "decision", text: `Captain answered (${cardId} - ${card.title}): ${summary}`, meta: decision }, null); };
    if (action?.effect === "approve" && standalone) {
      let note = "";
      if (pending?.kind === "update_repo") {
        const target = this.configStore.getRepo(pending.repoId);
        if (target) { const updated = this.applyRepoPatch(target, pending.patch); await this.notifyConfig("repo", updated.id); note = ` Applied update to project '${updated.id}' (mergePolicy=${updated.mergePolicy}, sandbox=${updated.sandbox}).`; }
      }
      propagate(); this.cards.closeCard(cardId, `Approved by captain: ${summary}.${note}`, "captain"); return this.cards.get(cardId);
    }
    if (standalone && waitingDeps.length > 0) { propagate(); this.cards.closeCard(cardId, `Captain answered: ${summary}`, "captain"); return this.cards.get(cardId); }
    resumeOrHold(`Captain answered: ${summary}`);
    return this.cards.get(cardId);
  }

  private cleanupCardWorktreeIfPresent(card: Card) { if (this.activeWorkers.has(card.id)) this.deferredCleanup.add(card.id); else this.removeCardWorktree(card); }
  private removeCardWorktree(card: Card) { const repo = card.project ? this.configStore.getRepo(card.project) : undefined; if (repo && card.worktreePath) cleanupWorktree(this.configStore.executionRepo(repo, card.host).path, card.worktreePath, this.cardHost(card, repo)); }

  reapExpiredLeases(now = Date.now()): number {
    let reaped = 0;
    for (const c of this.cards.listExpiredRunning(now)) {
      if (this.mergeGates.has(c.id)) continue;
      reaped++; void this.activeWorkerAborts.get(c.id)?.();
      if (c.attempts < MAX_WORKER_ATTEMPTS) { this.cards.queue(c.id); this.cards.addEntry(c.id, { by: "system:lease", kind: "status", text: `Worker lease expired after inactivity; re-queued (attempt ${c.attempts}/${MAX_WORKER_ATTEMPTS}).` }); }
      else this.cards.hold(c.id, c.mate, { by: "system:lease", failed: true, reason: `Worker went silent and reached ${c.attempts} attempts without finishing.` });
    }
    return reaped;
  }

  private reportDreamError = (error: unknown) => { this.bus.publish("dream.error", { reason: this.scrub(String(error)) }); };
  private cleanOldAttachments() {
    if (Date.now() - this.lastAttachmentCleanup < 3600000) return;
    this.lastAttachmentCleanup = Date.now();
    for (const host of this.configStore.get().hosts) if (host.enabled && host.sshTarget) void runOnHost(host, remoteCleanupScript, { timeoutMs: 15000 }).catch(() => {});
    try { cleanupAttachments(); } catch { console.warn("Attachment cleanup unavailable"); }
  }
  private recordSync(repo: RepoConfig, state: string) {
    const current = this.configStore.getRepo(repo.id);
    if (!current || current.path !== repo.path || current.hostId !== repo.hostId || current.baseBranch !== repo.baseBranch) return;
    this.configStore.upsertRepo({ ...current, lastSync: { at: Date.now(), state } });
    this.bus.publish("config.updated", { kind: "repo", id: repo.id });
  }

  private async pollPulls(repo: RepoConfig): Promise<void> {
    if (this.landingProjects.has(repo.id)) return;
    this.landingProjects.add(repo.id);
    try {
      const front = this.nextLanding(repo)?.id;
      for (const card of this.cards.list()) {
        const pull = card.verify?.pull, approvalHead = card.cardUi?.mergeApprovalHead;
        if (card.id === front || card.project !== repo.id || !pull || pull.state === "closed" || card.state === "done" || card.state === "canceled" || this.mergeGates.has(card.id) || (approvalHead && approvalHead !== pull.head)) continue;
        const parked = pull.hold && card.state === "held" && card.holder === (pull.hold.kind === "approval" ? "captain" : card.mate);
        const checking = parked || card.holder === "merge-queue" || (!approvalHead && card.state === "held" && card.cardUi?.actions.some(isMergeChoice));
        await this.advancePull(repo, card, card.verify?.verifiedHead ?? pull.head, checking ? "checks" : "watch");
      }
    } finally { this.landingProjects.delete(repo.id); }
  }

  private async tick(): Promise<void> {
    this.cleanOldAttachments();
    if (this.stopped) return;
    const cfg = this.configStore.get(), pollOrigin = Date.now() - this.lastUpstreamPoll >= 60_000;
    if (pollOrigin) this.lastUpstreamPoll = Date.now();
    for (const repo of cfg.repos) {
      const work = (async () => {
        if (pollOrigin) { await this.observeUpstream(repo).catch(() => this.bus.publish("merge_queue.fetch_failed", { project: repo.id })); await this.pollPulls(repo); }
        const first = this.nextLanding(repo);
        if (first?.kind === "card" && this.cards.get(first.id)?.verify?.pull) { if (Date.now() < (this.nextPullPoll.get(repo.id) ?? 0)) return; this.nextPullPoll.set(repo.id, Date.now() + 15_000); }
        await this.drainQueue(repo);
      })().catch(() => { this.bus.publish("merge_queue.error", { project: repo.id }); });
      this.backgroundTicks.add(work); void work.finally(() => this.backgroundTicks.delete(work));
    }
    for (const [id, abort] of this.activeWorkerAborts) if (this.cards.get(id)?.state !== "running") void abort();
    this.reapExpiredLeases();
    const pipelineActive = (id: string) => this.activeWorkers.has(id) || this.mergeGates.has(id);
    if (!this.draining) this.mateTurns.poll(
      this.cards, new Set(["firstmate", ...cfg.lanes.map((l) => l.id)]),
      async (mate, id, notes) => {
        const requestId = `fleet-wake-${id}`;
        if (this.getChatHistory(mate).some((m) => m.id === `${requestId}-a`)) return;
        const text = this.scrub(`Background board update for ${mate} (internal, hidden from the captain; check current state and act via tools as needed; call yield when the captain does not need to decide something or hear a major outcome):\n${notes.map((n) => `- ${n}`).join("\n")}`);
        this.archiveChat(mate, "system", text);
        await this.runMateTurn(mate, { id: requestId, mateId: mate, role: "system", text, ts: Date.now() });
      },
      (mate, err) => this.bus.publish("wake.error", { mate, reason: this.scrub(String(err)) }), pipelineActive,
    );
    this.cards.resurfaceExpiredSnoozes();
    if (Date.now() - this.lastChaseAt >= 60_000) {
      this.lastChaseAt = Date.now(); this.cards.enqueueStaleChases({ pipelineActive });
      if (!this.dreamingBusy && (this.dreaming.isNightlyDue() || this.dreaming.isHeartbeatDue())) {
        this.dreamingBusy = true;
        void (this.dreaming.isNightlyDue() ? this.runNightlyDreaming() : this.runProactiveDreamer("heartbeat")).catch((e) => this.reportDreamError(e)).finally(() => { this.dreamingBusy = false; });
      }
    }
    if (this.activeWorkers.size >= (cfg.hosts.filter((h) => h.enabled).reduce((s, h) => s + h.maxConcurrentWorkers, 0) || 8)) return;
    for (const [id, until] of this.placementRetries) if (until <= Date.now()) this.placementRetries.delete(id);
    const claimed = this.cards.claimNextQueued(null, WORKER_ACTIVE_LEASE_MS, [...this.activeWorkers.keys(), ...this.mergeGates.keys(), ...this.placementRetries.keys()]);
    if (!claimed) return;
    if (this.activeWorkers.has(claimed.id)) this.cards.queue(claimed.id);
    else if (!claimed.project) this.cards.hold(claimed.id, claimed.mate, { initiatedBy: claimed.createdBy });
    else void this.runWorkerCard(claimed);
  }

  private bindWorker(card: Card, convKey: string, repo: RepoConfig, worktreePath: string, branchName: string, skills: Skill[]) {
    if (!this.convAxiToken.has(convKey)) this.mintAxiToken({ role: "worker", cardId: card.id, mateId: card.mate, convId: convKey, epoch: card.epoch });
    this.conversationMeta.set(convKey, { role: "worker", skills, mateId: card.mate, parentId: card.mate, cardId: card.id, repoId: repo.id, worktreePath, branchName, charter: "", memorySummary: "" });
  }

  private async resumeWorkers(gateOwners: ReadonlySet<string>): Promise<void> {
    const now = Date.now(), { submissions } = await this.harness.inspect(BACKGROUND_CONTEXT);
    for (const card of this.cards.list({ state: "running" })) {
      const repo = card.project && this.configStore.getRepo(card.project);
      if (!gateOwners.has(card.id) && repo && card.conversationId && card.worktreePath && card.branchName) {
        const skills = skillsFor("worker"), root = remoteSkillsRoot(card.worktreePath);
        this.bindWorker(card, card.conversationId, repo, card.worktreePath, card.branchName, this.cardHost(card, repo).sshTarget ? skills.map((s) => ({ ...s, dir: join(root, s.name) })) : skills);
      }
    }
    for (const card of this.cards.listExpiredRunning(now)) {
      if (gateOwners.has(card.id)) continue;
      if (card.conversationId) { await (await this.harness.conversation(Number(card.conversationId) as ConversationId, BACKGROUND_CONTEXT))?.abort(BACKGROUND_CONTEXT); this.revokeConvAxiToken(card.conversationId); }
      await this.checkpointWorkerFiles(card).catch((err) => this.reportCheckpointFailure(card, err));
    }
    this.reapExpiredLeases(now);
    for (const card of this.cards.list({ state: "running" })) if (!gateOwners.has(card.id)) void this.runWorkerCard(card, undefined, submissions.find((s) => s.type === "input" && !s.requestId && String(s.conversationId) === card.conversationId)?.id);
  }

  runWorkerCard = (card: Card, resumeMessage?: string, pendingId?: SubmissionId): Promise<void> => this.stopped ? Promise.resolve() : (this.activeWorkers.get(card.id) ?? this.trackWorkerRun(card, this.driveWorker(card, resumeMessage, pendingId)));

  private trackWorkerRun(card: Card, worker: Promise<void>): Promise<void> {
    const { id, epoch } = card;
    const run = (async () => {
      try { await worker; } finally {
        this.activeWorkers.delete(id);
        if (this.deferredCleanup.delete(id)) { const live = this.cards.get(id); if (live && (live.state === "done" || live.state === "canceled")) try { this.removeCardWorktree(live); } catch (err) { this.reportCheckpointFailure(card, err); } }
      }
      if (this.stopped) return;
      const cp = this.cards.gateCheckpoint<GateCheckpoint>(id, "merge");
      if (!cp?.settlingWorker || cp.epoch !== epoch) return;
      const live = this.cards.get(id);
      if (live?.epoch !== epoch || live.state !== "held" || live.holder !== live.mate) { this.cards.checkpointGate(id, "merge", null); return; }
      if (!live.worktreePath || !live.branchName || !live.project || !this.configStore.getRepo(live.project)) throw new Error(`No active repo worktree for ${id}.`);
      await this.runMergeGate(id);
    })().catch((err) => {
      if (this.stopped) return;
      const live = this.cards.get(id);
      if (live?.epoch === epoch && live.state === "held" && live.holder === live.mate) { this.cards.checkpointGate(id, "merge", null); this.cards.hold(id, live.mate, { by: "system:verify", failed: true, reason: this.scrub(String(err)) }); }
    });
    this.activeWorkers.set(id, run); return run;
  }

  private async checkpointWorkerFiles(card: Card) {
    const repo = card.project && this.configStore.getRepo(card.project);
    if (!repo || !card.worktreePath || !card.branchName) return;
    const report = await checkpointWorktree(this.cardHost(card, repo), card.worktreePath, card.branchName);
    await this.saveManagedBranch(card);
    if (report) this.cards.addEntry(card.id, { by: "system:runner", kind: "status", text: report });
  }
  private reportCheckpointFailure = (card: Card, err: unknown) => { const message = this.scrub(String(err)); this.cards.addEntry(card.id, { by: "system:runner", kind: "status", text: message }); this.cards.enqueueSystemWake(card.mate, "worker.checkpoint_failed", `${card.id}: ${message}`, { cardId: card.id }); };
  private async saveManagedBranch(card: Card) {
    const repo = card.project && this.configStore.getRepo(card.project);
    if (!repo || !card.host || !card.branchName || !card.worktreePath) return;
    const home = this.homeHost(repo), owner = this.configStore.getHost(card.host);
    if (home.id !== owner.id || !owner.sshTarget) await transferBranch({ host: owner, path: card.worktreePath }, { host: home, path: repo.path }, card.branchName, `fleet-managed/${card.id}`);
    else if (!(await runOnHost(home, `git update-ref ${shellQuote(`refs/heads/fleet-managed/${card.id}`)} ${shellQuote(`refs/heads/${card.branchName}`)}`, { cwd: repo.path })).ok) throw Error("Could not checkpoint the managed branch.");
  }

  private placeWorker(card: Card, repo: RepoConfig) {
    const run = this.placementLock.then(async () => {
      const live = this.cards.get(card.id);
      if (!live || live.state !== card.state || live.epoch !== card.epoch) return null;
      const choice = await choosePlacement(live, repo, this.configStore.get().hosts, () => [...this.cards.list({ state: "running" }), ...this.cards.list({ state: "queued" })], this.decisions), current = this.cards.get(card.id);
      if (!choice || this.stopped || current?.state !== card.state || current.epoch !== card.epoch) return null;
      if (choice.host === live.host) return live;
      const placed = this.cards.updateExecution(card.id, { host: choice.host, ...(card.host && card.host !== choice.host ? { worktreePath: null, conversationId: null } : {}) });
      this.cards.addEntry(card.id, { kind: "status", by: "system:placement", text: `${choice.host}: ${choice.reason}` });
      return placed;
    });
    this.placementLock = run.catch(() => {}); return run;
  }

  private async driveWorker(card: Card, resumeMessage?: string, pendingId?: SubmissionId): Promise<void> {
    let lastRenewAt = 0, watch: Awaited<ReturnType<Conversation["watch"]>> | undefined, workerConvKey: string | undefined, stopMonitor: (() => void) | undefined;
    const renew = (leaseMs: number, immediate = false) => { const now = Date.now(); if (this.stopped || (!immediate && now - lastRenewAt < 5_000)) return; lastRenewAt = now; this.cards.renewLease(card.id, leaseMs); };
    this.workerLeaseRenewers.set(card.id, renew); renew(WORKER_ACTIVE_LEASE_MS, true);
    this.workerCheckpoints.set(card.id, () => {
      const view = watch?.value, last = view && (generationSnapshot(view).partialText || [...view.entries].reverse().map((e) => (AssistantEntry.is(e) ? extractBlocks(e.model?.[0]?.content, "text") : "")).find(Boolean));
      this.cards.suspendWorker(card.id, card.epoch, last ? this.scrub(last).slice(-2000) : undefined);
    });
    try {
      const canonical = card.project ? this.configStore.getRepo(card.project) : undefined;
      if (!canonical) { this.cards.hold(card.id, card.mate, { reason: `Unknown project '${card.project}'`, by: "system:runner" }); return; }
      const placed = await this.placeWorker(card, canonical);
      if (!placed) { const live = this.cards.get(card.id); if (!this.stopped && live?.state === "running" && live.epoch === card.epoch) { this.placementRetries.set(card.id, Date.now() + 15_000); this.cards.queue(card.id); } return; }
      const moved = !!placed.branchName && !placed.worktreePath; card = placed;
      const host = this.configStore.getHost(card.host), repo = this.configStore.executionRepo(canonical, host.id), home = this.homeHost(canonical);
      let { worktreePath, branchName } = card;
      if (!worktreePath || !branchName || (!host.sshTarget && !existsSync(worktreePath))) {
        renew(WORKER_TOOL_LEASE_MS, true);
        await this.observeUpstream(canonical).catch(() => this.bus.publish("merge_queue.fetch_failed", { project: repo.id }));
        const parent = card.branchFrom ? this.cards.get(card.branchFrom) : null;
        if (card.branchFrom && !parent?.branchName) throw Error("Parent branch is unavailable.");
        const managedParent = parent?.host && (parent.host !== home.id || parent.host !== host.id);
        if (managedParent && (parent.host === home.id || this.activeWorkers.has(parent.id))) await this.saveManagedBranch(parent);
        const parentRef = managedParent ? `fleet-managed/${parent.id}` : parent?.branchName, snapshot = `fleet-managed/${card.id}`;
        if (host.id !== home.id) {
          const origin = { host: home, path: canonical.path }, to = { host, path: repo.path };
          await initializeReplica(to, origin); await transferBranch(origin, to, repo.baseBranch);
          if (parentRef) await transferBranch(origin, to, parentRef, `fleet-parent/${card.id}`);
          if (moved) await transferBranch(origin, to, snapshot);
        }
        const prov = await provisionWorktree({ workspacesDir: this.configStore.workspacesDir, cardId: card.id, repo, host, warmCache: host.id !== home.id, resumeRef: moved ? snapshot : null, branchFromRef: parent ? (host.id === home.id ? parentRef : `fleet-parent/${card.id}`) : null, branchFromWorktree: !moved && parent?.host === host.id && parentRef === parent.branchName ? parent.worktreePath : null, secretStore: this.secretStore, scrubber: this.scrubber });
        ({ worktreePath, branchName } = prov);
        const provisioned = this.cards.updateExecution(card.id, { worktreePath, branchName }); if (provisioned) await this.saveManagedBranch(provisioned);
        this.cards.addEntry(card.id, { by: "system:runner", kind: "status", internal: true, text: `Provisioned worktree ${branchName} on ${host.id} (CoW: ${prov.cowCloned.join(", ") || "none"}, startup: ${prov.startupOk ? "ok" : "failed"} in ${prov.startupDurationMs}ms).` });
        if (prov.startupLog) this.appendWorkerLog(card.id, { id: `w-${Date.now().toString(36)}-startup`, mateId: card.mate, role: "system", text: `Startup script output:\n${prov.startupLog}`, ts: Date.now(), cardId: card.id });
        if (this.stopped) return;
        if (moved) await restoreCheckpointCommit(host, worktreePath, branchName);
        if (!prov.startupOk) { this.cards.hold(card.id, card.mate, { reason: `Startup script failed:\n${prov.startupLog}`, by: "system:runner" }); return; }
        renew(WORKER_ACTIVE_LEASE_MS, true);
      } else await restoreCheckpointCommit(host, worktreePath, branchName).catch(() => false);

      const skills = await provisionSkills(host, worktreePath, skillsFor("worker")), tierDec = await this.decisions.classifyTaskTier(`${card.title}\n${card.body}`);
      const sel = await this.router.resolve(tierDec.value === "trivial" ? "quick" : tierDec.value === "hard" ? "deep" : "default", { stickyKey: `card:${card.id}` });
      if (this.stopped) return;
      if (!sel) { this.cards.hold(card.id, card.mate, { reason: "No authenticated model available for worker.", by: "system:runner" }); return; }
      const modelLabel = `${sel.provider}/${sel.modelId}`, prevRoute = this.cards.listEntries(card.id).findLast((e) => e.by === "system:runner" && e.meta?.tier)?.meta;
      if (prevRoute?.tier !== sel.tier || prevRoute?.model !== modelLabel) this.cards.addEntry(card.id, { by: "system:runner", kind: "status", internal: true, text: `Builder model ${modelLabel}`, meta: { tier: sel.tier, provider: sel.provider, model: modelLabel } });
      const history = this.cards.listEntries(card.id, false), head = (await runOnHost(host, "git rev-parse --verify HEAD", { cwd: worktreePath })).stdout.trim();
      const reportedHead = history.findLastIndex((e) => { const r = readReport(e); return r?.status === "done" && r.commit === head; });
      const notes = history.filter((e, i) => (e.by === LANDING_REBASE && !e.meta?.head ? i > reportedHead : (e.by !== LANDING_REBASE && e.by !== "system:host-check") || e.meta?.head === head));
      const directive = notes.findLast((e) => e.by === LANDING_REBASE || e.by === "system:review-fix" || e.by === "captain" || (e.by === "system:host-check" && e.meta?.result === "fail"));
      const assignment = directive?.by === LANDING_REBASE || directive?.by === "system:host-check" ? directive : undefined, hadConversation = Boolean(card.conversationId);
      let conv = card.conversationId ? await this.harness.conversation(Number(card.conversationId) as ConversationId, BACKGROUND_CONTEXT) : undefined;
      const missingConversation = hadConversation && !conv, agent = { model: { provider: sel.provider, modelId: sel.modelId }, thinkingLevel: sel.thinkingLevel, cwd: worktreePath, extensions: this.workerExtensions };
      if (missingConversation) {
        const log = await runOnHost(host, `git log --oneline -50 ${shellQuote(repo.baseBranch + "..HEAD")} --`, { cwd: worktreePath }), last = this.cards.listEntries(card.id).reverse().find((e) => e.by === "system:shutdown" || e.kind === "reply");
        resumeMessage = `Resume card #${card.id}: ${card.title}\n${card.body}\nWorktree: ${worktreePath}, branch: ${branchName}\nBranch commits: ${log.ok ? this.scrub(log.stdout) || "(none)" : "(unavailable)"}\nLast transcript update: ${last?.text ?? "(none recorded)"}\n${resumeMessage ?? assignment?.text ?? ""}`;
      }
      if (!conv) { conv = await this.harness.createConversation({ ownership: { kind: "ownerless" }, agent }, BACKGROUND_CONTEXT); this.cards.updateExecution(card.id, { conversationId: String(conv.id) }); }
      else await conv.configure({ maxTurns: null, ...agent }, BACKGROUND_CONTEXT);
      const convKey = (workerConvKey = String(conv.id)), workerTools = new Map<string, ChatToolTrace>();
      this.bindWorker(card, convKey, repo, worktreePath, branchName, skills);
      this.activeWorkerAborts.set(card.id, async () => { await conv!.abort(BACKGROUND_CONTEXT).catch(() => {}); });
      watch = await conv.watch(BACKGROUND_CONTEXT);
      let prevSig = `${watch.value.entries.length}:0:0`;
      watch.start(async (call) => { if (call.kind !== "value") return; const snap = generationSnapshot(call.value), sig = `${call.value.entries.length}:${snap.partialText.length}:${snap.partialThinking.length}`; if (sig !== prevSig) { prevSig = sig; renew(WORKER_ACTIVE_LEASE_MS); } });
      this.activeTurnTools.set(convKey, workerTools);
      const latestNote = !resumeMessage ? assignment ?? notes.findLast((e) => e.by === "system:review-fix" || (hadConversation && (e.by.startsWith("system:") || e.by === "captain"))) : undefined;
      const localPrompt = resumeMessage ?? (latestNote
        ? `Resuming Card #${card.id} (${card.title}) on branch ${branchName} in ${worktreePath}.\n${!hadConversation ? `Task: ${card.body}\n` : ""}Latest update (${latestNote.by}): ${latestNote.text}\nCheck the current git/worktree state before continuing.`
        : [`Card #${card.id}: ${card.title}`, `Project: ${repo.name} (${repo.id}) on machine ${host.id} | Branch: ${branchName} (base: ${repo.baseBranch})`, `Worktree: ${worktreePath}`, `Task:\n${card.body}`].join("\n\n"));
      const baseId = `worker-${card.id}-${card.epoch}`, checkpoint = !missingConversation && this.cards.listEntries(card.id).reverse().find((e) => e.by === "system:runner" && e.meta?.workerRun === baseId);
      let step = checkpoint ? Number(checkpoint.meta?.continuation) : 0, transientRetries = Number(checkpoint ? checkpoint.meta?.transientRetries ?? 0 : 0), nudges = Number(checkpoint ? checkpoint.meta?.nudges ?? 0 : 0);
      const stillRunning = () => { const live = this.cards.get(card.id); return !this.stopped && live?.state === "running" && live.epoch === card.epoch; };
      stopMonitor = monitorWorker(async () => `${await progressSignature(host, worktreePath)}:${latestWorkerReport(this.cards.listEntries(card.id), card.epoch)?.entry.id ?? ""}`, () => {
        if (stillRunning()) this.cards.enqueueSystemWake(card.mate, "worker.no_progress", `${card.id}: no observed file changes, commits or reports for 30 minutes. Worker is still running.`, { cardId: card.id });
      });
      while (stillRunning()) {
        const startedAt = Date.now(), pending = step === 0 && pendingId && !missingConversation ? await this.harness.submission(pendingId, BACKGROUND_CONTEXT) : undefined, content = step ? workerNudge : await remoteAttachmentRefs(host, localPrompt);
        this.appendWorkerLog(card.id, { id: `w-${startedAt.toString(36)}-u`, mateId: card.mate, role: "user", text: this.scrub(content), ts: startedAt, model: modelLabel, cardId: card.id });
        const settled = await (pending ?? await conv.submit({ type: "input", content, requestId: step ? `${baseId}-continue-${step}` : baseId }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
        let replyText = "", thinkingText = "";
        if (settled.status === "done" && settled.type === "input") {
          const firstMsg = (await conv.commit((tx) => tx.entry(AssistantEntry, settled.answer), BACKGROUND_CONTEXT))?.model?.[0];
          replyText = extractBlocks(firstMsg?.content, "text"); thinkingText = extractBlocks(firstMsg?.content, "thinking");
          this.recordUsageFromMessage(sel.provider, sel.tier, firstMsg as never);
        }
        const cleanReply = this.scrub(replyText);
        this.appendWorkerLog(card.id, { id: `w-${Date.now().toString(36)}-a`, mateId: card.mate, role: "assistant", text: cleanReply, ts: Date.now(), model: modelLabel, thinking: this.scrub(thinkingText) || undefined, durationMs: Math.max(1, Date.now() - startedAt), tools: [...workerTools.values()], cardId: card.id });
        workerTools.clear();
        if (!stillRunning()) return;
        if (cleanReply) this.cards.addEntry(card.id, { by: `worker:${card.id}`, kind: "reply", text: cleanReply });
        const decision = workerSettlement(settled, nudges, transientRetries), message = this.scrub(decision.message);
        if (decision.action === "fail") throw new Error(message);
        if (decision.action === "stop") {
          const lastText = cleanReply.trim() || [...watch.value.entries].reverse().map((e) => (AssistantEntry.is(e) ? extractBlocks(e.model?.[0]?.content, "text").trim() : "")).find(Boolean);
          this.cards.recordWorkerReport(card.id, card.epoch, { status: "stopped", summary: lastText ? this.scrub(lastText).slice(0, 2000) : message, needs: `${message} Resume or redirect work.` }, { synthetic: true });
          return;
        }
        if (decision.action === "continue") {
          step++; transientRetries = decision.delayMs ? transientRetries + 1 : 0; if (settled.status === "done") nudges++;
          this.cards.addEntry(card.id, { by: "system:runner", kind: "status", text: `${message}; continuing on the same attempt (continuation ${step}).`, meta: { workerRun: baseId, continuation: step, transientRetries, nudges } });
          renew(WORKER_ACTIVE_LEASE_MS, true); if (decision.delayMs) await Bun.sleep(decision.delayMs);
        }
      }
    } catch (err) {
      if (this.stopped) return;
      const liveCard = this.cards.get(card.id);
      if (liveCard?.state === "running" && liveCard.epoch === card.epoch) {
        const reason = `Worker error: ${this.scrub(err instanceof Error ? err.message : String(err))} (attempt ${card.attempts}/${MAX_WORKER_ATTEMPTS})`;
        if (card.attempts >= MAX_WORKER_ATTEMPTS) this.cards.recordWorkerReport(card.id, card.epoch, { status: "failed", summary: reason }, { synthetic: true });
        else { this.cards.addEntry(card.id, { by: "system:runner", kind: "status", text: reason }); this.cards.queue(card.id); }
      }
    } finally {
      stopMonitor?.();
      await this.checkpointWorkerFiles(this.cards.get(card.id) ?? card).catch((err) => this.reportCheckpointFailure(card, err));
      if (workerConvKey) { this.activeTurnTools.delete(workerConvKey); this.revokeConvAxiToken(workerConvKey); this.terminateConvs.delete(workerConvKey); }
      await watch?.stop().catch(() => {});
      this.workerLeaseRenewers.delete(card.id); this.activeWorkerAborts.delete(card.id); this.workerCheckpoints.delete(card.id);
    }
  }
}
