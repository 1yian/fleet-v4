import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  AssistantEntry,
  createRegistry,
  Harness,
  type Conversation,
  type ConversationId,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { EventBus } from "../board/bus.ts";
import type { CardStore } from "../board/store.ts";
import { generateCardTitle } from "../board/titler.ts";
import type { Card, CardAction, GenerativeUiSpec } from "../board/types.ts";
import type { ConfigStore } from "../config/store.ts";
import type { DecisionLayer } from "../decisions/decide.ts";
import type { DreamingService } from "../memory/dreaming.ts";
import type { ModelRouter } from "../router/modelRouter.ts";
import {
  createWorkerExecutionEnv,
  ensureMergeGuardShims,
  resolveGitCommonDir,
} from "../runner/sandbox.ts";
import type { HostSemaphore } from "../runner/semaphore.ts";
import { landBranchOnBase, runInternalVerification } from "../runner/verify.ts";
import { cleanupWorktree, provisionWorktree } from "../runner/worktree.ts";
import type { SecretScrubber } from "../security/secretScrubber.ts";
import type { SecretStore } from "../security/secretStore.ts";
import { createFreehandExtension, type ConversationMeta } from "./freehand.ts";
import { OptChatArchive } from "./optchat.ts";

const MATE_PROMPT_PATH = resolve(import.meta.dirname, "../../prompts/mate.md");
const WORKER_PROMPT_PATH = resolve(import.meta.dirname, "../../prompts/worker.md");

export interface ChatToolTrace {
  readonly id: string;
  readonly name: string;
  readonly status: "running" | "done" | "error";
  readonly inputPreview: string;
  readonly outputPreview: string;
}

export interface ChatMessage {
  readonly id: string;
  readonly mateId: string;
  readonly role: "user" | "assistant" | "system";
  readonly text: string;
  readonly ts: number;
  readonly model?: string;
  readonly tools?: ChatToolTrace[];
  readonly ui?: { readonly spec?: GenerativeUiSpec; readonly html?: string; readonly uiState?: Record<string, unknown> };
  readonly cardId?: string;
}

export interface LiveStreamState {
  readonly mateId: string;
  readonly busy: boolean;
  readonly partialText: string;
  readonly activeTools: ChatToolTrace[];
  readonly model?: string;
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
  readonly optchat: OptChatArchive;
  private harness!: Harness;
  private readonly mateConversations = new Map<string, ConversationId>();
  private readonly conversationMeta = new Map<string, ConversationMeta>();
  private readonly workingContextNotes = new Map<string, string>();
  private readonly pendingUiByConv = new Map<string, { spec?: GenerativeUiSpec; html?: string }>();
  private readonly chatMessages = new Map<string, ChatMessage[]>();
  private readonly liveStreams = new Map<string, LiveStreamState>();
  private readonly activeWorkers = new Set<string>();
  private readonly workerLogByCard = new Map<string, ChatMessage[]>();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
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
    this.optchat = new OptChatArchive(deps.configStore.fleetHome);
    this.chatLogDir = join(deps.configStore.fleetHome, "harness", "chats");
    this.convMapPath = join(deps.configStore.fleetHome, "harness", "conversations.json");
    mkdirSync(this.chatLogDir, { recursive: true });
    this.hostId = deps.configStore.get().hosts[0]?.id ?? "local";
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
        activeTools: [],
      }
    );
  }

  private setLiveStream(state: LiveStreamState): void {
    this.liveStreams.set(state.mateId, state);
    this.bus.publish("chat.stream", { stream: state });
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
        onDispatchCard: async (convId, args) => this.handleToolDispatch(convId, args),
        onEmitCard: async (convId, args) => this.handleToolEmitCard(convId, args),
        onListCards: (_convId, holder) => {
          const list = this.cards.list(holder ? { holder } : undefined);
          if (list.length === 0) return "No cards found.";
          return list
            .slice(0, 30)
            .map(
              (c) =>
                `[${c.id}] ${c.state} holder=${c.holder}${c.project ? ` repo=${c.project}` : ""}${c.parentId ? ` parent=${c.parentId}` : ""} | ${c.title}`,
            )
            .join("\n");
        },
        onViewCard: (_convId, cardId) => {
          const card = this.cards.get(cardId);
          if (!card) return `Card ${cardId} not found.`;
          const entries = this.cards.listEntries(cardId, true);
          return JSON.stringify(
            {
              card: {
                id: card.id,
                title: card.title,
                state: card.state,
                holder: card.holder,
                project: card.project,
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
          if (closed.wokenParent) {
            void this.wakeMateForCard(closed.wokenParent, `All child cards of ${closed.wokenParent.id} have finished.`);
          }
          return `Card ${cardId} marked done.`;
        },
        onCancelCard: async (convId, cardId, reason) => {
          const meta = this.conversationMeta.get(convId);
          const canceled = this.cards.cancelCard(cardId, this.scrubber.scrubText(reason), meta?.mateId ?? "firstmate");
          if (!canceled) return `Card ${cardId} not found.`;
          this.cleanupCardWorktreeIfPresent(canceled.card);
          for (const child of canceled.canceledChildren) {
            this.cleanupCardWorktreeIfPresent(child);
          }
          return `Card ${cardId} canceled (${canceled.canceledChildren.length} children canceled).`;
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
            cwd: cwd ?? process.cwd(),
            shellEnv: {
              ...process.env,
              PATH: `${this.configStore.shimsDir}:${process.env["PATH"] ?? ""}`,
            },
          });
        },
        settings: {
          stream: { timeoutMs: 120_000 },
          retry: { maxRetries: 2 },
          progress: { partialIntervalMs: 80, outputIntervalMs: 80, persistWithinMs: 1_000 },
          toolExecution: "parallel",
        },
      },
      BACKGROUND_CONTEXT,
    );
    this.harness.resume();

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
            cwd: process.cwd(),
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
      parentId: mateId === "firstmate" ? "captain" : "firstmate",
      charter: this.configStore.getCharter(mateId),
      memorySummary: this.dreaming.getFrozenSummary(convKey, scope),
    });

    await conv.configure(
      {
        model: { provider: selection.provider, modelId: selection.modelId },
        thinkingLevel: selection.thinkingLevel,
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

    this.appendChatMessage(mateId, {
      id: `m-${Date.now().toString(36)}-u`,
      mateId,
      role: "user",
      text,
      ts: Date.now(),
    });
    this.optchat.append(mateId, "user", text);

    const { conv, selectionLabel } = await this.ensureMateConversation(mateId);
    const convKey = String(conv.id);
    this.pendingUiByConv.delete(convKey);

    const liveTools = new Map<string, ChatToolTrace>();
    this.setLiveStream({ mateId, busy: true, partialText: "", activeTools: [], model: selectionLabel });

    const watch = await conv.watch(BACKGROUND_CONTEXT);
    watch.start(async (call) => {
      if (call.kind !== "value") return;
      const live = call.value.docs["pi.live"] as
        | {
            generation?: { partial?: { content?: Array<{ type: string; text?: string }> } };
            tools?: Record<string, { name?: string; status?: string; arguments?: unknown; output?: string }>;
          }
        | undefined;
      const partialText =
        live?.generation?.partial?.content
          ?.filter((b) => b.type === "text" && typeof b.text === "string")
          .map((b) => b.text ?? "")
          .join("") ?? "";
      if (live?.tools) {
        for (const [toolId, slot] of Object.entries(live.tools)) {
          liveTools.set(toolId, {
            id: toolId,
            name: slot.name ?? "tool",
            status: slot.status === "done" ? "done" : slot.status === "error" ? "error" : "running",
            inputPreview: JSON.stringify(slot.arguments ?? {}).slice(0, 140),
            outputPreview: this.scrubber.scrubText(String(slot.output ?? "")).slice(0, 240),
          });
        }
      }
      this.setLiveStream({
        mateId,
        busy: true,
        partialText: this.scrubber.scrubText(partialText),
        activeTools: [...liveTools.values()],
        model: selectionLabel,
      });
    });

    try {
      const submission = await conv.submit({ type: "input", content: text }, BACKGROUND_CONTEXT);
      const settled = await submission.wait(BACKGROUND_CONTEXT);
      await watch.stop();

      let finalText = "";
      if (settled.status === "done" && settled.type === "input") {
        const entry = await conv.commit((tx) => tx.entry(AssistantEntry, settled.answer), BACKGROUND_CONTEXT);
        const firstMsg = entry?.model?.[0];
        const content = firstMsg?.content;
        finalText = Array.isArray(content)
          ? content
              .filter((b): b is { type: "text"; text: string } => typeof b === "object" && b !== null && "type" in b && b.type === "text" && "text" in b)
              .map((b) => b.text)
              .join("\n")
              .trim()
          : typeof content === "string"
            ? content.trim()
            : "";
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

      const cleanText = this.scrubber.scrubText(finalText || "Done.");
      const attachedUi = this.pendingUiByConv.get(convKey);
      this.pendingUiByConv.delete(convKey);

      const toolsList = [...liveTools.values()].map((t) => ({ ...t, status: t.status === "running" ? ("done" as const) : t.status }));
      const assistantMsg = this.appendChatMessage(mateId, {
        id: `m-${Date.now().toString(36)}-a`,
        mateId,
        role: "assistant",
        text: cleanText,
        ts: Date.now(),
        model: selectionLabel,
        tools: toolsList.length > 0 ? toolsList : undefined,
        ui: attachedUi ? { ...attachedUi, uiState: {} } : undefined,
      });
      this.optchat.append(mateId, "assistant", cleanText);
      return assistantMsg;
    } finally {
      await watch.stop().catch(() => {});
      this.setLiveStream({ mateId, busy: false, partialText: "", activeTools: [], model: selectionLabel });
    }
  }

  async compactMate(mateId: string): Promise<ChatMessage> {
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
    return this.appendChatMessage(mateId, {
      id: `m-${Date.now().toString(36)}-sys`,
      mateId,
      role: "system",
      text: `OptChat folded ${folded.foldedCount}/${folded.totalRecords} records, refreshed frozen memory snapshot, and triggered background Dreaming for ${scope}.`,
      ts: Date.now(),
    });
  }

  async dreamMate(mateId: string): Promise<ChatMessage> {
    const scope = mateId === "firstmate" ? "global" : mateId;
    const recent = this.getChatHistory(mateId)
      .slice(-30)
      .map((m) => `${m.role}: ${m.text}`)
      .join("\n");
    const res = await this.dreaming.synthesizeRollout(scope, recent);
    const convId = this.mateConversations.get(mateId);
    if (convId !== undefined) {
      this.dreaming.refreshFrozenSummary(String(convId), scope);
    }
    return this.appendChatMessage(mateId, {
      id: `m-${Date.now().toString(36)}-sys`,
      mateId,
      role: "system",
      text: `Dreaming (${scope}): ${res.changesSummary} (${res.itemsAdded} items).`,
      ts: Date.now(),
    });
  }

  async dispatchCard(input: {
    readonly mate: string;
    readonly title?: string;
    readonly body: string;
    readonly project?: string | null;
    readonly parentId?: string | null;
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

    const card = this.cards.create({
      mate: input.mate,
      title,
      searchDescription,
      body: this.scrubber.scrubText(input.body),
      project: input.project ?? null,
      host: input.project ? this.hostId : null,
      parentId: input.parentId ?? null,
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
      readonly parentId?: string;
      readonly branchFrom?: string;
      readonly needs?: readonly string[];
    },
  ): Promise<string> {
    const meta = this.conversationMeta.get(convId);
    const targetMate = args.mate ?? meta?.mateId ?? "firstmate";
    if (args.project) {
      const repo = this.configStore.getRepo(args.project);
      if (!repo) {
        return `Unknown repo '${args.project}'. Configured repos: ${this.configStore.get().repos.map((r) => r.id).join(", ") || "(none)"}.`;
      }
      const lane = this.configStore.get().lanes.find((l) => l.id === targetMate);
      if (lane && lane.allowedRepos.length > 0 && !lane.allowedRepos.includes(args.project)) {
        return `Blocked by fleet.yaml: lane '${targetMate}' is not allowed to dispatch to repo '${args.project}'.`;
      }
    }

    const card = await this.dispatchCard({
      mate: targetMate,
      title: args.title,
      body: args.body,
      project: args.project ?? null,
      parentId: args.parentId ?? null,
      branchFrom: args.branchFrom ?? null,
      needs: args.needs ?? [],
      createdBy: meta?.mateId ?? "firstmate",
    });

    this.appendChatMessage(meta?.mateId ?? "firstmate", {
      id: `m-${Date.now().toString(36)}-card`,
      mateId: meta?.mateId ?? "firstmate",
      role: "system",
      text: `Dispatched card ${card.id}: ${card.title}`,
      ts: Date.now(),
      cardId: card.id,
    });

    if (!args.project && targetMate !== meta?.mateId) {
      void this.wakeMateForCard(card, `Delegated card ${card.id}: ${card.title}\n\n${card.body}`);
    }
    return `Created card ${card.id} (${card.state}, holder=${card.holder}, title="${card.title}").`;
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

    const cardUi = {
      summary: this.scrubber.scrubText(args.summary),
      recommendation: args.recommendation ? this.scrubber.scrubText(args.recommendation) : undefined,
      consequences: args.consequences ? this.scrubber.scrubText(args.consequences) : undefined,
      spec: args.spec,
      html: args.html,
      actions: [...(args.actions ?? [])],
      uiState: {},
    };

    let card: Card;
    if (targetCardId && this.cards.get(targetCardId)) {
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
        text: args.summary,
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
        if (!bounced) {
          this.cards.hold(card.id, "captain", {
            reason: `Escalated decision from worker ${card.id}: ${this.scrubber.scrubText(args.summary)}`,
            by: meta.mateId,
          });
        }
      }
    }
    return `Card ${meta.cardId} handed off and worker hibernated (worktree and session preserved).`;
  }

  async handleMergeRequest(_convId: string, cardId: string): Promise<string> {
    const card = this.cards.get(cardId);
    if (!card || !card.project || !card.worktreePath || !card.branchName) {
      return `Card ${cardId} does not have an active repo worktree to merge.`;
    }
    const repo = this.configStore.getRepo(card.project);
    if (!repo) return `Repo '${card.project}' not found.`;

    const verification = await runInternalVerification({
      card,
      repo,
      worktreePath: card.worktreePath,
      semaphore: this.semaphore,
      router: this.router,
      decisions: this.decisions,
      scrubber: this.scrubber,
    });
    this.cards.updateExecution(card.id, { verify: verification.verify });

    if (verification.needsCaptainMerge) {
      this.cards.hold(card.id, "captain", {
        cardUi: {
          summary: `Verification passed for ${card.title}. ${verification.reason}`,
          recommendation: `Merge ${card.branchName} into ${repo.baseBranch}.`,
          consequences:
            verification.verify.breakingVerdict === "breaking"
              ? "Flagged as a potentially breaking change by System One breaking-change gate."
              : `Will land branch ${card.branchName} onto ${repo.baseBranch} via serialized landing loop.`,
          actions: [
            { id: "merge", label: `Merge into ${repo.baseBranch}`, style: "primary", isDefault: true, declines: false, effect: "merge" },
            { id: "decline", label: "Decline", style: "danger", isDefault: false, declines: true, effect: "decline" },
          ],
          uiState: {},
        },
        reason: verification.reason,
        by: card.mate,
      });
      return `Card ${card.id} verified green; waiting on captain merge approval (${repo.mergePolicy}).`;
    }

    if (!verification.readyToMerge) {
      this.cards.hold(card.id, card.mate, { reason: verification.reason, by: "system:verify" });
      return `Verification failed for ${card.id}: ${verification.reason}`;
    }

    return this.executeLanding(card.id);
  }

  async executeLanding(cardId: string): Promise<string> {
    const card = this.cards.get(cardId);
    if (!card || !card.project || !card.worktreePath || !card.branchName) {
      return `Card ${cardId} cannot land without a worktree.`;
    }
    const repo = this.configStore.getRepo(card.project);
    if (!repo) return `Repo ${card.project} not found.`;

    const landing = await landBranchOnBase({
      repo,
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
        text: `${landing.message} Waking hibernated worker to resolve conflicts.`,
      });
      this.cards.queue(card.id);
      return `${landing.message} Re-queued worker for conflict resolution.`;
    }

    this.cards.hold(card.id, card.mate, { reason: landing.message, by: "system:landing" });
    return landing.message;
  }

  async resolveCaptainCard(
    cardId: string,
    input: { readonly actionId?: string; readonly reply?: string; readonly uiState?: Record<string, unknown> },
  ): Promise<Card | null> {
    const card = this.cards.get(cardId);
    if (!card) return null;

    if (input.uiState) {
      this.cards.updateUiState(cardId, input.uiState);
    }

    const action = card.cardUi?.actions.find((a) => a.id === input.actionId);
    const label = action?.label ?? input.actionId ?? "Reply";
    const summaryText = input.reply ? `${label}: ${input.reply}` : label;

    this.cards.addEntry(cardId, {
      by: "captain",
      kind: "decision",
      text: summaryText,
      meta: { actionId: input.actionId, uiState: input.uiState },
    });

    if (action?.effect === "merge") {
      await this.executeLanding(cardId);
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
      this.cards.closeCard(cardId, `Approved by captain: ${summaryText}`, "captain");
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

  private async wakeMateForCard(card: Card, note: string): Promise<void> {
    this.appendChatMessage(card.mate, {
      id: `m-${Date.now().toString(36)}-wake`,
      mateId: card.mate,
      role: "system",
      text: note,
      ts: Date.now(),
      cardId: card.id,
    });
  }

  private cleanupCardWorktreeIfPresent(card: Card): void {
    if (!card.project || !card.worktreePath) return;
    const repo = this.configStore.getRepo(card.project);
    if (!repo) return;
    cleanupWorktree(repo.path, card.worktreePath);
  }

  private async tick(): Promise<void> {
    this.cards.resurfaceExpiredSnoozes();
    const maxWorkers = this.configStore.get().hosts[0]?.maxConcurrentWorkers ?? 8;
    if (this.activeWorkers.size >= maxWorkers) return;

    const claimed = this.cards.claimNextQueued(this.hostId);
    if (!claimed) return;
    if (!claimed.project) {
      this.cards.hold(claimed.id, claimed.mate);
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
        this.cards.hold(card.id, card.mate, { reason: `Unknown repo '${card.project}'`, by: "system:runner" });
        return;
      }

      let worktreePath = card.worktreePath;
      let branchName = card.branchName;

      if (!worktreePath || !branchName || !existsSync(worktreePath)) {
        const branchFromCard = card.branchFrom ? this.cards.get(card.branchFrom) : null;
        const provisioned = await provisionWorktree({
          workspacesDir: this.configStore.workspacesDir,
          cardId: card.id,
          repo,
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
          text: `Provisioned worktree ${branchName} (CoW: ${provisioned.cowCloned.join(", ") || "none"}, startup: ${provisioned.startupOk ? "ok" : "failed"} in ${provisioned.startupDurationMs}ms).`,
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
            reason: `Repo startup script failed:\n${provisioned.startupLog}`,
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
      this.conversationMeta.set(String(conv.id), {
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

      const prompt = resumeMessage
        ? resumeMessage
        : [
            `Card #${card.id}: ${card.title}`,
            `Repo: ${repo.name} (${repo.id}) | Branch: ${branchName} (base: ${repo.baseBranch})`,
            `Worktree: ${worktreePath}`,
            `Task:\n${card.body}`,
          ].join("\n\n");

      this.appendWorkerLog(card.id, {
        id: `w-${Date.now().toString(36)}-u`,
        mateId: card.mate,
        role: "user",
        text: prompt,
        ts: Date.now(),
        model: `${selection.provider}/${selection.modelId}`,
        cardId: card.id,
      });

      const submission = await conv.submit({ type: "input", content: prompt }, BACKGROUND_CONTEXT);
      const settled = await submission.wait(BACKGROUND_CONTEXT);

      let replyText = "";
      if (settled.status === "done" && settled.type === "input") {
        const entry = await conv.commit((tx) => tx.entry(AssistantEntry, settled.answer), BACKGROUND_CONTEXT);
        const firstMsg = entry?.model?.[0];
        const content = firstMsg?.content;
        replyText = Array.isArray(content)
          ? content
              .filter((b): b is { type: "text"; text: string } => typeof b === "object" && b !== null && "type" in b && b.type === "text" && "text" in b)
              .map((b) => b.text)
              .join("\n")
              .trim()
          : typeof content === "string"
            ? content.trim()
            : "";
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

      const verification = await runInternalVerification({
        card: latestCard,
        repo,
        worktreePath,
        builderProvider: selection.provider,
        semaphore: this.semaphore,
        router: this.router,
        decisions: this.decisions,
        scrubber: this.scrubber,
      });
      this.cards.updateExecution(card.id, { verify: verification.verify });

      if (verification.needsCaptainMerge) {
        this.cards.hold(card.id, "captain", {
          cardUi: {
            summary: `${cleanReply}\n\nVerification green. ${verification.reason}`,
            recommendation: `Merge ${branchName} into ${repo.baseBranch}.`,
            consequences: `Lands branch ${branchName} onto ${repo.baseBranch} using Fleet's serialized landing loop.`,
            actions: [
              { id: "merge", label: `Merge into ${repo.baseBranch}`, style: "primary", isDefault: true, declines: false, effect: "merge" },
              { id: "decline", label: "Decline", style: "danger", isDefault: false, declines: true, effect: "decline" },
            ],
            uiState: {},
          },
          reason: verification.reason,
          by: card.mate,
        });
      } else if (verification.readyToMerge) {
        await this.executeLanding(card.id);
      } else {
        this.cards.hold(card.id, card.mate, {
          reason: verification.reason,
          by: "system:verify",
        });
      }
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
