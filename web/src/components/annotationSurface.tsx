import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Check, Pin, Trash2, X } from "lucide-react";
import { readSourceTarget } from "@openuidev/react-lang";
import type { CanvasAnnotation, CanvasMeta } from "../types.ts";

type Point = { x: number; y: number };
export type PendingPin = Omit<CanvasAnnotation, "id" | "comment"> & { anchor?: Point };
type HoverBox = Pick<DOMRect, "left" | "top" | "width" | "height">;
type SurfaceEvent = React.MouseEvent<HTMLDivElement>;

export function useReview(canvas?: CanvasMeta, controlled?: { pins: CanvasAnnotation[]; onChange: (next: CanvasAnnotation[]) => void; version?: number; onVersionChange: (version: number) => void; viewer: { expanded: boolean; setExpanded: (expanded: boolean) => void } }) {
  const [localPins, setLocalPins] = useState<CanvasAnnotation[]>([]);
  const pins = controlled?.pins ?? localPins;
  const setPins = (next: CanvasAnnotation[] | ((prev: CanvasAnnotation[]) => CanvasAnnotation[])) => {
    if (controlled) controlled.onChange(typeof next === "function" ? next(pins) : next); else setLocalPins(next);
  };
  const [focusedPinId, setFocusedPinId] = useState<string | null>(null);
  const [annotateMode, setAnnotateMode] = useState(false);
  const [localExpanded, setLocalExpanded] = useState(false);
  const { expanded, setExpanded } = controlled?.viewer ?? { expanded: localExpanded, setExpanded: setLocalExpanded };
  const [localVersion, setLocalVersion] = useState(canvas?.version);
  const version = controlled ? controlled.version : localVersion, setVersion = controlled ? controlled.onVersionChange : setLocalVersion;
  const inlineRevealPin = useRef<(selector: string) => void>(null);
  const modalRevealPin = useRef<(selector: string) => void>(null);
  useEffect(() => { if (canvas?.version) setLocalVersion(canvas.version); }, [canvas?.version]);

  const activeVersion = version ?? canvas?.version ?? 1;
  const selectPin = (pin: CanvasAnnotation) => {
    setFocusedPinId(pin.id);
    if (pin.source === "canvas" && pin.selector && (pin.version === undefined || pin.version === activeVersion)) {
      (expanded ? modalRevealPin : inlineRevealPin).current?.(pin.selector);
    }
  };
  return {
    pins, setPins, focusedPinId, setFocusedPinId, selectPin, inlineRevealPin, modalRevealPin,
    annotateMode, setAnnotateMode, expanded, setExpanded, activeVersion, setVersion, revisions: canvas?.revisions ?? [],
  };
}

export type Review = ReturnType<typeof useReview>;

const INTERACTIVE = `
  button, a[href], input, select, textarea, option, optgroup, label, summary, video, audio,
  [contenteditable]:not([contenteditable='false']), [data-fleet-no-annotate], [data-fleet-pin-ui],
  [role=button], [role=checkbox], [role=combobox], [role=menuitem], [role=menuitemcheckbox],
  [role=menuitemradio], [role=option], [role=radio], [role=switch], [role=tab], [role=slider], [role=treeitem]`;
const SVG_INNER = new Set(["path", "circle", "rect", "line", "polyline", "polygon", "ellipse", "g", "text", "tspan", "defs", "use"]);
const INLINE_TAGS = new Set(["span", "strong", "em", "code", "b", "i", "small", "mark", "abbr", "time"]);

function pickTarget({ target, currentTarget: root }: SurfaceEvent, allowControls = false) {
  if (!(target instanceof Element) || target === root || !root.contains(target)) return null;
  if (target.closest("[data-fleet-pin-ui], [data-fleet-canvas-frame]") || (!allowControls && target.closest(INTERACTIVE))) return null;
  let el = SVG_INNER.has(target.tagName.toLowerCase()) ? target.closest("figure, svg") ?? target : target;
  while (el !== root && INLINE_TAGS.has(el.tagName.toLowerCase())) {
    const parent = el.parentElement;
    if (!parent || parent === root || parent.closest(INTERACTIVE)) break;
    el = parent;
  }
  return el === root ? null : el;
}

function domCssPath(el: Element, root: HTMLElement): string {
  const parts: string[] = [];
  let cur: Element | null = el;
  while (cur && cur !== root && parts.length < 7) {
    let seg = cur.tagName.toLowerCase();
    const sec = cur.getAttribute("data-section");
    if (sec) {
      seg += `[data-section="${CSS.escape(sec)}"]`;
    } else if (cur.parentElement) {
      const same = Array.from(cur.parentElement.children).filter((c) => c.tagName === cur!.tagName);
      if (same.length > 1) seg += `:nth-of-type(${same.indexOf(cur) + 1})`;
    }
    parts.unshift(seg);
    cur = cur.parentElement;
  }
  return parts.join(" > ");
}

function elementText(el: Element) {
  return ((el instanceof HTMLElement ? el.innerText : el.textContent) ?? "").replace(/\s+/gu, " ").trim();
}

function domTargetLabel(el: Element, fallback: string): string {
  const sec = el.closest("[data-section]")?.getAttribute("data-section");
  if (el.tagName.toLowerCase() === "img") {
    const alt = el.getAttribute("alt")?.trim();
    if (alt) return sec && sec !== alt ? `${sec} · ${alt.slice(0, 36)}` : alt.slice(0, 60);
  }
  const figcaption = el.closest("figure")?.querySelector("figcaption")?.textContent?.replace(/\s+/gu, " ").trim();
  if (figcaption) return figcaption.slice(0, 60);
  const txt = elementText(el).slice(0, 64);
  if (sec && txt && sec !== txt && !sec.includes(txt)) return `${sec} · ${txt.slice(0, 36)}`;
  return sec || txt || fallback;
}

export function useDomAnnotator(review: Review, enabled: boolean, defaultSource: "openui" | "card", onPinRequest: (pin: PendingPin) => void) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [hoverBox, setHoverBox] = useState<HoverBox | null>(null);
  const downRef = useRef<Point | null>(null);
  const suppressClickRef = useRef(false);

  useEffect(() => {
    if (!enabled) setHoverBox(null);
  }, [enabled]);

  const request = (el: Element, root: HTMLElement, anchor: Point, quote?: string) => {
    const openui = el.closest("[data-fleet-openui]");
    const src = openui && readSourceTarget(el, openui);
    onPinRequest({
      source: openui ? "openui" : defaultSource,
      targetLabel: domTargetLabel(src?.element ?? el, src?.id ?? (openui ? "Visual block" : "Card section")),
      selector: domCssPath(el, root) || undefined,
      quote: quote || elementText(el).slice(0, 140) || undefined,
      anchor,
    });
  };

  const onPointerDown = (ev: SurfaceEvent) => { downRef.current = { x: ev.clientX, y: ev.clientY }; };
  const onMouseLeave = () => setHoverBox(null);
  const onMouseMove = (ev: SurfaceEvent) => {
    const el = pickTarget(ev, ev.altKey);
    if (!el) return onMouseLeave();
    const root = ev.currentTarget.getBoundingClientRect();
    const { left, top, width, height } = el.getBoundingClientRect();
    if (!width || !height || (width > root.width * 0.98 && height > root.height * 0.95)) return onMouseLeave();
    setHoverBox({ left: left - root.left, top: top - root.top, width, height });
  };

  const onMouseUp = (ev: SurfaceEvent) => {
    const selection = window.getSelection();
    const quote = selection?.toString().trim();
    if (!quote || quote.length < 2) return;
    const el = pickTarget(ev);
    if (!el) return;
    suppressClickRef.current = true;
    window.setTimeout(() => { suppressClickRef.current = false; }, 0);
    const rect = selection?.rangeCount ? selection.getRangeAt(0).getBoundingClientRect() : null;
    const anchor = rect && rect.width > 0 ? { x: rect.right, y: rect.bottom } : { x: ev.clientX, y: ev.clientY };
    request(el, ev.currentTarget, anchor, quote.slice(0, 180));
  };

  const onClickCapture = (ev: SurfaceEvent) => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    const el = pickTarget(ev, ev.altKey);
    if (!el) return;
    const down = downRef.current;
    const quote = window.getSelection()?.toString().trim() || "";
    if (down && Math.hypot(ev.clientX - down.x, ev.clientY - down.y) > 6 && quote.length < 2) return;
    ev.preventDefault();
    ev.stopPropagation();
    const rect = el.getBoundingClientRect();
    const x = ev.clientX || rect.left + rect.width / 2;
    const y = ev.clientY || rect.top + rect.height / 2;
    request(el, ev.currentTarget, { x, y }, quote);
  };

  const handlers = enabled ? { onPointerDown, onMouseMove, onMouseLeave, onMouseUp, onClickCapture } : {};
  const overlay = <DomAnnotationOverlay review={review} rootRef={rootRef} hoverBox={hoverBox} />;
  return { bindings: { ref: rootRef, ...handlers }, overlay };
}

function DomAnnotationOverlay({ review, rootRef, hoverBox }: {
  review: Review;
  rootRef: RefObject<HTMLDivElement | null>;
  hoverBox: HoverBox | null;
}) {
  const { pins, focusedPinId, setFocusedPinId } = review;
  type Dot = { id: string; num: number; left: number; top: number; label: string };
  const [dots, setDots] = useState<Dot[]>([]);

  useEffect(() => {
    const compute = () => {
      const root = rootRef.current;
      if (!root) { setDots([]); return; }
      const rootRect = root.getBoundingClientRect();
      const next: Dot[] = [];
      pins.forEach((pin, idx) => {
        if (pin.source === "canvas" || !pin.selector) return;
        let el: Element | null;
        try { el = root.querySelector(pin.selector); } catch { return; }
        if (!el) return;
        const r = el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) return;
        next.push({
          id: pin.id,
          num: idx + 1,
          left: Math.min(rootRect.width - 12, Math.max(12, r.right - rootRect.left + 8)),
          top: Math.max(12, r.top - rootRect.top + 4),
          label: pin.comment || pin.targetLabel,
        });
      });
      setDots(next);
    };
    compute();
    const root = rootRef.current;
    if (!root || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(compute);
    ro.observe(root);
    window.addEventListener("resize", compute);
    return () => { ro.disconnect(); window.removeEventListener("resize", compute); };
  }, [rootRef, pins]);

  return (
    <>
      {hoverBox && (
        <div
          aria-hidden="true"
          data-fleet-pin-ui
          className="pointer-events-none absolute z-20 rounded-lg border border-dashed border-[var(--brand)] bg-[var(--brand-soft)]/50 transition-all duration-75"
          style={hoverBox}
        />
      )}
      {dots.map((d) => (
        <button
          key={d.id}
          type="button"
          data-fleet-pin-ui
          title={d.label}
          aria-label={`Annotation ${d.num}: ${d.label}`}
          onClick={(e) => { e.stopPropagation(); setFocusedPinId(d.id); }}
          className={`absolute z-30 grid h-5 w-5 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full border-2 border-[var(--bg-surface)] text-[10.5px] font-bold shadow cursor-pointer transition-transform hover:scale-110 ${focusedPinId === d.id ? "bg-[var(--brand)] text-white ring-2 ring-[var(--text-primary)]/70 scale-110" : "bg-[var(--brand)] text-white"}`}
          style={{ left: d.left, top: d.top }}
        >
          {d.num}
        </button>
      ))}
    </>
  );
}

function popoverOffset(anchor: number, size: number, viewport: number) {
  const limit = viewport - size - 12;
  const preferred = anchor + 14;
  return Math.max(12, Math.min(limit, preferred > limit ? anchor - size - 14 : preferred));
}

export function usePinComposer(review: Review) {
  const [pendingPin, setPendingPin] = useState<PendingPin | null>(null);
  const [draft, setDraft] = useState("");
  const requestPin = (pin: PendingPin | null) => {
    setPendingPin(pin);
    setDraft("");
  };
  const cancelPin = () => requestPin(null);
  const commitPin = () => {
    const comment = draft.trim();
    if (!pendingPin || !comment) return;
    const { source, version, targetLabel, selector, quote } = pendingPin;
    const pin: CanvasAnnotation = {
      id: `pin-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      source, ...(version ? { version } : {}), targetLabel,
      ...(selector ? { selector } : {}), ...(quote ? { quote } : {}), comment,
    };
    review.setPins((pins) => [...pins, pin]);
    cancelPin();
    review.setFocusedPinId(pin.id);
  };
  const composer = pendingPin && (
    <PinComposer pendingPin={pendingPin} pinNumber={review.pins.length + 1} draft={draft}
      onDraftChange={setDraft} onCommit={commitPin} onCancel={cancelPin} />
  );
  return { composer, requestPin, cancelPin };
}

function PinComposer({ pendingPin, pinNumber, draft, onDraftChange, onCommit, onCancel }: {
  pendingPin: PendingPin;
  pinNumber: number;
  draft: string;
  onDraftChange: (v: string) => void;
  onCommit: () => void;
  onCancel: () => void;
}) {
  const cardRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>(() => {
    const ax = pendingPin.anchor?.x ?? (typeof window !== "undefined" ? window.innerWidth / 2 : 300);
    const ay = pendingPin.anchor?.y ?? (typeof window !== "undefined" ? window.innerHeight / 2 : 200);
    return { left: ax + 14, top: ay + 14 };
  });

  useLayoutEffect(() => {
    const el = cardRef.current;
    if (!el || typeof window === "undefined") return;
    const { width, height } = el.getBoundingClientRect();
    setPos({
      left: popoverOffset(pendingPin.anchor?.x ?? window.innerWidth / 2, width, window.innerWidth),
      top: popoverOffset(pendingPin.anchor?.y ?? window.innerHeight / 2, height, window.innerHeight),
    });
  }, [pendingPin.anchor?.x, pendingPin.anchor?.y, pendingPin.targetLabel, pendingPin.quote]);

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => { if (ev.key === "Escape") onCancel(); };
    const onOutside = (ev: PointerEvent) => {
      const target = ev.target as Element | null;
      if (target && cardRef.current?.contains(target)) return;
      onCancel();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onOutside, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onOutside, true);
    };
  }, [onCancel]);

  const popover = (
    <div
      ref={cardRef}
      data-fleet-pin-ui
      data-fleet-pin-popover
      aria-label={`Pin #${pinNumber} on ${pendingPin.targetLabel}`}
      className="fixed z-[70] w-[min(360px,calc(100vw-24px))] rounded-xl border border-[var(--brand-border)] bg-[var(--bg-surface)] p-3 space-y-2"
      style={{ left: pos.left, top: pos.top, boxShadow: "var(--shadow-popover, 0 12px 32px rgba(0,0,0,0.35))" }}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-[var(--brand)] max-w-full">
            <Pin className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">Pin #{pinNumber} · {pendingPin.targetLabel}</span>
          </div>
          {pendingPin.quote && <div className="mt-1 text-[11.5px] text-[var(--text-muted)] line-clamp-2 italic">"{pendingPin.quote}"</div>}
        </div>
        <button type="button" aria-label="Cancel pin" onClick={onCancel} className="p-1 rounded text-[var(--text-muted)] hover:bg-[var(--bg-hover)] cursor-pointer shrink-0"><X className="h-3.5 w-3.5" /></button>
      </div>
      <div className="flex items-center gap-2">
        <input
          autoFocus
          aria-label="Annotation comment"
          value={draft}
          onChange={(e) => onDraftChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); onCommit(); }
            if (e.key === "Escape") onCancel();
          }}
          placeholder="Add a note... (Enter)"
          className="flex-1 min-w-0 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[12.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--brand)]"
        />
        <button type="button" disabled={!draft.trim()} onClick={onCommit} className="inline-flex items-center gap-1 rounded-lg bg-[var(--brand)] px-3 py-1.5 text-[12px] font-medium text-white disabled:opacity-40 cursor-pointer shrink-0">
          <Check className="h-3.5 w-3.5" /> Add pin
        </button>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(popover, document.body) : popover;
}

export function AnnotateToggle({
  enabled,
  onChange,
}: {
  enabled: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={enabled}
      onClick={() => onChange(!enabled)}
      className={`fleet-press inline-flex items-center gap-1.5 rounded-lg border font-medium cursor-pointer transition-colors shrink-0 px-2 sm:px-2.5 py-1.5 text-[12.5px] ${
        enabled
          ? "border-[var(--brand-border)] bg-[var(--brand-soft)] text-[var(--brand)]"
          : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
      }`}
    >
      <Pin className="h-3.5 w-3.5 shrink-0" />
      <span>Annotate</span>
      <span
        aria-hidden="true"
        className={`relative inline-flex h-4 w-7 shrink-0 items-center rounded-full p-[2px] transition-colors ${
          enabled ? "bg-[var(--brand)]" : "bg-[var(--border-strong)]"
        }`}
      >
        <span
          className={`inline-block h-3 w-3 rounded-full bg-white shadow-xs transition-transform duration-150 ${
            enabled ? "translate-x-3" : "translate-x-0"
          }`}
        />
      </span>
    </button>
  );
}

export function AnnotationsTray({ review }: { review: Review }) {
  const { pins, setPins, focusedPinId, selectPin } = review;
  if (pins.length === 0) return null;
  return (
    <div data-fleet-pin-ui className="space-y-1.5">
      {pins.length > 1 && (
        <div className="flex items-center justify-between text-[11.5px] text-[var(--text-muted)] px-0.5">
          <span>{pins.length} annotations ready to send together</span>
          <button type="button" onClick={() => setPins([])} className="hover:text-[var(--text-primary)] underline underline-offset-2 cursor-pointer">Clear all</button>
        </div>
      )}
      {pins.map((pin, idx) => (
        <div
          key={pin.id}
          onClick={() => selectPin(pin)}
          className={`flex items-start justify-between gap-2 rounded-lg border px-2.5 py-2 text-[12px] cursor-pointer transition-colors ${focusedPinId === pin.id ? "border-[var(--brand)] bg-[var(--brand-soft)]" : "border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]"}`}
        >
          <div className="flex items-start gap-2 min-w-0">
            <span className="mt-0.5 inline-grid h-4 w-4 shrink-0 place-items-center rounded-full bg-[var(--brand)] text-[10px] font-bold text-white">{idx + 1}</span>
            <div className="min-w-0">
              <div className="font-medium text-[var(--text-primary)] truncate">{pin.targetLabel}</div>
              <div className="text-[var(--text-secondary)] mt-0.5 whitespace-pre-wrap">{pin.comment}</div>
              {pin.quote && <div className="text-[11px] text-[var(--text-muted)] mt-0.5 line-clamp-1 italic">"{pin.quote}"</div>}
            </div>
          </div>
          <button type="button" aria-label={`Remove pin ${idx + 1}`} onClick={(e) => { e.stopPropagation(); setPins((prev) => prev.filter((p) => p.id !== pin.id)); }} className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--danger)] hover:bg-[var(--bg-hover)] cursor-pointer"><Trash2 className="h-3.5 w-3.5" /></button>
        </div>
      ))}
    </div>
  );
}
