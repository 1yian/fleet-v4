import { Database } from "bun:sqlite";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AssistantEntry, type Conversation, type ConversationView, type EntryId, type EntryRecord, type LiveState } from "@earendil-works/pi-durable";
import { type CardStore, DEFAULT_WAKE_GAP_MS, type WakeBatch } from "../board/store.ts";
import type { HostConfig } from "../config/schema.ts";
import { isUsageLimitError } from "../router/modelRouter.ts";
import { runOnHost, shellQuote } from "../runner/hosts.ts";
import type { SecretScrubber } from "../security/secretScrubber.ts";
import type { ChatMessage, ChatToolTrace, LiveStreamState } from "./runtime.ts";

export const fixedReplyId = (requestId: string) => `${requestId}-a`;

export class ChatLog {
  private readonly db: Database;
  private readonly saved = new Map<string, { positions: number[]; rows: Map<number, ChatMessage> }>();
  readonly histories = new Map<string, ChatMessage[]>();

  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "history.sqlite");
    closeSync(openSync(path, "a", 0o600));
    for (const file of [path, `${path}-wal`, `${path}-shm`]) if (existsSync(file)) chmodSync(file, 0o600);
    this.db = new Database(path);
    this.db.run(`PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS messages (mate TEXT NOT NULL, position INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY (mate, position))`);
  }

  migrateFirstMate() {
    const legacy = join(this.dir, "firstmate.json");
    const existing = this.db.query("SELECT 1 FROM messages WHERE mate = 'firstmate' LIMIT 1");
    if (!existsSync(legacy) || existing.get()) return;
    const raw = readFileSync(legacy, "utf8");
    let history: ChatMessage[];
    try { history = JSON.parse(raw) as ChatMessage[]; } catch { return; }
    if (!Array.isArray(history)) return;
    const migrated = this.db.transaction(() => {
      if (existing.get()) return false;
      const insert = this.db.query("INSERT INTO messages (mate, position, payload) VALUES ('firstmate', ?, ?)");
      for (const [position, message] of history.entries()) insert.run(position, JSON.stringify(message));
      return true;
    })();
    if (!migrated) return;
    this.histories.delete("firstmate");
    this.saved.delete("firstmate");
    try { unlinkSync(legacy); } catch {}
  }

  history(mate: string): ChatMessage[] {
    const cached = this.histories.get(mate);
    if (cached) return cached;
    const rows = this.db.query("SELECT position, payload FROM messages WHERE mate = ? ORDER BY position").all(mate) as { position: number; payload: string }[];
    const saved = new Map(rows.map(({ position, payload }) => [position, JSON.parse(payload) as ChatMessage]));
    const history = [...saved.values()];
    this.saved.set(mate, { positions: [...saved.keys()], rows: saved });
    this.histories.set(mate, history);
    return history;
  }

  save(mate: string, history: ChatMessage[]) {
    const pending = new Set(history.filter((m) => m.awaitingReply && m.cardReply).map((m) => fixedReplyId(m.id)));
    const positions = this.saved.get(mate)?.positions ?? [], retained = new Map<number, ChatMessage>();
    const base = (positions.at(-1) ?? -1) + 1 - positions.length;
    history.forEach((msg, i) => {
      if (msg.awaitingReply || pending.has(msg.id) || (msg.cardReply?.kind && msg.archived === false) || i >= history.length - 300) retained.set(positions[i] ?? base + i, msg);
    });
    this.persist(mate, history, retained);
  }

  private persist(mate: string, history: ChatMessage[], retained: Map<number, ChatMessage>) {
    const previous = this.saved.get(mate);
    this.db.transaction(() => {
      for (const [i, msg] of retained) {
        if (previous?.rows.get(i) !== msg) this.db.query("INSERT OR REPLACE INTO messages (mate, position, payload) VALUES (?, ?, ?)").run(mate, i, JSON.stringify(msg));
      }
      if (previous) for (const i of previous.rows.keys()) if (!retained.has(i)) this.db.query("DELETE FROM messages WHERE mate = ? AND position = ?").run(mate, i);
    })();
    this.saved.set(mate, { positions: previous?.positions ?? [], rows: retained });
    this.histories.set(mate, history);
  }

  close() { this.db.close(); }
}

export type ChatTurnBlock =
  | { readonly type: "text"; readonly text: string; readonly version?: 1; readonly turnId?: string; readonly partId?: string; readonly seq?: number; readonly kind?: "text"; readonly payload?: string; readonly fallbackText?: string }
  | { readonly type: "visual"; version: 1; turnId: string; partId: string; seq: number; kind: "visual"; payload: { openui?: string }; fallbackText: string }
  | { readonly type: "card"; readonly text: string; readonly cardId: string }
  | { readonly type: "tools"; readonly callId: string };

const textFrom = (m?: AssistantMessage) => m?.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("") ?? "";
const thinkingFrom = (m?: AssistantMessage) => m?.content.flatMap((b) => (b.type === "thinking" && b.thinking ? [b.thinking] : [])).join("\n\n") ?? "";
export type ChatActivityBlock =
  | { readonly type: "thinking"; readonly text: string }
  | { readonly type: "tool"; readonly callId: string };

function activityFrom(msg: AssistantMessage | undefined): ChatActivityBlock[] {
  return msg?.content.flatMap<ChatActivityBlock>((b) => {
    if (b.type === "thinking" && b.thinking) return [{ type: "thinking", text: b.thinking }];
    if (b.type === "toolCall") return [{ type: "tool", callId: b.id }];
    return [];
  }) ?? [];
}

function scrubActivity(blocks: ChatActivityBlock[], clean: (parts: string[]) => string[]): ChatActivityBlock[] {
  const cleaned = clean(blocks.flatMap((b) => (b.type === "thinking" ? [b.text] : []))); let next = 0;
  return blocks.flatMap<ChatActivityBlock>((b) => {
    if (b.type !== "thinking") return [b];
    const text = cleaned[next++]!;
    return text.trim() ? [{ type: "thinking", text }] : [];
  });
}

export function generationSnapshot(view: ConversationView) {
  const live = view.docs["pi.live"] as LiveState | undefined, msg = live?.generation?.message;
  return { msg, partialText: textFrom(msg), partialThinking: thinkingFrom(msg), thinkingActive: msg?.content.at(-1)?.type === "thinking", hasGeneration: Boolean(live?.generation) };
}

export class ChatTurnStream {
  private readonly rounds = new Map<EntryId, ChatActivityBlock[]>();
  private lastEntry: number;
  private partial: ChatActivityBlock[] = [];
  private stickyPartialText = "";
  constructor(initial: ConversationView, private readonly clean: (parts: string[]) => string[]) { this.lastEntry = initial.entries.at(-1)?.id ?? 0; }
  private record(entry: EntryRecord) {
    const msg = entry.model?.[0];
    if (AssistantEntry.is(entry) && msg?.role === "assistant") {
      this.rounds.set(entry.id, activityFrom(msg));
      this.partial = [];
      this.stickyPartialText = msg.content.some((b) => b.type === "toolCall") ? "" : textFrom(msg);
    }
  }
  update(view: ConversationView) {
    for (const entry of view.entries) if (entry.id > this.lastEntry) { this.record(entry); this.lastEntry = entry.id; }
    const snap = generationSnapshot(view);
    if (snap.hasGeneration) this.partial = activityFrom(snap.msg);
    if (snap.partialText) this.stickyPartialText = snap.partialText; else if (snap.hasGeneration && snap.thinkingActive) this.stickyPartialText = "";
    return { partialText: snap.partialText || (!snap.hasGeneration ? this.stickyPartialText : ""), activity: this.finish(), thinkingActive: snap.thinkingActive };
  }
  finish(answer?: EntryRecord) {
    if (answer) this.record(answer);
    return scrubActivity([...this.rounds.values(), this.partial].flat(), this.clean);
  }
}

export const turnTranscript = (blocks?: ChatTurnBlock[]) => blocks?.flatMap((b) => (b.type === "visual" ? [b.fallbackText] : b.type === "text" ? [b.text] : [])).join("\n\n") ?? "";

export class ChatTurnActivity {
  private latestEntry: EntryId | undefined;
  private readonly rounds = new Set<EntryId>();
  private readonly ordered: ChatTurnBlock[] = [];
  private readonly turnId = crypto.randomUUID();
  constructor(lastEntry: EntryId | undefined, private readonly clean: (text: string) => string) { this.latestEntry = lastEntry; }
  private textPart = (text: string, seq: number): ChatTurnBlock => ({ type: "text", text, version: 1, turnId: this.turnId, partId: `${this.turnId}:${seq}`, seq, kind: "text", payload: text, fallbackText: text });
  observe(entries: readonly EntryRecord[]) {
    for (const entry of entries) {
      if (this.latestEntry !== undefined && entry.id <= this.latestEntry) continue;
      this.latestEntry = entry.id;
      const msg = entry.model?.[0]; if (msg?.role !== "assistant" || !msg.content.some((b) => b.type === "toolCall")) continue;
      for (const b of msg.content) {
        if (b.type === "text" && b.text.trim()) this.ordered.push(this.textPart(this.clean(b.text), this.ordered.length));
      }
      this.rounds.add(entry.id);
    }
  }
  get retained() { return this.ordered.length; }
  blocks(answer?: { id?: EntryId; text: string }): ChatTurnBlock[] | undefined {
    if (!this.ordered.length) return undefined;
    const out = [...this.ordered];
    if (answer?.text && (answer.id === undefined || !this.rounds.has(answer.id))) out.push(this.textPart(answer.text, this.ordered.length));
    return out;
  }
}

export const WAKE_COALESCE_MS = 3_000;

export type WakeAdmission = { readonly delivered: boolean; readonly run?: () => Promise<void> };

export class MateTurns {
  private readonly captains: Array<() => Promise<void>> = [];
  private wake?: () => Promise<void>;
  private active?: Promise<void>;
  private retryAfter = 0;
  private lastWakeAt = 0;
  constructor(private readonly minWakeGapMs = DEFAULT_WAKE_GAP_MS, private readonly coalesceMs = WAKE_COALESCE_MS, private readonly shutdown?: AbortSignal) {}
  private admitting?: Promise<void>;
  async drain() { while (this.active ?? this.admitting) await (this.active ?? this.admitting); }
  private start() {
    if (this.active) return;
    this.active = Promise.resolve().then(async () => {
      for (let next; (next = this.captains.shift() ?? this.wake);) await next();
      this.active = undefined;
    });
  }
  run<T>(turn: () => Promise<T>): Promise<T> {
    const result = Promise.withResolvers<T>();
    this.captains.push(async () => {
      try { result.resolve(await turn()); } catch (error) { result.reject(error); }
    });
    this.start();
    return result.promise;
  }
  private async admitWake(store: CardStore, prepare: (batch: WakeBatch) => Promise<WakeAdmission>) {
    if (this.shutdown?.aborted) return;
    const batch = store.dequeueWakes("firstmate");
    if (!batch) return;
    const { delivered, run } = await prepare(batch);
    if (this.shutdown?.aborted) return;
    if (run) await new Promise<void>((resolve, reject) => {
      this.wake = async () => { this.wake = undefined; try { await run(); resolve(); } catch (error) { reject(error); } };
      this.start();
    });
    if (this.shutdown?.aborted) return;
    store.ackWakes("firstmate", batch.batchId, delivered ? batch.notes : [], this.minWakeGapMs);
    if (delivered) this.lastWakeAt = Date.now();
  }
  poll(store: CardStore, prepare: (batch: WakeBatch) => Promise<WakeAdmission>, onError: (err: unknown) => void) {
    const now = Date.now();
    if (this.admitting || this.retryAfter > now || now - this.lastWakeAt < this.minWakeGapMs) return;
    const pending = store.pendingWake();
    if (!pending || (!pending.hasBatch && now - pending.earliestAt < this.coalesceMs)) return;
    const admitting = this.admitting = this.admitWake(store, prepare)
      .catch((err: unknown) => { this.retryAfter = Date.now() + 60_000; onError(err); })
      .finally(() => { if (this.admitting === admitting) this.admitting = undefined; });
  }
}

export const workerNudge = "End this turn with a fleet-worker report: ready-to-merge when verified and ready for your mate to land, merged once landed on mate approval, done for non-merge work, or blocked/needs-decision if you cannot proceed. Otherwise keep working in this conversation.";

export function workerSettlement(turn: { status: string; reason?: string; detail?: unknown }, continuations: number, transientRetries = 0): { action: "stop" | "fail"; message: string } | { action: "continue"; message: string; delayMs: number; fallback?: true } {
  const detail = typeof turn.detail === "string" ? turn.detail : JSON.stringify(turn.detail), message = turn.status === "done" ? "Worker replied without a handoff report" : `Worker turn ended ${turn.status} (${turn.reason ?? "unknown reason"}${detail ? `: ${detail}` : ""})`;
  const modelFailure = turn.status === "unanswered" && (turn.reason === "model_error" || turn.reason === "run_failed");
  const fallback = modelFailure && isUsageLimitError(detail);
  const progress = turn.status === "done" || (turn.status === "unanswered" && turn.reason === "turn_limit"), transient = modelFailure && /\b(?:408|429|5\d\d|overloaded|unavailable|econnreset|etimedout|timeout)\b|rate.?limit|timed out|connection reset|fetch failed|temporar(?:y|ily)/i.test(detail ?? "");
  if (fallback) return transientRetries >= 3 ? { action: "fail", message } : { action: "continue", message, delayMs: 0, fallback: true };
  if ((!progress && !transient) || (transient && transientRetries >= 3)) return { action: "fail", message };
  if (turn.status === "done" && continuations >= 3) return { action: "stop", message: `${message}; continuation budget exhausted. Review the worker's progress.` };
  return { action: "continue", message, delayMs: transient ? 1000 * 2 ** transientRetries : 0 };
}

export async function checkpointWorktree(host: HostConfig, cwd: string, branch: string): Promise<string> {
  const cmd = [
    "set -eu; umask 077; unset GIT_DIR GIT_COMMON_DIR GIT_WORK_TREE GIT_INDEX_FILE", 'test "$(git rev-parse --show-toplevel)" = "$(pwd -P)" || exit 2', `expected=${shellQuote(`refs/heads/${branch}`)}`,
    'admin=$(git rev-parse --absolute-git-dir); op=; state=; for dir in rebase-merge rebase-apply; do if [ -d "$admin/$dir" ]; then op=rebase; state=$dir; break; fi; done',
    'if [ "$op" = rebase ]; then test "$(cat "$admin/$state/head-name")" = "$expected" || exit 2; else test "$(git symbolic-ref -q HEAD)" = "$expected" || exit 2; if [ -f "$admin/MERGE_HEAD" ]; then op=merge; fi; fi',
    'if [ -n "$op" ]; then save=$(mktemp -d "$admin/fleet-checkpoint.XXXXXXXX"); head=$(git rev-parse HEAD); for f in index "$state" MERGE_HEAD MERGE_MSG MERGE_MODE MERGE_AUTOSTASH ORIG_HEAD; do [ -n "$f" ] && [ -e "$admin/$f" ] && cp -R "$admin/$f" "$save/"; done; git status --porcelain=v1 -z > "$save/status"; tree=$(export GIT_INDEX_FILE="$save/snapshot-index"; git read-tree HEAD && git add -A && git write-tree) || exit 1; snapshot=$(git commit-tree "$tree" -p "$head" -m "Interrupted $op on $expected"); ref="refs/fleet/checkpoints/$(basename "$save")"; git update-ref "$ref" "$snapshot" ""; git "$op" --abort || { echo "$op abort failed; recovery: $ref and $save" >&2; exit 1; }; printf \'Aborted interrupted %s at %s; working files saved at %s, index and operation state at %s.\\n\' "$op" "$head" "$ref" "$save"; fi',
    'test "$(git symbolic-ref -q HEAD)" = "$expected" || exit 2; dirty=$(git status --porcelain) || exit 1; [ -n "$dirty" ] || exit 0',
    'for ref in MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD; do git rev-parse --verify --quiet "$ref" >/dev/null && exit 3; done; for op in rebase-apply rebase-merge; do test ! -e "$admin/$op" || exit 3; done; conflicts=$(git ls-files -u) && test -z "$conflicts" || exit 3',
    `git add -A && git commit -qm ${shellQuote(`WIP: checkpoint ${branch}`)} && dirty=$(git status --porcelain) && test -z "$dirty" && echo "Checkpointed uncommitted work at $(git rev-parse --short HEAD)."`,
  ].join("\n");
  const r = await runOnHost(host, `sh -c ${shellQuote(cmd)}`, { cwd });
  if (!r.ok) throw new Error(`WIP checkpoint failed on ${branch} (exit ${r.exitCode}); inspect the preserved worktree. ${r.stderr.trim()}`);
  return r.stdout.trim();
}

export async function restoreCheckpointCommit(host: HostConfig, cwd: string, branch: string): Promise<boolean> {
  const r = await runOnHost(host, `sh -c ${shellQuote(`set -eu; unset GIT_DIR GIT_COMMON_DIR GIT_WORK_TREE GIT_INDEX_FILE; test "$(git symbolic-ref -q HEAD)" = ${shellQuote(`refs/heads/${branch}`)} || exit 0; case "$(git log -1 --format=%s HEAD 2>/dev/null || true)" in "WIP: checkpoint "*) git rev-parse --verify HEAD~1 >/dev/null 2>&1 && git reset --mixed -q HEAD~1 && echo restored ;; esac`)}`, { cwd });
  if (!r.ok) throw new Error(`WIP checkpoint restore failed on ${branch} (exit ${r.exitCode}). ${r.stderr.trim()}`);
  return r.stdout.trim() === "restored";
}

export async function progressSignature(host: HostConfig, cwd: string): Promise<string> {
  const meta = `while (<STDIN>) { chomp; my @s = lstat($_); print $_, "\\0", join(":", @s[1,2,7,9,10]), "\\0"; }`;
  const r = await runOnHost(host, `bash -o pipefail -c ${shellQuote(`git rev-parse HEAD && git diff --cached --raw --no-abbrev | git hash-object --stdin && git ls-files -z --modified --deleted --others --exclude-standard | perl -0e ${shellQuote(meta)} | git hash-object --stdin`)}`, { cwd });
  if (!r.ok) throw new Error("Cannot sample worktree");
  return r.stdout;
}

export function monitorWorker(sample: () => Promise<string>, flag: () => void, interval = 60_000, threshold = 30 * 60_000) {
  let last: string | undefined, since = Date.now(), flagged = false, busy = false, stopped = false;
  const poll = async () => {
    if (busy) return;
    busy = true;
    try { const sig = await sample(); if (stopped) return; if (sig !== last) { last = sig; since = Date.now(); flagged = false; } else if (!flagged && Date.now() - since >= threshold) { flag(); flagged = true; } } catch { last = undefined; } finally { busy = false; }
  };
  void poll();
  const timer = setInterval(() => void poll(), interval);
  return () => { stopped = true; clearInterval(timer); };
}

type Owner = { cardId: string; conversationId: string; mateId: string };
export type WorkerUpdate = Owner & { reset: boolean; earlier: number | null; serverTime: number; messages: ChatMessage[]; stream: LiveStreamState };

export function summarizeToolCall(name: string, args: Record<string, unknown>, scrub: (text: string) => string): string {
  const s = (k: string) => (typeof args[k] === "string" ? scrub(args[k]) : "");
  if (name === "bash") {
    const cmd = s("command").trim().split("\n")[0];
    if (cmd) return `$ ${cmd.slice(0, 88)}`;
    const jobId = s("jobId").trim();
    if (jobId) return args["kill"] ? `$ kill ${jobId}` : `$ wait ${jobId}`;
    return "Run shell command";
  }
  if (name === "read" || name === "write" || name === "edit") return `${name[0]!.toUpperCase()}${name.slice(1)} ${s("path") ? s("path").slice(0, 72) : "file"}`;
  if (name === "zoom") return args["id"] !== undefined ? `Zoom history #${scrub(String(args["id"]))}` : "Browse history";
  if (name === "captain_zoom") return args["id"] !== undefined ? `Captain zoom #${scrub(String(args["id"]))}` : "Browse captain chat";
  return name === "codemode" ? "Run codemode script" : name === "web_fetch" ? (s("url") ? `Fetch ${s("url").slice(0, 72)}` : "Fetch web page") : scrub(name).replaceAll("_", " ");
}

const traceJson = (args: Record<string, unknown>, clean: (s: string) => string) => clean(JSON.stringify(args, (_, v: unknown) => typeof v === "string" ? clean(v) : v, 2));

function traceRow(entry: EntryRecord, owner: Owner, scrubber: SecretScrubber): ChatMessage[] {
  const msg = entry.model?.[0]; if (!msg || msg.role === "system") return [];
  const clean = (t: string) => scrubber.scrubText(t), base = { id: String(entry.id), mateId: owner.mateId, ts: msg.timestamp };
  const text = typeof msg.content === "string" ? msg.content : msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
  if (msg.role === "toolResult") {
    const details = msg.details;
    const patch = details && typeof details === "object" && "patch" in details && typeof details.patch === "string" ? clean(details.patch) : undefined;
    const diags = entry.data && typeof entry.data === "object" && "diagnostics" in entry.data && Array.isArray(entry.data.diagnostics) ? entry.data.diagnostics : [];
    const exit = diags.find((d) => d && typeof d === "object" && "code" in d && d.code === "exit_code");
    const failedCode = exit && typeof exit === "object" && "message" in exit && typeof exit.message === "string" ? exit.message.match(/^Command exited with code (-?\d+)$/)?.[1] : undefined;
    const exitCode = msg.toolName !== "bash" ? undefined : !msg.isError ? 0 : failedCode ? Number(failedCode) : undefined;
    return [{ ...base, role: "assistant", text: "", tools: [{ patch, exitCode, durationMs: msg.durationMs, id: msg.toolCallId, name: clean(msg.toolName), summary: clean(msg.toolName), input: "", output: clean(text), status: msg.isError ? "error" : "done", startedAt: msg.timestamp }] }];
  }
  if (msg.role === "user") {
    const data = entry.data;
    if (entry.kind === "fleet.card-input" && data && typeof data === "object" && "clientId" in data && typeof data.clientId === "string") {
      return [{ ...base, role: "user", clientId: data.clientId, text: clean(text) }];
    }
    return [{ ...base, ...(entry.kind === "fleet.card-chat" && typeof data === "string" ? { id: data } : {}), role: "user", text: clean(text) }];
  }
  const thoughts = scrubber.scrubParts(msg.content.flatMap((b) => (b.type === "thinking" && b.thinking ? [b.thinking] : [])));
  let thought = 0;
  return msg.content.flatMap<ChatMessage>((b, i) => {
    const part = { ...base, id: `${base.id}:${i}`, role: "assistant" as const, text: "" };
    if (b.type === "text") return [{ ...part, text: clean(b.text) }];
    if (b.type === "thinking") return [{ ...part, thinking: b.thinking ? thoughts[thought++] : "", durationMs: msg.durationMs }];
    if (b.type !== "toolCall") return [];
    const shell = b.name === "bash" && typeof b.arguments.command === "string" ? clean(b.arguments.command) : undefined;
    const input = shell ?? traceJson(b.arguments, clean);
    const summary = summarizeToolCall(b.name, b.arguments, clean);
    return [{ ...part, tools: [{ id: b.id, name: clean(b.name), summary, input, output: "", status: "running", startedAt: msg.timestamp + (msg.durationMs ?? 0) }] }];
  });
}

export async function olderWorkerTrace(conv: Conversation, owner: Owner, through: number, scrubber: SecretScrubber) {
  const page = await conv.entries({ maxEntryId: through as EntryRecord["id"] }, 21, undefined, BACKGROUND_CONTEXT);
  return { ...owner, earlier: page.items[20]?.id ?? null, messages: page.items.slice(0, 20).reverse().flatMap((e) => traceRow(e, owner, scrubber)) };
}

export async function watchWorkerTrace(conv: Conversation, owner: Owner, scrubber: SecretScrubber, publish: (event: WorkerUpdate) => void) {
  const watch = await conv.watch(BACKGROUND_CONTEXT, { min: 20 });
  const clean = (s: string) => scrubber.scrubText(s);
  let newest = 0;
  const update = (view: ConversationView, initial = false) => {
    const reset = initial || Number(view.before ?? 0) > newest, snap = generationSnapshot(view), live = view.docs["pi.live"] as LiveState | undefined;
    const messages = view.entries.filter((e) => reset || e.id > newest).flatMap((e) => traceRow(e, owner, scrubber));
    newest = view.entries.at(-1)?.id ?? newest;
    const callMeta = new Map<string, { summary: string; input: string; startedAt: number }>();
    for (const entry of view.entries) {
      const msg = entry.model?.[0];
      if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
      for (const b of msg.content) {
        if (b.type !== "toolCall") continue;
        const shell = b.name === "bash" && typeof b.arguments.command === "string" ? clean(b.arguments.command) : undefined;
        callMeta.set(b.id, {
          summary: summarizeToolCall(b.name, b.arguments, clean),
          input: shell ?? traceJson(b.arguments, clean),
          startedAt: msg.timestamp + (msg.durationMs ?? 0),
        });
      }
    }
    const activeTools = (live?.tools ?? []).filter((s) => s.status !== "done").map<ChatToolTrace>((s) => {
      const meta = callMeta.get(s.callId);
      return { id: s.callId, name: clean(s.name), summary: meta?.summary ?? clean(s.name), status: "running", startedAt: meta?.startedAt ?? 0, input: meta?.input ?? "", output: clean(s.output ?? "") };
    });
    const busy = Boolean(live?.run || live?.generation);
    const runFirst = live?.run?.first;
    const runStartedAt = runFirst === undefined ? undefined : view.entries.find((e) => e.id >= runFirst && e.model?.[0]?.role === "user")?.model?.[0]?.timestamp;
    const startedAt = runStartedAt ?? live?.generation?.message?.timestamp ?? activeTools.find((t) => t.startedAt > 0)?.startedAt;
    publish({
      ...owner, reset, earlier: view.before ?? null, serverTime: Date.now(), messages,
      stream: {
        mateId: `card:${owner.cardId}`, busy, partialText: clean(snap.partialText), activity: scrubActivity(activityFrom(snap.msg), (parts) => scrubber.scrubParts(parts)), thinkingActive: snap.thinkingActive, startedAt,
        activeTools,
      },
    });
  };
  update(watch.value, true);
  watch.start(async (call) => { if (call.kind === "value") update(call.value); });
  return watch;
}
