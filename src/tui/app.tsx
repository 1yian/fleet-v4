import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveFleetHome } from "../config/home.ts";
import { Action } from "./components/action.tsx";
import { Box, Span, Text } from "./elements.ts";
import { TextAttributes, type KeyEvent, type VideoRenderable } from "@opentui/core";
import { useCaptainPresence } from "../ui/useCaptainPresence.ts";
import { useKeyboard, usePaste, useRenderer, useSelectionHandler, useTerminalDimensions } from "@opentui/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { cardKey } from "../board/cardIds.ts";
import type { LiveBusEvent, VisualAnnotation } from "../board/types.ts";
import { FleetClient, isDecisionCard } from "./client.ts";
import { MediaContext } from "./components/media.tsx";
import { ChatView } from "./components/chat-view.tsx";
import { HelpDialog, SelectDialog, type DialogOption } from "./components/dialog.tsx";
import { InboxCardPage } from "./components/inbox-card-page.tsx";
import { Sidebar } from "./components/sidebar.tsx";
import { ToastOverlay, type ToastState } from "./components/toast.tsx";
import { WorkerCardPage } from "./components/worker-card-page.tsx";
import { THEME_LIST, THEMES, ThinRuleChars, createSyntaxStyle, loadTheme, saveTheme, type ThemeId } from "./theme.ts";
import type { CardSnapshot, ChatMessage, DecisionCard, LiveStreamState, MainPage } from "./types.ts";
import { cardNumber, copyToClipboard, openExternalUrl, truncateText } from "./utils.ts";

export interface FleetTuiProps {
  readonly apiUrl: string;
  readonly webUrl?: string;
  readonly preview: boolean;
  readonly initialCardId?: string;
  readonly onExit: () => void;
}

type ModalState =
  | { readonly kind: "none" }
  | { readonly kind: "palette" | "sidebar" }
  | { readonly kind: "theme"; readonly preview?: ThemeId }
  | { readonly kind: "help" }
  | { readonly kind: "snooze"; readonly card: DecisionCard };

export function FleetTuiApp(props: FleetTuiProps) {
  const renderer = useRenderer();
  const dimensions = useTerminalDimensions();
  const client = useMemo(() => new FleetClient(props.apiUrl, props.webUrl), [props.apiUrl, props.webUrl]);

  const { afk, change, error, input, sync } = useCaptainPresence(client.apiUrl, props.preview);
  usePaste(input);
  const [modal, setModal] = useState<ModalState>({ kind: "none" });
  const [selectedTheme, setSelectedTheme] = useState(loadTheme);
  const themeId = modal.kind === "theme" && modal.preview ? modal.preview : selectedTheme;
  const theme = THEMES[themeId];
  const syntaxStyle = useMemo(() => createSyntaxStyle(theme, renderer.nativeScene), [themeId, renderer]);

  const [page, setPage] = useState<MainPage>({ kind: "chat" });
  const playing = useRef<VideoRenderable>(null);
  useEffect(() => { playing.current?.pause(); }, [page]);
  const sidebarFlag = join(resolveFleetHome(), "tui-sidebar-collapsed");
  const [sidebarOpen, setSidebarOpen] = useState(() => !existsSync(sidebarFlag));
  const narrow = dimensions.width < 96;
  const showSidebar = !narrow && sidebarOpen;
  const [connected, setConnected] = useState(false);
  const [cards, setCards] = useState<CardSnapshot[]>([]);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [stream, setStream] = useState<LiveStreamState | null>(null);
  const [cardEditing, setCardEditing] = useState(false);
  const [toast, setToast] = useState<ToastState | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toastSeq = useRef(0);
  const initializedRef = useRef(false);

  const showToast = useCallback(
    (message: string, variant: ToastState["variant"] = "info", title?: string) => {
      if (toastTimer.current) clearTimeout(toastTimer.current);
      toastSeq.current += 1;
      setToast({ id: toastSeq.current, message, variant, title });
      toastTimer.current = setTimeout(() => setToast(null), 3200);
    },
    [],
  );

  useEffect(() => {
    return () => {
      if (toastTimer.current) clearTimeout(toastTimer.current);
    };
  }, []);

  const [now, setNow] = useState(Date.now);
  const decisions = useMemo(() => cards.filter(isDecisionCard), [cards]);
  const inboxCards = useMemo(() => decisions.filter(c => !c.snoozeUntil || c.snoozeUntil <= now), [decisions, now]);
  const cardsById = useMemo(() => new Map(cards.map(card => [card.id, card])), [cards]);
  const workers = useMemo(() => cards.filter(c => !isDecisionCard(c)), [cards]);
  const runningCards = useMemo(() => workers.filter(c => c.state === "running"), [workers]);

  useEffect(() => {
    const next = Math.min(...decisions.map(c => c.snoozeUntil ?? 0).filter(t => t > now));
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(next - Date.now(), 2_147_483_647));
    return () => clearTimeout(timer);
  }, [decisions, now]);

  const openCardById = useCallback(
    (rawId: string, list: readonly CardSnapshot[]) => {
      const cardId = cardKey(rawId);
      const found = list.find(c => c.id === cardId);
      if (!found) return showToast(`Card ${cardNumber(cardId)} not found`, "warning");
      setPage(isDecisionCard(found) ? { kind: "inbox", cardId } : { kind: "worker", cardId });
    }, [showToast],
  );

  const applyEvent = useCallback((event: LiveBusEvent) => {
    if (event.type === "presence.changed") {
      sync(event.data.presence as import("../board/presence.ts").Presence);
    } else if (event.type === "chat.stream") {
      const stream = event.data.stream as LiveStreamState;
      if (stream.mateId === "firstmate") setStream(stream);
    } else if (event.type === "chat.message") {
      const msg = event.data.message as ChatMessage;
      if (msg.mateId === "firstmate") {
        setMessages(rows => [...rows.filter(m => m.id !== msg.id), msg].sort((a, b) => a.ts - b.ts).slice(-32));
      }
    } else if (event.data.card) {
      const card = event.data.card as CardSnapshot;
      setCards(rows => {
        if (rows.some(c => c.id === card.id && c.updatedAt > card.updatedAt)) return rows;
        return [card, ...rows.filter(c => c.id !== card.id)].sort((a, b) => b.updatedAt - a.updatedAt);
      });
      setNow(event.ts);
    }
  }, [sync]);

  const pending = useRef<LiveBusEvent[] | null>(null);
  const refreshAll = useCallback(async () => {
    const changes: LiveBusEvent[] = [];
    pending.current = changes;
    try {
      const [boot, chat] = await Promise.all([client.bootstrap(), client.getChat(32)]);
      if (pending.current !== changes) return;
      sync(boot.presence);
      setCards(boot.cards);
      setNow(boot.inboxNow);
      setMessages(chat.messages);
      setStream(chat.stream);
      for (const event of changes) {
        if (event.data.card || event.seq > chat.seq) applyEvent(event);
      }
      if (!initializedRef.current) {
        initializedRef.current = true;
        if (props.initialCardId) {
          openCardById(props.initialCardId, boot.cards);
        }
      }
    } catch (err) {
      if (pending.current === changes) showToast(err instanceof Error ? err.message : "Failed to reach Fleet server", "error", "Connection error");
    } finally {
      if (pending.current === changes) pending.current = null;
    }
  }, [applyEvent, client, openCardById, props.initialCardId, showToast, sync]);

  useEffect(() => client.subscribeEvents(evt => {
    if (evt.kind === "status") {
      setConnected(false);
    } else if (evt.kind === "connected") {
      setConnected(true);
      void refreshAll();
    } else {
      pending.current?.push(evt.event);
      applyEvent(evt.event);
    }
  }), [client, refreshAll, applyEvent]);

  useEffect(() => {
    if (page.kind === "inbox" && !decisions.some(c => c.id === page.cardId)) setPage({ kind: "chat" });
  }, [page, decisions]);

  useSelectionHandler((selection) => {
    const selectedText = selection.getSelectedText();
    if (!selectedText) return;
    copyToClipboard(selectedText);
    showToast("Copied selection to clipboard", "info");
  });

  const handleOpenWeb = useCallback(
    (cardId?: string) => {
      const url = cardId ? client.cardWebUrl(cardId) : client.webUrl;
      copyToClipboard(url);
      const ok = openExternalUrl(url);
      showToast(ok ? `Opened ${url}` : `Copied ${url}`, "info", cardId ? `Web UI ${cardNumber(cardId)}` : "Web UI");
    },
    [client, showToast],
  );

  const handleSendMessage = useCallback(
    async (text: string) => {
      if (props.preview) {
        const fake: ChatMessage = {
          id: `preview-${Date.now()}`,
          mateId: "firstmate",
          role: "user",
          text,
          ts: Date.now(),
        };
        setMessages((prev) => [...prev, fake]);
        showToast("Preview mode: message simulated locally (no server write)", "info", "Preview");
        return;
      }
      try {
        await client.sendChat(text);
      } catch (err) {
        showToast(err instanceof Error ? err.message : "Failed to send message", "error");
      }
    },
    [client, props.preview, showToast],
  );

  const handleInterrupt = useCallback(async () => {
    if (props.preview) {
      setStream(null);
      return;
    }
    try {
      await client.stopChat();
      setStream(null);
      showToast("Interrupted First Mate", "warning");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to interrupt", "error");
    }
  }, [client, props.preview, showToast]);

  const sending = useRef(false);
  const handleSubmitDecision = useCallback(
    async (
      card: DecisionCard,
      reply: string,
      uiState: Record<string, unknown>,
      annotations: readonly VisualAnnotation[],
      mode: "iterate" | "resolve",
    ) => {
      if (props.preview) {
        const pinSummary =
          annotations.length > 0
            ? `${annotations.length} annotation${annotations.length === 1 ? "" : "s"} (${mode}) on ${annotations.map((a) => a.targetLabel).join(", ")}`
            : reply;
        showToast(
          `Preview ${cardNumber(card.id)}: ${truncateText(pinSummary, 88)}`,
          "success",
          annotations.length > 0 ? "Simulated annotations" : "Simulated decision",
        );
        return;
      }
      if (sending.current) return;
      sending.current = true;
      try {
        await client.resolveCard(card.id, {
          promptId: card.cardUi?.promptId,
          reply,
          uiState,
          annotations: annotations.length > 0 ? annotations : undefined,
          mode,
        });
        showToast(
          annotations.length > 0
            ? `Sent ${annotations.length} annotation${annotations.length === 1 ? "" : "s"} on ${cardNumber(card.id)}`
            : `Submitted decision for ${cardNumber(card.id)}`,
          "success",
        );
        setPage(current => current.kind === "inbox" && current.cardId === card.id ? { kind: "chat" } : current);
      } catch (err) {
        showToast(err instanceof Error ? err.message : "Failed to submit decision", "error");
      } finally {
        sending.current = false;
      }
    },
    [client, props.preview, showToast],
  );

  const handleSnoozeChoice = useCallback(
    async (card: DecisionCard, minutes: number | null, reason: string) => {
      setModal({ kind: "none" });
      if (props.preview) {
        showToast(`Preview snooze ${cardNumber(card.id)} (${reason})`, "info", "Simulated snooze");
        return;
      }
      try {
        const until = minutes === null ? null : Date.now() + minutes * 60_000;
        await client.snoozeCard(card.id, until, reason);
        showToast(`Snoozed ${cardNumber(card.id)} (${reason})`, "info");
        setPage(current => current.kind === "inbox" && current.cardId === card.id ? { kind: "chat" } : current);
      } catch (err) {
        showToast(err instanceof Error ? err.message : "Failed to snooze card", "error");
      }
    },
    [client, props.preview, showToast],
  );

  const cycleInboxCard = useCallback(() => {
    if (inboxCards.length === 0) {
      showToast("Inbox is clear", "info");
      return;
    }
    if (page.kind === "inbox") {
      const idx = inboxCards.findIndex((c) => c.id === page.cardId);
      const next = inboxCards[(idx + 1) % inboxCards.length];
      if (next) setPage({ kind: "inbox", cardId: next.id });
      return;
    }
    const first = inboxCards[0];
    if (first) setPage({ kind: "inbox", cardId: first.id });
  }, [inboxCards, page, showToast]);

  const openWorker = () => {
    const first = runningCards[0] ?? workers[0];
    if (first) setPage({ kind: "worker", cardId: first.id });
    else showToast("No workers yet");
  };

  const toggleSidebar = () => {
    if (narrow) {
      setModal({ kind: modal.kind === "sidebar" ? "none" : "sidebar" });
      return;
    }
    setSidebarOpen(!sidebarOpen);
    setModal({ kind: "none" });
    try {
      if (sidebarOpen) {
        mkdirSync(resolveFleetHome(), { recursive: true });
        writeFileSync(sidebarFlag, "");
      } else rmSync(sidebarFlag, { force: true });
    } catch {
      showToast("Could not save sidebar preference", "warning");
    }
  };

  useKeyboard((key: KeyEvent) => {
    input();
    if (key.ctrl && (key.name === "c" || key.name === "q")) {
      key.preventDefault();
      props.onExit();
      return;
    }

    if (key.ctrl && (key.name === "p" || key.name === "k")) {
      key.preventDefault();
      setModal((prev) => (prev.kind === "palette" ? { kind: "none" } : { kind: "palette" }));
      return;
    }

    if (key.ctrl && key.name === "b") {
      key.preventDefault();
      toggleSidebar();
      return;
    }

    if (key.ctrl && key.name === "t") {
      key.preventDefault();
      setModal((prev) => (prev.kind === "theme" ? { kind: "none" } : { kind: "theme" }));
      return;
    }

    if (modal.kind !== "none" || cardEditing) return;

    if (key.name === "f1") {
      key.preventDefault();
      setPage({ kind: "chat" });
      return;
    }
    if (key.name === "f2") {
      key.preventDefault();
      cycleInboxCard();
      return;
    }
    if (key.name === "f3") {
      key.preventDefault();
      openWorker();
      return;
    }

    if (page.kind !== "chat" && key.raw === "?") {
      key.preventDefault();
      setModal({ kind: "help" });
    }
  });

  const setPresence = (action: "afk" | "back") => {
    setModal({ kind: "none" });
    if (props.preview) showToast("Preview mode: AFK status unchanged");
    else void change({ action });
  };
  const commands: DialogOption[] = [
    {
      id: "inbox", title: "/inbox", description: "Open the next decision",
      onSelect: () => { setModal({ kind: "none" }); cycleInboxCard(); },
    },
    {
      id: "annotate", title: "/annotate", description: "Pin feedback on the first Inbox card",
      onSelect: () => {
        setModal({ kind: "none" });
        const first = inboxCards[0];
        if (first) setPage({ kind: "inbox", cardId: first.id, annotate: true });
        else showToast("Inbox is clear");
      },
    },
    {
      id: "theme", title: "/theme", description: "Switch theme",
      onSelect: () => setModal({ kind: "theme" }),
    },
    {
      id: "web", title: "/web", description: "Open Fleet Web UI",
      onSelect: () => {
        setModal({ kind: "none" });
        handleOpenWeb(page.kind === "chat" ? undefined : page.cardId);
      },
    },
    { id: "afk", title: "/afk", description: "Go AFK until your next input", onSelect: () => setPresence("afk") },
    { id: "back", title: "/back", description: "End AFK mode", onSelect: () => setPresence("back") },
  ];

  const paletteOptions = () => {
    const items: DialogOption[] = [
      {
        id: "page-chat",
        category: "Main",
        title: "First Mate Chat",
        description: "Return to conversation & prompt",
        current: page.kind === "chat",
        onSelect: () => {
          setPage({ kind: "chat" });
          setModal({ kind: "none" });
        },
      },
    ];

    for (const c of decisions) {
      items.push({
        id: `inbox-${c.id}`,
        category: inboxCards.includes(c) ? "Inbox" : "Snoozed",
        title: `${cardNumber(c.id)} ${c.title}`,
        description: c.project ?? "needs you",
        current: page.kind === "inbox" && page.cardId === c.id,
        onSelect: () => {
          setPage({ kind: "inbox", cardId: c.id });
          setModal({ kind: "none" });
        },
      });
    }

    for (const c of workers) {
      items.push({
        id: `worker-${c.id}`,
        category: "Workers",
        title: `${cardNumber(c.id)} ${c.title}`,
        description: c.project ?? c.state,
        current: page.kind === "worker" && page.cardId === c.id,
        onSelect: () => {
          setPage({ kind: "worker", cardId: c.id });
          setModal({ kind: "none" });
        },
      });
    }

    if (modal.kind === "sidebar") return items;

    items.push(
      {
        id: "toggle-sidebar",
        category: "View",
        title: showSidebar ? "Hide sidebar" : "Show sidebar",
        onSelect: toggleSidebar,
      },
      ...commands.filter(c => page.kind === "chat" || c.id !== "annotate").map(c => ({ ...c, category: "Actions" })),
      {
        id: "refresh",
        category: "Actions",
        title: "Refresh data from server",
        onSelect: () => {
          setModal({ kind: "none" });
          void refreshAll();
          showToast("Refreshing Fleet snapshot", "info");
        },
      },
      {
        id: "help",
        category: "Help",
        title: "Keyboard shortcuts",
        onSelect: () => setModal({ kind: "help" }),
      },
      {
        id: "quit",
        category: "System",
        title: "Quit Fleet TUI",
        onSelect: () => props.onExit(),
      },
    );

    return items;
  };

  const themeOptions = useMemo<DialogOption[]>(
    () =>
      THEME_LIST.map((t) => ({
        id: t.id,
        category: "Themes",
        title: t.name,
        current: t.id === themeId,
        onHighlight: () => setModal({ kind: "theme", preview: t.id }),
        onSelect: () => {
          setSelectedTheme(t.id);
          setModal({ kind: "none" });
          try {
            saveTheme(t.id);
            showToast(`Theme switched to ${t.name}`, "info");
          } catch {
            showToast(`Could not save ${t.name}. Applied for this session only.`, "warning");
          }
        },
      })),
    [themeId, showToast],
  );

  const activeInboxCard =
    page.kind === "inbox" ? decisions.find((c) => c.id === page.cardId) ?? null : null;
  const activeWorkerCard =
    page.kind === "worker" ? cards.find((c) => c.id === page.cardId) ?? null : null;

  const chat = () => setPage({ kind: "chat" });
  const jump = (id: string) => cardsById.has(cardKey(id)) ? openCardById(id, cards) : handleOpenWeb(cardKey(id));

  return (
    <Box
      onMouseDown={input}
      onMouseScroll={input}
      width={dimensions.width}
      height={dimensions.height}
      flexDirection="column"
      backgroundColor={theme.background}
      position="relative"
    >
      <Box
        height={2}
        width="100%"
        flexShrink={0}
        backgroundColor={theme.background}
        border={["bottom"]}
        borderColor={theme.borderSubtle}
        customBorderChars={ThinRuleChars}
        paddingLeft={2}
        paddingRight={2}
        flexDirection="row"
        justifyContent="space-between"
        alignItems="center"
      >
        <Box flexDirection="row" gap={narrow ? 0 : 1} alignItems="center">
          {!narrow && <Text fg={theme.text} attributes={TextAttributes.BOLD} onMouseUp={chat} marginRight={2}>fleet</Text>}
          <Action theme={theme} quiet active={page.kind === "chat"} label="Chat" onClick={chat} />
          <Action theme={theme} quiet active={page.kind === "inbox"} label={narrow ? "Inbox" : `Inbox ${inboxCards.length}`} onClick={cycleInboxCard} />
          <Action theme={theme} quiet active={page.kind === "worker"} label={narrow ? "Workers" : `Workers ${runningCards.length}`} onClick={openWorker} />
        </Box>
        <Box flexDirection="row" gap={1} alignItems="center">
          {error ? <Text fg={theme.error}>AFK error</Text> : afk ? <Text fg={theme.warning}>AFK</Text> : null}
          <Action theme={theme} label="Search" onClick={() => setModal({ kind: "palette" })} />
          <Action theme={theme} label={narrow ? "Sidebar" : showSidebar ? "Hide sidebar ›" : "‹ Show sidebar"} onClick={toggleSidebar} />
          {(!narrow || !connected || props.preview) && (
            <Text fg={connected ? theme.success : theme.warning}>
              ● <Span fg={theme.textMuted}>{props.preview ? "preview" : connected ? "live" : "offline"}</Span>
            </Text>
          )}
        </Box>
      </Box>

      <MediaContext.Provider value={{ client, playing }}>
        <Box flexGrow={1} minHeight={0} minWidth={0} flexDirection="row">
          <ChatView
            theme={theme}
            syntaxStyle={syntaxStyle}
            visible={page.kind === "chat"}
            messages={messages}
            stream={stream}
            promptFocused={page.kind === "chat" && modal.kind === "none"}
            cards={cardsById}
            onJumpCard={jump}
            onOpenWeb={handleOpenWeb}
            commands={commands}
            onSendMessage={text => void handleSendMessage(text)}
            onInterrupt={() => void handleInterrupt()}
          />
          {page.kind === "inbox" && activeInboxCard ? (
            <InboxCardPage
              theme={theme}
              syntaxStyle={syntaxStyle}
              key={`${activeInboxCard.id}:${activeInboxCard.cardUi?.promptId ?? ""}`}
              card={activeInboxCard}
              initialAnnotate={page.annotate}
              active={modal.kind === "none"}
              onBackToChat={() => setPage({ kind: "chat" })}
              onSubmitDecision={(card, reply, uiState, annotations, mode) =>
                void handleSubmitDecision(card, reply, uiState, annotations, mode)
              }
              onOpenWeb={(id) => handleOpenWeb(id)}
              onSnooze={(card) => setModal({ kind: "snooze", card })}
              cards={cardsById}
              onJumpCard={jump}
              onEditingChange={setCardEditing}
            />
          ) : page.kind === "worker" && activeWorkerCard ? (
            <WorkerCardPage
              theme={theme}
              syntaxStyle={syntaxStyle}
              client={client}
              key={activeWorkerCard.id}
              card={activeWorkerCard}
              active={modal.kind === "none"}
              onBackToChat={() => setPage({ kind: "chat" })}
              onOpenInboxCard={(cardId) => setPage({ kind: "inbox", cardId })}
              onOpenWeb={(id) => handleOpenWeb(id)}
            />
          ) : null}

          {showSidebar ? (
            <Sidebar
              theme={theme}
              cards={workers}
              inbox={inboxCards}
              page={page}
              onSelectInboxCard={(cardId) => setPage({ kind: "inbox", cardId })}
              onSelectWorkerCard={(cardId) => setPage({ kind: "worker", cardId })}
            />
          ) : null}
        </Box>
      </MediaContext.Provider>

      {modal.kind === "palette" || modal.kind === "sidebar" ? (
        <SelectDialog
          title={modal.kind === "sidebar" ? "Sidebar" : "Search"}
          placeholder={modal.kind === "sidebar" ? "Find a card..." : "Search commands, inbox, or workers..."}
          options={paletteOptions()}
          theme={theme}
          width={dimensions.width}
          height={dimensions.height}
          onClose={() => setModal({ kind: "none" })}
        />
      ) : null}

      {modal.kind === "theme" ? (
        <SelectDialog
          title="Themes"
          placeholder="Search themes..."
          options={themeOptions}
          theme={theme}
          width={dimensions.width}
          height={dimensions.height}
          onClose={() => setModal({ kind: "none" })}
        />
      ) : null}

      {modal.kind === "snooze" ? (
        <SelectDialog
          title={`Snooze ${cardNumber(modal.card.id)}`}
          placeholder="Pick snooze duration..."
          options={[
            { id: "30m", title: "30 minutes", onSelect: () => void handleSnoozeChoice(modal.card, 30, "30m") },
            { id: "2h", title: "2 hours", onSelect: () => void handleSnoozeChoice(modal.card, 120, "2h") },
            {
              id: "tomorrow",
              title: "Tomorrow morning (16h)",
              onSelect: () => void handleSnoozeChoice(modal.card, 960, "tomorrow"),
            },
            { id: "clear", title: "Clear snooze", onSelect: () => void handleSnoozeChoice(modal.card, null, "cleared") },
          ]}
          theme={theme}
          width={dimensions.width}
          height={dimensions.height}
          onClose={() => setModal({ kind: "none" })}
        />
      ) : null}

      {modal.kind === "help" ? (
        <HelpDialog
          theme={theme}
          width={dimensions.width}
          height={dimensions.height}
          onClose={() => setModal({ kind: "none" })}
        />
      ) : null}

      <ToastOverlay toast={toast} theme={theme} maxWidth={dimensions.width} onDismiss={() => setToast(null)} />
    </Box>
  );
}
