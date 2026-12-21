import { Box, Markdown, ScrollBox, Span, Text } from "../elements.ts";
import { type ScrollBoxRenderable, type SyntaxStyle } from "@opentui/core";
import { useEffect, useRef } from "react";
import { looksLikeOpenUi, parseOpenUiBody } from "../openui-parse.ts";
import type { FleetTheme } from "../theme.ts";
import { SplitBorderChars } from "../theme.ts";
import type { CardSnapshot, ChatMessage, LiveStreamState } from "../types.ts";
import { cleanToolLabel, formatTime, isVisibleChatMessage } from "../utils.ts";
import { displayText } from "../../attachments.ts";
import { Media } from "./media.tsx";
import { OpenUiView } from "./openui-view.tsx";
import type { DialogOption } from "./dialog.tsx";
import { PromptBox } from "./prompt.tsx";

export function ChatView(props: {
  readonly theme: FleetTheme;
  readonly syntaxStyle: SyntaxStyle;
  readonly messages: readonly ChatMessage[];
  readonly stream: LiveStreamState | null;
  readonly promptFocused: boolean;
  readonly visible: boolean;
  readonly cards: ReadonlyMap<string, CardSnapshot>;
  readonly onJumpCard: (id: string) => void;
  readonly onOpenWeb: (id?: string) => void;
  readonly commands: readonly DialogOption[];
  readonly onSendMessage: (text: string) => void;
  readonly onInterrupt: () => void;
}) {
  const { theme, syntaxStyle } = props;
  const scrollRef = useRef<ScrollBoxRenderable | null>(null);
  const visible = props.messages.filter(isVisibleChatMessage);
  const streaming = Boolean(props.stream?.busy);

  useEffect(() => { scrollRef.current?.scrollTo(Infinity); }, [visible.length]);

  return (
    <Box visible={props.visible} flexGrow={1} minWidth={0} minHeight={0} flexDirection="column" backgroundColor={theme.background}>
      <ScrollBox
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
        <Box flexDirection="column" gap={1} paddingBottom={1}>
          {visible.length === 0 ? (
            <Box paddingLeft={2} paddingTop={2} flexDirection="column" gap={1}>
              <Text fg={theme.text}>Welcome to Fleet.</Text>
              <Text fg={theme.textMuted}>
                Message First Mate below or use Search to find a card.
              </Text>
            </Box>
          ) : null}

          {visible.map((msg) => {
            const attachments = msg.attachments ?? [];
            const files = attachments.map(file => file.type.startsWith("image/") || file.type.startsWith("video/") ? (
              <Media key={file.id} theme={theme} kind={file.type.startsWith("image/") ? "image" : "video"}
                label={file.name} src={`/api/attachments/${encodeURIComponent(file.id)}`} />
            ) : <Text key={file.id} fg={theme.textMuted}>{file.name}</Text>);
            const text = displayText(msg.text ?? "", attachments).trim();
            if (msg.role === "user") {
              return (
                <Box
                  key={msg.id}
                  width="100%"
                  border={["left"]}
                  borderColor={theme.primary}
                  customBorderChars={SplitBorderChars}
                  flexShrink={0}
                >
                  <Box
                    width="100%"
                    backgroundColor={theme.backgroundPanel}
                    paddingTop={1}
                    paddingBottom={1}
                    paddingLeft={2}
                    paddingRight={2}
                    flexDirection="column"
                  >
                    {text && <Text fg={theme.text} wrapMode="word">{text}</Text>}
                    {files}
                  </Box>
                </Box>
              );
            }

            const tools = msg.tools ?? [];
            const body = (msg.ui?.openui ?? text).trim();

            return (
              <Box key={msg.id} flexDirection="column" paddingLeft={3} paddingRight={1} gap={0} flexShrink={0}>
                {tools.length > 0 ? (
                  <Box flexDirection="column" marginBottom={body ? 1 : 0}>
                    {tools.slice(0, 6).map((t, ti) => (
                      <Text key={`${msg.id}-t-${ti}`} fg={theme.textMuted} wrapMode="none" truncate>
                        <Span fg={t.status === "error" ? theme.error : theme.textDim}>→</Span>{" "}
                        {cleanToolLabel(t.name, t.input)}
                      </Text>
                    ))}
                    {tools.length > 6 ? (
                      <Text fg={theme.textDim}>  +{tools.length - 6} more tool calls</Text>
                    ) : null}
                  </Box>
                ) : null}

                {body ? (
                  looksLikeOpenUi(body) ? (
                    <OpenUiView
                      parsed={parseOpenUiBody(body, msg.ui?.uiState)}
                      theme={theme}
                      syntaxStyle={syntaxStyle}
                      cards={props.cards}
                      onJumpCard={props.onJumpCard}
                      onOpenWeb={() => props.onOpenWeb(msg.cardId)}
                      surfaceBg={theme.background}
                    />
                  ) : (
                    <Markdown
                      syntaxStyle={syntaxStyle}
                      content={body}
                      conceal
                      fg={theme.text}
                      bg={theme.background}
                    />
                  )
                ) : null}

                {files}
                <Text fg={theme.textDim} marginTop={0}>
                  <Span fg={theme.primary}>▣</Span> First Mate{msg.ts ? `  ${formatTime(msg.ts)}` : ""}
                </Text>
              </Box>
            );
          })}

          {streaming ? (
            <Box flexDirection="column" paddingLeft={3} paddingRight={1} flexShrink={0}>
              {(props.stream?.activeTools ?? []).slice(-1).map((tool, i) => (
                <Text key={`stream-tool-${i}`} fg={theme.textMuted}>
                  <Span fg={theme.primary}>→</Span> {cleanToolLabel(tool.name, tool.input)}
                </Text>
              ))}
              {props.stream?.partialText?.trim() ? (
                <Markdown
                  syntaxStyle={syntaxStyle}
                  content={props.stream.partialText.trim()}
                  streaming
                  conceal
                  fg={theme.text}
                  bg={theme.background}
                />
              ) : (
                <Text fg={theme.textMuted}>Thinking...</Text>
              )}
            </Box>
          ) : null}
        </Box>
      </ScrollBox>

      <Box paddingLeft={2} paddingRight={2} paddingBottom={1} flexShrink={0}>
        <PromptBox
          theme={theme}
          focused={props.promptFocused}
          streaming={streaming}
          commands={props.commands}
          onSubmit={props.onSendMessage}
          onInterrupt={props.onInterrupt}
        />
      </Box>
    </Box>
  );
}
