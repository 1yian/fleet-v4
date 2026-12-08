import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { AssistantEntry, createRegistry, Harness, type Conversation, type ConversationId, type EntryId, type EntryRecord, type Extension, type SubmissionId, type ToolRegistration } from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createNodePhotonImages } from "@earendil-works/pi-durable/images/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createCodingTools } from "@earendil-works/pi-durable/tools";
import { encode as encodeToon } from "@toon-format/toon";
import { skillsFor, type Skill } from "../axi/skills.ts";
import { runAxi, type ActionReply, type AxiBackend, type AxiPrincipal, type AxiResult, type AxiSetupInput } from "../axi/engine.ts";
import type { EventBus } from "../board/bus.ts";
import { MAX_WORKER_ATTEMPTS, WORKER_ACTIVE_LEASE_MS, WORKER_TOOL_LEASE_MS, type CardStore } from "../board/store.ts";
import { visualError } from "../board/visualCatalog.ts";
import { turnTranscript } from "./turnState.ts";
import { readEvidence } from "../board/types.ts";
import type { Card, CardAction, CardUiPayload, GenerativeUiSpec, PendingRepoChange, Rigor, VerifySummary } from "../board/types.ts";
import { HostConfigSchema, MERGE_POLICIES, RepoConfigSchema, type HostConfig, type MergePolicy, type RepoConfig } from "../config/schema.ts";
import { expandHome, type ConfigStore } from "../config/store.ts";
import type { DecisionLayer } from "../decisions/decide.ts";
import { decisionProject, mentionedInitiative, referencedCards } from "../board/decisionProject.ts";
import { InitiativeGrouping } from "../memory/initiativeGrouping.ts";
import { DREAM_EVERY_N_CARDS, DREAM_EVERY_N_TURNS, type DreamingService } from "../memory/dreaming.ts";
import type { ModelRouter } from "../router/modelRouter.ts";
import {
  bootstrapRemoteHost, createRemoteWorkerExecutionEnv, discoverGitReposOnHost,
  provisionSkills, remoteSkillsRoot, remoteAttachmentRefs, remoteCleanupScript, type PeerDiscovery, inspectRepoOnHost, probeHost, runOnHost, shellQuote,
  type DiscoveredPeer, type DiscoveredRepo, type HostProbeResult,
} from "../runner/hosts.ts";
import { createWorkerExecutionEnv, ensureRoleShims, resolveGitCommonDir, roleShimsDir } from "../runner/sandbox.ts";
import { readReviewChange } from "../runner/reviewChange.ts";
import { InvalidPull, PullDelivery, pullBody } from "../runner/pullDelivery.ts";
import type { MergeItem } from "../board/mergeQueue.ts";
import { fetchOriginBase, applyUpstream } from "../runner/queueUpstream.ts";
import { mechanicalRebase } from "../runner/mechanicalRebase.ts";
import { landBranchOnBase, publishLandedBase, runInternalVerification, type LandingOutcome } from "../runner/verify.ts";
import { publishPrivateBranch } from "../runner/privateRefs.ts";
import { choosePlacement } from "../runner/placement.ts";
import { transferBranch, initializeReplica } from "../runner/managedRefs.ts";
import { cleanupWorktree, ensureManagedClone, provisionWorktree } from "../runner/worktree.ts";
import type { SecretScrubber } from "../security/secretScrubber.ts";
import type { SecretStore } from "../security/secretStore.ts";
import { DiagnosticsEngine, type DiagnosticsReport } from "../system/diagnostics.ts";
import { createHistoryExtension, createPiBaseExtension, createWebFetchExtension, type ConversationMeta } from "./fleetExtension.ts";
import { runProjectCheck } from "../runner/projectCheck.ts";
import { hostCheckGate, liveHostEvidence, recordHostEvidence } from "./hostEvidence.ts";
import { holdVerificationFailure, legacyReviewDecision, pendingReviewFindings, recordReviewAnswer, resolveLegacyReviewQuestion, routeFindings } from "./reviewHandoff.ts";
import { restoreReviewTools, runReviewRound } from "./reviewRound.ts";
import { formatReportEvidence, latestWorkerReport, readReport, REPORT_EFFECTS, reportAdvice, reportWaitError, type WorkerReport } from "../board/reports.ts";
import { ReviewWorkerTools } from "./reviewWorker.ts";
import { OptChatArchive } from "./optchat.ts";
import { CaptainInbox, waitForMateInput, type BusyMode } from "./captainInbox.ts";
import { ChatTurnActivity, ChatTurnStream, generationSnapshot, MateTurns, type ChatTurnBlock } from "./turnState.ts";
import { checkpointWorktree, monitorWorker, progressSignature, restoreCheckpointCommit } from "./workerWorktree.ts";
import { workerNudge, workerSettlement } from "./workerSettlement.ts";
import { olderWorkerTrace, watchWorkerTrace } from "./workerTrace.ts";

const LANDING_REBASE = "system:landing-rebase";
const BUILDER_GRACE_MS = 2 * 60_000;
const LANDING_REBASE_TIMEOUT_MS = 10 * 60_000;
const MAX_SAME_BASE_ATTEMPTS = 3;
const PROMPT = (f: string) => readFileSync(resolve(import.meta.dirname, "../../prompts", f), "utf8");
const slugify = (raw: string) => raw.toLowerCase().replaceAll(/[^a-z0-9_-]/gu, "-").replace(/^-|-$/gu, "");

export interface ChatToolTrace {
  readonly parentCallId?: string;
  readonly patch?: string; readonly exitCode?: number;
  readonly id: string; readonly name: string; readonly summary: string; readonly status: "running" | "done" | "error";
  readonly input: string; readonly output: string; readonly startedAt: number; readonly durationMs?: number;
}

import { attachedText, type Attachment } from "../attachments.ts";
import { cleanupAttachments, resolveAttachments } from "../server/attachments.ts";
export interface ChatMessage {
  readonly attachments?: Attachment[];
  readonly awaitingReply?: string;
  readonly delivery?: BusyMode | "withdrawn" | "failed";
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
  if (name === "read") return s("path") ? `Read ${s("path").slice(0, 72)}` : "Read file";
  if (name === "write") return s("path") ? `Write ${s("path").slice(0, 72)}` : "Write file";
  if (name === "edit") return s("path") ? `Edit ${s("path").slice(0, 72)}` : "Edit file";
  if (name === "codemode") return "Run codemode script";
  if (name === "zoom") return `Zoom history #${String(args["id"] ?? "")}`;
  if (name === "web_fetch") return s("url") ? `Fetch ${s("url").slice(0, 72)}` : "Fetch web page";
  return name.replaceAll("_", " ");
}

function extractBlocks(content: unknown, kind: "text" | "thinking"): string {
  if (kind === "text" && typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content.flatMap((b) => (b && typeof b === "object" && (b as { type?: unknown }).type === kind && typeof (b as Record<string, unknown>)[kind] === "string" ? [((b as Record<string, unknown>)[kind] as string).trim()] : [])).filter(Boolean).join(kind === "thinking" ? "\n\n" : "\n").trim();
}

const isMergeChoice = (a: CardAction) => !a.declines && (a.effect === "merge" ||
  (a.effect === "reply" && /^(?:approve & merge|merge|merge it)$/iu.test(a.label.trim())));
const isMergeApproval = (a: CardAction) => isMergeChoice(a) || (!a.declines && a.effect === "approve");

function pendingMergeHead(card: Card, repo?: RepoConfig): string | undefined {
  const verify = card.verify;
  if (verify?.status !== "passed" || !card.branchName || !card.worktreePath) return;
  if (card.cardUi?.mergeApprovalHead || repo?.mergePolicy === "ask_always" ||
      (repo?.mergePolicy === "ask_on_breaking" && verify.breakingVerdict !== "non_breaking")) return verify.verifiedHead;
}

async function generateCardTitle(router: ModelRouter, rawPrompt: string): Promise<{ title: string; searchDescription: string }> {
  const clean = rawPrompt.replaceAll(/\s+/gu, " ").trim();
  const fallback = { title: clean.length > 36 ? `${clean.slice(0, 33).trim()}...` : clean || "New task", searchDescription: clean.slice(0, 100) || "Fleet task" };
  try {
    const out = await router.completeText("titles", { systemPrompt: PROMPT("thread-title.md"), prompt: `Task:\n${clean.slice(0, 800)}`, timeoutMs: 12_000 });
    const parsed = out?.text ? (JSON.parse(out.text.replace(/^```(?:json)?\s*/u, "").replace(/\s*```$/u, "").trim()) as { title?: string; searchDescription?: string }) : null;
    return { title: parsed?.title?.trim().slice(0, 36) || fallback.title, searchDescription: parsed?.searchDescription?.trim().slice(0, 100) || fallback.searchDescription };
  } catch {
    return fallback;
  }
}

type GateOptions = { initiatedBy?: string };
type GateCheckpoint = Pick<Card, "epoch" | "state" | "holder"> & { options: GateOptions; settlingWorker?: boolean };
const parkedGate = { status: "pending", message: "Merge gate parked for daemon restart." } as const;

export const MATE_COMPACT_TOKENS = 256_000;
export const MATE_CACHE_COLD_MS = 5 * 60_000;
export const MATE_COLD_MIN_TOKENS = 24_000;
export const SILENT_WAKE_MARKER = "FLEET_SILENT";

export function isSilentWakeReply(text: string): boolean {
  const trimmed = text.trim().replace(/^`+|`+$/gu, "").trim();
  return !trimmed || trimmed.toUpperCase() === SILENT_WAKE_MARKER;
}

export class FleetRuntime {
  readonly configStore: ConfigStore;
  readonly secretStore: SecretStore;
  readonly scrubber: SecretScrubber;
  readonly bus: EventBus;
  readonly cards: CardStore;
  readonly router: ModelRouter;
  readonly decisions: DecisionLayer;
  readonly dreaming: DreamingService;
  readonly diagnostics: DiagnosticsEngine;
  readonly optchat: OptChatArchive;
  private readonly reviewTools = new ReviewWorkerTools((s) => this.scrubber.scrubText(s), () => this.router);
  private readonly captainInboxes = new Map<string, CaptainInbox>();
  private readonly mateTurns: MateTurns;
  private readonly pollIntervalMs: number;
  private readonly compactTokenThreshold: number;
  private readonly cacheColdMs: number;
  private readonly coldCompactMinTokens: number;
  private readonly dreamEveryNTurns: number;
  private readonly dreamEveryNCards: number;
  private readonly mateContext = new Map<string, { tokens: number; lastTurnAt: number }>();
  private readonly mateDreamInFlight = new Set<string>();
  private stopDreamCardWatch?: () => void;
  private harness!: Harness;
  private codemodeSandbox: CodemodeSandbox | null = null;
  private mateExtensions: Extension[] = [];
  private reviewExtensions: Extension[] = [];
  private workerExtensions: Extension[] = [];
  private dreamerRemovedTools: ToolRegistration[] = [];
  private roleToolNames: Record<"mate" | "worker" | "dreamer", string[]> = { mate: [], worker: [], dreamer: [] };
  private readonly axiTokens = new Map<string, AxiPrincipal>();
  private readonly convAxiToken = new Map<string, string>();
  private readonly terminateConvs = new Set<string>();
  private operatorToken = "";
  private readonly mateConversations = new Map<string, ConversationId>();
  private readonly conversationMeta = new Map<string, ConversationMeta>();
  private readonly recentMateCards = new Map<string, string[]>();
  private readonly visualSink = new Map<string, (spec: GenerativeUiSpec) => void>();
  private readonly activeTurnTools = new Map<string, Map<string, ChatToolTrace>>();
  private readonly chatMessages = new Map<string, ChatMessage[]>();
  private readonly liveStreams = new Map<string, LiveStreamState>();
  private readonly mergeGates = new Map<string, Promise<ActionReply>>();
  private readonly activeWorkers = new Map<string, Promise<void>>();
  private readonly deferredCleanup = new Set<string>();
  private readonly workerCheckpoints = new Map<string, () => void>();
  private readonly activeWorkerAborts = new Map<string, () => Promise<void>>();
  private readonly workerLeaseRenewers = new Map<string, (leaseMs: number, immediate?: boolean) => void>();
  private readonly workerLogByCard = new Map<string, ChatMessage[]>();
  private readonly dreamerAlerts = new Map<string, string[]>();
  private dreamingBusy = false;
  private readonly landingProjects = new Set<string>();
  private readonly upstreamScans = new Map<string, Promise<void>>();
  private readonly nextPullPoll = new Map<string, number>();
  private lastUpstreamPoll = 0;
  private triggerTicks=new Set<Promise<void>>();
  private stopTriggerEvents?:()=>void;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  private draining = false;
  private stopGrouping?: () => void;
  private lastChaseAt = 0;
  private readonly chatLogDir: string;
  private readonly convMapPath: string;
  private readonly hostId: string;

  constructor(deps: {
    readonly configStore: ConfigStore; readonly secretStore: SecretStore; readonly scrubber: SecretScrubber;
    readonly bus: EventBus; readonly cards: CardStore; readonly router: ModelRouter;
    readonly decisions: DecisionLayer; readonly dreaming: DreamingService;
    readonly peerDiscovery?: PeerDiscovery;
    readonly pollIntervalMs?: number; readonly wakeCoalesceMs?: number; readonly minWakeGapMs?: number;
    readonly compactTokenThreshold?: number; readonly cacheColdMs?: number; readonly coldCompactMinTokens?: number;
    readonly dreamEveryNTurns?: number; readonly dreamEveryNCards?: number;
  }) {
    Object.assign(this, deps);
    this.configStore = deps.configStore; this.secretStore = deps.secretStore; this.scrubber = deps.scrubber;
    this.bus = deps.bus; this.cards = deps.cards; this.router = deps.router;
    this.decisions = deps.decisions; this.dreaming = deps.dreaming;
    this.pollIntervalMs = deps.pollIntervalMs ?? 1_000;
    this.compactTokenThreshold = deps.compactTokenThreshold ?? MATE_COMPACT_TOKENS;
    this.cacheColdMs = deps.cacheColdMs ?? MATE_CACHE_COLD_MS;
    this.coldCompactMinTokens = deps.coldCompactMinTokens ?? MATE_COLD_MIN_TOKENS;
    this.dreamEveryNTurns = deps.dreamEveryNTurns ?? DREAM_EVERY_N_TURNS;
    this.dreamEveryNCards = deps.dreamEveryNCards ?? DREAM_EVERY_N_CARDS;
    this.mateTurns = new MateTurns(deps.minWakeGapMs, deps.wakeCoalesceMs);
    this.diagnostics = new DiagnosticsEngine(deps);
    this.optchat = new OptChatArchive(deps.configStore.fleetHome);
    this.chatLogDir = join(deps.configStore.fleetHome, "harness", "chats");
    this.convMapPath = join(deps.configStore.fleetHome, "harness", "conversations.json");
    mkdirSync(this.chatLogDir, { recursive: true });
    this.hostId = deps.configStore.getLocalHost().id;
    if (existsSync(this.convMapPath)) {
      try {
        for (const [k, v] of Object.entries(JSON.parse(readFileSync(this.convMapPath, "utf8")) as Record<string, number>)) this.mateConversations.set(k, Number(v) as ConversationId);
      } catch {}
    }
  }

  private saveConvMap(): void { writeFileSync(this.convMapPath, JSON.stringify(Object.fromEntries([...this.mateConversations].map(([k, v]) => [k, Number(v)])), null, 2), "utf8"); }
  private chatFilePath(mateId: string): string { return join(this.chatLogDir, `${mateId.replaceAll(/[^A-Za-z0-9_-]/gu, "_")}.json`); }

  getChatHistory(mateId: string): ChatMessage[] {
    let msgs = this.chatMessages.get(mateId);
    if (!msgs) {
      msgs = [];
      const p = this.chatFilePath(mateId);
      if (existsSync(p)) try { msgs = JSON.parse(readFileSync(p, "utf8")) as ChatMessage[]; } catch {}
      this.chatMessages.set(mateId, msgs);
    }
    return msgs;
  }

  private saveChat(mateId: string, list: ChatMessage[]) {
    const path = this.chatFilePath(mateId);
    writeFileSync(`${path}.tmp`, JSON.stringify(list.filter((m, i) => m.awaitingReply || i >= list.length - 300)), "utf8");
    renameSync(`${path}.tmp`, path);
  }

  private appendChatMessage(mateId: string, msg: ChatMessage): ChatMessage {
    const list = this.getChatHistory(mateId);
    const existing = list.findIndex(m => m.id === msg.id);
    if (existing < 0) list.push(msg); else list[existing] = msg;
    this.saveChat(mateId, list);
    this.bus.publish("chat.message", { mateId, message: msg });
    return msg;
  }

  updateChatMessageUiState(mateId: string, messageId: string, patch: Record<string, unknown>): ChatMessage | null {
    const list = this.getChatHistory(mateId);
    const idx = list.findIndex((m) => m.id === messageId);
    if (idx < 0) return null;
    const cur = list[idx]!;
    const updated: ChatMessage = { ...cur, ui: { ...cur.ui, uiState: { ...cur.ui?.uiState, ...patch } } };
    list[idx] = updated;
    this.saveChat(mateId, list);
    this.bus.publish("chat.ui_state", { mateId, messageId, uiState: updated.ui?.uiState });
    return updated;
  }

  private async workerConversation(cardId: string) {
    const card = this.cards.get(cardId);
    if (!card?.conversationId) throw new Error("No worker conversation for this card.");
    const conv = await this.harness.conversation(Number(card.conversationId) as ConversationId, BACKGROUND_CONTEXT);
    if (!conv) throw new Error("Worker transcript unavailable.");
    return { conv, owner: { cardId, conversationId: card.conversationId, mateId: card.mate } };
  }

  async steerReviewer(cardId: string, text: string) {
    const id = this.cards.get(cardId)?.conversationId;
    if (!id || !this.reviewTools.assignments.has(id)) return;
    const { conv } = await this.workerConversation(cardId);
    await conv.submit({ type: "input", content: `Captain guidance: ${this.scrubber.scrubText(text)}`, whenBusy: "steer" }, BACKGROUND_CONTEXT);
  }

  async watchWorkerTrace(cardId: string, publish: (event: unknown) => void) { const { conv, owner } = await this.workerConversation(cardId); return watchWorkerTrace(conv, owner, this.scrubber, publish); }
  async olderWorkerTrace(cardId: string, through: number) { const { conv, owner } = await this.workerConversation(cardId); return olderWorkerTrace(conv, owner, through, this.scrubber); }
  getWorkerLogs(cardId: string): ChatMessage[] { return this.workerLogByCard.get(cardId) ?? []; }

  private appendWorkerLog(cardId: string, msg: ChatMessage): void {
    const list = this.workerLogByCard.get(cardId) ?? [];
    list.push(msg);
    this.workerLogByCard.set(cardId, list.slice(-200));
    this.bus.publish("worker.log", { cardId, message: msg });
  }

  getLiveStream(mateId: string): LiveStreamState { return this.liveStreams.get(mateId) ?? { mateId, busy: false, partialText: "", partialThinking: "", activeTools: [] }; }
  private setLiveStream(state: LiveStreamState): void { this.liveStreams.set(state.mateId, state); this.bus.publish("chat.stream", { stream: state }); }

  private recordUsageFromMessage(provider: string, tier: string, msg: { readonly role?: string; readonly usage?: { input: number; output: number; cacheRead: number; cost?: { total: number } } } | undefined): void {
    if (msg?.role === "assistant" && msg.usage) this.router.recordUsage(provider, { inputTokens: msg.usage.input, outputTokens: msg.usage.output, cacheReadTokens: msg.usage.cacheRead, costUsd: msg.usage.cost?.total }, tier);
  }

  runDiagnostics(opts?: { readonly probeRemoteHosts?: boolean }): Promise<DiagnosticsReport> { return this.diagnostics.run(opts); }
  discoverPeers(): DiscoveredPeer[] { return this.diagnostics.discoverPeers(); }
  discoverReposOnHost(hostId?: string, searchPath?: string): Promise<DiscoveredRepo[]> { return discoverGitReposOnHost(this.configStore.getHost(hostId), searchPath ? [searchPath] : undefined); }

  async probeHostById(hostId: string, bootstrap = false): Promise<HostProbeResult> {
    const host = this.configStore.getHost(hostId);
    const probe = bootstrap ? await bootstrapRemoteHost(host) : await probeHost(host);
    this.diagnostics.recordHostProbe(probe);
    this.bus.publish(bootstrap ? "host.bootstrapped" : "host.probed", { hostId: host.id, reachable: probe.reachable, ...(bootstrap ? { shimsInstalled: probe.shimsInstalled } : {}) });
    return probe;
  }

  bootstrapHostById(hostId: string): Promise<HostProbeResult> { return this.probeHostById(hostId, true); }

  async addAndBootstrapHost(input: { readonly id?: string; readonly label?: string; readonly sshTarget: string; readonly fleetHome?: string; readonly maxConcurrentWorkers?: number; readonly heavyCommandSlots?: number; readonly tags?: readonly string[] }): Promise<{ readonly host: HostConfig; readonly probe: HostProbeResult }> {
    const clean = input.sshTarget.trim();
    const id = (input.id?.trim() || clean.replace(/^[^@]+@/u, "").split(".")[0] || "remote").toLowerCase().replaceAll(/[^a-z0-9_.-]/gu, "-");
    const host = HostConfigSchema.parse({ id, label: input.label?.trim() || id, sshTarget: clean, fleetHome: input.fleetHome?.trim() || "~/.fleet-v4", enabled: true, tags: input.tags ? [...input.tags] : ["ssh"], maxConcurrentWorkers: input.maxConcurrentWorkers ?? 8, heavyCommandSlots: input.heavyCommandSlots ?? 2 });
    this.configStore.upsertHost(host);
    const probe = await this.bootstrapHostById(host.id);
    this.bus.publish("config.updated", { kind: "host", id: host.id });
    return { host, probe };
  }

  async addOrCloneRepo(input: {
    readonly id?: string; readonly name?: string; readonly source: string; readonly hostId?: string; readonly cloneHostId?: string;
    readonly delivery?: RepoConfig["delivery"]; readonly mergeMethod?: RepoConfig["mergeMethod"]; readonly prCiTimeoutMs?: number;
    readonly baseBranch?: string; readonly mergePolicy?: MergePolicy; readonly rigor?: Rigor;
    readonly review_reviewer_per_round?: "same" | "fresh"; readonly sandbox?: boolean;
    readonly cowPaths?: readonly string[];
    readonly hostChecks?: RepoConfig["hostChecks"];
    readonly startupScript?: string; readonly maxReviewRounds?: number; readonly useDirectPath?: boolean; readonly publishToOrigin?: boolean;
  }): Promise<{ readonly repo: RepoConfig; readonly freshlyCloned: boolean; readonly cloneOrigin: string }> {
    const host = this.configStore.getHost(input.cloneHostId ?? (input.id && this.configStore.getRepo(input.id)?.cloneHostId) ?? input.hostId);
    const rawSource = input.source.trim();
    const derivedName = input.name?.trim() || rawSource.replace(/\.git$/iu, "").split(/[/:]/u).filter(Boolean).pop() || "repo";
    const id = slugify(input.id?.trim() || derivedName);
    const needsInspect = !(input.baseBranch?.trim() && input.cowPaths?.length);
    const insp = needsInspect && !/^(?:https?:\/\/|ssh:\/\/|git@|git:\/\/)/iu.test(rawSource) ? await inspectRepoOnHost(host, rawSource) : null;
    const managedPath = input.useDirectPath ? rawSource : this.configStore.managedRepoPath(id, host.id);

    const draft = RepoConfigSchema.parse({
      publishToOrigin: input.publishToOrigin,
      id, name: input.name?.trim() || derivedName, source: rawSource, path: managedPath, hostId: input.hostId || "", cloneHostId: host.id,
      delivery: input.delivery, mergeMethod: input.mergeMethod, prCiTimeoutMs: input.prCiTimeoutMs,
      baseBranch: input.baseBranch?.trim() || insp?.baseBranch || "main", mergePolicy: input.mergePolicy ?? "ask_on_breaking",
      rigor: input.rigor ?? "standard", review_reviewer_per_round: input.review_reviewer_per_round ?? "same", sandbox: input.sandbox ?? true,
      cowPaths: input.cowPaths?.length ? [...input.cowPaths] : insp?.suggestedCowPaths.length ? [...insp.suggestedCowPaths] : ["node_modules", ".venv", "target"],
      hostChecks: input.hostChecks, startupScript: input.startupScript ?? "", maxReviewRounds: input.maxReviewRounds ?? 2,
    });
    if (input.useDirectPath) {
      const repo = this.configStore.upsertRepo(draft);
      await this.diagnostics.run();
      this.bus.publish("config.updated", { kind: "repo", id: repo.id });
      return { repo, freshlyCloned: false, cloneOrigin: rawSource };
    }
    const cloned = await ensureManagedClone({ repo: draft, host, managedPath });
    if (!cloned.ok) throw new Error(`Could not clone ${rawSource} into Fleet on ${host.id}: ${cloned.error}`);
    const post = needsInspect ? await inspectRepoOnHost(host, cloned.managedPath) : null;
    const repo = this.configStore.upsertRepo({
      ...draft, path: cloned.managedPath, baseBranch: input.baseBranch?.trim() || cloned.baseBranch || post?.baseBranch || "main",
      cowPaths: input.cowPaths?.length ? [...input.cowPaths] : draft.cowPaths.length ? draft.cowPaths : [...(post?.suggestedCowPaths ?? ["node_modules", ".venv", "target"])],
    });
    await this.diagnostics.run();
    this.bus.publish("config.updated", { kind: "repo", id: repo.id });
    return { repo, freshlyCloned: cloned.freshlyCloned, cloneOrigin: cloned.cloneOrigin };
  }

  async start(beforeResume?: () => void): Promise<void> {
    ensureRoleShims(this.configStore.shimsDir);
    const secretsDir = join(this.configStore.fleetHome, "secrets");
    mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
    this.operatorToken = `flt_${randomBytes(18).toString("base64url")}`;
    const tokenPath = join(secretsDir, "axi.token");
    writeFileSync(tokenPath, this.operatorToken, { mode: 0o600 });
    chmodSync(tokenPath, 0o600);
    this.axiTokens.set(this.operatorToken, { role: "mate", mateId: "firstmate", captain: true });

    const diagPromise = this.diagnostics.run();
    const [storage, images] = await Promise.all([
      openNodeSqliteStorage(join(this.configStore.fleetHome, "harness", "durable.db")),
      createNodePhotonImages().catch(() => undefined),
    ]);
    const registry = createRegistry();
    const updateTools = (convId: string, mutate: (map: Map<string, ChatToolTrace>) => void) => {
      const map = this.activeTurnTools.get(convId);
      if (!map) return;
      mutate(map);
      const m = this.conversationMeta.get(convId);
      if (m?.role === "mate") this.setLiveStream({ ...this.getLiveStream(m.mateId), busy: true, activeTools: [...map.values()] });
    };

    const baseExt = createPiBaseExtension({
      router: this.router,
      fleetHome: this.configStore.fleetHome,
      scrubber: this.scrubber,
      matePrompt: PROMPT("mate.md"),
      workerPrompt: PROMPT("worker.md"),
      dreamerPrompt: PROMPT("dreamer-proactive.md"),
      callbacks: {
        getMeta: (id) => this.conversationMeta.get(id),
        getEcosystemSnapshot: () => this.diagnostics.renderEcosystemSnapshot(),
        onToolStart: (convId, info) => {
          const m = this.conversationMeta.get(convId);
          if (m?.role === "worker" && m.cardId) this.workerLeaseRenewers.get(m.cardId)?.(WORKER_TOOL_LEASE_MS, true);
          updateTools(convId, (map) => {
            const shell = info.name === "bash" && typeof info.args.command === "string" ? this.scrubber.scrubText(info.args.command) : undefined;
            map.set(info.id, {
              id: info.id, name: info.name, parentCallId: info.parentCallId, status: "running",
              summary: this.scrubber.scrubText(summarizeToolCall(info.name, shell === undefined ? info.args : { command: shell })),
              input: shell ?? this.scrubber.scrubText(JSON.stringify(info.args, null, 2)).slice(0, 4000),
              output: "", startedAt: Date.now(),
            });
          });
        },
        onToolEnd: (convId, info) => {
          const m = this.conversationMeta.get(convId);
          if (m?.role === "worker" && m.cardId) this.workerLeaseRenewers.get(m.cardId)?.(WORKER_ACTIVE_LEASE_MS, true);
          updateTools(convId, (map) => {
            const prev = map.get(info.id);
            const now = Date.now();
            map.set(info.id, { id: info.id, name: info.name, parentCallId: prev?.parentCallId, summary: prev?.summary ?? info.name, status: info.isError ? "error" : "done", input: prev?.input ?? "", output: this.scrubber.scrubText(info.output).slice(0, 6000), startedAt: prev?.startedAt ?? now, durationMs: prev ? Math.max(1, now - prev.startedAt) : 1 });
          });
        },
        consumeTerminateTurn: (convId) => this.terminateConvs.delete(convId),
      },
    });
    const codingExt = createCodingTools(images ? { images } : undefined);
    const webExt = createWebFetchExtension(this.scrubber);
    const historyExt = createHistoryExtension({ optchat: this.optchat, scrubber: this.scrubber, getMeta: (id) => this.conversationMeta.get(id) });
    this.codemodeSandbox = new CodemodeSandbox();
    const codemodeExt = createCodemodeExtension({ sandbox: this.codemodeSandbox });

    registry.install(baseExt);
    registry.install(this.reviewTools.extension);
    registry.install(codingExt);
    registry.install(codemodeExt);
    registry.install(webExt);
    registry.install(historyExt);

    this.mateExtensions = [baseExt, codingExt, codemodeExt, webExt, historyExt];
    // web_fetch executes on the server rather than inside the assigned sandbox.
    this.reviewExtensions = [codingExt, codemodeExt];
    this.workerExtensions = [baseExt, codingExt, codemodeExt, webExt];
    this.dreamerRemovedTools = (codingExt.tools ?? []).filter((t) => t.name === "write" || t.name === "edit");
    const toolNamesOf = (exts: readonly Extension[]) => exts.flatMap((e) => (e.tools ?? []).filter((t) => !t.name.startsWith("pi.codemode.")).map((t) => t.name));
    this.roleToolNames = {
      mate: toolNamesOf(this.mateExtensions),
      worker: toolNamesOf(this.workerExtensions),
      dreamer: toolNamesOf(this.workerExtensions).filter((n) => n !== "write" && n !== "edit"),
    };

    this.harness = await Harness.open(storage, {
      models: this.router.models,
      registry,
      env: ({ conversationId, cwd }) => {
        const convKey = String(conversationId);
        const m = this.conversationMeta.get(convKey);
        // Durable cwd also identifies orphaned and historical reviewer sessions.
        // Never give one the default mate environment, even before rebinding.
        const a = this.reviewTools.assignments.get(convKey);
        if (a || cwd?.endsWith(".review")) {
          if (!a?.launch || a.worktree !== cwd || a.verdict) throw new Error("No open reviewer sandbox.");
          return createRemoteWorkerExecutionEnv({ host: a.host, worktreePath: cwd, baseBranch: "", review: a.launch });
        }
        const axiToken = this.convAxiToken.get(convKey) ?? "";
        if (m?.role === "worker" && m.worktreePath) {
          const canonical = m.repoId ? this.configStore.getRepo(m.repoId) : undefined;
          const host = this.configStore.getHost((m.cardId && this.cards.get(m.cardId)?.host) || canonical?.cloneHostId);
          const repo = canonical && this.configStore.executionRepo(canonical, host.id);
          const apiUrl = host.sshTarget ? this.diagnostics.getRemoteApiUrl() : this.diagnostics.getLocalApiUrl();
          const extraEnv = { ...(repo && this.secretStore.getEnvForRepo(repo.id)), FLEET_CARD: m.cardId ?? "", FLEET_WORKTREE: m.worktreePath, FLEET_BRANCH: m.branchName ?? "", FLEET_API_URL: apiUrl, FLEET_AXI_TOKEN: axiToken };
          return host.sshTarget
            ? createRemoteWorkerExecutionEnv({ host, worktreePath: m.worktreePath, baseBranch: repo?.baseBranch ?? "main", extraEnv, sandboxRepo: repo?.sandbox ? repo.path : undefined, skillsRoot: m.skills?.length ? remoteSkillsRoot(m.worktreePath) : undefined })
            : createWorkerExecutionEnv({
              enabled: repo?.sandbox ?? true, worktreePath: m.worktreePath,
              gitCommonDir: resolveGitCommonDir(m.worktreePath), mainRepoPath: repo?.path ?? null,
              skillDirs: m.skills?.map(s => s.dir),
              otherRepoPaths: this.configStore.get().repos.filter((r) => r.id !== repo?.id && !this.configStore.getHost(r.cloneHostId ?? r.hostId).sshTarget).map((r) => r.path),
              fleetHome: this.configStore.fleetHome, workspacesRoot: this.configStore.workspacesDir,
              shimsDir: this.configStore.shimsDir, baseBranch: repo?.baseBranch ?? "main",
            }, extraEnv);
        }
        const role = m?.role === "dreamer" ? "dreamer" : "mate";
        return new NodeExecutionEnv({
          cwd: cwd ?? homedir(),
          shellEnv: {
            ...process.env,
            PATH: `${roleShimsDir(this.configStore.shimsDir, role)}:${process.env["PATH"] ?? ""}`,
            FLEET_HOME: this.configStore.fleetHome,
            FLEET_API_URL: this.diagnostics.getLocalApiUrl(),
            FLEET_AXI_TOKEN: axiToken || this.operatorToken,
          },
        });
      },
      // Run queued inputs even when their predecessor hits a turn limit or fails.
      settings: { afterFailedRun: "continue", stream: { timeoutMs: 120_000 }, retry: { maxRetries: 2 }, progress: { partialIntervalMs: 40, outputIntervalMs: 40, persistWithinMs: 1_000 }, toolExecution: "parallel" },
    }, BACKGROUND_CONTEXT);
    for (const [mate, id] of this.mateConversations) this.bindMate(mate, String(id));
    this.stopGrouping = new InitiativeGrouping(this.cards, this.decisions, this.router, this.bus, this.scrubber).start();
    for (const file of readdirSync(this.chatLogDir).filter(f => f.endsWith(".json"))) {
      const pending = this.getChatHistory(file.slice(0, -5)).filter(m => m.awaitingReply);
      for (const msg of pending) {
        const { mateId, id, text } = msg;
        const checkpoint = this.getChatHistory(mateId).find(m => m.id === `${id}-resume`);
        const note = checkpoint?.text ?? `Fleet restarted before replying. Continuing: ${text}`;
        this.appendChatMessage(mateId, { id: `${id}-resume`, mateId, role: "system", text: note, ts: Date.now() });
        void this.mateTurns.run(mateId, () => this.runMateTurn(mateId, msg, note)).catch(error => this.bus.publish("chat.resume_error", { mateId, reason: this.scrubber.scrubText(String(error)) }));
      }
    }
    beforeResume?.();
    const gateOwners = this.resumeMergeGates();
    await this.resumeWorkers(gateOwners);
    this.harness.resume();
    this.dreaming.seedScheduleIfNew();
    await diagPromise;
    let eventsQueued=false;
    this.stopTriggerEvents=this.bus.subscribe(e=>{
      if(eventsQueued || !(e.type.startsWith('card.') || e.type==='merge.landed')) return;
      eventsQueued=true; queueMicrotask(()=>{ eventsQueued=false; if(!this.stopped) this.cards.triggers.pollEvents(); });
    });
    this.stopDreamCardWatch = this.bus.subscribe((e) => {
      if (this.stopped || (e.type !== "card.done" && e.type !== "card.canceled")) return;
      const cardId = typeof e.data["cardId"] === "string" ? e.data["cardId"] : undefined;
      const card = cardId ? this.cards.get(cardId) : undefined;
      if (!card || card.createdBy === "system:review") return;
      if (this.dreaming.recordCardClosed(card.mate, this.dreamEveryNCards)) this.scheduleMateDream(card.mate);
    });
    this.cleanOldAttachments();
    this.pollTimer = setInterval(() => { void this.tick(); }, this.pollIntervalMs);
  }

  getRegisteredTools(role: "mate" | "worker" | "dreamer" = "mate"): readonly string[] { return this.roleToolNames[role]; }

  async routingStatus() {
    const classifier = await this.decisions.activeClassifier();
    return this.router.routingStatus(classifier ? `${classifier.provider}/${classifier.id}` : null);
  }
  getOperatorToken(): string { return this.operatorToken; }

  mintAxiToken(principal: AxiPrincipal): string {
    const convId = principal.role === "mate" ? principal.convId : principal.convId;
    if (convId) {
      const prev = this.convAxiToken.get(convId);
      if (prev) this.axiTokens.delete(prev);
    }
    const token = `flt_${randomBytes(18).toString("base64url")}`;
    this.axiTokens.set(token, principal);
    if (convId) this.convAxiToken.set(convId, token);
    return token;
  }

  revokeConvAxiToken(convId: string): void {
    const prev = this.convAxiToken.get(convId);
    if (prev) this.axiTokens.delete(prev);
    this.convAxiToken.delete(convId);
  }

  async executeAxi(token: string | null, args: readonly string[]): Promise<AxiResult> {
    const principal = token ? this.axiTokens.get(token.trim()) : undefined;
    if (!principal) {
      return { exitCode: 1, stdout: `${encodeToon({ error: "Unauthorized: invalid or missing Fleet AXI token." })}\n` };
    }
    if (principal.role === "worker") {
      const live = this.cards.get(principal.cardId);
      if (!live || live.epoch !== principal.epoch) {
        return { exitCode: 1, stdout: `${encodeToon({ error: "Worker token expired for this card epoch." })}\n` };
      }
    }
    const res = await runAxi(principal, this.createAxiBackend(principal), args);
    return { exitCode: res.exitCode, stdout: this.scrubber.scrubText(res.stdout) };
  }

  private touchMateCard(mateId: string, card: Card): void {
    if (!card.project || card.kindSource === "mate:emit") return;
    this.recentMateCards.set(mateId, [card.id, ...(this.recentMateCards.get(mateId) ?? []).filter(id => id !== card.id)].slice(0, 20));
  }

  private createAxiBackend(principal: AxiPrincipal): AxiBackend {
    return {
      getPulse: () => this.cards.getPulse(),
      listQueue: project => this.cards.mergeQueue.list(project),
      manageQueue: (mate, project, id, action) => this.manageQueue(project, id, action, mate),
      listCards: (filter) => this.cards.list(filter),
      getCardDetail: (cardId) => {
        const card = this.cards.get(cardId);
        if (!card) return null;
        if (principal.role === "mate") this.touchMateCard(principal.mateId, card);
        const init = card.initiativeId ? this.cards.getInitiative(card.initiativeId) : null;
        return {
          card,
          entries: this.cards.listEntries(cardId, false),
          waitingOnTriggers:this.cards.triggers.list().filter(t=>t.state==="active" && !t.fires && t.spec.link.includes(cardId)).map(t=>t.id),
          initiative: init ? { id: init.id, title: init.title } : null,
          unblocks: this.cards.listDependents(cardId).map((d) => ({ id: d.id, title: d.title, state: d.state })),
        };
      },
      getModels: async () => { const {rows, accounts} = await this.routingStatus(); return {routing:rows, accounts}; },
      getAccounts: () => this.router.getAccountStatuses(),
      getStatus: async (probe) => {
        const r = await this.diagnostics.run({ probeRemoteHosts: probe });
        return {
          status: r.overallStatus,
          server: r.server.url,
          setup: `${r.setupProgress.completed}/${r.setupProgress.total}`,
          hosts: r.hosts.map((h) => ({ id: h.hostId, ssh: h.sshTarget ?? "local", reachable: h.reachable, os: `${h.platform}/${h.arch}`, cpus: h.cpus, ram_gb: h.memoryGb })),
          repos: r.repos.map((rp) => ({ id: rp.id, host: rp.hostId, branch: rp.baseBranch, merge: rp.mergePolicy, rigor: rp.rigor, sandbox: rp.sandbox, cloned: rp.cloneExists, lastSync: this.configStore.getRepo(rp.id)?.lastSync ?? null })),
          issues: r.issues.map((i) => ({ severity: i.severity, title: i.title, detail: i.detail })),
        };
      },
      trigger:(owner,op,id,input)=>op==="add"?{trigger:this.cards.triggers.add(owner,input)}:op==="ls"?{triggers:this.cards.triggers.list(owner)}:this.cards.triggers.manage(id,op,owner),
      dispatchCard: (p, args) => this.handleToolDispatch(p.convId ?? "", { ...args, mate: args.mate ?? p.mateId }, p.mateId),
      assignInitiative: (id, initiative) => this.cards.assignCardInitiative(id, initiative),
      setWait: (id, mate, input) => this.cards.setWait(id, mate, input),
      addNeeds: (cardId, needs) => {
        try { const u = this.cards.addNeeds(cardId, needs); return { status: "updated", card: u.id, needs: u.needs, message: `Updated ${u.id} dependencies: needs=[${u.needs.join(", ")}] (state=${u.state}).` }; }
        catch (err) { return { status: "failed", message: `Failed to add dependencies: ${err instanceof Error ? err.message : String(err)}` }; }
      },
      routeHold: (id, mate, command, summary) => {
        const card = this.cards.get(id);
        if (card?.state !== "held" || card.holder !== mate || this.mergeGates.has(id)) throw new Error("Only the current holder may route this hold.");
        if (command === "return") {
          if (mate === card.mate || !summary?.trim()) throw new Error("Return an escalated card with a guidance summary.");
          return this.cards.hold(id, card.mate, { by: mate, reason: this.scrubber.scrubText(summary) })!;
        }
        const parent = this.cards.parentMate(mate);
        if (!parent) throw new Error("First Mate uses fleet emit to reach the captain.");
        return this.cards.hold(id, parent, { by: mate, reason: this.scrubber.scrubText(summary || "Needs your judgment.") })!;
      },
      emitCard: (p, args) => this.handleToolEmitCard(p.convId ?? "", args, p.mateId),
      settleReview: (p, cardId, findingId, declined, answer) => {
        const card = this.cards.get(cardId);
        if (!card || card.holder !== p.mateId || this.mergeGates.has(cardId) || !recordReviewAnswer(this.cards, card, findingId, p.mateId, declined, this.scrubber.scrubText(answer))) {
          return { status: "failed", message: `No matching review question held by ${p.mateId} on ${cardId}.` };
        }
        return { status: "updated", card: cardId, message: `Recorded decision for ${findingId}.` };
      },
      closeCard: (p, cardId, result) => {
        const existing = this.cards.get(cardId);
        if (!existing) return { status: "not_found", message: `Card ${cardId} not found.` };
        this.touchMateCard(p.mateId, existing);
        if (existing.state === "done") return { status: "already_done", message: `Card ${cardId} already done (no-op).` };
        const closed = this.cards.closeCard(cardId, this.scrubber.scrubText(result), p.mateId);
        if (!closed) return { status: "not_found", message: `Card ${cardId} not found.` };
        this.cleanupCardWorktreeIfPresent(closed.card);
        return { status: "done", result: this.scrubber.scrubText(result), message: `Card ${cardId} marked done.${closed.unlocked.length ? ` Unblocked: ${closed.unlocked.map((c) => c.id).join(", ")}.` : ""}` };
      },
      cancelCard: (p, cardId, reason, cancelExclusiveNeeds) => {
        const existing = this.cards.get(cardId);
        if (!existing) return { status: "not_found", message: `Card ${cardId} not found.` };
        this.touchMateCard(p.mateId, existing);
        if (existing.state === "canceled") return { status: "already_canceled", message: `Card ${cardId} already canceled (no-op).` };
        const res = this.cards.cancelCard(cardId, this.scrubber.scrubText(reason), p.mateId, { cancelExclusiveNeeds });
        if (!res) return { status: "not_found", message: `Card ${cardId} not found.` };
        for (const c of [res.card, ...res.canceledDeps]) this.cleanupCardWorktreeIfPresent(c);
        const notes = [res.canceledDeps.length ? `${res.canceledDeps.length} exclusive prerequisite(s) canceled` : "", res.impactedDependents.length ? `${res.impactedDependents.length} waiting dependent(s) woken for review` : ""].filter(Boolean);
        return { status: "canceled", reason: this.scrubber.scrubText(reason), message: `Card ${cardId} canceled${notes.length ? ` (${notes.join("; ")})` : ""}.` };
      },
      recordEvidence: async (p, cardId, args) => {
        const card = this.cards.get(cardId);
        const repo = card?.project ? this.configStore.getRepo(card.project) : undefined;
        if (!repo || !card?.worktreePath || card.state === "done" || card.state === "canceled") return { status: "failed", message: `Card ${cardId} does not have an active repo worktree.` };
        return recordHostEvidence({ cards: this.cards, dir: this.configStore.evidenceDir, cardId: card.id, worktree: card.worktreePath, worktreeHost: this.configStore.getHost(card.host ?? repo.cloneHostId ?? repo.hostId), by: p.captain ? "captain" : `mate:${p.mateId}`, args, scrub: (s) => this.scrubber.scrubText(s) });
      },
      requestMerge: (p, cardId) => {
        const card = this.cards.get(cardId);
        if (card) this.touchMateCard(p.mateId, card);
        return this.runMergeGate(cardId, { initiatedBy: p.mateId });
      },
      runSetup: (p, args) => this.handleToolSetup(p.convId ?? "", args, p.mateId),
      attachUi: (p, payload) => {
        const cleanSpec = payload.spec ? (JSON.parse(this.scrubber.scrubText(JSON.stringify(payload.spec))) as GenerativeUiSpec) : undefined;
        const cleanHtml = payload.html ? this.scrubber.scrubText(payload.html) : undefined;
        const invalid = cleanSpec && visualError(cleanSpec);
        if (invalid) throw new Error(invalid);
        if (p.role === "worker") {
          this.cards.updateCardUi(p.cardId, { spec: cleanSpec, html: cleanHtml });
          return `Visual attached to card ${p.cardId}.`;
        }
        const sink = p.convId && this.visualSink.get(p.convId);
        if (!sink || !cleanSpec || cleanHtml) throw new Error("Native visuals require an active mate turn");
        sink(cleanSpec);
        return "Generative UI attached to this turn.";
      },
      workerReport: (p, report, ui) => {
        if (this.mergeGates.has(p.cardId)) return { status: "failed", message: `Merge gate in progress for ${p.cardId}.` };
        const scrub = (text?: string) => text === undefined ? undefined : this.scrubber.scrubText(text);
        const clean: WorkerReport = {
          ...report, summary: scrub(report.summary)!, evidence: scrub(report.evidence), needs: scrub(report.needs),
          pr: scrub(report.pr) === report.pr ? report.pr : undefined, replyTo: scrub(report.replyTo),
          checks: report.checks?.map((check) => ({ ...check, command: scrub(check.command)! })),
        };
        const cardUi = ui && (ui.actions?.length || ui.spec || ui.html) ? {
          summary: clean.summary, recommendation: clean.needs,
          actions: ui.actions?.map((action) => ({ ...action, id: scrub(action.id)!, label: scrub(action.label)! })) ?? [],
          spec: ui.spec && JSON.parse(this.scrubber.scrubText(JSON.stringify(ui.spec))) as GenerativeUiSpec,
          html: scrub(ui.html), uiState: {},
        } : undefined;
        const invalidWait = reportWaitError(clean);
        if (invalidWait) return { status: "failed", message: invalidWait };
        const card = this.cards.recordWorkerReport(p.cardId, p.epoch, clean, { cardUi });
        if (!card) return { status: "failed", message: `Card ${p.cardId} is no longer running for this worker.` };
        if (REPORT_EFFECTS[report.status] !== "continue") this.terminateConvs.add(p.convId);
        return { status: "reported", report: report.status, card: card.id, state: card.state, message: `Reported ${report.status}. ${card.id} is now ${card.state}. ${reportAdvice(report.status, card.state)}` };
      },
      dreamerAlert: async (p, prompt) => {
        const clean = this.scrubber.scrubText(prompt.trim());
        if (!clean) return "Skipped empty alert.";
        const sent = this.dreamerAlerts.get(p.convId);
        if (sent && sent.length > 0) return "Already notified First Mate during this run.";
        sent?.push(clean);
        if (!this.dreaming.shouldDeliverWake(clean)) return "Alert matched the previous proactive update; suppressed duplicate wake.";
        this.cards.enqueueSystemWake("firstmate", "dream.alert", `Proactive Dreamer alert:\n${clean}`, { source: "dreamer" });
        return "Notified First Mate via durable inbox.";
      },
    };
  }

  async stopAtQuietPoint(timeoutMs = 600_000): Promise<void> {
    this.draining = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([this.mateTurns.drain(), new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); })]);
    } finally { clearTimeout(timer); }
    await this.stop();
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    for (const [mateId, history] of this.chatMessages) {
      const tools = this.getLiveStream(mateId).activeTools.filter(t => t.status === "running").map(t => t.summary);
      for (const input of history.filter(m => m.awaitingReply)) {
        const interrupted = tools.length ? ` Tool work may be incomplete: ${tools.join(", ")}.` : "";
        this.appendChatMessage(mateId, { id: `${input.id}-resume`, mateId, role: "system", ts: Date.now(), text: `Fleet restarted before replying.${interrupted} Continuing: ${input.text}` });
      }
    }
    this.stopGrouping?.();
    this.stopTriggerEvents?.();
    this.stopDreamCardWatch?.();
    await Promise.allSettled([...this.triggerTicks, ...this.upstreamScans.values()]);
    if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; }
    for (const checkpoint of this.workerCheckpoints.values()) checkpoint();
    await this.harness?.close(BACKGROUND_CONTEXT);
    await Promise.allSettled([...this.activeWorkers.values(), ...this.mergeGates.values()]);
    await this.codemodeSandbox?.close().catch(() => {});
    this.codemodeSandbox = null;
  }

  private async handleToolSetup(convId: string, args: AxiSetupInput, fallbackMateId = "firstmate"): Promise<ActionReply> {
    const action = args.action.trim().toLowerCase();
    const mp = MERGE_POLICIES.includes(args.mergePolicy as MergePolicy) ? (args.mergePolicy as MergePolicy) : undefined;

    if (action === "scan_machines") { const p = this.discoverPeers(); return { status: "ok", machines: p, message: p.length ? "Discovered machines." : "No additional Tailscale or SSH machines discovered." }; }
    if (action === "scan_repos") { const r = await this.discoverReposOnHost(args.hostId, args.searchPath); return { status: "ok", repos: r, message: r.length ? "Found git repositories." : `No git repositories found on ${args.hostId || this.hostId}.` }; }
    if (action === "add_machine") {
      const sshTarget = args.sshTarget?.trim() || args.id?.trim();
      if (!sshTarget) return { status: "failed", message: "Provide ssh_target (e.g. build-box or user@host)." };
      const { host, probe } = await this.addAndBootstrapHost({ id: args.id, label: args.name, sshTarget, maxConcurrentWorkers: args.maxConcurrentWorkers });
      return { status: probe.reachable ? "ok" : "failed", id: host.id, message: probe.reachable ? `Connected and bootstrapped machine '${host.id}' (${probe.platform}/${probe.arch}, ${probe.cpus} cores, ${probe.memoryGb}GB RAM, ${probe.latencyMs}ms).` : `Added machine '${host.id}', but SSH probe failed: ${probe.error ?? "unreachable"}.` };
    }
    if (action === "remove_machine" || action === "remove_repo" || action === "remove_lane") {
      if (!args.id) return { status: "failed", message: "Provide id to remove." };
      const kind = action === "remove_machine" ? "host" : action === "remove_repo" ? "repo" : "lane";
      const ok = kind === "host" ? this.configStore.deleteHost(args.id) : kind === "repo" ? this.configStore.deleteRepo(args.id) : this.configStore.deleteLane(args.id);
      if (!ok) return { status: "failed", message: `Could not remove '${args.id}'.` };
      await this.diagnostics.run();
      this.bus.publish("config.updated", { kind, id: args.id });
      return { status: "ok", id: args.id, message: `Removed ${kind === "host" ? "machine" : kind === "repo" ? "project" : "lane"} '${args.id}'.` };
    }
    if (action === "add_repo") {
      if (!args.source?.trim()) return { status: "failed", message: "Provide source (a git URL or local path) to clone into Fleet." };
      const res = await this.addOrCloneRepo({ id: args.id, name: args.name, source: args.source, hostId: args.hostId, baseBranch: args.baseBranch, mergePolicy: mp, sandbox: args.sandbox, cowPaths: args.cowPaths, startupScript: args.startupScript });
      return { status: "ok", id: res.repo.id, message: `Project '${res.repo.id}' is ready on machine '${res.repo.cloneHostId}' (${res.freshlyCloned ? "freshly cloned" : "updated"} Fleet copy from ${res.cloneOrigin}, branch=${res.repo.baseBranch}, rigor=${res.repo.rigor}).` };
    }
    if (action === "update_repo") {
      const existing = args.id ? this.configStore.getRepo(args.id) : undefined;
      if (!existing) return { status: "failed", message: args.id ? `Project '${args.id}' not found.` : "Provide id of the project to update." };
      const rigor = args.rigor;
      if (rigor !== undefined && rigor !== "quick" && rigor !== "standard" && rigor !== "careful") return { status: "failed", message: "Invalid project rigor." };
      if (args.maxReviewRounds !== undefined && (!Number.isSafeInteger(args.maxReviewRounds) || args.maxReviewRounds < 0)) return { status: "failed", message: "maxReviewRounds must be a nonnegative integer." };
      const cadence = args.reviewReviewerPerRound;
      if (cadence !== undefined && cadence !== "same" && cadence !== "fresh") return { status: "failed", message: "review_reviewer_per_round must be same or fresh." };
      const { delivery, mergeMethod } = args;
      if (delivery !== undefined && delivery !== "direct" && delivery !== "pr") return { status: "failed", message: "Invalid delivery mode." };
      if (mergeMethod !== undefined && mergeMethod !== "squash" && mergeMethod !== "merge" && mergeMethod !== "rebase") return { status: "failed", message: "Invalid PR merge method." };
      const patch: PendingRepoChange["patch"] = { delivery, mergeMethod, rigor, maxReviewRounds: args.maxReviewRounds, review_reviewer_per_round: cadence, name: args.name, hostId: args.hostId, baseBranch: args.baseBranch, mergePolicy: mp, sandbox: args.sandbox, cowPaths: args.cowPaths ? [...args.cowPaths] : undefined, startupScript: args.startupScript };
      const weakenings = [delivery && delivery !== existing.delivery ? "change delivery to " + delivery : "", existing.sandbox && args.sandbox === false ? "disable OS sandbox" : "", existing.mergePolicy !== "auto" && args.mergePolicy === "auto" ? "change merge policy to auto" : ""].filter(Boolean);
      if (weakenings.length) {
        const decision = await this.handleToolEmitCard(convId, {
          title: `Confirm safety change: ${existing.name}`, summary: `Requested to ${weakenings.join(" and ")} for ${existing.name}. Security policy changes require captain confirmation.`,
          recommendation: "Approve only if this repo genuinely requires relaxed boundaries.",
          actions: [{ id: "approve", label: "Approve change", style: "primary", isDefault: true, declines: false, effect: "approve" }, { id: "decline", label: "Keep current policy", style: "secondary", isDefault: false, declines: true, effect: "decline" }],
          project: existing.id, pendingChange: { kind: "update_repo", repoId: existing.id, patch },
        }, fallbackMateId);
        return { status: decision.status === "surfaced" ? "pending" : "failed", id: existing.id, ...(decision.card ? { card: decision.card } : {}), message: decision.status === "surfaced" ? fallbackMateId === "firstmate" ? `Requested captain confirmation before relaxing safety settings on '${existing.id}'.` : `Run fleet escalate ${decision.card} to pass this safety change to your parent mate for captain confirmation.` : decision.message };
      }
      const updated = this.applyRepoPatch(existing, patch);
      await this.diagnostics.run();
      this.bus.publish("config.updated", { kind: "repo", id: updated.id });
      return { status: "ok", id: updated.id, message: `Updated project '${updated.id}'.` };
    }
    if (action === "add_lane") {
      const name = args.name?.trim() || args.id?.trim();
      if (!name) return { status: "failed", message: "Provide name or id for the lane." };
      const id = slugify(args.id?.trim() || name);
      const ex = this.configStore.get().lanes.find((l) => l.id === id);
      const lane = this.configStore.upsertLane({ id, name, parentMateId: ex ? ex.parentMateId : (this.conversationMeta.get(convId)?.mateId ?? fallbackMateId), description: args.description ?? "", allowedRepos: args.allowedRepos ? [...args.allowedRepos] : [], tier: "orchestrator" }, args.charter);
      await this.diagnostics.run();
      this.bus.publish("config.updated", { kind: "lane", id: lane.id });
      return { status: "ok", id: lane.id, message: `Lane '${lane.name}' (${lane.id}) is ready.` };
    }
    if (action === "update_charter") {
      if (!args.charter?.trim()) return { status: "failed", message: "Provide charter markdown content." };
      const target = args.id?.trim() || fallbackMateId;
      this.configStore.saveCharter(target, args.charter);
      this.bus.publish("config.updated", { kind: "charter", id: target });
      return { status: "ok", id: target, message: `Updated charter for '${target}'.` };
    }
    return { status: "failed", message: `Unknown setup action '${args.action}'.` };
  }

  private applyRepoPatch(repo: RepoConfig, p: PendingRepoChange["patch"]): RepoConfig {
    return this.configStore.upsertRepo({ ...repo, ...Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined)) });
  }

  private bindMate(mateId: string, convKey: string): void {
    const lane = this.configStore.get().lanes.find((l) => l.id === mateId);
    const scope = mateId === "firstmate" ? "global" : mateId;
    const skills = skillsFor(mateId === "firstmate" ? "firstmate" : "lane");
    this.conversationMeta.set(convKey, { role: "mate", skills, mateId, parentId: mateId === "firstmate" ? "captain" : (lane?.parentMateId ?? "firstmate"), charter: this.configStore.getCharter(mateId), memorySummary: this.dreaming.getFrozenSummary(convKey, scope) });
    if (!this.convAxiToken.has(convKey)) this.mintAxiToken({ role: "mate", mateId, convId: convKey });
  }

  private async ensureMateConversation(mateId: string): Promise<{ readonly conv: Conversation; readonly selectionLabel: string; readonly tier: string }> {
    const lane = this.configStore.get().lanes.find((l) => l.id === mateId);
    const sel = await this.router.resolve(lane?.tier || "orchestrator", { stickyKey: `mate:${mateId}` });
    if (!sel) throw new Error("No authenticated LLM model available. Check ~/.pi/agent/auth.json.");
    const existingId = this.mateConversations.get(mateId);
    let conv = existingId !== undefined ? await this.harness.conversation(existingId, BACKGROUND_CONTEXT) : undefined;
    if (!conv) {
      conv = await this.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: sel.provider, modelId: sel.modelId }, thinkingLevel: sel.thinkingLevel, cwd: homedir(), extensions: this.mateExtensions } }, BACKGROUND_CONTEXT);
      this.mateConversations.set(mateId, conv.id);
      this.saveConvMap();
    }
    this.bindMate(mateId, String(conv.id));
    await conv.configure({ maxTurns: null, model: { provider: sel.provider, modelId: sel.modelId }, thinkingLevel: sel.thinkingLevel, cwd: homedir(), extensions: this.mateExtensions }, BACKGROUND_CONTEXT);
    return { conv, tier: sel.tier, selectionLabel: `${sel.provider}/${sel.modelId}` };
  }

  async stopChat(mateId: string) { await this.captainInboxes.get(mateId)?.stop(); }

  async withdrawChat(mateId: string, id: string) {
    const result = await this.captainInboxes.get(mateId)?.withdraw(id);
    if (result === "aborted") this.updateDelivery(mateId, id, "withdrawn");
    return result === "aborted";
  }

  private archiveChat(mateId: string, role: ChatMessage["role"], text: string) {
    try { this.optchat.append(mateId, role, text); }
    catch (error) { this.bus.publish("chat.archive_error", { mateId, reason: this.scrubber.scrubText(String(error)) }); }
  }

  private updateDelivery(mateId: string, id: string, delivery?: ChatMessage["delivery"]) {
    const msg = this.getChatHistory(mateId).find(m => m.id === id);
    if (msg?.delivery === "steer" || msg?.delivery === "followUp") {
      this.appendChatMessage(mateId, { ...msg, delivery, awaitingReply: delivery === "failed" || delivery === "withdrawn" ? undefined : msg.awaitingReply });
      if (!delivery) this.archiveChat(mateId, "user", msg.text);
    }
  }

  async sendChatMessage(mateId: string, rawText: string, whenBusy: BusyMode = "steer", attachments?: Attachment[]): Promise<ChatMessage> {
    if (this.stopped) throw new Error("Fleet is restarting. Retry after reconnecting.");
    const text = attachedText(rawText, attachments ?? []);
    if (!text) throw new Error("Empty message.");
    if (text === "/compact") return this.compactMate(mateId);
    if (text === "/dream") return this.dreamMate(mateId);
    const inbox = this.captainInboxes.get(mateId);
    const id = `captain-${crypto.randomUUID()}`;
    const msg = this.appendChatMessage(mateId, { id, mateId, role: "user", text, attachments, ts: Date.now(), awaitingReply: id, delivery: inbox ? whenBusy : undefined });
    if (!inbox) {
      this.archiveChat(mateId, "user", text);
      return this.mateTurns.run(mateId, () => this.runMateTurn(mateId, msg));
    }
    try { await inbox.submit(id, text, whenBusy); }
    catch (error) {
      if (this.stopped) return msg;
      this.updateDelivery(mateId, id, "failed");
      throw error;
    }
    return msg;
  }

  private async runMateTurn(mateId: string, msg: ChatMessage, resumeNote?: string): Promise<ChatMessage> {
    const inbox = new CaptainInbox();
    this.captainInboxes.set(mateId, inbox);
    try { return await this.driveMateTurn(mateId, msg, inbox, resumeNote); }
    catch (error) {
      inbox.fail(error);
      if (this.stopped && msg.role === "user") return this.getChatHistory(mateId).find(m => m.id === `${msg.id}-resume`) ?? msg;
      throw error;
    }
    finally { this.captainInboxes.delete(mateId); }
  }

  private async driveMateTurn(mateId: string, input: ChatMessage, inbox: CaptainInbox, resumeNote?: string): Promise<ChatMessage> {
    const { id: requestId, text } = input;
    const wake = input.role === "system";
    const acknowledge = (id: string) => {
      const msg = this.getChatHistory(mateId).find(m => m.id === id);
      if (msg?.awaitingReply) this.appendChatMessage(mateId, { ...msg, awaitingReply: undefined, delivery: undefined });
    };

    const { conv, selectionLabel, tier } = await this.ensureMateConversation(mateId);
    const prevCtx = this.mateContext.get(mateId);
    if (prevCtx && prevCtx.tokens >= this.coldCompactMinTokens && Date.now() - prevCtx.lastTurnAt >= this.cacheColdMs) {
      await this.performMateCompaction(mateId, "cache_cold", conv);
    }
    const convKey = String(conv.id);
    let startedAt = Date.now();
    const liveTools = new Map<string, ChatToolTrace>();
    this.activeTurnTools.set(convKey, liveTools);
    if (!wake) this.setLiveStream({ mateId, busy: true, partialText: "", partialThinking: "", thinkingActive: false, activeTools: [], model: selectionLabel, startedAt });

    const watch = await conv.watch(BACKGROUND_CONTEXT);
    let stream = new ChatTurnStream(watch.value);
    let activity = new ChatTurnActivity(watch.value.entries.at(-1)?.id, (t) => this.scrubber.scrubText(t));
    this.visualSink.set(convKey, spec => {
      activity.observe(watch.value.entries);
      activity.visual(spec);
      if (!wake) this.setLiveStream({ ...this.getLiveStream(mateId), partialText: "", turnContent: activity.blocks([...liveTools.values()]) });
    });
    watch.start(async (call) => {
      if (call.kind !== "value") return;
      activity.observe(call.value.entries);
      const { partialText, partialThinking, thinkingActive } = stream.update(call.value);
      if (!wake) this.setLiveStream({ mateId, busy: true, partialText: this.scrubber.scrubText(partialText), turnContent: activity.blocks([...liveTools.values()]), partialThinking: this.scrubber.scrubText(partialThinking), thinkingActive, activeTools: [...liveTools.values()], model: selectionLabel, startedAt });
    });

    let detachActivity: (() => void) | undefined;

    try {
      detachActivity = (await this.harness.observeConversation(conv.id, {
        advance: (c) => {
          if (c.kind !== "value") return;
          activity.observe(c.value.entries);
          for (const entry of c.value.entries) {
            if (entry.kind === "fleet.captain" && typeof entry.data === "string" && inbox.placed(entry.data)) this.updateDelivery(mateId, entry.data);
          }
        },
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

        let answerId: EntryId | undefined;
        let answer: EntryRecord | undefined;
        if (settled.status === "done" && settled.type === "input") {
          answerId = settled.answer;
          answer = watch.value.entries.find(e => e.id === settled.answer)
            ?? await conv.commit(tx => tx.entry(AssistantEntry, settled.answer), BACKGROUND_CONTEXT);
        }

        const modelMessage = answer?.model?.findLast(m => m.role === "assistant");
        const cleanText = this.scrubber.scrubText(extractBlocks(modelMessage?.content, "text"));
        const toolsList = [...liveTools.values()].map((t) => ({ ...t, status: t.status === "running" ? ("error" as const) : t.status }));
        const turnContent = activity.blocks(toolsList, { id: answerId, text: cleanText });
        const hasVisual = turnContent?.some(b => b.type === "visual");
        const silentWake = Boolean(wakeRequest && !hasVisual && (settled.status === "done" ? isSilentWakeReply(cleanText) : !cleanText.trim()));
        const deliveredText = cleanText.trim() ? cleanText : `Mate reply not delivered (${settled.status === "unanswered" ? settled.reason : "no final text"}).`;
        if (hasVisual && turnContent && !wakeRequest) {
          const tail = turnContent.at(-1);
          this.setLiveStream({ ...this.getLiveStream(mateId),
            turnContent: tail?.type === "text" ? turnContent.slice(0, -1) : turnContent,
            partialText: tail?.type === "text" ? tail.text : "", thinkingActive: false, activeTools: toolsList });
        }
        const role = cleanText.trim() || hasVisual ? "assistant" : "system";
        const transcript = hasVisual ? turnTranscript(turnContent) : deliveredText;
        const id = wakeRequest ? `${wakeRequest}-a` : `m-${convKey}-${answerId ?? crypto.randomUUID()}-a`;
        const existing = this.getChatHistory(mateId).find(m => m.id === id);
        if (existing) {
          if (answerId !== undefined) seen.add(answerId);
          return existing;
        }
        const msg: ChatMessage = silentWake
          ? { id, mateId, role: "assistant", text: "", ts: Date.now(), startedAt, model: selectionLabel, durationMs: Math.max(1, Date.now() - startedAt) }
          : this.appendChatMessage(mateId, {
              id, mateId, role, text: transcript,
              turnContent, ts: Date.now(), startedAt, model: selectionLabel,
              thinking: this.scrubber.scrubText(stream.finish(answer)) || undefined, durationMs: Math.max(1, Date.now() - startedAt),
              tools: toolsList.length ? toolsList : undefined,
            });
        if (silentWake) this.bus.publish("mate.wake_silent", { mateId, wakeRequest });
        else this.archiveChat(mateId, role, transcript);
        if (answerId !== undefined) {
          const usage = modelMessage?.usage;
          const prevTokens = this.mateContext.get(mateId)?.tokens ?? 0;
          const tokens = usage ? usage.input + usage.cacheRead + usage.cacheWrite : prevTokens;
          this.mateContext.set(mateId, { tokens, lastTurnAt: Date.now() });
          if (usage && tokens >= this.compactTokenThreshold) pendingCompactReason = "tokens";
          else if (usage && usage.cacheRead === 0 && usage.input >= this.coldCompactMinTokens && prevTokens > 0) pendingCompactReason = "cache_cold";
        }
        try { this.recordUsageFromMessage(selectionLabel.split("/")[0]!, tier, modelMessage); }
        catch (error) {
          this.bus.publish("chat.accounting_error", { mateId, reason: this.scrubber.scrubText(String(error)) });
        }
        try {
          if (this.dreaming.recordMateTurn(mateId, this.dreamEveryNTurns)) this.scheduleMateDream(mateId);
        } catch (error) { this.reportDreamError(error); }
        if (answerId !== undefined) seen.add(answerId);
        stream = new ChatTurnStream(watch.value);
        activity = new ChatTurnActivity(watch.value.entries.at(-1)?.id, t => this.scrubber.scrubText(t));
        startedAt = Date.now();
        liveTools.clear();
        return msg;
      };
      const result = await finish(first, wake ? requestId : undefined);
      this.updateDelivery(mateId, requestId);
      acknowledge(requestId);
      for (let next; (next = inbox.next());) {
        const submission = await next.handle.catch(() => undefined);
        if (!submission) continue;
        const settled = await waitForMateInput(submission);
        if (this.stopped) throw new Error("Mate turn checkpointed for restart");
        if (settled.status === "unanswered" && settled.reason === "aborted") {
          this.updateDelivery(mateId, next.id, "withdrawn");
          continue;
        }
        this.updateDelivery(mateId, next.id);
        if (settled.status !== "done" || settled.type !== "input" || !seen.has(settled.answer)) await finish(settled);
        acknowledge(next.id);
      }
      this.captainInboxes.delete(mateId);
      if (pendingCompactReason && !this.stopped) {
        await this.performMateCompaction(mateId, pendingCompactReason, conv).catch(error => {
          this.bus.publish("mate.compaction_error", { mateId, reason: this.scrubber.scrubText(String(error)) });
        });
      }
      return result;
    } catch (error) {
      if (this.stopped) throw error;
      const tools = [...liveTools.values()].map((t) => t.status === "running" ? { ...t, status: "error" as const } : t);
      const diagnostic = `Mate reply not delivered: ${this.scrubber.scrubText(String(error))}`;
      const turnContent = activity.blocks(tools, { text: diagnostic });
      const hasVisual = turnContent?.some(b => b.type === "visual");
      this.appendChatMessage(mateId, { id: `m-${crypto.randomUUID()}`, mateId, role: hasVisual ? "assistant" : "system", text: hasVisual ? turnTranscript(turnContent) : diagnostic, ts: Date.now(), turnContent, tools });
      throw error;
    } finally {
      this.captainInboxes.delete(mateId); // Close admission before asynchronous watcher teardown.
      this.visualSink.delete(convKey);
      detachActivity?.();
      this.activeTurnTools.delete(convKey);
      await watch.stop().catch(() => {});
      this.setLiveStream({ mateId, busy: false, partialText: "", partialThinking: "", thinkingActive: false, activeTools: [], model: selectionLabel });
    }
  }

  private scheduleMateDream(mateId: string): void {
    if (this.stopped || this.mateDreamInFlight.has(mateId)) return;
    this.mateDreamInFlight.add(mateId);
    this.dreaming.resetMateCounters(mateId);
    const scope = mateId === "firstmate" ? "global" : mateId;
    const excerpt = this.dreaming.buildRolloutExcerpt(mateId, this.getChatHistory(mateId).slice(-24));
    void Promise.all([
      excerpt.trim() ? this.dreaming.synthesizeRollout(scope, excerpt) : Promise.resolve(),
      this.dreaming.clusterInitiatives(mateId),
    ])
      .then(() => {
        const convId = this.mateConversations.get(mateId);
        if (convId !== undefined) this.dreaming.refreshFrozenSummary(String(convId), scope);
      })
      .catch((error) => this.reportDreamError(error))
      .finally(() => this.mateDreamInFlight.delete(mateId));
  }

  private async performMateCompaction(mateId: string, reason: "manual" | "tokens" | "cache_cold", existingConv?: Conversation) {
    const scope = mateId === "firstmate" ? "global" : mateId;
    const folded = this.optchat.fold(mateId);
    const convId = existingConv?.id ?? this.mateConversations.get(mateId);
    const conv = existingConv ?? (convId !== undefined ? await this.harness.conversation(convId, BACKGROUND_CONTEXT) : undefined);
    if (conv) {
      this.dreaming.refreshFrozenSummary(String(conv.id), scope);
      this.bindMate(mateId, String(conv.id));
      try {
        await conv.compact("Preserve open cards, captain preferences, and concrete facts.", BACKGROUND_CONTEXT);
      } catch {}
    }
    this.mateContext.set(mateId, { tokens: 0, lastTurnAt: Date.now() });
    this.bus.publish("mate.compacted", { mateId, reason, foldedCount: folded.foldedCount, totalRecords: folded.totalRecords });
    return folded;
  }

  compactMate(mateId: string): Promise<ChatMessage> {
    return this.mateTurns.run(mateId, async () => {
      const folded = await this.performMateCompaction(mateId, "manual");
      this.scheduleMateDream(mateId);
      return this.appendChatMessage(mateId, { id: `m-${Date.now().toString(36)}-sys`, mateId, role: "system", text: `Folded ${folded.foldedCount}/${folded.totalRecords} messages into archive and refreshed memory.`, ts: Date.now() });
    });
  }

  async dreamMate(mateId: string): Promise<ChatMessage> {
    const scope = mateId === "firstmate" ? "global" : mateId;
    this.dreaming.resetMateCounters(mateId);
    const recent = this.dreaming.buildRolloutExcerpt(mateId, this.getChatHistory(mateId).slice(-30));
    const [res, clustered] = await Promise.all([this.dreaming.synthesizeRollout(scope, recent), this.dreaming.clusterInitiatives(mateId)]);
    const convId = this.mateConversations.get(mateId);
    if (convId !== undefined) this.dreaming.refreshFrozenSummary(String(convId), scope);
    const note = clustered.created || clustered.assigned ? ` Grouped ${clustered.assigned} card(s) across ${clustered.initiatives.length} initiative(s).` : "";
    return this.appendChatMessage(mateId, { id: `m-${Date.now().toString(36)}-sys`, mateId, role: "system", text: `Memory updated (${scope}): ${res.changesSummary}${note}`, ts: Date.now() });
  }

  async runProactiveDreamer(kind: "heartbeat" | "daily" = "heartbeat") {
    if (kind === "heartbeat") await this.dreaming.clusterInitiatives();
    const recentText = this.getChatHistory("firstmate").slice(-25).map((m) => `[${new Date(m.ts).toISOString()}] ${m.role}: ${m.text}`).join("\n");
    const sel = await this.router.resolve("dreaming");
    if (!sel) return this.dreaming.runProactiveDreamer(kind, recentText);

    const startedAt = new Date();
    const conv = await this.harness.createConversation({
      ownership: { kind: "ownerless" },
      agent: { model: { provider: sel.provider, modelId: sel.modelId }, thinkingLevel: sel.thinkingLevel, cwd: homedir(), maxTurns: 15, extensions: this.workerExtensions, tools: { remove: this.dreamerRemovedTools } },
    }, BACKGROUND_CONTEXT);
    const convKey = String(conv.id);
    const alerts: string[] = [];
    this.dreamerAlerts.set(convKey, alerts);
    this.mintAxiToken({ role: "dreamer", convId: convKey });
    this.conversationMeta.set(convKey, {
      role: "dreamer", mateId: "firstmate", parentId: "firstmate",
      charter: "",
      memorySummary: "",
    });
    try {
      const brief = this.dreaming.buildProactiveContext(kind, recentText);
      const settled = await (await conv.submit({ type: "input", content: brief }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
      let checkpointMd = "";
      if (settled.status === "done" && settled.type === "input") {
        const answer = await conv.commit((tx) => tx.entry(AssistantEntry, settled.answer), BACKGROUND_CONTEXT);
        const firstMsg = answer?.model?.[0];
        checkpointMd = extractBlocks(firstMsg?.content, "text");
        this.recordUsageFromMessage(sel.provider, sel.tier, firstMsg as never);
      }
      const wakeSummary = alerts[0] ?? "";
      return await this.dreaming.saveProactiveCheckpoint(kind, checkpointMd, Boolean(wakeSummary), wakeSummary, startedAt);
    } finally {
      this.revokeConvAxiToken(convKey);
      this.dreamerAlerts.delete(convKey);
      this.conversationMeta.delete(convKey);
    }
  }

  async runNightlyDreaming(): Promise<void> {
    await this.dreaming.clusterInitiatives();
    const cfg = this.configStore.get();
    const scopes: Array<{ readonly mateId: string; readonly scope: string }> = [
      { mateId: "firstmate", scope: "global" },
      ...cfg.lanes.map((l) => ({ mateId: l.id, scope: l.id })),
    ];
    for (const { mateId, scope } of scopes) {
      const history = this.getChatHistory(mateId);
      const lastMsgAt = history.at(-1)?.ts ?? 0;
      const snap = this.dreaming.readScope(scope);
      if (lastMsgAt > snap.updatedAt) {
        const recent = history.slice(-40).map((m) => `${m.role}: ${m.text}`).join("\n");
        await this.dreaming.synthesizeRollout(scope, recent).catch(error => this.reportDreamError(error));
        const convId = this.mateConversations.get(mateId);
        if (convId !== undefined) this.dreaming.refreshFrozenSummary(String(convId), scope);
      }
    }
    await this.runProactiveDreamer("daily").catch(error => this.reportDreamError(error));
    this.dreaming.markNightlyComplete();
  }

  async dispatchCard(input: { readonly rigor?: Card["rigor"]; readonly mate: string; readonly title?: string; readonly body: string; readonly project?: string | null; readonly initiativeId?: string | null; readonly branchFrom?: string | null; readonly needs?: readonly string[]; readonly createdBy?: string }): Promise<Card> {
    const titled = input.title?.trim() ? { title: input.title.trim(), searchDescription: input.body.replaceAll(/\s+/gu, " ").trim().slice(0, 100) } : await generateCardTitle(this.router, input.body);
    const card = this.cards.create({
      rigor: input.rigor, mate: input.mate, title: titled.title, searchDescription: titled.searchDescription, body: this.scrubber.scrubText(input.body),
      project: input.project ?? null, host: null, initiativeId: input.initiativeId ?? null,
      branchFrom: input.branchFrom ?? null, needs: input.needs ?? [], createdBy: input.createdBy ?? input.mate,
    });
    const repo = card.project && this.configStore.getRepo(card.project);
    return repo && card.state === "queued" ? await this.placeWorker(card, repo) ?? this.cards.get(card.id)! : card;
  }

  private async handleToolDispatch(convId: string, args: { readonly rigor?: Card["rigor"];  readonly title?: string; readonly body: string; readonly project?: string; readonly mate?: string; readonly branchFrom?: string; readonly needs?: readonly string[] }, fallbackMateId: string): Promise<ActionReply> {
    const meta = this.conversationMeta.get(convId);
    const mateId = meta?.mateId ?? fallbackMateId;
    const targetMate = args.mate ?? mateId;
    if (args.project) {
      if (!this.configStore.getRepo(args.project)) return { status: "failed", message: `Unknown project '${args.project}'. Configured projects: ${this.configStore.get().repos.map((r) => r.id).join(", ") || "(none)"}. Use fleet_setup(action="add_repo", source=...) first.` };
      const lane = this.configStore.get().lanes.find((l) => l.id === targetMate);
      if (lane?.allowedRepos.length && !lane.allowedRepos.includes(args.project)) return { status: "failed", message: `Blocked: lane '${targetMate}' is not allowed to dispatch to project '${args.project}'.` };
    }
    const card = await this.dispatchCard({ rigor: args.rigor, mate: targetMate, title: args.title, body: args.body, project: args.project ?? null, branchFrom: args.branchFrom ?? null, needs: args.needs ?? [], createdBy: mateId });
    this.touchMateCard(mateId, card);
    const title = this.scrubber.scrubText(card.title);
    return { status: "dispatched", card: card.id, title, host: card.host, rigor: card.rigor ?? (card.project ? this.configStore.getRepo(card.project)?.rigor : undefined) ?? "standard", message: `Created card ${card.id} (${card.state}, holder=${card.holder}, title="${title}"${card.host ? `, machine=${card.host}` : ""}).` };
  }

  private async handleToolEmitCard(convId: string, args: { readonly cardId?: string; readonly project?: string; readonly initiativeId?: string; readonly title: string; readonly summary: string; readonly recommendation?: string; readonly consequences?: string; readonly actions?: readonly CardAction[]; readonly spec?: GenerativeUiSpec; readonly html?: string; readonly forceAsk?: boolean; readonly pendingChange?: PendingRepoChange; readonly reviewFindingId?: string }, mateId: string): Promise<ActionReply> {
    const meta = this.conversationMeta.get(convId);
    const targetCardId = args.pendingChange ? undefined : (args.cardId ?? meta?.cardId);
    const holder = args.pendingChange && mateId !== "firstmate" ? mateId : "captain";
    if (holder === "captain" && mateId !== "firstmate") return { status: "failed", message: "Only First Mate emits to the captain. Use fleet escalate <card>." };
    const draft = targetCardId ? this.cards.get(targetCardId) : null;
    const reviewHead = draft?.verify?.verdict?.head;
    const choices = args.actions ?? (draft?.state === "held" && draft.holder === mateId ? draft.cardUi?.actions : undefined);

    if (holder === "captain" && !args.pendingChange && !args.forceAsk) {
      const prior = this.cards.listPriorCaptainDecisions(targetCardId);
      const match = await this.decisions.screenRepeatDecision({ title: args.title, summary: args.summary, actions: choices?.map((a) => a.label) ?? [] }, prior);
      if (match) {
        this.bus.publish("decision.repeat_bounced", { cardId: targetCardId, priorCardId: match.cardId });
        return { status: "failed", message: `Bounced by repeat-decision gate: captain already decided this in ${match.cardId} ("${match.decision}"). Apply that prior decision, or re-emit with --force-ask if facts materially changed.` };
      }
    }
    if (targetCardId && this.mergeGates.has(targetCardId)) return { status: "failed", message: `Merge gate in progress for ${targetCardId}.` };

    const existing = targetCardId ? this.cards.get(targetCardId) : null;
    if (targetCardId && !existing) return { status: "failed", message: `Card ${targetCardId} not found.` };
    if (existing?.state === "done" || existing?.state === "canceled") return { status: "failed", message: `Card ${existing.id} is already closed.` };
    if (args.project !== undefined && !this.configStore.getRepo(args.project)) return { status: "failed", message: `Unknown project '${args.project}'.` };
    if (args.project && existing?.project && existing.project !== args.project) return { status: "failed", message: `Card ${existing.id} already belongs to project '${existing.project}'.` };
    if (args.initiativeId !== undefined && (existing || this.cards.getInitiative(args.initiativeId)?.mate !== mateId)) {
      return { status: "failed", message: existing ? "Use fleet initiative to change an existing card's initiative." : `Initiative ${args.initiativeId} not found for ${mateId}.` };
    }
    if (targetCardId && (!existing || (holder === "captain" && (existing.state !== "held" || (existing.holder !== mateId && existing.holder !== "captain"))))) return { status: "failed", message: "The card must be escalated to First Mate before emitting." };
    const findingId = args.reviewFindingId;
    let reviewQuestion: CardUiPayload["reviewQuestion"];
    if (findingId !== undefined || existing?.verify?.awaitingReviewAnswers) {
      if (!findingId || !args.cardId || !existing?.verify?.awaitingReviewAnswers || existing.state !== "held" || existing.holder !== mateId || !reviewHead || existing.verify.verdict?.head !== reviewHead || !pendingReviewFindings(this.cards, existing).some((f) => f.id === findingId)) {
        return { status: "failed", message: "Use --card and --review-finding for one pending review question held by your lane." };
      }
      const actions = args.actions ?? [];
      if (!args.recommendation?.trim() || actions.length < 2 || actions.length > 3 || actions.filter((a) => a.isDefault).length !== 1 || new Set(actions.map((a) => a.id)).size !== actions.length || actions.filter((a) => a.effect === "decline").length !== 1 || actions.some((a) => !a.id.trim() || !a.label.trim() || (a.effect !== "reply" && a.effect !== "decline") || (a.declines && a.effect !== "decline"))) {
        return { status: "failed", message: "A review question needs a recommendation and 2–3 distinct choices, with one default, one as-built option (effect: decline), and all other options using effect: reply." };
      }
      reviewQuestion = { head: reviewHead, findingId };
    }
    const existingRepo = existing?.project ? this.configStore.getRepo(existing.project) : undefined;
    const cardUi = {
      summary: this.scrubber.scrubText(args.summary), recommendation: args.recommendation ? this.scrubber.scrubText(args.recommendation) : undefined,
      consequences: args.consequences ? this.scrubber.scrubText(args.consequences) : undefined, spec: args.spec, html: args.html,
      actions: [...(choices ?? [])], uiState: {}, pendingChange: args.pendingChange ?? existing?.cardUi?.pendingChange, reviewQuestion,
      mergeApprovalHead: existing && choices?.some(isMergeApproval) ? pendingMergeHead(existing, existingRepo) : undefined,
    };
    const text = `${args.title}\n${args.summary}`;
    const related = referencedCards(text).filter(id => id !== targetCardId).flatMap(id => this.cards.get(id) ?? []);
    const initiatives = this.cards.listInitiatives(mateId);
    const linkedInitiatives = new Set(related.map(c => c.initiativeId).filter(Boolean));
    const initiativeId = args.initiativeId ?? (existing ? existing.initiativeId :
      (mentionedInitiative(text, initiatives) ?? (linkedInitiatives.size === 1 ? [...linkedInitiatives][0] : null)));
    const initiative = initiatives.find(i => i.id === initiativeId);
    const project = args.project ?? existing?.project ?? decisionProject({
      text, projects: this.configStore.get().repos, related, initiative,
      parent: existing?.branchFrom ? this.cards.get(existing.branchFrom) : null,
      initiativeCards: initiative ? this.cards.list({ mate: mateId, initiativeId: initiative.id }) : [],
      recent: (this.recentMateCards.get(mateId) ?? []).flatMap(id => this.cards.get(id) ?? []),
    });
    let card: Card;
    if (existing) {
      if (project && !existing.project) this.cards.assignCardProject(existing.id, project);
      this.cards.hold(existing.id, holder, { cardUi, reason: args.summary, by: mateId });
      card = this.cards.updateTitle(existing.id, args.title.slice(0, 36), args.summary.slice(0, 100))!;
      this.touchMateCard(mateId, card);
    } else {
      card = this.cards.create({
        mate: mateId, title: args.title.slice(0, 36), searchDescription: args.summary.slice(0, 100), body: cardUi.summary,
        state: "held", holder, cardUi, createdBy: mateId, project, kindSource: "mate:emit",
        initiativeId: initiative?.id, initiativeSource: args.initiativeId ? "manual" : "auto",
      });
    }
    if (meta?.role === "mate" && cardUi.summary.trim()) this.appendChatMessage(mateId, { id: `m-${Date.now().toString(36)}-dcard`, mateId, role: "assistant", text: cardUi.summary, ts: Date.now(), cardId: card.id });
    const title = this.scrubber.scrubText(args.title);
    return { status: "surfaced", card: card.id, title, holder: card.holder, message: `Card ${card.id} surfaced to ${card.holder} ("${title}").` };
  }

  async handleMergeRequest(convId: string, cardId: string): Promise<string> {
    const req = this.conversationMeta.get(convId);
    return (await this.runMergeGate(cardId, { initiatedBy: req?.role === "mate" ? req.mateId : undefined })).message;
  }

  private resumeMergeGates(): Set<string> {
    const pending = this.cards.gateCheckpoints<GateCheckpoint>("merge");
    for (const [id, cp] of pending) {
      const c = this.cards.get(id);
      const question = c && legacyReviewDecision(this.cards, c);
      if (c?.epoch !== cp.epoch || c.state !== cp.state || c.holder !== cp.holder || c.verify?.awaitingReviewAnswers || (question?.holder === "captain" && question.state === "held")) {
        pending.delete(id);
        this.cards.checkpointGate(id, "merge", null);
      }
    }
    const owners = new Set(pending.keys());
    // Queue-owned delta reviews resume in drainQueue, not runMergeGate.
    for (const item of this.cards.mergeQueue.list()) {
      if (item.kind === "card" && this.cards.get(item.id)?.holder === "merge-queue" && this.pendingDeltaHead(item)) owners.add(item.id);
    }
    restoreReviewTools(this.cards, this.reviewTools, owners);
    for (const [id, cp] of pending) {
      if (cp.settlingWorker) {
        const card = this.cards.get(id)!;
        this.trackWorkerRun(card, (async () => {
          if (card.conversationId) {
            const conv = await this.harness.conversation(Number(card.conversationId) as ConversationId, BACKGROUND_CONTEXT);
            await conv?.abort(BACKGROUND_CONTEXT, { background: true });
          }
          await this.checkpointWorkerFiles(card);
        })());
        continue;
      }
      void this.runMergeGate(id, cp.options, true).catch(err => {
        const c = this.cards.get(id);
        if (!this.stopped && c?.epoch === cp.epoch && c.state === cp.state && c.holder === cp.holder) this.cards.hold(id, c.mate, { by: "system:verify", reason: this.scrubber.scrubText(String(err)) });
      });
    }
    return owners;
  }

  private async runMergeGate(cardId: string, opts: GateOptions = {}, recovering = false): Promise<ActionReply> {
    const card = this.cards.get(cardId);
    if (card?.state === "done") {
      return { status: card.verify?.status === "merged" ? "merged" : "ok", message: `Card ${cardId} already ${card.verify?.status === "merged" ? "landed" : "closed"} (no-op).` };
    }
    if (card?.holder === "merge-queue") return { status:"pending",message:"Waiting in merge queue." };
    if (card?.state === "queued" && card.holder === "worker") return { status: "pending", message: `Builder work queued for ${cardId}; the merge gate will retry after verification.` };
    if (card?.state === "running" || this.activeWorkers.has(cardId)) return { status: "failed", message: `Merge deferred: worker still running on ${cardId}.` };
    if (card?.wait?.workerReportId && card.wait.until > Date.now()) return { status: "pending", message: `Merge deferred: ${cardId} is waiting until ${new Date(card.wait.until).toISOString()}.` };
    if (card?.state === "held" && card.holder === "captain") {
      return { status: "pending", message: pendingMergeHead(card, card.project ? this.configStore.getRepo(card.project) : undefined) && card.cardUi?.actions.some(isMergeApproval) ? `Use the pending merge choice on ${cardId}; no additional approval needed.` : `Merge deferred: resolve the existing captain decision on ${cardId} first, then retry.` };
    }
    if (card?.state === "held" && card.verify?.awaitingReviewAnswers) return { status: "pending", message: `Waiting for ${card.holder} to handle review questions on ${card.id}.` };
    if (card?.state === "held" && card.holder !== card.mate) return { status: "pending", message: `Merge deferred: resolve the escalated hold with ${card.holder} first.` };
    const question = card && legacyReviewDecision(this.cards, card);
    if (question?.state === "held" && question.holder === "captain") return { status: "pending", message: `Waiting on captain review decision ${question.id}.` };
    if (this.mergeGates.has(cardId)) return { status: "pending", message: `Merge gate already in progress for ${cardId}.` };
    if (!card) return { status: "failed", message: `Unknown card ${cardId}.` };
    this.cards.checkpointGate(cardId, "merge", { epoch: card.epoch, state: card.state, holder: card.holder, options: opts });
    if (this.stopped) return parkedGate;
    const run = this.verifyAndLand(cardId, opts, recovering).then(result => {
      if (!this.stopped && result.status === "failed" && card.project) this.cards.mergeQueue.remove(card.project,cardId);
      return result;
    }).finally(() => {
      if (!this.stopped) {
        this.cards.checkpointGate(cardId, "merge", null);
        // A recovered gate can exit before invoking review (e.g. a dirty tree).
        if (recovering) {
          const cp = this.cards.gateCheckpoint<{ conversation: string }>(cardId, "review");
          if (cp) {
            this.reviewTools.assignments.delete(cp.conversation);
            this.cards.checkpointGate(cardId, "review", null);
          }
        }
      }
      this.mergeGates.delete(cardId);
    });
    this.mergeGates.set(cardId, run);
    return run;
  }

  private async verifyAndLand(cardId: string, opts: GateOptions, recovering: boolean, expectedHead?: string): Promise<ActionReply> {
    const card = this.cards.get(cardId);
    if (!card || card.state === "done" || card.state === "canceled" || !card.project || !card.worktreePath || !card.branchName) return { status: "failed", message: `Card ${cardId} does not have an active repo worktree to merge.` };
    const repo = this.configStore.getRepo(card.project);
    if (!repo) return { status: "failed", message: `Repo '${card.project}' not found.` };
    const host = this.configStore.getHost(card.host ?? repo.cloneHostId ?? repo.hostId);

    // Older gates parked remote drift as a declared wait. Retiring it while
    // retrying the gate is not an actionable change for the mate.
    this.cards.discardWait(card.id, `upstream ${repo.baseBranch} moved; rebase pending`);
    const rigor = card.rigor ?? repo.rigor;
    // Git and the board do not share a transaction. Reconcile a committed ff-only
    // landing before attempting to verify what would now be an empty diff.
    if (repo.delivery !== "pr" && !card.verify?.pull && recovering && (card.verify?.status === "landing" || card.verify?.status === "merged") && card.verify.verifiedHead) {
      const head = card.verify.verifiedHead;
      const change = await readReviewChange(card.worktreePath, repo.baseBranch, host);
      if (change.head === head && change.base === head) {
        const message = `Confirmed verified ${head} landed on ${repo.baseBranch}.`;
        this.cards.updateExecution(cardId, { verify: { ...card.verify, status: "merged", landingMessage: message, updatedAt: Date.now() } });
        const closed = this.cards.closeCard(cardId, message, "system:landing");
        if (closed) this.cleanupCardWorktreeIfPresent(closed.card);
        return { status: "merged", branch: repo.baseBranch, message };
      }
    }

    const queue = this.cards.mergeQueue;
    const yieldSlot = () => queue.yieldBuilder(repo.id, card.id);
    const entries = this.cards.listEntries(card.id);
    const report = latestWorkerReport(entries, card.epoch)?.report;
    const lastRebase = entries.findLast((e) => e.by === LANDING_REBASE);
    const delta = entries.findLast(e => e.by === "system:landing-delta")?.meta;
    let deltaRange = typeof delta?.head === "string" && typeof delta.previous === "string" && typeof delta.base === "string"
      ? { candidate: delta.head, head: delta.previous, base: delta.base } : undefined;
    const deltaTarget = expectedHead && expectedHead === deltaRange?.candidate ? delta?.target : undefined;
    const rebaseTarget = deltaTarget ?? lastRebase?.meta?.rebaseTarget;

    if (this.stopped) return parkedGate;
    if (!this.cards.mergeQueue.list(repo.id).some(item => item.id === cardId)) {
      try { await this.observeUpstream(repo); }
      catch {
        if (this.stopped) return parkedGate;
        const live = this.cards.get(card.id);
        if (live?.epoch === card.epoch && live.state === card.state && live.holder === card.holder) {
          this.cards.hold(card.id, card.mate, { by: "system:landing", reason: "Cannot confirm origin base.", initiatedBy: opts.initiatedBy });
        }
        return { status: "failed", message: "Cannot confirm origin base." };
      }
    }
    const priorPull = card.verify?.pull;
    if (priorPull?.state === "open" && report?.status === "done" && report.commit && report.commit !== priorPull.head) {
      const actual = await runOnHost(host, "git rev-parse --verify HEAD", { cwd: card.worktreePath });
      if (actual.ok && actual.stdout.trim() === report.commit) {
        try {
          const published = await this.publishPull(repo, card, card.branchName, report.commit);
          const live = this.cards.get(cardId);
          if (this.stopped || live?.epoch !== card.epoch || live.state !== card.state || live.holder !== card.holder) return parkedGate;
          this.cards.updateExecution(cardId, { verify: { status: "running", reviewRounds: 0, pull: published, updatedAt: Date.now() } });
          if (published.state === "closed") return this.holdPull(card, "GitHub PR closed without merging.");
        } catch (error) {
          return this.holdPull(card, String(error));
        }
      }
    }
    const ver = await runInternalVerification({
      card, repo: this.configStore.executionRepo(repo, host.id), host, report, deltaHead: deltaRange?.candidate, expectedHead, worktreePath: card.worktreePath,
      rebaseTarget: typeof rebaseTarget === "string" ? rebaseTarget : undefined,
      hostEvidence: (head) => {
        const entries = this.cards.listEntries(card.id);
        return { liveProof: liveHostEvidence(entries, head)?.entry.text, ...hostCheckGate(entries, head) };
      },
      onMateRebase: range => {
        deltaRange = range;
        const by = `mate:${card.mate}`;
        if (!entries.some(e => e.by === by && e.kind === "verify" && e.meta?.rebasedFrom === range.head && e.meta.head === range.candidate)) {
          this.cards.addEntry(card.id, { by, kind: "verify", text: `Mate rebased ${range.head} to ${range.candidate}; reviewing delta with passing host checks.`, meta: { rebasedFrom: range.head, head: range.candidate, previousBase: range.base } });
        }
      },
      onCandidate: (change) => {
        const previous = lastRebase?.meta?.candidateFingerprint;
        if (typeof previous === "string" && previous !== change.fingerprint) yieldSlot();
      },
      review: async (change) => {
        const review = () => runReviewRound({ extraProtected: host.sshTarget ? [] : [join(this.configStore.fleetHome, "secrets"), expandHome(this.configStore.get().piAuthPath)], extensions: this.reviewExtensions, removedTools: this.dreamerRemovedTools, attachmentsDir: this.configStore.attachmentsDir, stopped: () => this.stopped, cards: this.cards, harness: this.harness, router: this.router, tools: this.reviewTools, builder: card, change, host, delta: change.head === deltaRange?.candidate ? deltaRange : undefined, fresh: repo.review_reviewer_per_round === "fresh", maxRounds: repo.maxReviewRounds, scrub: (s) => this.scrubber.scrubText(s), evidenceDir: this.configStore.evidenceDir });
        const round = await review();
        // Read already-attached host proof before asking the worker for another run.
        return change.head !== deltaRange?.candidate && !this.stopped && round.verdict.code === "clear" && !round.proofAccepted && liveHostEvidence(this.cards.listEntries(card.id), change.head) ? review() : round;
      },
      decisions: this.decisions, scrubber: this.scrubber,
    });
    if (this.stopped) return parkedGate;
    const cur = this.cards.get(cardId);
    if (!cur || cur.state !== card.state || cur.holder !== card.holder || cur.epoch !== card.epoch) return { status: "failed", message: `Merge interrupted: ${cardId} changed during verification.` };
    if (repo.delivery !== "pr" && !card.verify?.pull && process.platform === "linux" && !host.sshTarget && ver.verify.verifiedHead && (ver.readyToMerge || ver.needsCaptainMerge)) {
      try { await publishPrivateBranch(this.configStore.executionRepo(repo, host.id).path, card.worktreePath, card.branchName, ver.verify.verifiedHead); }
      catch (error) {
        this.cards.hold(card.id, card.mate, { by: "system:verify", reason: String(error) });
        return { status: "failed", message: String(error) };
      }
    }
    const verify = { ...ver.verify, fingerprint: ver.fingerprint, pull: cur.verify?.pull };
    this.cards.updateExecution(card.id, { verify });

    if (ver.failedHostCheck) {
      const { head, command } = ver.failedHostCheck;
      const failed = entries.findLast(e => e.kind === "evidence" && e.by === "system:host-check" && e.meta?.head === head && e.meta.command === command && e.meta.result === "fail");
      if (failed) {
        yieldSlot();
        this.cards.enqueueSystemWake("firstmate", "host-check.failed", `${card.id}: ${failed.text}`, { cardId });
        this.cards.queue(cardId, { holder: "worker", resetAttempts: true });
        return { status: "pending", message: `Host check failed; returned ${cardId} to the builder.` };
      }
    }
    if (ver.needsHostChecks) {
      yieldSlot();
      const { head, commands } = ver.needsHostChecks;
      for (const command of commands) {
        const rule = repo.hostChecks?.find(check => check.command === command);
        if (!rule) continue;
        const enabled = this.configStore.get().hosts.filter(h => h.enabled);
        const machine = rule.machine ? enabled.find(h => h.id === rule.machine) : enabled.find(h => h.id === card.host) ?? enabled.find(h => h.id === host.id) ?? enabled[0];
        if (!machine) continue;
        const current = () => {
          const live = this.cards.get(cardId);
          return !this.stopped && live?.epoch === card.epoch && live.state === card.state && live.holder === card.holder;
        };
        const eligible = () => current() && this.configStore.get().hosts.some(h => h.id === machine.id && h.enabled) && !!this.configStore.getRepo(repo.id)?.hostChecks?.some(c => c.command === command && c.machine === rule.machine && c.timeoutMinutes === rule.timeoutMinutes);
        await runProjectCheck({ cards: this.cards, cardId, repo: this.configStore.executionRepo(repo, machine.id), host: machine, sourceHost: host, worktree: card.worktreePath, head, rule, env: this.secretStore.getEnvForRepo(repo.id), evidenceDir: this.configStore.evidenceDir, scrub: s => this.scrubber.scrubText(s), current: eligible });
        if (!current()) return parkedGate;
        return this.verifyAndLand(cardId, opts, recovering, expectedHead);
      }
      this.cards.hold(card.id, card.mate, { by: "system:verify", reason: ver.reason, initiatedBy: opts.initiatedBy });
      return { status: "pending", message: ver.reason };
    }
    if (ver.needsProof) {
      yieldSlot();
      const head = ver.needsProof;
      if (!this.cards.listEntries(card.id).some((e) => e.by === "system:review-fix" && e.meta?.["proofHead"] === head)) {
        this.cards.addEntry(card.id, { by: "system:review-fix", kind: "status", text: `Code review passed. Exercise the change live once at ${head}. Use fleet-worker report --status done --summary "Live proof complete" --commit ${head} --evidence "<what you ran, expected, and observed>". Do not change the commit. If blocked, report blocked so your mate can attach host proof.`, meta: { proofHead: head } });
        this.cards.queue(card.id, { holder: "worker", resetAttempts: true });
        return { status: "pending", message: ver.reason };
      } else {
        this.cards.updateExecution(card.id, { verify: { ...verify, status: "failed", updatedAt: Date.now() } });
        this.cards.hold(card.id, card.mate, { by: "system:review", reason: `Live proof missing for ${head}.` });
      }
      return { status: "failed", message: ver.reason };
    }
    if ((repo.delivery === "pr" || card.verify?.pull) && (ver.readyToMerge || ver.needsCaptainMerge)) {
      const head = ver.verify.verifiedHead;
      try {
        if (!head || ver.verify.verdict?.head !== head || ver.verify.verdict.code !== "clear" || (rigor === "careful" && !ver.verify.proofAccepted && head !== deltaRange?.candidate)) throw Error("No clear review covers the PR head.");
        const published = await this.publishPull(repo, cur, card.branchName, head);
        const live = this.cards.get(card.id);
        if (live?.state !== card.state || live.epoch !== card.epoch || live.holder !== card.holder) return { status: "failed", message: "Card changed while publishing its PR." };
        this.cards.updateExecution(card.id, { prUrl: published.url, verify: { ...verify, pull: published } });
        if (published.state === "closed") return this.holdPull(card, "GitHub PR closed without merging.");
      } catch (error) {
        return this.holdPull(card, String(error));
      }
    }
    if (!ver.readyToMerge && !ver.needsCaptainMerge) {
      if (routeFindings(this.cards, card, verify)) {
        yieldSlot();
        return { status: "pending", message: `Review findings routed for ${card.id}.` };
      }
      holdVerificationFailure(this.cards, card, verify, ver.reason, opts?.initiatedBy);
      return { status: "failed", message: `Verification failed for ${card.id}: ${ver.reason}` };
    }

    const verifiedHead = verify.verifiedHead;
    if (!verifiedHead || (rigor === "careful" && (ver.verify.verdict?.head !== verifiedHead || ver.verify.verdict.code !== "clear" || (!ver.verify.proofAccepted && verifiedHead !== deltaRange?.candidate)))) {
      this.cards.hold(card.id, card.mate, { by: "system:review", reason: "No clear verdict covers the merge candidate." });
      return { status: "failed", message: "Merge held: missing clear verdict." };
    }
    if (ver.needsCaptainMerge) {
      yieldSlot();
      return this.requestMergeApproval(card, repo, verify, verifiedHead);
    }
    queue.admit({ project: repo.id, id: card.id, kind: "card", phase: "ready", head: verifiedHead, approval: null }, () => this.cards.parkForLanding(card.id));
    return this.drainQueue(repo, card.id);
  }

  private requestMergeApproval(card: Card, repo: RepoConfig, verify: VerifySummary, head: string): ActionReply {
    const entries = this.cards.listEntries(card.id);
    const report = latestWorkerReport(entries, card.epoch)?.report;
    const reportedChecks = !report?.commit || report.commit === head ? report?.checks : undefined;
    const checks = new Map(reportedChecks?.map(check => [check.command, check.result]));
    for (const [command, check] of hostCheckGate(entries, head).checks) checks.set(command, check.result);
    const verdict = verify.verdict;
    const review = verdict ? `Clear · ${verdict.risk} risk` : "Independent review not run · risk not assessed by a reviewer";
    const breaking = verify.breakingVerdict === "breaking" ? " Potential breaking change." : verify.breakingVerdict === "unclear" ? " Breaking-change risk is unclear." : "";
    const checkSummary = checks.size ? [...checks].map(([command, result]) => `${command}: ${result}`).join("; ") : "No check results reported";
    const summary = this.scrubber.scrubText(`Verification passed. ${repo.name} requires your approval to merge.${breaking}\nReview: ${review}\nChecks: ${checkSummary}.`);
    const message = `Card ${card.id} verified green; waiting on captain approval in the inbox.`;
    this.cards.hold(card.id, "captain", {
      cardUi: {
        summary, recommendation: `Merge ${card.branchName} into ${repo.baseBranch}.`, mergeApprovalHead: head,
        actions: [{ id: "merge", label: "Approve & merge", style: "primary", isDefault: true, declines: false, effect: "merge" }, { id: "not-now", label: "Not now", style: "secondary", isDefault: false, declines: false, effect: "reply" }],
        uiState: {},
      },
      reason: message, by: "system:verify",
    });
    return { status: "pending", message };
  }

  private observeUpstream(repo: RepoConfig): Promise<void> {
    const existing = this.upstreamScans.get(repo.id);
    if (existing) return existing;
    const scan = this.snapshotUpstream(repo).finally(() => this.upstreamScans.delete(repo.id));
    this.upstreamScans.set(repo.id, scan);
    return scan;
  }

  private async snapshotUpstream(repo: RepoConfig): Promise<void> {
    const host = this.configStore.getHost(repo.cloneHostId ?? repo.hostId);
    if (!host.enabled) return;
    const blocked = () => this.cards.mergeQueue.list(repo.id).some(i => i.kind === "upstream" && i.phase === "blocked");
    const { candidate: head, state } = await fetchOriginBase(repo, host).catch(error => {
      if (!blocked()) this.recordSync(repo, "STUCK: cannot confirm origin base");
      throw error;
    });
    if (this.stopped) return;
    if (!blocked()) this.recordSync(repo, state);
    if (!head) return;
    const id = "origin/" + repo.baseBranch + "@" + head;
    if (!this.cards.mergeQueue.list(repo.id).some(i => i.id === id)) this.cards.mergeQueue.admit({ project: repo.id, kind: "upstream", id, phase: "ready", head, approval: null });
  }

  manageQueue(project: string, id: string, action: string, mate?: string): boolean {
    const queue = this.cards.mergeQueue;
    const rows = queue.list(project);
    const index = rows.findIndex(row => row.id === id);
    const item = rows[index];
    const card = item?.kind === "card" ? this.cards.get(id) : null;
    // An older pending card can become ready while Git is landing a follower,
    // so the first displayed row is not necessarily the in-flight item.
    if (!item || this.landingProjects.has(project) || (mate && mate !== "firstmate" && card?.mate !== mate)) return false;
    const activeCount = rows.filter(row => row.phase !== "pending").length;

    if (action === "yield" && item.phase === "builder") return queue.yieldBuilder(project, id);
    if (action === "up" || action === "down" || action === "yield") {
      if (item.phase === "pending" || item.phase === "builder" || (action === "yield" && item.phase !== "ready")) return false;
      const to = action === "up" ? index - 1 : action === "down" ? index + 1 : activeCount - 1;
      if (to < 0 || to >= activeCount || (to === 0 && rows[0]?.phase === "builder")) return false;
      return queue.move(project, index, to);
    }
    if (action === "remove") {
      const withBuilder = item.phase === "builder" || item.phase === "pending";
      if (withBuilder && (card?.state === "running" || this.activeWorkers.has(id) || this.mergeGates.has(id))) return false;
      queue.remove(project, id, () => {
        if (card && (card.holder === "merge-queue" || (withBuilder && card.state === "queued"))) {
          this.cards.hold(id, card.mate, { by: "captain", reason: "Removed from merge queue." });
        }
      });
    } else if (action === "retry" && item.phase === "blocked") {
      queue.admit({ ...item, phase: "ready" });
    } else return false;
    return true;
  }

  private queueBuilderOutstanding(card: Card): boolean {
    return card.state !== "held" || this.activeWorkers.has(card.id) || this.mergeGates.has(card.id) ||
      !!card.verify?.awaitingReviewAnswers || !!card.cardUi?.actions.some(isMergeChoice);
  }

  private builderShouldYield(card: Card): boolean {
    if (card.verify?.awaitingReviewAnswers || card.cardUi?.actions.some(isMergeChoice)) return true;
    const entries = this.cards.listEntries(card.id, false);
    const rebase = entries.findLastIndex(e => e.by === LANDING_REBASE);
    const newWork = entries.slice(rebase + 1).some(e => e.by === "system:review-fix" || e.by === "captain" ||
      (e.by === card.mate && (e.kind === "reply" || e.kind === "answer" || e.kind === "escalation")));
    if (newWork) return true;
    // Start the clock at the rebase request, not at the last lease renewal.
    const note = entries[rebase];
    if (note && note.meta?.mechanical !== false) return Date.now() - note.createdAt >= LANDING_REBASE_TIMEOUT_MS;
    const since = note?.createdAt ?? card.runningSince;
    return since == null || Date.now() - since >= BUILDER_GRACE_MS;
  }

  private nextLanding(repo: RepoConfig, rows = this.cards.mergeQueue.list(repo.id)) {
    return (repo.delivery === "pr" && rows.find(r => r.kind === "upstream")) || rows.find(row => row.phase !== "pending");
  }

  private async drainQueue(repo: RepoConfig, requested?: string): Promise<ActionReply> {
    const pending = { status: "pending", message: "Waiting in merge queue." } as const;
    if (this.landingProjects.has(repo.id)) return pending;
    this.landingProjects.add(repo.id);
    try {
      const queue = this.cards.mergeQueue;
      let requestedResult: ActionReply | undefined;
      while (!this.stopped) {
        const rows = queue.list(repo.id);
        for (const row of rows) {
          if (row.phase !== "pending") continue;
          const card = this.cards.get(row.id);
          if (!card || !this.queueBuilderOutstanding(card)) queue.remove(repo.id, row.id);
        }
        const item = this.nextLanding(repo, rows);
        if (!item) break;
        if (item.kind === "upstream") {
          if (item.phase === "blocked") break;
          try {
            await applyUpstream(repo, this.configStore.getHost(repo.cloneHostId ?? repo.hostId), item.head);
          } catch (error) {
            const reason = this.scrubber.scrubText(`STUCK: ${repo.id} ${item.id}: ${error instanceof Error ? error.message : "Cannot integrate upstream."}`);
            queue.admit({ ...item, phase: "blocked" }, () => {
              this.cards.enqueueSystemWake("firstmate", "merge_queue.blocked", reason, { project: repo.id, reason }, false);
            });
            this.recordSync(repo, reason);
            break;
          }
          this.recordSync(repo, `integrated origin ${item.head}`);
          queue.remove(repo.id,item.id);
          continue;
        }
        const card = this.cards.get(item.id);
        if (!card || card.state === "done" || card.state === "canceled") { queue.remove(repo.id,item.id); continue; }
        if (item.phase === "builder") {
          if (!this.queueBuilderOutstanding(card)) {
            // A decline or manual hold took the card out of the pipeline.
            queue.remove(repo.id, item.id);
          } else if (this.builderShouldYield(card)) {
            queue.yieldBuilder(repo.id, item.id);
          } else break;
          continue;
        }
        if (card.holder !== "merge-queue") { queue.remove(repo.id,item.id); continue; }
        const result = await this.landApproved(repo, item, card);
        if (!this.stopped && result.status === "failed") queue.remove(repo.id, item.id);
        const prDelivery = repo.delivery === "pr" || Boolean(card.verify?.pull);
        if (requested === item.id) {
          if (!prDelivery) return result;
          requestedResult = result;
        }
        if (result.status === "pending" && prDelivery && queue.list(repo.id).some(row => row.id === item.id && row.phase === "ready")) break;
      }
      return requestedResult ?? pending;
    } finally { this.landingProjects.delete(repo.id); }
  }

  private pendingDeltaHead(item: MergeItem): string | undefined {
    const delta = this.cards.listEntries(item.id).findLast(e => e.by === "system:landing-delta")?.meta;
    return delta?.previous === item.head && typeof delta.head === "string" ? delta.head : undefined;
  }

  private async reverifyQueuedHead(repo: RepoConfig, item: MergeItem, expectedHead?: string): Promise<ActionReply> {
    const queue = this.cards.mergeQueue;
    const result = await this.verifyAndLand(item.id, {}, false, expectedHead);
    const next = queue.list(repo.id).find(row => row.id === item.id);
    const current = this.cards.get(item.id);
    if (this.stopped) return parkedGate;
    if (result.status === "pending" && next?.phase === "ready" && current?.holder === "merge-queue" && current.verify?.status === "passed" && current.verify.verifiedHead === next.head) {
      return queue.list(repo.id)[0]?.id === item.id ? this.landApproved(repo, next, current) : result;
    }
    queue.remove(repo.id, item.id);
    return result;
  }

  private async landApproved(repo: RepoConfig, item: MergeItem, card: Card): Promise<ActionReply> {
    const queue = this.cards.mergeQueue, host = this.configStore.getHost(repo.cloneHostId ?? repo.hostId);
    const owner = this.configStore.getHost(card.host ?? host.id);
    const replica = this.configStore.executionRepo(repo, owner.id);
    // The slot retains its old approved SHA until the rebased SHA passes the gate.
    const deltaHead = this.pendingDeltaHead(item);
    if (deltaHead) return this.reverifyQueuedHead(repo, item, deltaHead);
    let verify = card.verify;
    const verifiedHead = item.head;
    if (!verify || verify.verifiedHead !== verifiedHead || !card.branchName || !card.worktreePath) {
      this.cards.hold(card.id, card.mate, { by: "system:landing", reason: "Queued approval no longer matches the card." });
      return { status: "failed", message: "Invalid queued approval." };
    }
    const gate = hostCheckGate(this.cards.listEntries(card.id), verifiedHead);
    if (gate.failed || gate.missing.length) return this.reverifyQueuedHead(repo, item);
    if (item.approval && !verify.pendingRebase) {
      const candidate = await runOnHost(owner, 'git rev-parse --verify HEAD && git status --porcelain', { cwd: card.worktreePath });
      const current = this.cards.get(card.id);
      if (this.stopped) return parkedGate;
      if (current?.holder !== card.holder || current.epoch !== card.epoch || current.state !== card.state) return { status: "failed", message: "Card changed before landing." };
      if (item.approval !== verifiedHead || !candidate.ok || candidate.stdout.trim() !== verifiedHead) return this.reverifyQueuedHead(repo, item);
    }
    const prDelivery = repo.delivery === "pr" || Boolean(verify.pull);
    let rebaseKey = "";
    let landing: LandingOutcome;
    if (verify.pendingRebase) {
      landing = { status: "behind", message: verify.landingMessage ?? "Resuming mechanical rebase checks.", rebaseTarget: verify.pendingRebase.target };
    } else if (prDelivery) {
      if (verify.pull && verify.pull.head !== verifiedHead) {
        try {
          const published = await this.publishPull(repo, card, card.branchName, verifiedHead);
          const live = this.cards.get(card.id);
          if (live?.state !== card.state || live.epoch !== card.epoch || live.holder !== card.holder) return { status: "failed", message: "Card changed while publishing its PR." };
          verify = { ...verify, pull: published };
          this.cards.updateExecution(card.id, { verify });
        } catch (error) {
          return this.holdPull(card, String(error));
        }
      }
      const result = await this.advancePull(repo, { ...card, verify }, verifiedHead, item);
      if (result.status !== "rebase") return result;
      rebaseKey = result.key;
      verify = this.cards.get(card.id)?.verify ?? verify;
      const base = await fetchOriginBase(repo, host).catch(() => null);
      const live = this.cards.get(card.id);
      if (this.stopped) return parkedGate;
      if (live?.holder !== card.holder || live.state !== card.state || live.epoch !== card.epoch) return { status: "failed", message: "Card changed while fetching the PR base." };
      const target = base?.originHead;
      if (!target) return this.parkPull(item, card, rebaseKey, `${result.message} Cannot confirm origin base.${base ? ` ${base.state}` : ""}`);
      landing = { status: "behind", message: result.message, rebaseTarget: target };
    } else {
      this.cards.updateExecution(card.id, { verify: { ...verify, status: "landing", updatedAt: Date.now() } });
      if (owner.id !== host.id) await this.saveManagedBranch(card);
      landing = await landBranchOnBase({ repo, host, transferred: owner.id !== host.id, worktreePath: card.worktreePath, branchName: owner.id === host.id ? card.branchName : `fleet-managed/${card.id}`, verifiedHead, queued: true });
    }
    if (landing.status === "merged") {
      const current = this.configStore.getRepo(repo.id);
      const error = current?.publishToOrigin && current.path === repo.path && current.baseBranch === repo.baseBranch && current.hostId === repo.hostId
        ? await publishLandedBase(current, host) : null;
      if (error) {
        this.cards.updateExecution(card.id, { verify: { ...verify, status: "merged", landingMessage: error, updatedAt: Date.now() } });
        this.cards.hold(card.id, card.mate, { reason: error, by: "system:landing" });
        return { status: "failed", message: error };
      }
      this.cards.updateExecution(card.id, { verify: { ...verify, status: "merged", landingMessage: landing.message, updatedAt: Date.now() } });
      const closed = this.cards.closeCard(card.id, landing.message, "system:landing");
      if (closed) this.cleanupCardWorktreeIfPresent(closed.card);
      return { status: "merged", branch: repo.baseBranch || "main", message: landing.message };
    }
    if (this.stopped) return parkedGate;
    const live = this.cards.get(card.id);
    if (!live || live.state !== card.state || live.holder !== card.holder || live.epoch !== card.epoch) return { status: "failed", message: `Merge interrupted: ${card.id} changed during landing.` };
    this.cards.updateExecution(card.id, { verify });
    if (landing.status === "behind" || landing.status === "conflict") {
      const rebases = this.cards.listEntries(card.id).filter(e => e.by === LANDING_REBASE);
      if (landing.rebaseTarget && rebases.filter(e => e.meta?.rebaseTarget === landing.rebaseTarget).length >= MAX_SAME_BASE_ATTEMPTS) {
        const reason = `Builder could not reconcile the same base after ${MAX_SAME_BASE_ATTEMPTS} attempts. ${landing.message}`;
        if (prDelivery) return this.parkPull(item, card, rebaseKey, reason);
        this.cards.updateExecution(card.id, { verify: { ...verify, status: "failed", landingMessage: reason, updatedAt: Date.now() } });
        this.cards.hold(card.id, card.mate, { reason, by: "system:landing" });
        return { status: "failed", message: reason };
      }

      const target = landing.rebaseTarget;
      let resumePullBuilder = false;
      if (landing.status === "behind" && target) {
        let rb: Awaited<ReturnType<typeof mechanicalRebase>>;
        try {
          if (owner.id !== host.id) await transferBranch({host,path:repo.path},{host:owner,path:replica.path},repo.baseBranch);
          rb = await mechanicalRebase(replica, owner, card.worktreePath, card.branchName, verifiedHead, target, verify.pendingRebase, pendingRebase => {
            this.cards.updateExecution(card.id, { verify: { ...verify, pendingRebase, status: "landing", landingMessage: landing.message, updatedAt: Date.now() } });
          });
        } catch (err) {
          if (this.stopped) return parkedGate;
          const reason = this.scrubber.scrubText(String(err));
          if (prDelivery) return this.parkPull(item, card, rebaseKey, `${landing.message} ${reason}`);
          this.cards.hold(card.id, card.mate, { reason, by: "system:landing" });
          return { status: "failed", message: reason };
        }
        if (this.stopped) return parkedGate;
        if (prDelivery && rb.conflict && card.conversationId) {
          resumePullBuilder = Boolean(await this.harness.conversation(Number(card.conversationId) as ConversationId, BACKGROUND_CONTEXT));
        }
        const currentCard = this.cards.get(card.id);
        if (!currentCard || currentCard.epoch !== card.epoch || currentCard.holder !== card.holder || currentCard.state !== card.state) return { status: "failed", message: "Card changed during mechanical rebase." };
        if (rb.after) {
          const { before, after } = rb;
          const reason = prDelivery ? `${landing.message} ` : "";
          if (prDelivery && after.head === before.head) {
            return this.parkPull(item, card, rebaseKey, `${landing.message} Branch already contains the fetched base; waiting for GitHub to refresh.`);
          }
          const rebasedGate = hostCheckGate(this.cards.listEntries(card.id), after.head);
          if (!rebasedGate.failed && !rebasedGate.missing.length && after.fingerprint === (verify.fingerprint ?? before.fingerprint)) {
            if (!prDelivery && process.platform === "linux" && !owner.sshTarget) {
              try { await publishPrivateBranch(replica.path, card.worktreePath, card.branchName, after.head); }
              catch (error) {
                const reason = this.scrubber.scrubText(String(error));
                if (prDelivery) return this.parkPull(item, card, rebaseKey, `${landing.message} Rebased locally, but could not publish the rebased branch: ${reason}`);
                this.cards.hold(card.id, card.mate, { reason, by: "system:landing" });
                return { status: "failed", message: reason };
              }
            }
            const carried = { ...verify, status: "passed" as const, pendingRebase: undefined, verifiedHead: after.head, verdict: verify.verdict && { ...verify.verdict, head: after.head }, landingMessage: landing.message, updatedAt: Date.now() };
            const carryVerification = () => {
              this.cards.updateExecution(card.id, { verify: carried });
              this.cards.addEntry(card.id, { by: "system:landing", kind: "verify", text: `${reason}Identical change: carried clear verdict from ${before.head} to ${after.head}.` });
            };
            if (item.approval && after.head !== item.head) {
              let result: ActionReply = parkedGate;
              queue.remove(repo.id, card.id, () => {
                carryVerification();
                result = this.requestMergeApproval(card, repo, carried, after.head);
              });
              return result;
            }
            const next = { ...item, head: after.head };
            queue.admit(next, carryVerification);
            return this.stopped ? parkedGate : this.landApproved(repo, next, this.cards.get(card.id)!);
          }
          this.cards.addEntry(card.id, { by: "system:landing-delta", kind: "verify", text: `${reason}Rechecking mechanical rebase at ${after.head}.`, meta: { head: after.head, previous: before.head, base: before.base, target: after.base } });
          return this.reverifyQueuedHead(repo, item, after.head);
        }
        const issue = this.scrubber.scrubText(rb.issue);
        landing = { ...landing, message: prDelivery ? `${landing.message} ${issue}` : issue };
      }
      const onto = target ? `the new base commit ${target} (${repo.baseBranch})` : `the latest ${repo.baseBranch} base (fetch it from origin if configured)`;
      const instruction = `${landing.message} Rebase your branch onto ${onto} in this worktree. Resolve any conflicts preserving both the upstream changes and the task's intent; do not overwrite or push the base branch. Re-run the relevant checks, leave the rebased commits on the card branch with a clean worktree, and use fleet-worker report --status done with the new HEAD and check results so the gate can re-review and land. If you cannot safely resolve the rebase, report blocked with concrete evidence and stop.`;
      const record = () => this.cards.addEntry(card.id, {
        by: LANDING_REBASE, kind: "status", text: instruction,
        meta: { head: verifiedHead, rebaseTarget: target, candidateFingerprint: verify.fingerprint, mechanical: false },
      });
      if (prDelivery && !resumePullBuilder) {
        record();
        return this.parkPull(item, card, rebaseKey, landing.message);
      }
      queue.remove(repo.id, item.id, () => {
        record();
        this.cards.updateExecution(card.id, { verify: { status: "running", reviewRounds: verify.reviewRounds, pull: verify.pull, landingMessage: landing.message, updatedAt: Date.now() } });
        this.cards.queue(card.id, { holder: "worker", resetAttempts: true });
      });
      return { status: "pending", message: `${landing.message} Builder queued for rebase.` };
    }
    this.cards.hold(card.id, card.mate, { reason: landing.message, by: "system:landing" });
    return { status: "failed", message: landing.message };
  }

  private async publishPull(repo: RepoConfig, card: Card, branch: string, head: string) {
    const entries = this.cards.listEntries(card.id);
    const report = latestWorkerReport(entries, card.epoch)?.report;
    const fleetUrl = this.diagnostics.getRemoteApiUrl();
    const reports = [report && formatReportEvidence(report), ...entries.flatMap(entry => {
      const proof = readEvidence(entry);
      return proof?.head === head ? [entry.text, ...proof.files.filter(f => f.mime.startsWith("image/")).map(f => `${fleetUrl}/api/cards/${card.id}/evidence/${f.id}`)] : [];
    })].filter(Boolean).join("\n\n");
    const owner = this.configStore.getHost(card.host ?? repo.cloneHostId ?? repo.hostId);
    if (process.platform === "linux" && !owner.sshTarget) await publishPrivateBranch(this.configStore.executionRepo(repo, owner.id).path, card.worktreePath!, branch, head);
    await this.saveManagedBranch(card);
    const pull = new PullDelivery(repo, this.configStore.getHost(repo.cloneHostId ?? repo.hostId), branch);
    return pull.publish(head, card, this.scrubber.scrubText(pullBody(card, reports, fleetUrl)), card.host && card.host !== this.configStore.getHost(repo.cloneHostId ?? repo.hostId).id ? `fleet-managed/${card.id}` : branch);
  }

  private notifyPull(card: Card, message: string): void {
    const url = card.verify?.pull?.url ?? card.prUrl;
    this.cards.enqueueSystemWake("firstmate", "pr.blocked", `${card.id}${url ? " " + url : ""}: ${message}`, { cardId: card.id, reason: message });
  }

  private holdPull(card: Card, reason: string) {
    const message = this.scrubber.scrubText(reason);
    const verify = this.cards.get(card.id)?.verify;
    if (verify) this.cards.updateExecution(card.id, { verify: { ...verify, pendingRebase: undefined, pull: verify.pull && { ...verify.pull, hold: undefined }, status: "failed", landingMessage: message, updatedAt: Date.now() } });
    this.cards.updateCardUi(card.id, { actions: [] });
    this.cards.hold(card.id, card.mate, { by: "system:landing", reason: message, failed: true, initiatedBy: "firstmate" });
    this.notifyPull(card, message);
    return { status: "failed", message } as const;
  }

  private parkPull(item: MergeItem, card: Card, key: string, reason: string, kind: "approval" | "blocked" | "pending" = "blocked") {
    const message = this.scrubber.scrubText(reason);
    const verify = this.cards.get(card.id)!.verify!;
    this.cards.mergeQueue.remove(item.project, item.id, () => {
      const pull = { ...verify.pull!, hold: { kind, key, approval: item.approval } };
      this.cards.updateExecution(card.id, { verify: { ...verify, pull, pendingRebase: undefined, landingMessage: message, updatedAt: Date.now() } });
      this.cards.updateCardUi(card.id, { actions: [] });
      this.cards.hold(card.id, kind === "approval" ? "captain" : card.mate, { by: "system:landing", reason: message, initiatedBy: kind === "pending" ? card.mate : "firstmate" });
      if (kind !== "pending") this.notifyPull(card, message);
    });
    return { status: "pending", message } as const;
  }

  private async advancePull(repo: RepoConfig, card: Card, head: string, mode: MergeItem | "checks" | "watch", attempt?: { refusal: string | null }): Promise<{ status: "pending" | "failed" | "merged"; message: string; branch?: string } | { status: "rebase"; message: string; key: string }> {
    const pending = { status: "pending", message: "Waiting on GitHub PR." } as const;
    const item = typeof mode === "object" ? mode : undefined;
    const verify = card.verify;
    const saved = verify?.pull;
    const branchName = card.branchName;
    if (!saved || !branchName || !verify) return this.holdPull(card, "Missing verified pull request.");
    const prUrl = saved.url;
    const current = () => {
      const live = this.cards.get(card.id);
      return !this.stopped && (!!item || !this.mergeGates.has(card.id)) && live?.holder === card.holder && live.epoch === card.epoch && live.state === card.state;
    };
    try {
      const pull = new PullDelivery(repo, this.configStore.getHost(repo.cloneHostId ?? repo.hostId), branchName);
      const status = await pull.inspect(prUrl, saved.publishedAt ?? verify.updatedAt);
      if (!current()) return pending;
      const { state, ci } = status;
      const pendingSince = state === "open" && (ci === "pending" || status.calculating) ? saved.pendingSince ?? Date.now() : undefined;
      const observed = { ...saved, state, ci, pendingSince };
      if (saved.state !== state || saved.ci !== ci || saved.pendingSince !== pendingSince) {
        this.cards.updateExecution(card.id, { verify: { ...verify, pull: observed } });
      }
      if (state === "closed") return this.holdPull(card, "GitHub PR closed without merging.");
      if (mode === "watch" && state === "open") return pending;
      if (status.head !== head) return this.holdPull(card, "GitHub PR head differs from the verified commit.");
      if (state === "merged") {
        const message = `Merged ${prUrl} via GitHub.`;
        this.cards.updateExecution(card.id, { verify: { ...verify, status: "merged", pull: { ...observed, hold: undefined }, landingMessage: message, updatedAt: Date.now() } });
        const closed = this.cards.closeCard(card.id, message, "system:landing");
        const warn = (reason: string) => {
          this.cards.addEntry(card.id, { by: "system:landing", kind: "status", text: reason });
          this.cards.enqueueSystemWake(card.mate, "pr.followup", reason, { cardId: card.id });
        };
        await this.observeUpstream(repo).catch(() => warn(`${card.id} merged; origin fetch failed. Fleet will retry sync.`));
        await pull.deleteBranch(head).catch(() => warn(`${card.id} merged; check remote branch cleanup for ${branchName}.`));
        if (closed) {
          try { this.cleanupCardWorktreeIfPresent(closed.card); }
          catch { warn(`${card.id} merged; check worktree cleanup for ${branchName}.`); }
        }
        return { status: "merged", branch: repo.baseBranch, message };
      }
      const pendingReason = ci === "pending" ? "GitHub CI is still pending." : "GitHub has not finished calculating mergeability.";
      const timedOut = pendingSince !== undefined && Date.now() - pendingSince >= (repo.prCiTimeoutMs ?? 30 * 60_000);
      const timeoutReason = pendingReason + " Wait timed out; Fleet will retry when the PR state changes.";
      if (!item && saved.hold) {
        if (saved.hold.key !== status.key) {
          this.cards.mergeQueue.admit({ project: repo.id, id: card.id, kind: "card", phase: "ready", head, approval: saved.hold.approval }, () => {
            this.cards.updateExecution(card.id, { verify: { ...verify, pull: { ...observed, hold: undefined }, landingMessage: undefined } });
            this.cards.parkForLanding(card.id);
          });
        } else if (saved.hold.kind === "pending" && timedOut) {
          this.cards.updateExecution(card.id, { verify: { ...verify, pull: { ...observed, hold: { ...saved.hold, kind: "blocked" } }, landingMessage: timeoutReason, updatedAt: Date.now() } });
          this.cards.addEntry(card.id, { by: "system:landing", kind: "status", text: timeoutReason });
          this.notifyPull(card, timeoutReason);
        }
        return pending;
      }
      if (status.rebase) return item ? { status: "rebase", message: status.rebase, key: status.key } : pending;
      if (ci === "failed") {
        const checks = status.failed.map(check => `${check.name} (${check.link || prUrl + "/checks"})`);
        const message = this.scrubber.scrubText(`Required GitHub checks failed: ${checks.join(", ")}. Fix them on the same branch and report the checks.`);
        const rounds = this.cards.listEntries(card.id).filter(e => e.by === "system:review-fix" && e.meta?.ciFix).length;
        if (rounds >= 2) return item ? this.parkPull(item, card, status.key, "CI fix limit reached. " + message) : this.holdPull(card, "CI fix limit reached. " + message);
        const route = () => {
          this.cards.updateExecution(card.id, { verify: { ...verify, pull: observed, landingMessage: message, updatedAt: Date.now() } });
          this.cards.updateCardUi(card.id, { actions: [] });
          this.cards.hold(card.id, card.mate, { by: "system:landing", reason: message, initiatedBy: card.mate });
          this.cards.addEntry(card.id, { by: "system:review-fix", kind: "status", text: message, meta: { ciFix: rounds + 1 } });
          this.cards.queue(card.id, { holder: "worker", resetAttempts: true });
        };
        if (this.cards.mergeQueue.list(repo.id).some(row => row.id === card.id)) this.cards.mergeQueue.remove(repo.id, card.id, route);
        else route();
        return { status: "pending", message };
      }
      if (!item) return pending;
      if (status.approval) return this.parkPull(item, card, status.key, status.approval, "approval");
      if (attempt?.refusal) return this.parkPull(item, card, status.key, attempt.refusal);
      if (pendingSince !== undefined) {
        return timedOut ? this.parkPull(item, card, status.key, timeoutReason) : this.parkPull(item, card, status.key, pendingReason, "pending");
      }
      if (attempt) return this.parkPull(item, card, status.key, "GitHub accepted the merge request; waiting for it to complete.", "pending");
      const refusal = await pull.merge(prUrl, head);
      return current() ? this.advancePull(repo, { ...card, verify: { ...verify, pull: observed } }, head, item, { refusal }) : pending;
    } catch (error) {
      if (!current()) return pending;
      if (item && !(error instanceof InvalidPull)) {
        return this.parkPull(item, card, "", attempt?.refusal ?? (error instanceof Error ? error.message : String(error)));
      }
      if (error instanceof InvalidPull) return this.holdPull(card, error.message);
      return pending;
    }
  }

  async resolveCaptainCard(cardId: string, input: { readonly promptId?: string; readonly actionId?: string; readonly reply?: string; readonly attachments?: string[]; readonly uiState?: Record<string, unknown> }): Promise<Card | null> {
    const card = this.cards.get(cardId);
    if (!card || card.state !== "held" || card.holder !== "captain" || card.verify?.pull?.hold?.kind === "approval") return card;
    if (card.cardUi?.promptId && input.promptId !== undefined && input.promptId !== card.cardUi.promptId) return card;
    const action = card.cardUi?.actions.find((a) => a.id === input.actionId);
    const defaultBtn = !card.cardUi?.actions.length && (input.actionId === "approve" || input.actionId === "decline");
    if (input.actionId && !action && input.actionId !== "reply" && !defaultBtn) return card;
    const mergeApprovalHead = card.cardUi?.mergeApprovalHead;
    if (mergeApprovalHead && action?.id === "not-now") return this.cards.snooze(cardId, null, "Merge approval deferred");
    const attachments = resolveAttachments(input.attachments);
    if (attachments.length) input = {...input, reply: attachedText(input.reply ?? "", attachments)};
    if (input.uiState) this.cards.updateUiState(cardId, input.uiState);

    const summary = input.reply ? `${action?.label ?? input.actionId ?? "Reply"}: ${input.reply}` : (action?.label ?? input.actionId ?? "Reply");
    const reviewQuestion = card.cardUi?.reviewQuestion;
    if (reviewQuestion) {
      if (input.promptId !== card.cardUi?.promptId || reviewQuestion.head !== card.verify?.verdict?.head || (!action && !input.reply?.trim())) return card;
      const answer = this.scrubber.scrubText(`${card.cardUi?.summary}\nCaptain chose: ${summary}`);
      if (recordReviewAnswer(this.cards, card, reviewQuestion.findingId, "captain", action?.effect === "decline", answer)) {
        this.cards.updateCardUi(cardId, { actions: [], reviewQuestion: undefined });
      }
      return this.cards.get(cardId);
    }
    const pending = card.cardUi?.pendingChange;
    const standalone = card.kindSource === "mate:emit" || !!pending || (!card.project && !card.conversationId);
    const repo = card.project ? this.configStore.getRepo(card.project) : undefined;
    const verifiedHead = pendingMergeHead(card, repo);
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
    this.cards.addEntry(cardId, { by: "captain", kind: "decision", text: summary, meta: decision });

    if(card.createdBy.startsWith('trigger-review:') && (action?.id==='pause'||action?.id==='keep')) {
      const id=card.createdBy.slice('trigger-review:'.length);
      if(action.id==='pause' && this.cards.triggers.list(card.mate).some(t=>t.id===id && t.state==='active')) this.cards.triggers.manage(id,'pause',card.mate);
      this.cards.closeCard(cardId,summary,'captain'); return this.cards.get(cardId);
    }
    const resolvedReview = resolveLegacyReviewQuestion(this.cards, card, summary);
    if (card.cardUi) this.cards.updateCardUi(cardId, { actions: [], mergeApprovalHead: undefined });
    if (resolvedReview) return this.cards.get(cardId);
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

    if (action?.effect === "decline" || action?.declines) {
      if (standalone) this.cards.cancelCard(cardId, `Declined by captain: ${summary}`, "captain");
      else resumeOrHold(`Captain declined: ${summary}`);
      return this.cards.get(cardId);
    }
    if (action?.effect === "approve" && standalone) {
      let note = "";
      if (pending?.kind === "update_repo") {
        const repo = this.configStore.getRepo(pending.repoId);
        if (repo) {
          const updated = this.applyRepoPatch(repo, pending.patch);
          await this.diagnostics.run();
          this.bus.publish("config.updated", { kind: "repo", id: updated.id });
          note = ` Applied update to project '${updated.id}' (mergePolicy=${updated.mergePolicy}, sandbox=${updated.sandbox}).`;
        }
      }
      this.cards.closeCard(cardId, `Approved by captain: ${summary}.${note}`, "captain");
      return this.cards.get(cardId);
    }
    resumeOrHold(`Captain answered: ${summary}`);
    return this.cards.get(cardId);
  }

  private cleanupCardWorktreeIfPresent(card: Card): void {
    if (this.activeWorkers.has(card.id)) { this.deferredCleanup.add(card.id); return; }
    this.removeCardWorktree(card);
  }

  private removeCardWorktree(card: Card): void {
    const repo = card.project ? this.configStore.getRepo(card.project) : undefined;
    if (repo && card.worktreePath) cleanupWorktree(this.configStore.executionRepo(repo, card.host).path, card.worktreePath, this.configStore.getHost(card.host ?? repo.cloneHostId ?? repo.hostId));
  }

  reapExpiredLeases(now = Date.now()): number {
    let reaped = 0;
    for (const c of this.cards.listExpiredRunning(now)) {
      if (this.mergeGates.has(c.id)) continue;
      reaped++;
      const abort = this.activeWorkerAborts.get(c.id);
      if (abort) void abort();
      if (c.attempts < MAX_WORKER_ATTEMPTS) {
        this.cards.queue(c.id);
        this.cards.addEntry(c.id, { by: "system:lease", kind: "status", text: `Worker lease expired after inactivity; re-queued (attempt ${c.attempts}/${MAX_WORKER_ATTEMPTS}).` });
      } else {
        this.cards.hold(c.id, c.mate, { by: "system:lease", failed:true, reason: `Worker went silent and reached ${c.attempts} attempts without finishing.` });
      }
    }
    return reaped;
  }

  private reportDreamError(error: unknown): void {
    this.bus.publish("dream.error", { reason: this.scrubber.scrubText(String(error)) });
  }

  private lastAttachmentCleanup = 0;
  private cleanOldAttachments() {
    if (Date.now() - this.lastAttachmentCleanup < 3600000) return;
    this.lastAttachmentCleanup = Date.now();
    for (const host of this.configStore.get().hosts) if (host.enabled && host.sshTarget) {
      void runOnHost(host, remoteCleanupScript, {timeoutMs: 15000}).catch(() => {});
    }
    try { cleanupAttachments(); } catch { console.warn("Attachment cleanup unavailable"); }
  }

  private recordSync(repo: RepoConfig, state: string): void {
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
        const pull = card.verify?.pull;
        if (card.id === front || card.project !== repo.id || !pull || pull.state === "closed" || card.state === "done" || card.state === "canceled" || this.mergeGates.has(card.id)) continue;
        const approvalHead = card.cardUi?.mergeApprovalHead;
        if (approvalHead && approvalHead !== pull.head) continue;
        const parked = pull.hold && card.state === "held" && card.holder === (pull.hold.kind === "approval" ? "captain" : card.mate);
        const checking = parked || card.holder === "merge-queue" || (!approvalHead && card.state === "held" && card.cardUi?.actions.some(isMergeChoice));
        await this.advancePull(repo, card, card.verify?.verifiedHead ?? pull.head, checking ? "checks" : "watch");
      }
    } finally { this.landingProjects.delete(repo.id); }
  }

  private async tick(): Promise<void> {
    this.cleanOldAttachments();
    if (this.stopped) return;
    const cfg = this.configStore.get();
    const pollOrigin = Date.now() - this.lastUpstreamPoll >= 60_000;
    if (pollOrigin) this.lastUpstreamPoll = Date.now();
    for (const repo of cfg.repos) {
      const work = (async () => {
        if (pollOrigin) await this.observeUpstream(repo).catch(() => this.bus.publish("merge_queue.fetch_failed", {project:repo.id}));
        if (pollOrigin) await this.pollPulls(repo);
        const first = this.nextLanding(repo);
        if (first?.kind === "card" && this.cards.get(first.id)?.verify?.pull) {
          if (Date.now() < (this.nextPullPoll.get(repo.id) ?? 0)) return;
          this.nextPullPoll.set(repo.id, Date.now() + 15_000);
        }
        await this.drainQueue(repo);
      })().catch(() => { this.bus.publish("merge_queue.error",{project:repo.id}); });
      this.triggerTicks.add(work); void work.finally(() => this.triggerTicks.delete(work));
    }
    const triggerTick=this.cards.triggers.tick(async s=>{
      const host=cfg.hosts.find(h=>h.id===(s.machine??this.hostId));
      if ((s.machine && !host) || host?.enabled===false) throw Error("Machine unavailable");
      return runOnHost(host,s.when.slice(6),{isolatedCheck:true,timeoutMs:s.timeoutMs});
    },s=>this.scrubber.scrubText(s)).catch(e=>{this.bus.publish("trigger.error",{reason:this.scrubber.scrubText(String(e))});});
    this.triggerTicks.add(triggerTick); void triggerTick.finally(()=>this.triggerTicks.delete(triggerTick));
    for (const [id, abort] of this.activeWorkerAborts) {
      if (this.cards.get(id)?.state !== "running") void abort();
    }
    this.reapExpiredLeases();
    const pipelineActive = (id: string) => this.activeWorkers.has(id) || this.mergeGates.has(id);
    if (!this.draining) this.mateTurns.poll(
      this.cards,
      new Set(["firstmate", ...cfg.lanes.map((l) => l.id)]),
      async (mate, id, notes) => {
        const requestId = `fleet-wake-${id}`;
        const history = this.getChatHistory(mate);
        if (history.some(m => m.id === `${requestId}-a`)) return;
        const text = this.scrubber.scrubText(`Background board update for ${mate} (internal, hidden from the captain; check current state and act via tools as needed; reply with exactly ${SILENT_WAKE_MARKER} unless the captain needs to decide something or hear a major outcome):\n${notes.map((n) => `- ${n}`).join("\n")}`);
        this.archiveChat(mate, "system", text);
        await this.runMateTurn(mate, { id: requestId, mateId: mate, role: "system", text, ts: Date.now() });
      },
      (mate, err) => this.bus.publish("wake.error", { mate, reason: this.scrubber.scrubText(String(err)) }),
      pipelineActive,
    );
    this.cards.resurfaceExpiredSnoozes();
    if (Date.now() - this.lastChaseAt >= 60_000) {
      this.lastChaseAt = Date.now();
      this.cards.enqueueStaleChases({ pipelineActive });
      if (!this.dreamingBusy) {
        if (this.dreaming.isNightlyDue()) {
          this.dreamingBusy = true;
          void this.runNightlyDreaming().catch(error => this.reportDreamError(error)).finally(() => { this.dreamingBusy = false; });
        } else if (this.dreaming.isHeartbeatDue()) {
          this.dreamingBusy = true;
          void this.runProactiveDreamer("heartbeat").catch(error => this.reportDreamError(error)).finally(() => { this.dreamingBusy = false; });
        }
      }
    }
    const enabledHosts = cfg.hosts.filter((h) => h.enabled);
    const maxWorkers = enabledHosts.reduce((s, h) => s + h.maxConcurrentWorkers, 0) || 8;
    if (this.activeWorkers.size >= maxWorkers) return;
    for (const [id, until] of this.placementRetries) if (until <= Date.now()) this.placementRetries.delete(id);
    const claimed = this.cards.claimNextQueued(
      null,
      WORKER_ACTIVE_LEASE_MS,
      [...this.activeWorkers.keys(), ...this.mergeGates.keys(), ...this.placementRetries.keys()],
    );
    if (!claimed) return;
    if (this.activeWorkers.has(claimed.id)) { this.cards.queue(claimed.id); return; }
    if (!claimed.project) this.cards.hold(claimed.id, claimed.mate, { initiatedBy: claimed.createdBy });
    else void this.runWorkerCard(claimed);
  }

  private bindWorker(card: Card, convKey: string, repo: RepoConfig, worktreePath: string, branchName: string, skills: Skill[]): void {
    if (!this.convAxiToken.has(convKey)) this.mintAxiToken({ role: "worker", cardId: card.id, mateId: card.mate, convId: convKey, epoch: card.epoch });
    this.conversationMeta.set(convKey, { role: "worker", skills, mateId: card.mate, parentId: card.mate, cardId: card.id, repoId: repo.id, worktreePath, branchName, charter: "", memorySummary: "" });
  }

  private async resumeWorkers(gateOwners: ReadonlySet<string>): Promise<void> {
    const now = Date.now();
    const running = this.cards.list({ state: "running" });
    const { submissions } = await this.harness.inspect(BACKGROUND_CONTEXT);
    for (const card of running) {
      const repo = card.project && this.configStore.getRepo(card.project);
      if (!gateOwners.has(card.id) && repo && card.conversationId && card.worktreePath && card.branchName) {
        const skills = skillsFor("worker");
        const root = remoteSkillsRoot(card.worktreePath);
        this.bindWorker(card, card.conversationId, repo, card.worktreePath, card.branchName, this.configStore.getHost(card.host ?? repo.cloneHostId ?? repo.hostId).sshTarget ? skills.map(s => ({ ...s, dir: join(root, s.name) })) : skills);
      }
    }
    for (const card of this.cards.listExpiredRunning(now)) {
      if (gateOwners.has(card.id)) continue;
      if (card.conversationId) {
        const conv = await this.harness.conversation(Number(card.conversationId) as ConversationId, BACKGROUND_CONTEXT);
        await conv?.abort(BACKGROUND_CONTEXT);
        this.revokeConvAxiToken(card.conversationId);
      }
      await this.checkpointWorkerFiles(card).catch(err => this.reportCheckpointFailure(card, err));
    }
    this.reapExpiredLeases(now);
    for (const card of this.cards.list({ state: "running" })) {
      if (gateOwners.has(card.id)) continue;
      const legacy = submissions.find((s) => s.type === "input" && !s.requestId && String(s.conversationId) === card.conversationId);
      void this.runWorkerCard(card, undefined, legacy?.id);
    }
  }

  runWorkerCard(card: Card, resumeMessage?: string, pendingId?: SubmissionId): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const active = this.activeWorkers.get(card.id);
    if (active) return active;
    return this.trackWorkerRun(card, this.driveWorker(card, resumeMessage, pendingId));
  }

  private trackWorkerRun(card: Card, worker: Promise<void>): Promise<void> {
    const { id, epoch } = card;
    const run = (async () => {
      try { await worker; }
      finally {
        this.activeWorkers.delete(id);
        if (this.deferredCleanup.delete(id)) {
          const live = this.cards.get(id);
          if (live && (live.state === "done" || live.state === "canceled")) {
            try { this.removeCardWorktree(live); }
            catch (err) { this.reportCheckpointFailure(card, err); }
          }
        }
      }
      if (this.stopped) return;
      const cp = this.cards.gateCheckpoint<GateCheckpoint>(id, "merge");
      if (!cp?.settlingWorker || cp.epoch !== epoch) return;
      const live = this.cards.get(id);
      if (live?.epoch !== epoch || live.state !== "held" || live.holder !== live.mate) {
        this.cards.checkpointGate(id, "merge", null);
        return;
      }
      if (!live.worktreePath || !live.branchName || !live.project || !this.configStore.getRepo(live.project)) {
        throw new Error(`No active repo worktree for ${id}.`);
      }
      await this.runMergeGate(id);
    })().catch(err => {
      if (this.stopped) return;
      const live = this.cards.get(id);
      if (live?.epoch === epoch && live.state === "held" && live.holder === live.mate) {
        this.cards.checkpointGate(id, "merge", null);
        this.cards.hold(id, live.mate, { by: "system:verify", failed: true, reason: this.scrubber.scrubText(String(err)) });
      }
    });
    this.activeWorkers.set(id, run);
    return run;
  }

  private async checkpointWorkerFiles(card: Card): Promise<void> {
    const repo = card.project && this.configStore.getRepo(card.project);
    if (!repo || !card.worktreePath || !card.branchName) return;
    const report = await checkpointWorktree(this.configStore.getHost(card.host ?? repo.cloneHostId ?? repo.hostId), card.worktreePath, card.branchName);
    await this.saveManagedBranch(card);
    if (report) this.cards.addEntry(card.id, { by: "system:runner", kind: "status", text: report });
  }

  private reportCheckpointFailure(card: Card, err: unknown): void {
    const message = this.scrubber.scrubText(String(err));
    this.cards.addEntry(card.id, { by: "system:runner", kind: "status", text: message });
    this.cards.enqueueSystemWake(card.mate, "worker.checkpoint_failed", `${card.id}: ${message}`, { cardId: card.id });
  }

  private readonly placementRetries = new Map<string, number>();
  private placementLock: Promise<unknown> = Promise.resolve();

  private async saveManagedBranch(card: Card) {
    const repo = card.project && this.configStore.getRepo(card.project);
    if (!repo || !card.host || !card.branchName || !card.worktreePath) return;
    const home = this.configStore.getHost(repo.cloneHostId ?? repo.hostId);
    const owner = this.configStore.getHost(card.host);
    if (home.id !== owner.id || !owner.sshTarget) await transferBranch({host:owner,path:card.worktreePath},{host:home,path:repo.path},card.branchName,`fleet-managed/${card.id}`);
    else {
      const saved = await runOnHost(home,`git update-ref ${shellQuote(`refs/heads/fleet-managed/${card.id}`)} ${shellQuote(`refs/heads/${card.branchName}`)}`,{cwd:repo.path});
      if (!saved.ok) throw Error("Could not checkpoint the managed branch.");
    }
  }

  private placeWorker(card: Card, repo: RepoConfig) {
    const run = this.placementLock.then(async () => {
      const live = this.cards.get(card.id);
      if (!live || live.state !== card.state || live.epoch !== card.epoch) return null;
      const choice = await choosePlacement(live, repo, this.configStore.get().hosts, () => [...this.cards.list({state:"running"}), ...this.cards.list({state:"queued"})], this.decisions);
      const current = this.cards.get(card.id);
      if (!choice || this.stopped || current?.state !== card.state || current.epoch !== card.epoch) return null;
      if (choice.host === live.host) return live;
      const moved = !!card.host && card.host !== choice.host;
      const placed = this.cards.updateExecution(card.id, {host:choice.host, ...(moved ? {worktreePath:null, conversationId:null} : {})});
      this.cards.addEntry(card.id,{kind:"status", by:"system:placement", text:choice.host + ": " + choice.reason});
      return placed;
    });
    this.placementLock = run.catch(() => {});
    return run;
  }

  private async driveWorker(card: Card, resumeMessage?: string, pendingId?: SubmissionId): Promise<void> {
    let lastRenewAt = 0;
    const renew = (leaseMs: number, immediate = false) => {
      const now = Date.now();
      if (this.stopped || (!immediate && now - lastRenewAt < 5_000)) return;
      lastRenewAt = now;
      this.cards.renewLease(card.id, leaseMs);
    };
    this.workerLeaseRenewers.set(card.id, renew);
    renew(WORKER_ACTIVE_LEASE_MS, true);
    let watch: Awaited<ReturnType<Conversation["watch"]>> | undefined;
    this.workerCheckpoints.set(card.id, () => {
      const view = watch?.value;
      const last = view && (generationSnapshot(view).partialText || [...view.entries].reverse().map((e) => AssistantEntry.is(e) ? extractBlocks(e.model?.[0]?.content, "text") : "").find(Boolean));
      this.cards.suspendWorker(card.id, card.epoch, last ? this.scrubber.scrubText(last).slice(-2000) : undefined);
    });
    let workerConvKey: string | undefined;
    let stopMonitor: (() => void) | undefined;
    const checkpointFiles = () => this.checkpointWorkerFiles(this.cards.get(card.id) ?? card);
    try {
      const canonical = card.project ? this.configStore.getRepo(card.project) : undefined;
      if (!canonical) { this.cards.hold(card.id, card.mate, { reason: `Unknown project '${card.project}'`, by: "system:runner" }); return; }
      const placed = await this.placeWorker(card, canonical);
      if (!placed) {
        const live = this.cards.get(card.id);
        if (!this.stopped && live?.state === "running" && live.epoch === card.epoch) {
          this.placementRetries.set(card.id, Date.now() + 15_000);
          this.cards.queue(card.id);
        }
        return;
      }
      const moved = !!placed.branchName && !placed.worktreePath;
      card = placed;
      const host = this.configStore.getHost(card.host);
      const repo = this.configStore.executionRepo(canonical,host.id);
      const home = this.configStore.getHost(canonical.cloneHostId ?? canonical.hostId);
      let { worktreePath, branchName } = card;

      if (!worktreePath || !branchName || (!host.sshTarget && !existsSync(worktreePath))) {
        renew(WORKER_TOOL_LEASE_MS, true);
        await this.observeUpstream(canonical).catch(() => this.bus.publish("merge_queue.fetch_failed", { project: repo.id }));
        const parent = card.branchFrom ? this.cards.get(card.branchFrom) : null;
        if (card.branchFrom && !parent?.branchName) throw Error("Parent branch is unavailable.");
        const managedParent = parent?.host && (parent.host !== home.id || parent.host !== host.id);
        if (managedParent && (parent.host === home.id || this.activeWorkers.has(parent.id))) await this.saveManagedBranch(parent);
        const parentRef = managedParent ? `fleet-managed/${parent.id}` : parent?.branchName;
        const snapshot = `fleet-managed/${card.id}`;
        if (host.id !== home.id) {
          const origin = {host:home,path:canonical.path}, to = {host,path:repo.path};
          await initializeReplica(to,origin);
          await transferBranch(origin,to,repo.baseBranch);
          if (parentRef) await transferBranch(origin,to,parentRef,`fleet-parent/${card.id}`);
          if (moved) await transferBranch(origin,to,snapshot);
        }
        const prov = await provisionWorktree({ workspacesDir: this.configStore.workspacesDir, cardId: card.id, repo, host, warmCache: host.id !== home.id, resumeRef: moved ? snapshot : null, branchFromRef: parent ? host.id === home.id ? parentRef : `fleet-parent/${card.id}` : null, branchFromWorktree: !moved && parent?.host === host.id && parentRef === parent.branchName ? parent.worktreePath : null, secretStore: this.secretStore, scrubber: this.scrubber });
        ({ worktreePath, branchName } = prov);
        const provisioned = this.cards.updateExecution(card.id, { worktreePath, branchName });
        if (provisioned) await this.saveManagedBranch(provisioned);
        this.cards.addEntry(card.id, { by: "system:runner", kind: "status", internal: true, text: `Provisioned worktree ${branchName} on ${host.id} (CoW: ${prov.cowCloned.join(", ") || "none"}, startup: ${prov.startupOk ? "ok" : "failed"} in ${prov.startupDurationMs}ms).` });
        if (prov.startupLog) this.appendWorkerLog(card.id, { id: `w-${Date.now().toString(36)}-startup`, mateId: card.mate, role: "system", text: `Startup script output:\n${prov.startupLog}`, ts: Date.now(), cardId: card.id });
        if (this.stopped) return;
        if (moved) await restoreCheckpointCommit(host, worktreePath, branchName);
        if (!prov.startupOk) { this.cards.hold(card.id, card.mate, { reason: `Startup script failed:\n${prov.startupLog}`, by: "system:runner" }); return; }
        renew(WORKER_ACTIVE_LEASE_MS, true);
      } else {
        await restoreCheckpointCommit(host, worktreePath, branchName).catch(() => false);
      }

      const skills = await provisionSkills(host, worktreePath, skillsFor("worker"));
      const tierDec = await this.decisions.classifyTaskTier(`${card.title}\n${card.body}`);
      const sel = await this.router.resolve(tierDec.value === "trivial" ? "quick" : tierDec.value === "hard" ? "deep" : "default", { stickyKey: `card:${card.id}` });
      if (this.stopped) return;
      if (!sel) { this.cards.hold(card.id, card.mate, { reason: "No authenticated model available for worker.", by: "system:runner" }); return; }

      const previousRoute = this.cards.listEntries(card.id).findLast(e => e.by === "system:runner" && e.meta?.tier)?.meta;
      if (previousRoute?.tier !== sel.tier || previousRoute?.model !== `${sel.provider}/${sel.modelId}`) this.cards.addEntry(card.id, { by: "system:runner", kind: "status", internal: true, text: `Builder model ${sel.provider}/${sel.modelId}`, meta: { tier: sel.tier, provider: sel.provider, model: `${sel.provider}/${sel.modelId}` } });
      const history = this.cards.listEntries(card.id, false);
      const head = (await runOnHost(host, "git rev-parse --verify HEAD", { cwd: worktreePath })).stdout.trim();
      const reportedHead = history.findLastIndex(e => {
        const report = readReport(e);
        return report?.status === "done" && report.commit === head;
      });
      const notes = history.filter((e, index) => {
        if (e.by === LANDING_REBASE && !e.meta?.head) return index > reportedHead;
        return (e.by !== LANDING_REBASE && e.by !== "system:host-check") || e.meta?.head === head;
      });
      const directive = notes.findLast(e => e.by === LANDING_REBASE || e.by === "system:review-fix" || e.by === "captain" || (e.by === "system:host-check" && e.meta?.result === "fail"));
      const assignment = directive?.by === LANDING_REBASE || directive?.by === "system:host-check" ? directive : undefined;
      const hadConversation = Boolean(card.conversationId);
      let conv = card.conversationId ? await this.harness.conversation(Number(card.conversationId) as ConversationId, BACKGROUND_CONTEXT) : undefined;
      const missingConversation = hadConversation && !conv;
      if (missingConversation) {
        const log = await runOnHost(host, `git log --oneline -50 ${shellQuote(repo.baseBranch + "..HEAD")} --`, { cwd: worktreePath });
        const last = this.cards.listEntries(card.id).reverse().find((e) => e.by === "system:shutdown" || e.kind === "reply");
        resumeMessage = `Resume card #${card.id}: ${card.title}\n${card.body}\nWorktree: ${worktreePath}, branch: ${branchName}\nBranch commits: ${log.ok ? this.scrubber.scrubText(log.stdout) || "(none)" : "(unavailable)"}\nLast transcript update: ${last?.text ?? "(none recorded)"}\n${resumeMessage ?? assignment?.text ?? ""}`;
      }
      if (!conv) {
        conv = await this.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: sel.provider, modelId: sel.modelId }, thinkingLevel: sel.thinkingLevel, cwd: worktreePath, extensions: this.workerExtensions } }, BACKGROUND_CONTEXT);
        this.cards.updateExecution(card.id, { conversationId: String(conv.id) });
      } else {
        await conv.configure({ maxTurns: null, model:{provider:sel.provider,modelId:sel.modelId}, thinkingLevel:sel.thinkingLevel, extensions: this.workerExtensions, cwd: worktreePath }, BACKGROUND_CONTEXT);
      }
      const convKey = String(conv.id);
      workerConvKey = convKey;
      this.bindWorker(card, convKey, repo, worktreePath, branchName, skills);
      this.activeWorkerAborts.set(card.id, async () => { await conv!.abort(BACKGROUND_CONTEXT).catch(() => {}); });

      watch = await conv.watch(BACKGROUND_CONTEXT);
      let prevSig = `${watch.value.entries.length}:0:0`;
      watch.start(async (call) => {
        if (call.kind !== "value") return;
        const snap = generationSnapshot(call.value);
        const sig = `${call.value.entries.length}:${snap.partialText.length}:${snap.partialThinking.length}`;
        if (sig !== prevSig) {
          prevSig = sig;
          renew(WORKER_ACTIVE_LEASE_MS);
        }
      });

      const workerTools = new Map<string, ChatToolTrace>();
      this.activeTurnTools.set(convKey, workerTools);
      const latestNote = !resumeMessage
        ? assignment ?? notes.findLast((e) => e.by === "system:review-fix" || (hadConversation && (e.by.startsWith("system:") || e.by === "captain")))
        : undefined;
      const localPrompt = resumeMessage ?? (latestNote
        ? `Resuming Card #${card.id} (${card.title}) on branch ${branchName} in ${worktreePath}.\n${!hadConversation ? `Task: ${card.body}\n` : ""}Latest update (${latestNote.by}): ${latestNote.text}\nCheck the current git/worktree state before continuing.`
        : [`Card #${card.id}: ${card.title}`, `Project: ${repo.name} (${repo.id}) on machine ${host.id} | Branch: ${branchName} (base: ${repo.baseBranch})`, `Worktree: ${worktreePath}`, `Task:\n${card.body}`].join("\n\n"));
      const modelLabel = `${sel.provider}/${sel.modelId}`;
      const baseId = `worker-${card.id}-${card.epoch}`;
      // The status entry checkpoints the next deterministic submission before sending it.
      const checkpoint = !missingConversation && this.cards.listEntries(card.id).reverse().find((e) =>
        e.by === "system:runner" && e.meta?.workerRun === baseId);
      let step = checkpoint ? Number(checkpoint.meta?.continuation) : 0;
      let transientRetries = Number(checkpoint ? checkpoint.meta?.transientRetries ?? 0 : 0);
      let nudges = Number(checkpoint ? checkpoint.meta?.nudges ?? 0 : 0);
      const stillRunning = () => {
        const live = this.cards.get(card.id);
        return !this.stopped && live?.state === "running" && live.epoch === card.epoch;
      };
      stopMonitor = monitorWorker(async () => `${await progressSignature(host, worktreePath)}:${latestWorkerReport(this.cards.listEntries(card.id), card.epoch)?.entry.id ?? ""}`, () => {
        if (stillRunning()) this.cards.enqueueSystemWake(card.mate, "worker.no_progress", `${card.id}: no observed file changes, commits or reports for 30 minutes. Worker is still running.`, { cardId: card.id });
      });
      while (stillRunning()) {
        const startedAt = Date.now();
        const pending = step === 0 && pendingId && !missingConversation ? await this.harness.submission(pendingId, BACKGROUND_CONTEXT) : undefined;
        const content = step ? workerNudge : await remoteAttachmentRefs(host, localPrompt);
        this.appendWorkerLog(card.id, { id: `w-${startedAt.toString(36)}-u`, mateId: card.mate, role: "user", text: this.scrubber.scrubText(content), ts: startedAt, model: modelLabel, cardId: card.id });
        const submission = pending ?? await conv.submit({ type: "input", content, requestId: step ? `${baseId}-continue-${step}` : baseId }, BACKGROUND_CONTEXT);
        const settled = await submission.wait(BACKGROUND_CONTEXT);
        let replyText = "";
        let thinkingText = "";
        if (settled.status === "done" && settled.type === "input") {
          const firstMsg = (await conv.commit((tx) => tx.entry(AssistantEntry, settled.answer), BACKGROUND_CONTEXT))?.model?.[0];
          replyText = extractBlocks(firstMsg?.content, "text");
          thinkingText = extractBlocks(firstMsg?.content, "thinking");
          this.recordUsageFromMessage(sel.provider, sel.tier, firstMsg as never);
        }
        const cleanReply = this.scrubber.scrubText(replyText);
        this.appendWorkerLog(card.id, { id: `w-${Date.now().toString(36)}-a`, mateId: card.mate, role: "assistant", text: cleanReply, ts: Date.now(), model: modelLabel, thinking: this.scrubber.scrubText(thinkingText) || undefined, durationMs: Math.max(1, Date.now() - startedAt), tools: [...workerTools.values()], cardId: card.id });
        workerTools.clear();
        if (!stillRunning()) return;
        if (cleanReply) this.cards.addEntry(card.id, { by: `worker:${card.id}`, kind: "reply", text: cleanReply });
        const decision = workerSettlement(settled, nudges, transientRetries);
        const message = this.scrubber.scrubText(decision.message);
        if (decision.action === "fail") throw new Error(message);
        if (decision.action === "stop") {
          const lastText = cleanReply.trim() || [...watch.value.entries].reverse()
            .map((e) => AssistantEntry.is(e) ? extractBlocks(e.model?.[0]?.content, "text").trim() : "").find(Boolean);
          this.cards.recordWorkerReport(card.id, card.epoch, {
            status: "stopped", summary: lastText ? this.scrubber.scrubText(lastText).slice(0, 2000) : message,
            needs: `${message} Resume or redirect work.`,
          }, { synthetic: true });
          return;
        }
        if (decision.action === "continue") {
          step++;
          transientRetries = decision.delayMs ? transientRetries + 1 : 0;
          if (settled.status === "done") nudges++;
          this.cards.addEntry(card.id, { by: "system:runner", kind: "status", text: `${message}; continuing on the same attempt (continuation ${step}).`, meta: { workerRun: baseId, continuation: step, transientRetries, nudges } });
          renew(WORKER_ACTIVE_LEASE_MS, true);
          if (decision.delayMs) await Bun.sleep(decision.delayMs);
        }
      }
    } catch (err) {
      if (this.stopped) return;
      const liveCard = this.cards.get(card.id);
      if (liveCard?.state === "running" && liveCard.epoch === card.epoch) {
        const reason = `Worker error: ${this.scrubber.scrubText(err instanceof Error ? err.message : String(err))} (attempt ${card.attempts}/${MAX_WORKER_ATTEMPTS})`;
        if (card.attempts >= MAX_WORKER_ATTEMPTS) this.cards.recordWorkerReport(card.id, card.epoch, { status: "failed", summary: reason }, { synthetic: true });
        else {
          this.cards.addEntry(card.id, { by: "system:runner", kind: "status", text: reason });
          this.cards.queue(card.id);
        }
      }
    } finally {
      stopMonitor?.();
      await checkpointFiles().catch(err => this.reportCheckpointFailure(card, err));
      if (workerConvKey) {
        this.activeTurnTools.delete(workerConvKey);
        this.revokeConvAxiToken(workerConvKey);
        this.terminateConvs.delete(workerConvKey);
      }
      await watch?.stop().catch(() => {});
      this.workerLeaseRenewers.delete(card.id);
      this.activeWorkerAborts.delete(card.id);
      this.workerCheckpoints.delete(card.id);
    }
  }
}
