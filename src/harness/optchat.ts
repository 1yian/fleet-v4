import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface OptChatRecord {
  readonly id: number;
  readonly kind: "user" | "assistant" | "tool" | "system";
  readonly text: string;
  readonly summary: string;
  readonly ts: number;
}

export interface OptChatTreeState {
  readonly profile: string;
  readonly records: OptChatRecord[];
  readonly foldedThrough: number;
  readonly lastFoldAt: number | null;
}

function summarizeLine(text: string): string {
  const oneLine = text.replaceAll(/\s+/gu, " ").trim();
  return oneLine.length <= 140 ? oneLine : `${oneLine.slice(0, 137)}...`;
}

export class OptChatArchive {
  private readonly dir: string;
  private readonly cache = new Map<string, OptChatTreeState>();

  constructor(fleetHome: string) {
    this.dir = join(fleetHome, "harness", "optchat");
    mkdirSync(this.dir, { recursive: true });
  }

  private filePath(profile: string): string {
    const safe = profile.replaceAll(/[^A-Za-z0-9_-]/gu, "_");
    return join(this.dir, `${safe}.json`);
  }

  load(profile: string): OptChatTreeState {
    const cached = this.cache.get(profile);
    if (cached) return cached;
    const p = this.filePath(profile);
    let state: OptChatTreeState;
    if (existsSync(p)) {
      try {
        state = JSON.parse(readFileSync(p, "utf8")) as OptChatTreeState;
      } catch {
        state = { profile, records: [], foldedThrough: 0, lastFoldAt: null };
      }
    } else {
      state = { profile, records: [], foldedThrough: 0, lastFoldAt: null };
    }
    this.cache.set(profile, state);
    return state;
  }

  private save(state: OptChatTreeState): void {
    this.cache.set(state.profile, state);
    writeFileSync(this.filePath(state.profile), JSON.stringify(state, null, 2), "utf8");
  }

  append(profile: string, kind: OptChatRecord["kind"], text: string): OptChatRecord {
    const state = this.load(profile);
    const record: OptChatRecord = {
      id: state.records.length,
      kind,
      text,
      summary: summarizeLine(text),
      ts: Date.now(),
    };
    state.records.push(record);
    this.save(state);
    return record;
  }

  fold(profile: string): { readonly foldedCount: number; readonly totalRecords: number } {
    const state = this.load(profile);
    const foldedThrough = Math.max(0, state.records.length - 4);
    const next: OptChatTreeState = {
      ...state,
      foldedThrough,
      lastFoldAt: Date.now(),
    };
    this.save(next);
    return { foldedCount: foldedThrough, totalRecords: state.records.length };
  }

  renderCompactView(profile: string): string {
    const state = this.load(profile);
    if (state.foldedThrough === 0 || state.records.length === 0) return "";
    const lines: string[] = [];
    let idx = 0;
    while (idx < state.foldedThrough) {
      const remaining = state.foldedThrough - idx;
      let block = 1;
      while (block * 2 <= remaining && idx % (block * 2) === 0 && block < 8) {
        block *= 2;
      }
      if (block === 1) {
        const rec = state.records[idx]!;
        lines.push(`${rec.id}+1|${rec.kind}: ${rec.summary}`);
      } else {
        const slice = state.records.slice(idx, idx + block);
        const combined = slice.map((r) => `${r.kind}: ${r.summary.slice(0, 48)}`).join(" ; ");
        lines.push(`${idx}+${block}|${summarizeLine(combined)}`);
      }
      idx += block;
    }
    return lines.join("\n");
  }

  zoom(profile: string, id: number, n = 1): string {
    const state = this.load(profile);
    const clampedId = Math.max(0, Math.min(id, state.records.length - 1));
    if (state.records.length === 0) return "Archive is empty.";
    if (n <= 1) {
      const rec = state.records[clampedId];
      if (!rec) return `No record at id ${id}.`;
      return `[#${rec.id} ${rec.kind} @ ${new Date(rec.ts).toISOString()}]\n${rec.text}`;
    }
    const half = Math.max(1, Math.floor(n / 2));
    const slice = state.records.slice(clampedId, clampedId + n);
    if (slice.length === 0) return `No records in range ${id}+${n}.`;
    const firstHalf = slice.slice(0, half);
    const secondHalf = slice.slice(half);
    const fmt = (items: OptChatRecord[], startId: number): string =>
      items.length === 1
        ? `${startId}+1|${items[0]!.kind}: ${items[0]!.summary}`
        : `${startId}+${items.length}|${summarizeLine(items.map((r) => `${r.kind}: ${r.summary.slice(0, 60)}`).join(" ; "))}`;
    const out = [fmt(firstHalf, clampedId)];
    if (secondHalf.length > 0) out.push(fmt(secondHalf, clampedId + half));
    return out.join("\n");
  }

  getSummary(profile: string): {
    readonly profile: string;
    readonly totalRecords: number;
    readonly foldedThrough: number;
    readonly lastFoldAt: number | null;
    readonly view: string;
  } {
    const state = this.load(profile);
    return {
      profile,
      totalRecords: state.records.length,
      foldedThrough: state.foldedThrough,
      lastFoldAt: state.lastFoldAt,
      view: this.renderCompactView(profile),
    };
  }
}
