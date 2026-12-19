import { cardLabel, displayCardRefs } from "../../../src/board/cardIds.ts";
import { useEffect, useState } from "react";
import { ChevronRight, Radio, Timer } from "lucide-react";
import type { TriggerSummary } from "../types.ts";
import { Badge, PageFrame } from "./ui.tsx";

const events: Record<string, string> = {
  "merge.landed": "When a merge lands",
  "card.done": "When a card is completed",
  "card.closed": "When a card closes",
  "card.canceled": "When a card is canceled",
  "card.held": "When a card is held",
  "card.failed": "When a card fails",
};
const states = {
  active: { label: "Active", tone: "ok" },
  paused: { label: "Paused", tone: "warn" },
  fired: { label: "Fired", tone: "info" },
  failed: { label: "Failed", tone: "danger" },
  expired: { label: "Expired", tone: "neutral" },
} as const;
const durations = { s: "second", m: "minute", h: "hour", d: "day" } as const;
function cadence(value: string) {
  const unit = durations[value.at(-1) as keyof typeof durations];
  const count = Number(value.slice(0, -1));
  return unit ? `${count} ${unit}${count === 1 ? "" : "s"}` : value;
}

function condition({ when, every, timezone }: TriggerSummary) {
  const colon = when.indexOf(":"), value = when.slice(colon + 1);
  switch (when.slice(0, colon)) {
    case "check": return { title: `Check every ${cadence(every ?? "1m")}`, detail: value };
    case "event": {
      const [name = "", ...filters] = value.split(" ");
      return { title: events[name] ?? `On ${name}`, filters: filters.map((f) => f.replace("=", ": ")).join(" · ") };
    }
    case "every": return { title: `Every ${cadence(value)}` };
    case "cron": return { title: `Cron schedule · ${timezone}`, detail: value };
    case "at": return { title: `One time · ${timezone}`, detail: value.replace("T", " ") };
    default: return { title: when };
  }
}

const absolute = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit", timeZoneName: "short" });
const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "always" });
const units = [[86_400, "day"], [3600, "hour"], [60, "minute"], [1, "second"]] as const;
function RunTime({ time, now, next = false }: { time: number; now: number; next?: boolean }) {
  const seconds = (time - now) / 1000;
  const [divisor, unit] = units.find(([min]) => Math.abs(seconds) >= min) ?? units[3];
  return <time dateTime={new Date(time).toISOString()} className="block tabular-nums">
    {next && seconds < 1 ? "Due now" : Math.abs(seconds) < 1 ? "Just now" : relative.format(Math.round(seconds / divisor), unit)}
    <span className="block text-[12px] text-[var(--text-muted)]">{absolute.format(time)}</span>
  </time>;
}

export function RoutinesView({ routines, clockOffset }: { routines: TriggerSummary[]; clockOffset: number }) {
  const [, setTick] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => setTick((tick) => tick + 1), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const now = Date.now(), serverNow = clockOffset + performance.now();
  const ordered = routines
    .filter(({ visibleUntil }) => visibleUntil === null || visibleUntil > serverNow)
    .sort((a, b) => a.when.localeCompare(b.when) || a.id.localeCompare(b.id));
  const panel = <section aria-label="Routines" data-ready className="space-y-3">
    {ordered.length === 0 ? <div className="py-20 text-center space-y-2.5">
      <Timer aria-hidden className="mx-auto h-7 w-7 text-[var(--text-muted)]" />
      <h2 className="text-[15px] font-medium text-[var(--text-primary)]">No routines yet</h2>
      <p className="text-[13.5px] text-[var(--text-muted)]">Routines First Mate sets up will appear here.</p>
    </div> : ordered.map((routine) => {
      const { id, state, note, next, last, fires, errors, action, project, runs, when, mode } = routine;
      const { title, detail, filters } = condition(routine), status = states[state];
      const Icon = when.startsWith("event:") ? Radio : Timer;
      return <article key={id} aria-labelledby={`${id}-title`} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[13px] shadow-[var(--shadow-card)]">
        <div className="space-y-3 px-3.5 py-3.5 sm:px-5 sm:py-4">
          <div className="flex items-start justify-between gap-2.5">
            <div className="flex min-w-0 items-start gap-2.5">
              <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-[var(--bg-elevated)] text-[var(--text-secondary)]"><Icon aria-hidden className="size-4" /></span>
              <div className="min-w-0 leading-tight">
                <h2 id={`${id}-title`} className="wrap-anywhere text-[14px] font-semibold text-[var(--text-primary)]">{title}</h2>
                <p className="mt-0.5 wrap-anywhere text-[12px] text-[var(--text-muted)]">First Mate{filters ? ` · ${filters}` : ""}</p>
              </div>
            </div>
            <Badge tone={status.tone}>{status.label}</Badge>
          </div>
          {detail && <code className="block whitespace-pre-wrap wrap-anywhere rounded-md bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] text-[var(--text-secondary)]">{detail}</code>}
          <div>
            <p className="text-[12px] font-medium text-[var(--text-muted)]">{action === "dispatch" ? `Dispatch to ${project}` : "Wake message"}{when.startsWith("check:") ? mode === "changed" ? " · When output changes" : " · When the check succeeds" : ""}</p>
            <p className="mt-0.5 whitespace-pre-wrap wrap-anywhere text-[var(--text-primary)]">{displayCardRefs(note)}</p>
          </div>
          <dl className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] gap-x-2 border-t border-[var(--border-hairline)] pt-2.5 sm:gap-x-4">
            <div><dt className="text-[12px] text-[var(--text-muted)]">{when.startsWith("check:") ? "Next check" : "Next run"}</dt><dd>{next?.kind === "scheduled" ? <RunTime time={next.time} now={now} next /> : next?.kind === "event" ? "On matching event" : "Not scheduled"}</dd></div>
            <div><dt className="text-[12px] text-[var(--text-muted)]">{state === "failed" ? "Last fire attempt" : "Last fired"}</dt><dd>{last === null ? "Never" : <RunTime time={last} now={now} />}</dd></div>
            <div className="text-right"><dt className="text-[12px] text-[var(--text-muted)]">Fires / errors</dt><dd className="tabular-nums">{fires} / <span className={errors ? "text-[var(--danger)]" : undefined}>{errors}</span></dd></div>
          </dl>
        </div>
        <details className="group border-t border-[var(--border-hairline)]">
          <summary className="flex min-h-9 cursor-pointer list-none items-center gap-1.5 px-3.5 py-2 text-[12.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] sm:px-5 [&::-webkit-details-marker]:hidden">
            <ChevronRight aria-hidden className="size-3.5 transition-transform group-open:rotate-90" /> Recent runs ({runs.length})
          </summary>
          {runs.length === 0 ? <p className="px-3.5 pb-3 text-[var(--text-muted)] sm:px-5">No runs recorded yet.</p> : <ul className="space-y-1 px-3.5 pb-3 sm:px-5">
            {runs.map(({ occurrence, time, result }) => <li key={occurrence} className="flex flex-wrap items-baseline justify-between gap-x-3 rounded-md bg-[var(--bg-canvas)] px-2.5 py-1.5">
              <span className="wrap-anywhere text-[var(--text-secondary)]">{result === "wake" ? "Fired (woke mate)" : cardLabel(result)}</span>
              <time dateTime={new Date(time).toISOString()} className="text-[12px] tabular-nums text-[var(--text-muted)]">{absolute.format(time)}</time>
            </li>)}
          </ul>}
        </details>
      </article>;
    })}
  </section>;
  return (
    <PageFrame title="Routines">
      <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-5 sm:py-6">
        <div className="fleet-view-enter mx-auto max-w-[var(--chat-max-w)]">{panel}</div>
      </div>
    </PageFrame>
  );
}
