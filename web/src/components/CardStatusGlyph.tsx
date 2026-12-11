import { useEffect, useState, useContext, type ReactNode } from "react";
import { BoardCardStatus, CARD_STATUS_LABELS, type CardStatus } from "../cardStatus.ts";
import type { Card } from "../types.ts";

const ring = <circle cx="7" cy="7" r="5" />;
const working = <>{ring}<path d="M7 2a5 5 0 0 0 0 10Z" fill="currentColor" stroke="none" /></>;
const review = <><path d="M1.5 7C2.9 4.5 4.8 3.4 7 3.4S11.1 4.5 12.5 7C11.1 9.5 9.2 10.6 7 10.6S2.9 9.5 1.5 7Z" /><circle cx="7" cy="7" r="1.75" fill="currentColor" stroke="none" /></>;
const attention = <>{ring}<circle cx="7" cy="7" r="1.5" fill="currentColor" stroke="none" /></>;
const ready = <>{ring}<path d="m4.9 7 1.4 1.4 2.8-2.8" /></>;
const complete = <><circle cx="7" cy="7" r="4.75" fill="currentColor" stroke="none" /><path d="m4.9 7 1.4 1.4 2.8-2.8" stroke="var(--bg-canvas)" /></>;
const shapes: Record<CardStatus, ReactNode> = {
  watching: <>{ring}<path d="M7 4v3l2 1" /></>, running: working, "in-review": review, "ready-to-merge": ready, "on-hold": ring, queued: ring, waiting: ring, held: attention,
  captain: <circle cx="7" cy="7" r="5.75" fill="currentColor" stroke="none" />, snoozed: ring, done: complete,
  canceled: <>{ring}<path d="m3.5 10.5 7-7" /></>,
};
const attentionTone = "color-mix(in srgb, var(--warn) 55%, var(--text-muted))";
const tones: Partial<Record<CardStatus, string>> = {
  running: attentionTone, "in-review": "var(--info)", "ready-to-merge": "var(--ok)",
  held: attentionTone,
  captain: "var(--brand)",
};
const labelStyles: Partial<Record<CardStatus, { color: string; bg: string }>> = {
  captain: { color: "var(--brand)", bg: "var(--brand-soft)" },
  "in-review": { color: "var(--info)", bg: "var(--info-soft)" },
  "ready-to-merge": { color: "var(--ok)", bg: "var(--ok-soft)" },
};

export function CardStatusGlyph({ status, decorative, rollup, label = CARD_STATUS_LABELS[status], className = "" }: { status: CardStatus; decorative?: boolean; rollup?: boolean; label?: string; className?: string }) {
  const desc = `${rollup ? "Most urgent card: " : ""}${label}`;
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className={`inline-block shrink-0 align-text-bottom ${className}`} style={{ color: tones[status] ?? "var(--text-muted)" }} role={decorative ? undefined : "img"} aria-hidden={decorative} aria-label={decorative ? undefined : desc}>
      <title>{desc}</title>{shapes[status]}
    </svg>
  );
}

export function WatchLabel({ card }: { card: Pick<Card, "watch"> }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => { const clock = setInterval(() => setNow(Date.now()), 10_000); return () => clearInterval(clock); }, []);
  const w = card.watch;
  if (!w) return <>Watching</>;
  const minutes = Math.max(0, Math.ceil(((w.endsAt ?? w.timeoutAt) - now) / 60_000));
  return <>Watching · {w.endsAt && w.live ? w.live.slice(0, 7) : "Awaiting deploy"} · {minutes}m left</>;
}

export function CardStatusLabel({ card, pill }: { card: Card; pill?: boolean }) {
  const status = useContext(BoardCardStatus)(card), label = CARD_STATUS_LABELS[status];
  const style = labelStyles[status];
  const color = style?.color ?? "var(--text-secondary)";
  const bg = pill ? (style?.bg ?? "var(--bg-hover)") : undefined;
  return (
    <span title={label} style={{ color, backgroundColor: bg }} className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-[12px] ${pill ? "rounded-full px-2 py-0.5 font-medium" : ""}`}>
      <CardStatusGlyph status={status} decorative />{status === "watching" ? <WatchLabel card={card} /> : label}
    </span>
  );
}
