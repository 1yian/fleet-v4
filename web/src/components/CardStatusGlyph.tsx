import type { ReactNode } from "react";
import { CARD_STATUS_LABELS, cardStatus, type CardStatus } from "../cardStatus.ts";
import type { Card } from "../types.ts";

const ring = <circle cx="7" cy="7" r="5" />;
const shapes: Record<CardStatus, ReactNode> = {
  running: <>{ring}<path d="M7 2a5 5 0 0 0 0 10Z" fill="currentColor" stroke="none" /></>,
  queued: ring,
  waiting: ring,
  "declared-wait": ring,
  held: <>{ring}<circle cx="7" cy="7" r="1.5" fill="currentColor" stroke="none" /></>,
  captain: <circle cx="7" cy="7" r="5.75" fill="currentColor" stroke="none" />,
  snoozed: ring,
  done: <>
    <circle cx="7" cy="7" r="4.75" fill="currentColor" stroke="none" />
    <path d="m4.9 7 1.4 1.4 2.8-2.8" stroke="var(--bg-canvas)" />
  </>,
  canceled: <>{ring}<path d="m3.5 10.5 7-7" /></>,
};

const tones: Partial<Record<CardStatus, string>> = {
  running: "var(--text-secondary)",
  held: "color-mix(in srgb, var(--warn) 55%, var(--text-muted))",
  captain: "var(--brand)",
};

export function CardStatusGlyph({ status, decorative, rollup, className = "" }: {
  status: CardStatus; decorative?: boolean; rollup?: boolean; className?: string;
}) {
  const label = `${rollup ? "Most urgent card: " : ""}${CARD_STATUS_LABELS[status]}`;
  return (
    <svg
      width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor"
      strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"
      className={`inline-block shrink-0 align-text-bottom ${className}`}
      style={{ color: tones[status] ?? "var(--text-muted)" }}
      role={decorative ? undefined : "img"} aria-hidden={decorative} aria-label={decorative ? undefined : label}
    >
      <title>{label}</title>
      {shapes[status]}
    </svg>
  );
}

export function CardStatusLabel({ card, pill }: { card: Pick<Card, "state" | "holder" | "snoozeUntil">; pill?: boolean }) {
  const status = cardStatus(card);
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
