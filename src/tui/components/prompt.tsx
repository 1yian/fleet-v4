import { Box, Span, Text, TextArea } from "../elements.ts";
import { TextAttributes, type KeyEvent, type TextareaRenderable } from "@opentui/core";
import { useEffect, useRef, useState } from "react";
import type { DialogOption } from "./dialog.tsx";
import type { FleetTheme } from "../theme.ts";
import { OPENCODE_BLOCK_FRAMES, PromptBottomHalfChars, PromptLeftCapChars, SplitBorderChars } from "../theme.ts";

export function PromptBox(props: {
  readonly theme: FleetTheme;
  readonly focused: boolean;
  readonly streaming: boolean;
  readonly preview: boolean;
  readonly connected: boolean;
  readonly serverLabel: string;
  readonly commands: readonly DialogOption[];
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

  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const matches = (text: string) => text.startsWith("/") ? props.commands.filter(c => c.title.startsWith(text.toLowerCase())) : [];
  const options = matches(query);
  const run = (command: DialogOption) => {
    inputRef.current?.clear();
    command.onSelect();
  };

  const handleSubmit = () => {
    const node = inputRef.current;
    if (!node) return;
    const text = node.plainText.trim();
    if (!text) return;
    const command = matches(node.plainText)[selected];
    if (command) return run(command);
    node.clear();
    props.onSubmit(text);
  };

  return (
    <Box width="100%" flexDirection="column" flexShrink={0}>
      {props.focused && options.length > 0 ? (
        <Box backgroundColor={theme.backgroundPanel} paddingY={1} marginBottom={1}>
          {options.map((option, i) => (
            <Box
              key={option.id}
              flexDirection="row"
              paddingX={3}
              backgroundColor={i === selected ? theme.backgroundElement : theme.backgroundPanel}
              onMouseOver={() => setSelected(i)}
              onMouseUp={() => run(option)}
            >
              <Text width={13} fg={i === selected ? theme.primary : theme.text} attributes={TextAttributes.BOLD}>
                {option.title}
              </Text>
              <Text fg={theme.textMuted}>{option.description}</Text>
            </Box>
          ))}
        </Box>
      ) : null}
      <Box
        width="100%"
        border={["left"]}
        borderColor={accentColor}
        customBorderChars={{ ...SplitBorderChars, bottomLeft: "╹" }}
      >
        <Box
          width="100%"
          paddingLeft={2}
          paddingRight={2}
          paddingTop={1}
          backgroundColor={theme.backgroundPanel}
          flexDirection="column"
        >
          <TextArea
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
            onContentChange={() => {
              setQuery(inputRef.current?.plainText ?? "");
              setSelected(0);
            }}
            onKeyDown={(e: KeyEvent) => {
              const node = inputRef.current;
              if (!node || !props.focused) return;
              const choices = matches(node.plainText);
              if (e.name === "escape") {
                e.preventDefault();
                if (choices.length) node.clear();
                else if (props.streaming) props.onInterrupt();
                return;
              }
              if (choices.length && (e.name === "up" || e.name === "down")) {
                e.preventDefault();
                setSelected(i => (i + (e.name === "down" ? 1 : -1) + choices.length) % choices.length);
                return;
              }
              if (choices[selected] && e.name === "tab") {
                e.preventDefault();
                const title = choices[selected]!.title;
                node.setText(title);
                node.cursorOffset = title.length;
                return;
              }
              if ((e.name === "return" || e.name === "linefeed") && !e.shift && !e.meta && !e.option) {
                e.preventDefault();
                handleSubmit();
              }
            }}
            onSubmit={handleSubmit}
          />
          <Box flexDirection="row" paddingTop={1} gap={2} justifyContent="space-between">
            <Box flexDirection="row" gap={1}>
              <Text fg={props.focused ? theme.primary : theme.textMuted} attributes={TextAttributes.BOLD}>
                First Mate
              </Text>
              <Text fg={theme.textMuted}>
                {props.preview ? "preview mode" : props.connected ? "live" : "reconnecting"}
              </Text>
            </Box>
            <Text fg={theme.textDim}>{options.length ? "↑/↓ pick   tab complete   enter run" : "/ commands   enter send   shift+enter newline"}</Text>
          </Box>
        </Box>
      </Box>
      <Box height={1} width="100%" border={["left"]} borderColor={accentColor} customBorderChars={PromptLeftCapChars}>
        <Box
          height={1}
          width="100%"
          border={["bottom"]}
          borderColor={theme.backgroundPanel}
          customBorderChars={PromptBottomHalfChars}
        />
      </Box>
      <Box width="100%" flexDirection="row" justifyContent="space-between" gap={2} paddingLeft={1} paddingRight={1}>
        {props.streaming ? (
          <Box flexDirection="row" gap={1}>
            <Text fg={theme.primary}>{OPENCODE_BLOCK_FRAMES[frame]}</Text>
            <Text fg={theme.text} onMouseUp={props.onInterrupt}>
              esc <Span fg={theme.textMuted}>interrupt</Span>
            </Text>
          </Box>
        ) : (
          <Text fg={theme.textMuted} wrapMode="none" truncate>
            {props.serverLabel}
          </Text>
        )}
        <Box flexDirection="row" gap={2} flexShrink={0}>
          <Text fg={theme.textMuted} onMouseUp={props.onOpenPalette}>
            <Span fg={theme.text}>ctrl+p</Span> jump
          </Text>
          <Text fg={theme.textMuted}>
            <Span fg={theme.text}>ctrl+b</Span> sidebar
          </Text>
        </Box>
      </Box>
    </Box>
  );
}
