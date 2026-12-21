import { TextAttributes, type SyntaxStyle } from "@opentui/core";
import type { ElementNode } from "@openuidev/lang-core";
import type React from "react";
import { displayCardRefs } from "../../board/cardIds.ts";
import type { VisualAnnotation } from "../../board/types.ts";
import type { AnnotatableBlock, OpenUiControl, ParsedOpenUi } from "../openui-parse.ts";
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
  readonly annotations?: readonly VisualAnnotation[];
  readonly onSelectBlock?: (index: number, openEditor: boolean) => void;
  readonly onFocusControl?: (index: number) => void;
  readonly onChangeField?: (name: string, value: unknown) => void;
  readonly onStartEditInput?: (name: string) => void;
  readonly onFinishEditInput?: () => void;
  readonly onSubmitButton?: (label: string, message?: string) => void;
  readonly onOpenWeb?: () => void;
  readonly onJumpCard?: (cardId: string) => void;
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
      if (pin && pin.selector === block.selector) out.push({ num: i + 1, pin });
    }
    return out;
  };

  const renderPinNotes = (pins: ReadonlyArray<{ readonly num: number; readonly pin: VisualAnnotation }>, key: string) => {
    if (pins.length === 0) return null;
    return (
      <box key={`${key}-pins`} flexDirection="column" gap={0} marginTop={0}>
        {pins.map(({ num, pin }) => (
          <box
            key={`${key}-pin-${pin.id}`}
            flexDirection="row"
            gap={1}
            backgroundColor={theme.backgroundElement}
            paddingLeft={1}
            paddingRight={1}
          >
            <box backgroundColor={theme.primary} paddingLeft={1} paddingRight={1} flexShrink={0}>
              <text fg={theme.primaryText} attributes={TextAttributes.BOLD}>
                {num}
              </text>
            </box>
            <text fg={theme.text} wrapMode="word" flexGrow={1}>
              {pin.comment}
            </text>
          </box>
        ))}
      </box>
    );
  };

  if (!parsed.root) {
    if (!parsed.fallbackText) {
      return <text fg={theme.textMuted}>No content.</text>;
    }
    return (
      <markdown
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
      <box
        key={key}
        width="100%"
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
          <box flexDirection="row" justifyContent="space-between">
            <text fg={theme.primary} attributes={TextAttributes.BOLD}>
              ● {block?.targetLabel ?? "Block"}
            </text>
            <text fg={theme.primary}>enter pin note</text>
          </box>
        ) : null}
        {inner}
        {renderPinNotes(pins, key)}
      </box>
    );
  };

  const renderControl = (ctrl: OpenUiControl, idx: number, key: string, blockIdx?: number): React.ReactNode => {
    const isFocused = !annotateMode && focusedIndex === idx;

    if (ctrl.kind === "radio" || ctrl.kind === "select") {
      const current = String(formState[ctrl.name] ?? "");
      const body = (
        <box flexDirection="column" gap={0}>
          {ctrl.label ? (
            <text fg={isFocused ? theme.primary : theme.textMuted} attributes={TextAttributes.BOLD}>
              {ctrl.label}
            </text>
          ) : null}
          {ctrl.items.map((item, i) => {
            const selected = item.value === current;
            const activeRow = isFocused && selected;
            return (
              <box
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
                <text
                  fg={selected ? theme.text : theme.textMuted}
                  attributes={selected ? TextAttributes.BOLD : undefined}
                  wrapMode="word"
                >
                  <span fg={activeRow ? theme.primary : selected ? theme.secondary : theme.textDim}>
                    {selected ? "●" : "○"}
                  </span>{" "}
                  {displayCardRefs(item.label)}
                </text>
                {item.description ? (
                  <text fg={theme.textMuted} paddingLeft={2} wrapMode="word">
                    {displayCardRefs(item.description)}
                  </text>
                ) : null}
              </box>
            );
          })}
        </box>
      );
      return blockIdx !== undefined ? wrapAnnotatable(blockIdx, key, body) : <box key={key}>{body}</box>;
    }

    if (ctrl.kind === "checkbox") {
      const checked = Boolean(formState[ctrl.name]);
      return (
        <box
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
          <text fg={checked ? theme.text : theme.textMuted}>
            <span fg={checked ? theme.success : theme.textDim}>{checked ? "[x]" : "[ ]"}</span>{" "}
            {displayCardRefs(ctrl.label)}
          </text>
        </box>
      );
    }

    if (ctrl.kind === "input") {
      const value = String(formState[ctrl.name] ?? "");
      const editing = !annotateMode && props.editingInputName === ctrl.name;
      return (
        <box key={key} flexDirection="column">
          {ctrl.label ? (
            <text fg={isFocused || editing ? theme.primary : theme.textMuted} attributes={TextAttributes.BOLD}>
              {ctrl.label}
            </text>
          ) : null}
          <box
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
              <input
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
              <text fg={value ? theme.text : theme.textMuted} wrapMode="word">
                {value || ctrl.placeholder || "Press Enter to edit..."}
              </text>
            )}
          </box>
        </box>
      );
    }

    if (ctrl.kind === "button") {
      const isPrimary = ctrl.variant === "primary" || ctrl.variant === "default" || !ctrl.variant;
      const bg = isFocused ? theme.primary : isPrimary ? theme.text : theme.backgroundElement;
      const fg = isFocused || isPrimary ? theme.primaryText : theme.text;
      return (
        <box
          key={key}
          alignSelf="flex-start"
          backgroundColor={bg}
          paddingLeft={2}
          paddingRight={2}
          onMouseUp={() => {
            if (annotateMode) return;
            props.onFocusControl?.(idx);
            props.onSubmitButton?.(ctrl.label, ctrl.message);
          }}
        >
          <text fg={fg} attributes={TextAttributes.BOLD}>
            {ctrl.label}
          </text>
        </box>
      );
    }

    const kindLabel =
      ctrl.mediaKind === "video"
        ? "Video"
        : ctrl.mediaKind === "image"
          ? "Image"
          : ctrl.mediaKind === "secret"
            ? "Secret"
            : "Card";
    const accent =
      ctrl.mediaKind === "secret"
        ? theme.warning
        : ctrl.mediaKind === "card"
          ? theme.secondary
          : isFocused
            ? theme.primary
            : theme.textMuted;

    const row = (
      <box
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
          if (ctrl.mediaKind === "card" && ctrl.detail) props.onJumpCard?.(ctrl.detail);
          else props.onOpenWeb?.();
        }}
      >
        <box flexDirection="row" gap={2} flexGrow={1} minWidth={0}>
          <text fg={accent} attributes={TextAttributes.BOLD} flexShrink={0}>
            {kindLabel}
          </text>
          <text fg={theme.text} wrapMode="none" truncate flexGrow={1}>
            {ctrl.label}
          </text>
        </box>
        <text fg={isFocused ? theme.primary : theme.textMuted} flexShrink={0}>
          {annotateMode ? "click to pin" : ctrl.mediaKind === "card" ? "enter open" : "o open in web"}
        </text>
      </box>
    );

    return blockIdx !== undefined ? wrapAnnotatable(blockIdx, key, row) : <box key={key}>{row}</box>;
  };

  const renderNode = (raw: unknown, key: string, parentBg: string): React.ReactNode => {
    if (Array.isArray(raw)) {
      return raw.map((child, i) => renderNode(child, `${key}-${i}`, parentBg));
    }
    if (!isElement(raw)) return null;
    const p = (raw.props ?? {}) as Record<string, unknown>;

    switch (raw.typeName) {
      case "Col":
      case "Form": {
        return (
          <box key={key} flexDirection="column" gap={1} width="100%">
            {renderNode(p["children"], `${key}-c`, parentBg)}
          </box>
        );
      }

      case "Row": {
        const children = Array.isArray(p["children"]) ? p["children"] : [];
        const hasSpacer = children.some((c) => isElement(c) && c.typeName === "Spacer");
        const filtered = children.filter((c) => !(isElement(c) && c.typeName === "Spacer"));
        return (
          <box
            key={key}
            flexDirection="row"
            flexWrap={p["wrap"] ? "wrap" : "no-wrap"}
            justifyContent={hasSpacer ? "space-between" : "flex-start"}
            gap={1}
            width="100%"
          >
            {renderNode(filtered, `${key}-r`, parentBg)}
          </box>
        );
      }

      case "Box":
      case "Grid":
      case "Carousel": {
        const dir = p["direction"] === "row" ? "row" : "column";
        return (
          <box key={key} flexDirection={dir} gap={1} width="100%">
            {renderNode(p["children"], `${key}-b`, parentBg)}
          </box>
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
        return <box key={key} flexGrow={1} />;

      case "Divider":
        return (
          <box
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
          <text
            key={key}
            fg={size === "lg" || size === "xl" ? theme.primary : theme.text}
            attributes={TextAttributes.BOLD}
            wrapMode="word"
          >
            {text}
          </text>
        );
      }

      case "Text": {
        const text = displayCardRefs(String(p["text"] ?? ""));
        if (/(?:\*\*|`|\[[^\]]+\]\([^)]+\))/u.test(text)) {
          return (
            <markdown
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
          <text
            key={key}
            fg={color}
            attributes={p["weight"] === "bold" || p["weight"] === "semibold" ? TextAttributes.BOLD : undefined}
            wrapMode="word"
          >
            {text}
          </text>
        );
      }

      case "Caption":
      case "Label": {
        const text = displayCardRefs(String(p["text"] ?? ""));
        return (
          <text key={key} fg={theme.textMuted} flexShrink={0}>
            {text}
          </text>
        );
      }

      case "Badge": {
        const text = String(p["text"] ?? "");
        const color = badgeColor(typeof p["color"] === "string" ? p["color"] : undefined);
        return (
          <box key={key} backgroundColor={theme.backgroundElement} paddingLeft={1} paddingRight={1} flexShrink={0}>
            <text fg={color}>{text}</text>
          </box>
        );
      }

      case "Link": {
        const text = String(p["text"] ?? p["url"] ?? "");
        return (
          <text key={key} fg={theme.secondary} attributes={TextAttributes.UNDERLINE} wrapMode="none" truncate>
            {text}
          </text>
        );
      }

      case "Markdown": {
        const content = displayCardRefs(String(p["text"] ?? ""));
        if (!content.trim()) return null;
        return (
          <markdown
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
          <box
            key={key}
            border={["left"]}
            borderColor={theme.border}
            customBorderChars={SplitBorderChars}
            paddingLeft={2}
            flexDirection="column"
          >
            <text fg={theme.textMuted} wrapMode="word">
              {text}
            </text>
          </box>
        );
      }

      case "Code": {
        const code = String(p["code"] ?? "");
        const lang = typeof p["language"] === "string" ? p["language"] : undefined;
        return (
          <box key={key} backgroundColor={theme.backgroundElement} paddingLeft={2} paddingRight={2} paddingTop={1} paddingBottom={1}>
            <code content={code} filetype={lang} syntaxStyle={syntaxStyle} />
          </box>
        );
      }

      case "Diff": {
        const bIdx = nextBlockIndex();
        const hunks = String(p["hunks"] ?? "");
        if (!hunks.trim()) return null;
        return wrapAnnotatable(
          bIdx,
          key,
          <box flexDirection="column" width="100%">
            {typeof p["filename"] === "string" ? (
              <text fg={theme.textMuted} attributes={TextAttributes.BOLD}>
                {p["filename"]}
              </text>
            ) : null}
            <diff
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
          </box>,
        );
      }

      case "List": {
        const items = Array.isArray(p["items"]) ? p["items"] : [];
        return (
          <box key={key} flexDirection="column" gap={0} width="100%">
            {renderNode(items, `${key}-li`, parentBg)}
          </box>
        );
      }

      case "ListItem": {
        const bIdx = nextBlockIndex();
        const title = displayCardRefs(String(p["title"] ?? ""));
        const desc = typeof p["description"] === "string" ? displayCardRefs(p["description"]) : "";
        return wrapAnnotatable(
          bIdx,
          key,
          <box flexDirection="column" paddingLeft={1}>
            <text fg={theme.text} wrapMode="word">
              <span fg={theme.primary}>•</span> <span fg={theme.text}>{title}</span>
              {desc ? <span fg={theme.textMuted}>  {desc}</span> : null}
            </text>
            {p["children"] ? renderNode(p["children"], `${key}-lic`, parentBg) : null}
          </box>,
        );
      }

      case "Table": {
        const cols = Array.isArray(p["columns"]) ? p["columns"].map(String) : [];
        const rows = Array.isArray(p["rows"]) ? (p["rows"] as unknown[]) : [];
        return (
          <box key={key} flexDirection="column" width="100%">
            <box flexDirection="row" gap={2} border={["bottom"]} borderColor={theme.borderSubtle} customBorderChars={ThinRuleChars}>
              {cols.map((col, ci) => (
                <text key={`${key}-h-${ci}`} fg={theme.textMuted} attributes={TextAttributes.BOLD} flexGrow={1}>
                  {col}
                </text>
              ))}
            </box>
            {rows.map((row, ri) => {
              const cells = Array.isArray(row) ? row : [];
              return (
                <box key={`${key}-r-${ri}`} flexDirection="row" gap={2}>
                  {cols.map((_, ci) => (
                    <text key={`${key}-c-${ri}-${ci}`} fg={theme.text} flexGrow={1} wrapMode="word">
                      {displayCardRefs(String(cells[ci] ?? ""))}
                    </text>
                  ))}
                </box>
              );
            })}
          </box>
        );
      }

      case "RadioGroup": {
        const bIdx = nextBlockIndex();
        const idx = nextControlIndex();
        const ctrl = parsed.controls[idx];
        return ctrl ? renderControl(ctrl, idx, key, bIdx) : null;
      }

      case "Video":
      case "Image": {
        const bIdx = nextBlockIndex();
        const idx = nextControlIndex();
        const ctrl = parsed.controls[idx];
        return ctrl ? renderControl(ctrl, idx, key, bIdx) : null;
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
        return ctrl ? renderControl(ctrl, idx, key) : null;
      }

      default: {
        if (p["children"] !== undefined) {
          return (
            <box key={key} flexDirection="column" gap={1}>
              {renderNode(p["children"], `${key}-d`, parentBg)}
            </box>
          );
        }
        return null;
      }
    }
  };

  return (
    <box flexDirection="column" gap={1} width="100%">
      {renderNode(parsed.root, "root", baseBg)}
    </box>
  );
}
