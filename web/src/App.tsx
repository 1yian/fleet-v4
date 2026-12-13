import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Menu, Search } from "lucide-react";
import { api } from "./api.ts";
import { DeferringCards } from "./deferralLock.ts";
import type { BootstrapPayload, CaptainAnswer, CaptainDecision, Card, ChatMessage, FleetPulse, Initiative, LiveBusEvent, LiveStreamState } from "./types.ts";
import { DesktopSidebar, Sidebar, type NavView } from "./components/Sidebar.tsx";
import { createLane, ProjectView } from "./components/WorkspaceViews.tsx";
import { useNavigationPrefs } from "./components/MateTree.tsx";
import { ChatView } from "./components/ChatView.tsx";
import { InboxView } from "./components/InboxView.tsx";
import { RoutinesView } from "./components/RoutinesView.tsx";
import { CardDetailView } from "./components/CardDetailView.tsx";
import { BoardCardStatus, boardCardStatus } from "./cardStatus.ts";
import { publishStream, retireStream } from "./liveStream.ts";
import { CommandPalette } from "./components/CommandPalette.tsx";
import { errorMessage, FleetMark, SidebarToggleContext, useSidebarToggle } from "./components/ui.tsx";

const SettingsView = lazy(() => import("./components/SettingsView.tsx").then((m) => ({ default: m.SettingsView })));
const upsert = <T extends { id: string; updatedAt: number }>(rows: T[], changed: T) =>
  [...rows.filter((r) => r.id !== changed.id), changed].sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? 1 : -1));

type ChatTranscript = { messages: ChatMessage[]; captainDecisions: CaptainDecision[]; previousReplyTs?: number };
type ChatRequest = { updates: Array<{ message: ChatMessage; seq: number }>; decisions: Array<{ decision: CaptainDecision; seq: number }>; streamSeq?: number };
const applyChatMessage = (rows: ChatMessage[], msg: ChatMessage) => {
  const idx = rows.findIndex((r) => r.id === msg.id);
  return idx < 0 ? [...rows, msg] : msg.ts > rows[idx]!.ts ? [...rows.slice(0, idx), ...rows.slice(idx + 1), msg] : rows.map((r) => r.id === msg.id ? msg : r);
};
const mergeDecisions = (a: CaptainDecision[], b: CaptainDecision[]) => Array.from(new Map([...a, ...b].map((d) => [d.seq, d])).values()).sort((x, y) => x.seq - y.seq);

function patchBoard(data: BootstrapPayload, event: LiveBusEvent & { pulse?: FleetPulse }): BootstrapPayload {
  const init = event.data.initiative as Initiative | undefined;
  if (event.type === "initiative.updated" && init) return { ...data, initiatives: upsert(data.initiatives, init) };
  const card = event.data.card as Card | undefined;
  if (!card) return data;
  const cards = upsert(data.cards, card), held = cards.filter((c) => c.state === "held" && c.holder === "captain"), now = Date.now();
  const decision = event.data.decision as Omit<CaptainDecision, "card"> | undefined, captainDecisions = data.captainDecisions ?? [];
  return { ...data, cards, pulse: event.pulse ?? data.pulse, captainDecisions: decision ? (captainDecisions.some((d) => d.seq === decision.seq) ? captainDecisions.map((d) => d.seq === decision.seq ? { ...d, card } : d) : [...captainDecisions, { ...decision, card }]) : captainDecisions, inbox: held.filter((c) => !c.snoozeUntil || c.snoozeUntil <= now), snoozed: held.filter((c) => c.snoozeUntil && c.snoozeUntil > now) };
}

export function App() {
  const [data, setData] = useState<BootstrapPayload | null>(null), [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<NavView>({ kind: "chat", mateId: "firstmate" });
  const [theme, setTheme] = useState<"dark" | "light">(() => (localStorage.getItem("fleet-theme") === "light" ? "light" : "dark"));
  const [paletteOpen, setPaletteOpen] = useState(false), [mobileNavOpen, setMobileNavOpen] = useState(false);
  const sidebarToggle = useSidebarToggle(theme);
  const { toggle: toggleSidebar } = sidebarToggle;
  const mobileDrawer = useRef<HTMLDialogElement>(null), mobileNavTrigger = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!mobileNavOpen || !mobileDrawer.current) return;
    const drawer = mobileDrawer.current, desktop = matchMedia("(min-width: 48rem)");
    const closeOnDesktop = () => { if (desktop.matches) setMobileNavOpen(false); };
    drawer.showModal();
    drawer.querySelector<HTMLButtonElement>('[aria-label="Close navigation"]')?.focus();
    desktop.addEventListener("change", closeOnDesktop);
    return () => { desktop.removeEventListener("change", closeOnDesktop); drawer.close(); if (!desktop.matches) mobileNavTrigger.current?.focus(); };
  }, [mobileNavOpen]);

  const navigationPrefs = useNavigationPrefs(), [chatHistory, setChatHistory] = useState<Record<string, ChatTranscript>>({});
  const oldest = useRef<Record<string, string>>({}), [hasEarlier, setHasEarlier] = useState<Record<string, boolean>>({});
  const activeView = useRef(view); activeView.current = view;
  const patches = useRef<LiveBusEvent[] | null>(null), [refreshTick, setRefreshTick] = useState(0), [boardUpdatedAt, setBoardUpdatedAt] = useState(Date.now), [boardRefreshFailed, setBoardRefreshFailed] = useState(false), [charterRevision, setCharterRevision] = useState(0);

  const snapshotRequest = useRef(0);
  const refreshBootstrap = useCallback(async () => {
    const reqId = ++snapshotRequest.current; patches.current = [];
    try {
      const b = await api.bootstrap();
      if (reqId !== snapshotRequest.current) return;
      setData((patches.current ?? []).reduce(patchBoard, b)); patches.current = null; setError(null); setRefreshTick((t) => t + 1); setBoardUpdatedAt(Date.now()); setBoardRefreshFailed(false);
    } catch (err) { if (reqId === snapshotRequest.current) { patches.current = null; setBoardRefreshFailed(true); setError(errorMessage(err)); } }
  }, []);

  const chatRequests = useRef<Record<string, ChatRequest>>({}), appliedSeq = useRef<Record<string, number>>({}), generation = useRef(0), streamBaseline = useRef<Record<string, boolean>>({}), fallbackOrder = useRef<Record<string, number>>({}), snapshotGen = useRef<Record<string, number>>({}), requestCount = useRef(0);
  const loadMateChat = useCallback(async (mateId: string): Promise<boolean> => {
    const request: ChatRequest = { updates: [], decisions: [] }, gen = generation.current, order = ++requestCount.current;
    chatRequests.current[mateId] = request;
    try {
      let from, res;
      do { from = oldest.current[mateId]; res = await api.getChat(mateId, from ? { from } : {}); if (gen === generation.current && request !== chatRequests.current[mateId]) return false; } while (from !== oldest.current[mateId]);
      if (gen !== generation.current) {
        if (snapshotGen.current[mateId] !== undefined) return false;
        if (!oldest.current[mateId]) {
          if (res.messages[0]) oldest.current[mateId] = res.messages[0].id;
          setHasEarlier((p) => p[mateId] === undefined ? { ...p, [mateId]: res.hasEarlier } : p);
        }
        setChatHistory((p) => {
          const current = p[mateId], known = new Set(current?.messages.map((m) => m.id));
          const messages = [...(current?.messages ?? []), ...res.messages.filter((m) => !known.has(m.id))].sort((a, b) => a.ts - b.ts);
          return { ...p, [mateId]: { messages, previousReplyTs: current?.previousReplyTs ?? res.previousReplyTs, captainDecisions: mergeDecisions(res.captainDecisions, current?.captainDecisions ?? []) } };
        });
        if (res.stream && !streamBaseline.current[mateId] && order > (fallbackOrder.current[mateId] ?? 0)) { fallbackOrder.current[mateId] = order; publishStream(res.stream, res.serverTime); }
        return false;
      }
      const messages = request.updates.reduce((rows, update) => update.seq > res.seq ? applyChatMessage(rows, update.message) : rows, res.messages);
      if (messages[0]) oldest.current[mateId] = messages[0].id; else delete oldest.current[mateId];
      setHasEarlier((p) => ({ ...p, [mateId]: res.hasEarlier }));
      setChatHistory((p) => ({ ...p, [mateId]: { messages, previousReplyTs: res.previousReplyTs, captainDecisions: mergeDecisions(mergeDecisions(p[mateId]?.captainDecisions ?? [], res.captainDecisions), request.decisions.filter((d) => d.seq > res.seq).map((d) => d.decision)) } }));
      appliedSeq.current[mateId] = Math.max(appliedSeq.current[mateId] ?? 0, res.seq);
      snapshotGen.current[mateId] = gen;
      if (res.stream && (request.streamSeq ?? 0) <= res.seq) { publishStream(res.stream, res.serverTime); streamBaseline.current[mateId] = true; }
      return true;
    } catch { return false; } finally {
      if (request === chatRequests.current[mateId]) delete chatRequests.current[mateId];
    }
  }, []);

  useEffect(() => { document.documentElement.classList.toggle("dark", theme === "dark"); localStorage.setItem("fleet-theme", theme); }, [theme]);
  useEffect(() => { void refreshBootstrap(); }, [refreshBootstrap]);
  const loadEarlier = useCallback(async (mateId: string) => {
    const before = oldest.current[mateId], gen = generation.current; if (!before) return;
    const res = await api.getChat(mateId, { before });
    if (gen !== generation.current || before !== oldest.current[mateId]) throw new Error("History changed while loading earlier messages.");
    if (res.reset) { if (!await loadMateChat(mateId)) throw new Error("History changed while loading earlier messages."); return; }
    if (res.messages[0]) oldest.current[mateId] = res.messages[0].id;
    setHasEarlier((p) => ({ ...p, [mateId]: res.hasEarlier }));
    setChatHistory((p) => ({ ...p, [mateId]: { messages: [...res.messages.filter((m) => !p[mateId]?.messages.some((row) => row.id === m.id)), ...(p[mateId]?.messages ?? [])], previousReplyTs: res.messages.length ? res.previousReplyTs : p[mateId]?.previousReplyTs, captainDecisions: mergeDecisions(res.captainDecisions, p[mateId]?.captainDecisions ?? []) } }));
  }, [loadMateChat]);
  useEffect(() => { if (view.kind === "chat") void loadMateChat(view.mateId); }, [view, loadMateChat]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return;
      const k = e.key.toLowerCase();
      if (k === "k") { e.preventDefault(); setPaletteOpen((v) => !v); }
      else if (k === "b" || k === "\\") { e.preventDefault(); toggleSidebar(); }
    };
    window.addEventListener("keydown", onKey); return () => window.removeEventListener("keydown", onKey);
  }, [toggleSidebar]);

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
            return { ...prev, [msg.mateId]: { ...t, captainDecisions: t?.captainDecisions ?? [], messages } };
          });
          return;
        }
        if (parsed.type === "chat.ui_state") { void loadMateChat(String(parsed.data["mateId"] ?? "firstmate")); return; }
        if (parsed.data["card"] || parsed.type === "initiative.updated") {
          patches.current?.push(parsed); setData((prev) => prev && patchBoard(prev, parsed)); setBoardUpdatedAt(Date.now());
          const card = parsed.data.card as Card | undefined, decision = parsed.data.decision as Omit<CaptainDecision, "card"> | undefined;
          if (card && decision) for (const mateId of new Set(["firstmate", card.mate])) chatRequests.current[mateId]?.decisions.push({ decision: { ...decision, card }, seq: parsed.seq });
          if (card && decision) setChatHistory((prev) => { const next = { ...prev }; for (const mateId of new Set(["firstmate", card.mate])) if (prev[mateId]) next[mateId] = { ...prev[mateId], captainDecisions: mergeDecisions(prev[mateId].captainDecisions, [{ ...decision, card }]) }; return next; });
          if (activeView.current.kind === "card") setRefreshTick((t) => t + 1);
          return;
        }
        if (parsed.type === "worker.log") { if (activeView.current.kind === "card" && activeView.current.cardId === parsed.data.cardId) setRefreshTick((t) => t + 1); return; }
        if (parsed.type === "config.updated" && parsed.data["kind"] === "charter") setCharterRevision((v) => v + 1);
        schedule();
      } catch {}
    };
    es.onopen = () => {
      generation.current++; appliedSeq.current = {}; streamBaseline.current = {}; fallbackOrder.current = {};
      if (opened) schedule();
      if (activeView.current.kind === "chat") void loadMateChat(activeView.current.mateId);
      opened = true;
    };
    es.addEventListener("fleet", onMsg as EventListener);
    es.onmessage = onMsg;
    const resync = window.setInterval(schedule, 60_000);
    return () => { window.clearInterval(resync); closed = true; window.clearTimeout(timer); es.close(); };
  }, [refreshBootstrap, loadMateChat]);

  const handleSendChat = async (mateId: string, text: string, attachments?: string[], clientId?: string): Promise<void> => {
    try {
      const sent = (await api.sendChat(mateId, text, "steer", attachments, clientId))?.message;
      if (sent) {
        setChatHistory((prev) => {
          const t = prev[mateId];
          return t?.messages.some((row) => row.id === sent.id) ? prev : { ...prev, [mateId]: { ...t, captainDecisions: t?.captainDecisions ?? [], messages: applyChatMessage(t?.messages ?? [], sent) } };
        });
        if (sent.role !== "user" && clientId) retireStream(mateId, clientId);
      }
    } finally { void loadMateChat(mateId); void refreshBootstrap(); }
  };
  const selectView = useCallback((next: NavView) => { setView(next); setMobileNavOpen(false); }, []);
  const handleResolveCard = async (cardId: string, payload: CaptainAnswer) => { await api.resolveCard(cardId, payload); await refreshBootstrap(); };
  const deferringRef = useRef(new Set<string>()), [deferring, setDeferring] = useState<ReadonlySet<string>>(new Set());
  const lockDeferral = async (cardId: string, send: () => Promise<unknown>) => {
    if (deferringRef.current.has(cardId)) throw new Error("A deferral for this card is still in flight.");
    deferringRef.current.add(cardId); setDeferring(new Set(deferringRef.current));
    try { await send(); void refreshBootstrap(); } finally { deferringRef.current.delete(cardId); setDeferring(new Set(deferringRef.current)); }
  };
  const handleSnoozeCard = (cardId: string, durationMs: number | null, reason: string) => lockDeferral(cardId, () => api.snoozeCard(cardId, { snoozeUntil: durationMs === null ? null : Date.now() + durationMs, reason }));
  const handleUnsnoozeCard = (cardId: string) => lockDeferral(cardId, () => api.unsnoozeCard(cardId));
  const handleCardUiState = async (cardId: string, patch: Record<string, unknown>, promptId?: string) => { return (await api.patchCardUiState(cardId, patch, promptId).catch((error) => { void refreshBootstrap(); throw error; })).card; };
  const handleCreateLane = async (name: string) => {
    const id = await createLane(name);
    if (!id) return;
    await refreshBootstrap(); selectView({ kind: "chat", mateId: id });
  };
  const activeMateId = view.kind === "chat" ? view.mateId : "firstmate";
  const openCard = useCallback((cardId: string) => selectView({ kind: "card", cardId }), [selectView]);
  const patchChatUi = useCallback(async (messageId: string, patch: Record<string, unknown>) => { await api.patchChatUiState(activeMateId, messageId, patch); }, [activeMateId]);
  const lanes = data?.config.lanes;
  const onOpenFleetSetup = useCallback((tab: "general" | "projects" | "machines" | "lanes" | "models", id?: string) => {
    if (tab === "lanes" && id && lanes?.some((l) => l.id === id)) selectView({ kind: "chat", mateId: id });
    else selectView({ kind: "settings", tab, projectId: tab === "projects" ? id : undefined });
  }, [lanes, selectView]);

  if (error && !data) return <div className="h-screen flex items-center justify-center bg-[var(--bg-canvas)] text-[13px] text-[var(--danger)]">Failed to connect to Fleet: {error}</div>;
  if (!data) return <div className="h-screen flex items-center justify-center bg-[var(--bg-canvas)] text-[12.5px] text-[var(--text-muted)]">Connecting to Fleet...</div>;

  const activeMateName = activeMateId === "firstmate" ? "First Mate" : data.config.lanes.find((l) => l.id === activeMateId)?.name ?? activeMateId;
  const toggleTheme = () => setTheme((t) => t === "dark" ? "light" : "dark");
  const sharedSidebarProps = {
    view, onSelect: selectView, pulse: data.pulse, lanes: data.config.lanes, cards: data.cards,
    repos: data.config.repos, hosts: data.config.hosts, navigationPrefs, diagnostics: data.diagnostics, theme,
    onToggleTheme: toggleTheme, onCreateLane: handleCreateLane,
  };

  return (
    <BoardCardStatus.Provider value={boardCardStatus(new Set(data.config.lanes.map((l) => l.id)))}>
      <DeferringCards.Provider value={deferring}>
      <SidebarToggleContext.Provider value={sidebarToggle.context}>
        <div className="h-dvh w-full overflow-hidden flex flex-col md:flex-row bg-[var(--bg-chrome)] text-[var(--text-primary)]">
          <div className="md:hidden h-14 shrink-0 px-4 border-b border-[var(--border-hairline)] bg-[var(--bg-sidebar)] flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <button ref={mobileNavTrigger} type="button" onClick={() => setMobileNavOpen(true)} aria-label="Open navigation" aria-haspopup="dialog" aria-expanded={mobileNavOpen} className="inline-grid size-[44px] place-items-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"><Menu className="h-5 w-5" /></button>
              <FleetMark theme={theme} />
              <span className="text-[15px] font-semibold tracking-tight [text-box-trim:trim-both] [text-box-edge:cap_alphabetic]">Fleet</span>
            </div>
            <div className="flex items-center gap-2">
              {data.pulse.needsYou > 0 && <button type="button" onClick={() => selectView({ kind: "inbox" })} className="rounded-full bg-[var(--warn-soft)] px-2.5 py-0.5 text-[12px] font-medium text-[var(--warn)] cursor-pointer">{data.pulse.needsYou} inbox</button>}
              <button type="button" onClick={() => setPaletteOpen(true)} aria-label="Open command palette" aria-haspopup="dialog" className="inline-grid size-[44px] place-items-center rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"><Search className="h-5 w-5" /></button>
            </div>
          </div>
          <DesktopSidebar {...sharedSidebarProps} collapsed={sidebarToggle.collapsed} onOpenPalette={() => setPaletteOpen(true)} onCollapse={sidebarToggle.toggle} />
          {mobileNavOpen && (
            <dialog ref={mobileDrawer} aria-label="Navigation" onCancel={(e) => { e.preventDefault(); setMobileNavOpen(false); }} onClick={(e) => { if (e.target === e.currentTarget) setMobileNavOpen(false); }} className="fixed inset-y-0 left-0 m-0 h-dvh max-h-none max-w-none overflow-hidden bg-[var(--bg-sidebar)] text-[var(--text-primary)] backdrop:bg-black/45">
              <Sidebar {...sharedSidebarProps} onCollapse={() => setMobileNavOpen(false)} mobile onOpenPalette={() => { setMobileNavOpen(false); setPaletteOpen(true); }} />
            </dialog>
          )}
          <main className={`flex-1 min-w-0 min-h-0 h-full overflow-hidden md:py-1.5 md:pr-1.5 ${sidebarToggle.collapsed ? "md:pl-1.5" : ""}`}>
            <div className="h-full w-full overflow-hidden bg-[var(--bg-canvas)] md:rounded-2xl md:border md:border-[var(--border-hairline)]">
              {view.kind === "chat" && <ChatView key={`chat-${activeMateId}`} mateId={activeMateId} mateName={activeMateName} messages={chatHistory[activeMateId]?.messages ?? []} previousReplyTs={chatHistory[activeMateId]?.previousReplyTs} hasEarlier={hasEarlier[activeMateId]} onEarlier={loadEarlier} captainDecisions={chatHistory[activeMateId] ? mergeDecisions(chatHistory[activeMateId].captainDecisions, data.captainDecisions) : []} cards={data.cards} diagnostics={data.diagnostics} projectCount={data.config.repos.length} machineCount={data.config.hosts.length} onSend={(text, attachments, clientId) => handleSendChat(activeMateId, text, attachments, clientId)} onChatUiState={patchChatUi} onResolveCard={handleResolveCard} onSnoozeCard={handleSnoozeCard} onUnsnoozeCard={handleUnsnoozeCard} onCardUiState={handleCardUiState} onOpenCard={openCard} onOpenSettings={(tab) => selectView({ kind: "settings", tab: tab ?? "general" })} onOpenFleetSetup={onOpenFleetSetup} />}
              {view.kind === "project" && <ProjectView key={view.projectId} id={view.projectId} config={data.config} cards={data.cards} secrets={data.secrets} onSelect={selectView} />}
              {view.kind === "inbox" && <InboxView inbox={data.inbox} snoozed={data.snoozed} updatedAt={boardUpdatedAt} refreshFailed={boardRefreshFailed} onRefresh={refreshBootstrap} onResolve={handleResolveCard} onSnooze={handleSnoozeCard} onUnsnooze={handleUnsnoozeCard} onUiStateChange={handleCardUiState} onOpenCard={openCard} />}
              {view.kind === "routines" && <RoutinesView routines={data.triggers} lanes={data.config.lanes} />}
              {view.kind === "card" && <CardDetailView key={view.cardId} initialCard={data.cards.find((c) => c.id === view.cardId)} cardId={view.cardId} refreshTick={refreshTick} onBack={() => selectView({ kind: "chat", mateId: "firstmate" })} onOpenCard={openCard} onResolve={handleResolveCard} onSnooze={handleSnoozeCard} onUnsnooze={handleUnsnoozeCard} onUiStateChange={handleCardUiState} onRefresh={refreshBootstrap} onOpenFleetSetup={onOpenFleetSetup} />}
              {view.kind === "settings" && <Suspense fallback={null}><SettingsView data={data} projectId={view.projectId} initialTab={view.tab ?? "general"} theme={theme} charterRevision={charterRevision} onOpenLane={(laneId) => selectView({ kind: "chat", mateId: laneId })} onToggleTheme={setTheme} onRefresh={refreshBootstrap} onAskFirstMate={(prompt) => { setView({ kind: "chat", mateId: "firstmate" }); void handleSendChat("firstmate", prompt); }} /></Suspense>}
            </div>
          </main>
          {sidebarToggle.overlay}
          <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} lanes={data.config.lanes} cards={data.cards} theme={theme} onSelect={selectView} onToggleTheme={toggleTheme} />
        </div>
      </SidebarToggleContext.Provider>
      </DeferringCards.Provider>
    </BoardCardStatus.Provider>
  );
}
