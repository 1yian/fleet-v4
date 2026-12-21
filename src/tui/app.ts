import { cardLabel, displayCardRefs } from "../board/cardIds.ts";
import type { CardSnapshot, DecisionCard } from "../board/snapshot.ts";
import type { FleetPulse } from "../board/types.ts";
import type { ChatMessage, LiveStreamState } from "../harness/runtime.ts";
import {
  BOLD,
  DIM,
  PALETTE,
  RESET,
  SPINNER_FRAMES,
  UNDERLINE,
  badge,
  drawBox,
  fillLine,
  formatClock,
  joinColumns,
  oscLink,
  padRight,
  relativeTime,
  renderMarkdownBlock,
  sliceAnsiCols,
  truncateAnsi,
  wrapPlain,
} from "./ansi.ts";
import {
  FleetClient,
  isDecisionCard,
  openInBrowser,
  type CardDetailResponse,
  type CardDiffResponse,
  type FleetSseEvent,
} from "./client.ts";
import { parseKeys, type KeyEvent } from "./keys.ts";
import {
  evaluateOpenUiProgram,
  looksLikeOpenUi,
  renderOpenUiToLines,
  type EvaluatedOpenUi,
  type InteractiveControl,
} from "./openui.ts";

export type TuiView = "chat" | "inbox" | "board";
type ChatFocus = "composer" | "transcript" | "sidebar";
type InboxFocus = "list" | "card";
type OverlayKind = null | "palette" | "snooze" | "help";

export interface TuiOptions {
  readonly apiUrl: string;
  readonly webUrl?: string;
  readonly preview: boolean;
  readonly initialView?: TuiView;
  readonly initialCardId?: string;
}

const SNOOZE_PRESETS: ReadonlyArray<{ readonly label: string; readonly durationMs: () => number | null; readonly reason: string }> = [
  { label: "In 1 hour", durationMs: () => 3_600_000, reason: "Deferred 1 hour" },
  { label: "Later today (+3h)", durationMs: () => 3 * 3_600_000, reason: "Deferred 3 hours" },
  {
    label: "Tomorrow 9am",
    durationMs: () => {
      const t = new Date();
      t.setDate(t.getDate() + 1);
      t.setHours(9, 0, 0, 0);
      return Math.max(3_600_000, t.getTime() - Date.now());
    },
    reason: "Deferred until tomorrow 9am",
  },
  { label: "Next week", durationMs: () => 7 * 86_400_000, reason: "Deferred 1 week" },
  { label: "Park (no timer)", durationMs: () => null, reason: "Parked indefinitely" },
];

function cardStatusLabel(card: CardSnapshot): { readonly text: string; readonly tone: string; readonly glyph: string } {
  if (card.state === "done") return { text: "Done", tone: "success", glyph: "✓" };
  if (card.state === "canceled") return { text: "Canceled", tone: "neutral", glyph: "×" };
  if (card.state === "running") {
    return card.workerStatus === "in-review"
      ? { text: "In review", tone: "purple", glyph: "◎" }
      : { text: "Running", tone: "info", glyph: "●" };
  }
  if (card.state === "watching") return { text: "Watching", tone: "purple", glyph: "◉" };
  if (card.state === "queued") return { text: "Queued", tone: "neutral", glyph: "◌" };
  if (card.state === "waiting") return { text: "Waiting", tone: "neutral", glyph: "◷" };
  if (card.holder === "captain") {
    if (card.snoozeUntil !== null && card.snoozeUntil > Date.now()) return { text: "Snoozed", tone: "neutral", glyph: "☾" };
    return { text: "Needs you", tone: "warning", glyph: "◆" };
  }
  if (card.workerStatus === "ready-to-merge") return { text: "Ready to merge", tone: "success", glyph: "⎇" };
  return { text: "Held", tone: "warning", glyph: "◈" };
}

function upsertById<T extends { readonly id: string; readonly updatedAt: number }>(rows: readonly T[], item: T): T[] {
  return [...rows.filter((r) => r.id !== item.id), item].sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? 1 : -1));
}

function upsertMessage(rows: readonly ChatMessage[], msg: ChatMessage): ChatMessage[] {
  const idx = rows.findIndex((r) => r.id === msg.id);
  if (idx < 0) return [...rows, msg];
  return rows.map((r, i) => (i === idx ? msg : r));
}

function formatDuration(ms?: number): string {
  if (!ms || ms < 100) return "<0.1s";
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export class FleetTui {
  private readonly client: FleetClient;
  private readonly preview: boolean;

  private cols = Math.max(80, process.stdout.columns || 120);
  private rows = Math.max(24, process.stdout.rows || 36);
  private running = false;
  private lastFrame: string[] = [];
  private spinnerIdx = 0;
  private spinnerTimer?: ReturnType<typeof setInterval>;
  private toastTimer?: ReturnType<typeof setTimeout>;
  private unsubSse?: () => void;
  private previewStreamTimer?: ReturnType<typeof setInterval>;

  private view: TuiView = "chat";
  private chatFocus: ChatFocus = "composer";
  private inboxFocus: InboxFocus = "card";
  private showSidebar = true;
  private overlay: OverlayKind = null;

  private connected = false;
  private pulse: FleetPulse = { working: 0, needsYou: 0, snoozed: 0, queued: 0, waiting: 0, done: 0 };
  private cards: CardSnapshot[] = [];
  private messages: ChatMessage[] = [];
  private stream: LiveStreamState = { mateId: "firstmate", busy: false, partialText: "", activeTools: [] };
  private toast: { readonly text: string; readonly tone: "info" | "ok" | "warn" | "danger" } | null = null;

  private composerText = "";
  private chatScrollOffset = 0;
  private chatAutoBottom = true;

  private sidebarIdx = 0;
  private inboxIdx = 0;
  private inboxScroll = 0;
  private inboxControlIdx = 0;
  private inboxEditing = false;
  private readonly cardFormStates = new Map<string, Record<string, unknown>>();
  private readonly openUiCache = new Map<string, { readonly code: string; readonly stateKey: string; readonly evaluated: EvaluatedOpenUi }>();

  private boardIdx = 0;
  private boardScroll = 0;
  private boardFilter = "";
  private boardFiltering = false;
  private detailCache = new Map<string, { readonly detail: CardDetailResponse; readonly diff?: CardDiffResponse["diff"] }>();
  private loadingDetailId: string | null = null;

  private paletteQuery = "";
  private paletteIdx = 0;
  private snoozeIdx = 0;

  constructor(opts: TuiOptions) {
    this.client = new FleetClient(opts.apiUrl, opts.webUrl);
    this.preview = opts.preview;
    if (opts.initialView) this.view = opts.initialView;
    if (opts.initialCardId) {
      this.pendingCardId = opts.initialCardId;
    }
  }

  private pendingCardId: string | null = null;

  async start(): Promise<void> {
    this.running = true;
    this.enterScreen();
    this.render();

    const onResize = () => {
      this.cols = Math.max(80, process.stdout.columns || 120);
      this.rows = Math.max(24, process.stdout.rows || 36);
      this.lastFrame = [];
      this.render();
    };
    process.stdout.on("resize", onResize);

    const onData = (chunk: Buffer) => {
      for (const key of parseKeys(chunk)) {
        this.handleKey(key);
        if (!this.running) break;
      }
      if (this.running) this.render();
    };
    if (process.stdin.isTTY) process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on("data", onData);

    const onSig = () => this.stop();
    process.on("SIGINT", onSig);
    process.on("SIGTERM", onSig);

    this.spinnerTimer = setInterval(() => {
      this.spinnerIdx = (this.spinnerIdx + 1) % SPINNER_FRAMES.length;
      if (this.stream.busy || this.pulse.working > 0) this.render();
    }, 110);

    this.unsubSse = this.client.subscribeEvents((evt) => this.handleSse(evt));
    await this.loadInitialData();

    await new Promise<void>((resolve) => {
      this.resolveExit = resolve;
    });

    process.stdout.off("resize", onResize);
    process.stdin.off("data", onData);
    process.off("SIGINT", onSig);
    process.off("SIGTERM", onSig);
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
    process.stdin.pause();
    this.cleanup();
  }

  private resolveExit?: () => void;

  stop(): void {
    if (!this.running) return;
    this.running = false;
    this.resolveExit?.();
  }

  private cleanup(): void {
    if (this.spinnerTimer) clearInterval(this.spinnerTimer);
    if (this.toastTimer) clearTimeout(this.toastTimer);
    if (this.previewStreamTimer) clearInterval(this.previewStreamTimer);
    this.unsubSse?.();
    this.leaveScreen();
  }

  private enterScreen(): void {
    process.stdout.write("\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1006h\x1b[2J\x1b[H");
  }

  private leaveScreen(): void {
    process.stdout.write("\x1b[?1006l\x1b[?1000l\x1b[?25h\x1b[?1049l");
  }

  private showToast(text: string, tone: "info" | "ok" | "warn" | "danger" = "info", durationMs = 3800): void {
    this.toast = { text, tone };
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => {
      this.toast = null;
      if (this.running) this.render();
    }, durationMs);
  }

  private async loadInitialData(): Promise<void> {
    try {
      const [boot, chat] = await Promise.all([this.client.bootstrap(), this.client.getChat(28)]);
      this.pulse = boot.pulse;
      this.cards = boot.cards;
      this.messages = chat.messages;
      this.stream = chat.stream ?? this.stream;
      this.connected = true;
      if (this.pendingCardId) {
        const target = this.pendingCardId;
        this.pendingCardId = null;
        this.jumpToCard(target);
      } else if (this.view === "board") {
        this.ensureSelectedBoardDetail();
      }
      this.showToast(`Connected to ${this.client.apiUrl} (${this.openCards().length} open, ${this.inboxCards().length} inbox)`, "ok", 2800);
    } catch (err) {
      this.connected = false;
      this.showToast(`Connection failed: ${err instanceof Error ? err.message : String(err)}`, "danger", 6000);
    }
    if (this.running) this.render();
  }

  private handleSse(evt: FleetSseEvent): void {
    if (evt.kind === "status") {
      this.connected = evt.connected;
      if (!evt.connected && evt.error) this.showToast(`SSE reconnecting: ${evt.error}`, "warn", 3000);
      if (this.running) this.render();
      return;
    }
    if (evt.kind === "connected") {
      this.connected = true;
      if (evt.pulse) this.pulse = evt.pulse;
      if (this.running) this.render();
      return;
    }
    const { event } = evt;
    if (event.pulse) this.pulse = event.pulse;
    if (event.type === "chat.stream") {
      const s = event.data["stream"] as LiveStreamState | undefined;
      if (s && s.mateId === "firstmate") {
        this.stream = s;
        if (this.chatAutoBottom) this.chatScrollOffset = 0;
      }
    } else if (event.type === "chat.message") {
      const msg = event.data["message"] as ChatMessage | undefined;
      if (msg && msg.mateId === "firstmate") {
        this.messages = upsertMessage(this.messages, msg);
        if (msg.role === "assistant") {
          this.stream = { mateId: "firstmate", busy: false, partialText: "", activeTools: [] };
        }
        if (this.chatAutoBottom) this.chatScrollOffset = 0;
      }
    } else if (event.type.startsWith("card.")) {
      const card = event.data["card"] as CardSnapshot | undefined;
      if (card) {
        this.cards = upsertById(this.cards, card);
        this.detailCache.delete(card.id);
      } else {
        void this.refreshBootstrapSilent();
      }
    }
    if (this.running) this.render();
  }

  private async refreshBootstrapSilent(): Promise<void> {
    try {
      const boot = await this.client.bootstrap();
      this.pulse = boot.pulse;
      this.cards = boot.cards;
      if (this.running) this.render();
    } catch {}
  }

  private inboxCards(): DecisionCard[] {
    const now = Date.now();
    return this.cards.filter((c): c is DecisionCard => isDecisionCard(c) && !(c.snoozeUntil !== null && c.snoozeUntil > now));
  }

  private openCards(): CardSnapshot[] {
    return this.cards.filter((c) => c.state !== "done" && c.state !== "canceled");
  }

  private sidebarCards(): CardSnapshot[] {
    const needs = this.inboxCards();
    const needsIds = new Set(needs.map((c) => c.id));
    const running = this.cards.filter((c) => c.state === "running" && !needsIds.has(c.id));
    const otherOpen = this.cards.filter((c) => c.state !== "done" && c.state !== "canceled" && c.state !== "running" && !needsIds.has(c.id));
    const recentDone = this.cards.filter((c) => c.state === "done").slice(0, 5);
    return [...needs, ...running, ...otherOpen, ...recentDone];
  }

  private boardCards(): CardSnapshot[] {
    const all = this.sidebarCards();
    const moreDone = this.cards.filter((c) => c.state === "done").slice(5, 18);
    const combined = [...all, ...moreDone];
    const q = this.boardFilter.trim().toLowerCase();
    if (!q) return combined;
    return combined.filter(
      (c) =>
        c.id.toLowerCase().includes(q) ||
        cardLabel(c.id).toLowerCase().includes(q) ||
        c.title.toLowerCase().includes(q) ||
        (c.project ?? "").toLowerCase().includes(q),
    );
  }

  private cardLookup = (id: string) => {
    const found = this.cards.find((c) => c.id === id);
    if (!found) return undefined;
    return { title: found.title, status: cardStatusLabel(found).text };
  };

  private getEvaluatedOpenUi(card: DecisionCard): { readonly evaluated: EvaluatedOpenUi; readonly state: Record<string, unknown> } {
    const code = card.cardUi?.openui ?? `root = Col([Title(${JSON.stringify(card.title)}, "lg"), Markdown(${JSON.stringify(card.cardUi?.summary || card.body)})])`;
    const baseState = card.cardUi?.uiState ?? {};
    const localEdits = this.cardFormStates.get(card.id) ?? {};
    const state = { ...baseState, ...localEdits };
    const stateKey = JSON.stringify(state);
    const cached = this.openUiCache.get(card.id);
    if (cached && cached.code === code && cached.stateKey === stateKey) {
      return { evaluated: cached.evaluated, state: { ...cached.evaluated.declaredState, ...state } };
    }
    const evaluated = evaluateOpenUiProgram(code, state);
    this.openUiCache.set(card.id, { code, stateKey, evaluated });
    return { evaluated, state: { ...evaluated.declaredState, ...state } };
  }

  private jumpToCard(rawId: string): void {
    const normalized = rawId.startsWith("c-") ? rawId : `c-${rawId.replace(/^#/u, "")}`;
    const inbox = this.inboxCards();
    const inboxPos = inbox.findIndex((c) => c.id === normalized);
    if (inboxPos >= 0) {
      this.view = "inbox";
      this.inboxIdx = inboxPos;
      this.inboxScroll = 0;
      this.inboxControlIdx = 0;
      this.inboxEditing = false;
      this.inboxFocus = "card";
      return;
    }
    const board = this.boardCards();
    const boardPos = board.findIndex((c) => c.id === normalized);
    this.view = "board";
    this.boardIdx = Math.max(0, boardPos);
    this.boardScroll = 0;
    this.ensureSelectedBoardDetail();
  }

  private ensureSelectedBoardDetail(): void {
    const list = this.boardCards();
    const card = list[Math.min(this.boardIdx, Math.max(0, list.length - 1))];
    if (!card || this.detailCache.has(card.id) || this.loadingDetailId === card.id) return;
    this.loadingDetailId = card.id;
    void Promise.all([
      this.client.getCardDetail(card.id),
      this.client.getCardDiff(card.id).catch(() => ({ diff: null })),
    ])
      .then(([detail, diffRes]) => {
        this.detailCache.set(card.id, { detail, diff: diffRes.diff });
      })
      .catch(() => {})
      .finally(() => {
        if (this.loadingDetailId === card.id) this.loadingDetailId = null;
        if (this.running) this.render();
      });
  }

  private openCardWebUi(cardId: string): void {
    const url = this.client.cardWebUrl(cardId);
    if (this.preview) {
      this.showToast(`[PREVIEW] Web UI link: ${url}`, "info", 4500);
      return;
    }
    const res = openInBrowser(url);
    this.showToast(res.ok ? `Opened ${cardLabel(cardId)} in Web UI (${url})` : `Open in browser: ${url}`, res.ok ? "ok" : "info", 4500);
  }

  private handleKey(key: KeyEvent): void {
    if (key.name === "ctrl" && (key.char === "q" || key.char === "c")) {
      if (key.char === "c" && this.overlay) {
        this.overlay = null;
        return;
      }
      if (key.char === "c" && this.view === "chat" && this.composerText) {
        this.composerText = "";
        return;
      }
      this.stop();
      return;
    }

    if (key.name === "ctrl" && key.char === "k") {
      this.overlay = this.overlay === "palette" ? null : "palette";
      this.paletteQuery = "";
      this.paletteIdx = 0;
      return;
    }

    if (this.overlay) {
      this.handleOverlayKey(key);
      return;
    }

    const typingText =
      (this.view === "chat" && this.chatFocus === "composer") ||
      (this.view === "inbox" && this.inboxEditing) ||
      (this.view === "board" && this.boardFiltering);

    if (key.name === "ctrl" && key.char === "b") {
      this.showSidebar = !this.showSidebar;
      if (!this.showSidebar && this.chatFocus === "sidebar") this.chatFocus = "composer";
      return;
    }
    if (key.name === "ctrl" && key.char === "r") {
      void this.loadInitialData();
      return;
    }

    if (!typingText && key.name === "char") {
      if (key.char === "1") { this.view = "chat"; this.chatFocus = "composer"; return; }
      if (key.char === "2") { this.view = "inbox"; this.inboxFocus = "card"; this.inboxEditing = false; return; }
      if (key.char === "3") { this.view = "board"; this.ensureSelectedBoardDetail(); return; }
      if (key.char === "?") { this.overlay = "help"; return; }
      if (key.char === "q") { this.stop(); return; }
    }

    if (this.view === "chat") this.handleChatKey(key);
    else if (this.view === "inbox") this.handleInboxKey(key);
    else this.handleBoardKey(key);
  }

  private paletteItems(): Array<{ readonly label: string; readonly hint: string; readonly run: () => void }> {
    const items: Array<{ readonly label: string; readonly hint: string; readonly run: () => void }> = [
      { label: "Switch to Chat (First Mate)", hint: "View 1", run: () => { this.view = "chat"; this.chatFocus = "composer"; } },
      { label: `Switch to Inbox (${this.inboxCards().length} waiting)`, hint: "View 2", run: () => { this.view = "inbox"; this.inboxFocus = "card"; } },
      { label: `Switch to Board (${this.openCards().length} open)`, hint: "View 3", run: () => { this.view = "board"; this.ensureSelectedBoardDetail(); } },
      { label: this.showSidebar ? "Hide Live Sidebar" : "Show Live Sidebar", hint: "Ctrl+B", run: () => { this.showSidebar = !this.showSidebar; } },
      { label: "Refresh Fleet State", hint: "Ctrl+R", run: () => { void this.loadInitialData(); } },
      { label: "Keyboard Shortcuts", hint: "?", run: () => { this.overlay = "help"; } },
    ];
    for (const card of this.openCards()) {
      const st = cardStatusLabel(card);
      items.push({
        label: `Inspect ${cardLabel(card.id)} · ${displayCardRefs(card.title)}`,
        hint: st.text,
        run: () => this.jumpToCard(card.id),
      });
      items.push({
        label: `Open ${cardLabel(card.id)} in Web UI`,
        hint: "o",
        run: () => this.openCardWebUi(card.id),
      });
    }
    const q = this.paletteQuery.trim().toLowerCase();
    if (!q) return items.slice(0, 12);
    return items.filter((it) => it.label.toLowerCase().includes(q) || it.hint.toLowerCase().includes(q)).slice(0, 12);
  }

  private handleOverlayKey(key: KeyEvent): void {
    if (key.name === "escape") {
      this.overlay = null;
      return;
    }
    if (this.overlay === "help") {
      if (key.name === "enter" || (key.name === "char" && (key.char === "?" || key.char === "q"))) this.overlay = null;
      return;
    }
    if (this.overlay === "snooze") {
      if (key.name === "up" || (key.name === "char" && key.char === "k")) this.snoozeIdx = Math.max(0, this.snoozeIdx - 1);
      else if (key.name === "down" || (key.name === "char" && key.char === "j")) this.snoozeIdx = Math.min(SNOOZE_PRESETS.length - 1, this.snoozeIdx + 1);
      else if (key.name === "enter") {
        const card = this.inboxCards()[this.inboxIdx];
        const preset = SNOOZE_PRESETS[this.snoozeIdx];
        this.overlay = null;
        if (card && preset) {
          const dur = preset.durationMs();
          if (this.preview) {
            this.showToast(`[PREVIEW] Would snooze ${cardLabel(card.id)}: ${preset.label}`, "warn", 4000);
          } else {
            void this.client
              .snoozeCard(card.id, dur === null ? null : Date.now() + dur, preset.reason)
              .then(() => {
                this.showToast(`Snoozed ${cardLabel(card.id)} (${preset.label})`, "ok");
                void this.refreshBootstrapSilent();
              })
              .catch((e) => this.showToast(`Snooze failed: ${e instanceof Error ? e.message : String(e)}`, "danger"));
          }
        }
      }
      return;
    }
    if (this.overlay === "palette") {
      const items = this.paletteItems();
      if (key.name === "up") this.paletteIdx = Math.max(0, this.paletteIdx - 1);
      else if (key.name === "down") this.paletteIdx = Math.min(Math.max(0, items.length - 1), this.paletteIdx + 1);
      else if (key.name === "backspace") { this.paletteQuery = this.paletteQuery.slice(0, -1); this.paletteIdx = 0; }
      else if (key.name === "enter") {
        const chosen = items[this.paletteIdx];
        this.overlay = null;
        chosen?.run();
      } else if (key.name === "char") {
        this.paletteQuery += key.char;
        this.paletteIdx = 0;
      }
    }
  }

  private handleChatKey(key: KeyEvent): void {
    const hasSidebar = this.showSidebar && this.cols >= 96;

    if (key.name === "tab") {
      if (this.chatFocus === "composer") this.chatFocus = hasSidebar ? "sidebar" : "transcript";
      else if (this.chatFocus === "sidebar") this.chatFocus = "transcript";
      else this.chatFocus = "composer";
      return;
    }
    if (key.name === "backtab") {
      if (this.chatFocus === "composer") this.chatFocus = "transcript";
      else if (this.chatFocus === "transcript") this.chatFocus = hasSidebar ? "sidebar" : "composer";
      else this.chatFocus = "composer";
      return;
    }

    if (key.name === "wheel-up" || key.name === "pageup") {
      this.chatAutoBottom = false;
      this.chatScrollOffset += key.name === "pageup" ? 12 : 4;
      return;
    }
    if (key.name === "wheel-down" || key.name === "pagedown") {
      this.chatScrollOffset = Math.max(0, this.chatScrollOffset - (key.name === "pagedown" ? 12 : 4));
      if (this.chatScrollOffset === 0) this.chatAutoBottom = true;
      return;
    }

    if (this.chatFocus === "sidebar") {
      const list = this.sidebarCards();
      if (key.name === "escape") { this.chatFocus = "composer"; return; }
      if (key.name === "up" || (key.name === "char" && key.char === "k")) { this.sidebarIdx = Math.max(0, this.sidebarIdx - 1); return; }
      if (key.name === "down" || (key.name === "char" && key.char === "j")) { this.sidebarIdx = Math.min(Math.max(0, list.length - 1), this.sidebarIdx + 1); return; }
      const selected = list[this.sidebarIdx];
      if (selected && key.name === "enter") { this.jumpToCard(selected.id); return; }
      if (selected && key.name === "char" && key.char === "o") { this.openCardWebUi(selected.id); return; }
      return;
    }

    if (this.chatFocus === "transcript") {
      if (key.name === "escape" || (key.name === "char" && key.char === "i")) { this.chatFocus = "composer"; return; }
      if (key.name === "up" || (key.name === "char" && key.char === "k")) { this.chatAutoBottom = false; this.chatScrollOffset += 2; return; }
      if (key.name === "down" || (key.name === "char" && key.char === "j")) {
        this.chatScrollOffset = Math.max(0, this.chatScrollOffset - 2);
        if (this.chatScrollOffset === 0) this.chatAutoBottom = true;
        return;
      }
      if (key.name === "end" || (key.name === "char" && key.char === "G")) { this.chatScrollOffset = 0; this.chatAutoBottom = true; return; }
      return;
    }

    if (key.name === "escape") {
      if (this.stream.busy) {
        if (this.preview) {
          if (this.previewStreamTimer) clearInterval(this.previewStreamTimer);
          this.stream = { mateId: "firstmate", busy: false, partialText: "", activeTools: [] };
          this.showToast("[PREVIEW] Stopped simulated stream", "warn");
        } else {
          void this.client.stopChat().then(() => this.showToast("Stopped First Mate turn", "warn"));
        }
      } else {
        this.chatFocus = "transcript";
      }
      return;
    }

    if (key.name === "shift-enter" || (key.name === "ctrl" && key.char === "j")) {
      this.composerText += "\n";
      return;
    }
    if (key.name === "backspace") {
      this.composerText = this.composerText.slice(0, -1);
      return;
    }
    if (key.name === "enter") {
      const text = this.composerText.trim();
      if (!text) return;
      this.composerText = "";
      this.chatScrollOffset = 0;
      this.chatAutoBottom = true;
      if (this.preview) {
        this.runPreviewChatStream(text);
      } else {
        void this.client
          .sendChat(text)
          .then(({ message }) => {
            this.messages = upsertMessage(this.messages, message);
            this.showToast("Sent to First Mate", "ok", 2000);
            if (this.running) this.render();
          })
          .catch((e) => this.showToast(`Send failed: ${e instanceof Error ? e.message : String(e)}`, "danger"));
      }
      return;
    }
    if (key.name === "char") {
      this.composerText += key.char;
    }
  }

  private runPreviewChatStream(userText: string): void {
    const now = Date.now();
    this.messages = [
      ...this.messages,
      { id: `preview-u-${now}`, mateId: "firstmate", role: "user", text: userText, ts: now },
    ];
    const inboxCount = this.inboxCards().length;
    const replyFull = `root = Col([Markdown("**[Preview dry-run]** Live SSE streaming is wired to \`/api/events\` and \`POST /api/chats/firstmate/messages\`.\\n\\n- You currently have **${this.openCards().length} open cards** and **${inboxCount} Inbox decisions** waiting.\\n- Run \`fleet tui --live\` to send real messages to First Mate, or press \`2\` to step through live Inbox cards with keyboard controls.")])`;
    const chunks = [
      "root = Col([Markdown(\"**[Preview dry-run]** Live SSE streaming is wired to `/api/events`",
      " and `POST /api/chats/firstmate/messages`.\n\n- You currently have **",
      `${this.openCards().length} open cards** and **${inboxCount} Inbox decisions** waiting.\n- `,
      "Run `fleet tui --live` to send real messages to First Mate, or press `2` to step through live Inbox cards with keyboard controls.\")])",
    ];
    if (this.previewStreamTimer) clearInterval(this.previewStreamTimer);
    let step = 0;
    this.stream = {
      mateId: "firstmate",
      busy: true,
      partialText: "",
      thinkingActive: true,
      startedAt: now,
      model: "google-vertex/gemini-4-neon",
      activeTools: [
        { id: "p-1", name: "bash", summary: "$ fleet card list --open", status: "running", input: "", output: "", startedAt: now },
      ],
    };
    this.previewStreamTimer = setInterval(() => {
      if (!this.running) {
        if (this.previewStreamTimer) clearInterval(this.previewStreamTimer);
        return;
      }
      if (step < chunks.length) {
        this.stream = {
          ...this.stream,
          thinkingActive: false,
          activeTools: [],
          partialText: chunks.slice(0, step + 1).join(""),
        };
        step += 1;
      } else {
        if (this.previewStreamTimer) clearInterval(this.previewStreamTimer);
        this.previewStreamTimer = undefined;
        this.stream = { mateId: "firstmate", busy: false, partialText: "", activeTools: [] };
        this.messages = [
          ...this.messages,
          {
            id: `preview-a-${now}`,
            mateId: "firstmate",
            role: "assistant",
            text: replyFull,
            ts: Date.now(),
            durationMs: Date.now() - now,
            model: "preview/dry-run",
            tools: [{ id: "p-1", name: "bash", summary: "$ fleet card list --open", status: "done", input: "", output: "", startedAt: now, durationMs: 180 }],
          },
        ];
      }
      this.render();
    }, 320);
  }

  private handleInboxKey(key: KeyEvent): void {
    const inbox = this.inboxCards();
    if (!inbox.length) {
      if (key.name === "escape") this.view = "chat";
      return;
    }
    this.inboxIdx = Math.min(this.inboxIdx, inbox.length - 1);
    const card = inbox[this.inboxIdx]!;
    const { evaluated, state } = this.getEvaluatedOpenUi(card);
    const controls = evaluated.controls;
    this.inboxControlIdx = Math.min(this.inboxControlIdx, Math.max(0, controls.length - 1));
    const currentCtrl: InteractiveControl | undefined = controls[this.inboxControlIdx];

    if (this.inboxEditing && currentCtrl?.kind === "input") {
      if (key.name === "escape") {
        this.inboxEditing = false;
        return;
      }
      if (key.name === "tab") {
        this.inboxEditing = false;
        if (controls.length) this.inboxControlIdx = (this.inboxControlIdx + 1) % controls.length;
        this.scrollToControl(card);
        return;
      }
      const curVal = String(state[currentCtrl.stateKey] ?? "");
      if (key.name === "backspace") {
        this.setCardFormField(card, currentCtrl.stateKey, curVal.slice(0, -1));
        return;
      }
      if (key.name === "enter") {
        if (currentCtrl.multiline) this.setCardFormField(card, currentCtrl.stateKey, `${curVal}\n`);
        else this.inboxEditing = false;
        return;
      }
      if (key.name === "char") {
        this.setCardFormField(card, currentCtrl.stateKey, curVal + key.char);
        return;
      }
      return;
    }

    if (key.name === "char" && key.char === "[") {
      this.inboxIdx = (this.inboxIdx - 1 + inbox.length) % inbox.length;
      this.inboxScroll = 0;
      this.inboxControlIdx = 0;
      return;
    }
    if (key.name === "char" && key.char === "]") {
      this.inboxIdx = (this.inboxIdx + 1) % inbox.length;
      this.inboxScroll = 0;
      this.inboxControlIdx = 0;
      return;
    }
    if (key.name === "char" && key.char === "o") {
      this.openCardWebUi(card.id);
      return;
    }
    if (key.name === "char" && key.char === "s") {
      this.snoozeIdx = 0;
      this.overlay = "snooze";
      return;
    }
    if (key.name === "char" && key.char === "h") { this.inboxFocus = "list"; return; }
    if (key.name === "char" && key.char === "l") { this.inboxFocus = "card"; return; }

    if (key.name === "wheel-up" || key.name === "pageup" || (key.name === "ctrl" && key.char === "u")) {
      this.inboxScroll = Math.max(0, this.inboxScroll - (key.name === "wheel-up" ? 4 : 12));
      return;
    }
    if (key.name === "wheel-down" || key.name === "pagedown" || (key.name === "ctrl" && key.char === "d")) {
      this.inboxScroll += key.name === "wheel-down" ? 4 : 12;
      return;
    }

    if (this.inboxFocus === "list") {
      if (key.name === "up" || (key.name === "char" && key.char === "k")) {
        this.inboxIdx = Math.max(0, this.inboxIdx - 1);
        this.inboxScroll = 0;
        this.inboxControlIdx = 0;
      } else if (key.name === "down" || (key.name === "char" && key.char === "j")) {
        this.inboxIdx = Math.min(inbox.length - 1, this.inboxIdx + 1);
        this.inboxScroll = 0;
        this.inboxControlIdx = 0;
      } else if (key.name === "enter" || key.name === "tab" || key.name === "right") {
        this.inboxFocus = "card";
      }
      return;
    }

    if (key.name === "tab") {
      if (controls.length) {
        this.inboxControlIdx = (this.inboxControlIdx + 1) % controls.length;
        this.scrollToControl(card);
      }
      return;
    }
    if (key.name === "backtab") {
      if (controls.length) {
        this.inboxControlIdx = (this.inboxControlIdx - 1 + controls.length) % controls.length;
        this.scrollToControl(card);
      }
      return;
    }
    if (key.name === "left") {
      this.inboxFocus = "list";
      return;
    }

    if (!currentCtrl) {
      if (key.name === "up" || (key.name === "char" && key.char === "k")) this.inboxScroll = Math.max(0, this.inboxScroll - 3);
      if (key.name === "down" || (key.name === "char" && key.char === "j")) this.inboxScroll += 3;
      return;
    }

    if (currentCtrl.kind === "radio" || currentCtrl.kind === "select") {
      const opts = currentCtrl.options;
      const curVal = String(state[currentCtrl.stateKey] ?? "");
      const curIdx = Math.max(0, opts.findIndex((o) => o.value === curVal));
      if (key.name === "up" || (key.name === "char" && key.char === "k")) {
        const next = opts[(curIdx - 1 + opts.length) % opts.length];
        if (next) this.setCardFormField(card, currentCtrl.stateKey, next.value);
        return;
      }
      if (key.name === "down" || (key.name === "char" && key.char === "j") || (key.name === "char" && key.char === " ")) {
        const next = opts[(curIdx + 1) % opts.length];
        if (next) this.setCardFormField(card, currentCtrl.stateKey, next.value);
        return;
      }
      if (key.name === "enter" && controls.length > 1) {
        this.inboxControlIdx = (this.inboxControlIdx + 1) % controls.length;
        this.scrollToControl(card);
        return;
      }
    } else if (currentCtrl.kind === "checkbox") {
      if (key.name === "enter" || (key.name === "char" && key.char === " ")) {
        this.setCardFormField(card, currentCtrl.stateKey, !state[currentCtrl.stateKey]);
        return;
      }
    } else if (currentCtrl.kind === "input") {
      if (key.name === "enter") {
        this.inboxEditing = true;
        return;
      }
      if (key.name === "char" && key.char !== "o" && key.char !== "s" && key.char !== "[" && key.char !== "]") {
        this.inboxEditing = true;
        const curVal = String(state[currentCtrl.stateKey] ?? "");
        this.setCardFormField(card, currentCtrl.stateKey, curVal + key.char);
        return;
      }
    } else if (currentCtrl.kind === "button") {
      if (key.name === "enter" || (key.name === "char" && key.char === " ")) {
        this.submitInboxButton(card, currentCtrl, state);
        return;
      }
      if (key.name === "up" || (key.name === "char" && key.char === "k")) this.inboxScroll = Math.max(0, this.inboxScroll - 3);
      if (key.name === "down" || (key.name === "char" && key.char === "j")) this.inboxScroll += 3;
    }
  }

  private setCardFormField(card: DecisionCard, key: string, value: unknown): void {
    const prev = this.cardFormStates.get(card.id) ?? {};
    this.cardFormStates.set(card.id, { ...prev, [key]: value });
    if (!this.preview) {
      void this.client.patchCardUiState(card.id, { [key]: value }, card.cardUi?.promptId).catch(() => {});
    }
  }

  private scrollToControl(card: DecisionCard): void {
    const listW = this.cols >= 100 ? Math.min(40, Math.max(28, Math.floor(this.cols * 0.29))) : 0;
    const cardInnerW = Math.max(24, this.cols - listW - 4);
    const { evaluated, state } = this.getEvaluatedOpenUi(card);
    const rendered = renderOpenUiToLines(evaluated, {
      width: cardInnerW,
      state,
      focusedControlIndex: this.inboxControlIdx,
      editingControl: this.inboxEditing,
      interactive: true,
      cardLookup: this.cardLookup,
    });
    const lineIdx = rendered.controlLineOffsets[this.inboxControlIdx];
    if (lineIdx !== undefined) {
      const viewH = Math.max(8, this.rows - 8);
      this.inboxScroll = Math.max(0, lineIdx - Math.floor(viewH * 0.35));
    }
  }

  private submitInboxButton(card: DecisionCard, button: Extract<InteractiveControl, { kind: "button" }>, state: Record<string, unknown>): void {
    if (button.url) {
      this.openCardWebUi(card.id);
      return;
    }
    const summaryPairs = Object.entries(state)
      .filter(([, v]) => v !== "" && v !== undefined && v !== null)
      .map(([k, v]) => `${k.replace(/^\$/u, "")}=${JSON.stringify(v)}`)
      .join(", ");
    if (this.preview) {
      this.showToast(`[PREVIEW] Would submit ${cardLabel(card.id)} "${button.label}" (${summaryPairs || "no fields"})`, "ok", 5000);
      return;
    }
    void this.client
      .resolveCard(card.id, { promptId: card.cardUi?.promptId, reply: button.message || button.label, uiState: state })
      .then(() => {
        this.showToast(`Submitted ${cardLabel(card.id)}: ${button.label}`, "ok", 3500);
        void this.refreshBootstrapSilent();
      })
      .catch((e) => this.showToast(`Submit failed: ${e instanceof Error ? e.message : String(e)}`, "danger", 5000));
  }

  private handleBoardKey(key: KeyEvent): void {
    if (this.boardFiltering) {
      if (key.name === "escape" || key.name === "enter") {
        this.boardFiltering = false;
        this.ensureSelectedBoardDetail();
        return;
      }
      if (key.name === "backspace") { this.boardFilter = this.boardFilter.slice(0, -1); this.boardIdx = 0; return; }
      if (key.name === "char") { this.boardFilter += key.char; this.boardIdx = 0; return; }
      return;
    }

    const list = this.boardCards();
    if (key.name === "char" && key.char === "/") { this.boardFiltering = true; return; }
    if (key.name === "escape" && this.boardFilter) { this.boardFilter = ""; this.boardIdx = 0; return; }
    if (key.name === "up" || (key.name === "char" && key.char === "k")) {
      this.boardIdx = Math.max(0, this.boardIdx - 1);
      this.boardScroll = 0;
      this.ensureSelectedBoardDetail();
      return;
    }
    if (key.name === "down" || (key.name === "char" && key.char === "j")) {
      this.boardIdx = Math.min(Math.max(0, list.length - 1), this.boardIdx + 1);
      this.boardScroll = 0;
      this.ensureSelectedBoardDetail();
      return;
    }
    if (key.name === "pageup" || key.name === "wheel-up") { this.boardScroll = Math.max(0, this.boardScroll - 8); return; }
    if (key.name === "pagedown" || key.name === "wheel-down") { this.boardScroll += 8; return; }

    const selected = list[this.boardIdx];
    if (!selected) return;
    if (key.name === "char" && key.char === "o") { this.openCardWebUi(selected.id); return; }
    if (key.name === "enter" && isDecisionCard(selected)) { this.jumpToCard(selected.id); return; }
  }

  private renderTopBar(): string {
    const inboxN = this.inboxCards().length;
    const openN = this.openCards().length;
    const tab = (num: string, label: string, active: boolean, alert = false) =>
      active
        ? `${PALETTE.bgSelected}${BOLD}${PALETTE.fgAccent} ${num} ${label} ${RESET}`
        : alert
          ? `${PALETTE.bgBadgeWarn}${PALETTE.fgWarn} ${num} ${label} ${RESET}`
          : `${PALETTE.fgMuted} ${num} ${label} ${RESET}`;

    const left = [
      ` ${BOLD}${PALETTE.fgAccent}◈ FLEET${RESET}`,
      " ",
      tab("1", "Chat", this.view === "chat"),
      " ",
      tab("2", `Inbox (${inboxN})`, this.view === "inbox", inboxN > 0 && this.view !== "inbox"),
      " ",
      tab("3", `Board (${openN})`, this.view === "board"),
    ].join("");

    const spin = SPINNER_FRAMES[this.spinnerIdx]!;
    const pulseParts: string[] = [];
    if (this.pulse.working > 0) pulseParts.push(`${PALETTE.fgAccent}${spin} ${this.pulse.working} working${RESET}`);
    if (inboxN > 0) pulseParts.push(`${PALETTE.fgWarn}◆ ${inboxN} inbox${RESET}`);
    pulseParts.push(`${PALETTE.fgMuted}✓ ${this.pulse.done}${RESET}`);

    const modeBadge = !this.connected
      ? `${PALETTE.bgBadgeDanger}${PALETTE.fgDanger} ◌ OFFLINE ${RESET}`
      : this.preview
        ? `${PALETTE.bgBadgeWarn}${PALETTE.fgWarn} ● PREVIEW ${RESET}`
        : `${PALETTE.bgBadgeOk}${PALETTE.fgOk} ● LIVE ${RESET}`;

    const right = `${pulseParts.join(` ${PALETTE.fgDim}│${RESET} `)}  ${modeBadge} `;
    return joinColumns(left, right, this.cols, PALETTE.bgHeader);
  }

  private renderFooter(): string {
    let hints = "";
    if (this.view === "chat") {
      hints = this.chatFocus === "composer"
        ? "Enter Send · Tab Sidebar · PgUp/Dn Scroll · Ctrl+B Toggle Sidebar · Ctrl+K Palette · 1/2/3 Views"
        : this.chatFocus === "sidebar"
          ? "↑/↓ Card · Enter Open · o Web UI · Tab Transcript · Esc Composer · 1/2/3 Views"
          : "↑/↓ Scroll · G Bottom · i Composer · Tab Focus · 1/2/3 Views · ? Help";
    } else if (this.view === "inbox") {
      hints = this.inboxEditing
        ? "Type text · Esc Finish typing · Tab Next control"
        : "Tab Controls · ↑/↓ Pick · Enter Act/Edit · [/] Prev/Next Card · o Open in Web UI · s Snooze · Ctrl+K Palette";
    } else {
      hints = "↑/↓ Card · / Filter · Enter Open Inbox Card · o Open in Web UI · PgUp/Dn Scroll Details · 1/2/3 Views";
    }

    const left = ` ${PALETTE.fgSecondary}${hints}${RESET}`;
    let right = `${PALETTE.fgMuted}${this.client.apiUrl} ${RESET}`;
    if (this.toast) {
      const toneFg =
        this.toast.tone === "ok"
          ? PALETTE.fgOk
          : this.toast.tone === "warn"
            ? PALETTE.fgWarn
            : this.toast.tone === "danger"
              ? PALETTE.fgDanger
              : PALETTE.fgAccentSoft;
      right = `${toneFg}${this.toast.text}${RESET} `;
    }
    return joinColumns(left, right, this.cols, PALETTE.bgFooter);
  }

  private renderChatBody(bodyHeight: number): string[] {
    const hasSidebar = this.showSidebar && this.cols >= 96;
    const sidebarW = hasSidebar ? Math.min(44, Math.max(32, Math.floor(this.cols * 0.3))) : 0;
    const mainW = this.cols - sidebarW;
    const composerH = 5;
    const transcriptH = Math.max(6, bodyHeight - composerH);

    const chatInnerW = Math.max(20, mainW - 4);
    const transcriptLines: string[] = [];

    for (const msg of this.messages) {
      if (msg.role === "system") {
        const firstLine = (msg.text || "").split("\n")[0]?.trim() ?? "";
        const compact = displayCardRefs(firstLine.replace(/^-\s*/u, ""));
        transcriptLines.push(`${PALETTE.fgDim}  ⚡ ${truncateAnsi(compact, Math.max(12, chatInnerW - 5))}${RESET}`);
        transcriptLines.push("");
        continue;
      }

      if (msg.role === "user") {
        const head = `${PALETTE.bgBadgeInfo}${BOLD}${PALETTE.fgAccentSoft} YOU ${RESET} ${PALETTE.fgMuted}${formatClock(msg.ts)}${RESET}`;
        transcriptLines.push(head);
        const userBody = wrapPlain(displayCardRefs(msg.text || ""), Math.max(12, chatInnerW - 2));
        for (const ul of userBody) {
          transcriptLines.push(`${PALETTE.fgAccent}▎${RESET} ${PALETTE.fgWhite}${ul}${RESET}`);
        }
        transcriptLines.push("");
        continue;
      }

      const modelTag = msg.model ? ` ${PALETTE.fgDim}${msg.model.split("/").pop()}${RESET}` : "";
      const durTag = msg.durationMs ? ` ${PALETTE.fgMuted}${formatDuration(msg.durationMs)}${RESET}` : "";
      transcriptLines.push(`${BOLD}${PALETTE.fgAccent}◈ FIRST MATE${RESET}${modelTag}${durTag} ${PALETTE.fgMuted}${formatClock(msg.ts)}${RESET}`);

      if (msg.tools?.length) {
        const summaries = msg.tools.slice(0, 3).map((t) => t.summary || t.name).join(" · ");
        const more = msg.tools.length > 3 ? ` +${msg.tools.length - 3}` : "";
        transcriptLines.push(`${PALETTE.fgMuted}  ▸ ${msg.tools.length} tool${msg.tools.length === 1 ? "" : "s"}: ${truncateAnsi(`${summaries}${more}`, Math.max(10, chatInnerW - 14))}${RESET}`);
      }

      const rawText = msg.ui?.openui ?? msg.text ?? "";
      if (looksLikeOpenUi(rawText)) {
        const ev = evaluateOpenUiProgram(rawText, msg.ui?.uiState ?? {});
        const rendered = renderOpenUiToLines(ev, { width: Math.max(14, chatInnerW - 2), state: ev.declaredState, interactive: false, cardLookup: this.cardLookup });
        for (const rl of rendered.lines) transcriptLines.push(`  ${rl}`);
      } else {
        for (const ml of renderMarkdownBlock(displayCardRefs(rawText), Math.max(14, chatInnerW - 2), PALETTE.fgText)) {
          transcriptLines.push(`  ${ml}`);
        }
      }
      transcriptLines.push("");
    }

    if (this.stream.busy) {
      const spin = SPINNER_FRAMES[this.spinnerIdx]!;
      const elapsed = this.stream.startedAt ? `${((Date.now() - this.stream.startedAt) / 1000).toFixed(1)}s` : "";
      transcriptLines.push(`${PALETTE.fgAccent}${spin} ${BOLD}FIRST MATE${RESET} ${PALETTE.bgBadgeInfo}${PALETTE.fgAccentSoft} STREAMING ${elapsed} ${RESET}`);
      if (this.stream.thinkingActive) {
        transcriptLines.push(`  ${DIM}${PALETTE.fgSecondary}Thinking...${RESET}`);
      }
      for (const tool of this.stream.activeTools) {
        transcriptLines.push(`  ${PALETTE.fgWarn}${spin}${RESET} ${PALETTE.fgSecondary}${truncateAnsi(tool.summary || tool.name, Math.max(10, chatInnerW - 6))}${RESET}`);
      }
      if (this.stream.partialText) {
        const cleaned = this.stream.partialText
          .replace(/^root\s*=\s*Col\(\[Markdown\("/u, "")
          .replace(/"\)\]\)$/u, "")
          .replaceAll("\\n", "\n")
          .replaceAll('\\"', '"');
        const rendered = renderMarkdownBlock(displayCardRefs(cleaned), Math.max(14, chatInnerW - 2), PALETTE.fgText);
        rendered.forEach((rl, idx) => {
          const tail = idx === rendered.length - 1 ? `${PALETTE.fgAccent}▍${RESET}` : "";
          transcriptLines.push(`  ${rl}${tail}`);
        });
      }
      transcriptLines.push("");
    }

    const viewH = Math.max(1, transcriptH - 2);
    const maxScroll = Math.max(0, transcriptLines.length - viewH);
    this.chatScrollOffset = Math.min(this.chatScrollOffset, maxScroll);
    const endIdx = Math.max(0, transcriptLines.length - this.chatScrollOffset);
    const startIdx = Math.max(0, endIdx - viewH);
    const visibleChat = transcriptLines.slice(startIdx, endIdx).map((l) => ` ${l}`);

    const scrollTag = this.chatScrollOffset > 0
      ? `${PALETTE.fgWarn}↑ ${this.chatScrollOffset} lines${RESET}`
      : this.stream.busy
        ? `${PALETTE.fgAccent}${SPINNER_FRAMES[this.spinnerIdx]} live${RESET}`
        : `${PALETTE.fgMuted}${this.messages.length} msgs${RESET}`;

    const chatBox = drawBox({
      width: mainW,
      height: transcriptH,
      title: `${BOLD}${PALETTE.fgText}First Mate${RESET}`,
      rightTitle: scrollTag,
      focused: this.chatFocus === "transcript",
      lines: visibleChat,
    });

    const composerInnerW = Math.max(12, mainW - 4);
    const composerLines: string[] = [];
    if (!this.composerText) {
      const placeholder = this.preview
        ? "Type to test streaming (preview dry-run) · Enter send · 2 Inbox · Ctrl+K Palette"
        : "Message First Mate... (Enter send · Shift+Enter newline · 2 Inbox · Ctrl+K Palette)";
      const cursor = this.chatFocus === "composer" ? `${PALETTE.fgAccent}█${RESET} ` : "";
      composerLines.push(` ${cursor}${DIM}${PALETTE.fgMuted}${truncateAnsi(placeholder, Math.max(10, composerInnerW - 2))}${RESET}`);
    } else {
      const wrapped = wrapPlain(this.composerText, Math.max(10, composerInnerW - 2));
      const shown = wrapped.slice(-3);
      shown.forEach((line, idx) => {
        const cursor = this.chatFocus === "composer" && idx === shown.length - 1 ? `${PALETTE.fgAccent}█${RESET}` : "";
        composerLines.push(` ${PALETTE.fgWhite}${line}${cursor}${RESET}`);
      });
    }

    const composerBox = drawBox({
      width: mainW,
      height: composerH,
      title: this.chatFocus === "composer" ? `${BOLD}${PALETTE.fgAccent}❯ Prompt${RESET}` : `${PALETTE.fgMuted}❯ Prompt${RESET}`,
      rightTitle: this.preview ? `${PALETTE.fgWarn}PREVIEW${RESET}` : `${PALETTE.fgOk}LIVE${RESET}`,
      focused: this.chatFocus === "composer",
      lines: composerLines,
      fillBg: PALETTE.bgInput,
    });

    const leftPane = [...chatBox, ...composerBox];
    if (!hasSidebar) return leftPane;

    const sidebarPane = this.renderSidebar(sidebarW, bodyHeight);
    return leftPane.map((line, i) => `${line}${sidebarPane[i] ?? ""}`);
  }

  private renderSidebar(width: number, height: number): string[] {
    const innerW = Math.max(12, width - 2);
    const list = this.sidebarCards();
    this.sidebarIdx = Math.min(this.sidebarIdx, Math.max(0, list.length - 1));
    const focused = this.chatFocus === "sidebar";
    const lines: string[] = [];

    const needs = this.inboxCards();
    const needsIds = new Set(needs.map((c) => c.id));
    const running = this.cards.filter((c) => c.state === "running" && !needsIds.has(c.id));
    const otherOpen = this.cards.filter((c) => c.state !== "done" && c.state !== "canceled" && c.state !== "running" && !needsIds.has(c.id));
    const recentDone = this.cards.filter((c) => c.state === "done").slice(0, 5);

    let globalIdx = 0;
    const pushSection = (heading: string, headingFg: string, items: CardSnapshot[]) => {
      if (!items.length) return;
      if (lines.length) lines.push("");
      lines.push(` ${BOLD}${headingFg}${heading} (${items.length})${RESET}`);
      for (const card of items) {
        const idx = globalIdx++;
        const selected = focused && idx === this.sidebarIdx;
        const st = cardStatusLabel(card);
        const glyph = card.state === "running" ? SPINNER_FRAMES[this.spinnerIdx]! : st.glyph;
        const gColor =
          st.tone === "warning"
            ? PALETTE.fgWarn
            : st.tone === "info"
              ? PALETTE.fgAccent
              : st.tone === "purple"
                ? PALETTE.fgPurple
                : st.tone === "success"
                  ? PALETTE.fgOk
                  : PALETTE.fgMuted;
        const bar = selected ? `${PALETTE.fgAccent}▎${RESET}` : " ";
        const proj = card.project ? `${PALETTE.fgMuted}${card.project}${RESET}` : "";
        const host = card.host ? `${PALETTE.fgDim}@${card.host}${RESET}` : "";
        const metaRight = `${proj}${host}`;
        const topLeft = `${bar}${gColor}${glyph}${RESET} ${BOLD}${PALETTE.fgAccentSoft}${cardLabel(card.id)}${RESET}`;
        const rowBg = selected ? PALETTE.bgSelected : PALETTE.bgCanvas;
        lines.push(joinColumns(topLeft, `${metaRight} `, innerW, rowBg));
        const titleColor = selected ? PALETTE.fgWhite : card.state === "done" ? PALETTE.fgMuted : PALETTE.fgText;
        lines.push(fillLine(`${bar}  ${titleColor}${truncateAnsi(displayCardRefs(card.title), Math.max(8, innerW - 4))}${RESET}`, innerW, rowBg));
      }
    };

    pushSection("◆ NEEDS YOU", PALETTE.fgWarn, needs);
    pushSection("● RUNNING", PALETTE.fgAccent, running);
    pushSection("◎ OPEN", PALETTE.fgPurple, otherOpen);
    pushSection("✓ RECENT DONE", PALETTE.fgMuted, recentDone);

    if (!lines.length) {
      lines.push("", ` ${PALETTE.fgMuted}No open cards${RESET}`);
    }

    return drawBox({
      width,
      height,
      title: `${BOLD}${PALETTE.fgText}Live Board${RESET}`,
      rightTitle: focused ? `${PALETTE.fgAccent}Enter · o web${RESET}` : `${PALETTE.fgMuted}Tab${RESET}`,
      focused,
      lines: lines.slice(0, Math.max(0, height - 2)),
    });
  }

  private renderInboxBody(bodyHeight: number): string[] {
    const inbox = this.inboxCards();
    if (!inbox.length) {
      const emptyLines = [
        "",
        "",
        `  ${PALETTE.fgOk}✓${RESET} ${BOLD}${PALETTE.fgWhite}Inbox zero - nothing waiting on you.${RESET}`,
        `  ${PALETTE.fgMuted}Press 1 to chat with First Mate or 3 to inspect open worker cards.${RESET}`,
      ];
      return drawBox({
        width: this.cols,
        height: bodyHeight,
        title: `${BOLD}${PALETTE.fgText}Inbox${RESET}`,
        focused: true,
        lines: emptyLines,
      });
    }

    this.inboxIdx = Math.min(this.inboxIdx, inbox.length - 1);
    const activeCard = inbox[this.inboxIdx]!;
    const showList = this.cols >= 100;
    const listW = showList ? Math.min(40, Math.max(28, Math.floor(this.cols * 0.29))) : 0;
    const cardW = this.cols - listW;

    const listLines: string[] = [];
    if (showList) {
      const innerW = listW - 2;
      inbox.forEach((card, idx) => {
        const selected = idx === this.inboxIdx;
        const rowBg = selected ? PALETTE.bgSelected : PALETTE.bgCanvas;
        const bar = selected ? `${PALETTE.fgAccent}▎${RESET}` : " ";
        const { evaluated } = this.getEvaluatedOpenUi(card);
        const mediaTag = evaluated.videoCount > 0
          ? `${PALETTE.fgPurple}▶${evaluated.videoCount}${RESET}`
          : evaluated.hasSecret
            ? `${PALETTE.fgWarn}🔒${RESET}`
            : card.attachments.length > 0
              ? `${PALETTE.fgMuted}📎${card.attachments.length}${RESET}`
              : "";
        const left = `${bar}${PALETTE.fgWarn}●${RESET} ${BOLD}${PALETTE.fgAccentSoft}${cardLabel(card.id)}${RESET} ${PALETTE.fgMuted}${card.project ?? ""}${RESET}`;
        listLines.push(joinColumns(left, `${mediaTag} `, innerW, rowBg));
        const wrappedTitle = wrapPlain(displayCardRefs(card.title), Math.max(10, innerW - 4)).slice(0, 2);
        for (const tl of wrappedTitle) {
          listLines.push(fillLine(`${bar}  ${selected ? `${BOLD}${PALETTE.fgWhite}` : PALETTE.fgText}${tl}${RESET}`, innerW, rowBg));
        }
        listLines.push(fillLine(`${bar}  ${PALETTE.fgDim}${relativeTime(card.updatedAt)} · ${evaluated.controls.length} controls${RESET}`, innerW, rowBg));
        if (idx < inbox.length - 1) listLines.push(`${PALETTE.fgBorder}${"─".repeat(innerW)}${RESET}`);
      });
    }

    const listBox = showList
      ? drawBox({
          width: listW,
          height: bodyHeight,
          title: `${BOLD}${PALETTE.fgWarn}Needs You (${inbox.length})${RESET}`,
          rightTitle: `${PALETTE.fgMuted}[/]${RESET}`,
          focused: this.inboxFocus === "list",
          lines: listLines.slice(0, Math.max(0, bodyHeight - 2)),
        })
      : [];

    const { evaluated, state } = this.getEvaluatedOpenUi(activeCard);
    const cardInnerW = Math.max(20, cardW - 5);
    const metaParts = [
      badge(cardLabel(activeCard.id), "info"),
      activeCard.project ? badge(activeCard.project, "neutral") : "",
      activeCard.prUrl ? oscLink(activeCard.prUrl, `${UNDERLINE}${PALETTE.fgAccent}PR ↗${RESET}`) : "",
      evaluated.videoCount > 0 ? badge(`▶ ${evaluated.videoCount} video${evaluated.videoCount === 1 ? "" : "s"} · press 'o'`, "purple") : "",
      evaluated.hasSecret ? badge("🔒 secret · press 'o'", "warning") : "",
    ].filter(Boolean);

    const rendered = renderOpenUiToLines(evaluated, {
      width: cardInnerW,
      state,
      focusedControlIndex: this.inboxControlIdx,
      editingControl: this.inboxEditing,
      interactive: this.inboxFocus === "card",
      cardLookup: this.cardLookup,
    });

    const contentLines: string[] = [
      metaParts.join(" "),
      `${PALETTE.fgBorder}${"─".repeat(cardInnerW)}${RESET}`,
      ...rendered.lines,
    ];

    const viewH = Math.max(1, bodyHeight - 2);
    const maxScroll = Math.max(0, contentLines.length - viewH);
    this.inboxScroll = Math.min(this.inboxScroll, maxScroll);
    const visible = contentLines.slice(this.inboxScroll, this.inboxScroll + viewH);

    const thumbSize = maxScroll === 0 ? viewH : Math.max(1, Math.round((viewH / contentLines.length) * viewH));
    const thumbPos = maxScroll === 0 ? 0 : Math.round((this.inboxScroll / maxScroll) * (viewH - thumbSize));
    const withScrollbar = Array.from({ length: viewH }, (_, row) => {
      const line = padRight(` ${visible[row] ?? ""}`, Math.max(1, cardW - 3));
      const barCh = maxScroll === 0
        ? " "
        : row >= thumbPos && row < thumbPos + thumbSize
          ? `${PALETTE.fgAccent}┃${RESET}`
          : `${PALETTE.fgDim}│${RESET}`;
      return `${line}${barCh}`;
    });

    const ctrlPos = evaluated.controls.length ? `${this.inboxControlIdx + 1}/${evaluated.controls.length} ctrls` : "read-only";
    const pct = maxScroll === 0 ? "100%" : `${Math.round((this.inboxScroll / maxScroll) * 100)}%`;
    const cardBox = drawBox({
      width: cardW,
      height: bodyHeight,
      title: `${BOLD}${PALETTE.fgWhite}${cardLabel(activeCard.id)}${RESET} ${PALETTE.fgSecondary}${displayCardRefs(activeCard.title)}${RESET}`,
      rightTitle: `${PALETTE.fgAccent}[o] Web${RESET} ${PALETTE.fgDim}·${RESET} ${PALETTE.fgMuted}${ctrlPos} · ${pct}${RESET}`,
      focused: this.inboxFocus === "card",
      lines: withScrollbar,
    });

    if (!showList) return cardBox;
    return listBox.map((line, i) => `${line}${cardBox[i] ?? ""}`);
  }

  private renderBoardBody(bodyHeight: number): string[] {
    const list = this.boardCards();
    this.boardIdx = Math.min(this.boardIdx, Math.max(0, list.length - 1));
    const leftW = Math.min(54, Math.max(36, Math.floor(this.cols * 0.43)));
    const rightW = this.cols - leftW;

    const listInnerW = leftW - 2;
    const leftLines: string[] = [];
    if (this.boardFiltering || this.boardFilter) {
      const cursor = this.boardFiltering ? `${PALETTE.fgAccent}█${RESET}` : "";
      leftLines.push(fillLine(` ${PALETTE.fgAccent}/${RESET} ${PALETTE.fgWhite}${this.boardFilter}${cursor}${RESET}`, listInnerW, PALETTE.bgInput));
      leftLines.push(`${PALETTE.fgBorder}${"─".repeat(listInnerW)}${RESET}`);
    }

    const viewH = Math.max(1, bodyHeight - 2 - leftLines.length);
    const itemsPerView = Math.max(1, Math.floor(viewH / 2));
    const listStart = Math.max(0, Math.min(this.boardIdx - Math.floor(itemsPerView / 2), Math.max(0, list.length - itemsPerView)));
    const shown = list.slice(listStart, listStart + itemsPerView);

    shown.forEach((card, offset) => {
      const idx = listStart + offset;
      const selected = idx === this.boardIdx;
      const st = cardStatusLabel(card);
      const rowBg = selected ? PALETTE.bgSelected : PALETTE.bgCanvas;
      const bar = selected ? `${PALETTE.fgAccent}▎${RESET}` : " ";
      const glyph = card.state === "running" ? SPINNER_FRAMES[this.spinnerIdx]! : st.glyph;
      const gColor =
        st.tone === "warning"
          ? PALETTE.fgWarn
          : st.tone === "info"
            ? PALETTE.fgAccent
            : st.tone === "purple"
              ? PALETTE.fgPurple
              : st.tone === "success"
                ? PALETTE.fgOk
                : PALETTE.fgMuted;
      const left = `${bar}${gColor}${glyph}${RESET} ${BOLD}${PALETTE.fgAccentSoft}${cardLabel(card.id)}${RESET} ${PALETTE.fgMuted}${card.project ?? "-"}${RESET}${card.host ? `${PALETTE.fgDim}@${card.host}${RESET}` : ""}`;
      const right = `${badge(st.text, st.tone)} `;
      leftLines.push(joinColumns(left, right, listInnerW, rowBg));
      leftLines.push(fillLine(`${bar}  ${selected ? `${BOLD}${PALETTE.fgWhite}` : PALETTE.fgText}${truncateAnsi(displayCardRefs(card.title), Math.max(10, listInnerW - 4))}${RESET}`, listInnerW, rowBg));
    });

    const leftBox = drawBox({
      width: leftW,
      height: bodyHeight,
      title: `${BOLD}${PALETTE.fgText}Cards (${list.length})${RESET}`,
      rightTitle: `${PALETTE.fgMuted}/ filter${RESET}`,
      focused: true,
      lines: leftLines.slice(0, Math.max(0, bodyHeight - 2)),
    });

    const selected = list[this.boardIdx];
    const rightInnerW = Math.max(16, rightW - 4);
    const detailLines: string[] = [];

    if (selected) {
      const st = cardStatusLabel(selected);
      const cached = this.detailCache.get(selected.id);
      const fullCard = cached?.detail.card;
      detailLines.push(`${BOLD}${PALETTE.fgWhite}${displayCardRefs(selected.title)}${RESET}`);
      detailLines.push(
        [
          badge(cardLabel(selected.id), "info"),
          badge(st.text, st.tone),
          selected.project ? badge(selected.project, "neutral") : "",
          selected.host ? badge(selected.host, "neutral") : "",
          selected.prUrl ? oscLink(selected.prUrl, `${UNDERLINE}${PALETTE.fgAccent}PR ↗${RESET}`) : "",
        ]
          .filter(Boolean)
          .join(" "),
      );
      if (fullCard?.branchName) {
        detailLines.push(`${PALETTE.fgMuted}Branch:${RESET} ${PALETTE.fgAccentSoft}${fullCard.branchName}${RESET}  ${PALETTE.fgMuted}Updated:${RESET} ${PALETTE.fgSecondary}${relativeTime(fullCard.updatedAt)}${RESET}`);
      }
      detailLines.push(`${PALETTE.fgBorder}${"─".repeat(rightInnerW)}${RESET}`);

      const bodyText = fullCard?.body ?? ("body" in selected ? selected.body : selected.preview ?? "");
      if (bodyText) {
        detailLines.push(...renderMarkdownBlock(displayCardRefs(bodyText.slice(0, 1200)), rightInnerW, PALETTE.fgSecondary));
      }

      if (cached?.detail.entries.length) {
        detailLines.push("", `${BOLD}${PALETTE.fgAccentSoft}Recent Activity (${cached.detail.entries.length})${RESET}`);
        for (const entry of cached.detail.entries.slice(-6)) {
          detailLines.push(`${PALETTE.fgAccent}•${RESET} ${BOLD}${PALETTE.fgText}${entry.by}${RESET} ${PALETTE.fgMuted}[${entry.kind}] ${relativeTime(entry.createdAt)}${RESET}`);
          for (const el of wrapPlain(displayCardRefs(entry.text.slice(0, 260)), Math.max(10, rightInnerW - 2))) {
            detailLines.push(`  ${PALETTE.fgSecondary}${el}${RESET}`);
          }
        }
      } else if (this.loadingDetailId === selected.id) {
        detailLines.push("", `${PALETTE.fgMuted}${SPINNER_FRAMES[this.spinnerIdx]} Loading card details & diff...${RESET}`);
      }

      if (cached?.diff?.stat) {
        detailLines.push("", `${BOLD}${PALETTE.fgAccentSoft}Worktree Diff${RESET}`);
        for (const dl of cached.diff.stat.split("\n").slice(0, 10)) {
          detailLines.push(`  ${PALETTE.fgSecondary}${truncateAnsi(dl, rightInnerW - 2)}${RESET}`);
        }
      }
    }

    const detailViewH = Math.max(1, bodyHeight - 2);
    const maxDetailScroll = Math.max(0, detailLines.length - detailViewH);
    this.boardScroll = Math.min(this.boardScroll, maxDetailScroll);
    const visibleDetail = detailLines.slice(this.boardScroll, this.boardScroll + detailViewH).map((l) => ` ${l}`);

    const rightBox = drawBox({
      width: rightW,
      height: bodyHeight,
      title: selected ? `${BOLD}${PALETTE.fgAccentSoft}${cardLabel(selected.id)}${RESET} ${PALETTE.fgMuted}Inspector${RESET}` : `${PALETTE.fgMuted}Inspector${RESET}`,
      rightTitle: selected ? `${PALETTE.fgAccent}[o] Web UI${RESET}${isDecisionCard(selected) ? ` ${PALETTE.fgWarn}[Enter] Decide${RESET}` : ""}` : "",
      focused: false,
      lines: visibleDetail,
    });

    return leftBox.map((line, i) => `${line}${rightBox[i] ?? ""}`);
  }

  private renderOverlay(baseLines: string[]): string[] {
    if (!this.overlay) return baseLines;
    let modalW = Math.min(68, this.cols - 6);
    let modalLines: string[] = [];
    let modalTitle = "";

    if (this.overlay === "palette") {
      modalTitle = `${BOLD}${PALETTE.fgAccent}Command Palette${RESET}`;
      const items = this.paletteItems();
      this.paletteIdx = Math.min(this.paletteIdx, Math.max(0, items.length - 1));
      const innerW = modalW - 4;
      modalLines.push(fillLine(` ${PALETTE.fgAccent}❯${RESET} ${PALETTE.fgWhite}${this.paletteQuery}${PALETTE.fgAccent}█${RESET}`, innerW + 2, PALETTE.bgInput));
      modalLines.push(`${PALETTE.fgBorder}${"─".repeat(innerW + 2)}${RESET}`);
      items.forEach((item, idx) => {
        const sel = idx === this.paletteIdx;
        const rowBg = sel ? PALETTE.bgSelected : PALETTE.bgSurface;
        const left = `${sel ? `${PALETTE.fgAccent}▎ ` : "  "}${sel ? `${BOLD}${PALETTE.fgWhite}` : PALETTE.fgText}${item.label}${RESET}`;
        const right = `${PALETTE.fgMuted}${item.hint} ${RESET}`;
        modalLines.push(joinColumns(left, right, innerW + 2, rowBg));
      });
      if (!items.length) modalLines.push(`  ${PALETTE.fgMuted}No matches${RESET}`);
    } else if (this.overlay === "snooze") {
      modalW = Math.min(46, this.cols - 6);
      const card = this.inboxCards()[this.inboxIdx];
      modalTitle = `${BOLD}${PALETTE.fgWarn}Snooze ${card ? cardLabel(card.id) : ""}${RESET}`;
      const innerW = modalW - 2;
      modalLines.push(` ${PALETTE.fgMuted}Keeps card held; wakes no agent.${RESET}`, "");
      SNOOZE_PRESETS.forEach((preset, idx) => {
        const sel = idx === this.snoozeIdx;
        const rowBg = sel ? PALETTE.bgSelected : PALETTE.bgSurface;
        modalLines.push(fillLine(`${sel ? `${PALETTE.fgWarn}▎ ` : "  "}${sel ? `${BOLD}${PALETTE.fgWhite}` : PALETTE.fgText}${preset.label}${RESET}`, innerW, rowBg));
      });
    } else if (this.overlay === "help") {
      modalW = Math.min(72, this.cols - 6);
      modalTitle = `${BOLD}${PALETTE.fgAccent}Fleet TUI Keybindings${RESET}`;
      const shortcuts: Array<[string, string]> = [
        ["1 / 2 / 3", "Switch Chat / Inbox / Board views"],
        ["Ctrl+K", "Open Command Palette (jump to any card)"],
        ["Ctrl+B", "Toggle Live Board Sidebar"],
        ["Tab / Shift+Tab", "Cycle pane focus or Inbox form controls"],
        ["↑ / ↓ or j / k", "Navigate lists or RadioGroup options"],
        ["Enter", "Send chat · Edit field · Submit Inbox button"],
        ["[ / ]", "Previous / Next Inbox card"],
        ["o", "Open current card in Fleet Web UI (videos/diffs)"],
        ["s", "Snooze current Inbox card"],
        ["PgUp / PgDn", "Scroll transcript, card body, or inspector"],
        ["Ctrl+R", "Force refresh from Fleet server"],
        ["Ctrl+Q / q", "Quit Fleet TUI"],
      ];
      for (const [k, desc] of shortcuts) {
        modalLines.push(` ${padRight(`${BOLD}${PALETTE.fgAccentSoft}${k}${RESET}`, 18)} ${PALETTE.fgText}${desc}${RESET}`);
      }
      modalLines.push("", ` ${PALETTE.fgMuted}Press Esc or Enter to close${RESET}`);
    }

    const modalH = Math.min(this.rows - 4, modalLines.length + 2);
    const box = drawBox({
      width: modalW,
      height: modalH,
      title: modalTitle,
      rightTitle: `${PALETTE.fgMuted}Esc${RESET}`,
      focused: true,
      lines: modalLines.slice(0, modalH - 2),
      fillBg: PALETTE.bgSurface,
    });

    const out = [...baseLines];
    const startRow = Math.max(1, Math.floor((this.rows - modalH) / 2));
    const startCol = Math.max(0, Math.floor((this.cols - modalW) / 2));
    const endCol = startCol + modalW;
    for (let i = 0; i < box.length && startRow + i < out.length - 1; i++) {
      const base = out[startRow + i] ?? "";
      const leftBg = `${DIM}${sliceAnsiCols(base, 0, startCol)}${RESET}`;
      const rightBg = `${DIM}${sliceAnsiCols(base, endCol, this.cols)}${RESET}`;
      out[startRow + i] = `${leftBg}${box[i]!}${rightBg}`;
    }
    return out;
  }

  render(): void {
    const bodyHeight = Math.max(6, this.rows - 2);
    const top = this.renderTopBar();
    const body =
      this.view === "chat"
        ? this.renderChatBody(bodyHeight)
        : this.view === "inbox"
          ? this.renderInboxBody(bodyHeight)
          : this.renderBoardBody(bodyHeight);
    const footer = this.renderFooter();
    const frame = this.renderOverlay([top, ...body.slice(0, bodyHeight), footer]);

    let buf = "\x1b[?2026h";
    for (let r = 0; r < frame.length; r++) {
      const line = frame[r]!;
      if (this.lastFrame[r] !== line) {
        buf += `\x1b[${r + 1};1H${line}\x1b[0K`;
      }
    }
    buf += "\x1b[?2026l";
    this.lastFrame = frame;
    process.stdout.write(buf);
  }
}
