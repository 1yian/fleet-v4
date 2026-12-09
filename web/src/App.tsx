import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Menu, Search } from "lucide-react";
import { api } from "./api.ts";
import type { BootstrapPayload, CaptainAnswer, CaptainDecision, Card, ChatMessage, LiveBusEvent, LiveStreamState } from "./types.ts";
import { DesktopSidebar, Sidebar, type NavView } from "./components/Sidebar.tsx";
import { LaneView } from "./components/LaneView.tsx";
import { ProjectView } from "./components/ProjectView.tsx";
import { useNavigationPrefs } from "./components/MateTree.tsx";
import { ChatView } from "./components/ChatView.tsx";
import { InboxView } from "./components/InboxView.tsx";
import { CardDetailView } from "./components/CardDetailView.tsx";
import { patchBoard } from "./boardPatch.ts";
import { boardCardStatus } from "./cardStatus.ts";
import { BoardCardStatus } from "./cardStatusContext.ts";
import { publishStream } from "./liveStream.ts";
import { CommandPalette } from "./components/CommandPalette.tsx";

const SettingsView = lazy(() => import("./components/SettingsView.tsx").then(m => ({ default: m.SettingsView })));

type ChatTranscript = { messages: ChatMessage[]; captainDecisions: CaptainDecision[] };

function mergeDecisions(a: CaptainDecision[], b: CaptainDecision[]): CaptainDecision[] {
  return Array.from(new Map([...a, ...b].map(d => [d.seq, d])).values()).sort((x, y) => x.seq - y.seq);
}

export function App() {
  const [data, setData] = useState<BootstrapPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<NavView>({ kind: "chat", mateId: "firstmate" });
  const [theme, setTheme] = useState<"dark" | "light">(() => (localStorage.getItem("fleet-theme") === "light" ? "light" : "dark"));
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => localStorage.getItem("fleet-sidebar-collapsed") === "1");
  const mobileDrawer = useRef<HTMLDialogElement>(null);
  const mobileNavTrigger = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!mobileNavOpen || !mobileDrawer.current) return;
    const drawer = mobileDrawer.current;
    const desktop = matchMedia("(min-width: 48rem)");
    const closeOnDesktop = () => { if (desktop.matches) setMobileNavOpen(false); };
    drawer.showModal();
    drawer.querySelector<HTMLButtonElement>('[aria-label="Close navigation"]')?.focus();
    desktop.addEventListener("change", closeOnDesktop);
    return () => {
      desktop.removeEventListener("change", closeOnDesktop);
      drawer.close();
      if (!desktop.matches) mobileNavTrigger.current?.focus();
    };
  }, [mobileNavOpen]);
  const navigationPrefs = useNavigationPrefs();

  const [chatHistory, setChatHistory] = useState<Record<string, ChatTranscript>>({});
  const oldest = useRef<Record<string, string>>({});
  const [hasEarlier, setHasEarlier] = useState<Record<string, boolean>>({});
  const activeView = useRef(view);
  activeView.current = view;
  const patches = useRef<LiveBusEvent[] | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [charterRevision, setCharterRevision] = useState(0);
  const [sseConnected, setSseConnected] = useState(false);

  const snapshotRequest = useRef(0);
  const refreshBootstrap = useCallback(async () => {
    const reqId = ++snapshotRequest.current;
    patches.current = [];
    try {
      const b = await api.bootstrap();
      if (reqId !== snapshotRequest.current) return;
      setData((patches.current ?? []).reduce(patchBoard, b));
      patches.current = null;
      setError(null);
      setRefreshTick((t) => t + 1);
    } catch (err) {
      if (reqId === snapshotRequest.current) { patches.current = null; setError(err instanceof Error ? err.message : String(err)); }
    }
  }, []);

  const chatRequests = useRef<Record<string, number>>({});
  const loadMateChat = useCallback(async (mateId: string) => {
    const request = (chatRequests.current[mateId] ?? 0) + 1;
    chatRequests.current[mateId] = request;
    try {
      let from, res;
      // A prepend may commit during a refresh. Retry from the expanded
      // cursor instead of discarding the page the captain is now reading.
      do {
        from = oldest.current[mateId];
        res = await api.getChat(mateId, from ? {from} : {});
        if (request !== chatRequests.current[mateId]) return;
      } while (from !== oldest.current[mateId]);
      if (res.messages[0]) oldest.current[mateId] = res.messages[0].id;
      else delete oldest.current[mateId];
      setHasEarlier(p => ({ ...p, [mateId]: res.hasEarlier }));
      setChatHistory(p => ({ ...p, [mateId]: {
        messages: res.messages,
        captainDecisions: mergeDecisions(p[mateId]?.captainDecisions ?? [], res.captainDecisions),
      } }));
      if (res.stream) publishStream(res.stream);
    } catch {}
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
    localStorage.setItem("fleet-theme", theme);
  }, [theme]);
  useEffect(() => { localStorage.setItem("fleet-sidebar-collapsed", sidebarCollapsed ? "1" : "0"); }, [sidebarCollapsed]);
  useEffect(() => { void refreshBootstrap(); }, [refreshBootstrap]);
  const loadEarlier = useCallback(async (mateId: string) => {
    const before = oldest.current[mateId];
    if (!before) return;
    const res = await api.getChat(mateId, {before});
    if (before !== oldest.current[mateId]) return;
    if (res.messages[0]) oldest.current[mateId] = res.messages[0].id;
    else if (res.reset) delete oldest.current[mateId];
    setHasEarlier(p => ({...p, [mateId]: res.hasEarlier}));
    setChatHistory(p => ({ ...p, [mateId]: res.reset ? res : {
      messages: [...res.messages, ...(p[mateId]?.messages ?? [])],
      captainDecisions: mergeDecisions(res.captainDecisions, p[mateId]?.captainDecisions ?? []),
    } }));
  }, []);
  useEffect(() => { if (view.kind === "chat") void loadMateChat(view.mateId); }, [view, loadMateChat]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return;
      const k = e.key.toLowerCase();
      if (k === "k") { e.preventDefault(); setPaletteOpen((v) => !v); }
      else if (k === "b" || k === "\\") { e.preventDefault(); setSidebarCollapsed((v) => !v); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    const es = new EventSource("/api/events");
    let timer: number | undefined;
    let pending = false;
    let fetching = false;
    let closed = false;
    let opened = false;
    const schedule = () => {
      pending = true;
      if (closed || fetching || timer !== undefined) return;
      timer = window.setTimeout(async () => {
        timer = undefined; pending = false; fetching = true;
        await refreshBootstrap();
        fetching = false;
        if (pending) schedule();
      }, 120);
    };
    const onMsg = (evt: MessageEvent<string>) => {
      try {
        const parsed = JSON.parse(evt.data) as LiveBusEvent;
        if (parsed.type === "chat.stream") {
          const stream = parsed.data["stream"] as LiveStreamState | undefined;
          if (stream) publishStream(stream);
          return;
        }
        if (parsed.type === "chat.message") {
          const msg = parsed.data["message"] as ChatMessage;
          setChatHistory(prev => {
            const transcript = prev[msg.mateId];
            const rows = transcript?.messages ?? [];
            return { ...prev, [msg.mateId]: {
              captainDecisions: transcript?.captainDecisions ?? [],
              messages: rows.some(row => row.id === msg.id)
                ? rows.map(row => row.id === msg.id ? msg : row) : [...rows, msg],
            } };
          });
          return;
        }
        if (parsed.type === "chat.ui_state") {
          void loadMateChat(String(parsed.data["mateId"] ?? "firstmate"));
          return;
        }
        if (parsed.data["card"] || parsed.type === "initiative.updated") {
          patches.current?.push(parsed);
          setData(prev => prev && patchBoard(prev, parsed));
          const card = parsed.data.card as Card | undefined;
          const decision = parsed.data.decision as Omit<CaptainDecision, "card"> | undefined;
          if (card && decision) setChatHistory(prev => {
            const next = { ...prev };
            for (const mateId of new Set(["firstmate", card.mate])) {
              const chat = prev[mateId];
              if (chat) next[mateId] = { ...chat, captainDecisions: mergeDecisions(chat.captainDecisions, [{ ...decision, card }]) };
            }
            return next;
          });
          if (activeView.current.kind === "card") setRefreshTick(t => t + 1);
          return;
        }
        if (parsed.type === "worker.log") {
          if (activeView.current.kind === "card" && activeView.current.cardId === parsed.data.cardId) setRefreshTick(t => t + 1);
          return;
        }
        // Everything not consumed above can invalidate bootstrap-only fields.
        if (parsed.type === "config.updated" && parsed.data["kind"] === "charter") setCharterRevision((v) => v + 1);
        schedule();
      } catch {}
    };
    es.onopen = () => { setSseConnected(true); if (opened) { schedule(); if (activeView.current.kind === "chat") void loadMateChat(activeView.current.mateId); } opened = true; };
    es.onerror = () => setSseConnected(false);
    es.addEventListener("connected", () => setSseConnected(true));
    es.addEventListener("fleet", onMsg as EventListener);
    es.onmessage = onMsg;
    const resync = window.setInterval(schedule, 60_000);
    return () => { window.clearInterval(resync); setSseConnected(false); closed = true; window.clearTimeout(timer); es.close(); };
  }, [refreshBootstrap, loadMateChat]);

  const handleSendChat = async (mateId: string, text: string, whenBusy?: "steer" | "followUp", attachments?: string[]) => {
    try { await api.sendChat(mateId, text, whenBusy, attachments); }
    finally { await Promise.all([loadMateChat(mateId), refreshBootstrap()]); }
  };

  const selectView = useCallback((next: NavView) => { setView(next); setMobileNavOpen(false); }, []);
  const handleResolveCard = async (cardId: string, payload: CaptainAnswer) => { await api.resolveCard(cardId, payload); await refreshBootstrap(); };
  const handleSnoozeCard = async (cardId: string, durationMs: number | null, reason: string) => {
    await api.snoozeCard(cardId, { snoozeUntil: durationMs === null ? null : Date.now() + durationMs, reason });
    await refreshBootstrap();
  };
  const handleUnsnoozeCard = async (cardId: string) => { await api.unsnoozeCard(cardId); await refreshBootstrap(); };
  const handleCardUiState = async (cardId: string, patch: Record<string, unknown>) => { await api.patchCardUiState(cardId, patch); };
  const handleCreateLane = async (name: string) => {
    const id = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    if (!id) return;
    await api.saveLane({ id, name, description: "", allowedRepos: [], tier: "orchestrator" });
    await refreshBootstrap();
    selectView({ kind: "lane", laneId: id });
  };

  const toggleSidebar = useCallback(() => setSidebarCollapsed((v) => !v), []);
  const renameInitiative = useCallback(async (id: string, title: string) => { await api.renameInitiative(id, title); await refreshBootstrap(); }, [refreshBootstrap]);
  const deleteInitiative = useCallback(async (id: string) => { await api.deleteInitiative(id); await refreshBootstrap(); }, [refreshBootstrap]);

  const activeMateId = view.kind === "chat" ? view.mateId : "firstmate";
  const openCard = useCallback((cardId: string) => selectView({kind: "card", cardId}), [selectView]);
  const patchChatUi = useCallback(async (messageId: string, patch: Record<string, unknown>) => {
    await api.patchChatUiState(activeMateId, messageId, patch);
  }, [activeMateId]);
  const lanes = data?.config.lanes;
  const onOpenFleetSetup = useCallback((tab: "projects" | "machines" | "lanes", id?: string) => {
    if (tab === "lanes" && id && lanes?.some((lane) => lane.id === id)) selectView({ kind: "lane", laneId: id });
    else selectView({ kind: "settings", tab, projectId: tab === "projects" ? id : undefined });
  }, [lanes, selectView]);

  if (error && !data) return <div className="h-screen flex items-center justify-center bg-[var(--bg-canvas)] text-[13px] text-[var(--danger)]">Failed to connect to Fleet: {error}</div>;
  if (!data) return <div className="h-screen flex items-center justify-center bg-[var(--bg-canvas)] text-[12.5px] text-[var(--text-muted)]">Connecting to Fleet...</div>;


  const activeMateName = activeMateId === "firstmate" ? "First Mate" : data.config.lanes.find((l) => l.id === activeMateId)?.name ?? activeMateId;
  const sharedSidebarProps = {
    view, onSelect: selectView, pulse: data.pulse, mergeQueue:data.mergeQueue, lanes: data.config.lanes, cards: data.cards, reviewProgress: data.reviewProgress, repos: data.config.repos, hosts: data.config.hosts, initiatives: data.initiatives, navigationPrefs,
    diagnostics: data.diagnostics, theme, sseConnected,
    onToggleTheme: () => setTheme((t) => (t === "dark" ? "light" : "dark")),
    onCreateLane: handleCreateLane,
    onRenameInitiative: renameInitiative,
    onDeleteInitiative: deleteInitiative,
  };

  return (
    <BoardCardStatus.Provider value={boardCardStatus(data.cards, new Set(data.config.lanes.map((lane) => lane.id)), data.reviewProgress)}>
    <div className="h-dvh w-full overflow-hidden flex flex-col md:flex-row bg-[var(--bg-chrome)] text-[var(--text-primary)]">
      <div className="md:hidden h-14 shrink-0 px-4 border-b border-[var(--border-hairline)] bg-[var(--bg-sidebar)] flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <button ref={mobileNavTrigger} type="button" onClick={() => setMobileNavOpen(true)} aria-label="Open navigation" aria-haspopup="dialog" aria-expanded={mobileNavOpen} className="inline-grid size-[44px] place-items-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"><Menu className="h-5 w-5" /></button>
          <span className="h-6 w-6 rounded-md bg-[var(--accent-bg)] text-[var(--accent-fg)] flex items-center justify-center text-[13px] font-semibold">F</span>
          <span className="text-[15px] font-semibold tracking-tight">Fleet</span>
        </div>
        <div className="flex items-center gap-2">
          {data.pulse.needsYou > 0 && (
            <button type="button" onClick={() => selectView({ kind: "inbox" })} className="rounded-full bg-[var(--warn-soft)] px-2.5 py-0.5 text-[12px] font-medium text-[var(--warn)] cursor-pointer">
              {data.pulse.needsYou} inbox
            </button>
          )}
          <button type="button" onClick={() => setPaletteOpen(true)} aria-label="Open command palette" aria-haspopup="dialog" className="inline-grid size-[44px] place-items-center rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"><Search className="h-5 w-5" /></button>
        </div>
      </div>

      <DesktopSidebar {...sharedSidebarProps} collapsed={sidebarCollapsed} onOpenPalette={() => setPaletteOpen(true)} onCollapse={() => setSidebarCollapsed(true)} />

      {mobileNavOpen && (
        <dialog ref={mobileDrawer} aria-label="Navigation"
          onCancel={(e) => { e.preventDefault(); setMobileNavOpen(false); }}
          onClick={(e) => { if (e.target === e.currentTarget) setMobileNavOpen(false); }}
          className="fixed inset-y-0 left-0 m-0 h-dvh max-h-none max-w-none bg-[var(--bg-sidebar)] text-[var(--text-primary)] backdrop:bg-black/45">
          <Sidebar {...sharedSidebarProps} onCollapse={() => setMobileNavOpen(false)} mobile
            onOpenPalette={() => { setMobileNavOpen(false); setPaletteOpen(true); }} />
        </dialog>
      )}

      <main className={`flex-1 min-w-0 min-h-0 h-full overflow-hidden md:py-1.5 md:pr-1.5 ${sidebarCollapsed ? "md:pl-1.5" : ""}`}>
        <div className="h-full w-full overflow-hidden bg-[var(--bg-canvas)] md:rounded-2xl md:border md:border-[var(--border-hairline)]">
          {view.kind === "chat" && (
            <ChatView
              key={`chat-${activeMateId}`} mateId={activeMateId} mateName={activeMateName}
              messages={chatHistory[activeMateId]?.messages ?? []} hasEarlier={hasEarlier[activeMateId]} onEarlier={loadEarlier}
              captainDecisions={chatHistory[activeMateId] ? mergeDecisions(chatHistory[activeMateId].captainDecisions, data.captainDecisions) : []} cards={data.cards}
              diagnostics={data.diagnostics}
              projectCount={data.config.repos.length} machineCount={data.config.hosts.length} workingCount={data.pulse.working}
              sidebarCollapsed={sidebarCollapsed} onToggleSidebar={toggleSidebar}
              onSend={(text, mode, attachments) => handleSendChat(activeMateId, text, mode, attachments)}
              onChatUiState={patchChatUi}
              onResolveCard={handleResolveCard} onSnoozeCard={handleSnoozeCard} onUnsnoozeCard={handleUnsnoozeCard}
              onCardUiState={handleCardUiState} onOpenCard={openCard}
              onOpenSettings={(tab) => selectView({ kind: "settings", tab: tab ?? "general" })} onOpenInbox={() => selectView({ kind: "inbox" })} onOpenFleetSetup={onOpenFleetSetup}
            />
          )}
          {view.kind === "lane" && (
            <LaneView key={view.laneId} id={view.laneId} config={data.config} cards={data.cards} charterRevision={charterRevision} sidebarCollapsed={sidebarCollapsed} onToggleSidebar={toggleSidebar} onSelect={selectView} />
          )}
          {view.kind === "project" && (
            <ProjectView queue={data.mergeQueue?.filter(r=>r.project===view.projectId)} key={view.projectId} id={view.projectId} config={data.config} cards={data.cards} secrets={data.secrets}
              localHostId={data.diagnostics.server.localHostId} sidebarCollapsed={sidebarCollapsed} onToggleSidebar={toggleSidebar} onSelect={selectView} />
          )}
          {view.kind === "inbox" && (
            <InboxView inbox={data.inbox} snoozed={data.snoozed} sidebarCollapsed={sidebarCollapsed} onToggleSidebar={toggleSidebar} onResolve={handleResolveCard} onSnooze={handleSnoozeCard} onUnsnooze={handleUnsnoozeCard} onUiStateChange={handleCardUiState} onOpenCard={(cardId) => selectView({ kind: "card", cardId })} />
          )}
          {view.kind === "card" && (
            <CardDetailView
              key={view.cardId} initialCard={data.cards.find((c) => c.id === view.cardId)} initiatives={data.initiatives} boardCards={data.cards}
              mergeQueue={data.mergeQueue}
              cardId={view.cardId} refreshTick={refreshTick} sidebarCollapsed={sidebarCollapsed} onToggleSidebar={toggleSidebar}
              onBack={() => selectView({ kind: "chat", mateId: "firstmate" })} onOpenCard={(cardId) => selectView({ kind: "card", cardId })}
              onResolve={handleResolveCard} onSnooze={handleSnoozeCard} onUnsnooze={handleUnsnoozeCard} onUiStateChange={handleCardUiState} onRefresh={refreshBootstrap} onOpenFleetSetup={onOpenFleetSetup}
            />
          )}
          {view.kind === "settings" && (
            <Suspense fallback={null}><SettingsView
              data={data} projectId={view.projectId} initialTab={view.tab ?? "general"} theme={theme} charterRevision={charterRevision}
              onOpenLane={(laneId) => selectView({ kind: "lane", laneId })}
              sidebarCollapsed={sidebarCollapsed} onToggleSidebar={toggleSidebar} onToggleTheme={setTheme} onRefresh={refreshBootstrap}
              onAskFirstMate={(prompt) => { setView({ kind: "chat", mateId: "firstmate" }); void handleSendChat("firstmate", prompt); }}
            /></Suspense>
          )}
        </div>
      </main>

      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} lanes={data.config.lanes} cards={data.cards} theme={theme} onSelect={selectView} onToggleTheme={() => setTheme((t) => (t === "dark" ? "light" : "dark"))} />
    </div>
    </BoardCardStatus.Provider>
  );
}
