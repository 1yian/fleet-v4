import { useCallback, useEffect, useState } from "react";
import { Menu, Search } from "lucide-react";
import { api } from "./api.ts";
import type { BootstrapPayload, ChatMessage, LiveBusEvent, LiveStreamState } from "./types.ts";
import { Sidebar, type NavView } from "./components/Sidebar.tsx";
import { RightPulse } from "./components/RightPulse.tsx";
import { ChatView } from "./components/ChatView.tsx";
import { InboxView } from "./components/InboxView.tsx";
import { CardDetailView } from "./components/CardDetailView.tsx";
import { ReposView } from "./components/ReposView.tsx";
import { MemoryView } from "./components/MemoryView.tsx";
import { SystemView } from "./components/SystemView.tsx";
import { CommandPalette } from "./components/CommandPalette.tsx";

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

  const [chatHistory, setChatHistory] = useState<Record<string, ChatMessage[]>>({});
  const [charters, setCharters] = useState<Record<string, string>>({});
  const [streaming, setStreaming] = useState<
    Record<string, { busy: boolean; text: string; tools: Array<{ name: string; done?: boolean }> }>
  >({});
  const [refreshTick, setRefreshTick] = useState(0);
  const [sseConnected, setSseConnected] = useState(false);

  const refreshBootstrap = useCallback(async () => {
    try {
      const b = await api.bootstrap();
      setData(b);
      setError(null);
      setRefreshTick((t) => t + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const loadMateChat = useCallback(async (mateId: string) => {
    const chatRes = await api.getChat(mateId);
    setChatHistory((prev) => ({ ...prev, [mateId]: chatRes.messages }));
    setCharters((prev) => ({ ...prev, [mateId]: chatRes.charter }));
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
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    const es = new EventSource("/api/events");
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
                tools: stream.activeTools.map((t) => ({ name: t.name, done: t.status === "done" })),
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
        void refreshBootstrap();
      } catch {
        return;
      }
    };
    es.onopen = () => setSseConnected(true);
    es.onerror = () => setSseConnected(false);
    es.addEventListener("connected", () => setSseConnected(true));
    es.addEventListener("fleet", handleEvent as EventListener);
    es.onmessage = handleEvent;
    return () => {
      setSseConnected(false);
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
    setStreaming((prev) => ({ ...prev, [mateId]: { busy: true, text: "", tools: [] } }));
    try {
      await api.sendChat(mateId, text);
      await Promise.all([loadMateChat(mateId), refreshBootstrap()]);
    } finally {
      setStreaming((prev) => ({ ...prev, [mateId]: { busy: false, text: "", tools: [] } }));
    }
  };

  const handleResolveCard = async (
    cardId: string,
    payload: { actionId?: string; reply?: string; uiState?: Record<string, unknown> },
  ) => {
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

  const handleCreateLane = async (name: string) => {
    const id = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "");
    if (!id) return;
    await api.saveLane({ id, name, description: "", allowedRepos: [], tier: "default" });
    await refreshBootstrap();
    setView({ kind: "chat", mateId: id });
  };

  if (error && !data) {
    return (
      <div className="h-screen flex items-center justify-center bg-[var(--bg-canvas)] text-sm text-rose-400">
        Failed to connect to Fleet server: {error}
      </div>
    );
  }

  if (!data) {
    return (
      <div className="h-screen flex items-center justify-center bg-[var(--bg-canvas)] text-xs text-[var(--text-muted)]">
        Connecting to Fleet...
      </div>
    );
  }

  const activeMateId = view.kind === "chat" ? view.mateId : "firstmate";
  const activeLane = data.config.lanes.find((l) => l.id === activeMateId);
  const activeMateName = activeMateId === "firstmate" ? "First Mate" : activeLane?.name ?? activeMateId;
  const mateHeldCards = data.inbox.filter((c) =>
    activeMateId === "firstmate" ? true : c.mate === activeMateId,
  );
  const mateStream = streaming[activeMateId] ?? { busy: false, text: "", tools: [] };

  const selectView = (next: NavView) => {
    setView(next);
    setMobileNavOpen(false);
  };

  return (
    <div className="h-screen w-screen overflow-hidden flex flex-col md:flex-row bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      <div className="md:hidden h-12 shrink-0 px-3 border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)] flex items-center justify-between">
        <button
          type="button"
          onClick={() => setMobileNavOpen(true)}
          className="inline-flex items-center gap-2 rounded-lg px-2 py-1 text-[13px] font-semibold text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
        >
          <Menu className="h-4 w-4 text-[var(--text-secondary)]" />
          <span className="h-5 w-5 rounded-md bg-[var(--accent-bg)] text-[var(--accent-fg)] flex items-center justify-center text-[11px] font-semibold">
            F
          </span>
          <span>Fleet</span>
        </button>
        <div className="flex items-center gap-2">
          {data.pulse.needsYou > 0 && (
            <button
              type="button"
              onClick={() => selectView({ kind: "inbox" })}
              className="rounded-full bg-amber-500/20 px-2 py-0.5 text-[11px] font-medium text-amber-600 dark:text-amber-400"
            >
              {data.pulse.needsYou} Inbox
            </button>
          )}
          <button
            type="button"
            onClick={() => setPaletteOpen(true)}
            className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1.5 text-[var(--text-muted)]"
          >
            <Search className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <div className="hidden md:block h-full shrink-0">
        <Sidebar
          view={view}
          onSelect={selectView}
          pulse={data.pulse}
          lanes={data.config.lanes}
          cards={data.cards}
          theme={theme}
          sseConnected={sseConnected}
          onToggleTheme={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
          onOpenPalette={() => setPaletteOpen(true)}
          onCreateLane={handleCreateLane}
        />
      </div>

      {mobileNavOpen && (
        <div
          className="md:hidden fixed inset-0 z-40 flex bg-black/60 backdrop-blur-[2px]"
          onClick={() => setMobileNavOpen(false)}
        >
          <div className="h-full" onClick={(e) => e.stopPropagation()}>
            <Sidebar
              view={view}
              onSelect={selectView}
              pulse={data.pulse}
              lanes={data.config.lanes}
              cards={data.cards}
              theme={theme}
              sseConnected={sseConnected}
              onToggleTheme={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
              onOpenPalette={() => {
                setMobileNavOpen(false);
                setPaletteOpen(true);
              }}
              onCreateLane={handleCreateLane}
            />
          </div>
        </div>
      )}

      <main className="flex-1 min-w-0 min-h-0 flex flex-col">
        {view.kind === "chat" && (
          <ChatView
            mateId={activeMateId}
            mateName={activeMateName}
            messages={chatHistory[activeMateId] ?? []}
            streamingText={mateStream.text}
            streamingTools={mateStream.tools}
            busy={mateStream.busy}
            heldCards={mateHeldCards}
            charter={charters[activeMateId] ?? ""}
            onSend={(text) => handleSendChat(activeMateId, text)}
            onSaveCharter={async (content) => {
              await api.saveCharter(activeMateId, content);
              setCharters((p) => ({ ...p, [activeMateId]: content }));
            }}
            onCompact={async () => {
              await api.compactChat(activeMateId);
            }}
            onDream={async () => {
              await api.dreamChat(activeMateId);
            }}
            onChatUiState={async (messageId, patch) => {
              await api.patchChatUiState(activeMateId, messageId, patch);
            }}
            onResolveCard={handleResolveCard}
            onSnoozeCard={handleSnoozeCard}
            onUnsnoozeCard={handleUnsnoozeCard}
            onCardUiState={handleCardUiState}
            onOpenCard={(cardId) => setView({ kind: "card", cardId })}
          />
        )}

        {view.kind === "inbox" && (
          <InboxView
            inbox={data.inbox}
            snoozed={data.snoozed}
            onResolve={handleResolveCard}
            onSnooze={handleSnoozeCard}
            onUnsnooze={handleUnsnoozeCard}
            onUiStateChange={handleCardUiState}
            onOpenCard={(cardId) => setView({ kind: "card", cardId })}
          />
        )}

        {view.kind === "card" && (
          <CardDetailView
            cardId={view.cardId}
            onResolve={handleResolveCard}
            onSnooze={handleSnoozeCard}
            onUnsnooze={handleUnsnoozeCard}
            onUiStateChange={handleCardUiState}
            onOpenCard={(cardId) => setView({ kind: "card", cardId })}
            refreshTick={refreshTick}
          />
        )}

        {view.kind === "repos" && (
          <ReposView repos={data.config.repos} secrets={data.secrets} onRefresh={refreshBootstrap} />
        )}

        {view.kind === "memory" && <MemoryView lanes={data.config.lanes} />}

        {view.kind === "system" && (
          <SystemView
            accounts={data.accounts}
            jev={data.jev}
            scrubber={data.scrubber}
            sandbox={data.sandbox}
            semaphore={data.semaphore}
          />
        )}
      </main>

      <div className="hidden lg:block h-full">
        <RightPulse
          pulse={data.pulse}
          inbox={data.inbox}
          events={data.recentEvents}
          accounts={data.accounts}
          jev={data.jev}
          scrubber={data.scrubber}
          onJumpCard={(cardId) => setView({ kind: "card", cardId })}
          onOpenInbox={() => setView({ kind: "inbox" })}
        />
      </div>

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        lanes={data.config.lanes}
        cards={data.cards}
        theme={theme}
        onSelect={setView}
        onToggleTheme={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
      />
    </div>
  );
}
