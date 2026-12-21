import { Box, Input, ScrollBox, Span, Text } from "../elements.ts";
import { RGBA, TextAttributes, type KeyEvent, type ScrollBoxRenderable } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { FleetTheme } from "../theme.ts";

export interface DialogOption {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly category?: string;
  readonly shortcut?: string;
  readonly current?: boolean;
  readonly onSelect: () => void;
  readonly onHighlight?: () => void;
}

export function SelectDialog(props: {
  readonly title: string;
  readonly placeholder?: string;
  readonly options: readonly DialogOption[];
  readonly theme: FleetTheme;
  readonly width: number;
  readonly height: number;
  readonly onClose: () => void;
}) {
  const { theme } = props;
  const [query, setQuery] = useState("");
  const [selectedIdx, setSelectedIdx] = useState(0);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return props.options;
    return props.options.filter(
      (opt) =>
        opt.title.toLowerCase().includes(q) ||
        (opt.description ?? "").toLowerCase().includes(q) ||
        (opt.category ?? "").toLowerCase().includes(q),
    );
  }, [props.options, query]);

  const safeIdx = filtered.length === 0 ? 0 : Math.min(selectedIdx, filtered.length - 1);

  const list = useRef<ScrollBoxRenderable | null>(null);
  useEffect(() => { list.current?.scrollChildIntoView(`option-${safeIdx}`); }, [safeIdx, query]);

  const move = (delta: number) => {
    if (filtered.length === 0) return;
    const next = (safeIdx + delta + filtered.length) % filtered.length;
    setSelectedIdx(next);
    filtered[next]?.onHighlight?.();
  };

  useKeyboard((key: KeyEvent) => {
    if (key.name === "escape") {
      key.preventDefault();
      props.onClose();
      return;
    }
    if (key.name === "down" || (key.ctrl && key.name === "n")) {
      key.preventDefault();
      move(1);
      return;
    }
    if (key.name === "up") {
      key.preventDefault();
      move(-1);
      return;
    }
    if (key.name === "return" || key.name === "linefeed") {
      key.preventDefault();
      const target = filtered[safeIdx];
      if (target) target.onSelect();
    }
  });

  const dialogW = Math.min(64, Math.max(36, props.width - 6));
  const topGap = Math.max(2, Math.floor(props.height / 5));
  const listHeight = Math.max(6, Math.min(16, props.height - topGap - 9));

  let lastCategory: string | undefined;

  return (
    <Box
      position="absolute"
      zIndex={3000}
      left={0}
      top={0}
      width={props.width}
      height={props.height}
      alignItems="center"
      paddingTop={topGap}
      backgroundColor={RGBA.fromInts(0, 0, 0, 150)}
      onMouseUp={props.onClose}
    >
      <Box
        width={dialogW}
        backgroundColor={theme.backgroundPanel}
        paddingTop={1}
        paddingBottom={1}
        flexDirection="column"
        onMouseUp={(e: { stopPropagation(): void }) => e.stopPropagation()}
      >
        <Box flexDirection="row" justifyContent="space-between" paddingLeft={3} paddingRight={3}>
          <Text fg={theme.text} attributes={TextAttributes.BOLD}>
            {props.title}
          </Text>
          <Text fg={theme.textMuted} onMouseUp={props.onClose}>
            esc
          </Text>
        </Box>

        <Box paddingLeft={3} paddingRight={3} paddingTop={1} paddingBottom={1}>
          <Input
            width="100%"
            value={query}
            focused
            placeholder={props.placeholder ?? "Search..."}
            placeholderColor={theme.textMuted}
            textColor={theme.text}
            focusedTextColor={theme.text}
            focusedBackgroundColor={theme.backgroundElement}
            cursorColor={theme.primary}
            onInput={(next: string) => {
              setQuery(next);
              setSelectedIdx(0);
            }}
          />
        </Box>

        <ScrollBox ref={list} maxHeight={listHeight} horizontalScrollbarOptions={{ visible: false }} verticalScrollbarOptions={{ visible: false }}>
          <Box flexDirection="column" paddingLeft={1} paddingRight={1}>
            {filtered.length === 0 ? (
              <Box paddingLeft={2} paddingRight={2}>
                <Text fg={theme.textMuted}>No results found</Text>
              </Box>
            ) : null}
            {filtered.map((opt, i) => {
              const showCategory = opt.category && opt.category !== lastCategory;
              lastCategory = opt.category;
              const active = i === safeIdx;
              return (
                <Box id={`option-${i}`} key={opt.id} flexDirection="column">
                  {showCategory ? (
                    <Box paddingTop={i === 0 ? 0 : 1} paddingLeft={2}>
                      <Text fg={theme.primary} attributes={TextAttributes.BOLD}>
                        {opt.category}
                      </Text>
                    </Box>
                  ) : null}
                  <Box
                    flexDirection="row"
                    justifyContent="space-between"
                    gap={2}
                    paddingLeft={2}
                    paddingRight={2}
                    backgroundColor={active ? theme.primary : "transparent"}
                    onMouseOver={() => {
                      setSelectedIdx(i);
                      opt.onHighlight?.();
                    }}
                    onMouseUp={() => opt.onSelect()}
                  >
                    <Box flexDirection="row" gap={1} flexGrow={1} minWidth={0}>
                      <Text
                        fg={active ? theme.primaryText : opt.current ? theme.primary : theme.text}
                        attributes={active ? TextAttributes.BOLD : undefined}
                        wrapMode="none"
                        truncate
                      >
                        {opt.current ? "● " : ""}
                        {opt.title}
                      </Text>
                      {opt.description ? (
                        <Text
                          fg={active ? theme.primaryText : theme.textMuted}
                          wrapMode="none"
                          truncate
                          flexShrink={1}
                        >
                          {opt.description}
                        </Text>
                      ) : null}
                    </Box>
                    {opt.shortcut ? (
                      <Text fg={active ? theme.primaryText : theme.textMuted} flexShrink={0}>
                        {opt.shortcut}
                      </Text>
                    ) : null}
                  </Box>
                </Box>
              );
            })}
          </Box>
        </ScrollBox>

        <Box flexDirection="row" justifyContent="space-between" paddingLeft={3} paddingRight={3} paddingTop={1}>
          <Text fg={theme.textMuted}>
            <Span fg={theme.text}>↑/↓</Span> navigate   <Span fg={theme.text}>enter</Span> select
          </Text>
          <Text fg={theme.textMuted}>
            <Span fg={theme.text}>esc</Span> close
          </Text>
        </Box>
      </Box>
    </Box>
  );
}

export function HelpDialog(props: {
  readonly theme: FleetTheme;
  readonly width: number;
  readonly height: number;
  readonly onClose: () => void;
}) {
  const { theme } = props;
  const dialogW = Math.min(62, Math.max(38, props.width - 6));
  const topGap = Math.max(2, Math.floor(props.height / 6));

  useKeyboard((key: KeyEvent) => {
    if (key.name === "escape" || key.name === "q" || key.raw === "?") {
      key.preventDefault();
      props.onClose();
    }
  });

  const rows: ReadonlyArray<readonly [string, string]> = [
    ["ctrl+p / ctrl+k", "Open command & card palette"],
    ["/", "Autocomplete prompt commands"],
    ["f1 / f2 / f3", "First Mate / next Inbox item / worker"],
    ["esc", "Return from card page to First Mate chat"],
    ["ctrl+b", "Toggle right Fleet sidebar"],
    ["ctrl+t", "Switch color theme"],
    ["a", "Toggle Annotate mode on Inbox card"],
    ["↑ / ↓ + enter", "Target block and pin note (in Annotate)"],
    ["ctrl+s", "Send pinned annotations together"],
    ["tab / shift+tab", "Cycle OpenUI controls in Inbox card"],
    ["o", "Open current card in Web UI"],
    ["s", "Snooze current Inbox decision card"],
    ["d", "Toggle Overview / Diff on worker card"],
    ["mouse drag", "Select text and auto-copy (OSC 52)"],
    ["ctrl+c / ctrl+q", "Quit Fleet TUI"],
  ];

  return (
    <Box
      position="absolute"
      zIndex={3000}
      left={0}
      top={0}
      width={props.width}
      height={props.height}
      alignItems="center"
      paddingTop={topGap}
      backgroundColor={RGBA.fromInts(0, 0, 0, 150)}
      onMouseUp={props.onClose}
    >
      <Box
        width={dialogW}
        backgroundColor={theme.backgroundPanel}
        paddingTop={1}
        paddingBottom={1}
        paddingLeft={3}
        paddingRight={3}
        flexDirection="column"
        gap={1}
        onMouseUp={(e: { stopPropagation(): void }) => e.stopPropagation()}
      >
        <Box flexDirection="row" justifyContent="space-between">
          <Text fg={theme.text} attributes={TextAttributes.BOLD}>
            Keyboard shortcuts
          </Text>
          <Text fg={theme.textMuted} onMouseUp={props.onClose}>
            esc
          </Text>
        </Box>
        <Box flexDirection="column">
          {rows.map(([keys, desc]) => (
            <Box key={keys} flexDirection="row" gap={2}>
              <Text fg={theme.primary} width={18} flexShrink={0}>
                {keys}
              </Text>
              <Text fg={theme.text} flexGrow={1}>
                {desc}
              </Text>
            </Box>
          ))}
        </Box>
      </Box>
    </Box>
  );
}
