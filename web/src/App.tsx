import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useCaptainPresence } from "../../src/ui/useCaptainPresence.ts";
import { Menu, Search } from "lucide-react";
import { api, HttpError } from "./api.ts";
import { useMobileDrawer } from "./useMobileDrawer.ts";
import { DeferringCards } from "./deferralLock.ts";
import type { BootstrapPayload, Card, ChatMessage, DecisionCard, DiagnosticsCheck, DiagnosticsReport, FleetPulse, Initiative, LiveBusEvent, LiveStreamState, SessionFork } from "./types.ts";
import { DesktopSidebar, Sidebar, type NavView } from "./components/Sidebar.tsx";
import { ProjectView } from "./components/WorkspaceViews.tsx";
import { useNavigationPrefs } from "./components/MateTree.tsx";
import { ChatView } from "./components/ChatView.tsx";
import { ForkSessionDialog, ForkView } from "./components/ForkView.tsx";
import { InboxView } from "./components/InboxView.tsx";
import { RoutinesView } from "./components/RoutinesView.tsx";
import { CardDetailView } from "./components/CardDetailView.tsx";
import { publishStream, retireStream } from "./liveStream.ts";
import { CommandPalette } from "./components/CommandPalette.tsx";
import { errorMessage, FleetMark, SidebarToggleContext, useSidebarToggle } from "./components/ui.tsx";

const BrowserView = lazy(() => import("./components/BrowserView.tsx"));
const SettingsView = lazy(() => import("./components/SettingsView.tsx").then((m) => ({ default: m.SettingsView })));
const upsert = <T extends { id: string; updatedAt: number }>(rows: T[], changed: T) =>
  [...rows.filter((r) => r.id !== changed.id), changed].sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? 1 : -1));

type ChatTranscript = { messages: ChatMessage[] };
type ChatRequest = { updates: Array<{ message: ChatMessage; seq: number }>; streamSeq?: number };
const applyChatMessage = (rows: ChatMessage[], msg: ChatMessage) => {
  const idx = rows.findIndex((r) => r.id === msg.id);
  return idx < 0 ? [...rows, msg] : msg.ts > rows[idx]!.ts ? [...rows.slice(0, idx), ...rows.slice(idx + 1), msg] : rows.map((r) => r.id === msg.id ? msg : r);
};

type BoardData = BootstrapPayload & { routinesClockOffset: number };

function patchBoard(data: BoardData, event: LiveBusEvent & { pulse?: FleetPulse }): BoardData {
  const init = event.data.initiative as Initiative | undefined;
  if (event.type === "initiative.updated" && init) return { ...data, initiatives: upsert(data.initiatives, init) };
  const fork = event.data.fork as SessionFork | undefined;
  if ((event.type === "fork.created" || event.type === "fork.updated") && fork) return { ...data, forks: upsert(data.forks, fork) };
  const card = event.data.card as Card | undefined;
  if (!card || data.cards.some((c) => c.id === card.id && c.updatedAt > card.updatedAt)) return data;
  return { ...data, cards: upsert(data.cards, card), pulse: event.pulse ?? data.pulse, inboxNow: Math.max(data.inboxNow, event.ts) };
}

function linkedView(): NavView | undefined {
  if (location.hash === "#browser") return { kind: "browser" };
  const id = /^#card\/(c-[a-z0-9-]+|\d+)$/iu.exec(location.hash)?.[1];
  if (id) return { kind: "card", cardId: /^\d+$/u.test(id) ? `c-${id}` : id };
}

export function App() {
  const [data, setData] = useState<BoardData | null>(null), [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<NavView>(() => linkedView() ?? { kind: "chat", mateId: "firstmate" });
  const [theme, setTheme] = useState<"dark" | "light">(() => (localStorage.getItem("fleet-theme") === "light" ? "light" : "dark"));
  const presence = useCaptainPresence(), { input, sync } = presence;
  useEffect(() => {
    const onInput = (event: Event) => {
      if (!event.isTrusted || document.hidden) return;
      if (event.target instanceof Element && event.target.closest("[data-afk-action]") && (event.type === "pointerdown" || (event instanceof KeyboardEvent && ["Enter", " "].includes(event.key)))) return;
      input();
    };
    const events = ["keydown", "pointerdown", "wheel", "beforeinput", "paste"];
    for (const event of events) window.addEventListener(event, onInput, { capture: true, passive: true });
    return () => { for (const event of events) window.removeEventListener(event, onInput, true); };
  }, [input]);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [forkDialogOpen, setForkDialogOpen] = useState(false);
  const sidebarToggle = useSidebarToggle(theme);
  const { toggle: toggleSidebar } = sidebarToggle;
  const mobile = useMobileDrawer(), { close: closeMobileNav, closeImmediately: closeMobileNavImmediately } = mobile;
  const openPalette = useCallback(() => {
    closeMobileNavImmediately();
    setPaletteOpen(true);
  }, [closeMobileNavImmediately]);

  const navigationPrefs = useNavigationPrefs(), [chatHistory, setChatHistory] = useState<Record<string, ChatTranscript>>({});
  const oldest = useRef<Record<string, string>>({}), [hasEarlier, setHasEarlier] = useState<Record<string, boolean>>({});
  const activeView = useRef(view); activeView.current = view;
  const patches = useRef<LiveBusEvent[] | null>(null), [refreshTick, setRefreshTick] = useState(0), [boardUpdatedAt, setBoardUpdatedAt] = useState(Date.now), [boardRefreshFailed, setBoardRefreshFailed] = useState(false), [charterRevision, setCharterRevision] = useState(0);

  const [diagnostics, setDiagnostics] = useState<DiagnosticsReport>();
  const [diagnosticsCheck, setDiagnosticsCheck] = useState<DiagnosticsCheck>("checking");
  const checkRequest = useRef<{ probe: boolean } | null>(null);
  const checkDiagnostics = useCallback(async (probe = false) => {
    if (!probe && checkRequest.current?.probe) return;
    const request = checkRequest.current = { probe };
    setDiagnosticsCheck("checking");
    try {
      const result = await api.diagnostics(probe);
      if (request === checkRequest.current) { setDiagnostics(result.diagnostics); setDiagnosticsCheck("current"); }
    } catch { if (request === checkRequest.current) setDiagnosticsCheck("failed"); }
    finally { if (request === checkRequest.current) checkRequest.current = null; }
  }, []);

  const snapshotRequest = useRef(0);
  const refreshBootstrap = useCallback(async () => {
    const reqId = ++snapshotRequest.current; patches.current = [];
    try {
      const board = api.bootstrap();
      void checkDiagnostics();
      const b = await board;
      if (reqId !== snapshotRequest.current) return;
      sync(b.presence);
      const snapshot = { ...b, routinesClockOffset: b.inboxNow - performance.now() };
      setData((patches.current ?? []).reduce(patchBoard, snapshot)); patches.current = null; setError(null); setRefreshTick((t) => t + 1); setBoardUpdatedAt(Date.now()); setBoardRefreshFailed(false);
    } catch (err) { if (reqId === snapshotRequest.current) { patches.current = null; setBoardRefreshFailed(true); setError(errorMessage(err)); } }
  }, [checkDiagnostics, sync]);

  const chatRequests = useRef<Record<string, ChatRequest>>({}), appliedSeq = useRef<Record<string, number>>({}), generation = useRef(0), streamBaseline = useRef<Record<string, boolean>>({}), fallbackOrder = useRef<Record<string, number>>({}), snapshotGen = useRef<Record<string, number>>({}), requestCount = useRef(0);
  const loadMateChat = useCallback(async (mateId: string): Promise<boolean> => {
    const request: ChatRequest = { updates: [] }, gen = generation.current, order = ++requestCount.current;
    chatRequests.current[mateId] = request;
    try {
      let retried = false, res;
      for (;;) {
        const from = oldest.current[mateId];
        try { res = mateId.startsWith("fork:") ? await api.getFork(mateId.slice(5), from ? { from } : {}) : await api.getChat(mateId, from ? { from } : {}); }
        catch (error) {
          if (retried || (error instanceof HttpError && error.status < 500) || gen !== generation.current || request !== chatRequests.current[mateId]) throw error;
          retried = true;
          continue;
        }
        if (gen === generation.current && request !== chatRequests.current[mateId]) return false;
        if (from === oldest.current[mateId]) break;
      }
      if (gen !== generation.current) {
        if (snapshotGen.current[mateId] !== undefined) return false;
        if (!oldest.current[mateId]) {
          if (res.messages[0]) oldest.current[mateId] = res.messages[0].id;
          setHasEarlier((p) => p[mateId] === undefined ? { ...p, [mateId]: res.hasEarlier } : p);
        }
        setChatHistory((p) => {
          const current = p[mateId], known = new Set(current?.messages.map((m) => m.id));
          const messages = [...(current?.messages ?? []), ...res.messages.filter((m) => !known.has(m.id))].sort((a, b) => a.ts - b.ts);
          return { ...p, [mateId]: { messages } };
        });
        if (res.stream && !streamBaseline.current[mateId] && order > (fallbackOrder.current[mateId] ?? 0)) { fallbackOrder.current[mateId] = order; publishStream(res.stream, res.serverTime); }
        return false;
      }
      const messages = request.updates.reduce((rows, update) => update.seq > res.seq ? applyChatMessage(rows, update.message) : rows, res.messages);
      if (messages[0]) oldest.current[mateId] = messages[0].id; else delete oldest.current[mateId];
      setHasEarlier((p) => ({ ...p, [mateId]: res.hasEarlier }));
      setChatHistory((p) => ({ ...p, [mateId]: { messages } }));
      appliedSeq.current[mateId] = Math.max(appliedSeq.current[mateId] ?? 0, res.seq);
      snapshotGen.current[mateId] = gen;
      if (res.stream && (request.streamSeq ?? 0) <= res.seq) { publishStream(res.stream, res.serverTime); streamBaseline.current[mateId] = true; }
      return true;
    } catch { return false; } finally {
      if (request === chatRequests.current[mateId]) delete chatRequests.current[mateId];
    }
  }, []);

  useLayoutEffect(() => { document.documentElement.classList.toggle("dark", theme === "dark"); localStorage.setItem("fleet-theme", theme); }, [theme]);
  useEffect(() => { void refreshBootstrap(); }, [refreshBootstrap]);
  const loadEarlier = useCallback(async (mateId: string) => {
    const before = oldest.current[mateId], gen = generation.current; if (!before) return;
    const res = mateId.startsWith("fork:") ? await api.getFork(mateId.slice(5), { before }) : await api.getChat(mateId, { before });
    if (gen !== generation.current || before !== oldest.current[mateId]) throw new Error("History changed while loading earlier messages.");
    if (res.reset) { if (!await loadMateChat(mateId)) throw new Error("History changed while loading earlier messages."); return; }
    if (res.messages[0]) oldest.current[mateId] = res.messages[0].id;
    setHasEarlier((p) => ({ ...p, [mateId]: res.hasEarlier }));
    setChatHistory((p) => ({ ...p, [mateId]: { messages: [...res.messages.filter((m) => !p[mateId]?.messages.some((row) => row.id === m.id)), ...(p[mateId]?.messages ?? [])] } }));
  }, [loadMateChat]);
  useEffect(() => {
    const chatKey = view.kind === "chat" ? view.mateId : view.kind === "fork" ? `fork:${view.forkId}` : null;
    if (!chatKey) return;
    if (generation.current) { void loadMateChat(chatKey); return; }
    const fallback = window.setTimeout(() => {
      if (!generation.current && !chatRequests.current[chatKey] && snapshotGen.current[chatKey] === undefined) void loadMateChat(chatKey);
    }, 500);
    return () => window.clearTimeout(fallback);
  }, [view, loadMateChat]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return;
      const k = e.key.toLowerCase();
      if (k === "k") {
        e.preventDefault();
        if (paletteOpen) setPaletteOpen(false);
        else openPalette();
      } else if (k === "b" || k === "\\") { e.preventDefault(); toggleSidebar(); }
    };
    window.addEventListener("keydown", onKey); return () => window.removeEventListener("keydown", onKey);
  }, [openPalette, paletteOpen, toggleSidebar]);

  useEffect(() => {
    const es = new EventSource("/api/events");
    let timer: number | undefined, pending = false, fetching = false, closed = false, opened = false;
    const schedule = () => {
      pending = true;
      if (closed || fetching || timer !== undefined) return;
      timer = window.setTimeout(async () => { timer = undefined; pending = false; fetching = true; await refreshBootstrap(); fetching = false; if (pending) schedule(); }, 120);
    };
    const onMsg = (evt: MessageEvent<string>) => {
      try {
        const parsed = JSON.parse(evt.data) as LiveBusEvent;
        if (parsed.type === "presence.changed") { sync(parsed.data.presence as BootstrapPayload["presence"]); return; }
        if (parsed.type === "chat.stream") {
          const s = parsed.data["stream"] as LiveStreamState | undefined;
          if (s && parsed.seq > (appliedSeq.current[s.mateId] ?? 0)) {
            const request = chatRequests.current[s.mateId];
            if (request) request.streamSeq = parsed.seq;
            streamBaseline.current[s.mateId] = true;
            publishStream(s, parsed.ts);
          }
          return;
        }
        if (parsed.type === "chat.message") {
          const msg = parsed.data["message"] as ChatMessage;
          if (parsed.seq <= (appliedSeq.current[msg.mateId] ?? 0)) return;
          chatRequests.current[msg.mateId]?.updates.push({ message: msg, seq: parsed.seq });
          setChatHistory((prev) => {
            const t = prev[msg.mateId], messages = applyChatMessage(t?.messages ?? [], msg);
            return { ...prev, [msg.mateId]: { messages } };
          });
          return;
        }
        if (parsed.type === "chat.ui_state") { void loadMateChat(String(parsed.data["mateId"] ?? "firstmate")); return; }
        if (parsed.data["card"] || parsed.data["fork"] || parsed.type === "initiative.updated") {
          patches.current?.push(parsed); setData((prev) => prev && patchBoard(prev, parsed)); setBoardUpdatedAt(Date.now());
          if (activeView.current.kind === "card") setRefreshTick((t) => t + 1);
          return;
        }
        if (parsed.type === "worker.log") { if (activeView.current.kind === "card" && activeView.current.cardId === parsed.data.cardId) setRefreshTick((t) => t + 1); return; }
        if (parsed.type === "config.updated") {
          if (parsed.data["kind"] === "charter") setCharterRevision((v) => v + 1);
          else { checkRequest.current = null; setDiagnosticsCheck("checking"); }
        }
        schedule();
      } catch {}
    };
    es.onopen = () => {
      generation.current++; appliedSeq.current = {}; streamBaseline.current = {}; fallbackOrder.current = {};
      if (opened) schedule();
      if (activeView.current.kind === "chat") void loadMateChat(activeView.current.mateId);
      else if (activeView.current.kind === "fork") void loadMateChat(`fork:${activeView.current.forkId}`);
      opened = true;
    };
    es.addEventListener("fleet", onMsg as EventListener);
    es.onmessage = onMsg;
    const resync = window.setInterval(schedule, 60_000);
    return () => { window.clearInterval(resync); closed = true; window.clearTimeout(timer); es.close(); };
  }, [refreshBootstrap, loadMateChat, sync]);

  const handleSendChat = async (mateId: string, text: string, attachments?: string[], clientId?: string): Promise<void> => {
    try {
      const sent = (mateId.startsWith("fork:")
        ? await api.sendForkMessage(mateId.slice(5), text, "steer", attachments, clientId)
        : await api.sendChat(mateId, text, "steer", attachments, clientId))?.message;
      if (sent) {
        setChatHistory((prev) => {
          const t = prev[mateId];
          return t?.messages.some((row) => row.id === sent.id) ? prev : { ...prev, [mateId]: { messages: applyChatMessage(t?.messages ?? [], sent) } };
        });
        if (sent.role !== "user" && clientId) retireStream(mateId, clientId);
      }
    } finally { void loadMateChat(mateId); void refreshBootstrap(); }
  };
  const selectView = useCallback((next: NavView) => {
    const hash = next.kind === "browser" ? "#browser" : next.kind === "card" ? `#card/${encodeURIComponent(next.cardId)}` : "";
    if (hash || linkedView()) history.replaceState(null, "", hash || location.pathname + location.search);
    setView(next); closeMobileNav();
  }, [closeMobileNav]);
  useEffect(() => {
    const onHash = () => {
      const next = linkedView();
      if (next) selectView(next);
      else if (activeView.current.kind === "browser" || activeView.current.kind === "card") selectView({ kind: "chat", mateId: "firstmate" });
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, [selectView]);
  const returnHome = useCallback(() => {
    const current = activeView.current;
    if (current.kind !== "chat") selectView({ kind: "chat", mateId: "firstmate" });
  }, [selectView]);
  const deferringRef = useRef(new Set<string>()), [deferring, setDeferring] = useState<ReadonlySet<string>>(new Set());
  const lockDeferral = async (cardId: string, send: () => Promise<unknown>) => {
    if (deferringRef.current.has(cardId)) throw new Error("A deferral for this card is still in flight.");
    deferringRef.current.add(cardId); setDeferring(new Set(deferringRef.current));
    try { await send(); void refreshBootstrap(); } finally { deferringRef.current.delete(cardId); setDeferring(new Set(deferringRef.current)); }
  };
  const handleSnoozeCard = (cardId: string, durationMs: number | null, reason: string) => lockDeferral(cardId, () => api.snoozeCard(cardId, { snoozeUntil: durationMs === null ? null : Date.now() + durationMs, reason }));
  const handleUnsnoozeCard = (cardId: string) => lockDeferral(cardId, () => api.unsnoozeCard(cardId));
  const handleCardUiState = async (cardId: string, patch: Record<string, unknown>, promptId?: string) => { return (await api.patchCardUiState(cardId, patch, promptId).catch((error) => { void refreshBootstrap(); throw error; })).card; };
  const activeMateId = "firstmate";
  const openCard = useCallback((cardId: string) => selectView({ kind: "card", cardId }), [selectView]);
  const patchChatUi = useCallback(async (messageId: string, patch: Record<string, unknown>) => { await api.patchChatUiState(activeMateId, messageId, patch); }, [activeMateId]);

  if (error && !data) return <div className="h-screen flex items-center justify-center bg-[var(--bg-canvas)] text-[13px] text-[var(--danger)]">Failed to connect to Fleet: {error}</div>;
  if (!data) return <div className="h-screen flex items-center justify-center bg-[var(--bg-canvas)] text-[12.5px] text-[var(--text-muted)]">Connecting to Fleet...</div>;

  const changeTheme = (next: typeof theme) => {
    if (theme === next) return;
    if (!document.startViewTransition || matchMedia("(prefers-reduced-motion: reduce)").matches) setTheme(next);
    else void document.startViewTransition(() => flushSync(() => setTheme(next))).ready.catch(() => {});
  };
  const toggleTheme = () => changeTheme(theme === "dark" ? "light" : "dark");
  const held = data.cards.filter((c): c is DecisionCard => "body" in c && c.state === "held" && c.holder === "captain");
  const inbox = held.filter((c) => !c.snoozeUntil || c.snoozeUntil <= data.inboxNow), snoozed = held.filter((c) => c.snoozeUntil && c.snoozeUntil > data.inboxNow);
  const afkPill = presence.afk && <button type="button" data-afk-action aria-label="AFK mode: I'm back" title="AFK mode · I'm back" onClick={() => void presence.change({ action: "back" })} className="fleet-press cursor-pointer rounded-full bg-[var(--bg-active)] px-2 py-0.5 text-[11px] font-medium tracking-wide text-[var(--text-secondary)] hover:text-[var(--text-primary)]">AFK</button>;
  const sharedSidebarProps = {
    afkPill,
    view, onSelect: selectView, pulse: data.pulse, cards: data.cards, forks: data.forks ?? [],
    repos: data.config.repos, hosts: data.config.hosts, navigationPrefs, diagnostics, diagnosticsStale: diagnosticsCheck !== "current", theme,
    onToggleTheme: toggleTheme,
  };
  const activeFork = view.kind === "fork" ? (data.forks ?? []).find((f) => f.id === view.forkId) : undefined;

  return (
      <DeferringCards.Provider value={deferring}>
      <SidebarToggleContext.Provider value={sidebarToggle.context}>
        <div data-ready className="h-dvh w-full overflow-hidden flex flex-col md:flex-row bg-[var(--bg-chrome)] text-[var(--text-primary)]">
          <div className="md:hidden h-14 shrink-0 px-4 border-b border-[var(--border-hairline)] bg-[var(--bg-sidebar)] flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <button ref={mobile.trigger} type="button" onClick={mobile.open} aria-label="Open navigation" aria-haspopup="dialog" aria-expanded={mobile.modal} className="inline-grid size-[44px] place-items-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"><Menu className="h-5 w-5" /></button>
              <FleetMark theme={theme} />
              <span className="text-[15px] font-semibold tracking-tight [text-box-trim:trim-both] [text-box-edge:cap_alphabetic]">Fleet</span>
            </div>
            <div className="flex items-center gap-2">
              {afkPill}
              {data.pulse.needsYou > 0 && <button type="button" onClick={() => selectView({ kind: "inbox" })} className="rounded-full bg-[var(--warn-soft)] px-2.5 py-0.5 text-[12px] font-medium text-[var(--warn)] cursor-pointer">{data.pulse.needsYou} inbox</button>}
              <button type="button" onClick={openPalette} aria-label="Open command palette" aria-haspopup="dialog" className="inline-grid size-[44px] place-items-center rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"><Search className="h-5 w-5" /></button>
            </div>
          </div>
          {sidebarToggle.collapsed && presence.afk && <div className="hidden md:block fixed bottom-4 left-4 z-10">{afkPill}</div>}
          {presence.error && <div role="alert" className="fixed top-4 left-1/2 -translate-x-1/2 z-50 rounded-xl bg-[var(--danger-soft)] text-[var(--danger)] px-4 py-2 text-sm">Could not change AFK mode. Try again.</div>}
          <DesktopSidebar {...sharedSidebarProps} collapsed={sidebarToggle.collapsed} onOpenPalette={openPalette} onCollapse={sidebarToggle.toggle} />
          {mobile.state !== "closed" && (
            <dialog ref={mobile.dialog} data-state={mobile.state} inert={!mobile.modal} aria-hidden={mobile.modal ? undefined : true} aria-label="Navigation" onCancel={(e) => { e.preventDefault(); closeMobileNav(); }} onClick={(e) => { if (e.target === e.currentTarget) closeMobileNav(); }} className="fleet-mobile-drawer fixed inset-0 m-0 h-dvh w-full max-h-none max-w-none overflow-hidden bg-transparent text-[var(--text-primary)] backdrop:bg-transparent">
              <Sidebar {...sharedSidebarProps} onCollapse={closeMobileNav} mobile onOpenPalette={openPalette} />
            </dialog>
          )}
          <main className={`flex-1 min-w-0 min-h-0 h-full overflow-hidden md:py-1.5 md:pr-1.5 ${sidebarToggle.collapsed ? "md:pl-1.5" : ""}`}>
            <div className="h-full w-full overflow-hidden bg-[var(--bg-canvas)] md:rounded-2xl md:border md:border-[var(--border-hairline)]">
              {view.kind === "chat" && <ChatView key={`chat-${activeMateId}`} mateId={activeMateId} mateName="First Mate" messages={chatHistory[activeMateId]?.messages ?? []} hasEarlier={hasEarlier[activeMateId]} onEarlier={loadEarlier} cards={data.cards} diagnostics={diagnostics} diagnosticsStale={diagnosticsCheck !== "current"} projectCount={data.config.repos.length} machineCount={data.config.hosts.length} onSend={(text, attachments, clientId) => handleSendChat(activeMateId, text, attachments, clientId)} onChatUiState={patchChatUi} onCardRefresh={async () => { await Promise.all([refreshBootstrap(), loadMateChat(activeMateId)]); }} onSnoozeCard={handleSnoozeCard} onUnsnoozeCard={handleUnsnoozeCard} onCardUiState={handleCardUiState} onOpenCard={openCard} onFork={() => setForkDialogOpen(true)} onOpenSettings={(tab) => selectView({ kind: "settings", tab: tab ?? "general" })} />}
              {view.kind === "fork" && activeFork && (
                <ForkView
                  key={`fork-${activeFork.id}`}
                  fork={activeFork}
                  repos={data.config.repos}
                  messages={chatHistory[`fork:${activeFork.id}`]?.messages ?? []}
                  hasEarlier={hasEarlier[`fork:${activeFork.id}`]}
                  onEarlier={() => loadEarlier(`fork:${activeFork.id}`)}
                  onSend={(text, attachments, clientId) => handleSendChat(`fork:${activeFork.id}`, text, attachments, clientId)}
                  onStop={() => { void api.stopFork(activeFork.id); }}
                  onWithdraw={(id) => { void api.withdrawForkMessage(activeFork.id, id); }}
                  onChatUiState={async (msgId, patch) => { await api.patchForkUiState(activeFork.id, msgId, patch); }}
                  onBack={returnHome}
                  onOpenCard={openCard}
                  onRefresh={async () => { await Promise.all([refreshBootstrap(), loadMateChat(`fork:${activeFork.id}`), loadMateChat("firstmate")]); }}
                />
              )}
              {view.kind === "project" && <ProjectView key={view.projectId} id={view.projectId} config={data.config} cards={data.cards} secrets={data.secrets} onSelect={selectView} />}
              {view.kind === "inbox" && <InboxView inbox={inbox} snoozed={snoozed} updatedAt={boardUpdatedAt} refreshFailed={boardRefreshFailed} onRefresh={refreshBootstrap} onSnooze={handleSnoozeCard} onUnsnooze={handleUnsnoozeCard} onUiStateChange={handleCardUiState} onOpenCard={openCard} />}
              {view.kind === "browser" && <Suspense fallback={null}><BrowserView /></Suspense>}
              {view.kind === "routines" && <RoutinesView routines={data.triggers} clockOffset={data.routinesClockOffset} />}
              {view.kind === "card" && <CardDetailView key={view.cardId} initialCard={data.cards.find((c) => c.id === view.cardId)} cardId={view.cardId} refreshTick={refreshTick} onBack={returnHome} onOpenCard={openCard} onSnooze={handleSnoozeCard} onUnsnooze={handleUnsnoozeCard} onUiStateChange={handleCardUiState} onRefresh={refreshBootstrap} />}
              {view.kind === "settings" && <Suspense fallback={null}><SettingsView presence={presence} data={data} diagnostics={diagnostics} diagnosticsCheck={diagnosticsCheck} onCheck={checkDiagnostics} projectId={view.projectId} initialTab={view.tab ?? "general"} theme={theme} charterRevision={charterRevision} onToggleTheme={changeTheme} onRefresh={refreshBootstrap} onAskFirstMate={(prompt) => { setView({ kind: "chat", mateId: "firstmate" }); void handleSendChat("firstmate", prompt); }} /></Suspense>}
            </div>
          </main>
          {sidebarToggle.overlay}
          <CommandPalette onPresence={action => void presence.change({ action })} open={paletteOpen} onClose={() => setPaletteOpen(false)} repos={data.config.repos} cards={data.cards} forks={data.forks ?? []} theme={theme} onSelect={selectView} onOpenForkDialog={() => setForkDialogOpen(true)} onToggleTheme={toggleTheme} />
          <ForkSessionDialog
            open={forkDialogOpen}
            repos={data.config.repos}
            onClose={() => setForkDialogOpen(false)}
            onCreated={(fork) => {
              setData((prev) => prev ? { ...prev, forks: upsert(prev.forks ?? [], fork) } : prev);
              selectView({ kind: "fork", forkId: fork.id });
              void loadMateChat(`fork:${fork.id}`);
              void refreshBootstrap();
            }}
          />
        </div>
      </SidebarToggleContext.Provider>
      </DeferringCards.Provider>
  );
}
