import { TextAttributes, type KeyEvent } from "@opentui/core";
import { useKeyboard, useRenderer, useSelectionHandler, useTerminalDimensions } from "@opentui/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { VisualAnnotation } from "../board/types.ts";
import { FleetClient, isDecisionCard } from "./client.ts";
import { ChatView } from "./components/chat-view.tsx";
import { HelpDialog, SelectDialog, type DialogOption } from "./components/dialog.tsx";
import { InboxCardPage } from "./components/inbox-card-page.tsx";
import { Sidebar } from "./components/sidebar.tsx";
import { ToastOverlay, type ToastState } from "./components/toast.tsx";
import { WorkerCardPage } from "./components/worker-card-page.tsx";
import { THEME_LIST, THEMES, ThinRuleChars, createSyntaxStyle, type ThemeId } from "./theme.ts";
import type { CardSnapshot, ChatMessage, DecisionCard, LiveStreamState, MainPage, TuiView } from "./types.ts";
import { cardNumber, copyToClipboard, openExternalUrl, truncateText } from "./utils.ts";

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

  const [page, setPage] = useState<MainPage>({ kind: "chat" });
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [connected, setConnected] = useState(false);
  const [cards, setCards] = useState<CardSnapshot[]>([]);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [stream, setStream] = useState<LiveStreamState | null>(null);
  const [modal, setModal] = useState<ModalState>({ kind: "none" });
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

  const inboxCards = useMemo(() => cards.filter(isDecisionCard), [cards]);
  const runningCards = useMemo(() => cards.filter((c) => c.state === "running"), [cards]);

  const openCardById = useCallback(
    (rawId: string, list: readonly CardSnapshot[] = cards) => {
      const norm = rawId.startsWith("#") ? `c-${rawId.slice(1)}` : rawId;
      const found = list.find((c) => c.id === norm);
      if (!found) {
        setPage({ kind: "worker", cardId: norm });
        return;
      }
      if (isDecisionCard(found)) {
        setPage({ kind: "inbox", cardId: found.id });
      } else {
        setPage({ kind: "worker", cardId: found.id });
      }
    },
    [cards],
  );

  const refreshAll = useCallback(async () => {
    try {
      const [boot, chat] = await Promise.all([client.bootstrap(), client.getChat(32)]);
      setCards(boot.cards);
      setMessages(chat.messages);
      setStream(chat.stream);
      setConnected(true);
      if (!initializedRef.current) {
        initializedRef.current = true;
        if (props.initialCardId) {
          openCardById(props.initialCardId, boot.cards);
        } else if (props.initialView === "inbox") {
          const first = boot.cards.find(isDecisionCard);
          if (first) setPage({ kind: "inbox", cardId: first.id });
        } else if (props.initialView === "board") {
          const first = boot.cards.find((c) => c.state === "running") ?? boot.cards[0];
          if (first) setPage({ kind: "worker", cardId: first.id });
        }
      }
    } catch (err) {
      setConnected(false);
      showToast(err instanceof Error ? err.message : "Failed to reach Fleet server", "error", "Connection error");
    }
  }, [client, openCardById, props.initialCardId, props.initialView, showToast]);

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
        setPage({ kind: "chat" });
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
        setPage({ kind: "chat" });
        const boot = await client.bootstrap();
        setCards(boot.cards);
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

    if (key.ctrl && key.name === "i") {
      key.preventDefault();
      cycleInboxCard();
      return;
    }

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
      const firstWorker = runningCards[0] ?? cards[0];
      if (firstWorker) setPage({ kind: "worker", cardId: firstWorker.id });
      return;
    }

    if (key.name === "escape" && modal.kind === "none" && page.kind === "chat" && stream?.busy) {
      key.preventDefault();
      void handleInterrupt();
      return;
    }

    if (modal.kind !== "none" || cardEditing) return;

    if (page.kind !== "chat" && key.raw === "?") {
      key.preventDefault();
      setModal({ kind: "help" });
    }
  });

  const paletteOptions = useMemo<DialogOption[]>(() => {
    const items: DialogOption[] = [
      {
        id: "page-chat",
        category: "Main",
        title: "First Mate Chat",
        description: "Return to conversation & prompt",
        shortcut: "esc",
        current: page.kind === "chat",
        onSelect: () => {
          setPage({ kind: "chat" });
          setModal({ kind: "none" });
        },
      },
    ];

    for (const c of inboxCards.slice(0, 8)) {
      items.push({
        id: `inbox-${c.id}`,
        category: "Inbox",
        title: `${cardNumber(c.id)} ${c.title}`,
        description: c.project ?? "needs you",
        current: page.kind === "inbox" && page.cardId === c.id,
        onSelect: () => {
          setPage({ kind: "inbox", cardId: c.id });
          setModal({ kind: "none" });
        },
      });
    }

    for (const c of runningCards.slice(0, 6)) {
      items.push({
        id: `worker-${c.id}`,
        category: "Workers",
        title: `${cardNumber(c.id)} ${c.title}`,
        description: c.project ?? "running",
        current: page.kind === "worker" && page.cardId === c.id,
        onSelect: () => {
          setPage({ kind: "worker", cardId: c.id });
          setModal({ kind: "none" });
        },
      });
    }

    items.push(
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
          handleOpenWeb(page.kind === "chat" ? undefined : page.cardId);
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
    );

    return items;
  }, [
    page,
    inboxCards,
    runningCards,
    sidebarOpen,
    theme.name,
    client.webUrl,
    handleOpenWeb,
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

  const activeInboxCard =
    page.kind === "inbox" ? inboxCards.find((c) => c.id === page.cardId) ?? null : null;
  const activeWorkerCard =
    page.kind === "worker" ? cards.find((c) => c.id === page.cardId) ?? null : null;

  const showSidebar = sidebarOpen && dimensions.width >= 96;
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
        <box flexDirection="row" gap={1} alignItems="center" flexGrow={1} minWidth={0}>
          <text
            fg={theme.text}
            attributes={TextAttributes.BOLD}
            onMouseUp={() => setPage({ kind: "chat" })}
            flexShrink={0}
          >
            fleet
          </text>
          {page.kind === "chat" ? (
            <text fg={theme.textMuted} flexShrink={0}>
              / First Mate
            </text>
          ) : (
            <text fg={theme.textMuted} wrapMode="none" truncate flexGrow={1}>
              /{" "}
              <span fg={page.kind === "inbox" ? theme.primary : theme.secondary}>
                {cardNumber(page.cardId)}
              </span>{" "}
              {truncateText(activeInboxCard?.title ?? activeWorkerCard?.title ?? "", 48)}
            </text>
          )}
        </box>

        <box flexDirection="row" gap={2} alignItems="center" flexShrink={0}>
          <text fg={theme.textMuted} onMouseUp={() => setModal({ kind: "theme" })}>
            {theme.name.toLowerCase()}
          </text>
          <text fg={connected ? theme.success : theme.warning}>
            ● <span fg={theme.textMuted}>{props.preview ? "preview" : connected ? "live" : "offline"}</span>
          </text>
          <text fg={theme.textMuted} onMouseUp={() => setModal({ kind: "palette" })}>
            <span fg={theme.text}>ctrl+p</span>
          </text>
        </box>
      </box>

      <box flexGrow={1} minHeight={0} minWidth={0} flexDirection="row">
        {page.kind === "inbox" && activeInboxCard ? (
          <InboxCardPage
            theme={theme}
            syntaxStyle={syntaxStyle}
            card={activeInboxCard}
            active={modal.kind === "none"}
            onBackToChat={() => setPage({ kind: "chat" })}
            onSubmitDecision={(card, reply, uiState, annotations, mode) =>
              void handleSubmitDecision(card, reply, uiState, annotations, mode)
            }
            onOpenWeb={(id) => handleOpenWeb(id)}
            onSnooze={(card) => setModal({ kind: "snooze", card })}
            onOpenWorkerCard={(cardId) => openCardById(cardId)}
            onEditingChange={setCardEditing}
          />
        ) : page.kind === "worker" && activeWorkerCard ? (
          <WorkerCardPage
            theme={theme}
            syntaxStyle={syntaxStyle}
            client={client}
            card={activeWorkerCard}
            active={modal.kind === "none"}
            onBackToChat={() => setPage({ kind: "chat" })}
            onOpenInboxCard={(cardId) => setPage({ kind: "inbox", cardId })}
            onOpenWeb={(id) => handleOpenWeb(id)}
          />
        ) : (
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
        )}

        {showSidebar ? (
          <Sidebar
            theme={theme}
            cards={cards}
            page={page}
            connected={connected}
            preview={props.preview}
            serverLabel={serverLabel}
            onSelectChat={() => setPage({ kind: "chat" })}
            onSelectInboxCard={(cardId) => setPage({ kind: "inbox", cardId })}
            onSelectWorkerCard={(cardId) => setPage({ kind: "worker", cardId })}
          />
        ) : null}
      </box>

      {modal.kind === "palette" ? (
        <SelectDialog
          title="Commands"
          placeholder="Search commands, inbox, or workers..."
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
    </box>
  );
}
