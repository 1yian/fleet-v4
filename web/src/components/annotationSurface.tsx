import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Check, Pin, Trash2, X } from "lucide-react";
import { readSourceTarget } from "@openuidev/react-lang";
import type { CanvasAnnotation } from "../types.ts";

export interface PendingPin {
  source: "canvas" | "openui" | "card";
  version?: number;
  targetLabel: string;
  selector?: string;
  quote?: string;
  anchor?: { x: number; y: number };
}

export interface HoverBox {
  left: number;
  top: number;
  width: number;
  height: number;
  label: string;
}

const INTERACTIVE_SELECTOR = [
  "button",
  "a[href]",
  "input",
  "select",
  "textarea",
  "option",
  "optgroup",
  "label",
  "summary",
  "video",
  "audio",
  "[contenteditable]:not([contenteditable='false'])",
  "[data-fleet-no-annotate]",
  "[data-fleet-pin-ui]",
].join(",");

const INTERACTIVE_ROLE_SELECTOR = [
  "[role='button']",
  "[role='checkbox']",
  "[role='combobox']",
  "[role='menuitem']",
  "[role='menuitemcheckbox']",
  "[role='menuitemradio']",
  "[role='option']",
  "[role='radio']",
  "[role='switch']",
  "[role='tab']",
  "[role='slider']",
  "[role='treeitem']",
].join(",");

const SVG_INNER = new Set(["path", "circle", "rect", "line", "polyline", "polygon", "ellipse", "g", "text", "tspan", "defs", "use"]);
const INLINE_TAGS = new Set(["span", "strong", "em", "code", "b", "i", "small", "mark", "abbr", "time"]);

export function isInteractiveControl(el: Element | null): boolean {
  if (!el || !el.closest) return false;
  if (el.closest(INTERACTIVE_SELECTOR)) return true;
  return Boolean(el.closest(INTERACTIVE_ROLE_SELECTOR));
}

export function pickAnnotatableElement(target: Element | null, root: HTMLElement | null): Element | null {
  if (!target || !root || !root.contains(target) || target === root) return null;
  if (target.closest("[data-fleet-pin-ui], [data-fleet-canvas-frame]")) return null;
  let el: Element | null = target;
  if (SVG_INNER.has(el.tagName.toLowerCase())) {
    el = el.closest("figure, svg") ?? el;
  }
  while (el && el !== root && INLINE_TAGS.has(el.tagName.toLowerCase())) {
    const parent: HTMLElement | null = el.parentElement;
    if (!parent || parent === root || isInteractiveControl(parent)) break;
    el = parent;
  }
  if (!el || el === root) return null;
  return el;
}

export function domCssPath(el: Element, root: HTMLElement): string {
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

export function domTargetLabel(el: Element | null, fallback: string): string {
  if (!el) return fallback;
  const sec = el.closest("[data-section]")?.getAttribute("data-section");
  if (el.tagName.toLowerCase() === "img") {
    const alt = el.getAttribute("alt")?.trim();
    if (alt) return sec && sec !== alt ? `${sec} · ${alt.slice(0, 36)}` : alt.slice(0, 60);
  }
  const figcaption = el.closest("figure")?.querySelector("figcaption")?.textContent?.replace(/\s+/gu, " ").trim();
  if (figcaption) return figcaption.slice(0, 60);
  const rawText = (el instanceof HTMLElement ? el.innerText : el.textContent) ?? "";
  const txt = rawText.replace(/\s+/gu, " ").trim().slice(0, 64);
  if (sec && txt && sec !== txt && !sec.includes(txt)) return `${sec} · ${txt.slice(0, 36)}`;
  return sec || txt || fallback;
}

export function useDomAnnotator({
  rootRef,
  enabled,
  defaultSource,
  onPinRequest,
}: {
  rootRef: RefObject<HTMLDivElement | null>;
  enabled: boolean;
  defaultSource: "openui" | "card";
  onPinRequest: (pin: PendingPin) => void;
}) {
  const [hoverBox, setHoverBox] = useState<HoverBox | null>(null);
  const downRef = useRef<{ x: number; y: number } | null>(null);
  const suppressClickRef = useRef(false);

  useEffect(() => {
    if (!enabled) setHoverBox(null);
  }, [enabled]);

  const resolvePin = (el: Element, quote?: string, anchor?: { x: number; y: number }): PendingPin => {
    const root = rootRef.current;
    const openUiContainer = el.closest("[data-fleet-openui]") as HTMLElement | null;
    const inOpenUi = Boolean(openUiContainer);
    const src = inOpenUi ? readSourceTarget(el, openUiContainer) : null;
    const label = domTargetLabel(src?.element ?? el, src?.id ?? (inOpenUi ? "Visual block" : "Card section"));
    const selector = root ? domCssPath(el, root) : src?.id;
    const rawText = (el instanceof HTMLElement ? el.innerText : el.textContent) ?? "";
    const textSnippet = quote || rawText.replace(/\s+/gu, " ").trim().slice(0, 140);
    return {
      source: inOpenUi ? "openui" : defaultSource,
      targetLabel: label,
      selector: selector || undefined,
      quote: textSnippet || undefined,
      anchor,
    };
  };

  const onPointerDown = (ev: React.PointerEvent<HTMLDivElement>) => {
    if (!enabled) return;
    downRef.current = { x: ev.clientX, y: ev.clientY };
  };

  const onMouseMove = (ev: React.MouseEvent<HTMLDivElement>) => {
    if (!enabled) return;
    const root = rootRef.current;
    const raw = ev.target as Element | null;
    if (!root || !raw || (!ev.altKey && isInteractiveControl(raw))) {
      setHoverBox((prev) => (prev ? null : prev));
      return;
    }
    const el = pickAnnotatableElement(raw, root);
    if (!el) {
      setHoverBox((prev) => (prev ? null : prev));
      return;
    }
    const rootRect = root.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0 || (r.width > rootRect.width * 0.98 && r.height > rootRect.height * 0.95)) {
      setHoverBox((prev) => (prev ? null : prev));
      return;
    }
    const label = domTargetLabel(el, "Click to annotate");
    setHoverBox({
      left: r.left - rootRect.left,
      top: r.top - rootRect.top,
      width: r.width,
      height: r.height,
      label,
    });
  };

  const onMouseLeave = () => {
    setHoverBox((prev) => (prev ? null : prev));
  };

  const onMouseUp = (ev: React.MouseEvent<HTMLDivElement>) => {
    if (!enabled) return;
    const selObj = window.getSelection();
    const sel = selObj?.toString().trim() || "";
    if (sel.length < 2) return;
    const root = rootRef.current;
    const raw = ev.target as Element | null;
    if (!root || !raw || isInteractiveControl(raw)) return;
    const el = pickAnnotatableElement(raw, root);
    if (!el) return;
    suppressClickRef.current = true;
    window.setTimeout(() => { suppressClickRef.current = false; }, 0);
    const rect = selObj && selObj.rangeCount > 0 ? selObj.getRangeAt(0).getBoundingClientRect() : null;
    const anchor = rect && rect.width > 0 ? { x: rect.right, y: rect.bottom } : { x: ev.clientX, y: ev.clientY };
    onPinRequest(resolvePin(el, sel.slice(0, 180), anchor));
  };

  const onClickCapture = (ev: React.MouseEvent<HTMLDivElement>) => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    if (!enabled) return;
    const root = rootRef.current;
    const raw = ev.target as Element | null;
    if (!root || !raw) return;
    if (!ev.altKey && isInteractiveControl(raw)) return;
    const el = pickAnnotatableElement(raw, root);
    if (!el) return;
    const down = downRef.current;
    const moved = down ? Math.hypot(ev.clientX - down.x, ev.clientY - down.y) : 0;
    const sel = window.getSelection()?.toString().trim() || "";
    if (moved > 6 && sel.length < 2) return;
    ev.preventDefault();
    ev.stopPropagation();
    const rect = el.getBoundingClientRect();
    const x = ev.clientX || rect.left + rect.width / 2;
    const y = ev.clientY || rect.top + rect.height / 2;
    onPinRequest(resolvePin(el, sel || undefined, { x, y }));
  };

  return {
    hoverBox,
    handlers: enabled ? { onPointerDown, onMouseMove, onMouseLeave, onMouseUp, onClickCapture } : {},
  };
}

export function DomAnnotationOverlay({
  rootRef,
  hoverBox,
  pins,
  focusedPinId,
  onFocusPin,
}: {
  rootRef: RefObject<HTMLDivElement | null>;
  hoverBox: HoverBox | null;
  pins: readonly CanvasAnnotation[];
  focusedPinId: string | null;
  onFocusPin: (id: string) => void;
}) {
  const [dots, setDots] = useState<Array<{ id: string; num: number; left: number; top: number; label: string }>>([]);

  useEffect(() => {
    const compute = () => {
      const root = rootRef.current;
      if (!root) { setDots([]); return; }
      const rootRect = root.getBoundingClientRect();
      const next: Array<{ id: string; num: number; left: number; top: number; label: string }> = [];
      pins.forEach((pin, idx) => {
        if (pin.source === "canvas" || !pin.selector) return;
        let el: Element | null = null;
        try { el = root.querySelector(pin.selector); } catch { el = null; }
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
          style={{ left: hoverBox.left, top: hoverBox.top, width: hoverBox.width, height: hoverBox.height }}
        />
      )}
      {dots.map((d) => (
        <button
          key={d.id}
          type="button"
          data-fleet-pin-ui
          title={d.label}
          aria-label={`Annotation ${d.num}: ${d.label}`}
          onClick={(e) => { e.stopPropagation(); onFocusPin(d.id); }}
          className={`absolute z-30 grid h-5 w-5 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full border-2 border-[var(--bg-surface)] text-[10.5px] font-bold shadow cursor-pointer transition-transform hover:scale-110 ${focusedPinId === d.id ? "bg-[var(--brand)] text-white ring-2 ring-[var(--text-primary)]/70 scale-110" : "bg-[var(--brand)] text-white"}`}
          style={{ left: d.left, top: d.top }}
        >
          {d.num}
        </button>
      ))}
    </>
  );
}

export function PinComposer({
  pendingPin,
  pinNumber,
  draft,
  onDraftChange,
  onCommit,
  onCancel,
}: {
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
    const pad = 12;
    const offset = 14;
    const r = el.getBoundingClientRect();
    const ax = pendingPin.anchor?.x ?? window.innerWidth / 2;
    const ay = pendingPin.anchor?.y ?? window.innerHeight / 2;
    let left = ax + offset;
    if (left + r.width > window.innerWidth - pad) left = ax - r.width - offset;
    left = Math.max(pad, Math.min(window.innerWidth - r.width - pad, left));
    let top = ay + offset;
    if (top + r.height > window.innerHeight - pad) top = ay - r.height - offset;
    top = Math.max(pad, Math.min(window.innerHeight - r.height - pad, top));
    setPos({ left, top });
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
  pinCount = 0,
  compact = false,
}: {
  enabled: boolean;
  onChange: (next: boolean) => void;
  pinCount?: number;
  compact?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={enabled}
      onClick={() => onChange(!enabled)}
      className={`fleet-press inline-flex items-center gap-1.5 rounded-lg border font-medium cursor-pointer transition-colors shrink-0 ${
        compact ? "px-2 py-1 text-[11.5px]" : "px-2 sm:px-2.5 py-1.5 text-[12.5px]"
      } ${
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
      {pinCount > 0 && (
        <span className="rounded-full bg-[var(--brand)] px-1.5 py-0.5 text-[10.5px] leading-none font-semibold text-white tabular-nums">
          {pinCount}
        </span>
      )}
    </button>
  );
}

export function AnnotationsTray({
  pins,
  focusedPinId,
  onFocusPin,
  onRemovePin,
  onClearAll,
}: {
  pins: readonly CanvasAnnotation[];
  focusedPinId: string | null;
  onFocusPin: (pin: CanvasAnnotation) => void;
  onRemovePin: (id: string) => void;
  onClearAll?: () => void;
}) {
  if (pins.length === 0) return null;
  return (
    <div data-fleet-pin-ui className="space-y-1.5">
      {onClearAll && pins.length > 1 && (
        <div className="flex items-center justify-between text-[11.5px] text-[var(--text-muted)] px-0.5">
          <span>{pins.length} annotations ready to send together</span>
          <button type="button" onClick={onClearAll} className="hover:text-[var(--text-primary)] underline underline-offset-2 cursor-pointer">Clear all</button>
        </div>
      )}
      {pins.map((pin, idx) => (
        <div
          key={pin.id}
          onClick={() => onFocusPin(pin)}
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
          <button type="button" aria-label={`Remove pin ${idx + 1}`} onClick={(e) => { e.stopPropagation(); onRemovePin(pin.id); }} className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--danger)] hover:bg-[var(--bg-hover)] cursor-pointer"><Trash2 className="h-3.5 w-3.5" /></button>
        </div>
      ))}
    </div>
  );
}
