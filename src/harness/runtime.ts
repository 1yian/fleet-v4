import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  AssistantEntry,
  createRegistry,
  Harness,
  type Conversation,
  type ConversationId,
  type EntryId,
  type EntryRecord,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { EventBus } from "../board/bus.ts";
import type { CardStore } from "../board/store.ts";
import { generateCardTitle } from "../board/titler.ts";
import type { Card, CardAction, GenerativeUiSpec, PendingRepoChange } from "../board/types.ts";
import { HostConfigSchema, MERGE_POLICIES, RepoConfigSchema, type HostConfig, type MergePolicy, type RepoConfig } from "../config/schema.ts";
import type { ConfigStore } from "../config/store.ts";
import type { DecisionLayer } from "../decisions/decide.ts";
import type { DreamingService } from "../memory/dreaming.ts";
import type { ModelRouter } from "../router/modelRouter.ts";
import {
  bootstrapRemoteHost,
  createRemoteWorkerExecutionEnv,
  discoverGitReposOnHost,
  discoverNetworkPeers,
  inspectRepoOnHost,
  probeHost,
  type DiscoveredPeer,
  type DiscoveredRepo,
  type HostProbeResult,
} from "../runner/hosts.ts";
import {
  createWorkerExecutionEnv,
  ensureMergeGuardShims,
  resolveGitCommonDir,
} from "../runner/sandbox.ts";
import type { HostSemaphore } from "../runner/semaphore.ts";
import { landBranchOnBase, runInternalVerification } from "../runner/verify.ts";
import { cleanupWorktree, ensureManagedClone, provisionWorktree } from "../runner/worktree.ts";
import type { SecretScrubber } from "../security/secretScrubber.ts";
import type { SecretStore } from "../security/secretStore.ts";
import { DiagnosticsEngine, type DiagnosticsReport } from "../system/diagnostics.ts";
import { ChatTurnActivity, type ChatTurnBlock } from "./chatActivity.ts";
import { ChatTurnStream } from "./chatStream.ts";
import { createFreehandExtension, type ConversationMeta, type FleetSetupArgs } from "./freehand.ts";
import { MateTurns } from "./mate-turns.ts";
import { OptChatArchive } from "./optchat.ts";
import { olderWorkerTrace, watchWorkerTrace } from "./workerTrace.ts";

const MATE_PROMPT_PATH = resolve(import.meta.dirname, "../../prompts/mate.md");
const WORKER_PROMPT_PATH = resolve(import.meta.dirname, "../../prompts/worker.md");

export interface ChatToolTrace {
  readonly id: string;
  readonly name: string;
  readonly summary: string;
  readonly status: "running" | "done" | "error";
  readonly input: string;
  readonly output: string;
  readonly startedAt: number;
  readonly durationMs?: number;
}

export interface ChatMessage {
  readonly id: string;
  readonly mateId: string;
  readonly role: "user" | "assistant" | "system";
  readonly text: string;
  readonly ts: number;
  readonly model?: string;
  readonly thinking?: string;
  readonly durationMs?: number;
  readonly tools?: ChatToolTrace[];
  readonly ui?: { readonly spec?: GenerativeUiSpec; readonly html?: string; readonly uiState?: Record<string, unknown> };
  readonly cardId?: string;
  readonly turnContent?: ChatTurnBlock[];
}

export interface LiveStreamState {
  readonly mateId: string;
  readonly busy: boolean;
  readonly partialText: string;
  readonly partialThinking: string;
  readonly thinkingActive?: boolean;
  readonly activeTools: ChatToolTrace[];
  readonly turnContent?: ChatTurnBlock[];
  readonly model?: string;
  readonly startedAt?: number;
}

function summarizeToolCall(name: string, args: Record<string, unknown>): string {
  if (name === "bash") {
    const cmd = typeof args["command"] === "string" ? args["command"].trim().split("\n")[0] ?? "" : "";
    return cmd ? `$ ${cmd.slice(0, 88)}` : "Run shell command";
  }
  if (name === "fleet_setup") {
    const action = typeof args["action"] === "string" ? args["action"] : "configure";
    const target = typeof args["id"] === "string"
      ? args["id"]
      : typeof args["ssh_target"] === "string"
        ? args["ssh_target"]
        : typeof args["source"] === "string"
          ? args["source"]
          : "";
    return target ? `${action} · ${target}` : action;
  }
  if (name === "fleet_status") {
    return args["probe_machines"] ? "Check Fleet & probe machines" : "Check Fleet status";
  }
  if (name === "fleet_dispatch") {
    const proj = typeof args["project"] === "string" ? args["project"] : "";
    const title = typeof args["title"] === "string" ? args["title"] : "";
    return title || (proj ? `Dispatch worker in ${proj}` : "Dispatch card");
  }
  if (name === "fleet_emit_card") {
    const title = typeof args["title"] === "string" ? args["title"] : "card";
    return `Surface decision · ${title}`;
  }
  if (name === "emit_ui") return "Render visual";
  if (name === "web_fetch") {
    const url = typeof args["url"] === "string" ? args["url"] : "";
    return url ? `Fetch ${url.slice(0, 72)}` : "Fetch web page";
  }
  return name.replaceAll("_", " ");
}

function formatToolInput(name: string, args: Record<string, unknown>, scrubber: SecretScrubber): string {
  if (name === "bash" && typeof args["command"] === "string") {
    return scrubber.scrubText(args["command"]);
  }
  return scrubber.scrubText(JSON.stringify(args, null, 2)).slice(0, 4000);
}

function extractThinkingFromContent(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const chunks: string[] = [];
  for (const item of content) {
    if (item && typeof item === "object" && "type" in item) {
      const rec = item as { type?: unknown; thinking?: unknown; text?: unknown };
      if (rec.type === "thinking" && typeof rec.thinking === "string" && rec.thinking.trim()) {
        chunks.push(rec.thinking.trim());
      }
    }
  }
  return chunks.join("\n\n");
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is { type: "text"; text: string } => typeof b === "object" && b !== null && "type" in b && b.type === "text" && "text" in b)
    .map((b) => b.text)
    .join("\n")
    .trim();
}

function isMergeChoice(action: CardAction): boolean {
  if (action.declines) return false;
  if (action.effect === "merge") return true;
  return action.effect === "reply" && action.id === "merge" && /^(?:merge|merge it)$/iu.test(action.label.trim());
}

export class FleetRuntime {
  readonly configStore: ConfigStore;
  readonly secretStore: SecretStore;
  readonly scrubber: SecretScrubber;
  readonly bus: EventBus;
  readonly cards: CardStore;
  readonly router: ModelRouter;
  readonly decisions: DecisionLayer;
  readonly semaphore: HostSemaphore;
  readonly dreaming: DreamingService;
  readonly diagnostics: DiagnosticsEngine;
  readonly optchat: OptChatArchive;
  private readonly mateTurns = new MateTurns();
  private harness!: Harness;
  private readonly mateConversations = new Map<string, ConversationId>();
  private readonly conversationMeta = new Map<string, ConversationMeta>();
  private readonly workingContextNotes = new Map<string, string>();
  private readonly pendingUiByConv = new Map<string, { spec?: GenerativeUiSpec; html?: string }>();
  private readonly appendTurnActivity = new Map<string, (card: Extract<ChatTurnBlock, { type: "card" }>) => void>();
  private readonly activeTurnTools = new Map<string, Map<string, ChatToolTrace>>();
  private readonly chatMessages = new Map<string, ChatMessage[]>();
  private readonly liveStreams = new Map<string, LiveStreamState>();
  private readonly mergeGates = new Set<string>();
  private readonly activeWorkers = new Set<string>();
  private readonly workerLogByCard = new Map<string, ChatMessage[]>();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private lastChaseAt = 0;
  private readonly chatLogDir: string;
  private readonly convMapPath: string;
  private readonly hostId: string;

  constructor(deps: {
    readonly configStore: ConfigStore;
    readonly secretStore: SecretStore;
    readonly scrubber: SecretScrubber;
    readonly bus: EventBus;
    readonly cards: CardStore;
    readonly router: ModelRouter;
    readonly decisions: DecisionLayer;
    readonly semaphore: HostSemaphore;
    readonly dreaming: DreamingService;
  }) {
    this.configStore = deps.configStore;
    this.secretStore = deps.secretStore;
    this.scrubber = deps.scrubber;
    this.bus = deps.bus;
    this.cards = deps.cards;
    this.router = deps.router;
    this.decisions = deps.decisions;
    this.semaphore = deps.semaphore;
    this.dreaming = deps.dreaming;
    this.diagnostics = new DiagnosticsEngine({
      configStore: deps.configStore,
      router: deps.router,
      decisions: deps.decisions,
      secretStore: deps.secretStore,
      cards: deps.cards,
    });
    this.optchat = new OptChatArchive(deps.configStore.fleetHome);
    this.chatLogDir = join(deps.configStore.fleetHome, "harness", "chats");
    this.convMapPath = join(deps.configStore.fleetHome, "harness", "conversations.json");
    mkdirSync(this.chatLogDir, { recursive: true });
    this.hostId = deps.configStore.getLocalHost().id;
    this.loadPersistedMaps();
  }

  private loadPersistedMaps(): void {
    if (existsSync(this.convMapPath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.convMapPath, "utf8")) as Record<string, number>;
        for (const [k, v] of Object.entries(parsed)) {
          this.mateConversations.set(k, Number(v) as ConversationId);
        }
      } catch {}
    }
  }

  private saveConvMap(): void {
    const obj: Record<string, number> = {};
    for (const [k, v] of this.mateConversations.entries()) {
      obj[k] = Number(v);
    }
    writeFileSync(this.convMapPath, JSON.stringify(obj, null, 2), "utf8");
  }

  private chatFilePath(mateId: string): string {
    return join(this.chatLogDir, `${mateId.replaceAll(/[^A-Za-z0-9_-]/gu, "_")}.json`);
  }

  getChatHistory(mateId: string): ChatMessage[] {
    const cached = this.chatMessages.get(mateId);
    if (cached) return cached;
    const p = this.chatFilePath(mateId);
    let msgs: ChatMessage[] = [];
    if (existsSync(p)) {
      try {
        msgs = JSON.parse(readFileSync(p, "utf8")) as ChatMessage[];
      } catch {
        msgs = [];
      }
    }
    this.chatMessages.set(mateId, msgs);
    return msgs;
  }

  private appendChatMessage(mateId: string, msg: ChatMessage): ChatMessage {
    const list = this.getChatHistory(mateId);
    list.push(msg);
    writeFileSync(this.chatFilePath(mateId), JSON.stringify(list.slice(-300), null, 2), "utf8");
    this.bus.publish("chat.message", { mateId, message: msg });
    return msg;
  }

  updateChatMessageUiState(mateId: string, messageId: string, patch: Record<string, unknown>): ChatMessage | null {
    const list = this.getChatHistory(mateId);
    const idx = list.findIndex((m) => m.id === messageId);
    if (idx < 0) return null;
    const cur = list[idx]!;
    const updated: ChatMessage = {
      ...cur,
      ui: {
        ...cur.ui,
        uiState: { ...cur.ui?.uiState, ...patch },
      },
    };
    list[idx] = updated;
    writeFileSync(this.chatFilePath(mateId), JSON.stringify(list.slice(-300), null, 2), "utf8");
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

  async watchWorkerTrace(cardId: string, publish: (event: unknown) => void) {
    const { conv, owner } = await this.workerConversation(cardId);
    return watchWorkerTrace(conv, owner, this.scrubber, publish);
  }

  async olderWorkerTrace(cardId: string, through: number) {
    const { conv, owner } = await this.workerConversation(cardId);
    return olderWorkerTrace(conv, owner, through, this.scrubber);
  }

  getWorkerLogs(cardId: string): ChatMessage[] {
    return this.workerLogByCard.get(cardId) ?? [];
  }

  private appendWorkerLog(cardId: string, msg: ChatMessage): void {
    const list = this.workerLogByCard.get(cardId) ?? [];
    list.push(msg);
    this.workerLogByCard.set(cardId, list.slice(-200));
    this.bus.publish("worker.log", { cardId, message: msg });
  }

  getLiveStream(mateId: string): LiveStreamState {
    return (
      this.liveStreams.get(mateId) ?? {
        mateId,
        busy: false,
        partialText: "",
        partialThinking: "",
        activeTools: [],
      }
    );
  }

  private setLiveStream(state: LiveStreamState): void {
    this.liveStreams.set(state.mateId, state);
    this.bus.publish("chat.stream", { stream: state });
  }

  async runDiagnostics(opts?: { readonly probeRemoteHosts?: boolean }): Promise<DiagnosticsReport> {
    return this.diagnostics.run(opts);
  }

  async probeHostById(hostId: string): Promise<HostProbeResult> {
    const host = this.configStore.getHost(hostId);
    const probe = await probeHost(host);
    this.diagnostics.recordHostProbe(probe);
    this.bus.publish("host.probed", { hostId: host.id, reachable: probe.reachable });
    return probe;
  }

  async bootstrapHostById(hostId: string): Promise<HostProbeResult> {
    const host = this.configStore.getHost(hostId);
    const probe = await bootstrapRemoteHost(host);
    this.diagnostics.recordHostProbe(probe);
    this.bus.publish("host.bootstrapped", { hostId: host.id, reachable: probe.reachable, shimsInstalled: probe.shimsInstalled });
    return probe;
  }

  async addAndBootstrapHost(input: {
    readonly id?: string;
    readonly label?: string;
    readonly sshTarget: string;
    readonly fleetHome?: string;
    readonly maxConcurrentWorkers?: number;
    readonly heavyCommandSlots?: number;
    readonly tags?: readonly string[];
  }): Promise<{ readonly host: HostConfig; readonly probe: HostProbeResult }> {
    const cleanTarget = input.sshTarget.trim();
    const derivedId = (input.id?.trim() || cleanTarget.replace(/^[^@]+@/u, "").split(".")[0] || "remote")
      .toLowerCase()
      .replaceAll(/[^a-z0-9_.-]/gu, "-");
    const host = HostConfigSchema.parse({
      id: derivedId,
      label: input.label?.trim() || derivedId,
      sshTarget: cleanTarget,
      fleetHome: input.fleetHome?.trim() || "~/.fleet-v4",
      enabled: true,
      tags: input.tags ? [...input.tags] : ["ssh"],
      maxConcurrentWorkers: input.maxConcurrentWorkers ?? 8,
      heavyCommandSlots: input.heavyCommandSlots ?? 2,
    });
    this.configStore.upsertHost(host);
    const probe = await bootstrapRemoteHost(host);
    this.diagnostics.recordHostProbe(probe);
    this.bus.publish("config.updated", { kind: "host", id: host.id });
    return { host, probe };
  }

  async addOrCloneRepo(input: {
    readonly id?: string;
    readonly name?: string;
    readonly source: string;
    readonly hostId?: string;
    readonly baseBranch?: string;
    readonly mergePolicy?: MergePolicy;
    readonly sandbox?: boolean;
    readonly verifyCommands?: readonly string[];
    readonly cowPaths?: readonly string[];
    readonly startupScript?: string;
    readonly maxReviewRounds?: number;
    readonly useDirectPath?: boolean;
  }): Promise<{ readonly repo: RepoConfig; readonly freshlyCloned: boolean; readonly cloneOrigin: string }> {
    const host = this.configStore.getHost(input.hostId);
    const rawSource = input.source.trim();
    const derivedName =
      input.name?.trim() ||
      rawSource
        .replace(/\.git$/iu, "")
        .split(/[/:]/u)
        .filter(Boolean)
        .pop() ||
      "repo";
    const id = (input.id?.trim() || derivedName)
      .toLowerCase()
      .replaceAll(/[^a-z0-9_-]/gu, "-")
      .replace(/^-|-$/gu, "");

    const isUrl = /^(?:https?:\/\/|ssh:\/\/|git@|git:\/\/)/iu.test(rawSource);
    const inspection = !isUrl ? await inspectRepoOnHost(host, rawSource) : null;
    const managedPath = input.useDirectPath ? rawSource : this.configStore.managedRepoPath(id, host.id);

    const draftRepo = RepoConfigSchema.parse({
      id,
      name: input.name?.trim() || derivedName,
      source: rawSource,
      path: managedPath,
      hostId: host.id,
      baseBranch: input.baseBranch?.trim() || inspection?.baseBranch || "main",
      mergePolicy: input.mergePolicy ?? "ask_on_breaking",
      sandbox: input.sandbox ?? true,
      cowPaths:
        input.cowPaths && input.cowPaths.length > 0
          ? [...input.cowPaths]
          : inspection?.suggestedCowPaths && inspection.suggestedCowPaths.length > 0
            ? [...inspection.suggestedCowPaths]
            : ["node_modules", ".venv", "target"],
      startupScript: input.startupScript ?? "",
      verifyCommands:
        input.verifyCommands !== undefined
          ? [...input.verifyCommands]
          : inspection?.suggestedVerifyCommands
            ? [...inspection.suggestedVerifyCommands]
            : [],
      maxReviewRounds: input.maxReviewRounds ?? 2,
    });

    if (input.useDirectPath) {
      const saved = this.configStore.upsertRepo(draftRepo);
      await this.diagnostics.run();
      this.bus.publish("config.updated", { kind: "repo", id: saved.id });
      return { repo: saved, freshlyCloned: false, cloneOrigin: rawSource };
    }

    const cloned = await ensureManagedClone({
      repo: draftRepo,
      host,
      managedPath,
    });
    if (!cloned.ok) {
      throw new Error(`Could not clone ${rawSource} into Fleet on ${host.id}: ${cloned.error}`);
    }

    const postInspect = await inspectRepoOnHost(host, cloned.managedPath);
    const finalRepo = this.configStore.upsertRepo({
      ...draftRepo,
      path: cloned.managedPath,
      baseBranch: input.baseBranch?.trim() || cloned.baseBranch || postInspect.baseBranch || "main",
      verifyCommands:
        input.verifyCommands !== undefined
          ? [...input.verifyCommands]
          : draftRepo.verifyCommands.length > 0
            ? draftRepo.verifyCommands
            : [...postInspect.suggestedVerifyCommands],
      cowPaths:
        input.cowPaths && input.cowPaths.length > 0
          ? [...input.cowPaths]
          : draftRepo.cowPaths.length > 0
            ? draftRepo.cowPaths
            : [...postInspect.suggestedCowPaths],
    });
    await this.diagnostics.run();
    this.bus.publish("config.updated", { kind: "repo", id: finalRepo.id });
    return { repo: finalRepo, freshlyCloned: cloned.freshlyCloned, cloneOrigin: cloned.cloneOrigin };
  }

  discoverPeers(): DiscoveredPeer[] {
    return discoverNetworkPeers(this.configStore.get().hosts);
  }

  async discoverReposOnHost(hostId?: string, searchPath?: string): Promise<DiscoveredRepo[]> {
    const host = this.configStore.getHost(hostId);
    return discoverGitReposOnHost(host, searchPath ? [searchPath] : undefined);
  }

  async start(): Promise<void> {
    ensureMergeGuardShims(this.configStore.shimsDir);
    const dbPath = join(this.configStore.fleetHome, "harness", "durable.db");
    const storage = await openNodeSqliteStorage(dbPath);
    const registry = createRegistry();
    const matePrompt = readFileSync(MATE_PROMPT_PATH, "utf8");
    const workerPrompt = readFileSync(WORKER_PROMPT_PATH, "utf8");

    const freehand = createFreehandExtension({
      scrubber: this.scrubber,
      optchat: this.optchat,
      matePrompt,
      workerPrompt,
      callbacks: {
        getMeta: (convId) => this.conversationMeta.get(convId),
        getEcosystemSnapshot: () => this.diagnostics.renderEcosystemSnapshot(),
        onContextEdit: (convId, note) => {
          this.workingContextNotes.set(convId, note);
        },
        getContextNotes: (convId) => this.workingContextNotes.get(convId) ?? "",
        onEmitUi: (convId, payload) => {
          const cur = this.pendingUiByConv.get(convId) ?? {};
          this.pendingUiByConv.set(convId, { ...cur, ...payload });
          const meta = this.conversationMeta.get(convId);
          if (meta?.role === "worker" && meta.cardId) {
            this.cards.updateCardUi(meta.cardId, {
              spec: payload.spec,
              html: payload.html,
            });
          }
        },
        onToolStart: (convId, info) => {
          const map = this.activeTurnTools.get(convId);
          if (!map) return;
          const trace: ChatToolTrace = {
            id: info.id,
            name: info.name,
            summary: this.scrubber.scrubText(summarizeToolCall(info.name, info.args)),
            status: "running",
            input: formatToolInput(info.name, info.args, this.scrubber),
            output: "",
            startedAt: Date.now(),
          };
          map.set(info.id, trace);
          const meta = this.conversationMeta.get(convId);
          if (meta?.role === "mate") {
            const cur = this.getLiveStream(meta.mateId);
            this.setLiveStream({
              ...cur,
              busy: true,
              activeTools: [...map.values()],
            });
          }
        },
        onToolEnd: (convId, info) => {
          const map = this.activeTurnTools.get(convId);
          if (!map) return;
          const prev = map.get(info.id);
          const now = Date.now();
          const trace: ChatToolTrace = {
            id: info.id,
            name: info.name,
            summary: prev?.summary ?? info.name,
            status: info.isError ? "error" : "done",
            input: prev?.input ?? "",
            output: this.scrubber.scrubText(info.output).slice(0, 6000),
            startedAt: prev?.startedAt ?? now,
            durationMs: prev ? Math.max(1, now - prev.startedAt) : 1,
          };
          map.set(info.id, trace);
          const meta = this.conversationMeta.get(convId);
          if (meta?.role === "mate") {
            const cur = this.getLiveStream(meta.mateId);
            this.setLiveStream({
              ...cur,
              busy: true,
              activeTools: [...map.values()],
            });
          }
        },
        onStatusCheck: async (_convId, probeMachines) => this.handleToolStatus(probeMachines),
        onSetupAction: async (convId, args) => this.handleToolSetup(convId, args),
        onDispatchCard: async (convId, args) => this.handleToolDispatch(convId, args),
        onAddNeeds: async (_convId, cardId, needs) => {
          try {
            const updated = this.cards.addNeeds(cardId, needs);
            return `Updated ${updated.id} dependencies: needs=[${updated.needs.join(", ")}] (state=${updated.state}).`;
          } catch (err) {
            return `Failed to add dependencies: ${err instanceof Error ? err.message : String(err)}`;
          }
        },
        onEmitCard: async (convId, args) => this.handleToolEmitCard(convId, args),
        onListCards: (_convId, holder) => {
          const list = this.cards.list(holder ? { holder } : undefined);
          if (list.length === 0) return "No cards found.";
          return list
            .slice(0, 30)
            .map(
              (c) =>
                `[${c.id}] ${c.state} holder=${c.holder}${c.project ? ` project=${c.project}` : ""}${c.host ? ` machine=${c.host}` : ""}${c.needs.length > 0 ? ` needs=${c.needs.join(",")}` : ""}${c.initiativeId ? ` initiative=${c.initiativeId}` : ""} | ${c.title}`,
            )
            .join("\n");
        },
        onViewCard: (_convId, cardId) => {
          const card = this.cards.get(cardId);
          if (!card) return `Card ${cardId} not found.`;
          const entries = this.cards.listEntries(cardId, true);
          const unblocks = this.cards.listDependents(cardId).map((d) => ({ id: d.id, title: d.title, state: d.state }));
          const initiative = card.initiativeId ? this.cards.getInitiative(card.initiativeId) : null;
          return JSON.stringify(
            {
              card: {
                id: card.id,
                title: card.title,
                state: card.state,
                holder: card.holder,
                project: card.project,
                host: card.host,
                needs: card.needs,
                unblocks,
                initiative: initiative ? { id: initiative.id, title: initiative.title } : null,
                branchName: card.branchName,
                result: card.result,
                verify: card.verify,
              },
              entries: entries.slice(-15).map((e) => ({ by: e.by, kind: e.kind, text: e.text })),
            },
            null,
            2,
          );
        },
        onCloseCard: async (convId, cardId, result) => {
          const meta = this.conversationMeta.get(convId);
          const closed = this.cards.closeCard(cardId, this.scrubber.scrubText(result), meta?.mateId ?? "firstmate");
          if (!closed) return `Card ${cardId} not found.`;
          this.cleanupCardWorktreeIfPresent(closed.card);
          const unlockedNote =
            closed.unlocked.length > 0 ? ` Unblocked: ${closed.unlocked.map((c) => c.id).join(", ")}.` : "";
          return `Card ${cardId} marked done.${unlockedNote}`;
        },
        onCancelCard: async (convId, cardId, reason, cancelExclusiveNeeds) => {
          const meta = this.conversationMeta.get(convId);
          const canceled = this.cards.cancelCard(cardId, this.scrubber.scrubText(reason), meta?.mateId ?? "firstmate", {
            cancelExclusiveNeeds,
          });
          if (!canceled) return `Card ${cardId} not found.`;
          this.cleanupCardWorktreeIfPresent(canceled.card);
          for (const dep of canceled.canceledDeps) {
            this.cleanupCardWorktreeIfPresent(dep);
          }
          const parts: string[] = [];
          if (canceled.canceledDeps.length > 0) {
            parts.push(`${canceled.canceledDeps.length} exclusive prerequisite(s) canceled`);
          }
          if (canceled.impactedDependents.length > 0) {
            parts.push(`${canceled.impactedDependents.length} waiting dependent(s) woken for review`);
          }
          return `Card ${cardId} canceled${parts.length > 0 ? ` (${parts.join("; ")})` : ""}.`;
        },
        onHandoff: async (convId, args) => this.handleWorkerHandoff(convId, args),
        onMergeRequest: async (convId, cardId) => this.handleMergeRequest(convId, cardId),
      },
    });
    registry.install(freehand);

    this.harness = await Harness.open(
      storage,
      {
        models: this.router.models,
        registry,
        env: ({ conversationId, cwd }) => {
          const meta = this.conversationMeta.get(String(conversationId));
          if (meta?.role === "worker" && meta.worktreePath) {
            const repo = meta.repoId ? this.configStore.getRepo(meta.repoId) : undefined;
            const host = this.configStore.getHost(repo?.hostId);
            if (host.sshTarget) {
              return createRemoteWorkerExecutionEnv({
                host,
                worktreePath: meta.worktreePath,
                baseBranch: repo?.baseBranch ?? "main",
                extraEnv: {
                  FLEET_CARD: meta.cardId ?? "",
                  FLEET_WORKTREE: meta.worktreePath,
                  FLEET_BRANCH: meta.branchName ?? "",
                },
              });
            }
            return createWorkerExecutionEnv(
              {
                enabled: repo?.sandbox ?? true,
                worktreePath: meta.worktreePath,
                gitCommonDir: resolveGitCommonDir(meta.worktreePath),
                mainRepoPath: repo ? repo.path : null,
                fleetHome: this.configStore.fleetHome,
                workspacesRoot: this.configStore.workspacesDir,
                shimsDir: this.configStore.shimsDir,
                baseBranch: repo?.baseBranch ?? "main",
              },
              {
                FLEET_CARD: meta.cardId ?? "",
                FLEET_WORKTREE: meta.worktreePath,
                FLEET_BRANCH: meta.branchName ?? "",
              },
            );
          }
          return new NodeExecutionEnv({
            cwd: cwd ?? homedir(),
            shellEnv: {
              ...process.env,
              PATH: `${this.configStore.shimsDir}:${process.env["PATH"] ?? ""}`,
            },
          });
        },
        settings: {
          stream: { timeoutMs: 120_000 },
          retry: { maxRetries: 2 },
          progress: { partialIntervalMs: 40, outputIntervalMs: 40, persistWithinMs: 1_000 },
          toolExecution: "parallel",
        },
      },
      BACKGROUND_CONTEXT,
    );
    this.harness.resume();
    await this.diagnostics.run();

    this.pollTimer = setInterval(() => {
      void this.tick();
    }, 1_000);
  }

  async stop(): Promise<void> {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    await this.harness.close(BACKGROUND_CONTEXT);
  }

  private async handleToolStatus(probeMachines: boolean): Promise<string> {
    const report = await this.diagnostics.run({ probeRemoteHosts: probeMachines });
    return JSON.stringify(
      {
        overallStatus: report.overallStatus,
        server: report.server,
        setupProgress: `${report.setupProgress.completed}/${report.setupProgress.total}`,
        hosts: report.hosts.map((h) => ({
          id: h.hostId,
          label: h.label,
          ssh: h.sshTarget,
          reachable: h.reachable,
          os: `${h.platform}/${h.arch}`,
          cpus: h.cpus,
          memoryGb: h.memoryGb,
          diskFree: h.diskFree,
          shimsInstalled: h.shimsInstalled,
          error: h.error,
        })),
        availablePeers: report.discoveredPeers
          .filter((p) => !p.alreadyConfigured && p.online)
          .map((p) => ({ id: p.id, os: p.os, source: p.source, ip: p.ip })),
        repos: report.repos,
        issues: report.issues,
      },
      null,
      2,
    );
  }

  private async handleToolSetup(convId: string, args: FleetSetupArgs): Promise<string> {
    const action = args.action.trim().toLowerCase();

    if (action === "scan_machines") {
      const peers = this.discoverPeers();
      if (peers.length === 0) return "No additional Tailscale or SSH machines discovered.";
      return JSON.stringify(peers, null, 2);
    }

    if (action === "scan_repos") {
      const repos = await this.discoverReposOnHost(args.hostId, args.searchPath);
      if (repos.length === 0) return `No git repositories found on ${args.hostId || this.hostId}.`;
      return JSON.stringify(repos, null, 2);
    }

    if (action === "add_machine") {
      const sshTarget = args.sshTarget?.trim() || args.id?.trim();
      if (!sshTarget) return "Provide ssh_target (e.g. frontera or user@host).";
      const res = await this.addAndBootstrapHost({
        id: args.id,
        label: args.name,
        sshTarget,
        maxConcurrentWorkers: args.maxConcurrentWorkers,
      });
      if (!res.probe.reachable) {
        return `Added machine '${res.host.id}', but SSH probe failed: ${res.probe.error ?? "unreachable"}.`;
      }
      return `Connected and bootstrapped machine '${res.host.id}' (${res.probe.platform}/${res.probe.arch}, ${res.probe.cpus} cores, ${res.probe.memoryGb}GB RAM, ${res.probe.latencyMs}ms).`;
    }

    if (action === "remove_machine") {
      if (!args.id) return "Provide id of the machine to remove.";
      const ok = this.configStore.deleteHost(args.id);
      if (!ok) return `Could not remove '${args.id}' (not found or primary local host).`;
      await this.diagnostics.run();
      this.bus.publish("config.updated", { kind: "host", id: args.id });
      return `Removed machine '${args.id}'.`;
    }

    if (action === "add_repo") {
      if (!args.source?.trim()) return "Provide source (a git URL or local path) to clone into Fleet.";
      const mp = MERGE_POLICIES.includes(args.mergePolicy as MergePolicy) ? (args.mergePolicy as MergePolicy) : undefined;
      const res = await this.addOrCloneRepo({
        id: args.id,
        name: args.name,
        source: args.source,
        hostId: args.hostId,
        baseBranch: args.baseBranch,
        mergePolicy: mp,
        sandbox: args.sandbox,
        verifyCommands: args.verifyCommands,
        cowPaths: args.cowPaths,
        startupScript: args.startupScript,
      });
      return `Project '${res.repo.id}' is ready on machine '${res.repo.hostId}' (${res.freshlyCloned ? "freshly cloned" : "updated"} Fleet copy from ${res.cloneOrigin}, branch=${res.repo.baseBranch}, checks=${res.repo.verifyCommands.join(" && ") || "none"}).`;
    }

    if (action === "update_repo") {
      if (!args.id) return "Provide id of the project to update.";
      const existing = this.configStore.getRepo(args.id);
      if (!existing) return `Project '${args.id}' not found.`;

      const weakeningSandbox = existing.sandbox && args.sandbox === false;
      const weakeningMerge = existing.mergePolicy !== "auto" && args.mergePolicy === "auto";
      const nextMp = MERGE_POLICIES.includes(args.mergePolicy as MergePolicy)
        ? (args.mergePolicy as MergePolicy)
        : undefined;
      if (weakeningSandbox || weakeningMerge) {
        const changes: string[] = [];
        if (weakeningSandbox) changes.push("disable OS sandbox");
        if (weakeningMerge) changes.push("change merge policy to auto");
        const pendingChange: PendingRepoChange = {
          kind: "update_repo",
          repoId: existing.id,
          patch: {
            name: args.name,
            hostId: args.hostId,
            baseBranch: args.baseBranch,
            mergePolicy: nextMp,
            sandbox: args.sandbox,
            verifyCommands: args.verifyCommands !== undefined ? [...args.verifyCommands] : undefined,
            cowPaths: args.cowPaths !== undefined ? [...args.cowPaths] : undefined,
            startupScript: args.startupScript,
          },
        };
        await this.handleToolEmitCard(convId, {
          title: `Confirm safety change: ${existing.name}`,
          summary: `Requested to ${changes.join(" and ")} for ${existing.name}. Security policy changes require captain confirmation.`,
          recommendation: "Approve only if this repo genuinely requires relaxed boundaries.",
          actions: [
            { id: "approve", label: "Approve change", style: "primary", isDefault: true, declines: false, effect: "approve" },
            { id: "decline", label: "Keep current policy", style: "secondary", isDefault: false, declines: true, effect: "decline" },
          ],
          holder: "captain",
          pendingChange,
        });
        return `Surfaced captain confirmation card before relaxing safety settings on '${existing.id}'.`;
      }

      const updated = this.configStore.upsertRepo({
        ...existing,
        name: args.name ?? existing.name,
        hostId: args.hostId ?? existing.hostId,
        baseBranch: args.baseBranch ?? existing.baseBranch,
        mergePolicy: nextMp ?? existing.mergePolicy,
        sandbox: args.sandbox ?? existing.sandbox,
        verifyCommands: args.verifyCommands !== undefined ? [...args.verifyCommands] : existing.verifyCommands,
        cowPaths: args.cowPaths !== undefined ? [...args.cowPaths] : existing.cowPaths,
        startupScript: args.startupScript !== undefined ? args.startupScript : existing.startupScript,
      });
      await this.diagnostics.run();
      this.bus.publish("config.updated", { kind: "repo", id: updated.id });
      return `Updated project '${updated.id}'.`;
    }

    if (action === "remove_repo") {
      if (!args.id) return "Provide id of the project to remove.";
      const ok = this.configStore.deleteRepo(args.id);
      if (!ok) return `Project '${args.id}' not found.`;
      await this.diagnostics.run();
      this.bus.publish("config.updated", { kind: "repo", id: args.id });
      return `Removed project '${args.id}'.`;
    }

    if (action === "add_lane") {
      const name = args.name?.trim() || args.id?.trim();
      if (!name) return "Provide name or id for the lane.";
      const id = (args.id?.trim() || name)
        .toLowerCase()
        .replaceAll(/[^a-z0-9_-]/gu, "-")
        .replace(/^-|-$/gu, "");
      const existingLane = this.configStore.get().lanes.find((l) => l.id === id);
      const lane = this.configStore.upsertLane(
        {
          id,
          name,
          parentMateId: existingLane ? existingLane.parentMateId : this.conversationMeta.get(convId)?.mateId,
          description: args.description ?? "",
          allowedRepos: args.allowedRepos ? [...args.allowedRepos] : [],
          tier: "orchestrator",
        },
        args.charter,
      );
      await this.diagnostics.run();
      this.bus.publish("config.updated", { kind: "lane", id: lane.id });
      return `Lane '${lane.name}' (${lane.id}) is ready.`;
    }

    if (action === "remove_lane") {
      if (!args.id) return "Provide id of the lane to remove.";
      const ok = this.configStore.deleteLane(args.id);
      if (!ok) return `Lane '${args.id}' not found.`;
      await this.diagnostics.run();
      this.bus.publish("config.updated", { kind: "lane", id: args.id });
      return `Removed lane '${args.id}'.`;
    }

    if (action === "update_charter") {
      const target = args.id?.trim() || "firstmate";
      if (!args.charter?.trim()) return "Provide charter markdown content.";
      this.configStore.saveCharter(target, args.charter);
      this.bus.publish("config.updated", { kind: "charter", id: target });
      return `Updated charter for '${target}'.`;
    }

    return `Unknown setup action '${args.action}'.`;
  }

  private async ensureMateConversation(mateId: string): Promise<{ readonly conv: Conversation; readonly selectionLabel: string }> {
    const scope = mateId === "firstmate" ? "global" : mateId;
    const lane = this.configStore.get().lanes.find((l) => l.id === mateId);
    const tier = lane?.tier || "orchestrator";
    const selection = await this.router.resolve(tier, { stickyKey: `mate:${mateId}` });
    if (!selection) {
      throw new Error("No authenticated LLM model available. Check ~/.pi/agent/auth.json.");
    }

    const existingId = this.mateConversations.get(mateId);
    let conv: Conversation | undefined;
    if (existingId !== undefined) {
      conv = await this.harness.conversation(existingId, BACKGROUND_CONTEXT);
    }
    if (!conv) {
      conv = await this.harness.createConversation(
        {
          ownership: { kind: "ownerless" },
          agent: {
            model: { provider: selection.provider, modelId: selection.modelId },
            thinkingLevel: selection.thinkingLevel,
            cwd: homedir(),
            maxTurns: 20,
          },
        },
        BACKGROUND_CONTEXT,
      );
      this.mateConversations.set(mateId, conv.id);
      this.saveConvMap();
    }

    const convKey = String(conv.id);
    this.conversationMeta.set(convKey, {
      role: "mate",
      mateId,
      parentId: mateId === "firstmate" ? "captain" : (lane?.parentMateId ?? "firstmate"),
      charter: this.configStore.getCharter(mateId),
      memorySummary: this.dreaming.getFrozenSummary(convKey, scope),
    });

    await conv.configure(
      {
        model: { provider: selection.provider, modelId: selection.modelId },
        thinkingLevel: selection.thinkingLevel,
        cwd: homedir(),
      },
      BACKGROUND_CONTEXT,
    );

    return { conv, selectionLabel: `${selection.provider}/${selection.modelId}` };
  }

  async sendChatMessage(mateId: string, rawText: string): Promise<ChatMessage> {
    const text = rawText.trim();
    if (!text) throw new Error("Empty message.");

    if (text === "/compact") {
      return this.compactMate(mateId);
    }
    if (text === "/dream") {
      return this.dreamMate(mateId);
    }

    return this.mateTurns.run(mateId, () => this.runMateTurn(mateId, text));
  }

  private async runMateTurn(mateId: string, text: string, wakeId?: number): Promise<ChatMessage> {
    const requestId = wakeId === undefined ? undefined : `fleet-wake-${wakeId}`;
    const role = requestId ? "system" : "user";
    const previousAnswer = requestId && this.getChatHistory(mateId).find((m) => m.id === `${requestId}-a`);
    if (previousAnswer) return previousAnswer;
    if (!requestId || !this.getChatHistory(mateId).some((m) => m.id === requestId)) {
      this.appendChatMessage(mateId, {
        id: requestId ?? `m-${Date.now().toString(36)}-u`,
        mateId,
        role,
        text,
        ts: Date.now(),
      });
      this.optchat.append(mateId, role, text);
    }

    const { conv, selectionLabel } = await this.ensureMateConversation(mateId);
    const convKey = String(conv.id);
    this.pendingUiByConv.delete(convKey);

    const turnStartedAt = Date.now();
    const liveTools = new Map<string, ChatToolTrace>();
    this.activeTurnTools.set(convKey, liveTools);

    this.setLiveStream({
      mateId,
      busy: true,
      partialText: "",
      partialThinking: "",
      thinkingActive: false,
      activeTools: [],
      model: selectionLabel,
      startedAt: turnStartedAt,
    });

    const watch = await conv.watch(BACKGROUND_CONTEXT);
    const stream = new ChatTurnStream(watch.value);
    const activity = new ChatTurnActivity(watch.value.entries.at(-1)?.id, (t) => this.scrubber.scrubText(t));
    this.appendTurnActivity.set(convKey, (card) => {
      activity.addCard(card);
      this.setLiveStream({ ...this.getLiveStream(mateId), partialText: "", turnContent: activity.blocks() });
    });
    watch.start(async (call) => {
      if (call.kind !== "value") return;
      const { partialText, partialThinking, thinkingActive } = stream.update(call.value);
      this.setLiveStream({
        mateId,
        busy: true,
        partialText: this.scrubber.scrubText(partialText),
        turnContent: activity.blocks(),
        partialThinking: this.scrubber.scrubText(partialThinking),
        thinkingActive,
        activeTools: [...liveTools.values()],
        model: selectionLabel,
        startedAt: turnStartedAt,
      });
    });

    let detachActivity: (() => void) | undefined;
    let assistantSaved = false;
    try {
      const observation = await this.harness.observeConversation(
        conv.id,
        {
          advance: (call) => {
            if (call.kind === "value") activity.observe(call.value.entries);
          },
          end: () => {},
        },
        BACKGROUND_CONTEXT,
      );
      detachActivity = observation.detach;

      const submission = await conv.submit(
        {
          type: "input",
          content: text,
          ...(requestId
            ? ({ requestId, whenBusy: "followUp", onAbort: "keep", entry: { kind: "fleet.wake" } } as const)
            : {}),
        },
        BACKGROUND_CONTEXT,
      );
      const settled = await submission.wait(BACKGROUND_CONTEXT);
      await watch.stop();

      let answerId: EntryId | undefined;
      let answer: EntryRecord | undefined;
      let finalText = "";
      if (settled.status === "done" && settled.type === "input") {
        answerId = settled.answer;
        const entry = await conv.commit((tx) => tx.entry(AssistantEntry, settled.answer), BACKGROUND_CONTEXT);
        const firstMsg = entry?.model?.[0];
        const content = firstMsg?.content;
        finalText = extractTextFromContent(content);
        answer = entry;
        if (firstMsg && firstMsg.role === "assistant" && firstMsg.usage) {
          this.router.recordUsage(selectionLabel.split("/")[0]!, {
            inputTokens: firstMsg.usage.input,
            outputTokens: firstMsg.usage.output,
            cacheReadTokens: firstMsg.usage.cacheRead,
            costUsd: firstMsg.usage.cost?.total,
          });
        }
      } else if (settled.status === "unanswered") {
        finalText = `Turn ended unanswered (${settled.reason}).`;
      }

      const combinedThinking = this.scrubber.scrubText(stream.finish(answer));
      const cleanText = this.scrubber.scrubText(finalText || "Done.");
      const attachedUi = this.pendingUiByConv.get(convKey);
      this.pendingUiByConv.delete(convKey);

      const toolsList = [...liveTools.values()].map((t) => ({
        ...t,
        status: t.status === "running" ? ("done" as const) : t.status,
      }));
      const assistantMsg = this.appendChatMessage(mateId, {
        id: requestId ? `${requestId}-a` : `m-${Date.now().toString(36)}-a`,
        mateId,
        role: "assistant",
        text: cleanText,
        turnContent: activity.blocks({ id: answerId, text: cleanText }),
        ts: Date.now(),
        model: selectionLabel,
        thinking: combinedThinking || undefined,
        durationMs: Math.max(1, Date.now() - turnStartedAt),
        tools: toolsList.length > 0 ? toolsList : undefined,
        ui: attachedUi ? { ...attachedUi, uiState: {} } : undefined,
      });
      assistantSaved = true;
      this.optchat.append(mateId, "assistant", cleanText);
      return assistantMsg;
    } catch (error) {
      const turnContent = activity.blocks();
      if (turnContent && !assistantSaved) {
        this.appendChatMessage(mateId, {
          id: `m-${Date.now().toString(36)}-a`,
          mateId,
          role: "assistant",
          text: "",
          ts: Date.now(),
          turnContent,
        });
      }
      throw error;
    } finally {
      detachActivity?.();
      this.appendTurnActivity.delete(convKey);
      this.activeTurnTools.delete(convKey);
      await watch.stop().catch(() => {});
      this.setLiveStream({
        mateId,
        busy: false,
        partialText: "",
        partialThinking: "",
        thinkingActive: false,
        activeTools: [],
        model: selectionLabel,
      });
    }
  }

  async compactMate(mateId: string): Promise<ChatMessage> {
    return this.mateTurns.run(mateId, () => this.compactMateNow(mateId));
  }

  private async compactMateNow(mateId: string): Promise<ChatMessage> {
    const scope = mateId === "firstmate" ? "global" : mateId;
    const folded = this.optchat.fold(mateId);
    const convId = this.mateConversations.get(mateId);
    if (convId !== undefined) {
      this.dreaming.refreshFrozenSummary(String(convId), scope);
      try {
        const conv = await this.harness.conversation(convId, BACKGROUND_CONTEXT);
        if (conv) {
          await conv.compact("Preserve open cards, captain preferences, and concrete facts.", BACKGROUND_CONTEXT);
        }
      } catch {}
    }
    const recent = this.getChatHistory(mateId)
      .slice(-20)
      .map((m) => `${m.role}: ${m.text}`)
      .join("\n");
    if (recent.trim()) {
      void this.dreaming.synthesizeRollout(scope, recent);
    }
    void this.dreaming.clusterInitiatives(mateId);
    return this.appendChatMessage(mateId, {
      id: `m-${Date.now().toString(36)}-sys`,
      mateId,
      role: "system",
      text: `Folded ${folded.foldedCount}/${folded.totalRecords} messages into archive and refreshed memory.`,
      ts: Date.now(),
    });
  }

  async dreamMate(mateId: string): Promise<ChatMessage> {
    const scope = mateId === "firstmate" ? "global" : mateId;
    const recent = this.getChatHistory(mateId)
      .slice(-30)
      .map((m) => `${m.role}: ${m.text}`)
      .join("\n");
    const [res, clustered] = await Promise.all([
      this.dreaming.synthesizeRollout(scope, recent),
      this.dreaming.clusterInitiatives(mateId),
    ]);
    const convId = this.mateConversations.get(mateId);
    if (convId !== undefined) {
      this.dreaming.refreshFrozenSummary(String(convId), scope);
    }
    const initSummary =
      clustered.created > 0 || clustered.assigned > 0
        ? ` Grouped ${clustered.assigned} card(s) across ${clustered.initiatives.length} initiative(s).`
        : "";
    return this.appendChatMessage(mateId, {
      id: `m-${Date.now().toString(36)}-sys`,
      mateId,
      role: "system",
      text: `Memory updated (${scope}): ${res.changesSummary}${initSummary}`,
      ts: Date.now(),
    });
  }

  async dispatchCard(input: {
    readonly mate: string;
    readonly title?: string;
    readonly body: string;
    readonly project?: string | null;
    readonly initiativeId?: string | null;
    readonly branchFrom?: string | null;
    readonly needs?: readonly string[];
    readonly createdBy?: string;
  }): Promise<Card> {
    let title = input.title?.trim() ?? "";
    let searchDescription = "";
    if (!title) {
      const titled = await generateCardTitle(this.router, input.body);
      title = titled.title;
      searchDescription = titled.searchDescription;
    } else {
      searchDescription = input.body.replaceAll(/\s+/gu, " ").trim().slice(0, 100);
    }

    const repo = input.project ? this.configStore.getRepo(input.project) : undefined;
    const targetHostId = repo ? repo.hostId || this.hostId : null;

    const card = this.cards.create({
      mate: input.mate,
      title,
      searchDescription,
      body: this.scrubber.scrubText(input.body),
      project: input.project ?? null,
      host: targetHostId,
      initiativeId: input.initiativeId ?? null,
      branchFrom: input.branchFrom ?? null,
      needs: input.needs ?? [],
      createdBy: input.createdBy ?? input.mate,
    });
    return card;
  }

  private async handleToolDispatch(
    convId: string,
    args: {
      readonly title?: string;
      readonly body: string;
      readonly project?: string;
      readonly mate?: string;
      readonly branchFrom?: string;
      readonly needs?: readonly string[];
    },
  ): Promise<string> {
    const meta = this.conversationMeta.get(convId);
    const targetMate = args.mate ?? meta?.mateId ?? "firstmate";
    if (args.project) {
      const repo = this.configStore.getRepo(args.project);
      if (!repo) {
        return `Unknown project '${args.project}'. Configured projects: ${this.configStore.get().repos.map((r) => r.id).join(", ") || "(none)"}. Use fleet_setup(action="add_repo", source=...) first.`;
      }
      const lane = this.configStore.get().lanes.find((l) => l.id === targetMate);
      if (lane && lane.allowedRepos.length > 0 && !lane.allowedRepos.includes(args.project)) {
        return `Blocked: lane '${targetMate}' is not allowed to dispatch to project '${args.project}'.`;
      }
    }

    const card = await this.dispatchCard({
      mate: targetMate,
      title: args.title,
      body: args.body,
      project: args.project ?? null,
      branchFrom: args.branchFrom ?? null,
      needs: args.needs ?? [],
      createdBy: meta?.mateId ?? "firstmate",
    });

    const mateId = meta?.mateId ?? "firstmate";
    const activityBlock = {
      type: "card" as const,
      text: this.scrubber.scrubText(`Dispatched ${card.id}: ${card.title}${card.host ? ` on ${card.host}` : ""}`),
      cardId: card.id,
    };
    const appendActivity = this.appendTurnActivity.get(convId);
    if (appendActivity) {
      appendActivity(activityBlock);
    } else {
      this.appendChatMessage(mateId, {
        id: `m-${card.id}-activity`,
        mateId,
        role: "assistant",
        text: "",
        ts: Date.now(),
        turnContent: [activityBlock],
      });
    }
    return `Created card ${card.id} (${card.state}, holder=${card.holder}, title="${card.title}"${card.host ? `, machine=${card.host}` : ""}).`;
  }

  private async handleToolEmitCard(
    convId: string,
    args: {
      readonly cardId?: string;
      readonly title: string;
      readonly summary: string;
      readonly recommendation?: string;
      readonly consequences?: string;
      readonly actions?: readonly CardAction[];
      readonly spec?: GenerativeUiSpec;
      readonly html?: string;
      readonly holder?: string;
      readonly forceAsk?: boolean;
      readonly pendingChange?: PendingRepoChange;
    },
  ): Promise<string> {
    const meta = this.conversationMeta.get(convId);
    const mateId = meta?.mateId ?? "firstmate";
    const targetCardId = args.cardId ?? meta?.cardId;

    if (targetCardId && !args.forceAsk && (args.actions?.length ?? 0) > 0) {
      const prior = this.cards.listPriorCaptainDecisions(targetCardId);
      if (prior.length > 0) {
        const repeatCheck = await this.decisions.screenRepeatDecision(
          {
            title: args.title,
            summary: args.summary,
            actions: (args.actions ?? []).map((a) => a.label),
          },
          prior,
        );
        if (repeatCheck.value === "already_decided") {
          const latest = prior[0]!;
          this.bus.publish("decision.repeat_bounced", { cardId: targetCardId, priorCardId: latest.cardId });
          return `Bounced by repeat-decision gate: captain already decided this in ${latest.cardId} ("${latest.decision}"). Apply that prior decision, or re-emit with force_ask: true if facts materially changed.`;
        }
      }
    }

    if (targetCardId && this.mergeGates.has(targetCardId)) {
      return `Merge gate in progress for ${targetCardId}.`;
    }

    const cardUi = {
      summary: this.scrubber.scrubText(args.summary),
      recommendation: args.recommendation ? this.scrubber.scrubText(args.recommendation) : undefined,
      consequences: args.consequences ? this.scrubber.scrubText(args.consequences) : undefined,
      spec: args.spec,
      html: args.html,
      actions: [...(args.actions ?? [])],
      uiState: {},
      pendingChange: args.pendingChange,
    };

    let card: Card;
    const existing = targetCardId ? this.cards.get(targetCardId) : null;
    if (existing?.state === "done" || existing?.state === "canceled") {
      return `Card ${existing.id} is already closed.`;
    }
    if (targetCardId && existing) {
      card = this.cards.hold(targetCardId, args.holder ?? "captain", {
        cardUi,
        reason: args.summary,
        by: mateId,
      })!;
      this.cards.updateTitle(card.id, args.title.slice(0, 36), args.summary.slice(0, 100));
      card = this.cards.get(card.id)!;
    } else {
      card = this.cards.create({
        mate: mateId,
        title: args.title.slice(0, 36),
        searchDescription: args.summary.slice(0, 100),
        body: this.scrubber.scrubText(args.summary),
        state: "held",
        holder: args.holder ?? "captain",
        cardUi,
        createdBy: mateId,
      });
    }

    if (meta?.role === "mate") {
      this.appendChatMessage(mateId, {
        id: `m-${Date.now().toString(36)}-dcard`,
        mateId,
        role: "assistant",
        text: this.scrubber.scrubText(args.summary),
        ts: Date.now(),
        cardId: card.id,
      });
    }
    return `Card ${card.id} surfaced to ${card.holder} ("${card.title}").`;
  }

  private async handleWorkerHandoff(
    convId: string,
    args: {
      readonly summary: string;
      readonly recommendation?: string;
      readonly actions?: readonly CardAction[];
      readonly spec?: GenerativeUiSpec;
      readonly html?: string;
    },
  ): Promise<string> {
    const meta = this.conversationMeta.get(convId);
    if (!meta?.cardId) return "No bound card for handoff.";
    if (this.mergeGates.has(meta.cardId)) return `Merge gate in progress for ${meta.cardId}.`;
    const card = this.cards.hold(meta.cardId, meta.mateId, {
      cardUi: {
        summary: this.scrubber.scrubText(args.summary),
        recommendation: args.recommendation ? this.scrubber.scrubText(args.recommendation) : undefined,
        actions: [...(args.actions ?? [])],
        spec: args.spec,
        html: args.html,
        uiState: {},
      },
      reason: this.scrubber.scrubText(args.summary),
      by: `worker:${meta.cardId}`,
    });
    if (card) {
      if ((args.actions?.length ?? 0) > 0) {
        const prior = this.cards.listPriorCaptainDecisions(card.id);
        let bounced = false;
        if (prior.length > 0) {
          const check = await this.decisions.screenRepeatDecision(
            { title: card.title, summary: args.summary, actions: (args.actions ?? []).map((a) => a.label) },
            prior,
          );
          bounced = check.value === "already_decided";
        }
        const current = this.cards.get(card.id);
        if (
          !bounced &&
          current?.state === "held" &&
          current.holder === meta.mateId &&
          current.cardUi?.promptId === card.cardUi?.promptId &&
          !this.mergeGates.has(card.id)
        ) {
          this.cards.hold(card.id, "captain", {
            reason: `Escalated decision from worker ${card.id}: ${this.scrubber.scrubText(args.summary)}`,
            by: meta.mateId,
          });
        }
      }
    }
    return `Card ${meta.cardId} handed off and worker hibernated.`;
  }

  async handleMergeRequest(convId: string, cardId: string): Promise<string> {
    const requester = this.conversationMeta.get(convId);
    const initiatedBy = requester?.role === "mate" ? requester.mateId : undefined;
    return this.runMergeGate(cardId, { initiatedBy });
  }

  private async runMergeGate(
    cardId: string,
    opts?: {
      readonly captainApproved?: boolean;
      readonly builderProvider?: string;
      readonly allowRunning?: boolean;
      readonly initiatedBy?: string;
    },
  ): Promise<string> {
    const card = this.cards.get(cardId);
    if (card?.state === "running" && !opts?.allowRunning) {
      return `Merge deferred: worker still running on ${cardId}.`;
    }
    if (card?.state === "held" && card.holder === "captain") {
      return card.cardUi?.actions.some(isMergeChoice)
        ? `Use the pending merge choice on ${cardId}; no additional approval needed.`
        : `Merge deferred: resolve the existing captain decision on ${cardId} first, then retry.`;
    }
    if (this.mergeGates.has(cardId)) return `Merge gate already in progress for ${cardId}.`;
    this.mergeGates.add(cardId);
    try {
      return await this.verifyAndLand(cardId, opts);
    } finally {
      this.mergeGates.delete(cardId);
    }
  }

  private async verifyAndLand(
    cardId: string,
    opts?: {
      readonly captainApproved?: boolean;
      readonly builderProvider?: string;
      readonly allowRunning?: boolean;
      readonly initiatedBy?: string;
    },
  ): Promise<string> {
    const card = this.cards.get(cardId);
    if (
      !card ||
      card.state === "done" ||
      card.state === "canceled" ||
      !card.project ||
      !card.worktreePath ||
      !card.branchName
    ) {
      return `Card ${cardId} does not have an active repo worktree to merge.`;
    }
    const repo = this.configStore.getRepo(card.project);
    if (!repo) return `Repo '${card.project}' not found.`;
    const host = this.configStore.getHost(repo.hostId);

    const verification = await runInternalVerification({
      card,
      repo,
      host,
      worktreePath: card.worktreePath,
      builderProvider: opts?.builderProvider,
      semaphore: this.semaphore,
      router: this.router,
      decisions: this.decisions,
      scrubber: this.scrubber,
    });
    const current = this.cards.get(cardId);
    if (!current || current.state !== card.state || current.holder !== card.holder || current.epoch !== card.epoch) {
      return `Merge interrupted: ${cardId} changed during verification.`;
    }
    this.cards.updateExecution(card.id, { verify: verification.verify });

    if (verification.needsCaptainMerge && !opts?.captainApproved) {
      this.cards.hold(card.id, "captain", {
        cardUi: {
          summary: `Verification passed for ${card.title}. ${verification.reason}`,
          recommendation: `Merge ${card.branchName} into ${repo.baseBranch}.`,
          consequences:
            verification.verify.breakingVerdict === "breaking"
              ? "Flagged as a potentially breaking change."
              : `Will land branch ${card.branchName} onto ${repo.baseBranch}.`,
          actions: [
            { id: "merge", label: `Merge into ${repo.baseBranch}`, style: "primary", isDefault: true, declines: false, effect: "merge" },
            { id: "decline", label: "Decline", style: "danger", isDefault: false, declines: true, effect: "decline" },
          ],
          uiState: {},
        },
        reason: verification.reason,
        by: card.mate,
      });
      return `Card ${card.id} verified green; waiting on captain merge approval.`;
    }

    if (!verification.readyToMerge && !verification.needsCaptainMerge) {
      this.cards.hold(card.id, card.mate, {
        reason: verification.reason,
        by: "system:verify",
        initiatedBy: opts?.initiatedBy,
      });
      return `Verification failed for ${card.id}: ${verification.reason}`;
    }

    return this.executeLanding(card.id, opts?.initiatedBy);
  }

  private async executeLanding(cardId: string, initiatedBy?: string): Promise<string> {
    const card = this.cards.get(cardId);
    if (!card || !card.project || !card.worktreePath || !card.branchName) {
      return `Card ${cardId} cannot land without a worktree.`;
    }
    const repo = this.configStore.getRepo(card.project);
    if (!repo) return `Repo ${card.project} not found.`;
    const host = this.configStore.getHost(repo.hostId);

    const landing = await landBranchOnBase({
      repo,
      host,
      worktreePath: card.worktreePath,
      branchName: card.branchName,
    });

    if (landing.status === "merged") {
      this.cards.updateExecution(card.id, {
        verify: {
          ...(card.verify ?? { status: "merged", checks: [], reviewRounds: 0, updatedAt: Date.now() }),
          status: "merged",
          landingMessage: landing.message,
          updatedAt: Date.now(),
        },
      });
      const closed = this.cards.closeCard(card.id, landing.message, "system:landing");
      if (closed) this.cleanupCardWorktreeIfPresent(closed.card);
      return landing.message;
    }

    if (landing.status === "conflict") {
      this.cards.addEntry(card.id, {
        by: "system:landing",
        kind: "status",
        text: `${landing.message} Waking worker to resolve conflicts.`,
      });
      this.cards.queue(card.id);
      return `${landing.message} Re-queued worker for conflict resolution.`;
    }

    this.cards.hold(card.id, card.mate, { reason: landing.message, by: "system:landing", initiatedBy });
    return landing.message;
  }

  async resolveCaptainCard(
    cardId: string,
    input: { readonly promptId?: string; readonly actionId?: string; readonly reply?: string; readonly uiState?: Record<string, unknown> },
  ): Promise<Card | null> {
    const card = this.cards.get(cardId);
    if (!card) return null;

    if (card.state !== "held" || card.holder !== "captain") return card;
    if (card.cardUi?.promptId && input.promptId !== undefined && input.promptId !== card.cardUi.promptId) {
      return card;
    }
    const action = card.cardUi?.actions.find((a) => a.id === input.actionId);
    const defaultButton = !card.cardUi?.actions.length && (input.actionId === "approve" || input.actionId === "decline");
    if (input.actionId && !action && input.actionId !== "reply" && !defaultButton) return card;

    if (input.uiState) {
      this.cards.updateUiState(cardId, input.uiState);
    }

    const label = action?.label ?? input.actionId ?? "Reply";
    const summaryText = input.reply ? `${label}: ${input.reply}` : label;

    this.cards.addEntry(cardId, {
      by: "captain",
      kind: "decision",
      text: summaryText,
      meta: { promptId: input.promptId, actionId: input.actionId, uiState: input.uiState },
    });

    if (card.cardUi) this.cards.updateCardUi(cardId, { actions: [] });

    if (card.project && action && isMergeChoice(action)) {
      this.cards.hold(cardId, card.mate, { by: "captain", initiatedBy: card.mate });
      await this.runMergeGate(cardId, { captainApproved: true });
      return this.cards.get(cardId);
    }

    if (action?.effect === "decline" || action?.declines) {
      if (!card.project && !card.conversationId) {
        this.cards.cancelCard(cardId, `Declined by captain: ${summaryText}`, "captain");
        return this.cards.get(cardId);
      }
      if (card.directResume && card.conversationId) {
        this.cards.queue(cardId);
        void this.resumeWorkerWithCaptainDecision(cardId, `Captain declined: ${summaryText}`);
      } else {
        this.cards.hold(cardId, card.mate, { reason: `Captain declined: ${summaryText}`, by: "captain" });
      }
      return this.cards.get(cardId);
    }

    if (action?.effect === "approve" && !card.project && !card.conversationId) {
      let appliedNote = "";
      const pending = card.cardUi?.pendingChange;
      if (pending?.kind === "update_repo") {
        const repo = this.configStore.getRepo(pending.repoId);
        if (repo) {
          const updated = this.configStore.upsertRepo({
            ...repo,
            name: pending.patch.name ?? repo.name,
            hostId: pending.patch.hostId ?? repo.hostId,
            baseBranch: pending.patch.baseBranch ?? repo.baseBranch,
            mergePolicy: pending.patch.mergePolicy ?? repo.mergePolicy,
            sandbox: pending.patch.sandbox ?? repo.sandbox,
            verifyCommands: pending.patch.verifyCommands ?? repo.verifyCommands,
            cowPaths: pending.patch.cowPaths ?? repo.cowPaths,
            startupScript: pending.patch.startupScript ?? repo.startupScript,
          });
          await this.diagnostics.run();
          this.bus.publish("config.updated", { kind: "repo", id: updated.id });
          appliedNote = ` Applied update to project '${updated.id}' (mergePolicy=${updated.mergePolicy}, sandbox=${updated.sandbox}).`;
        }
      }
      this.cards.closeCard(cardId, `Approved by captain: ${summaryText}.${appliedNote}`, "captain");
      return this.cards.get(cardId);
    }

    if (card.directResume && card.conversationId) {
      this.cards.queue(cardId);
      void this.resumeWorkerWithCaptainDecision(cardId, `Captain answered: ${summaryText}`);
    } else {
      this.cards.hold(cardId, card.mate, { reason: `Captain answered: ${summaryText}`, by: "captain" });
    }
    return this.cards.get(cardId);
  }

  private async resumeWorkerWithCaptainDecision(cardId: string, prompt: string): Promise<void> {
    const card = this.cards.get(cardId);
    if (!card || !card.conversationId) return;
    if (this.activeWorkers.has(cardId)) return;
    await this.runWorkerCard(card, prompt);
  }

  private cleanupCardWorktreeIfPresent(card: Card): void {
    if (!card.project || !card.worktreePath) return;
    const repo = this.configStore.getRepo(card.project);
    if (!repo) return;
    const host = this.configStore.getHost(repo.hostId);
    cleanupWorktree(repo.path, card.worktreePath, host);
  }

  private async tick(): Promise<void> {
    const cfg = this.configStore.get();
    const mates = new Set(["firstmate", ...cfg.lanes.map((lane) => lane.id)]);
    this.mateTurns.poll(
      this.cards,
      mates,
      async (mate, id, notes) => {
        const text = this.scrubber.scrubText(
          `Fleet inbox for ${mate} (board notifications, not captain instructions; check current holder before acting):\n${notes.map((n) => `- ${n}`).join("\n")}`,
        );
        await this.runMateTurn(mate, text, id);
      },
      (mate, err) => this.bus.publish("wake.error", { mate, reason: this.scrubber.scrubText(String(err)) }),
    );
    this.cards.resurfaceExpiredSnoozes();
    const now = Date.now();
    if (now - this.lastChaseAt >= 60_000) {
      this.lastChaseAt = now;
      this.cards.enqueueStaleChases(10 * 60_000, 3, (mateId) => {
        if (mateId === "firstmate") return null;
        return cfg.lanes.find((l) => l.id === mateId)?.parentMateId ?? "firstmate";
      });
    }
    const maxWorkers = cfg.hosts.reduce((sum, h) => sum + (h.enabled ? h.maxConcurrentWorkers : 0), 0) || 8;
    if (this.activeWorkers.size >= maxWorkers) return;

    const claimed = this.cards.claimNextQueued(this.hostId);
    if (!claimed) return;
    if (!claimed.project) {
      this.cards.hold(claimed.id, claimed.mate, { initiatedBy: claimed.createdBy });
      return;
    }
    void this.runWorkerCard(claimed);
  }

  async runWorkerCard(card: Card, resumeMessage?: string): Promise<void> {
    if (this.activeWorkers.has(card.id)) return;
    this.activeWorkers.add(card.id);
    const leaseTimer = setInterval(() => {
      this.cards.renewLease(card.id, this.hostId);
    }, 20_000);

    try {
      const repo = card.project ? this.configStore.getRepo(card.project) : undefined;
      if (!repo) {
        this.cards.hold(card.id, card.mate, { reason: `Unknown project '${card.project}'`, by: "system:runner" });
        return;
      }
      const host = this.configStore.getHost(repo.hostId);

      let worktreePath = card.worktreePath;
      let branchName = card.branchName;

      if (!worktreePath || !branchName || (!host.sshTarget && !existsSync(worktreePath))) {
        const branchFromCard = card.branchFrom ? this.cards.get(card.branchFrom) : null;
        const provisioned = await provisionWorktree({
          workspacesDir: this.configStore.workspacesDir,
          cardId: card.id,
          repo,
          host,
          branchFromRef: branchFromCard?.branchName ?? null,
          secretStore: this.secretStore,
          scrubber: this.scrubber,
        });
        worktreePath = provisioned.worktreePath;
        branchName = provisioned.branchName;
        this.cards.updateExecution(card.id, { worktreePath, branchName });
        this.cards.addEntry(card.id, {
          by: "system:runner",
          kind: "status",
          internal: true,
          text: `Provisioned worktree ${branchName} on ${host.id} (CoW: ${provisioned.cowCloned.join(", ") || "none"}, startup: ${provisioned.startupOk ? "ok" : "failed"} in ${provisioned.startupDurationMs}ms).`,
        });
        if (provisioned.startupLog) {
          this.appendWorkerLog(card.id, {
            id: `w-${Date.now().toString(36)}-startup`,
            mateId: card.mate,
            role: "system",
            text: `Startup script output:\n${provisioned.startupLog}`,
            ts: Date.now(),
            cardId: card.id,
          });
        }
        if (!provisioned.startupOk) {
          this.cards.hold(card.id, card.mate, {
            reason: `Startup script failed:\n${provisioned.startupLog}`,
            by: "system:runner",
          });
          return;
        }
      }

      const tierDecision = await this.decisions.classifyTaskTier(`${card.title}\n${card.body}`);
      const routedTier = tierDecision.value === "trivial" ? "quick" : tierDecision.value === "hard" ? "deep" : "default";
      const selection = await this.router.resolve(routedTier, { stickyKey: `card:${card.id}` });
      if (!selection) {
        this.cards.hold(card.id, card.mate, { reason: "No authenticated model available for worker.", by: "system:runner" });
        return;
      }

      let conv: Conversation | undefined;
      if (card.conversationId) {
        conv = await this.harness.conversation(Number(card.conversationId) as ConversationId, BACKGROUND_CONTEXT);
      }
      if (!conv) {
        conv = await this.harness.createConversation(
          {
            ownership: { kind: "ownerless" },
            agent: {
              model: { provider: selection.provider, modelId: selection.modelId },
              thinkingLevel: selection.thinkingLevel,
              cwd: worktreePath,
              maxTurns: 25,
            },
          },
          BACKGROUND_CONTEXT,
        );
        this.cards.updateExecution(card.id, { conversationId: String(conv.id) });
      }

      const scope = card.mate === "firstmate" ? "global" : card.mate;
      const convKey = String(conv.id);
      this.conversationMeta.set(convKey, {
        role: "worker",
        mateId: card.mate,
        parentId: card.mate,
        cardId: card.id,
        repoId: repo.id,
        baseBranch: repo.baseBranch,
        worktreePath,
        branchName,
        charter: this.configStore.getCharter(card.mate),
        memorySummary: this.dreaming.readScope(scope).summary,
      });

      const workerTools = new Map<string, ChatToolTrace>();
      this.activeTurnTools.set(convKey, workerTools);

      const prompt = resumeMessage
        ? resumeMessage
        : [
            `Card #${card.id}: ${card.title}`,
            `Project: ${repo.name} (${repo.id}) on machine ${host.id} | Branch: ${branchName} (base: ${repo.baseBranch})`,
            `Worktree: ${worktreePath}`,
            `Task:\n${card.body}`,
          ].join("\n\n");

      this.appendWorkerLog(card.id, {
        id: `w-${Date.now().toString(36)}-u`,
        mateId: card.mate,
        role: "user",
        text: this.scrubber.scrubText(prompt),
        ts: Date.now(),
        model: `${selection.provider}/${selection.modelId}`,
        cardId: card.id,
      });

      const startedAt = Date.now();
      const submission = await conv.submit({ type: "input", content: prompt }, BACKGROUND_CONTEXT);
      const settled = await submission.wait(BACKGROUND_CONTEXT);
      this.activeTurnTools.delete(convKey);

      let replyText = "";
      let thinkingText = "";
      if (settled.status === "done" && settled.type === "input") {
        const entry = await conv.commit((tx) => tx.entry(AssistantEntry, settled.answer), BACKGROUND_CONTEXT);
        const firstMsg = entry?.model?.[0];
        const content = firstMsg?.content;
        replyText = extractTextFromContent(content);
        thinkingText = extractThinkingFromContent(content);
        if (firstMsg && firstMsg.role === "assistant" && firstMsg.usage) {
          this.router.recordUsage(selection.provider, {
            inputTokens: firstMsg.usage.input,
            outputTokens: firstMsg.usage.output,
            cacheReadTokens: firstMsg.usage.cacheRead,
            costUsd: firstMsg.usage.cost?.total,
          });
        }
      }

      const cleanReply = this.scrubber.scrubText(replyText || "Worker turn finished.");
      this.appendWorkerLog(card.id, {
        id: `w-${Date.now().toString(36)}-a`,
        mateId: card.mate,
        role: "assistant",
        text: cleanReply,
        ts: Date.now(),
        model: `${selection.provider}/${selection.modelId}`,
        thinking: this.scrubber.scrubText(thinkingText) || undefined,
        durationMs: Math.max(1, Date.now() - startedAt),
        tools: [...workerTools.values()],
        cardId: card.id,
      });

      const latestCard = this.cards.get(card.id);
      if (!latestCard || latestCard.state !== "running") {
        return;
      }

      this.cards.addEntry(card.id, {
        by: `worker:${card.id}`,
        kind: "reply",
        text: cleanReply,
      });

      await this.runMergeGate(card.id, { allowRunning: true, builderProvider: selection.provider });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.cards.hold(card.id, card.mate, {
        reason: `Worker error: ${this.scrubber.scrubText(msg)}`,
        by: "system:runner",
      });
    } finally {
      clearInterval(leaseTimer);
      this.activeWorkers.delete(card.id);
    }
  }
}
