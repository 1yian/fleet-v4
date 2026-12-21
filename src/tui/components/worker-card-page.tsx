import { Box, Diff, Markdown, ScrollBox, Span, Text } from "../elements.ts";
import { TextAttributes, type KeyEvent, type ScrollBoxRenderable, type SyntaxStyle } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { parsePatch } from "diff";
import { useEffect, useRef, useState } from "react";
import type { CardDetailResponse, CardDiffResponse, FleetClient } from "../client.ts";
import type { FleetTheme } from "../theme.ts";
import { SplitBorderChars, ThinRuleChars } from "../theme.ts";
import type { CardSnapshot } from "../types.ts";
import { cardNumber, cardStatusLabel, formatTime, isDecision, truncateText } from "../utils.ts";

function hasHunks(patch: string) {
  try {
    return Boolean(parsePatch(patch)[0]?.hunks.length);
  } catch {
    return false;
  }
}

export function WorkerCardPage(props: {
  readonly theme: FleetTheme;
  readonly syntaxStyle: SyntaxStyle;
  readonly client: FleetClient;
  readonly card: CardSnapshot;
  readonly active: boolean;
  readonly onBackToChat: () => void;
  readonly onOpenInboxCard: (cardId: string) => void;
  readonly onOpenWeb: (cardId: string) => void;
}) {
  const { theme, syntaxStyle, card } = props;
  const [tab, setTab] = useState<"overview" | "diff">("overview");
  const [detail, setDetail] = useState<CardDetailResponse | null>(null);
  const [diff, setDiff] = useState<CardDiffResponse["diff"]>(null);
  const [loading, setLoading] = useState(false);
  const scrollRef = useRef<ScrollBoxRenderable | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    props.client
      .getCardDetail(card.id)
      .then((res) => {
        if (!cancelled) setDetail(res);
      })
      .catch(() => {
        if (!cancelled) setDetail(null);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [card.id, card.updatedAt]);

  useEffect(() => {
    scrollRef.current?.scrollTo(0);
    if (tab !== "diff") return;
    let cancelled = false;
    props.client
      .getCardDiff(card.id)
      .then((res) => {
        if (!cancelled) setDiff(res.diff);
      })
      .catch(() => {
        if (!cancelled) setDiff(null);
      });
    return () => {
      cancelled = true;
    };
  }, [card.id, tab]);

  useKeyboard((key: KeyEvent) => {
    if (!props.active) return;
    if (key.name === "escape") {
      key.preventDefault();
      props.onBackToChat();
      return;
    }
    if (key.raw === "d") {
      key.preventDefault();
      setTab((prev) => (prev === "overview" ? "diff" : "overview"));
      return;
    }
    if (key.raw === "o") {
      key.preventDefault();
      props.onOpenWeb(card.id);
      return;
    }
    if (key.name === "pagedown" || (key.ctrl && key.name === "d")) {
      key.preventDefault();
      scrollRef.current?.scrollBy(12);
      return;
    }
    if (key.name === "pageup" || (key.ctrl && key.name === "u")) {
      key.preventDefault();
      scrollRef.current?.scrollBy(-12);
      return;
    }
    if ((key.name === "return" || key.name === "linefeed") && isDecision(card)) {
      key.preventDefault();
      props.onOpenInboxCard(card.id);
    }
  });

  const statusColor =
    isDecision(card)
      ? theme.primary
      : card.state === "running"
        ? theme.secondary
        : card.state === "watching" || card.state === "done"
          ? theme.success
          : theme.textMuted;

  const visibleEntries = (detail?.entries ?? [])
    .filter((e) => !e.by.startsWith("system:placement") && !e.by.startsWith("system:runner"))
    .slice(-12)
    .reverse();

  return (
    <Box flexGrow={1} minWidth={0} minHeight={0} flexDirection="column" backgroundColor={theme.background}>
      <Box
        paddingLeft={3}
        paddingRight={3}
        paddingTop={1}
        paddingBottom={1}
        flexShrink={0}
        border={["bottom"]}
        borderColor={theme.borderSubtle}
        customBorderChars={ThinRuleChars}
        flexDirection="column"
        gap={1}
      >
        <Box flexDirection="row" justifyContent="space-between" gap={2}>
          <Box flexDirection="row" gap={2} flexGrow={1} minWidth={0}>
            <Text fg={theme.textMuted} onMouseUp={props.onBackToChat} flexShrink={0}>
              ← First Mate <Span fg={theme.textDim}>esc</Span>
            </Text>
            <Text fg={theme.text} attributes={TextAttributes.BOLD} wrapMode="none" truncate flexGrow={1}>
              <Span fg={statusColor}>{cardNumber(card.id)}</Span> {card.title}
            </Text>
          </Box>
          <Box flexDirection="row" gap={1} flexShrink={0}>
            {isDecision(card) ? (
              <Box
                backgroundColor={theme.primary}
                paddingLeft={1}
                paddingRight={1}
                onMouseUp={() => props.onOpenInboxCard(card.id)}
              >
                <Text fg={theme.primaryText} attributes={TextAttributes.BOLD}>
                  enter decide
                </Text>
              </Box>
            ) : null}
            <Box
              backgroundColor={theme.backgroundElement}
              paddingLeft={1}
              paddingRight={1}
              onMouseUp={() => props.onOpenWeb(card.id)}
            >
              <Text fg={theme.text}>
                <Span fg={theme.primary}>o</Span> web
              </Text>
            </Box>
          </Box>
        </Box>

        <Box flexDirection="row" justifyContent="space-between" gap={2}>
          <Text fg={theme.textMuted} wrapMode="none" truncate>
            {cardStatusLabel(card)}   {card.project ?? "fleet"}
            {detail?.card.branchName ? `   ${detail.card.branchName}` : ""}
          </Text>
          <Box flexDirection="row" gap={1} flexShrink={0}>
            <Box
              backgroundColor={tab === "overview" ? theme.backgroundElement : "transparent"}
              paddingLeft={1}
              paddingRight={1}
              onMouseUp={() => setTab("overview")}
            >
              <Text fg={tab === "overview" ? theme.text : theme.textMuted}>Overview</Text>
            </Box>
            <Box
              backgroundColor={tab === "diff" ? theme.backgroundElement : "transparent"}
              paddingLeft={1}
              paddingRight={1}
              onMouseUp={() => setTab("diff")}
            >
              <Text fg={tab === "diff" ? theme.text : theme.textMuted}>
                <Span fg={theme.primary}>d</Span> Diff
              </Text>
            </Box>
          </Box>
        </Box>
      </Box>

      <ScrollBox
        ref={scrollRef}
        flexGrow={1}
        minHeight={0}
        paddingLeft={3}
        paddingRight={3}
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
        {tab === "diff" ? (
          <Box flexDirection="column" gap={1} paddingBottom={2}>
            {diff && diff.diff.trim() ? (
              <>
                {diff.stat ? (
                  <Text fg={theme.textMuted} wrapMode="word">
                    {diff.stat.trim()}
                  </Text>
                ) : null}
                {diff.diff.split(/\n(?=diff --git )/u).map((patch, index) => (
                  <Box key={index}>
                    {hasHunks(patch) ? <>
                      <Text fg={theme.secondary}>{diff.files[index] ?? patch.split("\n", 1)[0]}</Text>
                      <Diff
                        diff={patch}
                        wrapMode="word"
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
                    </> : <>
                      <Text fg={theme.warning}>Partial or non-text diff</Text>
                      <Text fg={theme.textMuted}>{patch}</Text>
                    </>}
                  </Box>
                ))}
              </>
            ) : (
              <Text fg={theme.textMuted}>No live worktree diff available for this card.</Text>
            )}
          </Box>
        ) : (
          <Box flexDirection="column" gap={1} paddingBottom={2}>
            {loading ? <Text fg={theme.textMuted}>Loading card activity...</Text> : null}

            {detail?.card.prUrl ? (
              <Text fg={theme.secondary} wrapMode="none" truncate>
                PR  {detail.card.prUrl}
              </Text>
            ) : null}

            {detail?.card.result || detail?.card.body ? (
              <Box
                backgroundColor={theme.backgroundPanel}
                paddingLeft={2}
                paddingRight={2}
                paddingTop={1}
                paddingBottom={1}
                flexDirection="column"
              >
                <Markdown
                  syntaxStyle={syntaxStyle}
                  content={detail.card.result || detail.card.body}
                  conceal
                  fg={theme.text}
                  bg={theme.backgroundPanel}
                />
              </Box>
            ) : null}

            {visibleEntries.length > 0 ? (
              <Box flexDirection="column" gap={1} marginTop={1}>
                <Text fg={theme.textMuted} attributes={TextAttributes.BOLD}>
                  Recent activity
                </Text>
                {visibleEntries.map((entry) => (
                  <Box
                    key={entry.id}
                    border={["left"]}
                    borderColor={entry.by === "captain" ? theme.primary : theme.borderSubtle}
                    customBorderChars={SplitBorderChars}
                    paddingLeft={2}
                    flexDirection="column"
                  >
                    <Text fg={theme.textMuted}>
                      <Span fg={entry.by === "captain" ? theme.primary : theme.text}>{entry.by}</Span>{" "}
                      {entry.kind}   {formatTime(entry.createdAt)}
                    </Text>
                    <Markdown
                      syntaxStyle={syntaxStyle}
                      content={truncateText(entry.text, 420)}
                      conceal
                      fg={theme.text}
                      bg={theme.background}
                    />
                  </Box>
                ))}
              </Box>
            ) : !loading ? (
              <Text fg={theme.textMuted}>No activity recorded yet.</Text>
            ) : null}
          </Box>
        )}
      </ScrollBox>

      <Box paddingLeft={3} paddingRight={3} paddingBottom={1} flexShrink={0} flexDirection="row" justifyContent="space-between">
        <Text fg={theme.textMuted}>
          <Span fg={theme.text}>d</Span> toggle diff   <Span fg={theme.text}>pgup/pgdn</Span> scroll   <Span fg={theme.text}>esc</Span> back to First Mate
        </Text>
        <Text fg={theme.textMuted}>
          <Span fg={theme.text}>o</Span> web ui
        </Text>
      </Box>
    </Box>
  );
}
