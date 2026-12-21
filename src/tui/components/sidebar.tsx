import { Box, ScrollBox, Span, Text } from "../elements.ts";
import { TextAttributes } from "@opentui/core";
import { useEffect, useState } from "react";
import type { FleetTheme } from "../theme.ts";
import { OPENCODE_SPINNER_FRAMES, SplitBorderChars, ThinRuleChars } from "../theme.ts";
import type { CardSnapshot, MainPage } from "../types.ts";
import { cardNumber, formatRelativeAge, truncateText } from "../utils.ts";

export const SIDEBAR_WIDTH = 42;

export function Sidebar(props: {
  readonly theme: FleetTheme;
  readonly inbox: readonly CardSnapshot[];
  readonly cards: readonly CardSnapshot[];
  readonly page: MainPage;
  readonly connected: boolean;
  readonly preview: boolean;
  readonly onSelectChat: () => void;
  readonly onSelectInboxCard: (cardId: string) => void;
  readonly onSelectWorkerCard: (cardId: string) => void;
}) {
  const { theme } = props;
  const [spin, setSpin] = useState(0);
  const [hoveredId, setHoveredId] = useState<string | null>(null);

  const inbox = props.inbox;
  const running = props.cards.filter((c) => c.state === "running");
  const watching = props.cards.filter((c) => c.state === "watching");
  const recent = props.cards
    .filter((c) => c.state !== "running" && c.state !== "watching")
    .slice(0, 7);

  useEffect(() => {
    if (running.length === 0) return;
    const timer = setInterval(() => setSpin((n) => (n + 1) % OPENCODE_SPINNER_FRAMES.length), 90);
    return () => clearInterval(timer);
  }, [running.length]);

  const isActiveCard = (id: string) =>
    (props.page.kind === "inbox" || props.page.kind === "worker") && props.page.cardId === id;

  const cardRow = (card: CardSnapshot, kind: "inbox" | "running" | "watching" | "recent") => {
    const active = isActiveCard(card.id);
    const recent = kind === "recent";
    const accent = kind === "inbox" ? theme.primary : kind === "running" ? theme.secondary
      : kind === "watching" || card.state === "done" ? theme.success : theme.textMuted;
    const icon = kind === "running" ? OPENCODE_SPINNER_FRAMES[spin] : !recent ? "●" : card.state === "done" ? "✓" : "○";
    return (
      <Box
        key={card.id}
        border={["left"]}
        borderColor={active ? accent : "transparent"}
        customBorderChars={SplitBorderChars}
        backgroundColor={active || hoveredId === card.id ? theme.backgroundElement : "transparent"}
        paddingX={1}
        flexDirection="row"
        gap={1}
        onMouseOver={() => setHoveredId(card.id)}
        onMouseOut={() => setHoveredId(prev => prev === card.id ? null : prev)}
        onMouseUp={() => kind === "inbox" ? props.onSelectInboxCard(card.id) : props.onSelectWorkerCard(card.id)}
      >
        <Text fg={accent} flexShrink={0}>{icon}</Text>
        <Text fg={recent && !active ? theme.textMuted : theme.text} attributes={active ? TextAttributes.BOLD : undefined}
          wrapMode="none" truncate flexGrow={1}>
          <Span fg={active ? accent : theme.textMuted}>{cardNumber(card.id)}</Span> {truncateText(card.title, recent ? 21 : 26)}
        </Text>
        {recent ? <Text fg={theme.textDim} flexShrink={0}>{formatRelativeAge(card.updatedAt)}</Text> : null}
      </Box>
    );
  };

  return (
    <Box
      width={SIDEBAR_WIDTH}
      height="100%"
      flexShrink={0}
      backgroundColor={theme.backgroundPanel}
      paddingTop={1}
      paddingBottom={1}
      paddingLeft={2}
      paddingRight={2}
      flexDirection="column"
    >
      <Box flexShrink={0} flexDirection="row" justifyContent="space-between" paddingBottom={1}>
        <Text fg={theme.text} attributes={TextAttributes.BOLD}>
          Fleet
        </Text>
        <Text fg={props.connected ? theme.success : theme.warning}>
          ● <Span fg={theme.textMuted}>{props.preview ? "preview" : props.connected ? "live" : "offline"}</Span>
        </Text>
      </Box>

      <Box
        flexShrink={0}
        border={["left"]}
        borderColor={props.page.kind === "chat" ? theme.primary : "transparent"}
        customBorderChars={SplitBorderChars}
        backgroundColor={
          props.page.kind === "chat" || hoveredId === "__chat__" ? theme.backgroundElement : "transparent"
        }
        paddingLeft={1}
        paddingRight={1}
        marginBottom={1}
        flexDirection="row"
        justifyContent="space-between"
        onMouseOver={() => setHoveredId("__chat__")}
        onMouseOut={() => setHoveredId((prev) => (prev === "__chat__" ? null : prev))}
        onMouseUp={props.onSelectChat}
      >
        <Text
          fg={props.page.kind === "chat" ? theme.text : theme.textMuted}
          attributes={props.page.kind === "chat" ? TextAttributes.BOLD : undefined}
        >
          <Span fg={theme.primary}>▣</Span> First Mate
        </Text>
        <Text fg={theme.textDim}>{props.page.kind === "chat" ? "active" : "esc"}</Text>
      </Box>

      <ScrollBox
        flexGrow={1}
        minHeight={0}
        horizontalScrollbarOptions={{ visible: false }}
        verticalScrollbarOptions={{
          width: 1,
          trackOptions: {
            backgroundColor: theme.backgroundPanel,
            foregroundColor: theme.scrollbar,
          },
        }}
      >
        <Box flexDirection="column" gap={1} paddingRight={1}>
          <Box flexDirection="column">
            <Box flexDirection="row" justifyContent="space-between">
              <Text fg={theme.text} attributes={TextAttributes.BOLD}>
                Inbox
              </Text>
              <Text fg={inbox.length > 0 ? theme.primary : theme.textDim}>{inbox.length}</Text>
            </Box>
            {inbox.length === 0 ? (
              <Text fg={theme.textDim} paddingLeft={1}>
                All caught up
              </Text>
            ) : (
              inbox.map(card => cardRow(card, "inbox"))
            )}
          </Box>

          <Box height={1} border={["bottom"]} borderColor={theme.borderSubtle} customBorderChars={ThinRuleChars} />

          <Box flexDirection="column" gap={1}>
            <Box flexDirection="row" justifyContent="space-between">
              <Text fg={theme.text} attributes={TextAttributes.BOLD}>
                Workers
              </Text>
              <Text fg={theme.textMuted}>
                {running.length} running{watching.length > 0 ? `   ${watching.length} watch` : ""}
              </Text>
            </Box>

            {running.length > 0 ? <Box><Text fg={theme.textMuted}>Running</Text>{running.map(c => cardRow(c, "running"))}</Box> : null}
            {watching.length > 0 ? <Box><Text fg={theme.textMuted}>Watching</Text>{watching.map(c => cardRow(c, "watching"))}</Box> : null}
            {recent.length > 0 ? <Box><Text fg={theme.textMuted}>Recent</Text>{recent.map(c => cardRow(c, "recent"))}</Box> : null}
          </Box>
        </Box>
      </ScrollBox>

      <Text fg={theme.textMuted} marginTop={1}>
        <Span fg={theme.text}>f1</Span> chat   <Span fg={theme.text}>f2</Span> inbox   <Span fg={theme.text}>f3</Span> worker
      </Text>
    </Box>
  );
}
