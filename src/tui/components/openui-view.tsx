import { Box, Code, Diff, Input, Markdown, Span, Text } from "../elements.ts";
import { TextAttributes, type SyntaxStyle } from "@opentui/core";
import type { ElementNode } from "@openuidev/lang-core";
import { useRenderer } from "@opentui/react";
import { useMemo, useState } from "react";
import { cardPreview, type CardSnapshot } from "../../board/snapshot.ts";
import { cardNumber, cardStatusLabel, openExternalUrl } from "../utils.ts";
import { cardKey, displayCardRefs } from "../../board/cardIds.ts";
import type { VisualAnnotation } from "../../board/types.ts";
import type { AnnotatableBlock, OpenUiControl, ParsedOpenUi, PinnedNote } from "../openui-parse.ts";
import type { FleetTheme } from "../theme.ts";
import { SplitBorderChars, ThinRuleChars } from "../theme.ts";

function isElement(raw: unknown): raw is ElementNode {
  return Boolean(raw && typeof raw === "object" && (raw as ElementNode).type === "element");
}

export interface OpenUiViewProps {
  readonly parsed: ParsedOpenUi;
  readonly theme: FleetTheme;
  readonly syntaxStyle: SyntaxStyle;
  readonly formState?: Record<string, unknown>;
  readonly focusedControlIndex?: number;
  readonly editingInputName?: string | null;
  readonly surfaceBg?: string;
  readonly annotateMode?: boolean;
  readonly activeBlockIndex?: number;
  readonly annotations?: readonly PinnedNote[];
  readonly onSelectBlock?: (index: number, openEditor: boolean) => void;
  readonly onFocusControl?: (index: number) => void;
  readonly onChangeField?: (name: string, value: unknown) => void;
  readonly onStartEditInput?: (name: string) => void;
  readonly onFinishEditInput?: () => void;
  readonly onSubmitButton?: (label: string, message?: string) => void;
  readonly onOpenWeb?: () => void;
  readonly cards: ReadonlyMap<string, CardSnapshot>;
  readonly onJumpCard: (cardId: string) => void;
}

function InlineCard({ theme, card, label, open }: {
  theme: FleetTheme;
  card?: CardSnapshot;
  label: string;
  open: () => void;
}) {
  const renderer = useRenderer();
  const [hover, setHover] = useState(false);
  const preview = useMemo(() => card && ("body" in card ? cardPreview(card) : card.preview), [card]);
  const status = card ? cardStatusLabel(card) : "Unavailable";
  const accent = card?.holder === "captain" ? theme.primary : theme.secondary;
  return (
    <Box
      width="100%"
      border={["left"]}
      customBorderChars={SplitBorderChars}
      borderColor={hover ? theme.primary : accent}
      backgroundColor={hover ? theme.backgroundMenu : theme.backgroundElement}
      paddingX={2}
      onMouseOver={() => setHover(true)}
      onMouseOut={() => setHover(false)}
      onMouseUp={e => {
        if (e.button !== 0 || renderer.getSelection()?.getSelectedText()) return;
        e.stopPropagation();
        open();
      }}
    >
      <Box flexDirection="row" gap={2}>
        <Text fg={theme.text} attributes={TextAttributes.BOLD} flexGrow={1} truncate wrapMode="none">
          <Span fg={accent}>{card ? cardNumber(card.id) : label}</Span>  {card ? displayCardRefs(card.title) : "Card unavailable"}
        </Text>
        <Text fg={accent} flexShrink={0}>{status}</Text>
        <Text fg={hover ? theme.primary : theme.text} attributes={TextAttributes.BOLD} flexShrink={0}>{card ? "Open ›" : "Open in web ↗"}</Text>
      </Box>
      {preview || card?.project ? <Text fg={theme.textMuted} truncate wrapMode="none">{preview || card?.project}</Text> : null}
    </Box>
  );
}

export function OpenUiView(props: OpenUiViewProps) {
  const { parsed, theme, syntaxStyle } = props;
  const formState = props.formState ?? {};
  const focusedIndex = props.focusedControlIndex ?? -1;
  const baseBg = props.surfaceBg ?? theme.background;
  const annotateMode = Boolean(props.annotateMode);
  const activeBlockIndex = props.activeBlockIndex ?? -1;
  const annotations = props.annotations ?? [];

  const pinsForBlock = (block: AnnotatableBlock | undefined) => {
    if (!block) return [] as Array<{ readonly num: number; readonly pin: VisualAnnotation }>;
    const out: Array<{ readonly num: number; readonly pin: VisualAnnotation }> = [];
    for (let i = 0; i < annotations.length; i += 1) {
      const pin = annotations[i];
      if (pin && pin.blockId === block.id) out.push({ num: i + 1, pin: pin.pin });
    }
    return out;
  };

  const renderPinNotes = (pins: ReadonlyArray<{ readonly num: number; readonly pin: VisualAnnotation }>, key: string) => {
    if (pins.length === 0) return null;
    return (
      <Box key={`${key}-pins`} flexDirection="column" gap={0} marginTop={0}>
        {pins.map(({ num, pin }) => (
          <Box
            key={`${key}-pin-${pin.id}`}
            flexDirection="row"
            gap={1}
            backgroundColor={theme.backgroundElement}
            paddingLeft={1}
            paddingRight={1}
          >
            <Box backgroundColor={theme.primary} paddingLeft={1} paddingRight={1} flexShrink={0}>
              <Text fg={theme.primaryText} attributes={TextAttributes.BOLD}>
                {num}
              </Text>
            </Box>
            <Text fg={theme.text} wrapMode="word" flexGrow={1}>
              {pin.comment}
            </Text>
          </Box>
        ))}
      </Box>
    );
  };

  if (!parsed.root) {
    if (!parsed.fallbackText) {
      return <Text fg={theme.textMuted}>No content.</Text>;
    }
    return (
      <Markdown
        syntaxStyle={syntaxStyle}
        content={parsed.fallbackText}
        conceal
        fg={theme.text}
        bg={baseBg}
      />
    );
  }

  let controlCursor = 0;
  let blockCursor = 0;
  const nextControlIndex = (): number => {
    const idx = controlCursor;
    controlCursor += 1;
    return idx;
  };
  const nextBlockIndex = (): number => {
    const idx = blockCursor;
    blockCursor += 1;
    return idx;
  };

  const badgeColor = (color: string | undefined): string => {
    if (color === "success" || color === "green") return theme.success;
    if (color === "warning" || color === "amber" || color === "yellow") return theme.warning;
    if (color === "danger" || color === "error" || color === "red") return theme.error;
    if (color === "info" || color === "blue") return theme.secondary;
    if (color === "primary") return theme.primary;
    return theme.textMuted;
  };

  const wrapAnnotatable = (
    blockIdx: number,
    key: string,
    inner: React.ReactNode,
    fillBg?: string,
    padX = 0,
    padY = 0,
  ): React.ReactNode => {
    const block = parsed.blocks[blockIdx];
    const pins = pinsForBlock(block);
    const targeted = annotateMode && activeBlockIndex === blockIdx;
    const borderColor = targeted ? theme.primary : pins.length > 0 ? theme.warning : undefined;
    const bg = targeted ? theme.backgroundElement : fillBg;

    if (!annotateMode && pins.length === 0 && !fillBg) {
      return inner;
    }

    return (
      <Box
        key={key}
        width="100%"
        id={`block-${blockIdx}`}
        border={borderColor ? ["left"] : undefined}
        borderColor={borderColor}
        customBorderChars={borderColor ? SplitBorderChars : undefined}
        backgroundColor={bg}
        paddingLeft={borderColor ? Math.max(1, padX) : padX}
        paddingRight={padX}
        paddingTop={padY}
        paddingBottom={padY}
        flexDirection="column"
        gap={1}
        onMouseOver={() => {
          if (annotateMode) props.onSelectBlock?.(blockIdx, false);
        }}
        onMouseUp={(e: { stopPropagation(): void }) => {
          if (!annotateMode) return;
          e.stopPropagation();
          props.onSelectBlock?.(blockIdx, true);
        }}
      >
        {targeted ? (
          <Box flexDirection="row" justifyContent="space-between">
            <Text fg={theme.primary} attributes={TextAttributes.BOLD}>
              ● {block?.targetLabel ?? "Block"}
            </Text>
            <Text fg={theme.primary}>Pin note</Text>
          </Box>
        ) : null}
        {inner}
        {renderPinNotes(pins, key)}
      </Box>
    );
  };

  const renderControl = (ctrl: OpenUiControl, idx: number, key: string, blockIdx?: number): React.ReactNode => {
    const isFocused = !annotateMode && focusedIndex === idx;

    if (ctrl.kind === "radio" || ctrl.kind === "select") {
      const current = String(formState[ctrl.name] ?? "");
      const body = (
        <Box flexDirection="column" gap={0}>
          {ctrl.label ? (
            <Text fg={isFocused ? theme.primary : theme.textMuted} attributes={TextAttributes.BOLD}>
              {ctrl.label}
            </Text>
          ) : null}
          {ctrl.items.map((item, i) => {
            const selected = item.value === current;
            const activeRow = isFocused && selected;
            return (
              <Box
                key={`${key}-opt-${i}`}
                border={["left"]}
                borderColor={activeRow ? theme.primary : selected ? theme.secondary : theme.borderSubtle}
                customBorderChars={SplitBorderChars}
                backgroundColor={activeRow ? theme.backgroundElement : selected ? theme.background : "transparent"}
                paddingLeft={2}
                paddingRight={2}
                flexDirection="column"
                onMouseUp={() => {
                  if (annotateMode && blockIdx !== undefined) {
                    props.onSelectBlock?.(blockIdx, true);
                    return;
                  }
                  props.onFocusControl?.(idx);
                  props.onChangeField?.(ctrl.name, item.value);
                }}
              >
                <Text
                  fg={selected ? theme.text : theme.textMuted}
                  attributes={selected ? TextAttributes.BOLD : undefined}
                  wrapMode="word"
                >
                  <Span fg={activeRow ? theme.primary : selected ? theme.secondary : theme.textDim}>
                    {selected ? "●" : "○"}
                  </Span>{" "}
                  {displayCardRefs(item.label)}
                </Text>
                {item.description ? (
                  <Text fg={theme.textMuted} paddingLeft={2} wrapMode="word">
                    {displayCardRefs(item.description)}
                  </Text>
                ) : null}
              </Box>
            );
          })}
        </Box>
      );
      return blockIdx !== undefined ? wrapAnnotatable(blockIdx, key, body) : <Box key={key}>{body}</Box>;
    }

    if (ctrl.kind === "checkbox") {
      const checked = Boolean(formState[ctrl.name]);
      return (
        <Box
          key={key}
          border={["left"]}
          borderColor={isFocused ? theme.primary : checked ? theme.success : theme.borderSubtle}
          customBorderChars={SplitBorderChars}
          backgroundColor={isFocused ? theme.backgroundElement : "transparent"}
          paddingLeft={2}
          paddingRight={2}
          onMouseUp={() => {
            if (annotateMode) return;
            props.onFocusControl?.(idx);
            props.onChangeField?.(ctrl.name, !checked);
          }}
        >
          <Text fg={checked ? theme.text : theme.textMuted}>
            <Span fg={checked ? theme.success : theme.textDim}>{checked ? "[x]" : "[ ]"}</Span>{" "}
            {displayCardRefs(ctrl.label)}
          </Text>
        </Box>
      );
    }

    if (ctrl.kind === "input") {
      const value = String(formState[ctrl.name] ?? "");
      const editing = !annotateMode && props.editingInputName === ctrl.name;
      return (
        <Box key={key} flexDirection="column">
          {ctrl.label ? (
            <Text fg={isFocused || editing ? theme.primary : theme.textMuted} attributes={TextAttributes.BOLD}>
              {ctrl.label}
            </Text>
          ) : null}
          <Box
            border={["left"]}
            borderColor={editing ? theme.primary : isFocused ? theme.secondary : theme.border}
            customBorderChars={SplitBorderChars}
            backgroundColor={theme.backgroundElement}
            paddingLeft={2}
            paddingRight={2}
            onMouseUp={() => {
              if (annotateMode) return;
              props.onFocusControl?.(idx);
              props.onStartEditInput?.(ctrl.name);
            }}
          >
            {editing ? (
              <Input
                width="100%"
                value={value}
                focused
                placeholder={ctrl.placeholder ?? "Type response..."}
                placeholderColor={theme.textMuted}
                textColor={theme.text}
                focusedTextColor={theme.text}
                focusedBackgroundColor={theme.backgroundElement}
                cursorColor={theme.primary}
                onInput={(next: string) => props.onChangeField?.(ctrl.name, next)}
                onSubmit={() => props.onFinishEditInput?.()}
              />
            ) : (
              <Text fg={value ? theme.text : theme.textMuted} wrapMode="word">
                {value || ctrl.placeholder || "Click to edit..."}
              </Text>
            )}
          </Box>
        </Box>
      );
    }

    if (ctrl.kind === "button") {
      const isPrimary = ctrl.variant === "primary" || ctrl.variant === "default" || !ctrl.variant;
      const bg = isFocused ? theme.primary : isPrimary ? theme.text : theme.backgroundElement;
      const fg = isFocused || isPrimary ? theme.primaryText : theme.text;
      return (
        <Box
          key={key}
          alignSelf="flex-start"
          backgroundColor={bg}
          paddingLeft={2}
          paddingRight={2}
          onMouseUp={() => {
            if (annotateMode) return;
            props.onFocusControl?.(idx);
            if (ctrl.disabled) return;
            if (ctrl.message === undefined) props.onOpenWeb?.();
            else props.onSubmitButton?.(ctrl.label, ctrl.message);
          }}
        >
          <Text fg={fg} attributes={TextAttributes.BOLD}>
            {ctrl.label}{ctrl.disabled ? " (disabled)" : ctrl.message === undefined ? " ↗ web" : ""}
          </Text>
        </Box>
      );
    }

    if (ctrl.mediaKind === "card" && ctrl.detail) {
      const id = cardKey(ctrl.detail);
      return <InlineCard theme={theme} card={props.cards.get(id)} label={ctrl.label} open={() => props.onJumpCard(id)} />;
    }

    const kindLabel = ctrl.mediaKind === "video" ? "Video" : ctrl.mediaKind === "image" ? "Image" : "Secret";
    const accent = ctrl.mediaKind === "secret" ? theme.warning : isFocused ? theme.primary : theme.textMuted;
    const row = (
      <Box
        border={["left"]}
        borderColor={isFocused ? theme.primary : accent}
        customBorderChars={SplitBorderChars}
        backgroundColor={isFocused ? theme.backgroundMenu : theme.backgroundElement}
        paddingLeft={2}
        paddingRight={2}
        flexDirection="row"
        justifyContent="space-between"
        gap={2}
        onMouseUp={() => {
          if (annotateMode && blockIdx !== undefined) {
            props.onSelectBlock?.(blockIdx, true);
            return;
          }
          props.onFocusControl?.(idx);
          props.onOpenWeb?.();
        }}
      >
        <Box flexDirection="row" gap={2} flexGrow={1} minWidth={0}>
          <Text fg={accent} attributes={TextAttributes.BOLD} flexShrink={0}>
            {kindLabel}
          </Text>
          <Text fg={theme.text} wrapMode="none" truncate flexGrow={1}>
            {ctrl.label}
          </Text>
        </Box>
        <Text fg={isFocused ? theme.primary : theme.textMuted} flexShrink={0}>
          {annotateMode ? "Pin note" : "Open in web ↗"}
        </Text>
      </Box>
    );

    return blockIdx !== undefined ? wrapAnnotatable(blockIdx, key, row) : <Box key={key}>{row}</Box>;
  };

  const renderNode = (raw: unknown, key: string, parentBg: string): React.ReactNode => {
    if (Array.isArray(raw)) {
      return raw.map((child, i) => renderNode(child, `${key}-${i}`, parentBg));
    }
    if (!isElement(raw)) return null;
    const p = (raw.props ?? {}) as Record<string, unknown>;

    if (raw.typeName === "Title" || raw.typeName === "Markdown" || raw.typeName === "Text") {
      return wrapAnnotatable(nextBlockIndex(), key, renderElement(raw, p, key, parentBg));
    }
    return renderElement(raw, p, key, parentBg);
  };

  const renderElement = (raw: ElementNode, p: Record<string, unknown>, key: string, parentBg: string): React.ReactNode => {
    switch (raw.typeName) {
      case "Col":
      case "Form": {
        return (
          <Box key={key} flexDirection="column" gap={1} width="100%">
            {renderNode(p["children"], `${key}-c`, parentBg)}
          </Box>
        );
      }

      case "Row": {
        const children = Array.isArray(p["children"]) ? p["children"] : [];
        const hasSpacer = children.some((c) => isElement(c) && c.typeName === "Spacer");
        const filtered = children.filter((c) => !(isElement(c) && c.typeName === "Spacer"));
        return (
          <Box
            key={key}
            flexDirection="row"
            flexWrap={p["wrap"] ? "wrap" : "no-wrap"}
            justifyContent={hasSpacer ? "space-between" : "flex-start"}
            gap={1}
            width="100%"
          >
            {renderNode(filtered, `${key}-r`, parentBg)}
          </Box>
        );
      }

      case "Box":
      case "Grid":
      case "Carousel": {
        const dir = p["direction"] === "row" ? "row" : "column";
        return (
          <Box key={key} flexDirection={dir} gap={1} width="100%">
            {renderNode(p["children"], `${key}-b`, parentBg)}
          </Box>
        );
      }

      case "Card": {
        const bIdx = nextBlockIndex();
        return wrapAnnotatable(
          bIdx,
          key,
          <>{renderNode(p["children"], `${key}-card`, theme.backgroundPanel)}</>,
          theme.backgroundPanel,
          2,
          1,
        );
      }

      case "Spacer":
        return <Box key={key} flexGrow={1} />;

      case "Divider":
        return (
          <Box
            key={key}
            height={1}
            width="100%"
            border={["bottom"]}
            borderColor={theme.borderSubtle}
            customBorderChars={ThinRuleChars}
          />
        );

      case "Title": {
        const text = displayCardRefs(String(p["text"] ?? ""));
        const size = String(p["size"] ?? "md");
        return (
          <Text
            key={key}
            fg={size === "lg" || size === "xl" ? theme.primary : theme.text}
            attributes={TextAttributes.BOLD}
            wrapMode="word"
          >
            {text}
          </Text>
        );
      }

      case "Text": {
        const text = displayCardRefs(String(p["text"] ?? ""));
        if (/(?:\*\*|`|\[[^\]]+\]\([^)]+\))/u.test(text)) {
          return (
            <Markdown
              key={key}
              syntaxStyle={syntaxStyle}
              content={text}
              conceal
              fg={typeof p["color"] === "string" ? badgeColor(p["color"]) : theme.text}
              bg={parentBg}
            />
          );
        }
        const color = typeof p["color"] === "string" ? badgeColor(p["color"]) : theme.text;
        return (
          <Text
            key={key}
            fg={color}
            attributes={p["weight"] === "bold" || p["weight"] === "semibold" ? TextAttributes.BOLD : undefined}
            wrapMode="word"
          >
            {text}
          </Text>
        );
      }

      case "Caption":
      case "Label": {
        const text = displayCardRefs(String(p["text"] ?? ""));
        return (
          <Text key={key} fg={theme.textMuted} flexShrink={0}>
            {text}
          </Text>
        );
      }

      case "Badge": {
        const text = String(p["text"] ?? "");
        const color = badgeColor(typeof p["color"] === "string" ? p["color"] : undefined);
        return (
          <Box key={key} backgroundColor={theme.backgroundElement} paddingLeft={1} paddingRight={1} flexShrink={0}>
            <Text fg={color}>{text}</Text>
          </Box>
        );
      }

      case "Link": {
        const url = String(p["url"] ?? "");
        const text = String(p["text"] ?? url);
        return (
          <Text key={key} fg={theme.secondary} attributes={TextAttributes.UNDERLINE} wrapMode="none" truncate
            onMouseUp={() => { if (!annotateMode && /^https?:\/\//iu.test(url)) openExternalUrl(url); }}>
            {text}
          </Text>
        );
      }

      case "Markdown": {
        const content = displayCardRefs(String(p["text"] ?? ""));
        if (!content.trim()) return null;
        return (
          <Markdown
            key={key}
            syntaxStyle={syntaxStyle}
            content={content}
            conceal
            fg={theme.text}
            bg={parentBg}
          />
        );
      }

      case "Quote": {
        const text = displayCardRefs(String(p["text"] ?? ""));
        return (
          <Box
            key={key}
            border={["left"]}
            borderColor={theme.border}
            customBorderChars={SplitBorderChars}
            paddingLeft={2}
            flexDirection="column"
          >
            <Text fg={theme.textMuted} wrapMode="word">
              {text}
            </Text>
          </Box>
        );
      }

      case "Code": {
        const code = String(p["code"] ?? "");
        const lang = typeof p["language"] === "string" ? p["language"] : undefined;
        return (
          <Box key={key} backgroundColor={theme.backgroundElement} paddingLeft={2} paddingRight={2} paddingTop={1} paddingBottom={1}>
            <Code content={code} filetype={lang} syntaxStyle={syntaxStyle} />
          </Box>
        );
      }

      case "Diff": {
        const bIdx = nextBlockIndex();
        const hunks = String(p["hunks"] ?? "");
        if (!hunks.trim()) return null;
        return wrapAnnotatable(
          bIdx,
          key,
          <Box flexDirection="column" width="100%">
            {typeof p["filename"] === "string" ? (
              <Text fg={theme.textMuted} attributes={TextAttributes.BOLD}>
                {p["filename"]}
              </Text>
            ) : null}
            <Diff
              diff={hunks}
              view="unified"
              syntaxStyle={syntaxStyle}
              fg={theme.text}
              addedBg={theme.diffAddedBg}
              removedBg={theme.diffRemovedBg}
              contextBg={theme.diffContextBg}
              addedSignColor={theme.diffAdded}
              removedSignColor={theme.diffRemoved}
              lineNumberFg={theme.diffLineNumber}
              addedLineNumberBg={theme.diffAddedLineNumberBg}
              removedLineNumberBg={theme.diffRemovedLineNumberBg}
              showLineNumbers
            />
          </Box>,
        );
      }

      case "List": {
        const items = Array.isArray(p["items"]) ? p["items"] : [];
        return (
          <Box key={key} flexDirection="column" gap={0} width="100%">
            {renderNode(items, `${key}-li`, parentBg)}
          </Box>
        );
      }

      case "ListItem": {
        const bIdx = nextBlockIndex();
        const title = displayCardRefs(String(p["title"] ?? ""));
        const desc = typeof p["description"] === "string" ? displayCardRefs(p["description"]) : "";
        return wrapAnnotatable(
          bIdx,
          key,
          <Box flexDirection="column" paddingLeft={1}>
            <Text fg={theme.text} wrapMode="word">
              <Span fg={theme.primary}>•</Span> <Span fg={theme.text}>{title}</Span>
              {desc ? <Span fg={theme.textMuted}>  {desc}</Span> : null}
            </Text>
            {p["children"] ? renderNode(p["children"], `${key}-lic`, parentBg) : null}
          </Box>,
        );
      }

      case "Table": {
        const cols = Array.isArray(p["columns"]) ? p["columns"].map(String) : [];
        const rows = Array.isArray(p["rows"]) ? (p["rows"] as unknown[]) : [];
        return (
          <Box key={key} flexDirection="column" width="100%">
            <Box flexDirection="row" gap={2} border={["bottom"]} borderColor={theme.borderSubtle} customBorderChars={ThinRuleChars}>
              {cols.map((col, ci) => (
                <Text key={`${key}-h-${ci}`} fg={theme.textMuted} attributes={TextAttributes.BOLD} flexGrow={1}>
                  {col}
                </Text>
              ))}
            </Box>
            {rows.map((row, ri) => {
              const cells = Array.isArray(row) ? row : [];
              return (
                <Box key={`${key}-r-${ri}`} flexDirection="row" gap={2}>
                  {cols.map((_, ci) => (
                    <Text key={`${key}-c-${ri}-${ci}`} fg={theme.text} flexGrow={1} wrapMode="word">
                      {displayCardRefs(String(cells[ci] ?? ""))}
                    </Text>
                  ))}
                </Box>
              );
            })}
          </Box>
        );
      }

      case "RadioGroup":
      case "Video":
      case "Image": {
        const bIdx = nextBlockIndex();
        const idx = nextControlIndex();
        const ctrl = parsed.controls[idx];
        return ctrl ? <Box id={`control-${idx}`} key={key}>{renderControl(ctrl, idx, key, bIdx)}</Box> : null;
      }

      case "Select":
      case "SegmentedControl":
      case "Checkbox":
      case "Input":
      case "TextArea":
      case "Button":
      case "SecretInput":
      case "SecretLink":
      case "CardEmbed": {
        const idx = nextControlIndex();
        const ctrl = parsed.controls[idx];
        return ctrl ? <Box id={`control-${idx}`} key={key}>{renderControl(ctrl, idx, key)}</Box> : null;
      }

      default: {
        if (p["children"] !== undefined) {
          return (
            <Box key={key} flexDirection="column" gap={1}>
              {renderNode(p["children"], `${key}-d`, parentBg)}
            </Box>
          );
        }
        return null;
      }
    }
  };

  return (
    <Box flexDirection="column" gap={1} width="100%">
      {renderNode(parsed.root, "root", baseBg)}
    </Box>
  );
}
