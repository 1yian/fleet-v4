import { TextAttributes, type KeyEvent, type TextareaRenderable } from "@opentui/core";
import { useEffect, useRef, useState } from "react";
import type { FleetTheme } from "../theme.ts";
import { OPENCODE_BLOCK_FRAMES, PromptBottomHalfChars, PromptLeftCapChars, SplitBorderChars } from "../theme.ts";

export function PromptBox(props: {
  readonly theme: FleetTheme;
  readonly focused: boolean;
  readonly streaming: boolean;
  readonly preview: boolean;
  readonly connected: boolean;
  readonly serverLabel: string;
  readonly onSubmit: (text: string) => void;
  readonly onInterrupt: () => void;
  readonly onOpenPalette: () => void;
}) {
  const inputRef = useRef<TextareaRenderable | null>(null);
  const [frame, setFrame] = useState(0);
  const { theme } = props;

  useEffect(() => {
    if (!props.streaming) return;
    const timer = setInterval(() => setFrame((n) => (n + 1) % OPENCODE_BLOCK_FRAMES.length), 65);
    return () => clearInterval(timer);
  }, [props.streaming]);

  const accentColor = props.streaming ? theme.warning : props.focused ? theme.primary : theme.border;

  const handleSubmit = () => {
    const node = inputRef.current;
    if (!node) return;
    const text = node.plainText.trim();
    if (!text) return;
    node.clear();
    props.onSubmit(text);
  };

  return (
    <box width="100%" flexDirection="column" flexShrink={0}>
      <box
        width="100%"
        border={["left"]}
        borderColor={accentColor}
        customBorderChars={{ ...SplitBorderChars, bottomLeft: "╹" }}
      >
        <box
          width="100%"
          paddingLeft={2}
          paddingRight={2}
          paddingTop={1}
          backgroundColor={theme.backgroundPanel}
          flexDirection="column"
        >
          <textarea
            ref={inputRef}
            width="100%"
            minHeight={1}
            maxHeight={6}
            focused={props.focused}
            placeholder="Ask First Mate anything..."
            placeholderColor={theme.textMuted}
            textColor={theme.text}
            focusedTextColor={theme.text}
            focusedBackgroundColor="transparent"
            cursorColor={props.focused ? theme.primary : theme.backgroundPanel}
            onKeyDown={(e: KeyEvent) => {
              if ((e.name === "return" || e.name === "linefeed") && !e.shift && !e.meta && !e.option) {
                e.preventDefault();
                handleSubmit();
              }
            }}
            onSubmit={handleSubmit}
          />
          <box flexDirection="row" paddingTop={1} gap={2} justifyContent="space-between">
            <box flexDirection="row" gap={1}>
              <text fg={props.focused ? theme.primary : theme.textMuted} attributes={TextAttributes.BOLD}>
                First Mate
              </text>
              <text fg={theme.textMuted}>
                {props.preview ? "preview mode" : props.connected ? "live" : "reconnecting"}
              </text>
            </box>
            <text fg={theme.textDim}>enter send   shift+enter newline</text>
          </box>
        </box>
      </box>
      <box height={1} width="100%" border={["left"]} borderColor={accentColor} customBorderChars={PromptLeftCapChars}>
        <box
          height={1}
          width="100%"
          border={["bottom"]}
          borderColor={theme.backgroundPanel}
          customBorderChars={PromptBottomHalfChars}
        />
      </box>
      <box width="100%" flexDirection="row" justifyContent="space-between" gap={2} paddingLeft={1} paddingRight={1}>
        {props.streaming ? (
          <box flexDirection="row" gap={1}>
            <text fg={theme.primary}>{OPENCODE_BLOCK_FRAMES[frame]}</text>
            <text fg={theme.text} onMouseUp={props.onInterrupt}>
              esc <span fg={theme.textMuted}>interrupt</span>
            </text>
          </box>
        ) : (
          <text fg={theme.textMuted} wrapMode="none" truncate>
            {props.serverLabel}
          </text>
        )}
        <box flexDirection="row" gap={2} flexShrink={0}>
          <text fg={theme.textMuted} onMouseUp={props.onOpenPalette}>
            <span fg={theme.text}>ctrl+p</span> commands
          </text>
          <text fg={theme.textMuted}>
            <span fg={theme.text}>ctrl+b</span> sidebar
          </text>
        </box>
      </box>
    </box>
  );
}
