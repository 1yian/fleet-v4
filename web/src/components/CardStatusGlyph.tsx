import { useContext, type ReactNode } from "react";
import { CARD_STATUS_LABELS, type CardStatus } from "../cardStatus.ts";
import { BoardCardStatus } from "../cardStatusContext.ts";
import type { Card } from "../types.ts";

const ring = <circle cx="7" cy="7" r="5" />;
const working = <>{ring}<path d="M7 2a5 5 0 0 0 0 10Z" fill="currentColor" stroke="none" /></>;
const attention = <>{ring}<circle cx="7" cy="7" r="1.5" fill="currentColor" stroke="none" /></>;
const complete = <>
  <circle cx="7" cy="7" r="4.75" fill="currentColor" stroke="none" />
  <path d="m4.9 7 1.4 1.4 2.8-2.8" stroke="var(--bg-canvas)" />
</>;
const shapes: Record<CardStatus, ReactNode> = {
  running: working,
  reviewing: working,
  "review-builder": ring,
  "review-mate": attention,
  "review-passed": complete,
  "review-blocked": ring,
  "on-hold": ring,
  queued: ring,
  waiting: ring,
  "declared-wait": ring,
  held: attention,
  captain: <circle cx="7" cy="7" r="5.75" fill="currentColor" stroke="none" />,
  snoozed: ring,
  done: complete,
  canceled: <>{ring}<path d="m3.5 10.5 7-7" /></>,
};

const tones: Partial<Record<CardStatus, string>> = {
  running: "var(--text-secondary)",
  reviewing: "var(--text-secondary)",
  held: "color-mix(in srgb, var(--warn) 55%, var(--text-muted))",
  "review-mate": "color-mix(in srgb, var(--warn) 55%, var(--text-muted))",
  captain: "var(--brand)",
};

export function CardStatusGlyph({ status, decorative, rollup, label = CARD_STATUS_LABELS[status], className = "" }: {
  status: CardStatus; decorative?: boolean; rollup?: boolean; label?: string; className?: string;
}) {
  const description = `${rollup ? "Most urgent card: " : ""}${label}`;
  return (
    <svg
      width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor"
      strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"
      className={`inline-block shrink-0 align-text-bottom ${className}`}
      style={{ color: tones[status] ?? "var(--text-muted)" }}
      role={decorative ? undefined : "img"} aria-hidden={decorative} aria-label={decorative ? undefined : description}
    >
      <title>{description}</title>
      {shapes[status]}
    </svg>
  );
}

export function CardStatusLabel({ card, pill }: { card: Card; pill?: boolean }) {
  const status = useContext(BoardCardStatus)(card);
  const label = CARD_STATUS_LABELS[status];
  const color = status === "captain" ? "var(--brand)" : "var(--text-secondary)";
  const backgroundColor = pill ? (status === "captain" ? "var(--brand-soft)" : "var(--bg-hover)") : undefined;
  return (
    <span title={label} style={{ color, backgroundColor }} className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-[12px] ${pill ? "rounded-full px-2 py-0.5 font-medium" : ""}`}>
      <CardStatusGlyph status={status} decorative />
      {label}
    </span>
  );
}
