import { TextAttributes, type KeyEvent, type ScrollBoxRenderable, type SyntaxStyle } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { DecisionCard } from "../types.ts";
import { buildSubmissionReply, parseOpenUiBody } from "../openui-parse.ts";
import type { FleetTheme } from "../theme.ts";
import { SplitBorderChars, ThinRuleChars } from "../theme.ts";
import { cardNumber, formatRelativeAge, truncateText } from "../utils.ts";
import { OpenUiView } from "./openui-view.tsx";

export function InboxView(props: {
  readonly theme: FleetTheme;
  readonly syntaxStyle: SyntaxStyle;
  readonly cards: readonly DecisionCard[];
  readonly selectedCardId: string | null;
  readonly active: boolean;
  readonly preview: boolean;
  readonly onSelectCard: (cardId: string) => void;
  readonly onSubmitDecision: (card: DecisionCard, reply: string, uiState: Record<string, unknown>) => void;
  readonly onOpenWeb: (cardId: string) => void;
  readonly onSnooze: (card: DecisionCard) => void;
  readonly onJumpBoardCard: (cardId: string) => void;
  readonly onEditingChange: (editing: boolean) => void;
}) {
  const { theme, syntaxStyle } = props;
  const selectedIndex = Math.max(
    0,
    props.cards.findIndex((c) => c.id === props.selectedCardId),
  );
  const current = props.cards[selectedIndex] ?? props.cards[0] ?? null;

  const parsed = useMemo(
    () => parseOpenUiBody(current?.cardUi?.openui ?? current?.body),
    [current?.id, current?.cardUi?.openui, current?.body],
  );

  const [formStates, setFormStates] = useState<Record<string, Record<string, unknown>>>({});
  const [focusArea, setFocusArea] = useState<"queue" | "card">("card");
  const [focusedCtrl, setFocusedCtrl] = useState(0);
  const [editingInputName, setEditingInputName] = useState<string | null>(null);
  const [quickReplyOpen, setQuickReplyOpen] = useState(false);
  const [quickReplyText, setQuickReplyText] = useState("");
  const scrollRef = useRef<ScrollBoxRenderable | null>(null);

  useEffect(() => {
    setFocusedCtrl(0);
    setEditingInputName(null);
    setQuickReplyOpen(false);
    setQuickReplyText("");
  }, [current?.id]);

  useEffect(() => {
    props.onEditingChange(editingInputName !== null || quickReplyOpen);
  }, [editingInputName, quickReplyOpen]);

  const currentFormState = useMemo(() => {
    if (!current) return {};
    return {
      ...parsed.defaults,
      ...current.cardUi?.uiState,
      ...formStates[current.id],
    };
  }, [current?.id, current?.cardUi?.uiState, parsed.defaults, formStates]);

  const updateField = (name: string, value: unknown) => {
    if (!current) return;
    setFormStates((prev) => ({
      ...prev,
      [current.id]: {
        ...prev[current.id],
        [name]: value,
      },
    }));
  };

  const triggerSubmit = (buttonLabel?: string) => {
    if (!current) return;
    const reply = buildSubmissionReply(parsed.controls, currentFormState, buttonLabel, quickReplyText);
    props.onSubmitDecision(current, reply, currentFormState);
    setQuickReplyOpen(false);
    setQuickReplyText("");
  };

  useKeyboard((key: KeyEvent) => {
    if (!props.active) return;

    if (editingInputName !== null || quickReplyOpen) {
      if (key.name === "escape") {
        key.preventDefault();
        setEditingInputName(null);
        setQuickReplyOpen(false);
      }
      return;
    }

    if (props.cards.length === 0 || !current) return;

    if (key.name === "left" || key.name === "h") {
      key.preventDefault();
      setFocusArea("queue");
      return;
    }
    if (key.name === "right" || key.name === "l") {
      key.preventDefault();
      setFocusArea("card");
      return;
    }

    if (key.raw === "o") {
      key.preventDefault();
      props.onOpenWeb(current.id);
      return;
    }
    if (key.raw === "s") {
      key.preventDefault();
      props.onSnooze(current);
      return;
    }
    if (key.raw === "r") {
      key.preventDefault();
      setQuickReplyOpen(true);
      return;
    }

    if (key.name === "pagedown" || (key.ctrl && key.name === "d")) {
      key.preventDefault();
      scrollRef.current?.scrollBy(12);
      return;
    }
    if (key.name === "pageup" || (key.ctrl && key.name === "u")) {
      key.preventDefault();
      scrollRef.current?.scrollBy(-12);
      return;
    }

    if (key.name === "tab" && parsed.controls.length > 0) {
      key.preventDefault();
      setFocusArea("card");
      const delta = key.shift ? -1 : 1;
      setFocusedCtrl((prev) => (prev + delta + parsed.controls.length) % parsed.controls.length);
      return;
    }

    if (key.raw === "[" || key.raw === "]") {
      key.preventDefault();
      const delta = key.raw === "[" ? -1 : 1;
      const next = props.cards[(selectedIndex + delta + props.cards.length) % props.cards.length];
      if (next) props.onSelectCard(next.id);
      return;
    }

    if (focusArea === "queue" || parsed.controls.length === 0) {
      if (key.name === "down" || key.name === "j") {
        key.preventDefault();
        const next = props.cards[(selectedIndex + 1) % props.cards.length];
        if (next) props.onSelectCard(next.id);
        return;
      }
      if (key.name === "up" || key.name === "k") {
        key.preventDefault();
        const next = props.cards[(selectedIndex - 1 + props.cards.length) % props.cards.length];
        if (next) props.onSelectCard(next.id);
        return;
      }
      if (key.name === "return" || key.name === "linefeed") {
        key.preventDefault();
        setFocusArea("card");
        return;
      }
    }

    const ctrl = parsed.controls[focusedCtrl];
    if (!ctrl) return;

    if (ctrl.kind === "radio" || ctrl.kind === "select") {
      if (key.name === "down" || key.name === "j" || key.name === "up" || key.name === "k") {
        key.preventDefault();
        const delta = key.name === "down" || key.name === "j" ? 1 : -1;
        const curVal = String(currentFormState[ctrl.name] ?? "");
        const idx = Math.max(0, ctrl.items.findIndex((i) => i.value === curVal));
        const next = ctrl.items[(idx + delta + ctrl.items.length) % ctrl.items.length];
        if (next) updateField(ctrl.name, next.value);
        return;
      }
      if (key.name === "return" || key.name === "linefeed") {
        key.preventDefault();
        const nextIdx = (focusedCtrl + 1) % parsed.controls.length;
        setFocusedCtrl(nextIdx);
        return;
      }
    }

    if (ctrl.kind === "checkbox") {
      if (key.name === "space" || key.name === "return" || key.name === "linefeed") {
        key.preventDefault();
        updateField(ctrl.name, !currentFormState[ctrl.name]);
        return;
      }
    }

    if (ctrl.kind === "input") {
      if (key.name === "return" || key.name === "linefeed") {
        key.preventDefault();
        setEditingInputName(ctrl.name);
        return;
      }
    }

    if (ctrl.kind === "button") {
      if (key.name === "return" || key.name === "linefeed" || key.name === "space") {
        key.preventDefault();
        triggerSubmit(ctrl.message || ctrl.label);
        return;
      }
    }

    if (ctrl.kind === "handoff") {
      if (key.name === "return" || key.name === "linefeed") {
        key.preventDefault();
        if (ctrl.mediaKind === "card" && ctrl.detail) props.onJumpBoardCard(ctrl.detail);
        else props.onOpenWeb(current.id);
      }
    }
  });

  if (props.cards.length === 0 || !current) {
    return (
      <box flexGrow={1} alignItems="center" justifyContent="center" backgroundColor={theme.background}>
        <box flexDirection="column" alignItems="center" gap={1}>
          <text fg={theme.text} attributes={TextAttributes.BOLD}>
            Inbox is clear
          </text>
          <text fg={theme.textMuted}>No cards are currently waiting for your decision.</text>
        </box>
      </box>
    );
  }

  return (
    <box flexGrow={1} minWidth={0} minHeight={0} flexDirection="row" backgroundColor={theme.background}>
      <box
        width={34}
        height="100%"
        flexShrink={0}
        backgroundColor={theme.backgroundPanel}
        paddingTop={1}
        paddingBottom={1}
        flexDirection="column"
      >
        <box paddingLeft={2} paddingRight={2} paddingBottom={1} flexDirection="row" justifyContent="space-between">
          <text fg={theme.text} attributes={TextAttributes.BOLD}>
            Inbox
          </text>
          <text fg={theme.primary}>{props.cards.length} waiting</text>
        </box>

        <scrollbox flexGrow={1} minHeight={0} horizontalScrollbarOptions={{ visible: false }} verticalScrollbarOptions={{ visible: false }}>
          <box flexDirection="column" gap={0}>
            {props.cards.map((card) => {
              const selected = card.id === current.id;
              return (
                <box
                  key={card.id}
                  border={["left"]}
                  borderColor={selected ? (focusArea === "queue" ? theme.primary : theme.secondary) : "transparent"}
                  customBorderChars={SplitBorderChars}
                  backgroundColor={selected ? theme.backgroundElement : "transparent"}
                  paddingLeft={1}
                  paddingRight={2}
                  paddingTop={0}
                  paddingBottom={1}
                  flexDirection="column"
                  onMouseUp={() => {
                    props.onSelectCard(card.id);
                    setFocusArea("card");
                  }}
                >
                  <box flexDirection="row" justifyContent="space-between" gap={1}>
                    <text fg={selected ? theme.primary : theme.textMuted} attributes={selected ? TextAttributes.BOLD : undefined}>
                      {cardNumber(card.id)}
                    </text>
                    <text fg={theme.textDim}>{formatRelativeAge(card.updatedAt)}</text>
                  </box>
                  <text fg={selected ? theme.text : theme.textMuted} wrapMode="word">
                    {truncateText(card.title, 56)}
                  </text>
                </box>
              );
            })}
          </box>
        </scrollbox>

        <box paddingLeft={2} paddingRight={2} paddingTop={1}>
          <text fg={theme.textMuted}>
            <span fg={theme.text}>[ / ]</span> switch card
          </text>
        </box>
      </box>

      <box flexGrow={1} minWidth={0} minHeight={0} flexDirection="column" backgroundColor={theme.background}>
        <box
          paddingLeft={3}
          paddingRight={3}
          paddingTop={1}
          paddingBottom={1}
          flexShrink={0}
          border={["bottom"]}
          borderColor={theme.borderSubtle}
          customBorderChars={ThinRuleChars}
          flexDirection="row"
          justifyContent="space-between"
          gap={2}
        >
          <box flexDirection="column" flexGrow={1} minWidth={0}>
            <text fg={theme.text} attributes={TextAttributes.BOLD} wrapMode="word">
              <span fg={theme.primary}>{cardNumber(current.id)}</span> {current.title}
            </text>
            <text fg={theme.textMuted}>
              {current.project ?? "fleet"}   needs your decision{parsed.hasMedia ? "   includes media" : ""}
            </text>
          </box>
          <box flexDirection="row" gap={2} flexShrink={0} alignItems="center">
            <box
              backgroundColor={theme.backgroundElement}
              paddingLeft={1}
              paddingRight={1}
              onMouseUp={() => props.onOpenWeb(current.id)}
            >
              <text fg={theme.text}>
                <span fg={theme.primary}>o</span> open in web
              </text>
            </box>
            <box
              backgroundColor={theme.backgroundPanel}
              paddingLeft={1}
              paddingRight={1}
              onMouseUp={() => props.onSnooze(current)}
            >
              <text fg={theme.textMuted}>
                <span fg={theme.text}>s</span> snooze
              </text>
            </box>
          </box>
        </box>

        <scrollbox
          ref={scrollRef}
          flexGrow={1}
          minHeight={0}
          paddingLeft={3}
          paddingRight={3}
          paddingTop={1}
          horizontalScrollbarOptions={{ visible: false }}
          verticalScrollbarOptions={{
            width: 1,
            trackOptions: {
              backgroundColor: theme.background,
              foregroundColor: theme.scrollbar,
            },
          }}
        >
          <box flexDirection="column" gap={1} paddingBottom={2}>
            <OpenUiView
              parsed={parsed}
              theme={theme}
              syntaxStyle={syntaxStyle}
              formState={currentFormState}
              focusedControlIndex={focusArea === "card" ? focusedCtrl : -1}
              editingInputName={editingInputName}
              onFocusControl={(idx) => {
                setFocusArea("card");
                setFocusedCtrl(idx);
              }}
              onChangeField={updateField}
              onStartEditInput={(name) => setEditingInputName(name)}
              onFinishEditInput={() => setEditingInputName(null)}
              onSubmitButton={(label) => triggerSubmit(label)}
              onOpenWeb={() => props.onOpenWeb(current.id)}
              onJumpCard={(cardId) => props.onJumpBoardCard(cardId)}
            />

            {quickReplyOpen ? (
              <box
                marginTop={1}
                border={["left"]}
                borderColor={theme.primary}
                customBorderChars={SplitBorderChars}
                backgroundColor={theme.backgroundPanel}
                paddingLeft={2}
                paddingRight={2}
                paddingTop={1}
                paddingBottom={1}
                flexDirection="column"
              >
                <text fg={theme.primary} attributes={TextAttributes.BOLD}>
                  Quick reply (enter to submit, esc to cancel)
                </text>
                <input
                  width="100%"
                  value={quickReplyText}
                  focused
                  placeholder="Write your decision or feedback..."
                  placeholderColor={theme.textMuted}
                  textColor={theme.text}
                  focusedTextColor={theme.text}
                  focusedBackgroundColor={theme.backgroundPanel}
                  cursorColor={theme.primary}
                  onInput={(v: string) => setQuickReplyText(v)}
                  onSubmit={() => triggerSubmit()}
                />
              </box>
            ) : null}
          </box>
        </scrollbox>

        <box
          paddingLeft={3}
          paddingRight={3}
          paddingTop={0}
          paddingBottom={1}
          flexShrink={0}
          flexDirection="row"
          justifyContent="space-between"
        >
          <text fg={theme.textMuted}>
            <span fg={theme.text}>tab</span> next control   <span fg={theme.text}>↑/↓</span> pick   <span fg={theme.text}>enter</span> submit   <span fg={theme.text}>r</span> reply
          </text>
          <text fg={theme.textMuted}>
            <span fg={theme.text}>o</span> web ui   <span fg={theme.text}>s</span> snooze
          </text>
        </box>
      </box>
    </box>
  );
}
