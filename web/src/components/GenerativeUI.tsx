import { useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
import { createPortal } from "react-dom";
import { Expand, RefreshCw, Send, X } from "lucide-react";
import { Renderer } from "@openuidev/react-lang";
import type { CanvasAnnotation, CanvasMeta, CardAction } from "../types.ts";
import { fleetOpenUiLibrary } from "./openuiLibrary.tsx";
import {
  AnnotateToggle,
  AnnotationsTray,
  DomAnnotationOverlay,
  PinComposer,
  useDomAnnotator,
  type PendingPin,
} from "./annotationSurface.tsx";

interface Props {
  selectPinRef?: Ref<(pin: CanvasAnnotation) => void>;
  openui?: string;
  canvas?: CanvasMeta;
  uiState?: Record<string, unknown>;
  onStateChange?: (patch: Record<string, unknown>) => void;
  annotations?: CanvasAnnotation[];
  onAnnotationsChange?: (next: CanvasAnnotation[]) => void;
  annotatable?: boolean;
  annotateMode?: boolean;
  onAnnotateModeChange?: (next: boolean) => void;
  frameless?: boolean;
  expanded?: boolean;
  onExpandedChange?: (next: boolean) => void;
  selectedVersion?: number;
  onSelectVersion?: (v: number) => void;
  onPinRequest?: (pin: PendingPin) => void;
  focusedPinId?: string | null;
  onFocusPin?: (id: string) => void;
  targetMateLabel?: string;
  title?: string;
  actions?: readonly CardAction[];
  onSendAnnotations?: (payload: { annotations: CanvasAnnotation[]; reply?: string; uiState: Record<string, unknown> }) => Promise<void>;
  onIterate?: (payload: { annotations: CanvasAnnotation[]; reply?: string; uiState: Record<string, unknown> }) => Promise<void>;
  onApproveAction?: (actionId: string, payload: { annotations: CanvasAnnotation[]; reply?: string; uiState: Record<string, unknown> }) => Promise<void>;
}

const currentTheme = () => (typeof document !== "undefined" && document.documentElement.classList.contains("dark") ? "dark" : "light");

function CanvasIframe({
  canvas, version, channel, annotateEnabled, pins, uiState, expanded, inactive,
  onPinRequest, onPinFocus, onStatePatch, revealPinRef,
}: {
  revealPinRef: Ref<(selector: string) => void>;
  canvas: CanvasMeta; version: number; channel: string; annotateEnabled: boolean;
  pins: Array<CanvasAnnotation & { num: number }>;
  uiState: Record<string, unknown>; expanded: boolean; inactive: boolean;
  onPinRequest: (pin: PendingPin) => void; onPinFocus: (id: string) => void; onStatePatch: (patch: Record<string, unknown>) => void;
}) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState<number | null>(260);
  const sizing = useRef<{ pending?: { height: number; from: string; width: number }; rejected?: string }>({});
  const [ready, setReady] = useState(false);
  const [initialTheme] = useState(currentTheme);
  const mode = expanded ? "expanded" : "inline";
  const src = `/api/canvas/${encodeURIComponent(canvas.scopeId)}/${version}?theme=${initialTheme}&mode=${mode}&channel=${encodeURIComponent(channel)}`;
  const latestRef = useRef({ annotateEnabled, pins, uiState, inactive, onPinRequest, onPinFocus, onStatePatch });
  latestRef.current = { annotateEnabled, pins, uiState, inactive, onPinRequest, onPinFocus, onStatePatch };

  const post = (msg: Record<string, unknown>) => { iframeRef.current?.contentWindow?.postMessage({ ...msg, channel }, "*"); };
  useImperativeHandle(revealPinRef, () => (selector: string) => post({ type: "fleet:scroll-pin", selector }), [channel]);

  useLayoutEffect(() => {
    const onMsg = (ev: MessageEvent) => {
      const d = ev.data as Record<string, unknown> | undefined;
      if (!d || d.channel !== channel || ev.source !== iframeRef.current?.contentWindow) return;
      if (d.type === "fleet:media-startup") post({ type: "fleet:media-startup", inactive: latestRef.current.inactive });
      if (!expanded && d.type === "fleet:resize" && typeof d.height === "number" && typeof d.viewportHeight === "number" && typeof d.viewportWidth === "number") {
        const { viewportHeight, viewportWidth } = d;
        const nextHeight = Math.min(20_000, Math.max(140, Math.ceil(d.height)));
        const current = sizing.current;
        const measurement = `${viewportWidth}:${viewportHeight}:${nextHeight}`;
        setReady(true);
        if (current.pending?.width === viewportWidth) {
          if (viewportHeight !== current.pending.height) return;
          if (nextHeight !== viewportHeight) {
            sizing.current = { rejected: current.pending.from };
            setHeight(null);
            return;
          }
        }
        if (measurement === current.rejected) return;
        sizing.current = nextHeight === viewportHeight ? {} : { pending: { height: nextHeight, from: measurement, width: viewportWidth } };
        setHeight(nextHeight);
      }
      if (d.type === "fleet:ready") {
        setReady(true);
        post({ type: "fleet:theme", theme: currentTheme() });
        post({ type: "fleet:init-state", state: latestRef.current.uiState });
        post({ type: "fleet:annotate-mode", enabled: latestRef.current.annotateEnabled });
        post({ type: "fleet:pins", pins: latestRef.current.pins });
      }
      if (d.type === "fleet:state" && d.patch && typeof d.patch === "object") latestRef.current.onStatePatch(d.patch as Record<string, unknown>);
      if (d.type === "fleet:pin-request") {
        const rect = iframeRef.current?.getBoundingClientRect();
        const anchor = rect && typeof d.clientX === "number" && typeof d.clientY === "number"
          ? { x: rect.left + d.clientX, y: rect.top + d.clientY }
          : rect ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } : undefined;
        latestRef.current.onPinRequest({
          source: "canvas",
          version,
          targetLabel: String(d.targetLabel || "Canvas"),
          selector: typeof d.selector === "string" ? d.selector : undefined,
          quote: typeof d.quote === "string" ? d.quote : undefined,
          anchor,
        });
      }
      if (d.type === "fleet:pin-focus" && typeof d.id === "string") latestRef.current.onPinFocus(d.id);
    };
    window.addEventListener("message", onMsg);
    return () => window.removeEventListener("message", onMsg);
  }, [channel, version, expanded]);

  useEffect(() => { post({ type: "fleet:annotate-mode", enabled: annotateEnabled }); }, [annotateEnabled]);
  useEffect(() => { post({ type: "fleet:pins", pins }); }, [pins]);
  useLayoutEffect(() => { post({ type: "fleet:media-inactive", inactive }); }, [inactive]);
  useEffect(() => {
    const obs = new MutationObserver(() => post({ type: "fleet:theme", theme: currentTheme() }));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => obs.disconnect();
  }, [channel]);

  return (
    <iframe
      ref={iframeRef}
      data-fleet-canvas-frame
      title={`Fleet Canvas ${canvas.scopeId} v${version}`}
      sandbox="allow-scripts"
      allowFullScreen
      scrolling="auto"
      src={src}
      onLoad={() => setReady(true)}
      className="w-full border-0 bg-[var(--bg-canvas)] block"
      style={{
        height: expanded ? "100%" : height === null ? "100dvh" : `${height}px`,
        backgroundColor: "var(--bg-canvas)",
        opacity: ready ? 1 : 0,
      }}
    />
  );
}

export function GenerativeUI({
  openui, canvas, uiState = {}, onStateChange, annotations: controlledPins, onAnnotationsChange,
  annotatable = true, annotateMode: controlledAnnotateMode, onAnnotateModeChange,
  frameless = false, expanded: controlledExpanded, onExpandedChange,
  selectedVersion: controlledVersion, onSelectVersion, onPinRequest: externalPinRequest,
  focusedPinId: externalFocusedPinId, onFocusPin: externalFocusPin,
  targetMateLabel = "First Mate", title, actions, onSendAnnotations, onIterate, onApproveAction, selectPinRef,
}: Props) {
  const baseChannel = useId();
  const [localState, setLocalState] = useState<Record<string, unknown>>(uiState);
  const [localPins, setLocalPins] = useState<CanvasAnnotation[]>([]);
  const [localAnnotateMode, setLocalAnnotateMode] = useState(false);
  const [pendingPin, setPendingPin] = useState<PendingPin | null>(null);
  const [pinDraft, setPinDraft] = useState("");
  const [localFocusedPinId, setLocalFocusedPinId] = useState<string | null>(null);
  const [localExpanded, setLocalExpanded] = useState(false);
  const [generalReply, setGeneralReply] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedbackSent, setFeedbackSent] = useState<string | null>(null);
  const [localVersion, setLocalVersion] = useState<number | undefined>(canvas?.version);
  const inlineRootRef = useRef<HTMLDivElement>(null);
  const modalRootRef = useRef<HTMLDivElement>(null);
  const inlineVisualsRef = useRef<HTMLDivElement>(null);
  const inlineRevealPin = useRef<(selector: string) => void>(null);
  const modalRevealPin = useRef<(selector: string) => void>(null);

  useEffect(() => { if (canvas?.version) setLocalVersion(canvas.version); }, [canvas?.version]);

  const pins = controlledPins ?? localPins;
  const setPins = (next: CanvasAnnotation[]) => { if (onAnnotationsChange) onAnnotationsChange(next); else setLocalPins(next); };
  const expanded = controlledExpanded ?? localExpanded;
  useEffect(() => {
    if (expanded) inlineVisualsRef.current?.querySelectorAll<HTMLMediaElement>("video, audio").forEach((media) => media.pause());
  }, [expanded]);
  const setExpanded = (next: boolean) => { if (onExpandedChange) onExpandedChange(next); else setLocalExpanded(next); };
  const activeVersion = controlledVersion ?? localVersion ?? canvas?.version ?? 1;
  const setVersion = (v: number) => { if (onSelectVersion) onSelectVersion(v); else setLocalVersion(v); };
  const focusedPinId = externalFocusedPinId !== undefined ? externalFocusedPinId : localFocusedPinId;
  const setFocusedPinId = (id: string) => { if (externalFocusPin) externalFocusPin(id); else setLocalFocusedPinId(id); };

  const mergedState = useMemo(() => ({ ...uiState, ...localState }), [uiState, localState]);
  const handleStatePatch = (patch: Record<string, unknown>) => {
    setLocalState((prev) => ({ ...prev, ...patch }));
    onStateChange?.(patch);
  };

  const revisions = canvas?.revisions ?? [];
  const canAnnotate = Boolean(annotatable && (onAnnotationsChange || onIterate || onSendAnnotations || externalPinRequest));
  const annotateMode = controlledAnnotateMode ?? localAnnotateMode;
  const setAnnotateMode = (next: boolean) => {
    if (!next) {
      setPendingPin(null);
      setPinDraft("");
    }
    if (onAnnotateModeChange) onAnnotateModeChange(next);
    else setLocalAnnotateMode(next);
  };
  const annotateActive = canAnnotate && annotateMode;
  const numberedCanvasPins = useMemo(
    () => pins.map((p, i) => ({ ...p, num: i + 1 })).filter((p) => p.source === "canvas"),
    [pins],
  );
  const selectPin = (pin: CanvasAnnotation) => {
    setFocusedPinId(pin.id);
    if (pin.source === "canvas" && pin.selector && (pin.version === undefined || pin.version === activeVersion)) {
      (expanded ? modalRevealPin : inlineRevealPin).current?.(pin.selector);
    }
  };
  useImperativeHandle(selectPinRef, () => selectPin);

  const handlePinRequest = (pin: PendingPin) => {
    if (!expanded && externalPinRequest) {
      externalPinRequest(pin);
      return;
    }
    setPendingPin(pin);
    setPinDraft("");
  };

  const inlineAnnotator = useDomAnnotator({
    rootRef: inlineRootRef,
    enabled: annotateActive && !frameless && !expanded,
    defaultSource: "openui",
    onPinRequest: handlePinRequest,
  });

  const modalAnnotator = useDomAnnotator({
    rootRef: modalRootRef,
    enabled: annotateActive && expanded,
    defaultSource: "openui",
    onPinRequest: (pin) => { setPendingPin(pin); setPinDraft(""); },
  });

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

  const runSubmit = async (kind: "decision" | "iterate") => {
    const fn = kind === "decision" ? (onSendAnnotations ?? onIterate) : onIterate;
    if (!fn || busy || (!pins.length && !generalReply.trim())) return;
    setBusy(true);
    setFeedbackSent(null);
    try {
      await fn({ annotations: pins, reply: generalReply.trim() || undefined, uiState: mergedState });
      setPins([]);
      setGeneralReply("");
      if (kind === "decision" && onSendAnnotations) setExpanded(false);
      else setFeedbackSent(`Sent feedback to ${targetMateLabel}.`);
    } finally { setBusy(false); }
  };

  if (!openui && !canvas) return null;

  const renderVisualBlocks = (fullscreen: boolean) => {
    const inactive = expanded && !fullscreen;
    return (
      <div
        ref={fullscreen ? undefined : inlineVisualsRef}
        inert={inactive}
        onPlayCapture={inactive ? (event) => { if (event.target instanceof HTMLMediaElement) event.target.pause(); } : undefined}
        className={`space-y-3 ${fullscreen && canvas ? "h-full" : ""}`}
      >
        {openui && (
          <div data-fleet-openui className={fullscreen ? "rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5" : ""}>
            <Renderer
              response={openui}
              library={fleetOpenUiLibrary}
              initialState={mergedState}
              onStateUpdate={(nextState) => handleStatePatch(nextState)}
            />
          </div>
        )}
        {canvas && (
          <div className={`rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] overflow-hidden ${fullscreen ? "h-full" : ""}`}>
            <CanvasIframe
              key={`${canvas.scopeId}:v${activeVersion}`}
              canvas={canvas}
              version={activeVersion}
              channel={`${baseChannel}-${fullscreen ? "full" : "inline"}`}
              annotateEnabled={annotateActive && !inactive}
              pins={annotateActive ? numberedCanvasPins : []}
              uiState={mergedState}
              expanded={fullscreen}
              inactive={inactive}
              onPinRequest={(p) => (fullscreen ? (setPendingPin(p), setPinDraft("")) : handlePinRequest(p))}
              onPinFocus={setFocusedPinId}
              revealPinRef={fullscreen ? modalRevealPin : inlineRevealPin}
              onStatePatch={handleStatePatch}
            />
          </div>
        )}
      </div>
    );
  };

  const modalActions = actions?.length
    ? actions
    : [{ id: "approve", label: "Approve", style: "primary" as const, isDefault: true, declines: false, effect: "approve" as const }];

  const modal = expanded && typeof document !== "undefined" && createPortal(
    <div role="dialog" aria-modal="true" aria-label={title ? `Canvas: ${title}` : "Fleet Interactive Canvas"} className="fixed inset-0 z-50 flex flex-col bg-[var(--bg-chrome)]">
      <header className="shrink-0 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 sm:px-5 py-2.5 min-h-14 border-b border-[var(--border-hairline)] bg-[var(--bg-sidebar)]">
        <div className="flex items-center gap-2.5 min-w-0 flex-1 basis-[180px]">
          <h2 className="text-[14.5px] font-semibold text-[var(--text-primary)] truncate">{title || "Review Canvas"}</h2>
          {revisions.length > 0 && (
            <div className="inline-flex items-center gap-1 overflow-x-auto">
              {revisions.map((r) => (
                <button key={r.version} type="button" onClick={() => setVersion(r.version)} className={`rounded px-2 py-0.5 text-[11.5px] font-mono cursor-pointer shrink-0 ${activeVersion === r.version ? "bg-[var(--brand-soft)] text-[var(--brand)] font-semibold" : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"}`}>
                  v{r.version}{r.summary ? <span className="hidden sm:inline">{` · ${r.summary.length > 28 ? `${r.summary.slice(0, 27).trimEnd()}...` : r.summary}`}</span> : null}
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {annotateActive && <span className="hidden md:inline text-[11.5px] text-[var(--text-muted)]">Click anything or highlight text to annotate</span>}
          {canAnnotate && (
            <AnnotateToggle enabled={annotateMode} onChange={setAnnotateMode} pinCount={pins.length} />
          )}
          <button type="button" onClick={() => setExpanded(false)} className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] px-2.5 py-1.5 text-[12.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer">
            <X className="h-4 w-4" /> Close
          </button>
        </div>
      </header>

      <div className="flex-1 min-h-0 flex flex-col lg:flex-row">
        <div ref={modalRootRef} {...modalAnnotator.handlers} className="relative flex-1 min-w-0 min-h-0 overflow-auto p-3 sm:p-5 bg-[var(--bg-canvas)]">
          {renderVisualBlocks(true)}
          {annotateActive && (
            <DomAnnotationOverlay
              rootRef={modalRootRef}
              hoverBox={modalAnnotator.hoverBox}
              pins={pins}
              focusedPinId={focusedPinId}
              onFocusPin={setFocusedPinId}
            />
          )}
        </div>
        {annotateActive && (
          <aside className="w-full lg:w-[380px] shrink-0 max-h-[42vh] lg:max-h-none overflow-y-auto border-t lg:border-t-0 lg:border-l border-[var(--border-hairline)] bg-[var(--bg-sidebar)] flex flex-col min-h-0">
            <div className="shrink-0 px-4 py-3 border-b border-[var(--border-hairline)] flex items-center justify-between">
              <span className="text-[12.5px] font-semibold text-[var(--text-primary)]">Annotations ({pins.length})</span>
              <span className="rounded-full bg-[var(--brand-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--brand)]">To {targetMateLabel}</span>
            </div>
            <div className="flex-1 p-4 space-y-3">
              {pins.length === 0 && (
                <p className="text-[12.5px] text-[var(--text-muted)] leading-relaxed">
                  Click any screenshot, block, row, or diagram element - or highlight text - to stack annotations and send them together to {targetMateLabel}.
                </p>
              )}
              <AnnotationsTray
                pins={pins}
                focusedPinId={focusedPinId}
                onFocusPin={selectPin}
                onRemovePin={(id) => setPins(pins.filter((p) => p.id !== id))}
                onClearAll={() => setPins([])}
              />
              {Object.keys(mergedState).length > 0 && (
                <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
                  <div className="text-[11px] font-medium text-[var(--text-muted)] mb-1">Interactive state</div>
                  <pre className="text-[11px] font-mono text-[var(--text-secondary)] whitespace-pre-wrap break-all">{JSON.stringify(mergedState, null, 2)}</pre>
                </div>
              )}
            </div>
            <div className="shrink-0 p-4 border-t border-[var(--border-hairline)] space-y-2.5 bg-[var(--bg-surface)]">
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
                {onSendAnnotations && (pins.length > 0 || generalReply.trim()) && (
                  <button type="button" disabled={busy} onClick={() => void runSubmit("decision")} className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg border border-transparent bg-[var(--accent-bg)] px-3 py-2 text-center text-[12.5px] leading-snug font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] disabled:opacity-40 cursor-pointer">
                    <Send className="h-3.5 w-3.5 shrink-0" /> <span>{pins.length > 0 ? `Send ${pins.length} annotation${pins.length === 1 ? "" : "s"}` : "Send decision"}</span>
                  </button>
                )}
                {!onSendAnnotations && onIterate && (
                  <button type="button" disabled={busy || (!pins.length && !generalReply.trim())} onClick={() => void runSubmit("iterate")} className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-center text-[12.5px] leading-snug font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-40 cursor-pointer">
                    <RefreshCw className="h-3.5 w-3.5 shrink-0" /> <span>Send to {targetMateLabel}</span>
                  </button>
                )}
                {onApproveAction && (
                  <div className="flex flex-wrap items-stretch gap-2">
                    {modalActions.map((act) => {
                      const isPrimary = pins.length === 0 && (act.isDefault || act.style === "primary");
                      return (
                        <button
                          key={`${act.id}:${isPrimary ? "primary" : "secondary"}`}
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
                          className={`flex-auto min-w-0 max-w-full inline-flex items-center justify-center gap-1.5 rounded-lg border px-3 py-2 text-center text-[12.5px] leading-snug font-medium [overflow-wrap:anywhere] disabled:opacity-40 cursor-pointer ${isPrimary ? "border-transparent bg-[var(--accent-bg)] text-[var(--accent-fg)] hover:bg-[var(--accent-hover)]" : act.style === "danger" || act.declines ? "border-[var(--border-strong)] text-[var(--danger)] hover:bg-[var(--danger-soft)]" : "border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"}`}
                        >
                          <span className="min-w-0">{act.label}</span>
                          {pins.length > 0 && <span className="shrink-0 whitespace-nowrap rounded-full bg-[var(--brand-soft)] px-1.5 py-0.5 text-[10.5px] leading-none font-semibold text-[var(--brand)] tabular-nums">+{pins.length}</span>}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          </aside>
        )}
      </div>
      {!annotateActive && onApproveAction && (
        <footer className="shrink-0 flex flex-wrap items-center justify-end gap-2 px-4 sm:px-5 py-2.5 border-t border-[var(--border-hairline)] bg-[var(--bg-surface)]">
          {modalActions.map((act) => {
            const isPrimary = act.isDefault || act.style === "primary";
            return (
              <button
                key={act.id}
                type="button"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await onApproveAction(act.id, { annotations: [], uiState: mergedState });
                    setExpanded(false);
                  } finally { setBusy(false); }
                }}
                className={`fleet-press inline-flex min-h-[38px] sm:min-h-0 max-w-full items-center justify-center gap-1.5 rounded-lg border px-3.5 py-1.5 text-center text-[13px] leading-snug font-medium [overflow-wrap:anywhere] disabled:opacity-40 cursor-pointer ${isPrimary ? "border-transparent bg-[var(--accent-bg)] text-[var(--accent-fg)] hover:bg-[var(--accent-hover)]" : act.style === "danger" || act.declines ? "border-[var(--border-strong)] text-[var(--danger)] hover:bg-[var(--danger-soft)]" : "border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"}`}
              >
                <span className="min-w-0">{act.label}</span>
              </button>
            );
          })}
        </footer>
      )}
    </div>,
    document.body,
  );

  const activePinComposer = annotateActive && pendingPin && (
    <PinComposer
      pendingPin={pendingPin}
      pinNumber={pins.length + 1}
      draft={pinDraft}
      onDraftChange={setPinDraft}
      onCommit={commitPin}
      onCancel={() => { setPendingPin(null); setPinDraft(""); }}
    />
  );

  if (frameless) {
    return (
      <>
        {renderVisualBlocks(false)}
        {modal}
        {activePinComposer}
      </>
    );
  }

  return (
    <div className="space-y-2.5">
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 border-b border-[var(--border-hairline)] bg-[var(--bg-elevated)]/40">
          <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
            {revisions.length > 0 && revisions.map((r) => (
              <button key={r.version} type="button" onClick={() => setVersion(r.version)} className={`rounded px-1.5 py-0.5 text-[11px] font-mono cursor-pointer ${activeVersion === r.version ? "bg-[var(--brand-soft)] text-[var(--brand)] font-semibold" : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"}`}>
                v{r.version}
              </button>
            ))}
            {annotateActive && <span className="text-[11.5px] text-[var(--text-muted)] truncate">Click anything to annotate</span>}
          </div>
          <div className="flex items-center gap-1.5 shrink-0 ml-auto">
            {canAnnotate && (
              <AnnotateToggle compact enabled={annotateMode} onChange={setAnnotateMode} pinCount={pins.length} />
            )}
            <button type="button" onClick={() => setExpanded(true)} className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer shrink-0">
              <Expand className="h-3.5 w-3.5" /> Expand
            </button>
          </div>
        </div>
        <div ref={inlineRootRef} {...inlineAnnotator.handlers} className={`relative ${canvas && !openui ? "" : "p-4"}`}>
          {renderVisualBlocks(false)}
          {annotateActive && (
            <DomAnnotationOverlay
              rootRef={inlineRootRef}
              hoverBox={inlineAnnotator.hoverBox}
              pins={pins}
              focusedPinId={focusedPinId}
              onFocusPin={setFocusedPinId}
            />
          )}
        </div>
      </div>

      {activePinComposer}

      {annotateActive && !expanded && (
        <AnnotationsTray
          pins={pins}
          focusedPinId={focusedPinId}
          onFocusPin={selectPin}
          onRemovePin={(id) => setPins(pins.filter((p) => p.id !== id))}
          onClearAll={() => setPins([])}
        />
      )}

      {onIterate && ((annotateActive && pins.length > 0) || feedbackSent) && !expanded && (
        <div data-fleet-pin-ui className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 px-3 py-2">
          <span className="text-[12px] text-[var(--text-secondary)]">{feedbackSent ?? `${pins.length} annotation${pins.length === 1 ? "" : "s"} queued for ${targetMateLabel}`}</span>
          {annotateActive && pins.length > 0 && (
            <button type="button" disabled={busy} onClick={() => void runSubmit("iterate")} className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-bg)] px-3 py-1.5 text-[12px] font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] disabled:opacity-50 cursor-pointer">
              <Send className="h-3.5 w-3.5" /> Send {pins.length} annotation{pins.length === 1 ? "" : "s"} to {targetMateLabel}
            </button>
          )}
        </div>
      )}

      {modal}
    </div>
  );
}
