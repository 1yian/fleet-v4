import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { EventBus } from "../board/bus.ts";
import type { CardStore } from "../board/store.ts";
import type { ModelRouter } from "../router/modelRouter.ts";
import type { SecretScrubber } from "../security/secretScrubber.ts";

export const PROACTIVE_INTERVAL_MS = 3 * 60 * 60_000;
export const NIGHTLY_DREAM_HOUR = 3;
export const DREAM_EVERY_N_TURNS = 8;
export const DREAM_EVERY_N_CARDS = 5;

const promptPath = (file: string) => resolve(import.meta.dirname, "../../prompts", file);
const localDateKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

export interface DreamScheduleState {
  readonly lastHeartbeatAt: number;
  readonly lastNightlyDate: string | null;
  readonly lastWakeHash: string | null;
  readonly turnsSinceDream: Record<string, number>;
  readonly cardsSinceDream: Record<string, number>;
}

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

  private async completeJson<T>(promptFile: string, content: string, timeoutMs = 30_000, tier = "dreaming"): Promise<T | null> {
    const res = await this.opts.router.completeText(tier, {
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

  private schedulePath(): string {
    return join(this.opts.memoryDir, "dreamer_runs", "schedule.json");
  }

  getScheduleState(): DreamScheduleState {
    const p = this.schedulePath();
    const empty: DreamScheduleState = { lastHeartbeatAt: 0, lastNightlyDate: null, lastWakeHash: null, turnsSinceDream: {}, cardsSinceDream: {} };
    if (!existsSync(p)) return empty;
    try {
      const parsed = JSON.parse(readFileSync(p, "utf8")) as Partial<DreamScheduleState>;
      const cleanCounts = (raw: unknown): Record<string, number> => {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
        return Object.fromEntries(Object.entries(raw as Record<string, unknown>).filter(([, v]) => typeof v === "number" && Number.isFinite(v) && v >= 0) as Array<[string, number]>);
      };
      return {
        lastHeartbeatAt: typeof parsed.lastHeartbeatAt === "number" ? parsed.lastHeartbeatAt : 0,
        lastNightlyDate: typeof parsed.lastNightlyDate === "string" ? parsed.lastNightlyDate : null,
        lastWakeHash: typeof parsed.lastWakeHash === "string" ? parsed.lastWakeHash : null,
        turnsSinceDream: cleanCounts(parsed.turnsSinceDream),
        cardsSinceDream: cleanCounts(parsed.cardsSinceDream),
      };
    } catch {
      return empty;
    }
  }

  recordMateTurn(mateId: string, everyNTurns = DREAM_EVERY_N_TURNS): boolean {
    const s = this.getScheduleState();
    const next = (s.turnsSinceDream[mateId] ?? 0) + 1;
    this.updateScheduleState({ turnsSinceDream: { ...s.turnsSinceDream, [mateId]: next } });
    return everyNTurns > 0 && next >= everyNTurns;
  }

  recordCardClosed(mateId: string, everyNCards = DREAM_EVERY_N_CARDS): boolean {
    const s = this.getScheduleState();
    const next = (s.cardsSinceDream[mateId] ?? 0) + 1;
    this.updateScheduleState({ cardsSinceDream: { ...s.cardsSinceDream, [mateId]: next } });
    return everyNCards > 0 && next >= everyNCards;
  }

  resetMateCounters(mateId: string): void {
    const s = this.getScheduleState();
    this.updateScheduleState({
      turnsSinceDream: { ...s.turnsSinceDream, [mateId]: 0 },
      cardsSinceDream: { ...s.cardsSinceDream, [mateId]: 0 },
    });
  }

  buildRolloutExcerpt(mateId: string, recentMessages: readonly { readonly role: string; readonly text: string }[]): string {
    const chatPart = recentMessages.map((m) => `${m.role}: ${m.text}`).join("\n");
    const recentCards = this.opts.cards
      .list({ mate: mateId })
      .filter((c) => c.createdBy !== "system:review")
      .slice(0, 12)
      .map((c) => `- [${c.id}] ${c.state}${c.project ? ` (${c.project})` : ""}: ${c.title}${c.result ? ` -> ${c.result.slice(0, 160)}` : ""}`)
      .join("\n");
    return [chatPart, recentCards ? `Recent cards for ${mateId}:\n${recentCards}` : ""].filter(Boolean).join("\n\n");
  }

  updateScheduleState(patch: Partial<DreamScheduleState>): DreamScheduleState {
    const next = { ...this.getScheduleState(), ...patch };
    const p = this.schedulePath();
    mkdirSync(join(this.opts.memoryDir, "dreamer_runs"), { recursive: true });
    writeFileSync(p, JSON.stringify(next, null, 2), "utf8");
    return next;
  }

  seedScheduleIfNew(now = new Date()): void {
    const s = this.getScheduleState();
    if (s.lastHeartbeatAt === 0 && s.lastNightlyDate === null) {
      this.updateScheduleState({ lastHeartbeatAt: now.getTime(), lastNightlyDate: localDateKey(now) });
    }
  }

  isHeartbeatDue(now = Date.now(), intervalMs = PROACTIVE_INTERVAL_MS): boolean {
    const { lastHeartbeatAt } = this.getScheduleState();
    return now - lastHeartbeatAt >= intervalMs;
  }

  isNightlyDue(now = new Date(), hour = NIGHTLY_DREAM_HOUR): boolean {
    if (now.getHours() < hour) return false;
    return this.getScheduleState().lastNightlyDate !== localDateKey(now);
  }

  markNightlyComplete(now = new Date()): void {
    this.updateScheduleState({ lastNightlyDate: localDateKey(now) });
  }

  shouldDeliverWake(summary: string): boolean {
    const clean = summary.replaceAll(/\s+/gu, " ").trim();
    if (!clean) return false;
    const hash = createHash("sha256").update(clean).digest("hex").slice(0, 16);
    if (this.getScheduleState().lastWakeHash === hash) return false;
    this.updateScheduleState({ lastWakeHash: hash });
    return true;
  }

  buildProactiveContext(kind: "heartbeat" | "daily", recentFirstMateText: string): string {
    const now = new Date();
    const openCards = this.opts.cards.list().filter((c) => c.state !== "done" && c.state !== "canceled");
    const globalMem = this.readScope("global");
    const prev = this.listCheckpoints(1)[0];
    return [
      `Run kind: ${kind}`,
      `UTC timestamp: ${now.toISOString()}`,
      `Local time: ${now.toLocaleString()} (${Intl.DateTimeFormat().resolvedOptions().timeZone})`,
      `Previous checkpoint (${prev ? `${prev.kind} at ${new Date(prev.createdAt).toISOString()}` : "none - first run"}):\n${prev?.content ?? "(none)"}`,
      `Global memory_summary.md:\n${globalMem.summary}`,
      `Global MEMORY.md:\n${globalMem.handbook}`,
      `Open cards (${openCards.length}):\n${openCards.slice(0, 30).map((c) => `- [${c.id}] ${c.state} (holder=${c.holder}${c.project ? `, project=${c.project}` : ""}${c.snoozeUntil ? `, snoozed_until=${new Date(c.snoozeUntil).toISOString()}` : ""}): ${c.title}`).join("\n") || "(none)"}`,
      `Recent captain-First Mate conversation:\n${this.opts.scrubber.scrubText(recentFirstMateText.slice(-8_000)) || "(none)"}`,
    ].join("\n\n");
  }

  async saveProactiveCheckpoint(
    kind: "heartbeat" | "daily",
    markdown: string,
    wakeFirstMate: boolean,
    wakeSummary: string,
    startedAt = new Date(),
  ): Promise<{ readonly checkpoint: DreamerCheckpoint; readonly wakeFirstMate: boolean; readonly wakeSummary: string }> {
    const dateStr = startedAt.toISOString().slice(0, 10);
    const timeStr = startedAt.toISOString().slice(11, 19).replaceAll(":", "-");
    const baseDir = kind === "daily" ? join(this.opts.memoryDir, "dreamer_runs", "heartbeat", "daily") : join(this.opts.memoryDir, "dreamer_runs", "heartbeat", dateStr);
    mkdirSync(baseDir, { recursive: true });
    const filePath = join(baseDir, kind === "daily" ? `${dateStr}.md` : `${timeStr}Z.md`);
    const cleanMd = this.opts.scrubber.scrubText(markdown.trim()) || `# Heartbeat | ${startedAt.toISOString()}\n\n## Summary\n- Stayed quiet.\n`;
    const cleanWake = this.opts.scrubber.scrubText(wakeSummary.trim());
    writeFileSync(filePath, cleanMd, "utf8");

    const cutoff = Date.now() - 14 * 24 * 60 * 60 * 1000;
    for (const cp of this.listCheckpoints(500)) {
      if (cp.createdAt < cutoff) try { rmSync(cp.path, { force: true }); } catch {}
    }

    this.updateScheduleState(kind === "daily" ? { lastHeartbeatAt: startedAt.getTime(), lastNightlyDate: localDateKey(startedAt) } : { lastHeartbeatAt: startedAt.getTime() });
    const checkpoint: DreamerCheckpoint = { id: `${kind}-${dateStr}-${timeStr}`, kind, path: filePath, createdAt: startedAt.getTime(), content: cleanMd };
    this.opts.bus.publish("dream.proactive", { kind, wakeFirstMate, wakeSummary: cleanWake, checkpointId: checkpoint.id, path: filePath });
    return { checkpoint, wakeFirstMate, wakeSummary: cleanWake };
  }

  async runProactiveDreamer(
    kind: "heartbeat" | "daily",
    recentFirstMateText: string,
  ): Promise<{ readonly checkpoint: DreamerCheckpoint; readonly wakeFirstMate: boolean; readonly wakeSummary: string }> {
    const startedAt = new Date();
    const res = await this.opts.router.completeText("dreaming", {
      systemPrompt: readFileSync(promptPath("dreamer-proactive.md"), "utf8"),
      prompt: this.buildProactiveContext(kind, recentFirstMateText),
      timeoutMs: 45_000,
    });
    const fallback = `# Heartbeat | ${startedAt.toISOString()}\n\n## Summary\n- Stayed quiet (fallback run).\n`;
    return this.saveProactiveCheckpoint(kind, res?.text || fallback, false, "", startedAt);
  }

  async clusterInitiatives(
    mate?: string,
  ): Promise<{ readonly created: number; readonly assigned: number; readonly initiatives: ReturnType<CardStore["listInitiatives"]> }> {
    const allCards = mate ? this.opts.cards.list({ mate }) : this.opts.cards.list();
    const mates = mate ? [mate] : [...new Set(allCards.map((c) => c.mate))];
    let created = 0;
    let assigned = 0;

    for (const mateId of mates) {
      const mateCards = allCards.filter(c => c.mate === mateId);
      if (!mateCards.length) continue;
      const existing = this.opts.cards.listInitiatives(mateId);
      const known = new Set(existing.map(i => i.id));
      const snapshot = new Map(mateCards.map(c => [c.id, c]));
      const claimed = new Set<string>();
      const movable = (id: string) => {
        const original = snapshot.get(id);
        const current = this.opts.cards.get(id);
        return original && current && current.initiativeSource !== "manual" && original.initiativeId === current.initiativeId && !claimed.has(id);
      };
      const recordAssignment = (cardId: string, initiativeId: string) => {
        claimed.add(cardId);
        assigned++;
        this.opts.bus.publish("initiative.decision", { cardId, initiativeId, method: "llm", confidence: null });
      };
      try {
        const payload = { mate: mateId, initiatives: existing.map(({ id, title, summary }) => ({ id, title, summary })),
          cards: mateCards.map(c => ({ id: c.id, title: c.title, description: c.searchDescription || c.body.slice(0, 120), project: c.project, needs: c.needs, initiativeId: c.initiativeId, locked: c.initiativeSource === "manual" })) };
        const plan = await this.completeJson<{
          assign?: Array<{ cardId: string; initiativeId: string }>;
          create?: Array<{ title: string; summary: string; cardIds: string[] }>;
          rename?: Array<{ id: string; title: string; summary: string }>;
          retire?: string[];
        }>("dream-initiatives.md", this.opts.scrubber.scrubText(JSON.stringify(payload)), 25_000, "initiatives");
        if (!plan || !["assign", "create", "rename", "retire"].some(key => key in plan)) throw new Error("Missing clustering plan");
        for (const { cardId, initiativeId } of plan.assign ?? []) {
          if (known.has(initiativeId) && this.opts.cards.getInitiative(initiativeId) && snapshot.get(cardId)?.initiativeId !== initiativeId
            && movable(cardId) && this.opts.cards.assignCardInitiative(cardId, initiativeId, "auto")) recordAssignment(cardId, initiativeId);
        }
        for (const group of plan.create ?? []) {
          const ids = [...new Set(group.cardIds)].filter(movable);
          if (ids.length < 2 || !group.title?.trim()) continue;
          const init = this.opts.cards.createInitiativeWithCards({ mate: mateId, title: this.opts.scrubber.scrubText(group.title), summary: this.opts.scrubber.scrubText(group.summary ?? "") }, ids, "auto");
          if (!init) continue;
          created++;
          for (const id of ids) recordAssignment(id, init.id);
        }
        for (const item of plan.rename ?? []) {
          if (known.has(item.id) && item.title?.trim()) this.opts.cards.renameInitiative(item.id, this.opts.scrubber.scrubText(item.title), this.opts.scrubber.scrubText(item.summary ?? ""));
        }
        for (const id of plan.retire ?? []) {
          if (known.has(id) && !this.opts.cards.list({ initiativeId: id }).length) this.opts.cards.deleteInitiative(id);
        }
      } catch (error) {
        this.opts.bus.publish("initiative.error", { mate: mateId, operation: "cluster", reason: this.opts.scrubber.scrubText(String(error)) });
      }
    }

    this.opts.cards.pruneUndersizedInitiatives(mate);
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
