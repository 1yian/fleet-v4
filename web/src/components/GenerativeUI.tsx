import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Expand, MessageSquarePlus, Pin, Send, Trash2, X } from "lucide-react";
import { readSourceTarget, Renderer } from "@openuidev/react-lang";
import type { CanvasAnnotation, CanvasMeta, CardAction } from "../types.ts";
import { fleetOpenUiLibrary } from "./openuiLibrary.tsx";

interface Props {
  openui?: string;
  canvas?: CanvasMeta;
  uiState?: Record<string, unknown>;
  onStateChange?: (patch: Record<string, unknown>) => void;
  annotations?: CanvasAnnotation[];
  onAnnotationsChange?: (next: CanvasAnnotation[]) => void;
  annotatable?: boolean;
  targetMateLabel?: string;
  title?: string;
  actions?: readonly CardAction[];
  onIterate?: (payload: { annotations: CanvasAnnotation[]; reply?: string; uiState: Record<string, unknown> }) => Promise<void>;
  onApproveAction?: (actionId: string, payload: { annotations: CanvasAnnotation[]; reply?: string; uiState: Record<string, unknown> }) => Promise<void>;
}

interface PendingPin {
  source: "canvas" | "openui";
  version?: number;
  targetLabel: string;
  selector?: string;
  quote?: string;
}

const currentTheme = () => (typeof document !== "undefined" && document.documentElement.classList.contains("dark") ? "dark" : "light");

function openUiTargetLabel(el: Element | null, fallback: string): string {
  if (!el) return fallback;
  const sec = el.closest("[data-section]")?.getAttribute("data-section");
  const txt = (el.textContent ?? "").replace(/\s+/gu, " ").trim().slice(0, 64);
  if (sec && txt && sec !== txt) return `${sec} · ${txt.slice(0, 36)}`;
  return sec || txt || fallback;
}

function CanvasIframe({
  canvas, version, channel, annotateMode, pins, uiState, fullscreen,
  onPinRequest, onPinFocus, onStatePatch,
}: {
  canvas: CanvasMeta; version: number; channel: string; annotateMode: boolean; pins: CanvasAnnotation[];
  uiState: Record<string, unknown>; fullscreen?: boolean;
  onPinRequest: (pin: PendingPin) => void; onPinFocus: (id: string) => void; onStatePatch: (patch: Record<string, unknown>) => void;
}) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(320);
  const src = `/api/canvas/${encodeURIComponent(canvas.scopeId)}/${version}?theme=${currentTheme()}&channel=${encodeURIComponent(channel)}`;

  const post = (msg: Record<string, unknown>) => { iframeRef.current?.contentWindow?.postMessage({ ...msg, channel }, "*"); };

  useEffect(() => {
    const onMsg = (ev: MessageEvent) => {
      const d = ev.data as Record<string, unknown> | undefined;
      if (!d || d.channel !== channel) return;
      if (d.type === "fleet:resize" && typeof d.height === "number") setHeight(Math.max(120, Math.min(720, d.height + 4)));
      if (d.type === "fleet:ready") {
        post({ type: "fleet:theme", theme: currentTheme() });
        post({ type: "fleet:init-state", state: uiState });
        post({ type: "fleet:annotate-mode", enabled: annotateMode });
        post({ type: "fleet:pins", pins });
      }
      if (d.type === "fleet:state" && d.patch && typeof d.patch === "object") onStatePatch(d.patch as Record<string, unknown>);
      if (d.type === "fleet:pin-request") {
        onPinRequest({
          source: "canvas",
          version,
          targetLabel: String(d.targetLabel || "Canvas"),
          selector: typeof d.selector === "string" ? d.selector : undefined,
          quote: typeof d.quote === "string" ? d.quote : undefined,
        });
      }
      if (d.type === "fleet:pin-focus" && typeof d.id === "string") onPinFocus(d.id);
    };
    window.addEventListener("message", onMsg);
    return () => window.removeEventListener("message", onMsg);
  }, [channel, version, annotateMode, pins, uiState, onPinRequest, onPinFocus, onStatePatch]);

  useEffect(() => { post({ type: "fleet:annotate-mode", enabled: annotateMode }); }, [annotateMode]);
  useEffect(() => { post({ type: "fleet:pins", pins }); }, [pins]);
  useEffect(() => {
    const obs = new MutationObserver(() => post({ type: "fleet:theme", theme: currentTheme() }));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => obs.disconnect();
  }, [channel]);

  return (
    <iframe
      ref={iframeRef}
      key={`${canvas.scopeId}:v${version}`}
      title={`Fleet Canvas ${canvas.scopeId} v${version}`}
      sandbox="allow-scripts"
      src={src}
      className="w-full border-0 bg-[var(--bg-canvas)] block"
      style={{ height: fullscreen ? "100%" : `${height}px`, minHeight: fullscreen ? "100%" : "140px" }}
    />
  );
}

export function GenerativeUI({
  openui, canvas, uiState = {}, onStateChange, annotations: controlledPins, onAnnotationsChange,
  annotatable = true, targetMateLabel = "First Mate", title, actions, onIterate, onApproveAction,
}: Props) {
  const baseChannel = useId();
  const [localState, setLocalState] = useState<Record<string, unknown>>(uiState);
  const [localPins, setLocalPins] = useState<CanvasAnnotation[]>([]);
  const [annotateMode, setAnnotateMode] = useState(false);
  const [pendingPin, setPendingPin] = useState<PendingPin | null>(null);
  const [pinDraft, setPinDraft] = useState("");
  const [focusedPinId, setFocusedPinId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [generalReply, setGeneralReply] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedbackSent, setFeedbackSent] = useState<string | null>(null);
  const [selectedVersion, setSelectedVersion] = useState<number | undefined>(canvas?.version);
  const openUiRef = useRef<HTMLDivElement>(null);

  useEffect(() => { if (canvas?.version) setSelectedVersion(canvas.version); }, [canvas?.version]);

  if (!openui && !canvas) return null;

  const pins = controlledPins ?? localPins;
  const setPins = (next: CanvasAnnotation[]) => { if (onAnnotationsChange) onAnnotationsChange(next); else setLocalPins(next); };
  const mergedState = useMemo(() => ({ ...uiState, ...localState }), [uiState, localState]);
  const handleStatePatch = (patch: Record<string, unknown>) => {
    setLocalState((prev) => ({ ...prev, ...patch }));
    onStateChange?.(patch);
  };

  const activeVersion = selectedVersion ?? canvas?.version ?? 1;
  const revisions = canvas?.revisions ?? [];
  const canAnnotate = Boolean(annotatable && (onAnnotationsChange || onIterate));

  const commitPin = () => {
    const comment = pinDraft.trim();
    if (!pendingPin || !comment) return;
    const next: CanvasAnnotation = {
      id: `pin-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      source: pendingPin.source,
      ...(pendingPin.version ? { version: pendingPin.version } : {}),
      targetLabel: pendingPin.targetLabel,
      ...(pendingPin.selector ? { selector: pendingPin.selector } : {}),
      ...(pendingPin.quote ? { quote: pendingPin.quote } : {}),
      comment,
    };
    setPins([...pins, next]);
    setPendingPin(null);
    setPinDraft("");
    setFocusedPinId(next.id);
  };

  const handleOpenUiClick = (ev: React.MouseEvent<HTMLDivElement>) => {
    if (!canAnnotate || (!annotateMode && !ev.altKey)) return;
    const target = ev.target as Element | null;
    if (!target || target.closest("[data-fleet-pin-ui]")) return;
    ev.preventDefault();
    ev.stopPropagation();
    const src = readSourceTarget(target, openUiRef.current);
    const sel = window.getSelection()?.toString().trim() || "";
    const label = openUiTargetLabel(src?.element ?? target, src?.id ?? "Visual block");
    const quote = sel || (target.textContent ?? "").replace(/\s+/gu, " ").trim().slice(0, 140);
    setPendingPin({ source: "openui", targetLabel: label, selector: src?.id, quote: quote || undefined });
  };

  const sendIterate = async () => {
    if (!onIterate || busy || (!pins.length && !generalReply.trim())) return;
    setBusy(true);
    setFeedbackSent(null);
    try {
      await onIterate({ annotations: pins, reply: generalReply.trim() || undefined, uiState: mergedState });
      setPins([]);
      setGeneralReply("");
      setAnnotateMode(false);
      setFeedbackSent(`Sent feedback to ${targetMateLabel}.`);
    } finally { setBusy(false); }
  };

  const renderSurface = (fullscreen: boolean) => (
    <div className={`space-y-3 ${fullscreen ? "h-full flex flex-col" : ""}`}>
      {openui && (
        <div
          ref={openUiRef}
          data-fleet-openui
          onClickCapture={handleOpenUiClick}
          className={`rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 ${annotateMode ? "cursor-crosshair ring-1 ring-[var(--brand-border)]" : ""}`}
        >
          <Renderer
            response={openui}
            library={fleetOpenUiLibrary}
            initialState={mergedState}
            onStateUpdate={(nextState) => handleStatePatch(nextState)}
          />
        </div>
      )}
      {canvas && (
        <div className={`rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] overflow-hidden ${fullscreen ? "flex-1 min-h-0" : ""}`}>
          <CanvasIframe
            canvas={canvas}
            version={activeVersion}
            channel={`${baseChannel}-${fullscreen ? "full" : "inline"}`}
            annotateMode={annotateMode}
            pins={pins.filter((p) => p.source === "canvas")}
            uiState={mergedState}
            fullscreen={fullscreen}
            onPinRequest={(p) => setPendingPin(p)}
            onPinFocus={(id) => setFocusedPinId(id)}
            onStatePatch={handleStatePatch}
          />
        </div>
      )}
    </div>
  );

  const toolbar = (
    <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 border-b border-[var(--border-hairline)] bg-[var(--bg-elevated)]/70 rounded-t-xl">
      <div className="flex items-center gap-2 min-w-0">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
          {canvas ? (canvas.kind === "tsx" ? "Interactive Canvas · TSX" : "Interactive Canvas · HTML") : "OpenUI"}
        </span>
        {revisions.length > 0 && (
          <div className="inline-flex items-center gap-1">
            {revisions.map((r) => (
              <button key={r.version} type="button" onClick={() => setSelectedVersion(r.version)} className={`rounded px-1.5 py-0.5 text-[11px] font-mono cursor-pointer ${activeVersion === r.version ? "bg-[var(--brand-soft)] text-[var(--brand)] font-semibold" : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"}`}>
                v{r.version}
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="flex items-center gap-1.5">
        {canAnnotate && (
          <button
            type="button"
            aria-pressed={annotateMode}
            onClick={() => setAnnotateMode((v) => !v)}
            className={`inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[11.5px] font-medium transition-colors cursor-pointer ${annotateMode ? "bg-[var(--brand)] text-white" : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"}`}
          >
            <MessageSquarePlus className="h-3.5 w-3.5" />
            {annotateMode ? "Click anything to pin" : "Annotate"}
            {pins.length > 0 && <span className={`rounded-full px-1.5 text-[10.5px] tabular-nums ${annotateMode ? "bg-white/20 text-white" : "bg-[var(--brand-soft)] text-[var(--brand)]"}`}>{pins.length}</span>}
          </button>
        )}
        <button type="button" onClick={() => setExpanded(true)} className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer">
          <Expand className="h-3.5 w-3.5" /> Open Canvas
        </button>
      </div>
    </div>
  );

  const pinComposer = pendingPin && (
    <div data-fleet-pin-ui className="rounded-xl border border-[var(--brand-border)] bg-[var(--bg-surface)] p-3 space-y-2 shadow-sm">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-[var(--brand)]"><Pin className="h-3.5 w-3.5" /> Pin on {pendingPin.targetLabel}</div>
          {pendingPin.quote && <div className="mt-1 text-[11.5px] text-[var(--text-muted)] line-clamp-2 italic">"{pendingPin.quote}"</div>}
        </div>
        <button type="button" aria-label="Cancel pin" onClick={() => { setPendingPin(null); setPinDraft(""); }} className="p-1 rounded text-[var(--text-muted)] hover:bg-[var(--bg-hover)] cursor-pointer"><X className="h-3.5 w-3.5" /></button>
      </div>
      <div className="flex items-center gap-2">
        <input
          autoFocus
          aria-label="Annotation comment"
          value={pinDraft}
          onChange={(e) => setPinDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); commitPin(); } if (e.key === "Escape") { setPendingPin(null); setPinDraft(""); } }}
          placeholder="What should change here?"
          className="flex-1 min-w-0 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[12.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--brand)]"
        />
        <button type="button" disabled={!pinDraft.trim()} onClick={commitPin} className="inline-flex items-center gap-1 rounded-lg bg-[var(--brand)] px-3 py-1.5 text-[12px] font-medium text-white disabled:opacity-40 cursor-pointer">
          <Check className="h-3.5 w-3.5" /> Add pin
        </button>
      </div>
    </div>
  );

  const pinsList = pins.length > 0 && (
    <div data-fleet-pin-ui className="space-y-1.5">
      {pins.map((pin, idx) => (
        <div key={pin.id} className={`flex items-start justify-between gap-2 rounded-lg border px-2.5 py-2 text-[12px] ${focusedPinId === pin.id ? "border-[var(--brand)] bg-[var(--brand-soft)]" : "border-[var(--border-subtle)] bg-[var(--bg-surface)]"}`}>
          <div className="flex items-start gap-2 min-w-0">
            <span className="mt-0.5 inline-grid h-4 w-4 shrink-0 place-items-center rounded-full bg-[var(--brand)] text-[10px] font-bold text-white">{idx + 1}</span>
            <div className="min-w-0">
              <div className="font-medium text-[var(--text-primary)] truncate">{pin.targetLabel}</div>
              <div className="text-[var(--text-secondary)] mt-0.5 whitespace-pre-wrap">{pin.comment}</div>
              {pin.quote && <div className="text-[11px] text-[var(--text-muted)] mt-0.5 line-clamp-1 italic">"{pin.quote}"</div>}
            </div>
          </div>
          <button type="button" aria-label={`Remove pin ${idx + 1}`} onClick={() => setPins(pins.filter((p) => p.id !== pin.id))} className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--danger)] hover:bg-[var(--bg-hover)] cursor-pointer"><Trash2 className="h-3.5 w-3.5" /></button>
        </div>
      ))}
    </div>
  );

  return (
    <div className="space-y-2.5">
      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] overflow-hidden">
        {(canvas || canAnnotate) && toolbar}
        <div className={canvas && !openui ? "" : "p-3"}>{renderSurface(false)}</div>
      </div>

      {pinComposer}
      {pinsList}

      {onIterate && (pins.length > 0 || feedbackSent) && !expanded && (
        <div data-fleet-pin-ui className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 px-3 py-2">
          <span className="text-[12px] text-[var(--text-secondary)]">{feedbackSent ?? `${pins.length} annotation${pins.length === 1 ? "" : "s"} queued for ${targetMateLabel}`}</span>
          {pins.length > 0 && (
            <button type="button" disabled={busy} onClick={() => void sendIterate()} className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-bg)] px-3 py-1.5 text-[12px] font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] disabled:opacity-50 cursor-pointer">
              <Send className="h-3.5 w-3.5" /> Send feedback to {targetMateLabel}
            </button>
          )}
        </div>
      )}

      {expanded && typeof document !== "undefined" && createPortal(
        <div role="dialog" aria-modal="true" aria-label={title ? `Canvas: ${title}` : "Fleet Interactive Canvas"} className="fixed inset-0 z-50 flex flex-col bg-[var(--bg-chrome)]">
          <header className="shrink-0 flex items-center justify-between gap-3 px-5 h-14 border-b border-[var(--border-hairline)] bg-[var(--bg-sidebar)]">
            <div className="flex items-center gap-2.5 min-w-0">
              <h2 className="text-[14.5px] font-semibold text-[var(--text-primary)] truncate">{title || "Interactive Canvas"}</h2>
              {revisions.length > 0 && (
                <div className="inline-flex items-center gap-1">
                  {revisions.map((r) => (
                    <button key={r.version} type="button" onClick={() => setSelectedVersion(r.version)} className={`rounded px-2 py-0.5 text-[11.5px] font-mono cursor-pointer ${activeVersion === r.version ? "bg-[var(--brand-soft)] text-[var(--brand)] font-semibold" : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"}`}>
                      v{r.version}{r.summary ? ` · ${r.summary.length > 28 ? `${r.summary.slice(0, 27).trimEnd()}...` : r.summary}` : ""}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <div className="flex items-center gap-2">
              {canAnnotate && (
                <button type="button" aria-pressed={annotateMode} onClick={() => setAnnotateMode((v) => !v)} className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12.5px] font-medium cursor-pointer ${annotateMode ? "bg-[var(--brand)] text-white" : "border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"}`}>
                  <MessageSquarePlus className="h-3.5 w-3.5" /> {annotateMode ? "Annotating (click anything)" : "Annotate"}
                </button>
              )}
              <button type="button" onClick={() => setExpanded(false)} className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] px-2.5 py-1.5 text-[12.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer">
                <X className="h-4 w-4" /> Close
              </button>
            </div>
          </header>

          <div className="flex-1 min-h-0 flex flex-col lg:flex-row">
            <div className="flex-1 min-w-0 min-h-0 overflow-auto p-5 bg-[var(--bg-canvas)]">{renderSurface(true)}</div>
            <aside className="w-full lg:w-[380px] shrink-0 border-t lg:border-t-0 lg:border-l border-[var(--border-hairline)] bg-[var(--bg-sidebar)] flex flex-col min-h-0">
              <div className="px-4 py-3 border-b border-[var(--border-hairline)] flex items-center justify-between">
                <span className="text-[12.5px] font-semibold text-[var(--text-primary)]">Annotations ({pins.length})</span>
                <span className="rounded-full bg-[var(--brand-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--brand)]">To {targetMateLabel}</span>
              </div>
              <div className="flex-1 overflow-y-auto p-4 space-y-3">
                {pinComposer}
                {pins.length === 0 && !pendingPin && (
                  <p className="text-[12.5px] text-[var(--text-muted)] leading-relaxed">
                    Toggle <strong>Annotate</strong> (or Alt+Click) and click any section, card, diagram, or text to pin targeted feedback for {targetMateLabel}.
                  </p>
                )}
                {pinsList}
                {Object.keys(mergedState).length > 0 && (
                  <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
                    <div className="text-[11px] font-medium text-[var(--text-muted)] mb-1">Interactive state</div>
                    <pre className="text-[11px] font-mono text-[var(--text-secondary)] whitespace-pre-wrap break-all">{JSON.stringify(mergedState, null, 2)}</pre>
                  </div>
                )}
              </div>
              <div className="p-4 border-t border-[var(--border-hairline)] space-y-2.5 bg-[var(--bg-surface)]">
                <textarea
                  rows={2}
                  aria-label="Overall feedback note"
                  value={generalReply}
                  onChange={(e) => setGeneralReply(e.target.value)}
                  placeholder={`Optional overall note for ${targetMateLabel}...`}
                  className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2 text-[12.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--border-strong)] resize-none"
                />
                {feedbackSent && <div className="text-[12px] text-[var(--ok)]">{feedbackSent}</div>}
                <div className="flex flex-col gap-2">
                  {onIterate && (
                    <button type="button" disabled={busy || (!pins.length && !generalReply.trim())} onClick={() => void sendIterate()} className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-[12.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-40 cursor-pointer whitespace-nowrap">
                      <Send className="h-3.5 w-3.5" /> Send feedback (Iterate)
                    </button>
                  )}
                  {onApproveAction && (
                    <div className="flex items-center gap-2">
                      {(actions?.length ? actions : [{ id: "approve", label: "Approve", style: "primary" as const, isDefault: true, declines: false, effect: "approve" as const }]).slice(0, 2).map((act) => (
                        <button
                          key={act.id}
                          type="button"
                          disabled={busy}
                          onClick={async () => {
                            setBusy(true);
                            try {
                              await onApproveAction(act.id, { annotations: pins, reply: generalReply.trim() || undefined, uiState: mergedState });
                              setPins([]);
                              setGeneralReply("");
                              setExpanded(false);
                            } finally { setBusy(false); }
                          }}
                          className={`flex-1 inline-flex items-center justify-center rounded-lg px-3 py-2 text-[12.5px] font-medium disabled:opacity-40 cursor-pointer whitespace-nowrap ${act.isDefault || act.style === "primary" ? "bg-[var(--accent-bg)] text-[var(--accent-fg)] hover:bg-[var(--accent-hover)]" : act.style === "danger" || act.declines ? "border border-[var(--border-strong)] text-[var(--danger)] hover:bg-[var(--danger-soft)]" : "border border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[var(--text-primary)]"}`}
                        >
                          {act.label}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </aside>
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
