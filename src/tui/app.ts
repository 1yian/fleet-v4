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
  drawModalBox,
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

function cardStatusMeta(card: CardSnapshot): { readonly text: string; readonly color: string; readonly glyph: string } {
  if (card.state === "done") return { text: "Done", color: PALETTE.textMuted, glyph: "✓" };
  if (card.state === "canceled") return { text: "Canceled", color: PALETTE.textSubtle, glyph: "-" };
  if (card.state === "running") {
    return card.workerStatus === "in-review"
      ? { text: "In review", color: PALETTE.textSecondary, glyph: "●" }
      : { text: "Running", color: PALETTE.textPrimary, glyph: "●" };
  }
  if (card.state === "watching") return { text: "Watching", color: PALETTE.textSecondary, glyph: "○" };
  if (card.state === "queued") return { text: "Queued", color: PALETTE.textMuted, glyph: "○" };
  if (card.state === "waiting") return { text: "Waiting", color: PALETTE.textMuted, glyph: "○" };
  if (card.holder === "captain") {
    if (card.snoozeUntil !== null && card.snoozeUntil > Date.now()) return { text: "Snoozed", color: PALETTE.textMuted, glyph: "○" };
    return { text: "Needs you", color: PALETTE.statusNeedsYou, glyph: "●" };
  }
  if (card.workerStatus === "ready-to-merge") return { text: "Ready", color: PALETTE.statusOk, glyph: "●" };
  return { text: "Held", color: PALETTE.textSecondary, glyph: "○" };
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

function cleanToolSummary(raw: string): string {
  return raw
    .replace(/^\$\s*/u, "")
    .replace(/\s+--(?:openui|body|summary|needs|evidence)\b.*$/u, "")
    .trim()
    .slice(0, 44);
}

function truncateWords(text: string, limit: number): string {
  const clean = text.trim();
  if (clean.length <= limit) return clean;
  const cut = clean.slice(0, limit).replace(/\s+\S*$/u, "").trim();
  return `${cut || clean.slice(0, limit).trim()}…`;
}

function keyHint(key: string, label: string): string {
  return `${PALETTE.textSecondary}${key}${RESET} ${PALETTE.textMuted}${label}${RESET}`;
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

  private pendingCardId: string | null = null;
  private resolveExit?: () => void;

  constructor(opts: TuiOptions) {
    this.client = new FleetClient(opts.apiUrl, opts.webUrl);
    this.preview = opts.preview;
    if (opts.initialView) this.view = opts.initialView;
    if (opts.initialCardId) this.pendingCardId = opts.initialCardId;
  }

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

  private showToast(text: string, tone: "info" | "ok" | "warn" | "danger" = "info", durationMs = 3600): void {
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
    } catch (err) {
      this.connected = false;
      this.showToast(`Connection failed: ${err instanceof Error ? err.message : String(err)}`, "danger", 6000);
    }
    if (this.running) this.render();
  }

  private handleSse(evt: FleetSseEvent): void {
    if (evt.kind === "status") {
      this.connected = evt.connected;
      if (!evt.connected && evt.error) this.showToast(`Reconnecting: ${evt.error}`, "warn", 3000);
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
    return { title: found.title, status: cardStatusMeta(found).text };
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
      this.showToast(`Preview: open ${url}`, "info", 4200);
      return;
    }
    const res = openInBrowser(url);
    this.showToast(res.ok ? `Opened ${cardLabel(cardId)} in browser` : `Open: ${url}`, res.ok ? "ok" : "info", 4200);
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
      { label: "Chat", hint: "1", run: () => { this.view = "chat"; this.chatFocus = "composer"; } },
      { label: `Inbox (${this.inboxCards().length})`, hint: "2", run: () => { this.view = "inbox"; this.inboxFocus = "card"; } },
      { label: `Board (${this.openCards().length})`, hint: "3", run: () => { this.view = "board"; this.ensureSelectedBoardDetail(); } },
      { label: this.showSidebar ? "Hide sidebar" : "Show sidebar", hint: "Ctrl+B", run: () => { this.showSidebar = !this.showSidebar; } },
      { label: "Refresh", hint: "Ctrl+R", run: () => { void this.loadInitialData(); } },
      { label: "Shortcuts", hint: "?", run: () => { this.overlay = "help"; } },
    ];
    for (const card of this.openCards()) {
      const st = cardStatusMeta(card);
      items.push({
        label: `${cardLabel(card.id)}  ${displayCardRefs(card.title)}`,
        hint: st.text,
        run: () => this.jumpToCard(card.id),
      });
      items.push({
        label: `Open ${cardLabel(card.id)} in web`,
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
            this.showToast(`Preview: snooze ${cardLabel(card.id)} (${preset.label})`, "warn", 3800);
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
          this.showToast("Stopped preview stream", "warn");
        } else {
          void this.client.stopChat().then(() => this.showToast("Stopped turn", "warn"));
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
    const replyFull = `root = Col([Markdown("Preview dry-run over live Fleet state.\\n\\n- **${this.openCards().length} open cards** and **${inboxCount} decisions** waiting in Inbox.\\n- Run \`fleet tui --live\` to send messages directly to First Mate, or press \`2\` to review Inbox cards.")])`;
    const chunks = [
      "root = Col([Markdown(\"Preview dry-run over live Fleet state.\n\n- **",
      `${this.openCards().length} open cards** and **${inboxCount} decisions** waiting in Inbox.\n- `,
      "Run `fleet tui --live` to send messages directly to First Mate, or press `2` to review Inbox cards.\")])",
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
        { id: "p-1", name: "bash", summary: "fleet card list --open", status: "running", input: "", output: "", startedAt: now },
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
            model: "preview",
            tools: [{ id: "p-1", name: "bash", summary: "fleet card list --open", status: "done", input: "", output: "", startedAt: now, durationMs: 180 }],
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
    const listW = this.cols >= 100 ? Math.min(38, Math.max(28, Math.floor(this.cols * 0.27))) : 0;
    const cardW = this.cols - (listW > 0 ? listW + 1 : 0);
    const cardInnerW = Math.max(24, cardW - 6);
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
      const viewH = Math.max(8, this.rows - 7);
      this.inboxScroll = Math.max(0, lineIdx - Math.floor(viewH * 0.32));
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
      .join("  ");
    if (this.preview) {
      this.showToast(`Preview: submit ${cardLabel(card.id)} (${summaryPairs || button.label})`, "ok", 4600);
      return;
    }
    void this.client
      .resolveCard(card.id, { promptId: card.cardUi?.promptId, reply: button.message || button.label, uiState: state })
      .then(() => {
        this.showToast(`Submitted ${cardLabel(card.id)}`, "ok", 3500);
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
    const tab = (num: string, label: string, count: number | null, active: boolean, needsAttention = false) => {
      const countStr = count !== null && count > 0
        ? ` ${needsAttention ? PALETTE.statusNeedsYou : active ? PALETTE.textSecondary : PALETTE.textMuted}${count}${RESET}`
        : "";
      if (active) {
        return `${PALETTE.bgSelected} ${PALETTE.textMuted}${num} ${BOLD}${PALETTE.textPrimary}${label}${RESET}${PALETTE.bgSelected}${countStr} ${RESET}`;
      }
      return ` ${PALETTE.textSubtle}${num} ${PALETTE.textSecondary}${label}${countStr} `;
    };

    const left = [
      `  ${BOLD}${PALETTE.textPrimary}Fleet${RESET}   `,
      tab("1", "Chat", null, this.view === "chat"),
      " ",
      tab("2", "Inbox", inboxN, this.view === "inbox", inboxN > 0),
      " ",
      tab("3", "Board", openN, this.view === "board"),
    ].join("");

    const spin = SPINNER_FRAMES[this.spinnerIdx]!;
    const statusParts: string[] = [];
    if (this.pulse.working > 0) statusParts.push(`${PALETTE.textSecondary}${spin} ${this.pulse.working} working${RESET}`);
    if (inboxN > 0) statusParts.push(`${PALETTE.statusNeedsYou}● ${inboxN} inbox${RESET}`);
    if (!this.connected) {
      statusParts.push(`${PALETTE.statusError}Offline${RESET}`);
    } else if (this.preview) {
      statusParts.push(`${PALETTE.textMuted}Preview${RESET}`);
    } else {
      statusParts.push(`${PALETTE.statusOk}● Live${RESET}`);
    }

    const right = `${statusParts.join("   ")}  `;
    return joinColumns(left, right, this.cols, PALETTE.bgHeader);
  }

  private renderHairline(): string {
    return `${PALETTE.bgCanvas}${PALETTE.borderHairline}${"─".repeat(this.cols)}${RESET}`;
  }

  private renderFooter(): string {
    let hints: string[] = [];
    if (this.view === "chat") {
      hints = this.chatFocus === "composer"
        ? [keyHint("Enter", "send"), keyHint("Tab", "board"), keyHint("^B", "sidebar"), keyHint("^K", "commands"), keyHint("?", "keys")]
        : this.chatFocus === "sidebar"
          ? [keyHint("↑↓", "select"), keyHint("Enter", "open"), keyHint("o", "web"), keyHint("Esc", "chat")]
          : [keyHint("↑↓", "scroll"), keyHint("G", "bottom"), keyHint("i", "type"), keyHint("^K", "commands")];
    } else if (this.view === "inbox") {
      hints = this.inboxEditing
        ? [keyHint("Esc", "done"), keyHint("Tab", "next field")]
        : [keyHint("Tab", "next"), keyHint("↑↓", "choose"), keyHint("Enter", "confirm"), keyHint("[ ]", "card"), keyHint("o", "web"), keyHint("s", "snooze")];
    } else {
      hints = [keyHint("↑↓", "select"), keyHint("/", "filter"), keyHint("Enter", "decide"), keyHint("o", "web"), keyHint("^K", "commands")];
    }

    const left = `  ${hints.join("   ")}`;
    let right = "";
    if (this.toast) {
      const toneFg =
        this.toast.tone === "ok"
          ? PALETTE.statusOk
          : this.toast.tone === "warn"
            ? PALETTE.statusNeedsYou
            : this.toast.tone === "danger"
              ? PALETTE.statusError
              : PALETTE.textSecondary;
      right = `${toneFg}${this.toast.text}${RESET}  `;
    }
    return joinColumns(left, right, this.cols, PALETTE.bgFooter);
  }

  private renderChatBody(bodyHeight: number): string[] {
    const hasSidebar = this.showSidebar && this.cols >= 96;
    const sidebarW = hasSidebar ? Math.min(40, Math.max(30, Math.floor(this.cols * 0.28))) : 0;
    const mainW = this.cols - (hasSidebar ? sidebarW + 1 : 0);
    const composerH = 4;
    const transcriptH = Math.max(6, bodyHeight - composerH);

    const chatInnerW = Math.max(20, mainW - 6);
    const transcriptLines: string[] = [];

    for (const msg of this.messages) {
      if (msg.role === "system") continue;

      if (msg.role === "user") {
        transcriptLines.push(`${BOLD}${PALETTE.textPrimary}You${RESET}  ${PALETTE.textMuted}${formatClock(msg.ts)}${RESET}`);
        const userBody = wrapPlain(displayCardRefs(msg.text || ""), Math.max(12, chatInnerW - 2));
        for (const ul of userBody) {
          transcriptLines.push(`${PALETTE.borderStrong}▎${RESET} ${PALETTE.textPrimary}${ul}${RESET}`);
        }
        transcriptLines.push("");
        continue;
      }

      const metaParts = [
        msg.durationMs ? formatDuration(msg.durationMs) : "",
        formatClock(msg.ts),
      ].filter(Boolean);
      transcriptLines.push(`${BOLD}${PALETTE.textSecondary}First Mate${RESET}  ${PALETTE.textMuted}${metaParts.join("  ")}${RESET}`);

      if (msg.tools?.length) {
        const names = msg.tools.slice(0, 2).map((t) => cleanToolSummary(t.summary || t.name)).filter(Boolean).join(", ");
        const extra = msg.tools.length > 2 ? ` +${msg.tools.length - 2}` : "";
        transcriptLines.push(`${PALETTE.textMuted}${truncateAnsi(`${msg.tools.length} tool${msg.tools.length === 1 ? "" : "s"}  ${names}${extra}`, chatInnerW)}${RESET}`);
      }

      const rawText = msg.ui?.openui ?? msg.text ?? "";
      if (looksLikeOpenUi(rawText)) {
        const ev = evaluateOpenUiProgram(rawText, msg.ui?.uiState ?? {});
        const rendered = renderOpenUiToLines(ev, { width: chatInnerW, state: ev.declaredState, interactive: false, cardLookup: this.cardLookup });
        for (const rl of rendered.lines) transcriptLines.push(rl);
      } else {
        for (const ml of renderMarkdownBlock(displayCardRefs(rawText), chatInnerW, PALETTE.textPrimary)) {
          transcriptLines.push(ml);
        }
      }
      transcriptLines.push("");
    }

    if (this.stream.busy) {
      const spin = SPINNER_FRAMES[this.spinnerIdx]!;
      const elapsed = this.stream.startedAt ? `${((Date.now() - this.stream.startedAt) / 1000).toFixed(1)}s` : "";
      transcriptLines.push(`${PALETTE.accent}${spin}${RESET} ${BOLD}${PALETTE.textPrimary}First Mate${RESET}  ${PALETTE.textMuted}${elapsed}${RESET}`);
      if (this.stream.thinkingActive) {
        transcriptLines.push(`${PALETTE.textMuted}Thinking...${RESET}`);
      }
      for (const tool of this.stream.activeTools) {
        transcriptLines.push(`${PALETTE.textMuted}${spin} ${truncateAnsi(cleanToolSummary(tool.summary || tool.name), Math.max(10, chatInnerW - 4))}${RESET}`);
      }
      if (this.stream.partialText) {
        const cleaned = this.stream.partialText
          .replace(/^root\s*=\s*Col\(\[Markdown\("/u, "")
          .replace(/"\)\]\)$/u, "")
          .replaceAll("\\n", "\n")
          .replaceAll('\\"', '"');
        const rendered = renderMarkdownBlock(displayCardRefs(cleaned), chatInnerW, PALETTE.textPrimary);
        rendered.forEach((rl, idx) => {
          const tail = idx === rendered.length - 1 ? `${PALETTE.accent}▍${RESET}` : "";
          transcriptLines.push(`${rl}${tail}`);
        });
      }
      transcriptLines.push("");
    }

    const viewH = Math.max(1, transcriptH);
    const maxScroll = Math.max(0, transcriptLines.length - viewH);
    this.chatScrollOffset = Math.min(this.chatScrollOffset, maxScroll);
    const endIdx = Math.max(0, transcriptLines.length - this.chatScrollOffset);
    const startIdx = Math.max(0, endIdx - viewH);
    const visibleChat = transcriptLines.slice(startIdx, endIdx);

    const chatRows = Array.from({ length: transcriptH }, (_, idx) => {
      const content = visibleChat[idx] ?? "";
      return fillLine(`  ${content}`, mainW, PALETTE.bgCanvas);
    });

    const composerFocused = this.chatFocus === "composer";
    const ruleColor = composerFocused ? PALETTE.borderFocus : PALETTE.borderHairline;
    const composerBar = composerFocused ? `${PALETTE.accent}▎${RESET}` : `${PALETTE.borderStrong}│${RESET}`;
    const composerInnerW = Math.max(12, mainW - 6);
    const composerRows: string[] = [
      `${PALETTE.bgCanvas}${ruleColor}${"─".repeat(mainW)}${RESET}`,
    ];

    if (!this.composerText) {
      const cursor = composerFocused ? `${PALETTE.textPrimary}▍${RESET}` : "";
      const ph = `${DIM}${PALETTE.textMuted}Message First Mate...${RESET}`;
      composerRows.push(fillLine(`  ${composerBar} ${cursor}${ph}`, mainW, PALETTE.bgInput));
      composerRows.push(fillLine(`  ${composerBar}`, mainW, PALETTE.bgInput));
    } else {
      const wrapped = wrapPlain(this.composerText, composerInnerW);
      const shown = wrapped.slice(-2);
      for (let i = 0; i < 2; i++) {
        const line = shown[i] ?? "";
        const cursor = composerFocused && i === shown.length - 1 ? `${PALETTE.textPrimary}▍${RESET}` : "";
        composerRows.push(fillLine(`  ${composerBar} ${PALETTE.textPrimary}${line}${cursor}${RESET}`, mainW, PALETTE.bgInput));
      }
    }
    composerRows.push(fillLine("", mainW, PALETTE.bgInput));

    const leftPane = [...chatRows, ...composerRows.slice(0, composerH)];
    if (!hasSidebar) return leftPane;

    const sidebarPane = this.renderSidebar(sidebarW, bodyHeight);
    const divider = `${PALETTE.bgCanvas}${PALETTE.borderHairline}│${RESET}`;
    return leftPane.map((line, i) => `${line}${divider}${sidebarPane[i] ?? fillLine("", sidebarW, PALETTE.bgCanvas)}`);
  }

  private renderSidebar(width: number, height: number): string[] {
    const list = this.sidebarCards();
    this.sidebarIdx = Math.min(this.sidebarIdx, Math.max(0, list.length - 1));
    const focused = this.chatFocus === "sidebar";
    const lines: string[] = [""];

    const needs = this.inboxCards();
    const needsIds = new Set(needs.map((c) => c.id));
    const running = this.cards.filter((c) => c.state === "running" && !needsIds.has(c.id));
    const otherOpen = this.cards.filter((c) => c.state !== "done" && c.state !== "canceled" && c.state !== "running" && !needsIds.has(c.id));
    const recentDone = this.cards.filter((c) => c.state === "done").slice(0, 5);

    let globalIdx = 0;
    const pushSection = (heading: string, items: CardSnapshot[]) => {
      if (!items.length) return;
      if (lines.length > 1) lines.push("");
      lines.push(fillLine(`  ${PALETTE.textMuted}${heading}  ${items.length}${RESET}`, width, PALETTE.bgCanvas));
      for (const card of items) {
        const idx = globalIdx++;
        const selected = focused && idx === this.sidebarIdx;
        const st = cardStatusMeta(card);
        const glyph = card.state === "running" ? SPINNER_FRAMES[this.spinnerIdx]! : st.glyph;
        const bar = selected ? `${PALETTE.accent}▎${RESET}` : " ";
        const rowBg = selected ? PALETTE.bgSelected : PALETTE.bgCanvas;
        const metaRight = card.project ? `${PALETTE.textSubtle}${card.project}${RESET}  ` : "  ";
        const topLeft = `${bar} ${st.color}${glyph}${RESET} ${PALETTE.textMuted}${cardLabel(card.id)}${RESET}`;
        lines.push(joinColumns(topLeft, metaRight, width, rowBg));
        const titleColor = selected ? PALETTE.textPrimary : card.state === "done" ? PALETTE.textMuted : PALETTE.textSecondary;
        lines.push(fillLine(`${bar}   ${titleColor}${truncateAnsi(displayCardRefs(card.title), Math.max(8, width - 6))}${RESET}`, width, rowBg));
      }
    };

    pushSection("Needs you", needs);
    pushSection("Running", running);
    pushSection("Watching", otherOpen);
    pushSection("Recent", recentDone);

    if (lines.length <= 1) {
      lines.push(fillLine(`  ${PALETTE.textMuted}No open cards${RESET}`, width, PALETTE.bgCanvas));
    }

    return Array.from({ length: height }, (_, i) => lines[i] ?? fillLine("", width, PALETTE.bgCanvas));
  }

  private renderInboxBody(bodyHeight: number): string[] {
    const inbox = this.inboxCards();
    if (!inbox.length) {
      const empty = [
        "",
        "",
        `  ${PALETTE.statusOk}✓${RESET}  ${BOLD}${PALETTE.textPrimary}Inbox clear${RESET}`,
        `     ${PALETTE.textMuted}Press 1 to chat with First Mate or 3 for the board.${RESET}`,
      ];
      return Array.from({ length: bodyHeight }, (_, i) => fillLine(empty[i] ?? "", this.cols, PALETTE.bgCanvas));
    }

    this.inboxIdx = Math.min(this.inboxIdx, inbox.length - 1);
    const activeCard = inbox[this.inboxIdx]!;
    const showList = this.cols >= 100;
    const listW = showList ? Math.min(38, Math.max(28, Math.floor(this.cols * 0.27))) : 0;
    const cardW = this.cols - (showList ? listW + 1 : 0);

    const listRows: string[] = [];
    if (showList) {
      listRows.push(fillLine("", listW, PALETTE.bgCanvas));
      inbox.forEach((card, idx) => {
        const selected = idx === this.inboxIdx;
        const rowBg = selected ? PALETTE.bgSelected : PALETTE.bgCanvas;
        const bar = selected ? `${PALETTE.accent}▎${RESET}` : " ";
        const { evaluated } = this.getEvaluatedOpenUi(card);
        const rightMeta = evaluated.videoCount > 0
          ? `${PALETTE.textMuted}${evaluated.videoCount}v  ${relativeTime(card.updatedAt)}${RESET}  `
          : `${PALETTE.textMuted}${relativeTime(card.updatedAt)}${RESET}  `;
        const topLeft = `${bar} ${PALETTE.statusNeedsYou}●${RESET} ${PALETTE.textMuted}${cardLabel(card.id)}${RESET} ${PALETTE.textSubtle}${card.project ?? ""}${RESET}`;
        listRows.push(joinColumns(topLeft, rightMeta, listW, rowBg));
        const allTitleLines = wrapPlain(displayCardRefs(card.title), Math.max(10, listW - 6));
        const wrappedTitle = allTitleLines.length > 2
          ? [allTitleLines[0]!, truncateAnsi(`${allTitleLines[1]!} ${allTitleLines[2]!}`, Math.max(10, listW - 6))]
          : allTitleLines;
        for (const tl of wrappedTitle) {
          listRows.push(fillLine(`${bar}   ${selected ? `${BOLD}${PALETTE.textPrimary}` : PALETTE.textSecondary}${tl}${RESET}`, listW, rowBg));
        }
        listRows.push(fillLine("", listW, PALETTE.bgCanvas));
      });
    }

    const { evaluated, state } = this.getEvaluatedOpenUi(activeCard);
    const cardInnerW = Math.max(24, cardW - 6);

    const metaLeft = [
      `${PALETTE.textMuted}${cardLabel(activeCard.id)}${RESET}`,
      activeCard.project ? `${PALETTE.textMuted}${activeCard.project}${RESET}` : "",
      activeCard.prUrl ? oscLink(activeCard.prUrl, `${UNDERLINE}${PALETTE.accent}PR${RESET}`) : "",
    ].filter(Boolean).join("   ");
    const metaRight = `${PALETTE.textMuted}o  open in web${RESET}`;

    const rendered = renderOpenUiToLines(evaluated, {
      width: cardInnerW,
      state,
      focusedControlIndex: this.inboxControlIdx,
      editingControl: this.inboxEditing,
      interactive: this.inboxFocus === "card",
      cardLookup: this.cardLookup,
    });

    const contentLines: string[] = [
      "",
      joinColumns(metaLeft, metaRight, cardInnerW),
      "",
      ...rendered.lines,
      "",
    ];

    const viewH = Math.max(1, bodyHeight);
    const maxScroll = Math.max(0, contentLines.length - viewH);
    this.inboxScroll = Math.min(this.inboxScroll, maxScroll);
    const visible = contentLines.slice(this.inboxScroll, this.inboxScroll + viewH);

    const thumbSize = maxScroll === 0 ? viewH : Math.max(2, Math.round((viewH / contentLines.length) * viewH));
    const thumbPos = maxScroll === 0 ? 0 : Math.round((this.inboxScroll / maxScroll) * (viewH - thumbSize));

    const cardRows = Array.from({ length: bodyHeight }, (_, row) => {
      const content = padRight(`  ${visible[row] ?? ""}`, Math.max(1, cardW - 2), PALETTE.bgCanvas);
      const track = maxScroll === 0
        ? `${PALETTE.bgCanvas} ${RESET}`
        : row >= thumbPos && row < thumbPos + thumbSize
          ? `${PALETTE.bgCanvas}${PALETTE.borderFocus}│${RESET}`
          : `${PALETTE.bgCanvas}${PALETTE.borderHairline}│${RESET}`;
      return `${content}${track}${PALETTE.bgCanvas} ${RESET}`;
    });

    if (!showList) return cardRows;
    const divider = `${PALETTE.bgCanvas}${PALETTE.borderHairline}│${RESET}`;
    return Array.from({ length: bodyHeight }, (_, i) => {
      const l = listRows[i] ?? fillLine("", listW, PALETTE.bgCanvas);
      return `${l}${divider}${cardRows[i] ?? fillLine("", cardW, PALETTE.bgCanvas)}`;
    });
  }

  private renderBoardBody(bodyHeight: number): string[] {
    const list = this.boardCards();
    this.boardIdx = Math.min(this.boardIdx, Math.max(0, list.length - 1));
    const leftW = Math.min(52, Math.max(36, Math.floor(this.cols * 0.41)));
    const rightW = this.cols - leftW - 1;

    const leftRows: string[] = [];
    if (this.boardFiltering || this.boardFilter) {
      const cursor = this.boardFiltering ? `${PALETTE.textPrimary}▍${RESET}` : "";
      leftRows.push(fillLine(`  ${PALETTE.textMuted}/${RESET} ${PALETTE.textPrimary}${this.boardFilter}${cursor}${RESET}`, leftW, PALETTE.bgInput));
      leftRows.push(`${PALETTE.bgCanvas}${PALETTE.borderHairline}${"─".repeat(leftW)}${RESET}`);
    } else {
      leftRows.push(fillLine("", leftW, PALETTE.bgCanvas));
    }

    const availRows = Math.max(2, bodyHeight - leftRows.length);
    const itemsPerView = Math.max(1, Math.floor(availRows / 3));
    const listStart = Math.max(0, Math.min(this.boardIdx - Math.floor(itemsPerView / 2), Math.max(0, list.length - itemsPerView)));
    const shown = list.slice(listStart, listStart + itemsPerView);

    shown.forEach((card, offset) => {
      const idx = listStart + offset;
      const selected = idx === this.boardIdx;
      const st = cardStatusMeta(card);
      const rowBg = selected ? PALETTE.bgSelected : PALETTE.bgCanvas;
      const bar = selected ? `${PALETTE.accent}▎${RESET}` : " ";
      const glyph = card.state === "running" ? SPINNER_FRAMES[this.spinnerIdx]! : st.glyph;
      const left = `${bar} ${st.color}${glyph}${RESET} ${PALETTE.textMuted}${cardLabel(card.id)}${RESET}  ${PALETTE.textSubtle}${card.project ?? ""}${card.host ? `  ${card.host}` : ""}${RESET}`;
      const right = `${st.color}${st.text}${RESET}  `;
      leftRows.push(joinColumns(left, right, leftW, rowBg));
      const titleColor = selected ? `${BOLD}${PALETTE.textPrimary}` : card.state === "done" ? PALETTE.textMuted : PALETTE.textSecondary;
      leftRows.push(fillLine(`${bar}   ${titleColor}${truncateAnsi(displayCardRefs(card.title), Math.max(10, leftW - 6))}${RESET}`, leftW, rowBg));
      leftRows.push(fillLine("", leftW, PALETTE.bgCanvas));
    });

    const selected = list[this.boardIdx];
    const rightInnerW = Math.max(16, rightW - 6);
    const detailLines: string[] = [""];

    if (selected) {
      const st = cardStatusMeta(selected);
      const cached = this.detailCache.get(selected.id);
      const fullCard = cached?.detail.card;
      const metaLeft = [
        `${PALETTE.textMuted}${cardLabel(selected.id)}${RESET}`,
        `${st.color}${st.text}${RESET}`,
        selected.project ? `${PALETTE.textMuted}${selected.project}${RESET}` : "",
        selected.host ? `${PALETTE.textMuted}${selected.host}${RESET}` : "",
        selected.prUrl ? oscLink(selected.prUrl, `${UNDERLINE}${PALETTE.accent}PR${RESET}`) : "",
      ].filter(Boolean).join("   ");
      const metaRight = isDecisionCard(selected)
        ? `${PALETTE.textMuted}Enter decide   o web${RESET}`
        : `${PALETTE.textMuted}o  open in web${RESET}`;

      detailLines.push(joinColumns(metaLeft, metaRight, rightInnerW));
      detailLines.push("");
      for (const tl of wrapPlain(displayCardRefs(selected.title), rightInnerW)) {
        detailLines.push(`${BOLD}${PALETTE.textPrimary}${tl}${RESET}`);
      }
      if (fullCard?.branchName) {
        detailLines.push(`${PALETTE.textMuted}${fullCard.branchName}   ${relativeTime(fullCard.updatedAt)}${RESET}`);
      }
      detailLines.push("");

      const bodyText = fullCard?.body ?? ("body" in selected ? selected.body : selected.preview ?? "");
      if (bodyText) {
        detailLines.push(...renderMarkdownBlock(displayCardRefs(bodyText.slice(0, 1200)), rightInnerW, PALETTE.textSecondary));
      }

      if (cached?.detail.entries.length) {
        const meaningful = cached.detail.entries.filter((e) => !e.by.startsWith("system:"));
        const toShow = meaningful.length ? meaningful.slice(-5) : cached.detail.entries.slice(-3);
        detailLines.push("", `${PALETTE.textMuted}Activity${RESET}`);
        for (const entry of toShow) {
          detailLines.push(`${PALETTE.textSecondary}${entry.by}${RESET}  ${PALETTE.textMuted}${entry.kind}  ${relativeTime(entry.createdAt)}${RESET}`);
          for (const el of renderMarkdownBlock(displayCardRefs(truncateWords(entry.text, 280)), Math.max(10, rightInnerW - 2), PALETTE.textMuted)) {
            detailLines.push(`  ${el}`);
          }
          detailLines.push("");
        }
      } else if (this.loadingDetailId === selected.id) {
        detailLines.push("", `${PALETTE.textMuted}${SPINNER_FRAMES[this.spinnerIdx]} Loading...${RESET}`);
      }

      if (cached?.diff?.stat) {
        detailLines.push(`${PALETTE.textMuted}Diff${RESET}`);
        for (const dl of cached.diff.stat.split("\n").slice(0, 10)) {
          detailLines.push(`  ${PALETTE.textSecondary}${truncateAnsi(dl, rightInnerW - 2)}${RESET}`);
        }
      }
    }

    const detailViewH = Math.max(1, bodyHeight);
    const maxDetailScroll = Math.max(0, detailLines.length - detailViewH);
    this.boardScroll = Math.min(this.boardScroll, maxDetailScroll);
    const visibleDetail = detailLines.slice(this.boardScroll, this.boardScroll + detailViewH);

    const divider = `${PALETTE.bgCanvas}${PALETTE.borderHairline}│${RESET}`;
    return Array.from({ length: bodyHeight }, (_, i) => {
      const l = leftRows[i] ?? fillLine("", leftW, PALETTE.bgCanvas);
      const r = fillLine(`  ${visibleDetail[i] ?? ""}`, rightW, PALETTE.bgCanvas);
      return `${l}${divider}${r}`;
    });
  }

  private renderOverlay(baseLines: string[]): string[] {
    if (!this.overlay) return baseLines;
    let modalW = Math.min(64, this.cols - 6);
    let modalLines: string[] = [];
    let modalTitle = "";

    if (this.overlay === "palette") {
      modalTitle = `${BOLD}${PALETTE.textPrimary}Commands${RESET}`;
      const items = this.paletteItems();
      this.paletteIdx = Math.min(this.paletteIdx, Math.max(0, items.length - 1));
      const innerW = modalW - 2;
      modalLines.push(fillLine(`  ${PALETTE.textPrimary}${this.paletteQuery}${PALETTE.accent}▍${RESET}`, innerW, PALETTE.bgInput));
      modalLines.push(`${PALETTE.borderHairline}${"─".repeat(innerW)}${RESET}`);
      items.forEach((item, idx) => {
        const sel = idx === this.paletteIdx;
        const rowBg = sel ? PALETTE.bgSelected : PALETTE.bgSurface;
        const bar = sel ? `${PALETTE.accent}▎${RESET}` : " ";
        const left = `${bar} ${sel ? `${BOLD}${PALETTE.textPrimary}` : PALETTE.textSecondary}${item.label}${RESET}`;
        const right = `${PALETTE.textMuted}${item.hint}  ${RESET}`;
        modalLines.push(joinColumns(left, right, innerW, rowBg));
      });
      if (!items.length) modalLines.push(`  ${PALETTE.textMuted}No matches${RESET}`);
    } else if (this.overlay === "snooze") {
      modalW = Math.min(42, this.cols - 6);
      const card = this.inboxCards()[this.inboxIdx];
      modalTitle = `${BOLD}${PALETTE.textPrimary}Snooze ${card ? cardLabel(card.id) : ""}${RESET}`;
      const innerW = modalW - 2;
      modalLines.push(`  ${PALETTE.textMuted}Keeps card held, wakes no agent${RESET}`, "");
      SNOOZE_PRESETS.forEach((preset, idx) => {
        const sel = idx === this.snoozeIdx;
        const rowBg = sel ? PALETTE.bgSelected : PALETTE.bgSurface;
        const bar = sel ? `${PALETTE.statusNeedsYou}▎${RESET}` : " ";
        modalLines.push(fillLine(`${bar} ${sel ? `${BOLD}${PALETTE.textPrimary}` : PALETTE.textSecondary}${preset.label}${RESET}`, innerW, rowBg));
      });
    } else if (this.overlay === "help") {
      modalW = Math.min(64, this.cols - 6);
      modalTitle = `${BOLD}${PALETTE.textPrimary}Shortcuts${RESET}`;
      const shortcuts: Array<[string, string]> = [
        ["1  2  3", "Switch Chat, Inbox, Board"],
        ["Ctrl+K", "Command palette"],
        ["Ctrl+B", "Toggle board sidebar"],
        ["Tab", "Move focus or next form field"],
        ["↑  ↓", "Move selection or radio option"],
        ["Enter", "Send, edit field, or submit"],
        ["[  ]", "Previous or next Inbox card"],
        ["o", "Open current card in Web UI"],
        ["s", "Snooze Inbox card"],
        ["PgUp / PgDn", "Scroll active pane"],
        ["Ctrl+R", "Refresh from server"],
        ["Ctrl+Q", "Quit"],
      ];
      for (const [k, desc] of shortcuts) {
        modalLines.push(`  ${padRight(`${PALETTE.textPrimary}${k}${RESET}`, 16)} ${PALETTE.textSecondary}${desc}${RESET}`);
      }
    }

    const modalH = Math.min(this.rows - 4, modalLines.length + 2);
    const box = drawModalBox({
      width: modalW,
      height: modalH,
      title: modalTitle,
      rightTitle: `${PALETTE.textMuted}Esc${RESET}`,
      lines: modalLines.slice(0, modalH - 2),
      fillBg: PALETTE.bgSurface,
    });

    const out = [...baseLines];
    const startRow = Math.max(2, Math.floor((this.rows - modalH) / 2));
    const startCol = Math.max(0, Math.floor((this.cols - modalW) / 2));
    const endCol = startCol + modalW;
    for (let i = 0; i < box.length && startRow + i < out.length - 2; i++) {
      const base = out[startRow + i] ?? "";
      const leftBg = `${DIM}${sliceAnsiCols(base, 0, startCol)}${RESET}`;
      const rightBg = `${DIM}${sliceAnsiCols(base, endCol, this.cols)}${RESET}`;
      out[startRow + i] = `${leftBg}${box[i]!}${rightBg}`;
    }
    return out;
  }

  render(): void {
    const bodyHeight = Math.max(6, this.rows - 4);
    const top = this.renderTopBar();
    const rule = this.renderHairline();
    const body =
      this.view === "chat"
        ? this.renderChatBody(bodyHeight)
        : this.view === "inbox"
          ? this.renderInboxBody(bodyHeight)
          : this.renderBoardBody(bodyHeight);
    const footer = this.renderFooter();
    const frame = this.renderOverlay([top, rule, ...body.slice(0, bodyHeight), rule, footer]);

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
