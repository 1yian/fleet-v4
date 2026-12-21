import { TextAttributes, type KeyEvent, type SyntaxStyle } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { useEffect, useMemo, useState } from "react";
import type { CardSnapshot } from "../types.ts";
import type { CardDetailResponse, CardDiffResponse, FleetClient } from "../client.ts";
import type { FleetTheme } from "../theme.ts";
import { SplitBorderChars, ThinRuleChars } from "../theme.ts";
import { cardNumber, cardStatusLabel, formatRelativeAge, formatTime, isDecision, truncateText } from "../utils.ts";

type BoardFilter = "all" | "needs" | "running" | "watching" | "done";

const FILTERS: ReadonlyArray<{ readonly id: BoardFilter; readonly label: string }> = [
  { id: "all", label: "All" },
  { id: "needs", label: "Needs" },
  { id: "running", label: "Running" },
  { id: "watching", label: "Watch" },
  { id: "done", label: "Done" },
];

export function BoardView(props: {
  readonly theme: FleetTheme;
  readonly syntaxStyle: SyntaxStyle;
  readonly client: FleetClient;
  readonly cards: readonly CardSnapshot[];
  readonly selectedCardId: string | null;
  readonly active: boolean;
  readonly onSelectCard: (cardId: string) => void;
  readonly onOpenInboxCard: (cardId: string) => void;
  readonly onOpenWeb: (cardId: string) => void;
}) {
  const { theme, syntaxStyle } = props;
  const [filter, setFilter] = useState<BoardFilter>("all");
  const [tab, setTab] = useState<"overview" | "diff">("overview");
  const [detail, setDetail] = useState<CardDetailResponse | null>(null);
  const [diff, setDiff] = useState<CardDiffResponse["diff"]>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);

  const filtered = useMemo(() => {
    switch (filter) {
      case "needs":
        return props.cards.filter(isDecision);
      case "running":
        return props.cards.filter((c) => c.state === "running");
      case "watching":
        return props.cards.filter((c) => c.state === "watching");
      case "done":
        return props.cards.filter((c) => c.state === "done");
      default:
        return props.cards;
    }
  }, [props.cards, filter]);

  const selectedIndex = Math.max(
    0,
    filtered.findIndex((c) => c.id === props.selectedCardId),
  );
  const current = filtered[selectedIndex] ?? filtered[0] ?? null;

  useEffect(() => {
    if (!current) {
      setDetail(null);
      setDiff(null);
      return;
    }
    let cancelled = false;
    setLoadingDetail(true);
    setDiff(null);
    props.client
      .getCardDetail(current.id)
      .then((res) => {
        if (!cancelled) setDetail(res);
      })
      .catch(() => {
        if (!cancelled) setDetail(null);
      })
      .finally(() => {
        if (!cancelled) setLoadingDetail(false);
      });
    return () => {
      cancelled = true;
    };
  }, [current?.id]);

  useEffect(() => {
    if (!current || tab !== "diff") return;
    let cancelled = false;
    props.client
      .getCardDiff(current.id)
      .then((res) => {
        if (!cancelled) setDiff(res.diff);
      })
      .catch(() => {
        if (!cancelled) setDiff(null);
      });
    return () => {
      cancelled = true;
    };
  }, [current?.id, tab]);

  useKeyboard((key: KeyEvent) => {
    if (!props.active) return;
    if (key.raw === "d") {
      key.preventDefault();
      setTab((prev) => (prev === "overview" ? "diff" : "overview"));
      return;
    }
    if (key.raw === "f") {
      key.preventDefault();
      const idx = FILTERS.findIndex((f) => f.id === filter);
      const next = FILTERS[(idx + 1) % FILTERS.length];
      if (next) setFilter(next.id);
      return;
    }
    if (filtered.length === 0 || !current) return;
    if (key.name === "down" || key.name === "j") {
      key.preventDefault();
      const next = filtered[(selectedIndex + 1) % filtered.length];
      if (next) props.onSelectCard(next.id);
      return;
    }
    if (key.name === "up" || key.name === "k") {
      key.preventDefault();
      const next = filtered[(selectedIndex - 1 + filtered.length) % filtered.length];
      if (next) props.onSelectCard(next.id);
      return;
    }
    if (key.raw === "o") {
      key.preventDefault();
      props.onOpenWeb(current.id);
      return;
    }
    if ((key.name === "return" || key.name === "linefeed") && isDecision(current)) {
      key.preventDefault();
      props.onOpenInboxCard(current.id);
    }
  });

  const statusColor = (card: CardSnapshot) => {
    if (isDecision(card)) return theme.primary;
    if (card.state === "running") return theme.secondary;
    if (card.state === "watching" || card.state === "done") return theme.success;
    return theme.textMuted;
  };

  const visibleEntries = (detail?.entries ?? [])
    .filter((e) => !e.by.startsWith("system:placement") && !e.by.startsWith("system:runner"))
    .slice(-12)
    .reverse();

  return (
    <box flexGrow={1} minWidth={0} minHeight={0} flexDirection="row" backgroundColor={theme.background}>
      <box
        width={42}
        height="100%"
        flexShrink={0}
        backgroundColor={theme.backgroundPanel}
        paddingTop={1}
        paddingBottom={1}
        flexDirection="column"
      >
        <box paddingLeft={2} paddingRight={2} paddingBottom={1} flexDirection="row" gap={1} flexWrap="wrap">
          {FILTERS.map((f) => {
            const active = f.id === filter;
            return (
              <box
                key={f.id}
                backgroundColor={active ? theme.primary : theme.backgroundElement}
                paddingLeft={1}
                paddingRight={1}
                onMouseUp={() => setFilter(f.id)}
              >
                <text fg={active ? theme.primaryText : theme.textMuted} attributes={active ? TextAttributes.BOLD : undefined}>
                  {f.label}
                </text>
              </box>
            );
          })}
        </box>

        <scrollbox flexGrow={1} minHeight={0} horizontalScrollbarOptions={{ visible: false }} verticalScrollbarOptions={{ visible: false }}>
          <box flexDirection="column">
            {filtered.length === 0 ? (
              <box paddingLeft={2} paddingTop={1}>
                <text fg={theme.textMuted}>No cards in this filter.</text>
              </box>
            ) : null}
            {filtered.map((card) => {
              const selected = card.id === current?.id;
              return (
                <box
                  key={card.id}
                  border={["left"]}
                  borderColor={selected ? theme.primary : "transparent"}
                  customBorderChars={SplitBorderChars}
                  backgroundColor={selected ? theme.backgroundElement : "transparent"}
                  paddingLeft={1}
                  paddingRight={2}
                  paddingBottom={1}
                  flexDirection="column"
                  onMouseUp={() => props.onSelectCard(card.id)}
                >
                  <box flexDirection="row" justifyContent="space-between" gap={1}>
                    <text fg={statusColor(card)} attributes={selected ? TextAttributes.BOLD : undefined}>
                      ● {cardNumber(card.id)}{" "}
                      <span fg={selected ? theme.text : theme.textMuted}>{cardStatusLabel(card)}</span>
                    </text>
                    <text fg={theme.textDim}>{formatRelativeAge(card.updatedAt)}</text>
                  </box>
                  <text fg={selected ? theme.text : theme.textMuted} wrapMode="none" truncate>
                    {truncateText(card.title, 36)}
                  </text>
                </box>
              );
            })}
          </box>
        </scrollbox>

        <box paddingLeft={2} paddingRight={2} paddingTop={1}>
          <text fg={theme.textMuted}>
            <span fg={theme.text}>↑/↓</span> select   <span fg={theme.text}>f</span> filter   <span fg={theme.text}>d</span> diff
          </text>
        </box>
      </box>

      <box flexGrow={1} minWidth={0} minHeight={0} flexDirection="column" backgroundColor={theme.background}>
        {!current ? (
          <box flexGrow={1} alignItems="center" justifyContent="center">
            <text fg={theme.textMuted}>Select a card to inspect.</text>
          </box>
        ) : (
          <>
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
                <text fg={theme.text} attributes={TextAttributes.BOLD} wrapMode="word" flexGrow={1}>
                  <span fg={statusColor(current)}>{cardNumber(current.id)}</span> {current.title}
                </text>
                <box flexDirection="row" gap={1} flexShrink={0}>
                  {isDecision(current) ? (
                    <box
                      backgroundColor={theme.primary}
                      paddingLeft={1}
                      paddingRight={1}
                      onMouseUp={() => props.onOpenInboxCard(current.id)}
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
                    onMouseUp={() => props.onOpenWeb(current.id)}
                  >
                    <text fg={theme.text}>
                      <span fg={theme.primary}>o</span> web
                    </text>
                  </box>
                </box>
              </box>

              <box flexDirection="row" justifyContent="space-between" gap={2}>
                <text fg={theme.textMuted} wrapMode="none" truncate>
                  {cardStatusLabel(current)}   {current.project ?? "fleet"}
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
                    <text fg={tab === "diff" ? theme.text : theme.textMuted}>Diff</text>
                  </box>
                </box>
              </box>
            </box>

            <scrollbox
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
                        diff={diff.diff}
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
                  {loadingDetail ? <text fg={theme.textMuted}>Loading card activity...</text> : null}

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
                  ) : !loadingDetail ? (
                    <text fg={theme.textMuted}>No activity recorded yet.</text>
                  ) : null}
                </box>
              )}
            </scrollbox>
          </>
        )}
      </box>
    </box>
  );
}
