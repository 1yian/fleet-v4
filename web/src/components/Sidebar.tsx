import { useContext, useEffect, useId, useRef, useState, type CSSProperties } from "react";
import { Check, Ellipsis, House, Inbox, Moon, PanelLeftClose, Plus, Repeat, Search, Settings, Sun, X } from "lucide-react";
import { BoardCardStatus } from "../cardStatus.ts";
import { useMateStream } from "../liveStream.ts";
import type { Card, DiagnosticsReport, FleetPulse, HostConfig, Initiative, LaneConfig, RepoConfig, TriggerSummary } from "../types.ts";
import { MateTree, type useNavigationPrefs } from "./MateTree.tsx";
import type { SettingsTab } from "./SettingsView.tsx";
import { Collapsible, StatusDot } from "./ui.tsx";

export type NavView =
  | { kind: "inbox" } | { kind: "routines" } | { kind: "lane"; laneId: string } | { kind: "project"; projectId: string; mateId: string }
  | { kind: "chat"; mateId: string } | { kind: "card"; cardId: string } | { kind: "settings"; tab?: SettingsTab; projectId?: string };

interface Props {
  view: NavView; onSelect: (view: NavView) => void; pulse: FleetPulse; lanes: LaneConfig[]; cards: Card[];
  triggers?: TriggerSummary[]; repos: RepoConfig[]; hosts: HostConfig[];
  navigationPrefs: ReturnType<typeof useNavigationPrefs>;
  initiatives: Initiative[]; diagnostics?: DiagnosticsReport; theme: "dark" | "light";
  onToggleTheme: () => void; onOpenPalette: () => void; onCreateLane: (name: string) => Promise<void>;
  onRenameInitiative?: (id: string, title: string) => Promise<void>; onDeleteInitiative?: (id: string) => Promise<void>;
  onCollapse?: () => void; mobile?: boolean;
}

const WIDTH_KEY = "fleet-sidebar-width", DEFAULT_WIDTH = 340, MIN_WIDTH = 240, MAX_WIDTH = 560;
const viewportMax = () => Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.floor(window.innerWidth * 0.4)));
const clampWidth = (width: number, max = MAX_WIDTH) => Math.max(MIN_WIDTH, Math.min(max, Math.round(width)));

function SidebarOptionsMenu({ options }: { options: Array<{ label: string; checked?: boolean; onSelect: () => void }> }) {
  const [open, setOpen] = useState(false), id = useId(), root = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement>(null), menu = useRef<HTMLDivElement>(null), focusLast = useRef(false);
  useEffect(() => {
    if (!open) return;
    const items = menu.current?.querySelectorAll("button");
    items?.[focusLast.current ? items.length - 1 : 0]?.focus();
    const dismiss = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open]);
  const close = () => { trigger.current?.focus(); setOpen(false); };
  return (
    <div ref={root} className="relative" onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false); }}>
      <button ref={trigger} type="button" title="Workspace options" aria-label="Workspace options" aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined} className="fleet-press rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer" onClick={() => { focusLast.current = false; setOpen(!open); }} onKeyDown={(e) => { if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return; e.preventDefault(); focusLast.current = e.key === "ArrowUp"; setOpen(true); }}><Ellipsis className="h-4 w-4" aria-hidden /></button>
      {open && (
        <div ref={menu} id={id} role="menu" aria-label="Workspace options" className="absolute right-0 top-full z-20 mt-1 min-w-max rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1 shadow-lg" onKeyDown={(e) => {
          if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); return; }
          const items = Array.from(e.currentTarget.querySelectorAll("button")), cur = items.indexOf(document.activeElement as HTMLButtonElement);
          const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : e.key === "ArrowDown" ? (cur + 1) % items.length : e.key === "ArrowUp" ? (cur - 1 + items.length) % items.length : null;
          if (next !== null) { e.preventDefault(); items[next]?.focus(); }
        }}>
          {options.map(({ label, checked, onSelect }) => (
            <button key={label} type="button" role={checked === undefined ? "menuitem" : "menuitemcheckbox"} aria-checked={checked} tabIndex={-1} className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] focus:bg-[var(--bg-hover)]" onClick={() => { close(); onSelect(); }}>
              <span className="h-3.5 w-3.5" aria-hidden>{checked && <Check size={14} />}</span>{label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function DesktopSidebar({ collapsed, ...props }: Props & { collapsed: boolean }) {
  const [preferredWidth, setPreferredWidth] = useState(() => { try { const s = Number(localStorage.getItem(WIDTH_KEY)); if (Number.isFinite(s) && s > 0) return clampWidth(s); } catch {} return DEFAULT_WIDTH; });
  const [maxWidth, setMaxWidth] = useState(viewportMax), [resizing, setResizing] = useState(false);
  const drag = useRef<{ pointerId: number; x: number; width: number } | null>(null);
  const width = clampWidth(preferredWidth, maxWidth);
  useEffect(() => { const u = () => setMaxWidth(viewportMax()); window.addEventListener("resize", u); return () => window.removeEventListener("resize", u); }, []);
  useEffect(() => { if (!resizing) try { localStorage.setItem(WIDTH_KEY, String(preferredWidth)); } catch {} }, [preferredWidth, resizing]);
  return (
    <div className="fleet-sidebar-shell relative hidden md:flex h-full shrink-0" data-collapsed={collapsed} data-resizing={resizing} inert={collapsed} style={{ "--sidebar-width": `${width}px` } as CSSProperties}>
      <Sidebar {...props} />
      <div role="separator" aria-label="Resize sidebar" aria-orientation="vertical" aria-valuemin={MIN_WIDTH} aria-valuemax={maxWidth} aria-valuenow={width} aria-valuetext={`${width} pixels`} tabIndex={0} title="Drag to resize; double-click to reset" className="fleet-sidebar-handle absolute inset-y-0 right-0 w-2 touch-none cursor-col-resize"
        onPointerDown={(e) => { if (e.button !== 0 || drag.current) return; e.currentTarget.setPointerCapture(e.pointerId); drag.current = { pointerId: e.pointerId, x: e.clientX, width }; setResizing(true); }}
        onPointerMove={(e) => { const s = drag.current; if (s?.pointerId !== e.pointerId) return; const n = clampWidth(s.width + e.clientX - s.x, maxWidth); setPreferredWidth((p) => (clampWidth(p, maxWidth) === n ? p : n)); }}
        onLostPointerCapture={(e) => { if (drag.current?.pointerId === e.pointerId) { drag.current = null; setResizing(false); } }}
        onDoubleClick={() => setPreferredWidth(DEFAULT_WIDTH)}
        onKeyDown={(e) => {
          if (drag.current) return;
          const next = e.key === "ArrowLeft" ? width - 16 : e.key === "ArrowRight" ? width + 16 : e.key === "Home" ? MIN_WIDTH : e.key === "End" ? maxWidth : null;
          if (next === null && e.key !== "Enter") return;
          e.preventDefault();
          if (next === null) setPreferredWidth(DEFAULT_WIDTH);
          else { const c = clampWidth(next, maxWidth); if (c !== width) setPreferredWidth(c); }
        }}
      />
    </div>
  );
}

function HomeStatusBadge({ needsAttention, hasRunningCards }: { needsAttention: boolean; hasRunningCards: boolean }) {
  const busy = useMateStream("firstmate", (s) => !!s?.busy);
  if (needsAttention) return <span className="rounded-full bg-[var(--warn-soft)] px-2 py-0.5 text-[11.5px] font-medium leading-none text-[var(--warn)]">Needs attention</span>;
  if (busy || hasRunningCards) return <span className="rounded-full bg-[var(--ok-soft)] px-2 py-0.5 text-[11.5px] font-medium leading-none text-[var(--ok)]">Working</span>;
  return null;
}

export function Sidebar({ view, onSelect, pulse, lanes, cards, triggers = [], repos, hosts, navigationPrefs, initiatives, diagnostics, theme, onToggleTheme, onOpenPalette, onCreateLane, onRenameInitiative, onDeleteInitiative, onCollapse, mobile = false }: Props) {
  const [addingLane, setAddingLane] = useState(false), [newLaneName, setNewLaneName] = useState("");
  const { showClosed, setShowClosed, prefs, save } = navigationPrefs;
  const homeActive = view.kind === "chat" && view.mateId === "firstmate", inboxActive = view.kind === "inbox", statusOf = useContext(BoardCardStatus);
  const needsAttention = cards.some((c) => c.holder === "firstmate" && statusOf(c) === "held");
  const hasRunningCards = cards.some((c) => c.mate === "firstmate" && ["running", "in-review"].includes(statusOf(c)));
  const issues = (diagnostics?.issues ?? []).filter((i) => i.severity === "error" || i.severity === "warn");
  const navBtn = (active: boolean) => `fleet-press flex items-center justify-between rounded-lg px-3 py-2 text-[14px] cursor-pointer ${active ? "bg-[var(--bg-active)] text-[var(--text-primary)] font-medium" : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"}`;

  return (
    <aside className="fleet-sidebar w-[min(260px,90vw)] shrink-0 h-full bg-[var(--bg-sidebar)] flex flex-col select-none">
      <div className="h-14 shrink-0 px-3 flex items-center justify-between gap-1">
        <button type="button" onClick={() => onSelect({ kind: "chat", mateId: "firstmate" })} className="fleet-press flex items-center gap-2.5 rounded-lg px-1.5 py-1 text-left cursor-pointer hover:bg-[var(--bg-hover)]">
          <span className="h-6 w-6 rounded-md bg-[var(--accent-bg)] text-[var(--accent-fg)] flex items-center justify-center text-[13px] font-semibold tracking-tighter">F</span>
          <span className="text-[15px] font-semibold tracking-tight text-[var(--text-primary)]">Fleet</span>
        </button>
        <div className="flex items-center gap-1">
          <button type="button" onClick={onOpenPalette} title="Command Palette (Cmd+K)" aria-label="Open command palette" aria-haspopup="dialog" className="fleet-press inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 px-2 py-1 text-[12px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:border-[var(--border-strong)] cursor-pointer"><Search className="h-3.5 w-3.5" /><span className="font-mono text-[11px]">⌘K</span></button>
          {onCollapse && (
            <button type="button" onClick={onCollapse} title={mobile ? undefined : "Close sidebar (Cmd+B)"} aria-label={mobile ? "Close navigation" : "Close sidebar"} className={`fleet-press items-center justify-center rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer ${mobile ? "inline-flex size-[44px]" : "hidden p-1.5 md:inline-flex"}`}>
              {mobile ? <X aria-hidden className="h-5 w-5" /> : <PanelLeftClose aria-hidden className="h-4 w-4" />}
            </button>
          )}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto px-2.5 py-1.5 space-y-5">
        <nav aria-label="Main navigation" className="grid gap-0.5">
          <button type="button" aria-current={homeActive ? "page" : undefined} onClick={() => onSelect({ kind: "chat", mateId: "firstmate" })} className={navBtn(homeActive)}>
            <span className="flex items-center gap-2.5"><House aria-hidden className="h-4 w-4 text-[var(--text-muted)]" /> Home</span>
            <HomeStatusBadge needsAttention={needsAttention} hasRunningCards={hasRunningCards} />
          </button>
          <button type="button" aria-current={inboxActive ? "page" : undefined} onClick={() => onSelect({ kind: "inbox" })} className={navBtn(inboxActive)}>
            <span className="flex items-center gap-2.5"><Inbox aria-hidden className="h-4 w-4 text-[var(--text-muted)]" /> Inbox</span>
            <span className="flex items-center gap-1.5 tabular-nums">
              {pulse.needsYou > 0 && <span className="fleet-pop-in rounded-full bg-[var(--warn-soft)] px-2 py-0.5 text-[11.5px] font-medium text-[var(--warn)] leading-none">{pulse.needsYou}</span>}
              {pulse.snoozed > 0 && <span className="text-[11.5px] text-[var(--text-muted)]">{pulse.snoozed}z</span>}
            </span>
          </button>
          <button type="button" aria-current={view.kind === "routines" ? "page" : undefined} onClick={() => onSelect({ kind: "routines" })} className={navBtn(view.kind === "routines")}>
            <span className="flex items-center gap-2.5"><Repeat aria-hidden className="h-4 w-4 text-[var(--text-muted)]" /> Routines</span>
          </button>
        </nav>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between px-3">
            <span className="text-[12px] font-medium text-[var(--text-muted)]">Workspace</span>
            <div className="flex items-center gap-1">
              <button type="button" onClick={() => setAddingLane((v) => !v)} title="New Lane" className={`fleet-press rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer transition-transform ${addingLane ? "rotate-45 text-[var(--text-primary)]" : ""}`}><Plus className="h-4 w-4" /></button>
              <SidebarOptionsMenu options={[{ label: "Show closed cards", checked: showClosed, onSelect: () => setShowClosed(!showClosed) }]} />
            </div>
          </div>
          <Collapsible open={addingLane}>
            <form onSubmit={async (e) => { e.preventDefault(); const t = newLaneName.trim(); if (!t) return; await onCreateLane(t); setNewLaneName(""); setAddingLane(false); }} className="px-1 py-1">
              <input value={newLaneName} onChange={(e) => setNewLaneName(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") setAddingLane(false); }} placeholder="Lane name..." className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1.5 text-[13.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none" />
            </form>
          </Collapsible>
          <MateTree view={view} onSelect={onSelect} lanes={lanes} cards={cards} repos={repos} hosts={hosts} initiatives={initiatives} prefs={prefs} save={save} showClosed={showClosed} onRenameInitiative={onRenameInitiative} onDeleteInitiative={onDeleteInitiative} />
        </div>
        {triggers.length > 0 && <section aria-label="Triggers" className="space-y-1 px-3">
          <h2 className="mb-2 text-[12px] font-medium text-[var(--text-muted)]">Triggers</h2>
          {triggers.map((t) => <details key={t.id} className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 text-[12px]">
            <summary className="cursor-pointer break-words text-[var(--text-secondary)]">{t.note}</summary>
            <div className="mt-2 space-y-1 text-[var(--text-muted)]">
              <p>{t.owner === "firstmate" ? "First Mate" : t.owner} · {t.state} · {t.fires} {t.fires === 1 ? "fire" : "fires"}</p>
              <code className="block break-all select-text">{t.when}</code>
              <span className="select-text">{t.id}</span>
            </div>
          </details>)}
        </section>}
      </div>

      <div className="p-2.5 border-t border-[var(--border-hairline)] flex items-center gap-1">
        <button type="button" onClick={() => onSelect({ kind: "settings", tab: "general" })} className={`flex-1 ${navBtn(view.kind === "settings")}`}>
          <span className="flex items-center gap-2.5"><Settings className="h-4 w-4 text-[var(--text-muted)]" /> Settings</span>
          {issues.length > 0 && <StatusDot tone={issues.some((i) => i.severity === "error") ? "danger" : "warn"} />}
        </button>
        <button type="button" onClick={onToggleTheme} title={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"} className="fleet-press rounded-lg p-2.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer">{theme === "dark" ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}</button>
      </div>
    </aside>
  );
}
