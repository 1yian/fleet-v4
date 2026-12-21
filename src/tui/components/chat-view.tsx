import { type ScrollBoxRenderable, type SyntaxStyle } from "@opentui/core";
import { useEffect, useRef } from "react";
import { looksLikeOpenUi, parseOpenUiBody } from "../openui-parse.ts";
import type { FleetTheme } from "../theme.ts";
import { SplitBorderChars } from "../theme.ts";
import type { ChatMessage, LiveStreamState } from "../types.ts";
import { cleanToolLabel, formatTime, isVisibleChatMessage } from "../utils.ts";
import { OpenUiView } from "./openui-view.tsx";
import { PromptBox } from "./prompt.tsx";

export function ChatView(props: {
  readonly theme: FleetTheme;
  readonly syntaxStyle: SyntaxStyle;
  readonly messages: readonly ChatMessage[];
  readonly stream: LiveStreamState | null;
  readonly promptFocused: boolean;
  readonly preview: boolean;
  readonly connected: boolean;
  readonly serverLabel: string;
  readonly onSendMessage: (text: string) => void;
  readonly onInterrupt: () => void;
  readonly onOpenPalette: () => void;
}) {
  const { theme, syntaxStyle } = props;
  const scrollRef = useRef<ScrollBoxRenderable | null>(null);
  const visible = props.messages.filter(isVisibleChatMessage);
  const streaming = Boolean(props.stream?.busy);

  useEffect(() => {
    const sb = scrollRef.current;
    if (sb) {
      sb.scrollTo(sb.scrollHeight);
    }
  }, [visible.length, props.stream?.partialText]);

  return (
    <box flexGrow={1} minWidth={0} minHeight={0} flexDirection="column" backgroundColor={theme.background}>
      <scrollbox
        ref={scrollRef}
        flexGrow={1}
        minHeight={0}
        stickyScroll
        stickyStart="bottom"
        paddingLeft={2}
        paddingRight={2}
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
        <box flexDirection="column" gap={1} paddingBottom={1}>
          {visible.length === 0 ? (
            <box paddingLeft={2} paddingTop={2} flexDirection="column" gap={1}>
              <text fg={theme.text}>Welcome to Fleet.</text>
              <text fg={theme.textMuted}>
                Message First Mate below, or press 2 for Inbox decisions and 3 for the live Board.
              </text>
            </box>
          ) : null}

          {visible.map((msg) => {
            if (msg.role === "user") {
              return (
                <box
                  key={msg.id}
                  width="100%"
                  border={["left"]}
                  borderColor={theme.primary}
                  customBorderChars={SplitBorderChars}
                  flexShrink={0}
                >
                  <box
                    width="100%"
                    backgroundColor={theme.backgroundPanel}
                    paddingTop={1}
                    paddingBottom={1}
                    paddingLeft={2}
                    paddingRight={2}
                    flexDirection="column"
                  >
                    <text fg={theme.text} wrapMode="word">
                      {(msg.text ?? "").trim()}
                    </text>
                  </box>
                </box>
              );
            }

            const tools = msg.tools ?? [];
            const body = (msg.text ?? "").trim();

            return (
              <box key={msg.id} flexDirection="column" paddingLeft={3} paddingRight={1} gap={0} flexShrink={0}>
                {tools.length > 0 ? (
                  <box flexDirection="column" marginBottom={body ? 1 : 0}>
                    {tools.slice(0, 6).map((t, ti) => (
                      <text key={`${msg.id}-t-${ti}`} fg={theme.textMuted} wrapMode="none" truncate>
                        <span fg={t.status === "error" ? theme.error : theme.textDim}>→</span>{" "}
                        {cleanToolLabel(t.name, t.input)}
                      </text>
                    ))}
                    {tools.length > 6 ? (
                      <text fg={theme.textDim}>  +{tools.length - 6} more tool calls</text>
                    ) : null}
                  </box>
                ) : null}

                {body ? (
                  looksLikeOpenUi(body) ? (
                    <OpenUiView
                      parsed={parseOpenUiBody(body)}
                      theme={theme}
                      syntaxStyle={syntaxStyle}
                      surfaceBg={theme.background}
                    />
                  ) : (
                    <markdown
                      syntaxStyle={syntaxStyle}
                      content={body}
                      conceal
                      fg={theme.text}
                      bg={theme.background}
                    />
                  )
                ) : null}

                <text fg={theme.textDim} marginTop={0}>
                  <span fg={theme.primary}>▣</span> First Mate{msg.ts ? `  ${formatTime(msg.ts)}` : ""}
                </text>
              </box>
            );
          })}

          {streaming ? (
            <box flexDirection="column" paddingLeft={3} paddingRight={1} flexShrink={0}>
              {(props.stream?.activeTools ?? []).slice(-1).map((tool, i) => (
                <text key={`stream-tool-${i}`} fg={theme.textMuted}>
                  <span fg={theme.primary}>→</span> {cleanToolLabel(tool.name, tool.input)}
                </text>
              ))}
              {props.stream?.partialText?.trim() ? (
                <markdown
                  syntaxStyle={syntaxStyle}
                  content={props.stream.partialText.trim()}
                  streaming
                  conceal
                  fg={theme.text}
                  bg={theme.background}
                />
              ) : (
                <text fg={theme.textMuted}>Thinking...</text>
              )}
            </box>
          ) : null}
        </box>
      </scrollbox>

      <box paddingLeft={2} paddingRight={2} paddingBottom={1} flexShrink={0}>
        <PromptBox
          theme={theme}
          focused={props.promptFocused}
          streaming={streaming}
          preview={props.preview}
          connected={props.connected}
          serverLabel={props.serverLabel}
          onSubmit={props.onSendMessage}
          onInterrupt={props.onInterrupt}
          onOpenPalette={props.onOpenPalette}
        />
      </box>
    </box>
  );
}
