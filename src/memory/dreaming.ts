import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { EventBus } from "../board/bus.ts";
import type { CardStore } from "../board/store.ts";
import type { ModelRouter } from "../router/modelRouter.ts";
import type { SecretScrubber } from "../security/secretScrubber.ts";

const EXTRACT_PROMPT_PATH = resolve(import.meta.dirname, "../../prompts/dream-extract.md");
const CONSOLIDATE_PROMPT_PATH = resolve(import.meta.dirname, "../../prompts/dream-consolidate.md");
const PROACTIVE_PROMPT_PATH = resolve(import.meta.dirname, "../../prompts/dreamer-proactive.md");
const INITIATIVES_PROMPT_PATH = resolve(import.meta.dirname, "../../prompts/dream-initiatives.md");

export interface MemorySnapshot {
  readonly scope: string;
  readonly summary: string;
  readonly handbook: string;
  readonly updatedAt: number;
}

export interface DreamerCheckpoint {
  readonly id: string;
  readonly kind: "heartbeat" | "daily";
  readonly path: string;
  readonly createdAt: number;
  readonly content: string;
}

export class DreamingService {
  private readonly memoryDir: string;
  private readonly router: ModelRouter;
  private readonly cards: CardStore;
  private readonly scrubber: SecretScrubber;
  private readonly bus: EventBus;
  private readonly frozenSnapshots = new Map<string, string>();

  constructor(opts: {
    readonly memoryDir: string;
    readonly router: ModelRouter;
    readonly cards: CardStore;
    readonly scrubber: SecretScrubber;
    readonly bus: EventBus;
  }) {
    this.memoryDir = opts.memoryDir;
    this.router = opts.router;
    this.cards = opts.cards;
    this.scrubber = opts.scrubber;
    this.bus = opts.bus;
    this.ensureScope("global");
  }

  private scopeDir(scope: string): string {
    return scope === "global" ? join(this.memoryDir, "global") : join(this.memoryDir, "lanes", scope);
  }

  ensureScope(scope: string): void {
    const dir = this.scopeDir(scope);
    mkdirSync(join(dir, "rollout_summaries"), { recursive: true });
    mkdirSync(join(dir, "skills"), { recursive: true });
    const summaryPath = join(dir, "memory_summary.md");
    const handbookPath = join(dir, "MEMORY.md");
    if (!existsSync(summaryPath)) {
      writeFileSync(
        summaryPath,
        `v1\n\n# ${scope === "global" ? "Global" : `Lane ${scope}`} Memory Summary\n\n- No consolidated lessons yet.\n`,
        "utf8",
      );
    }
    if (!existsSync(handbookPath)) {
      writeFileSync(
        handbookPath,
        `# ${scope === "global" ? "Global" : `Lane ${scope}`} Memory Handbook\n\n## Preferences & Autonomy\n\n## Domain Facts\n\n## Workflows & Pitfalls\n`,
        "utf8",
      );
    }
  }

  readScope(scope: string): MemorySnapshot {
    this.ensureScope(scope);
    const dir = this.scopeDir(scope);
    const summaryPath = join(dir, "memory_summary.md");
    const handbookPath = join(dir, "MEMORY.md");
    const stat = statSync(summaryPath);
    return {
      scope,
      summary: readFileSync(summaryPath, "utf8"),
      handbook: readFileSync(handbookPath, "utf8"),
      updatedAt: stat.mtimeMs,
    };
  }

  getFrozenSummary(sessionKey: string, scope: string): string {
    const existing = this.frozenSnapshots.get(sessionKey);
    if (existing !== undefined) return existing;
    const fresh = this.readScope(scope).summary;
    this.frozenSnapshots.set(sessionKey, fresh);
    return fresh;
  }

  refreshFrozenSummary(sessionKey: string, scope: string): string {
    const fresh = this.readScope(scope).summary;
    this.frozenSnapshots.set(sessionKey, fresh);
    return fresh;
  }

  writeManualOverride(scope: string, note: string, mode: "remember" | "forget" = "remember"): MemorySnapshot {
    this.ensureScope(scope);
    const cleanNote = this.scrubber.scrubText(note.trim());
    const dir = this.scopeDir(scope);
    const summaryPath = join(dir, "memory_summary.md");
    const handbookPath = join(dir, "MEMORY.md");
    const today = new Date().toISOString().slice(0, 10);

    let summary = readFileSync(summaryPath, "utf8");
    let handbook = readFileSync(handbookPath, "utf8");

    if (mode === "forget") {
      const needle = cleanNote.toLowerCase();
      summary = summary
        .split("\n")
        .filter((l) => !l.toLowerCase().includes(needle))
        .join("\n");
      handbook = handbook
        .split("\n")
        .filter((l) => !l.toLowerCase().includes(needle))
        .join("\n");
    } else {
      summary = `${summary.trimEnd()}\n- [${today}] ${cleanNote}\n`;
      handbook = `${handbook.trimEnd()}\n- [${today}] (captain override) ${cleanNote}\n`;
    }

    writeFileSync(summaryPath, summary, "utf8");
    writeFileSync(handbookPath, handbook, "utf8");
    this.frozenSnapshots.clear();
    this.bus.publish("dream.updated", { scope, mode, note: cleanNote });
    return this.readScope(scope);
  }

  async synthesizeRollout(scope: string, transcriptText: string): Promise<{ readonly itemsAdded: number; readonly changesSummary: string }> {
    this.ensureScope(scope);
    const selection = await this.router.resolve("compact");
    const model = selection ? this.router.models.getModel(selection.provider, selection.modelId) : undefined;
    if (!selection || !model) {
      return { itemsAdded: 0, changesSummary: "No model available for Dreaming." };
    }

    const scrubbedTranscript = this.scrubber.scrubText(transcriptText.slice(-12_000));
    const extractPrompt = readFileSync(EXTRACT_PROMPT_PATH, "utf8");
    const extractRes = await this.router.models.completeSimple(
      model,
      {
        systemPrompt: extractPrompt,
        messages: [{ role: "user", content: scrubbedTranscript, timestamp: Date.now() }],
      },
      { signal: AbortSignal.timeout(30_000) },
    );

    if (extractRes.usage) {
      this.router.recordUsage(selection.provider, {
        inputTokens: extractRes.usage.input,
        outputTokens: extractRes.usage.output,
        costUsd: extractRes.usage.cost?.total,
      });
    }

    const rawExtract = extractRes.content
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text)
      .join("");
    const extractMatch = /\{[\s\S]*\}/u.exec(rawExtract);
    if (!extractMatch) return { itemsAdded: 0, changesSummary: "No extractable lessons." };

    const extracted = JSON.parse(extractMatch[0]) as {
      rollout_summary?: string;
      items?: Array<{ category: string; fact: string; evidence: string }>;
    };
    const items = extracted.items ?? [];
    const dir = this.scopeDir(scope);
    const stamp = new Date().toISOString().replaceAll(":", "-");
    if (extracted.rollout_summary) {
      writeFileSync(
        join(dir, "rollout_summaries", `${stamp}.md`),
        `# Rollout ${stamp}\n\n${this.scrubber.scrubText(extracted.rollout_summary)}\n`,
        "utf8",
      );
    }

    if (items.length === 0) {
      return { itemsAdded: 0, changesSummary: "No new durable lessons extracted." };
    }

    const current = this.readScope(scope);
    const consolidatePrompt = readFileSync(CONSOLIDATE_PROMPT_PATH, "utf8");
    const consolidateInput = [
      `Scope: ${scope}`,
      `Current memory_summary.md:\n${current.summary}`,
      `Current MEMORY.md:\n${current.handbook}`,
      `New extracted items:\n${JSON.stringify(items, null, 2)}`,
    ].join("\n\n");

    const consolidateRes = await this.router.models.completeSimple(
      model,
      {
        systemPrompt: consolidatePrompt,
        messages: [{ role: "user", content: consolidateInput, timestamp: Date.now() }],
      },
      { signal: AbortSignal.timeout(30_000) },
    );

    if (consolidateRes.usage) {
      this.router.recordUsage(selection.provider, {
        inputTokens: consolidateRes.usage.input,
        outputTokens: consolidateRes.usage.output,
        costUsd: consolidateRes.usage.cost?.total,
      });
    }

    const rawCons = consolidateRes.content
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text)
      .join("");
    const consMatch = /\{[\s\S]*\}/u.exec(rawCons);
    if (!consMatch) return { itemsAdded: items.length, changesSummary: "Extraction saved; consolidation skipped." };

    const consolidated = JSON.parse(consMatch[0]) as {
      memory_summary?: string;
      memory_handbook?: string;
      changes_summary?: string;
    };

    if (consolidated.memory_summary) {
      writeFileSync(join(dir, "memory_summary.md"), this.scrubber.scrubText(consolidated.memory_summary), "utf8");
    }
    if (consolidated.memory_handbook) {
      writeFileSync(join(dir, "MEMORY.md"), this.scrubber.scrubText(consolidated.memory_handbook), "utf8");
    }

    const changesSummary = consolidated.changes_summary ?? `Consolidated ${items.length} memory items.`;
    this.bus.publish("dream.consolidated", { scope, itemsAdded: items.length, changesSummary });
    return { itemsAdded: items.length, changesSummary };
  }

  async runProactiveDreamer(
    kind: "heartbeat" | "daily",
    recentFirstMateText: string,
  ): Promise<{ readonly checkpoint: DreamerCheckpoint; readonly wakeFirstMate: boolean; readonly wakeSummary: string }> {
    const selection = await this.router.resolve("compact");
    const model = selection ? this.router.models.getModel(selection.provider, selection.modelId) : undefined;
    const now = new Date();
    const dateStr = now.toISOString().slice(0, 10);
    const timeStr = now.toISOString().slice(11, 19).replaceAll(":", "-");
    const baseDir =
      kind === "daily"
        ? join(this.memoryDir, "dreamer_runs", "heartbeat", "daily")
        : join(this.memoryDir, "dreamer_runs", "heartbeat", dateStr);
    mkdirSync(baseDir, { recursive: true });
    const filePath = kind === "daily" ? join(baseDir, `${dateStr}.md`) : join(baseDir, `${timeStr}Z.md`);

    const openCards = this.cards.list().filter((c) => c.state !== "done" && c.state !== "canceled");
    const prevCheckpoints = this.listCheckpoints(1);
    const globalMem = this.readScope("global").summary;

    let checkpointMarkdown = `# Proactive ${kind} (${now.toISOString()})\n\n- Open cards: ${openCards.length}\n- No urgent action needed.\n`;
    let wakeFirstMate = false;
    let wakeSummary = "";

    if (selection && model) {
      const prompt = readFileSync(PROACTIVE_PROMPT_PATH, "utf8");
      const input = [
        `Run kind: ${kind}`,
        `Timestamp: ${now.toISOString()}`,
        `Previous checkpoint:\n${prevCheckpoints[0]?.content ?? "(none)"}`,
        `Global memory_summary.md:\n${globalMem}`,
        `Open cards (${openCards.length}):\n${openCards
          .slice(0, 20)
          .map((c) => `- [${c.id}] ${c.state} (holder=${c.holder}${c.snoozeUntil ? ", snoozed" : ""}): ${c.title}`)
          .join("\n")}`,
        `Recent First Mate context:\n${this.scrubber.scrubText(recentFirstMateText.slice(-4000))}`,
      ].join("\n\n");

      try {
        const res = await this.router.models.completeSimple(
          model,
          {
            systemPrompt: prompt,
            messages: [{ role: "user", content: input, timestamp: Date.now() }],
          },
          { signal: AbortSignal.timeout(30_000) },
        );
        if (res.usage) {
          this.router.recordUsage(selection.provider, {
            inputTokens: res.usage.input,
            outputTokens: res.usage.output,
            costUsd: res.usage.cost?.total,
          });
        }
        const raw = res.content
          .filter((b): b is { type: "text"; text: string } => b.type === "text")
          .map((b) => b.text)
          .join("");
        const match = /\{[\s\S]*\}/u.exec(raw);
        if (match) {
          const parsed = JSON.parse(match[0]) as {
            checkpoint_markdown?: string;
            wake_firstmate?: boolean;
            wake_summary?: string;
          };
          if (parsed.checkpoint_markdown) {
            checkpointMarkdown = this.scrubber.scrubText(parsed.checkpoint_markdown);
          }
          wakeFirstMate = Boolean(parsed.wake_firstmate);
          wakeSummary = this.scrubber.scrubText(parsed.wake_summary ?? "");
        }
      } catch {}
    }

    writeFileSync(filePath, checkpointMarkdown, "utf8");
    this.pruneOldCheckpoints(14);

    const checkpoint: DreamerCheckpoint = {
      id: `${kind}-${dateStr}-${timeStr}`,
      kind,
      path: filePath,
      createdAt: now.getTime(),
      content: checkpointMarkdown,
    };
    await this.clusterInitiatives().catch(() => {});
    this.bus.publish("dream.proactive", { kind, wakeFirstMate, wakeSummary, checkpointId: checkpoint.id });
    return { checkpoint, wakeFirstMate, wakeSummary };
  }

  async clusterInitiatives(
    mate?: string,
  ): Promise<{ readonly created: number; readonly assigned: number; readonly initiatives: ReturnType<CardStore["listInitiatives"]> }> {
    const allCards = mate ? this.cards.list({ mate }) : this.cards.list();
    const mates = mate ? [mate] : [...new Set(allCards.map((c) => c.mate))];
    let totalCreated = 0;
    let totalAssigned = 0;

    const selection = await this.router.resolve("compact");
    const model = selection ? this.router.models.getModel(selection.provider, selection.modelId) : undefined;
    if (!selection || !model) {
      return { created: 0, assigned: 0, initiatives: this.cards.listInitiatives(mate) };
    }

    const prompt = readFileSync(INITIATIVES_PROMPT_PATH, "utf8");

    for (const mateId of mates) {
      const mateCards = allCards.filter((c) => c.mate === mateId).slice(0, 60);
      const ungrouped = mateCards.filter((c) => !c.initiativeId);
      const existingInitiatives = this.cards.listInitiatives(mateId);
      if (ungrouped.length === 0) continue;
      if (ungrouped.length < 2 && existingInitiatives.length === 0) continue;

      const cardById = new Map(mateCards.map((c) => [c.id, c]));
      const initById = new Map(existingInitiatives.map((i) => [i.id, i]));

      const payload = {
        mate: mateId,
        existing_initiatives: existingInitiatives.map((i) => ({
          id: i.id,
          title: i.title,
          summary: i.summary,
          cards: mateCards
            .filter((c) => c.initiativeId === i.id)
            .slice(0, 8)
            .map((c) => ({ id: c.id, title: c.title, project: c.project, state: c.state })),
        })),
        ungrouped_cards: ungrouped.map((c) => ({
          id: c.id,
          title: c.title,
          description: c.searchDescription || c.body.slice(0, 120),
          project: c.project,
          state: c.state,
          needs: c.needs,
        })),
      };

      try {
        const res = await this.router.models.completeSimple(
          model,
          {
            systemPrompt: prompt,
            messages: [{ role: "user", content: this.scrubber.scrubText(JSON.stringify(payload, null, 2)), timestamp: Date.now() }],
          },
          { signal: AbortSignal.timeout(25_000) },
        );
        if (res.usage) {
          this.router.recordUsage(selection.provider, {
            inputTokens: res.usage.input,
            outputTokens: res.usage.output,
            costUsd: res.usage.cost?.total,
          });
        }
        const raw = res.content
          .filter((b): b is { type: "text"; text: string } => b.type === "text")
          .map((b) => b.text)
          .join("");
        const match = /\{[\s\S]*\}/u.exec(raw);
        if (!match) continue;
        const parsed = JSON.parse(match[0]) as {
          assign?: Array<{ cardId?: string; initiativeId?: string }>;
          create?: Array<{ title?: string; summary?: string; cardIds?: string[] }>;
        };

        const claimed = new Set<string>();
        for (const item of parsed.assign ?? []) {
          if (!item.cardId || !item.initiativeId) continue;
          if (claimed.has(item.cardId)) continue;
          const card = cardById.get(item.cardId);
          if (!card || card.initiativeId) continue;
          if (!initById.has(item.initiativeId)) continue;
          this.cards.assignCardInitiative(card.id, item.initiativeId);
          claimed.add(card.id);
          totalAssigned += 1;
        }

        for (const group of parsed.create ?? []) {
          const title = this.scrubber.scrubText(group.title ?? "").trim();
          const summary = this.scrubber.scrubText(group.summary ?? "").trim();
          const validCardIds = [...new Set(group.cardIds ?? [])].filter((id) => {
            if (claimed.has(id)) return false;
            const c = cardById.get(id);
            return Boolean(c && !c.initiativeId);
          });
          if (!title || validCardIds.length < 2) continue;
          const created = this.cards.upsertInitiative({ mate: mateId, title, summary });
          totalCreated += 1;
          for (const cid of validCardIds) {
            this.cards.assignCardInitiative(cid, created.id);
            claimed.add(cid);
            totalAssigned += 1;
          }
        }
      } catch {}
    }

    const initiatives = this.cards.listInitiatives(mate);
    if (totalCreated > 0 || totalAssigned > 0) {
      this.bus.publish("dream.initiatives_updated", {
        mate: mate ?? "all",
        created: totalCreated,
        assigned: totalAssigned,
      });
    }
    return { created: totalCreated, assigned: totalAssigned, initiatives };
  }

  listCheckpoints(limit = 20): DreamerCheckpoint[] {
    const root = join(this.memoryDir, "dreamer_runs", "heartbeat");
    if (!existsSync(root)) return [];
    const items: DreamerCheckpoint[] = [];

    const walk = (dir: string, kind: "heartbeat" | "daily"): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full, entry.name === "daily" ? "daily" : kind);
        } else if (entry.name.endsWith(".md")) {
          const st = statSync(full);
          items.push({
            id: entry.name.replace(/\.md$/u, ""),
            kind,
            path: full,
            createdAt: st.mtimeMs,
            content: readFileSync(full, "utf8"),
          });
        }
      }
    };

    walk(root, "heartbeat");
    return items.sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
  }

  private pruneOldCheckpoints(maxAgeDays: number): void {
    const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
    for (const cp of this.listCheckpoints(500)) {
      if (cp.createdAt < cutoff) {
        try {
          rmSync(cp.path, { force: true });
        } catch {}
      }
    }
  }
}
