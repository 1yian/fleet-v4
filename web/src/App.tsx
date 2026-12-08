import { useCallback, useEffect, useRef, useState } from "react";
import { Menu, Search } from "lucide-react";
import { api } from "./api.ts";
import type {
  BootstrapPayload,
  CaptainAnswer,
  ChatMessage,
  ChatToolTrace,
  ChatTurnBlock,
  LiveBusEvent,
  LiveStreamState,
} from "./types.ts";
import { Sidebar, type NavView } from "./components/Sidebar.tsx";
import { LaneView } from "./components/LaneView.tsx";
import { ChatView } from "./components/ChatView.tsx";
import { InboxView } from "./components/InboxView.tsx";
import { CardDetailView } from "./components/CardDetailView.tsx";
import { SettingsView, type SettingsTab } from "./components/SettingsView.tsx";
import { CommandPalette } from "./components/CommandPalette.tsx";
import { usePresence } from "./components/ui.tsx";

interface StreamBucket {
  busy: boolean;
  text: string;
  thinking: string;
  thinkingActive?: boolean;
  tools: ChatToolTrace[];
  turnContent?: ChatTurnBlock[];
  startedAt?: number;
}

export function App() {
  const [data, setData] = useState<BootstrapPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<NavView>({ kind: "chat", mateId: "firstmate" });
  const [theme, setTheme] = useState<"dark" | "light">(() => {
    const saved = localStorage.getItem("fleet-theme");
    return saved === "light" ? "light" : "dark";
  });
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => localStorage.getItem("fleet-sidebar-collapsed") === "1");
  const mobileDrawer = usePresence(mobileNavOpen, 210);

  const [chatHistory, setChatHistory] = useState<Record<string, ChatMessage[]>>({});
  const [charters, setCharters] = useState<Record<string, string>>({});
  const [streaming, setStreaming] = useState<Record<string, StreamBucket>>({});
  const [refreshTick, setRefreshTick] = useState(0);
  const [charterRevision, setCharterRevision] = useState(0);
  const [sseConnected, setSseConnected] = useState(false);

  const snapshotRequest = useRef(0);
  const refreshBootstrap = useCallback(async () => {
    const request = ++snapshotRequest.current;
    try {
      const b = await api.bootstrap();
      if (request !== snapshotRequest.current) return;
      setData(b);
      setError(null);
      setRefreshTick((t) => t + 1);
    } catch (err) {
      if (request !== snapshotRequest.current) return;
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const loadMateChat = useCallback(async (mateId: string) => {
    try {
      const chatRes = await api.getChat(mateId);
      setChatHistory((prev) => ({ ...prev, [mateId]: chatRes.messages }));
      setCharters((prev) => ({ ...prev, [mateId]: chatRes.charter }));
      if (chatRes.stream) {
        const s = chatRes.stream;
        setStreaming((prev) => ({
          ...prev,
          [mateId]: {
            busy: s.busy,
            text: s.partialText,
            thinking: s.partialThinking ?? "",
            thinkingActive: s.thinkingActive,
            tools: s.activeTools ?? [],
            turnContent: s.turnContent,
            startedAt: s.startedAt,
          },
        }));
      }
    } catch {}
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
    localStorage.setItem("fleet-theme", theme);
  }, [theme]);

  useEffect(() => {
    void refreshBootstrap();
    void loadMateChat("firstmate");
  }, [refreshBootstrap, loadMateChat]);

  useEffect(() => {
    if (view.kind === "chat") {
      void loadMateChat(view.mateId);
    }
  }, [view, loadMateChat]);

  useEffect(() => {
    localStorage.setItem("fleet-sidebar-collapsed", sidebarCollapsed ? "1" : "0");
  }, [sidebarCollapsed]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      } else if ((e.metaKey || e.ctrlKey) && (e.key.toLowerCase() === "b" || e.key === "\\")) {
        e.preventDefault();
        setSidebarCollapsed((v) => !v);
      }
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
    const scheduleRefresh = () => {
      pending = true;
      if (closed || fetching || timer !== undefined) return;
      timer = window.setTimeout(async () => {
        timer = undefined;
        pending = false;
        fetching = true;
        await refreshBootstrap();
        fetching = false;
        if (pending) scheduleRefresh();
      }, 120);
    };
    const handleEvent = (evt: MessageEvent<string>) => {
      try {
        const parsed = JSON.parse(evt.data) as LiveBusEvent;
        if (parsed.type === "chat.stream") {
          const stream = parsed.data["stream"] as LiveStreamState | undefined;
          if (stream) {
            setStreaming((prev) => ({
              ...prev,
              [stream.mateId]: {
                busy: stream.busy,
                text: stream.partialText,
                thinking: stream.partialThinking ?? "",
                thinkingActive: stream.thinkingActive,
                tools: stream.activeTools ?? [],
                turnContent: stream.turnContent,
                startedAt: stream.startedAt,
              },
            }));
          }
          return;
        }
        if (parsed.type === "chat.message" || parsed.type === "chat.ui_state") {
          const mateId = String(parsed.data["mateId"] ?? "firstmate");
          void loadMateChat(mateId);
          return;
        }
        if (parsed.type === "config.updated" && parsed.data["kind"] === "charter") {
          setCharterRevision((v) => v + 1);
        }
        scheduleRefresh();
      } catch {
        return;
      }
    };
    let opened = false;
    es.onopen = () => {
      setSseConnected(true);
      if (opened) scheduleRefresh();
      opened = true;
    };
    es.onerror = () => setSseConnected(false);
    es.addEventListener("connected", () => setSseConnected(true));
    es.addEventListener("fleet", handleEvent as EventListener);
    es.onmessage = handleEvent;
    return () => {
      setSseConnected(false);
      closed = true;
      window.clearTimeout(timer);
      es.close();
    };
  }, [refreshBootstrap, loadMateChat]);

  const handleSendChat = async (mateId: string, text: string) => {
    const optimistic: ChatMessage = {
      id: `local-${Date.now()}`,
      mateId,
      role: "user",
      text,
      ts: Date.now(),
    };
    setChatHistory((prev) => ({ ...prev, [mateId]: [...(prev[mateId] ?? []), optimistic] }));
    setStreaming((prev) => ({
      ...prev,
      [mateId]: { busy: true, text: "", thinking: "", tools: [], startedAt: Date.now() },
    }));
    try {
      await api.sendChat(mateId, text);
      await Promise.all([loadMateChat(mateId), refreshBootstrap()]);
    } finally {
      setStreaming((prev) => ({
        ...prev,
        [mateId]: { busy: false, text: "", thinking: "", tools: [] },
      }));
    }
  };

  const handleResolveCard = async (cardId: string, payload: CaptainAnswer) => {
    await api.resolveCard(cardId, payload);
    await refreshBootstrap();
  };

  const handleSnoozeCard = async (cardId: string, durationMs: number | null, reason: string) => {
    await api.snoozeCard(cardId, {
      snoozeUntil: durationMs === null ? null : Date.now() + durationMs,
      reason,
    });
    await refreshBootstrap();
  };

  const handleUnsnoozeCard = async (cardId: string) => {
    await api.unsnoozeCard(cardId);
    await refreshBootstrap();
  };

  const handleCardUiState = async (cardId: string, patch: Record<string, unknown>) => {
    await api.patchCardUiState(cardId, patch);
  };

  const selectView = useCallback((next: NavView) => {
    setView(next);
    setMobileNavOpen(false);
  }, []);

  const handleCreateLane = async (name: string) => {
    const id = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "");
    if (!id) return;
    await api.saveLane({ id, name, description: "", allowedRepos: [], tier: "orchestrator" });
    await refreshBootstrap();
    selectView({ kind: "lane", laneId: id });
  };

  const handleAskFirstMate = (prompt: string) => {
    setView({ kind: "chat", mateId: "firstmate" });
    void handleSendChat("firstmate", prompt);
  };

  if (error && !data) {
    return (
      <div className="h-screen flex items-center justify-center bg-[var(--bg-canvas)] text-[13px] text-[var(--danger)]">
        Failed to connect to Fleet: {error}
      </div>
    );
  }

  if (!data) {
    return (
      <div className="h-screen flex items-center justify-center bg-[var(--bg-canvas)] text-[12.5px] text-[var(--text-muted)]">
        Connecting to Fleet...
      </div>
    );
  }

  const activeMateId = view.kind === "chat" ? view.mateId : "firstmate";
  const activeLane = data.config.lanes.find((l) => l.id === activeMateId);
  const activeMateName = activeMateId === "firstmate" ? "First Mate" : activeLane?.name ?? activeMateId;
  const mateHeldCards = data.inbox.filter((c) => (activeMateId === "firstmate" ? true : c.mate === activeMateId));
  const mateStream = streaming[activeMateId] ?? { busy: false, text: "", thinking: "", tools: [] };

  const openSettings = (tab?: SettingsTab) => {
    selectView({ kind: "settings", tab: tab ?? "general" });
  };

  return (
    <div className="h-screen w-screen overflow-hidden flex flex-col md:flex-row bg-[var(--bg-chrome)] text-[var(--text-primary)]">
      <div className="md:hidden h-14 shrink-0 px-4 border-b border-[var(--border-hairline)] bg-[var(--bg-sidebar)] flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={() => setMobileNavOpen(true)}
            aria-label="Open navigation"
            className="rounded-lg p-2 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            <Menu className="h-5 w-5" />
          </button>
          <span className="h-6 w-6 rounded-md bg-[var(--accent-bg)] text-[var(--accent-fg)] flex items-center justify-center text-[13px] font-semibold">
            F
          </span>
          <span className="text-[15px] font-semibold tracking-tight">Fleet</span>
        </div>
        <div className="flex items-center gap-2">
          {data.pulse.needsYou > 0 && (
            <button
              type="button"
              onClick={() => selectView({ kind: "inbox" })}
              className="rounded-full bg-[var(--warn-soft)] px-2.5 py-0.5 text-[12px] font-medium text-[var(--warn)] cursor-pointer"
            >
              {data.pulse.needsYou} inbox
            </button>
          )}
          <button
            type="button"
            onClick={() => setPaletteOpen(true)}
            aria-label="Open command palette"
            className="rounded-lg p-2 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            <Search className="h-5 w-5" />
          </button>
        </div>
      </div>

      <div className="fleet-sidebar-shell hidden md:flex h-full shrink-0" data-collapsed={sidebarCollapsed ? "true" : "false"}>
        <Sidebar
          view={view}
          onSelect={selectView}
          pulse={data.pulse}
          lanes={data.config.lanes}
          cards={data.cards}
          initiatives={data.initiatives}
          diagnostics={data.diagnostics}
          theme={theme}
          sseConnected={sseConnected}
          onToggleTheme={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
          onOpenPalette={() => setPaletteOpen(true)}
          onCreateLane={handleCreateLane}
          onRenameInitiative={async (id, title) => {
            await api.renameInitiative(id, title);
            await refreshBootstrap();
          }}
          onDeleteInitiative={async (id) => {
            await api.deleteInitiative(id);
            await refreshBootstrap();
          }}
          onClusterInitiatives={async () => {
            await api.clusterInitiatives();
            await refreshBootstrap();
          }}
          onCollapse={() => setSidebarCollapsed(true)}
        />
      </div>

      {mobileDrawer.mounted && (
        <div className="fixed inset-0 z-50 flex md:hidden">
          <div
            data-state={mobileDrawer.state}
            className="fleet-backdrop absolute inset-0 bg-black/50 backdrop-blur-[2px]"
            onClick={() => setMobileNavOpen(false)}
          />
          <div data-state={mobileDrawer.state} className="fleet-drawer relative z-10 h-full">
            <Sidebar
              view={view}
              onSelect={selectView}
              pulse={data.pulse}
              lanes={data.config.lanes}
              cards={data.cards}
              initiatives={data.initiatives}
              diagnostics={data.diagnostics}
              theme={theme}
              sseConnected={sseConnected}
              onToggleTheme={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
              onOpenPalette={() => {
                setMobileNavOpen(false);
                setPaletteOpen(true);
              }}
              onCreateLane={handleCreateLane}
              onRenameInitiative={async (id, title) => {
                await api.renameInitiative(id, title);
                await refreshBootstrap();
              }}
              onDeleteInitiative={async (id) => {
                await api.deleteInitiative(id);
                await refreshBootstrap();
              }}
              onClusterInitiatives={async () => {
                await api.clusterInitiatives();
                await refreshBootstrap();
              }}
            />
          </div>
        </div>
      )}

      <main className={`flex-1 min-w-0 min-h-0 h-full overflow-hidden md:py-1.5 md:pr-1.5 ${sidebarCollapsed ? "md:pl-1.5" : ""}`}>
        <div className="h-full w-full overflow-hidden bg-[var(--bg-canvas)] md:rounded-2xl md:border md:border-[var(--border-hairline)]">
        {view.kind === "chat" && (
          <ChatView
            key={`chat-${activeMateId}`}
            mateId={activeMateId}
            mateName={activeMateName}
            messages={chatHistory[activeMateId] ?? []}
            streamingText={mateStream.text}
            streamingThinking={mateStream.thinking}
            streamingThinkingActive={mateStream.thinkingActive}
            streamingTools={mateStream.tools}
            streamingTurnContent={mateStream.turnContent}
            streamingStartedAt={mateStream.startedAt}
            busy={mateStream.busy}
            heldCards={mateHeldCards}
            charter={charters[activeMateId] ?? ""}
            diagnostics={data.diagnostics}
            projectCount={data.config.repos.length}
            machineCount={data.config.hosts.length}
            workingCount={data.pulse.working}
            sidebarCollapsed={sidebarCollapsed}
            onToggleSidebar={() => setSidebarCollapsed((v) => !v)}
            onSend={(text) => handleSendChat(activeMateId, text)}
            onSaveCharter={async (content) => {
              await api.saveCharter(activeMateId, content);
              setCharters((prev) => ({ ...prev, [activeMateId]: content }));
            }}
            onChatUiState={async (messageId, patch) => {
              await api.patchChatUiState(activeMateId, messageId, patch);
            }}
            onResolveCard={handleResolveCard}
            onSnoozeCard={handleSnoozeCard}
            onUnsnoozeCard={handleUnsnoozeCard}
            onCardUiState={handleCardUiState}
            onOpenCard={(cardId) => selectView({ kind: "card", cardId })}
            onOpenSettings={openSettings}
            onOpenInbox={() => selectView({ kind: "inbox" })}
          />
        )}

        {view.kind === "lane" && (
          <LaneView
            key={view.laneId}
            id={view.laneId}
            config={data.config}
            cards={data.cards}
            charterRevision={charterRevision}
            sidebarCollapsed={sidebarCollapsed}
            onToggleSidebar={() => setSidebarCollapsed((v) => !v)}
            onSelect={selectView}
          />
        )}

        {view.kind === "inbox" && (
          <InboxView
            inbox={data.inbox}
            snoozed={data.snoozed}
            sidebarCollapsed={sidebarCollapsed}
            onToggleSidebar={() => setSidebarCollapsed((v) => !v)}
            onResolve={handleResolveCard}
            onSnooze={handleSnoozeCard}
            onUnsnooze={handleUnsnoozeCard}
            onUiStateChange={handleCardUiState}
            onOpenCard={(cardId) => selectView({ kind: "card", cardId })}
          />
        )}

        {view.kind === "card" && (
          <CardDetailView
            key={view.cardId}
            initialCard={data.cards.find((c) => c.id === view.cardId)}
            initiatives={data.initiatives}
            cardId={view.cardId}
            refreshTick={refreshTick}
            sidebarCollapsed={sidebarCollapsed}
            onToggleSidebar={() => setSidebarCollapsed((v) => !v)}
            onBack={() => selectView({ kind: "chat", mateId: "firstmate" })}
            onOpenCard={(cardId) => selectView({ kind: "card", cardId })}
            onResolve={handleResolveCard}
            onSnooze={handleSnoozeCard}
            onUnsnooze={handleUnsnoozeCard}
            onUiStateChange={handleCardUiState}
            onRefresh={refreshBootstrap}
          />
        )}

        {view.kind === "settings" && (
          <SettingsView
            data={data}
            projectId={view.projectId}
            initialTab={view.tab ?? "general"}
            theme={theme}
            sidebarCollapsed={sidebarCollapsed}
            onToggleSidebar={() => setSidebarCollapsed((v) => !v)}
            onToggleTheme={(next) => setTheme(next)}
            onRefresh={refreshBootstrap}
            onAskFirstMate={handleAskFirstMate}
          />
        )}
        </div>
      </main>

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        lanes={data.config.lanes}
        cards={data.cards}
        theme={theme}
        onSelect={selectView}
        onToggleTheme={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
      />
    </div>
  );
}
