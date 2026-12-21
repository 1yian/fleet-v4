import { TextAttributes, type KeyEvent, type ScrollBoxRenderable, type SyntaxStyle } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { useEffect, useRef, useState } from "react";
import type { CardDetailResponse, CardDiffResponse, FleetClient } from "../client.ts";
import type { FleetTheme } from "../theme.ts";
import { SplitBorderChars, ThinRuleChars } from "../theme.ts";
import type { CardSnapshot } from "../types.ts";
import { cardNumber, cardStatusLabel, formatTime, isDecision, truncateText } from "../utils.ts";

function sanitizeUnifiedDiff(raw: string): string {
  const lines = raw.split("\n");
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const hunkMatch = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/u.exec(line);
    if (!hunkMatch) {
      out.push(line);
      i += 1;
      continue;
    }
    const needOld = hunkMatch[1] === undefined ? 1 : Number(hunkMatch[1]);
    const needNew = hunkMatch[2] === undefined ? 1 : Number(hunkMatch[2]);
    let oldCount = 0;
    let newCount = 0;
    const hunkLines: string[] = [line];
    let j = i + 1;
    while (j < lines.length) {
      const l = lines[j] ?? "";
      if (l.startsWith("diff --git ") || l.startsWith("@@ ")) break;
      if (l.startsWith("\\ No newline")) {
        hunkLines.push(l);
        j += 1;
        continue;
      }
      if (l.startsWith("-")) oldCount += 1;
      else if (l.startsWith("+")) newCount += 1;
      else {
        oldCount += 1;
        newCount += 1;
      }
      hunkLines.push(l);
      j += 1;
    }
    if (oldCount === needOld && newCount === needNew) {
      out.push(...hunkLines);
    }
    i = j;
  }
  return out.join("\n").trim();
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
    setDiff(null);
    setTab("overview");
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
  }, [card.id]);

  useEffect(() => {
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
    <box flexGrow={1} minWidth={0} minHeight={0} flexDirection="column" backgroundColor={theme.background}>
      <box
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
        <box flexDirection="row" justifyContent="space-between" gap={2}>
          <box flexDirection="row" gap={2} flexGrow={1} minWidth={0}>
            <text fg={theme.textMuted} onMouseUp={props.onBackToChat} flexShrink={0}>
              ← First Mate <span fg={theme.textDim}>esc</span>
            </text>
            <text fg={theme.text} attributes={TextAttributes.BOLD} wrapMode="none" truncate flexGrow={1}>
              <span fg={statusColor}>{cardNumber(card.id)}</span> {card.title}
            </text>
          </box>
          <box flexDirection="row" gap={1} flexShrink={0}>
            {isDecision(card) ? (
              <box
                backgroundColor={theme.primary}
                paddingLeft={1}
                paddingRight={1}
                onMouseUp={() => props.onOpenInboxCard(card.id)}
              >
                <text fg={theme.primaryText} attributes={TextAttributes.BOLD}>
                  enter decide
                </text>
              </box>
            ) : null}
            <box
              backgroundColor={theme.backgroundElement}
              paddingLeft={1}
              paddingRight={1}
              onMouseUp={() => props.onOpenWeb(card.id)}
            >
              <text fg={theme.text}>
                <span fg={theme.primary}>o</span> web
              </text>
            </box>
          </box>
        </box>

        <box flexDirection="row" justifyContent="space-between" gap={2}>
          <text fg={theme.textMuted} wrapMode="none" truncate>
            {cardStatusLabel(card)}   {card.project ?? "fleet"}
            {detail?.card.branchName ? `   ${detail.card.branchName}` : ""}
          </text>
          <box flexDirection="row" gap={1} flexShrink={0}>
            <box
              backgroundColor={tab === "overview" ? theme.backgroundElement : "transparent"}
              paddingLeft={1}
              paddingRight={1}
              onMouseUp={() => setTab("overview")}
            >
              <text fg={tab === "overview" ? theme.text : theme.textMuted}>Overview</text>
            </box>
            <box
              backgroundColor={tab === "diff" ? theme.backgroundElement : "transparent"}
              paddingLeft={1}
              paddingRight={1}
              onMouseUp={() => setTab("diff")}
            >
              <text fg={tab === "diff" ? theme.text : theme.textMuted}>
                <span fg={theme.primary}>d</span> Diff
              </text>
            </box>
          </box>
        </box>
      </box>

      <scrollbox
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
          <box flexDirection="column" gap={1} paddingBottom={2}>
            {diff && diff.diff.trim() ? (
              <>
                {diff.stat ? (
                  <text fg={theme.textMuted} wrapMode="word">
                    {diff.stat.trim()}
                  </text>
                ) : null}
                <diff
                  diff={sanitizeUnifiedDiff(diff.diff)}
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
              </>
            ) : (
              <text fg={theme.textMuted}>No live worktree diff available for this card.</text>
            )}
          </box>
        ) : (
          <box flexDirection="column" gap={1} paddingBottom={2}>
            {loading ? <text fg={theme.textMuted}>Loading card activity...</text> : null}

            {detail?.card.prUrl ? (
              <text fg={theme.secondary} wrapMode="none" truncate>
                PR  {detail.card.prUrl}
              </text>
            ) : null}

            {detail?.card.result || detail?.card.body ? (
              <box
                backgroundColor={theme.backgroundPanel}
                paddingLeft={2}
                paddingRight={2}
                paddingTop={1}
                paddingBottom={1}
                flexDirection="column"
              >
                <markdown
                  syntaxStyle={syntaxStyle}
                  content={detail.card.result || detail.card.body}
                  conceal
                  fg={theme.text}
                  bg={theme.backgroundPanel}
                />
              </box>
            ) : null}

            {visibleEntries.length > 0 ? (
              <box flexDirection="column" gap={1} marginTop={1}>
                <text fg={theme.textMuted} attributes={TextAttributes.BOLD}>
                  Recent activity
                </text>
                {visibleEntries.map((entry) => (
                  <box
                    key={entry.id}
                    border={["left"]}
                    borderColor={entry.by === "captain" ? theme.primary : theme.borderSubtle}
                    customBorderChars={SplitBorderChars}
                    paddingLeft={2}
                    flexDirection="column"
                  >
                    <text fg={theme.textMuted}>
                      <span fg={entry.by === "captain" ? theme.primary : theme.text}>{entry.by}</span>{" "}
                      {entry.kind}   {formatTime(entry.createdAt)}
                    </text>
                    <markdown
                      syntaxStyle={syntaxStyle}
                      content={truncateText(entry.text, 420)}
                      conceal
                      fg={theme.text}
                      bg={theme.background}
                    />
                  </box>
                ))}
              </box>
            ) : !loading ? (
              <text fg={theme.textMuted}>No activity recorded yet.</text>
            ) : null}
          </box>
        )}
      </scrollbox>

      <box paddingLeft={3} paddingRight={3} paddingBottom={1} flexShrink={0} flexDirection="row" justifyContent="space-between">
        <text fg={theme.textMuted}>
          <span fg={theme.text}>d</span> toggle diff   <span fg={theme.text}>pgup/pgdn</span> scroll   <span fg={theme.text}>esc</span> back to First Mate
        </text>
        <text fg={theme.textMuted}>
          <span fg={theme.text}>o</span> web ui
        </text>
      </box>
    </box>
  );
}
