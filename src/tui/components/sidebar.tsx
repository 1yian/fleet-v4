import { TextAttributes } from "@opentui/core";
import { useEffect, useState } from "react";
import type { CardSnapshot } from "../types.ts";
import type { FleetTheme } from "../theme.ts";
import { OPENCODE_SPINNER_FRAMES } from "../theme.ts";
import { cardNumber, formatRelativeAge, isDecision, truncateText } from "../utils.ts";

export const SIDEBAR_WIDTH = 40;

export function Sidebar(props: {
  readonly theme: FleetTheme;
  readonly cards: readonly CardSnapshot[];
  readonly connected: boolean;
  readonly preview: boolean;
  readonly serverLabel: string;
  readonly activeCardId: string | null;
  readonly onSelectInboxCard: (cardId: string) => void;
  readonly onSelectBoardCard: (cardId: string) => void;
}) {
  const { theme } = props;
  const [spin, setSpin] = useState(0);
  const [hoveredId, setHoveredId] = useState<string | null>(null);

  const inbox = props.cards.filter(isDecision);
  const running = props.cards.filter((c) => c.state === "running");
  const watching = props.cards.filter((c) => c.state === "watching");
  const recent = props.cards
    .filter((c) => c.state !== "running" && c.state !== "watching" && !isDecision(c))
    .slice(0, 6);

  useEffect(() => {
    if (running.length === 0) return;
    const timer = setInterval(() => setSpin((n) => (n + 1) % OPENCODE_SPINNER_FRAMES.length), 90);
    return () => clearInterval(timer);
  }, [running.length]);

  const rowBg = (id: string) =>
    hoveredId === id || props.activeCardId === id ? theme.backgroundElement : "transparent";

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
            <text fg={theme.text} attributes={TextAttributes.BOLD}>
              Overview
            </text>
            <text fg={theme.textMuted}>
              {inbox.length} waiting   {running.length} running   {watching.length} watching
            </text>
            <text fg={theme.textMuted}>{props.cards.length} cards tracked</text>
          </box>

          {inbox.length > 0 ? (
            <box flexDirection="column">
              <box flexDirection="row" justifyContent="space-between">
                <text fg={theme.text} attributes={TextAttributes.BOLD}>
                  Needs you
                </text>
                <text fg={theme.primary}>{inbox.length}</text>
              </box>
              {inbox.slice(0, 8).map((card) => (
                <box
                  key={card.id}
                  flexDirection="row"
                  gap={1}
                  paddingLeft={1}
                  paddingRight={1}
                  backgroundColor={rowBg(card.id)}
                  onMouseOver={() => setHoveredId(card.id)}
                  onMouseOut={() => setHoveredId((prev) => (prev === card.id ? null : prev))}
                  onMouseUp={() => props.onSelectInboxCard(card.id)}
                >
                  <text fg={theme.primary} flexShrink={0}>
                    ●
                  </text>
                  <text fg={theme.text} wrapMode="none" truncate flexGrow={1}>
                    <span fg={theme.textMuted}>{cardNumber(card.id)}</span> {truncateText(card.title, 26)}
                  </text>
                </box>
              ))}
            </box>
          ) : null}

          {running.length > 0 ? (
            <box flexDirection="column">
              <box flexDirection="row" justifyContent="space-between">
                <text fg={theme.text} attributes={TextAttributes.BOLD}>
                  Running
                </text>
                <text fg={theme.secondary}>{running.length}</text>
              </box>
              {running.slice(0, 6).map((card) => (
                <box
                  key={card.id}
                  flexDirection="row"
                  gap={1}
                  paddingLeft={1}
                  paddingRight={1}
                  backgroundColor={rowBg(card.id)}
                  onMouseOver={() => setHoveredId(card.id)}
                  onMouseOut={() => setHoveredId((prev) => (prev === card.id ? null : prev))}
                  onMouseUp={() => props.onSelectBoardCard(card.id)}
                >
                  <text fg={theme.secondary} flexShrink={0}>
                    {OPENCODE_SPINNER_FRAMES[spin]}
                  </text>
                  <text fg={theme.text} wrapMode="none" truncate flexGrow={1}>
                    <span fg={theme.textMuted}>{cardNumber(card.id)}</span> {truncateText(card.title, 26)}
                  </text>
                </box>
              ))}
            </box>
          ) : null}

          {watching.length > 0 ? (
            <box flexDirection="column">
              <box flexDirection="row" justifyContent="space-between">
                <text fg={theme.text} attributes={TextAttributes.BOLD}>
                  Watching
                </text>
                <text fg={theme.success}>{watching.length}</text>
              </box>
              {watching.slice(0, 5).map((card) => (
                <box
                  key={card.id}
                  flexDirection="row"
                  gap={1}
                  paddingLeft={1}
                  paddingRight={1}
                  backgroundColor={rowBg(card.id)}
                  onMouseOver={() => setHoveredId(card.id)}
                  onMouseOut={() => setHoveredId((prev) => (prev === card.id ? null : prev))}
                  onMouseUp={() => props.onSelectBoardCard(card.id)}
                >
                  <text fg={theme.success} flexShrink={0}>
                    ●
                  </text>
                  <text fg={theme.text} wrapMode="none" truncate flexGrow={1}>
                    <span fg={theme.textMuted}>{cardNumber(card.id)}</span> {truncateText(card.title, 26)}
                  </text>
                </box>
              ))}
            </box>
          ) : null}

          {recent.length > 0 ? (
            <box flexDirection="column">
              <text fg={theme.text} attributes={TextAttributes.BOLD}>
                Recent
              </text>
              {recent.map((card) => (
                <box
                  key={card.id}
                  flexDirection="row"
                  gap={1}
                  paddingLeft={1}
                  paddingRight={1}
                  backgroundColor={rowBg(card.id)}
                  onMouseOver={() => setHoveredId(card.id)}
                  onMouseOut={() => setHoveredId((prev) => (prev === card.id ? null : prev))}
                  onMouseUp={() => props.onSelectBoardCard(card.id)}
                >
                  <text fg={card.state === "done" ? theme.success : theme.textMuted} flexShrink={0}>
                    {card.state === "done" ? "✓" : "○"}
                  </text>
                  <text fg={theme.textMuted} wrapMode="none" truncate flexGrow={1}>
                    {cardNumber(card.id)} {truncateText(card.title, 22)}
                  </text>
                  <text fg={theme.textDim} flexShrink={0}>
                    {formatRelativeAge(card.updatedAt)}
                  </text>
                </box>
              ))}
            </box>
          ) : null}
        </box>
      </scrollbox>

      <box flexShrink={0} paddingTop={1} flexDirection="column">
        <text fg={theme.textDim} wrapMode="none" truncate>
          {props.serverLabel}
        </text>
        <text fg={theme.textMuted}>
          <span fg={theme.text}>1/2/3</span> views   <span fg={theme.text}>?</span> keys
        </text>
      </box>
    </box>
  );
}
