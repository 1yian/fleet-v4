import { TextAttributes } from "@opentui/core";
import { useEffect, useState } from "react";
import type { FleetTheme } from "../theme.ts";
import { OPENCODE_SPINNER_FRAMES, SplitBorderChars, ThinRuleChars } from "../theme.ts";
import type { CardSnapshot, MainPage } from "../types.ts";
import { cardNumber, formatRelativeAge, isDecision, truncateText } from "../utils.ts";

export const SIDEBAR_WIDTH = 42;

export function Sidebar(props: {
  readonly theme: FleetTheme;
  readonly cards: readonly CardSnapshot[];
  readonly page: MainPage;
  readonly connected: boolean;
  readonly preview: boolean;
  readonly serverLabel: string;
  readonly onSelectChat: () => void;
  readonly onSelectInboxCard: (cardId: string) => void;
  readonly onSelectWorkerCard: (cardId: string) => void;
}) {
  const { theme } = props;
  const [spin, setSpin] = useState(0);
  const [hoveredId, setHoveredId] = useState<string | null>(null);

  const inbox = props.cards.filter(isDecision);
  const running = props.cards.filter((c) => c.state === "running");
  const watching = props.cards.filter((c) => c.state === "watching");
  const recent = props.cards
    .filter((c) => c.state !== "running" && c.state !== "watching" && !isDecision(c))
    .slice(0, 7);

  useEffect(() => {
    if (running.length === 0) return;
    const timer = setInterval(() => setSpin((n) => (n + 1) % OPENCODE_SPINNER_FRAMES.length), 90);
    return () => clearInterval(timer);
  }, [running.length]);

  const isActiveCard = (id: string) =>
    (props.page.kind === "inbox" || props.page.kind === "worker") && props.page.cardId === id;

  return (
    <box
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
      <box flexShrink={0} flexDirection="row" justifyContent="space-between" paddingBottom={1}>
        <text fg={theme.text} attributes={TextAttributes.BOLD}>
          Fleet
        </text>
        <text fg={props.connected ? theme.success : theme.warning}>
          ● <span fg={theme.textMuted}>{props.preview ? "preview" : props.connected ? "live" : "offline"}</span>
        </text>
      </box>

      <box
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
        <text
          fg={props.page.kind === "chat" ? theme.text : theme.textMuted}
          attributes={props.page.kind === "chat" ? TextAttributes.BOLD : undefined}
        >
          <span fg={theme.primary}>▣</span> First Mate
        </text>
        <text fg={theme.textDim}>{props.page.kind === "chat" ? "active" : "esc"}</text>
      </box>

      <scrollbox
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
        <box flexDirection="column" gap={1} paddingRight={1}>
          <box flexDirection="column">
            <box flexDirection="row" justifyContent="space-between">
              <text fg={theme.text} attributes={TextAttributes.BOLD}>
                Inbox
              </text>
              <text fg={inbox.length > 0 ? theme.primary : theme.textDim}>{inbox.length}</text>
            </box>
            {inbox.length === 0 ? (
              <text fg={theme.textDim} paddingLeft={1}>
                All caught up
              </text>
            ) : (
              inbox.slice(0, 8).map((card) => {
                const active = isActiveCard(card.id);
                return (
                  <box
                    key={card.id}
                    border={["left"]}
                    borderColor={active ? theme.primary : "transparent"}
                    customBorderChars={SplitBorderChars}
                    backgroundColor={active || hoveredId === card.id ? theme.backgroundElement : "transparent"}
                    paddingLeft={1}
                    paddingRight={1}
                    flexDirection="row"
                    gap={1}
                    onMouseOver={() => setHoveredId(card.id)}
                    onMouseOut={() => setHoveredId((prev) => (prev === card.id ? null : prev))}
                    onMouseUp={() => props.onSelectInboxCard(card.id)}
                  >
                    <text fg={theme.primary} flexShrink={0}>
                      ●
                    </text>
                    <text
                      fg={active ? theme.text : theme.text}
                      attributes={active ? TextAttributes.BOLD : undefined}
                      wrapMode="none"
                      truncate
                      flexGrow={1}
                    >
                      <span fg={active ? theme.primary : theme.textMuted}>{cardNumber(card.id)}</span>{" "}
                      {truncateText(card.title, 26)}
                    </text>
                  </box>
                );
              })
            )}
          </box>

          <box height={1} border={["bottom"]} borderColor={theme.borderSubtle} customBorderChars={ThinRuleChars} />

          <box flexDirection="column" gap={1}>
            <box flexDirection="row" justifyContent="space-between">
              <text fg={theme.text} attributes={TextAttributes.BOLD}>
                Workers
              </text>
              <text fg={theme.textMuted}>
                {running.length} running{watching.length > 0 ? `   ${watching.length} watch` : ""}
              </text>
            </box>

            {running.length > 0 ? (
              <box flexDirection="column">
                <text fg={theme.textMuted}>Running</text>
                {running.slice(0, 7).map((card) => {
                  const active = isActiveCard(card.id);
                  return (
                    <box
                      key={card.id}
                      border={["left"]}
                      borderColor={active ? theme.secondary : "transparent"}
                      customBorderChars={SplitBorderChars}
                      backgroundColor={active || hoveredId === card.id ? theme.backgroundElement : "transparent"}
                      paddingLeft={1}
                      paddingRight={1}
                      flexDirection="row"
                      gap={1}
                      onMouseOver={() => setHoveredId(card.id)}
                      onMouseOut={() => setHoveredId((prev) => (prev === card.id ? null : prev))}
                      onMouseUp={() => props.onSelectWorkerCard(card.id)}
                    >
                      <text fg={theme.secondary} flexShrink={0}>
                        {OPENCODE_SPINNER_FRAMES[spin]}
                      </text>
                      <text
                        fg={active ? theme.text : theme.text}
                        attributes={active ? TextAttributes.BOLD : undefined}
                        wrapMode="none"
                        truncate
                        flexGrow={1}
                      >
                        <span fg={theme.textMuted}>{cardNumber(card.id)}</span> {truncateText(card.title, 25)}
                      </text>
                    </box>
                  );
                })}
              </box>
            ) : null}

            {watching.length > 0 ? (
              <box flexDirection="column">
                <text fg={theme.textMuted}>Watching</text>
                {watching.slice(0, 5).map((card) => {
                  const active = isActiveCard(card.id);
                  return (
                    <box
                      key={card.id}
                      border={["left"]}
                      borderColor={active ? theme.success : "transparent"}
                      customBorderChars={SplitBorderChars}
                      backgroundColor={active || hoveredId === card.id ? theme.backgroundElement : "transparent"}
                      paddingLeft={1}
                      paddingRight={1}
                      flexDirection="row"
                      gap={1}
                      onMouseOver={() => setHoveredId(card.id)}
                      onMouseOut={() => setHoveredId((prev) => (prev === card.id ? null : prev))}
                      onMouseUp={() => props.onSelectWorkerCard(card.id)}
                    >
                      <text fg={theme.success} flexShrink={0}>
                        ●
                      </text>
                      <text
                        fg={active ? theme.text : theme.text}
                        attributes={active ? TextAttributes.BOLD : undefined}
                        wrapMode="none"
                        truncate
                        flexGrow={1}
                      >
                        <span fg={theme.textMuted}>{cardNumber(card.id)}</span> {truncateText(card.title, 25)}
                      </text>
                    </box>
                  );
                })}
              </box>
            ) : null}

            {recent.length > 0 ? (
              <box flexDirection="column">
                <text fg={theme.textMuted}>Recent</text>
                {recent.map((card) => {
                  const active = isActiveCard(card.id);
                  return (
                    <box
                      key={card.id}
                      border={["left"]}
                      borderColor={active ? theme.textMuted : "transparent"}
                      customBorderChars={SplitBorderChars}
                      backgroundColor={active || hoveredId === card.id ? theme.backgroundElement : "transparent"}
                      paddingLeft={1}
                      paddingRight={1}
                      flexDirection="row"
                      gap={1}
                      onMouseOver={() => setHoveredId(card.id)}
                      onMouseOut={() => setHoveredId((prev) => (prev === card.id ? null : prev))}
                      onMouseUp={() => props.onSelectWorkerCard(card.id)}
                    >
                      <text fg={card.state === "done" ? theme.success : theme.textMuted} flexShrink={0}>
                        {card.state === "done" ? "✓" : "○"}
                      </text>
                      <text fg={active ? theme.text : theme.textMuted} wrapMode="none" truncate flexGrow={1}>
                        {cardNumber(card.id)} {truncateText(card.title, 21)}
                      </text>
                      <text fg={theme.textDim} flexShrink={0}>
                        {formatRelativeAge(card.updatedAt)}
                      </text>
                    </box>
                  );
                })}
              </box>
            ) : null}
          </box>
        </box>
      </scrollbox>

      <box flexShrink={0} paddingTop={1} flexDirection="column">
        <text fg={theme.textDim} wrapMode="none" truncate>
          {props.serverLabel}
        </text>
        <text fg={theme.textMuted}>
          <span fg={theme.text}>ctrl+p</span> jump   <span fg={theme.text}>ctrl+b</span> hide   <span fg={theme.text}>?</span> keys
        </text>
      </box>
    </box>
  );
}
