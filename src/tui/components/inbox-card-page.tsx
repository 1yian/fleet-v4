import { Box, Input, ScrollBox, Span, Text } from "../elements.ts";
import { TextAttributes, type KeyEvent, type ScrollBoxRenderable, type SyntaxStyle } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { VisualAnnotation } from "../../board/types.ts";
import { buildSubmissionReply, parseOpenUiBody, type PinnedNote } from "../openui-parse.ts";
import type { FleetTheme } from "../theme.ts";
import { SplitBorderChars, ThinRuleChars } from "../theme.ts";
import type { DecisionCard } from "../types.ts";
import { cardNumber, truncateText } from "../utils.ts";
import { OpenUiView } from "./openui-view.tsx";

export function InboxCardPage(props: {
  readonly theme: FleetTheme;
  readonly syntaxStyle: SyntaxStyle;
  readonly card: DecisionCard;
  readonly active: boolean;
  readonly initialAnnotate?: boolean;
  readonly onBackToChat: () => void;
  readonly onSubmitDecision: (
    card: DecisionCard,
    reply: string,
    uiState: Record<string, unknown>,
    annotations: readonly VisualAnnotation[],
    mode: "iterate" | "resolve",
  ) => void;
  readonly onOpenWeb: (cardId: string) => void;
  readonly onSnooze: (card: DecisionCard) => void;
  readonly onOpenWorkerCard: (cardId: string) => void;
  readonly onEditingChange: (editing: boolean) => void;
}) {
  const { theme, syntaxStyle, card } = props;
  const [formState, setFormState] = useState<Record<string, unknown>>({});
  const source = card.cardUi?.openui ?? card.cardUi?.summary ?? card.body;
  const parsed = useMemo(
    () => parseOpenUiBody(source, { ...card.cardUi?.uiState, ...formState }),
    [source, card.cardUi?.uiState, formState],
  );
  const [focusedCtrl, setFocusedCtrl] = useState(0);
  const [editingInputName, setEditingInputName] = useState<string | null>(null);
  const [quickReplyOpen, setQuickReplyOpen] = useState(false);
  const [quickReplyText, setQuickReplyText] = useState("");

  const [annotateMode, setAnnotateMode] = useState(props.initialAnnotate ?? false);
  const [activeBlockIdx, setActiveBlockIdx] = useState(0);
  const [pinDraftBlockIdx, setPinDraftBlockIdx] = useState<number | null>(null);
  const [pinDraftText, setPinDraftText] = useState("");
  const [annotations, setAnnotations] = useState<PinnedNote[]>([]);

  const scrollRef = useRef<ScrollBoxRenderable | null>(null);
  const pinSeq = useRef(0);

  const isTyping = editingInputName !== null || quickReplyOpen || pinDraftBlockIdx !== null;
  useEffect(() => {
    props.onEditingChange(isTyping);
    return () => props.onEditingChange(false);
  }, [isTyping]);

  const mergedState = useMemo(
    () => ({
      ...parsed.defaults,
      ...card.cardUi?.uiState,
      ...formState,
    }),
    [parsed.defaults, card.cardUi?.uiState, formState],
  );

  useEffect(() => {
    if (annotateMode) scrollRef.current?.scrollChildIntoView(`block-${activeBlockIdx}`);
    else if (parsed.controls.length) scrollRef.current?.scrollChildIntoView(`control-${focusedCtrl}`);
  }, [activeBlockIdx, annotateMode, focusedCtrl]);

  const updateField = (name: string, value: unknown) => {
    setFormState((prev) => ({ ...prev, [name]: value }));
  };

  const commitPin = () => {
    if (pinDraftBlockIdx === null) return;
    const comment = pinDraftText.trim();
    const block = parsed.blocks[pinDraftBlockIdx];
    if (comment && block) {
      pinSeq.current += 1;
      const pin: VisualAnnotation = {
        id: `tui-pin-${Date.now()}-${pinSeq.current}`,
        version: 1,
        source: card.cardUi?.openui ? "openui" : "card",
        targetLabel: block.targetLabel,
        quote: block.quote || undefined,
        comment,
      };
      setAnnotations((prev) => [...prev, { blockId: block.id, pin }]);
    }
    setPinDraftBlockIdx(null);
    setPinDraftText("");
  };

  const sendWithAnnotations = (mode: "iterate" | "resolve", buttonLabel?: string) => {
    if (mode === "iterate" && !quickReplyText.trim() && !annotations.length) return;
    const reply =
      mode === "iterate"
        ? quickReplyText.trim()
        : buildSubmissionReply(parsed.controls, mergedState, buttonLabel, quickReplyText);
    props.onSubmitDecision(card, reply, mergedState, annotations.map(({ pin }) => pin), mode);
    setQuickReplyOpen(false);
    setQuickReplyText("");
  };

  useKeyboard((key: KeyEvent) => {
    if (!props.active || key.defaultPrevented) return;

    if (pinDraftBlockIdx !== null) {
      if (key.name === "escape") {
        key.preventDefault();
        setPinDraftBlockIdx(null);
        setPinDraftText("");
      }
      return;
    }

    if (editingInputName !== null || quickReplyOpen) {
      if (key.name === "escape") {
        key.preventDefault();
        setEditingInputName(null);
        setQuickReplyOpen(false);
        setQuickReplyText("");
      }
      return;
    }

    if (key.name === "escape") {
      key.preventDefault();
      if (annotateMode) {
        setAnnotateMode(false);
      } else {
        props.onBackToChat();
      }
      return;
    }

    if (key.raw === "a") {
      key.preventDefault();
      setAnnotateMode((prev) => !prev);
      return;
    }

    if (key.raw === "o") {
      key.preventDefault();
      props.onOpenWeb(card.id);
      return;
    }

    if (key.raw === "s" && !key.ctrl) {
      key.preventDefault();
      props.onSnooze(card);
      return;
    }

    if (key.ctrl && key.name === "s" && annotations.length > 0) {
      key.preventDefault();
      sendWithAnnotations("iterate");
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

    if (annotateMode) {
      if (parsed.blocks.length === 0) return;
      if (key.name === "down" || key.name === "j") {
        key.preventDefault();
        setActiveBlockIdx((prev) => (prev + 1) % parsed.blocks.length);
        return;
      }
      if (key.name === "up" || key.name === "k") {
        key.preventDefault();
        setActiveBlockIdx((prev) => (prev - 1 + parsed.blocks.length) % parsed.blocks.length);
        return;
      }
      if (key.name === "return" || key.name === "linefeed") {
        key.preventDefault();
        setPinDraftBlockIdx(activeBlockIdx);
        setPinDraftText("");
        return;
      }
      if ((key.raw === "x" || key.name === "backspace") && annotations.length > 0) {
        key.preventDefault();
        setAnnotations((prev) => prev.slice(0, -1));
        return;
      }
      return;
    }

    if (key.raw === "r") {
      key.preventDefault();
      setQuickReplyOpen(true);
      return;
    }

    if (key.name === "tab" && parsed.controls.length > 0) {
      key.preventDefault();
      const delta = key.shift ? -1 : 1;
      setFocusedCtrl((prev) => (prev + delta + parsed.controls.length) % parsed.controls.length);
      return;
    }

    const ctrl = parsed.controls[focusedCtrl];
    if (!ctrl) return;

    if (ctrl.kind === "radio" || ctrl.kind === "select") {
      if (key.name === "down" || key.name === "j" || key.name === "up" || key.name === "k") {
        key.preventDefault();
        const delta = key.name === "down" || key.name === "j" ? 1 : -1;
        const curVal = String(mergedState[ctrl.name] ?? "");
        const idx = Math.max(0, ctrl.items.findIndex((i) => i.value === curVal));
        const next = ctrl.items[(idx + delta + ctrl.items.length) % ctrl.items.length];
        if (next) updateField(ctrl.name, next.value);
        return;
      }
      if (key.name === "return" || key.name === "linefeed") {
        key.preventDefault();
        setFocusedCtrl((focusedCtrl + 1) % parsed.controls.length);
        return;
      }
    }

    if (ctrl.kind === "checkbox" && (key.name === "space" || key.name === "return" || key.name === "linefeed")) {
      key.preventDefault();
      updateField(ctrl.name, !mergedState[ctrl.name]);
      return;
    }

    if (ctrl.kind === "input" && (key.name === "return" || key.name === "linefeed")) {
      key.preventDefault();
      setEditingInputName(ctrl.name);
      return;
    }

    if (ctrl.kind === "button" && (key.name === "return" || key.name === "linefeed" || key.name === "space")) {
      key.preventDefault();
      if (ctrl.disabled) return;
      if (ctrl.message === undefined) props.onOpenWeb(card.id);
      else sendWithAnnotations("resolve", ctrl.message || ctrl.label);
      return;
    }

    if (ctrl.kind === "handoff" && (key.name === "return" || key.name === "linefeed")) {
      key.preventDefault();
      if (ctrl.mediaKind === "card" && ctrl.detail) props.onOpenWorkerCard(ctrl.detail);
      else props.onOpenWeb(card.id);
    }
  });

  const draftBlock = pinDraftBlockIdx !== null ? parsed.blocks[pinDraftBlockIdx] : null;

  return (
    <Box flexGrow={1} minWidth={0} minHeight={0} flexDirection="column" backgroundColor={theme.background}>
      <Box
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
        <Box flexDirection="column" flexGrow={1} minWidth={0}>
          <Box flexDirection="row" gap={2} alignItems="center">
            <Text fg={theme.textMuted} onMouseUp={props.onBackToChat} flexShrink={0}>
              ← First Mate <Span fg={theme.textDim}>esc</Span>
            </Text>
            <Text fg={theme.text} attributes={TextAttributes.BOLD} wrapMode="none" truncate flexGrow={1}>
              <Span fg={theme.primary}>{cardNumber(card.id)}</Span> {card.title}
            </Text>
          </Box>
          <Text fg={theme.textMuted}>
            {card.project ?? "fleet"}   needs your decision
            {parsed.hasMedia ? "   includes media" : ""}
            {annotations.length > 0 ? `   ${annotations.length} pin${annotations.length === 1 ? "" : "s"}` : ""}
          </Text>
        </Box>

        <Box flexDirection="row" gap={1} flexShrink={0} alignItems="center">
          <Box
            backgroundColor={annotateMode ? theme.primary : theme.backgroundElement}
            paddingLeft={1}
            paddingRight={1}
            onMouseUp={() => setAnnotateMode((prev) => !prev)}
          >
            <Text
              fg={annotateMode ? theme.primaryText : theme.text}
              attributes={annotateMode ? TextAttributes.BOLD : undefined}
            >
              a {annotateMode ? "annotating" : "annotate"}
              {annotations.length > 0 ? ` (${annotations.length})` : ""}
            </Text>
          </Box>
          <Box
            backgroundColor={theme.backgroundElement}
            paddingLeft={1}
            paddingRight={1}
            onMouseUp={() => props.onOpenWeb(card.id)}
          >
            <Text fg={theme.text}>
              <Span fg={theme.primary}>o</Span> web
            </Text>
          </Box>
          <Box
            backgroundColor={theme.backgroundPanel}
            paddingLeft={1}
            paddingRight={1}
            onMouseUp={() => props.onSnooze(card)}
          >
            <Text fg={theme.textMuted}>
              <Span fg={theme.text}>s</Span> snooze
            </Text>
          </Box>
        </Box>
      </Box>

      {annotateMode ? (
        <Box
          paddingLeft={3}
          paddingRight={3}
          paddingTop={0}
          paddingBottom={0}
          flexShrink={0}
          backgroundColor={theme.backgroundPanel}
          border={["left"]}
          borderColor={theme.primary}
          customBorderChars={SplitBorderChars}
          flexDirection="row"
          justifyContent="space-between"
          gap={2}
        >
          <Text fg={theme.primary} attributes={TextAttributes.BOLD}>
            Annotate mode ({parsed.blocks.length} blocks)
          </Text>
          <Text fg={theme.textMuted}>
            <Span fg={theme.text}>↑/↓</Span> target   <Span fg={theme.text}>enter</Span> pin note   <Span fg={theme.text}>x</Span> undo   <Span fg={theme.text}>a</Span> done
          </Text>
        </Box>
      ) : null}

      <ScrollBox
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
        <Box flexDirection="column" gap={1} paddingBottom={2}>
          <OpenUiView
            parsed={parsed}
            theme={theme}
            syntaxStyle={syntaxStyle}
            formState={mergedState}
            focusedControlIndex={focusedCtrl}
            editingInputName={editingInputName}
            annotateMode={annotateMode}
            activeBlockIndex={activeBlockIdx}
            annotations={annotations}
            onSelectBlock={(idx, openEditor) => {
              setActiveBlockIdx(idx);
              if (openEditor) {
                setPinDraftBlockIdx(idx);
                setPinDraftText("");
              }
            }}
            onFocusControl={setFocusedCtrl}
            onChangeField={updateField}
            onStartEditInput={setEditingInputName}
            onFinishEditInput={() => setEditingInputName(null)}
            onSubmitButton={(label, message) => sendWithAnnotations("resolve", message || label)}
            onOpenWeb={() => props.onOpenWeb(card.id)}
            onJumpCard={props.onOpenWorkerCard}
          />
        </Box>
      </ScrollBox>

      {draftBlock ? (
        <Box
          paddingLeft={3}
          paddingRight={3}
          paddingBottom={1}
          flexShrink={0}
        >
          <Box
            width="100%"
            border={["left"]}
            borderColor={theme.primary}
            customBorderChars={SplitBorderChars}
            backgroundColor={theme.backgroundPanel}
            paddingLeft={2}
            paddingRight={2}
            paddingTop={1}
            paddingBottom={1}
            flexDirection="column"
            gap={0}
          >
            <Box flexDirection="row" justifyContent="space-between" gap={2}>
              <Text fg={theme.primary} attributes={TextAttributes.BOLD} wrapMode="none" truncate>
                Pin #{annotations.length + 1} on {draftBlock.targetLabel}
              </Text>
              <Text fg={theme.textMuted}>enter save   esc cancel</Text>
            </Box>
            {draftBlock.quote ? (
              <Text fg={theme.textDim} wrapMode="none" truncate>
                "{truncateText(draftBlock.quote, 88)}"
              </Text>
            ) : null}
            <Input
              width="100%"
              value={pinDraftText}
              focused
              placeholder="Write your feedback for this block..."
              placeholderColor={theme.textMuted}
              textColor={theme.text}
              focusedTextColor={theme.text}
              focusedBackgroundColor={theme.backgroundElement}
              cursorColor={theme.primary}
              onInput={(v: string) => setPinDraftText(v)}
              onSubmit={commitPin}
            />
          </Box>
        </Box>
      ) : null}

      {quickReplyOpen && !draftBlock ? (
        <Box paddingLeft={3} paddingRight={3} paddingBottom={1} flexShrink={0}>
          <Box
            width="100%"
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
            <Text fg={theme.primary} attributes={TextAttributes.BOLD}>
              {annotations.length > 0
                ? `Optional note with ${annotations.length} annotation${annotations.length === 1 ? "" : "s"} (enter sends)`
                : "Reply to First Mate (enter sends, esc cancels)"}
            </Text>
            <Input
              width="100%"
              value={quickReplyText}
              focused
              placeholder="Type your note..."
              placeholderColor={theme.textMuted}
              textColor={theme.text}
              focusedTextColor={theme.text}
              focusedBackgroundColor={theme.backgroundElement}
              cursorColor={theme.primary}
              onInput={(v: string) => setQuickReplyText(v)}
              onSubmit={() => sendWithAnnotations("iterate")}
            />
          </Box>
        </Box>
      ) : null}

      {annotations.length > 0 && !draftBlock ? (
        <Box paddingLeft={3} paddingRight={3} paddingBottom={1} flexShrink={0}>
          <Box
            width="100%"
            border={["left"]}
            borderColor={theme.warning}
            customBorderChars={SplitBorderChars}
            backgroundColor={theme.backgroundPanel}
            paddingLeft={2}
            paddingRight={2}
            paddingTop={1}
            paddingBottom={1}
            flexDirection="column"
            gap={0}
          >
            <Box flexDirection="row" justifyContent="space-between" alignItems="center" gap={2}>
              <Text fg={theme.text} attributes={TextAttributes.BOLD}>
                {annotations.length} annotation{annotations.length === 1 ? "" : "s"} ready to send together
              </Text>
              <Box flexDirection="row" gap={1}>
                <Box
                  backgroundColor={theme.primary}
                  paddingLeft={2}
                  paddingRight={2}
                  onMouseUp={() => sendWithAnnotations("iterate")}
                >
                  <Text fg={theme.primaryText} attributes={TextAttributes.BOLD}>
                    ctrl+s send {annotations.length} pin{annotations.length === 1 ? "" : "s"}
                  </Text>
                </Box>
                <Box
                  backgroundColor={theme.backgroundElement}
                  paddingLeft={1}
                  paddingRight={1}
                  onMouseUp={() => setAnnotations([])}
                >
                  <Text fg={theme.textMuted}>clear</Text>
                </Box>
              </Box>
            </Box>
            {annotations.slice(-3).map(({ pin }, idx) => {
              const num = annotations.length > 3 ? annotations.length - 3 + idx + 1 : idx + 1;
              return (
                <Text key={pin.id} fg={theme.textMuted} wrapMode="none" truncate>
                  <Span fg={theme.primary}>[{num}]</Span> <Span fg={theme.text}>{pin.targetLabel}:</Span> {pin.comment}
                </Text>
              );
            })}
          </Box>
        </Box>
      ) : null}

      <Box
        paddingLeft={3}
        paddingRight={3}
        paddingBottom={1}
        flexShrink={0}
        flexDirection="row"
        justifyContent="space-between"
      >
        <Text fg={theme.textMuted}>
          {annotateMode ? (
            <>
              <Span fg={theme.text}>↑/↓</Span> block   <Span fg={theme.text}>enter</Span> pin   <Span fg={theme.text}>ctrl+s</Span> send pins   <Span fg={theme.text}>esc</Span> exit annotate
            </>
          ) : (
            <>
              <Span fg={theme.text}>tab</Span> control   <Span fg={theme.text}>↑/↓</Span> pick   <Span fg={theme.text}>a</Span> annotate   <Span fg={theme.text}>r</Span> reply   <Span fg={theme.text}>esc</Span> chat
            </>
          )}
        </Text>
        <Text fg={theme.textMuted}>
          <Span fg={theme.text}>o</Span> web   <Span fg={theme.text}>s</Span> snooze
        </Text>
      </Box>
    </Box>
  );
}
