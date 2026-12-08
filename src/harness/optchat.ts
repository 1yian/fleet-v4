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

const summarizeLine = (text: string) => {
  const s = text.replaceAll(/\s+/gu, " ").trim();
  return s.length <= 140 ? s : `${s.slice(0, 137)}...`;
};

const fmtBlock = (items: OptChatRecord[], startId: number, previewLen = 48) =>
  items.length === 1
    ? `${startId}+1|${items[0]!.kind}: ${items[0]!.summary}`
    : `${startId}+${items.length}|${summarizeLine(items.map((r) => `${r.kind}: ${r.summary.slice(0, previewLen)}`).join(" ; "))}`;

export class OptChatArchive {
  private readonly dir: string;
  private readonly cache = new Map<string, OptChatTreeState>();

  constructor(fleetHome: string) {
    this.dir = join(fleetHome, "harness", "optchat");
    mkdirSync(this.dir, { recursive: true });
  }

  private filePath(profile: string): string {
    return join(this.dir, `${profile.replaceAll(/[^A-Za-z0-9_-]/gu, "_")}.json`);
  }

  load(profile: string): OptChatTreeState {
    const cached = this.cache.get(profile);
    if (cached) return cached;
    const p = this.filePath(profile);
    let state: OptChatTreeState = { profile, records: [], foldedThrough: 0, lastFoldAt: null };
    if (existsSync(p)) {
      try {
        state = JSON.parse(readFileSync(p, "utf8")) as OptChatTreeState;
      } catch {}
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
    const record: OptChatRecord = { id: state.records.length, kind, text, summary: summarizeLine(text), ts: Date.now() };
    state.records.push(record);
    this.save(state);
    return record;
  }

  fold(profile: string): { readonly foldedCount: number; readonly totalRecords: number } {
    const state = this.load(profile);
    const foldedThrough = Math.max(0, state.records.length - 4);
    this.save({ ...state, foldedThrough, lastFoldAt: Date.now() });
    return { foldedCount: foldedThrough, totalRecords: state.records.length };
  }

  renderCompactView(profile: string): string {
    const state = this.load(profile);
    if (!state.foldedThrough || !state.records.length) return "";
    const lines: string[] = [];
    for (let idx = 0; idx < state.foldedThrough; ) {
      let block = 1;
      while (block * 2 <= state.foldedThrough - idx && idx % (block * 2) === 0 && block < 8) block *= 2;
      lines.push(fmtBlock(state.records.slice(idx, idx + block), idx));
      idx += block;
    }
    return lines.join("\n");
  }

  zoom(profile: string, id: number, n = 1): string {
    const state = this.load(profile);
    if (!state.records.length) return "Archive is empty.";
    const clamped = Math.max(0, Math.min(id, state.records.length - 1));
    if (n <= 1) {
      const rec = state.records[clamped];
      return rec ? `[#${rec.id} ${rec.kind} @ ${new Date(rec.ts).toISOString()}]\n${rec.text}` : `No record at id ${id}.`;
    }
    const slice = state.records.slice(clamped, clamped + n);
    if (!slice.length) return `No records in range ${id}+${n}.`;
    const half = Math.max(1, Math.floor(n / 2));
    const parts = [fmtBlock(slice.slice(0, half), clamped, 60)];
    if (slice.length > half) parts.push(fmtBlock(slice.slice(half), clamped + half, 60));
    return parts.join("\n");
  }

  getSummary(profile: string) {
    const state = this.load(profile);
    return { profile, totalRecords: state.records.length, foldedThrough: state.foldedThrough, lastFoldAt: state.lastFoldAt, view: this.renderCompactView(profile) };
  }
}
