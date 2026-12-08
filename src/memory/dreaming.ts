import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { EventBus } from "../board/bus.ts";
import type { CardStore } from "../board/store.ts";
import type { ModelRouter } from "../router/modelRouter.ts";
import type { SecretScrubber } from "../security/secretScrubber.ts";

const promptPath = (file: string) => resolve(import.meta.dirname, "../../prompts", file);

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
  private readonly frozenSnapshots = new Map<string, string>();

  constructor(
    private readonly opts: {
      readonly memoryDir: string;
      readonly router: ModelRouter;
      readonly cards: CardStore;
      readonly scrubber: SecretScrubber;
      readonly bus: EventBus;
    },
  ) {
    this.ensureScope("global");
  }

  private scopeDir(scope: string): string {
    return scope === "global" ? join(this.opts.memoryDir, "global") : join(this.opts.memoryDir, "lanes", scope);
  }

  private async completeJson<T>(promptFile: string, content: string, timeoutMs = 30_000): Promise<T | null> {
    const res = await this.opts.router.completeText("compact", {
      systemPrompt: readFileSync(promptPath(promptFile), "utf8"),
      prompt: content,
      timeoutMs,
    });
    const match = res && /\{[\s\S]*\}/u.exec(res.text);
    return match ? (JSON.parse(match[0]) as T) : null;
  }

  ensureScope(scope: string): void {
    const dir = this.scopeDir(scope);
    mkdirSync(join(dir, "rollout_summaries"), { recursive: true });
    mkdirSync(join(dir, "skills"), { recursive: true });
    const label = scope === "global" ? "Global" : `Lane ${scope}`;
    if (!existsSync(join(dir, "memory_summary.md"))) {
      writeFileSync(join(dir, "memory_summary.md"), `v1\n\n# ${label} Memory Summary\n\n- No consolidated lessons yet.\n`, "utf8");
    }
    if (!existsSync(join(dir, "MEMORY.md"))) {
      writeFileSync(join(dir, "MEMORY.md"), `# ${label} Memory Handbook\n\n## Preferences & Autonomy\n\n## Domain Facts\n\n## Workflows & Pitfalls\n`, "utf8");
    }
  }

  readScope(scope: string): MemorySnapshot {
    this.ensureScope(scope);
    const dir = this.scopeDir(scope);
    const summaryPath = join(dir, "memory_summary.md");
    return {
      scope,
      summary: readFileSync(summaryPath, "utf8"),
      handbook: readFileSync(join(dir, "MEMORY.md"), "utf8"),
      updatedAt: statSync(summaryPath).mtimeMs,
    };
  }

  getFrozenSummary(sessionKey: string, scope: string): string {
    const existing = this.frozenSnapshots.get(sessionKey);
    if (existing !== undefined) return existing;
    return this.refreshFrozenSummary(sessionKey, scope);
  }

  refreshFrozenSummary(sessionKey: string, scope: string): string {
    const fresh = this.readScope(scope).summary;
    this.frozenSnapshots.set(sessionKey, fresh);
    return fresh;
  }

  writeManualOverride(scope: string, note: string, mode: "remember" | "forget" = "remember"): MemorySnapshot {
    this.ensureScope(scope);
    const cleanNote = this.opts.scrubber.scrubText(note.trim());
    const dir = this.scopeDir(scope);
    const today = new Date().toISOString().slice(0, 10);
    const current = this.readScope(scope);
    const filter = (text: string) => text.split("\n").filter((l) => !l.toLowerCase().includes(cleanNote.toLowerCase())).join("\n");
    writeFileSync(join(dir, "memory_summary.md"), mode === "forget" ? filter(current.summary) : `${current.summary.trimEnd()}\n- [${today}] ${cleanNote}\n`, "utf8");
    writeFileSync(join(dir, "MEMORY.md"), mode === "forget" ? filter(current.handbook) : `${current.handbook.trimEnd()}\n- [${today}] (captain override) ${cleanNote}\n`, "utf8");
    this.frozenSnapshots.clear();
    this.opts.bus.publish("dream.updated", { scope, mode, note: cleanNote });
    return this.readScope(scope);
  }

  async synthesizeRollout(scope: string, transcriptText: string): Promise<{ readonly itemsAdded: number; readonly changesSummary: string }> {
    this.ensureScope(scope);
    const extracted = await this.completeJson<{ rollout_summary?: string; items?: Array<{ category: string; fact: string; evidence: string }> }>(
      "dream-extract.md",
      this.opts.scrubber.scrubText(transcriptText.slice(-12_000)),
    );
    if (!extracted) return { itemsAdded: 0, changesSummary: "No extractable lessons." };
    const dir = this.scopeDir(scope);
    const stamp = new Date().toISOString().replaceAll(":", "-");
    if (extracted.rollout_summary) {
      writeFileSync(join(dir, "rollout_summaries", `${stamp}.md`), `# Rollout ${stamp}\n\n${this.opts.scrubber.scrubText(extracted.rollout_summary)}\n`, "utf8");
    }
    const items = extracted.items ?? [];
    if (!items.length) return { itemsAdded: 0, changesSummary: "No new durable lessons extracted." };

    const current = this.readScope(scope);
    const consolidated = await this.completeJson<{ memory_summary?: string; memory_handbook?: string; changes_summary?: string }>(
      "dream-consolidate.md",
      [`Scope: ${scope}`, `Current memory_summary.md:\n${current.summary}`, `Current MEMORY.md:\n${current.handbook}`, `New extracted items:\n${JSON.stringify(items, null, 2)}`].join("\n\n"),
    );
    if (!consolidated) return { itemsAdded: items.length, changesSummary: "Extraction saved; consolidation skipped." };
    if (consolidated.memory_summary) writeFileSync(join(dir, "memory_summary.md"), this.opts.scrubber.scrubText(consolidated.memory_summary), "utf8");
    if (consolidated.memory_handbook) writeFileSync(join(dir, "MEMORY.md"), this.opts.scrubber.scrubText(consolidated.memory_handbook), "utf8");
    const changesSummary = consolidated.changes_summary ?? `Consolidated ${items.length} memory items.`;
    this.opts.bus.publish("dream.consolidated", { scope, itemsAdded: items.length, changesSummary });
    return { itemsAdded: items.length, changesSummary };
  }

  async runProactiveDreamer(
    kind: "heartbeat" | "daily",
    recentFirstMateText: string,
  ): Promise<{ readonly checkpoint: DreamerCheckpoint; readonly wakeFirstMate: boolean; readonly wakeSummary: string }> {
    const now = new Date();
    const dateStr = now.toISOString().slice(0, 10);
    const timeStr = now.toISOString().slice(11, 19).replaceAll(":", "-");
    const baseDir = kind === "daily" ? join(this.opts.memoryDir, "dreamer_runs", "heartbeat", "daily") : join(this.opts.memoryDir, "dreamer_runs", "heartbeat", dateStr);
    mkdirSync(baseDir, { recursive: true });
    const filePath = join(baseDir, kind === "daily" ? `${dateStr}.md` : `${timeStr}Z.md`);
    const openCards = this.opts.cards.list().filter((c) => c.state !== "done" && c.state !== "canceled");

    let checkpointMarkdown = `# Proactive ${kind} (${now.toISOString()})\n\n- Open cards: ${openCards.length}\n- No urgent action needed.\n`;
    let wakeFirstMate = false;
    let wakeSummary = "";

    try {
      const parsed = await this.completeJson<{ checkpoint_markdown?: string; wake_firstmate?: boolean; wake_summary?: string }>(
        "dreamer-proactive.md",
        [
          `Run kind: ${kind}`,
          `Timestamp: ${now.toISOString()}`,
          `Previous checkpoint:\n${this.listCheckpoints(1)[0]?.content ?? "(none)"}`,
          `Global memory_summary.md:\n${this.readScope("global").summary}`,
          `Open cards (${openCards.length}):\n${openCards.slice(0, 20).map((c) => `- [${c.id}] ${c.state} (holder=${c.holder}${c.snoozeUntil ? ", snoozed" : ""}): ${c.title}`).join("\n")}`,
          `Recent First Mate context:\n${this.opts.scrubber.scrubText(recentFirstMateText.slice(-4000))}`,
        ].join("\n\n"),
      );
      if (parsed?.checkpoint_markdown) checkpointMarkdown = this.opts.scrubber.scrubText(parsed.checkpoint_markdown);
      wakeFirstMate = Boolean(parsed?.wake_firstmate);
      wakeSummary = this.opts.scrubber.scrubText(parsed?.wake_summary ?? "");
    } catch {}

    writeFileSync(filePath, checkpointMarkdown, "utf8");
    const cutoff = Date.now() - 14 * 24 * 60 * 60 * 1000;
    for (const cp of this.listCheckpoints(500)) {
      if (cp.createdAt < cutoff) try { rmSync(cp.path, { force: true }); } catch {}
    }

    const checkpoint: DreamerCheckpoint = { id: `${kind}-${dateStr}-${timeStr}`, kind, path: filePath, createdAt: now.getTime(), content: checkpointMarkdown };
    await this.clusterInitiatives().catch(() => {});
    this.opts.bus.publish("dream.proactive", { kind, wakeFirstMate, wakeSummary, checkpointId: checkpoint.id });
    return { checkpoint, wakeFirstMate, wakeSummary };
  }

  async clusterInitiatives(
    mate?: string,
  ): Promise<{ readonly created: number; readonly assigned: number; readonly initiatives: ReturnType<CardStore["listInitiatives"]> }> {
    const allCards = mate ? this.opts.cards.list({ mate }) : this.opts.cards.list();
    const mates = mate ? [mate] : [...new Set(allCards.map((c) => c.mate))];
    let created = 0;
    let assigned = 0;

    for (const mateId of mates) {
      const mateCards = allCards.filter((c) => c.mate === mateId).slice(0, 60);
      const ungrouped = mateCards.filter((c) => !c.initiativeId);
      const existing = this.opts.cards.listInitiatives(mateId);
      if (!ungrouped.length || (ungrouped.length < 2 && !existing.length)) continue;

      const cardById = new Map(mateCards.map((c) => [c.id, c]));
      const initById = new Map(existing.map((i) => [i.id, i]));
      const payload = {
        mate: mateId,
        existing_initiatives: existing.map((i) => ({
          id: i.id, title: i.title, summary: i.summary,
          cards: mateCards.filter((c) => c.initiativeId === i.id).slice(0, 8).map((c) => ({ id: c.id, title: c.title, project: c.project, state: c.state })),
        })),
        ungrouped_cards: ungrouped.map((c) => ({
          id: c.id, title: c.title, description: c.searchDescription || c.body.slice(0, 120), project: c.project, state: c.state, needs: c.needs,
        })),
      };

      try {
        const parsed = await this.completeJson<{ assign?: Array<{ cardId?: string; initiativeId?: string }>; create?: Array<{ title?: string; summary?: string; cardIds?: string[] }> }>(
          "dream-initiatives.md",
          this.opts.scrubber.scrubText(JSON.stringify(payload, null, 2)),
          25_000,
        );
        if (!parsed) continue;
        const claimed = new Set<string>();
        for (const item of parsed.assign ?? []) {
          const card = item.cardId ? cardById.get(item.cardId) : undefined;
          if (!card || card.initiativeId || claimed.has(card.id) || !item.initiativeId || !initById.has(item.initiativeId)) continue;
          this.opts.cards.assignCardInitiative(card.id, item.initiativeId);
          claimed.add(card.id);
          assigned += 1;
        }
        for (const group of parsed.create ?? []) {
          const title = this.opts.scrubber.scrubText(group.title ?? "").trim();
          const summary = this.opts.scrubber.scrubText(group.summary ?? "").trim();
          const validIds = [...new Set(group.cardIds ?? [])].filter((id) => !claimed.has(id) && Boolean(cardById.get(id) && !cardById.get(id)!.initiativeId));
          if (!title || validIds.length < 2) continue;
          const init = this.opts.cards.upsertInitiative({ mate: mateId, title, summary });
          created += 1;
          for (const cid of validIds) {
            this.opts.cards.assignCardInitiative(cid, init.id);
            claimed.add(cid);
            assigned += 1;
          }
        }
      } catch {}
    }

    const initiatives = this.opts.cards.listInitiatives(mate);
    if (created || assigned) this.opts.bus.publish("dream.initiatives_updated", { mate: mate ?? "all", created, assigned });
    return { created, assigned, initiatives };
  }

  listCheckpoints(limit = 20): DreamerCheckpoint[] {
    const root = join(this.opts.memoryDir, "dreamer_runs", "heartbeat");
    if (!existsSync(root)) return [];
    const items: DreamerCheckpoint[] = [];
    const walk = (dir: string, kind: "heartbeat" | "daily") => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full, entry.name === "daily" ? "daily" : kind);
        else if (entry.name.endsWith(".md")) {
          items.push({ id: entry.name.replace(/\.md$/u, ""), kind, path: full, createdAt: statSync(full).mtimeMs, content: readFileSync(full, "utf8") });
        }
      }
    };
    walk(root, "heartbeat");
    return items.sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
  }
}
