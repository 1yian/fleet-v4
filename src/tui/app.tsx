import { TextAttributes, type KeyEvent } from "@opentui/core";
import { useKeyboard, useRenderer, useSelectionHandler, useTerminalDimensions } from "@opentui/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FleetClient, isDecisionCard } from "./client.ts";
import type { CardSnapshot, ChatMessage, DecisionCard, LiveStreamState, TuiView } from "./types.ts";
import { BoardView } from "./components/board-view.tsx";
import { ChatView } from "./components/chat-view.tsx";
import { HelpDialog, SelectDialog, type DialogOption } from "./components/dialog.tsx";
import { InboxView } from "./components/inbox-view.tsx";
import { SIDEBAR_WIDTH, Sidebar } from "./components/sidebar.tsx";
import { ToastOverlay, type ToastState } from "./components/toast.tsx";
import { THEME_LIST, THEMES, ThinRuleChars, createSyntaxStyle, type ThemeId } from "./theme.ts";
import { cardNumber, copyToClipboard, openExternalUrl } from "./utils.ts";

export interface FleetTuiProps {
  readonly apiUrl: string;
  readonly webUrl?: string;
  readonly preview: boolean;
  readonly initialView?: TuiView;
  readonly initialCardId?: string;
  readonly onExit: () => void;
}

type ModalState =
  | { readonly kind: "none" }
  | { readonly kind: "palette" }
  | { readonly kind: "theme" }
  | { readonly kind: "help" }
  | { readonly kind: "snooze"; readonly card: DecisionCard };

export function FleetTuiApp(props: FleetTuiProps) {
  const renderer = useRenderer();
  const dimensions = useTerminalDimensions();
  const client = useMemo(() => new FleetClient(props.apiUrl, props.webUrl), [props.apiUrl, props.webUrl]);

  const [themeId, setThemeId] = useState<ThemeId>("opencode");
  const theme = THEMES[themeId];
  const syntaxStyle = useMemo(() => createSyntaxStyle(theme, renderer.nativeScene), [themeId, renderer]);

  const [view, setView] = useState<TuiView>(props.initialView ?? "chat");
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [connected, setConnected] = useState(false);
  const [cards, setCards] = useState<CardSnapshot[]>([]);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [stream, setStream] = useState<LiveStreamState | null>(null);
  const [selectedInboxId, setSelectedInboxId] = useState<string | null>(props.initialCardId ?? null);
  const [selectedBoardId, setSelectedBoardId] = useState<string | null>(props.initialCardId ?? null);
  const [modal, setModal] = useState<ModalState>({ kind: "none" });
  const [inboxEditing, setInboxEditing] = useState(false);
  const [toast, setToast] = useState<ToastState | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toastSeq = useRef(0);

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

  const inboxCards = useMemo(() => cards.filter(isDecisionCard), [cards]);
  const runningCount = useMemo(() => cards.filter((c) => c.state === "running").length, [cards]);

  const refreshAll = useCallback(async () => {
    try {
      const [boot, chat] = await Promise.all([client.bootstrap(), client.getChat(32)]);
      setCards(boot.cards);
      setMessages(chat.messages);
      setStream(chat.stream);
      setConnected(true);
      if (props.initialCardId) {
        const norm = props.initialCardId.startsWith("#") ? `c-${props.initialCardId.slice(1)}` : props.initialCardId;
        const found = boot.cards.find((c) => c.id === norm);
        if (found) {
          if (isDecisionCard(found)) {
            setSelectedInboxId(found.id);
            if (!props.initialView) setView("inbox");
          } else {
            setSelectedBoardId(found.id);
            if (!props.initialView) setView("board");
          }
        }
      }
    } catch (err) {
      setConnected(false);
      showToast(err instanceof Error ? err.message : "Failed to reach Fleet server", "error", "Connection error");
    }
  }, [client, props.initialCardId, props.initialView, showToast]);

  useEffect(() => {
    void refreshAll();
    const unsub = client.subscribeEvents((evt) => {
      if (evt.kind === "status") {
        setConnected(evt.connected);
        return;
      }
      if (evt.kind === "connected") {
        setConnected(true);
        return;
      }
      const ev = evt.event;
      const data = ev.data ?? {};
      const mateId = typeof data["mateId"] === "string" ? data["mateId"] : "";
      if (ev.type === "chat:delta" && mateId === "firstmate") {
        const delta = typeof data["delta"] === "string" ? data["delta"] : "";
        setStream((prev) => ({
          mateId: "firstmate",
          busy: true,
          partialText: (prev?.partialText ?? "") + delta,
          activeTools: prev?.activeTools ?? [],
          startedAt: prev?.startedAt ?? Date.now(),
        }));
        return;
      }
      if (ev.type === "chat:tool" && mateId === "firstmate") {
        const name = typeof data["name"] === "string" ? data["name"] : "tool";
        setStream((prev) => ({
          mateId: "firstmate",
          busy: true,
          partialText: prev?.partialText ?? "",
          activeTools: [...(prev?.activeTools ?? []), { name, input: data["input"] }],
          startedAt: prev?.startedAt ?? Date.now(),
        }));
        return;
      }
      if (ev.type === "chat:done" && mateId === "firstmate") {
        setStream(null);
        void client
          .getChat(32)
          .then((chat) => {
            setMessages(chat.messages);
            setStream(chat.stream);
          })
          .catch(() => undefined);
        return;
      }
      if (ev.type === "card:updated" || ev.type === "card:created" || ev.type === "card:removed" || ev.type === "pulse") {
        void client
          .bootstrap()
          .then((boot) => setCards(boot.cards))
          .catch(() => undefined);
      }
    });
    return unsub;
  }, [client, refreshAll]);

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
        const chat = await client.getChat(32);
        setMessages(chat.messages);
        setStream(chat.stream);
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

  const handleSubmitDecision = useCallback(
    async (card: DecisionCard, reply: string, uiState: Record<string, unknown>) => {
      if (props.preview) {
        showToast(`Preview submit for ${cardNumber(card.id)}: ${reply.slice(0, 72)}`, "success", "Simulated decision");
        return;
      }
      try {
        await client.resolveCard(card.id, { promptId: card.cardUi?.promptId, reply, uiState });
        showToast(`Submitted decision for ${cardNumber(card.id)}`, "success");
        const boot = await client.bootstrap();
        setCards(boot.cards);
      } catch (err) {
        showToast(err instanceof Error ? err.message : "Failed to submit decision", "error");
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
        const boot = await client.bootstrap();
        setCards(boot.cards);
      } catch (err) {
        showToast(err instanceof Error ? err.message : "Failed to snooze card", "error");
      }
    },
    [client, props.preview, showToast],
  );

  const typingActive = modal.kind !== "none" || view === "chat" || inboxEditing;

  useKeyboard((key: KeyEvent) => {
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
      setSidebarOpen((prev) => !prev);
      return;
    }

    if (key.ctrl && key.name === "t") {
      key.preventDefault();
      setModal((prev) => (prev.kind === "theme" ? { kind: "none" } : { kind: "theme" }));
      return;
    }

    if (key.ctrl && key.name === "1") {
      key.preventDefault();
      setView("chat");
      return;
    }
    if (key.ctrl && key.name === "2") {
      key.preventDefault();
      setView("inbox");
      return;
    }
    if (key.ctrl && key.name === "3") {
      key.preventDefault();
      setView("board");
      return;
    }

    if (key.name === "escape" && modal.kind === "none" && view === "chat" && stream?.busy) {
      key.preventDefault();
      void handleInterrupt();
      return;
    }

    if (key.name === "f1") {
      key.preventDefault();
      setView("chat");
      return;
    }
    if (key.name === "f2") {
      key.preventDefault();
      setView("inbox");
      return;
    }
    if (key.name === "f3") {
      key.preventDefault();
      setView("board");
      return;
    }

    if (modal.kind !== "none" || inboxEditing) return;

    if (view !== "chat") {
      if (key.raw === "1") {
        key.preventDefault();
        setView("chat");
        return;
      }
      if (key.raw === "2") {
        key.preventDefault();
        setView("inbox");
        return;
      }
      if (key.raw === "3") {
        key.preventDefault();
        setView("board");
        return;
      }
      if (key.raw === "?") {
        key.preventDefault();
        setModal({ kind: "help" });
        return;
      }
      if (key.raw === "q") {
        key.preventDefault();
        props.onExit();
        return;
      }
    }
  });

  const paletteOptions = useMemo<DialogOption[]>(() => {
    const items: DialogOption[] = [
      {
        id: "view-chat",
        category: "Navigation",
        title: "First Mate Chat",
        description: "Open conversation and live prompt",
        shortcut: "ctrl+1",
        current: view === "chat",
        onSelect: () => {
          setView("chat");
          setModal({ kind: "none" });
        },
      },
      {
        id: "view-inbox",
        category: "Navigation",
        title: "Inbox Decisions",
        description: `${inboxCards.length} waiting for your input`,
        shortcut: "ctrl+2",
        current: view === "inbox",
        onSelect: () => {
          setView("inbox");
          setModal({ kind: "none" });
        },
      },
      {
        id: "view-board",
        category: "Navigation",
        title: "Live Board",
        description: `${cards.length} cards, ${runningCount} running`,
        shortcut: "ctrl+3",
        current: view === "board",
        onSelect: () => {
          setView("board");
          setModal({ kind: "none" });
        },
      },
      {
        id: "toggle-sidebar",
        category: "View",
        title: sidebarOpen ? "Hide sidebar" : "Show sidebar",
        shortcut: "ctrl+b",
        onSelect: () => {
          setSidebarOpen((v) => !v);
          setModal({ kind: "none" });
        },
      },
      {
        id: "switch-theme",
        category: "View",
        title: "Switch theme",
        description: theme.name,
        shortcut: "ctrl+t",
        onSelect: () => setModal({ kind: "theme" }),
      },
      {
        id: "open-web",
        category: "Actions",
        title: "Open Fleet Web UI",
        description: client.webUrl,
        shortcut: "o",
        onSelect: () => {
          setModal({ kind: "none" });
          handleOpenWeb(view === "inbox" ? selectedInboxId ?? undefined : view === "board" ? selectedBoardId ?? undefined : undefined);
        },
      },
      {
        id: "refresh",
        category: "Actions",
        title: "Refresh data from server",
        onSelect: () => {
          setModal({ kind: "none" });
          void refreshAll();
          showToast("Refreshed Fleet snapshot", "info");
        },
      },
      {
        id: "help",
        category: "Help",
        title: "Keyboard shortcuts",
        shortcut: "?",
        onSelect: () => setModal({ kind: "help" }),
      },
      {
        id: "quit",
        category: "System",
        title: "Quit Fleet TUI",
        shortcut: "ctrl+q",
        onSelect: () => props.onExit(),
      },
    ];

    for (const c of inboxCards.slice(0, 6)) {
      items.push({
        id: `jump-${c.id}`,
        category: "Needs you",
        title: `${cardNumber(c.id)} ${c.title}`,
        description: c.project ?? undefined,
        onSelect: () => {
          setSelectedInboxId(c.id);
          setView("inbox");
          setModal({ kind: "none" });
        },
      });
    }

    return items;
  }, [
    view,
    inboxCards,
    cards.length,
    runningCount,
    sidebarOpen,
    theme.name,
    client.webUrl,
    handleOpenWeb,
    selectedInboxId,
    selectedBoardId,
    refreshAll,
    showToast,
    props,
  ]);

  const themeOptions = useMemo<DialogOption[]>(
    () =>
      THEME_LIST.map((t) => ({
        id: t.id,
        category: "Themes",
        title: t.name,
        current: t.id === themeId,
        onHighlight: () => setThemeId(t.id),
        onSelect: () => {
          setThemeId(t.id);
          setModal({ kind: "none" });
          showToast(`Theme switched to ${t.name}`, "info");
        },
      })),
    [themeId, showToast],
  );

  const showSidebar = sidebarOpen && view === "chat" && dimensions.width >= 108;
  const serverLabel = client.apiUrl.replace(/^https?:\/\//u, "");

  return (
    <box
      width={dimensions.width}
      height={dimensions.height}
      flexDirection="column"
      backgroundColor={theme.background}
      position="relative"
    >
      <box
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
        <box flexDirection="row" gap={2} alignItems="center">
          <text fg={theme.text} attributes={TextAttributes.BOLD}>
            fleet
          </text>
          {(
            [
              { id: "chat", label: "Chat", count: 0 },
              { id: "inbox", label: "Inbox", count: inboxCards.length },
              { id: "board", label: "Board", count: runningCount },
            ] as const
          ).map((item) => {
            const active = view === item.id;
            return (
              <box
                key={item.id}
                paddingLeft={1}
                paddingRight={1}
                backgroundColor={active ? theme.backgroundElement : "transparent"}
                onMouseUp={() => setView(item.id)}
              >
                <text
                  fg={active ? theme.text : theme.textMuted}
                  attributes={active ? TextAttributes.BOLD : undefined}
                >
                  {item.label}
                  {item.count > 0 ? (
                    <span fg={item.id === "inbox" ? theme.primary : theme.secondary}> {item.count}</span>
                  ) : null}
                </text>
              </box>
            );
          })}
        </box>

        <box flexDirection="row" gap={2} alignItems="center">
          <text fg={theme.textMuted} onMouseUp={() => setModal({ kind: "theme" })}>
            {theme.name.toLowerCase()}
          </text>
          <text fg={connected ? theme.success : theme.warning}>
            ● <span fg={theme.textMuted}>{props.preview ? "preview" : connected ? "connected" : "offline"}</span>
          </text>
          <text fg={theme.textMuted} onMouseUp={() => setModal({ kind: "palette" })}>
            <span fg={theme.text}>ctrl+p</span>
          </text>
        </box>
      </box>

      <box flexGrow={1} minHeight={0} minWidth={0} flexDirection="row">
        {view === "chat" ? (
          <ChatView
            theme={theme}
            syntaxStyle={syntaxStyle}
            messages={messages}
            stream={stream}
            promptFocused={modal.kind === "none"}
            preview={props.preview}
            connected={connected}
            serverLabel={serverLabel}
            onSendMessage={(text) => void handleSendMessage(text)}
            onInterrupt={() => void handleInterrupt()}
            onOpenPalette={() => setModal({ kind: "palette" })}
          />
        ) : view === "inbox" ? (
          <InboxView
            theme={theme}
            syntaxStyle={syntaxStyle}
            cards={inboxCards}
            selectedCardId={selectedInboxId}
            active={modal.kind === "none"}
            preview={props.preview}
            onSelectCard={setSelectedInboxId}
            onSubmitDecision={(card, reply, uiState) => void handleSubmitDecision(card, reply, uiState)}
            onOpenWeb={(id) => handleOpenWeb(id)}
            onSnooze={(card) => setModal({ kind: "snooze", card })}
            onJumpBoardCard={(cardId) => {
              setSelectedBoardId(cardId);
              setView("board");
            }}
            onEditingChange={setInboxEditing}
          />
        ) : (
          <BoardView
            theme={theme}
            syntaxStyle={syntaxStyle}
            client={client}
            cards={cards}
            selectedCardId={selectedBoardId}
            active={modal.kind === "none"}
            onSelectCard={setSelectedBoardId}
            onOpenInboxCard={(cardId) => {
              setSelectedInboxId(cardId);
              setView("inbox");
            }}
            onOpenWeb={(id) => handleOpenWeb(id)}
          />
        )}

        {showSidebar ? (
          <Sidebar
            theme={theme}
            cards={cards}
            connected={connected}
            preview={props.preview}
            serverLabel={serverLabel}
            activeCardId={selectedInboxId ?? selectedBoardId}
            onSelectInboxCard={(cardId) => {
              setSelectedInboxId(cardId);
              setView("inbox");
            }}
            onSelectBoardCard={(cardId) => {
              setSelectedBoardId(cardId);
              setView("board");
            }}
          />
        ) : null}
      </box>

      {modal.kind === "palette" ? (
        <SelectDialog
          title="Commands"
          placeholder="Search commands or cards..."
          options={paletteOptions}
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
            {
              id: "30m",
              title: "30 minutes",
              onSelect: () => void handleSnoozeChoice(modal.card, 30, "30m"),
            },
            {
              id: "2h",
              title: "2 hours",
              onSelect: () => void handleSnoozeChoice(modal.card, 120, "2h"),
            },
            {
              id: "tomorrow",
              title: "Tomorrow morning (16h)",
              onSelect: () => void handleSnoozeChoice(modal.card, 960, "tomorrow"),
            },
            {
              id: "clear",
              title: "Clear snooze",
              onSelect: () => void handleSnoozeChoice(modal.card, null, "cleared"),
            },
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

      <ToastOverlay
        toast={toast}
        theme={theme}
        maxWidth={dimensions.width}
        onDismiss={() => setToast(null)}
      />

      {!typingActive && dimensions.width < 108 && showSidebar ? (
        <box width={SIDEBAR_WIDTH} />
      ) : null}
    </box>
  );
}
