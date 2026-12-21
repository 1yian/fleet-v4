import { Globe, LoaderCircle } from "lucide-react";
import { useState, type ReactNode } from "react";
import { api } from "../api.ts";
import type { CardSnapshot } from "../types.ts";
import { useScreencast } from "../useScreencast.ts";
import { Button, errorMessage } from "./ui";

function BrowserHeading({ status, actions }: { status: string; actions?: ReactNode }) {
  return <div className="flex items-center gap-3">
    <span className="grid size-11 shrink-0 place-items-center rounded-xl bg-[var(--inbox-pill-bg)] text-[var(--inbox-accent)]"><Globe aria-hidden size={21} /></span>
    <div className="min-w-0 flex-1 leading-5">
      <h3 className="text-[15px] font-semibold text-[var(--text-primary)]">Browser</h3>
      <div role="status" className="text-[13.5px] text-[var(--text-secondary)]">{status}</div>
    </div>
    {actions}
  </div>;
}

export function pendingBrowserHandoff(card: CardSnapshot) {
  return "body" in card && card.cardUi?.browserHandoff && card.state === "held" && card.holder === "captain" ? card : undefined;
}

export function BrowserCard({ card, actions }: { card: CardSnapshot; actions?: ReactNode }) {
  const kind = "body" in card ? card.cardUi?.browserHandoff : card.browserHandoff;
  const pending = pendingBrowserHandoff(card);
  const body = pending ? <LiveBrowserCard key={pending.id} id={pending.id} note={pending.body} actions={actions} />
    : <BrowserHeading status={card.state === "canceled" ? "Canceled" : kind === "returned" ? "Handed back" : "Resolved"} />;
  return actions ? body : <article aria-label="Browser" className="w-full max-w-[340px] rounded-[20px] bg-[var(--bg-elevated)] p-4">{body}</article>;
}

function LiveBrowserCard({ id, note, actions }: { id: string; note: string; actions?: ReactNode }) {
  const { canvas, state, displayed, disconnected } = useScreencast(id);
  const [taking, setTaking] = useState(false), [error, setError] = useState<string>();
  const expired = state && state.handoff?.cardId !== id;
  const control = state?.controller === "captain";
  const live = !disconnected && state?.status === "ready" && displayed === state.surface;
  const unavailable = state?.status === "error" || (state?.status === "ready" && !state.activeTabId);
  const open = async () => {
    setError(undefined);
    setTaking(true);
    try {
      await api.takeBrowser(id);
      window.location.hash = "browser";
    } catch (err) {
      setError(errorMessage(err));
      setTaking(false);
    }
  };
  if (expired) return <BrowserHeading status="Request ended" />;
  if (control) return <BrowserHeading status="You have control" />;
  return <div className={`grid min-w-0 gap-3 ${actions ? "sm:grid-cols-[1fr_220px] sm:gap-x-6" : ""}`}>
    <BrowserHeading status={taking ? "Taking over" : "Needs you"} actions={actions} />
    <div className="min-w-0 text-[14px] leading-5 wrap-anywhere text-[var(--text-primary)]">{note}</div>
    <div className={`relative grid aspect-video w-full place-items-center overflow-hidden rounded-lg bg-[var(--bg-inset)] text-[13px] text-[var(--text-muted)] ${actions ? "sm:col-start-2 sm:row-start-1 sm:row-end-4 sm:self-center" : ""}`}>
      <canvas ref={canvas} aria-label="Live browser preview" className={`absolute inset-0 size-full object-contain ${live ? "" : "invisible"}`} />
      {!live && (disconnected ? "Reconnecting..." : unavailable ? "Preview unavailable" : <LoaderCircle aria-label="Loading preview" size={18} className="animate-spin" />)}
    </div>
    <Button variant="plain" disabled={taking} onClick={() => void open()} className={`fleet-press min-h-11 cursor-pointer rounded-full bg-[var(--inbox-pill-bg)] px-5 text-[14px] font-medium text-[var(--inbox-pill-fg)] hover:bg-[var(--inbox-pill-hover)] [.dark_&]:bg-[var(--border-strong)] [.dark_&]:text-[var(--text-primary)] [.dark_&]:hover:bg-white/25 disabled:opacity-60 ${actions ? "sm:justify-self-start" : ""}`}>
      Take over browser
    </Button>
    {error && <div role="alert" className="text-[13px] text-[var(--danger)]">{error}</div>}
  </div>;
}
