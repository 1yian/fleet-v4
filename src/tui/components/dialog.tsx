import { RGBA, TextAttributes, type KeyEvent } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { useMemo, useState } from "react";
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
    if (key.name === "up" || (key.ctrl && key.name === "p")) {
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
    <box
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
      <box
        width={dialogW}
        backgroundColor={theme.backgroundPanel}
        paddingTop={1}
        paddingBottom={1}
        flexDirection="column"
        onMouseUp={(e: { stopPropagation(): void }) => e.stopPropagation()}
      >
        <box flexDirection="row" justifyContent="space-between" paddingLeft={3} paddingRight={3}>
          <text fg={theme.text} attributes={TextAttributes.BOLD}>
            {props.title}
          </text>
          <text fg={theme.textMuted} onMouseUp={props.onClose}>
            esc
          </text>
        </box>

        <box paddingLeft={3} paddingRight={3} paddingTop={1} paddingBottom={1}>
          <input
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
        </box>

        <scrollbox maxHeight={listHeight} horizontalScrollbarOptions={{ visible: false }} verticalScrollbarOptions={{ visible: false }}>
          <box flexDirection="column" paddingLeft={1} paddingRight={1}>
            {filtered.length === 0 ? (
              <box paddingLeft={2} paddingRight={2}>
                <text fg={theme.textMuted}>No results found</text>
              </box>
            ) : null}
            {filtered.map((opt, i) => {
              const showCategory = opt.category && opt.category !== lastCategory;
              lastCategory = opt.category;
              const active = i === safeIdx;
              return (
                <box key={opt.id} flexDirection="column">
                  {showCategory ? (
                    <box paddingTop={i === 0 ? 0 : 1} paddingLeft={2}>
                      <text fg={theme.primary} attributes={TextAttributes.BOLD}>
                        {opt.category}
                      </text>
                    </box>
                  ) : null}
                  <box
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
                    <box flexDirection="row" gap={1} flexGrow={1} minWidth={0}>
                      <text
                        fg={active ? theme.primaryText : opt.current ? theme.primary : theme.text}
                        attributes={active ? TextAttributes.BOLD : undefined}
                        wrapMode="none"
                        truncate
                      >
                        {opt.current ? "● " : ""}
                        {opt.title}
                      </text>
                      {opt.description ? (
                        <text
                          fg={active ? theme.primaryText : theme.textMuted}
                          wrapMode="none"
                          truncate
                          flexShrink={1}
                        >
                          {opt.description}
                        </text>
                      ) : null}
                    </box>
                    {opt.shortcut ? (
                      <text fg={active ? theme.primaryText : theme.textMuted} flexShrink={0}>
                        {opt.shortcut}
                      </text>
                    ) : null}
                  </box>
                </box>
              );
            })}
          </box>
        </scrollbox>

        <box flexDirection="row" justifyContent="space-between" paddingLeft={3} paddingRight={3} paddingTop={1}>
          <text fg={theme.textMuted}>
            <span fg={theme.text}>↑/↓</span> navigate   <span fg={theme.text}>enter</span> select
          </text>
          <text fg={theme.textMuted}>
            <span fg={theme.text}>esc</span> close
          </text>
        </box>
      </box>
    </box>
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
    ["ctrl+i", "Open next Inbox decision card"],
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
    <box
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
      <box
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
        <box flexDirection="row" justifyContent="space-between">
          <text fg={theme.text} attributes={TextAttributes.BOLD}>
            Keyboard shortcuts
          </text>
          <text fg={theme.textMuted} onMouseUp={props.onClose}>
            esc
          </text>
        </box>
        <box flexDirection="column">
          {rows.map(([keys, desc]) => (
            <box key={keys} flexDirection="row" gap={2}>
              <text fg={theme.primary} width={18} flexShrink={0}>
                {keys}
              </text>
              <text fg={theme.text} flexGrow={1}>
                {desc}
              </text>
            </box>
          ))}
        </box>
      </box>
    </box>
  );
}
