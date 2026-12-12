import { useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
import { createPortal } from "react-dom";
import { Expand, RefreshCw, Send, X } from "lucide-react";
import { Renderer } from "@openuidev/react-lang";
import type { CanvasAnnotation, CanvasMeta, CardAction } from "../types.ts";
import { fleetOpenUiLibrary } from "./openuiLibrary.tsx";
import { AnnotateToggle, AnnotationsTray, useDomAnnotator, usePinComposer, useReview, type PendingPin, type Review } from "./annotationSurface.tsx";

export type Feedback = { annotations: CanvasAnnotation[]; reply?: string; uiState: Record<string, unknown> };

interface Props {
  openui?: string;
  canvas?: CanvasMeta;
  uiState?: Record<string, unknown>;
  onStateChange?: (patch: Record<string, unknown>) => void;
  annotatable?: boolean;
  targetMateLabel?: string;
  title?: string;
  onIterate?: (payload: Feedback) => Promise<void>;
}

interface Decision {
  actions: readonly CardAction[];
  onResolve?: (actionId: string | undefined, payload: Feedback) => Promise<void>;
  onPinRequest: (pin: PendingPin) => void;
  onAnnotateModeChange: (next: boolean) => void;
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
  const src = `/api/canvas/${encodeURIComponent(canvas.scopeId)}/${version}?theme=${initialTheme}&mode=${mode}&channel=${encodeURIComponent(channel)}&mediaGate=1`;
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
        post({ type: "fleet:media-inactive", inactive: latestRef.current.inactive });
        post({ type: "fleet:theme", theme: currentTheme() });
        post({ type: "fleet:init-state", state: latestRef.current.uiState });
        post({ type: "fleet:annotate-mode", enabled: latestRef.current.annotateEnabled });
        post({ type: "fleet:pins", pins: latestRef.current.pins });
      }
      if (d.type === "fleet:state" && d.patch && typeof d.patch === "object") latestRef.current.onStatePatch(d.patch as Record<string, unknown>);
      if (!latestRef.current.annotateEnabled) return;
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

export function GenerativeUI(props: Props) {
  const review = useReview(props.canvas);
  return <Visuals {...props} review={review} />;
}

export function Visuals({
  openui, canvas, uiState = {}, onStateChange, annotatable = true, hidden = false,
  targetMateLabel = "First Mate", title, onIterate, decision, review,
}: Props & { review: Review; decision?: Decision; hidden?: boolean }) {
  const baseChannel = useId();
  const { pins, setPins, setFocusedPinId, inlineRevealPin, modalRevealPin, annotateMode, expanded, setExpanded, activeVersion, setVersion } = review;
  const { composer, requestPin, cancelPin } = usePinComposer(review);
  const [localState, setLocalState] = useState(uiState);
  const [generalReply, setGeneralReply] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedbackSent, setFeedbackSent] = useState<string | null>(null);
  const inlineVisualsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (expanded || hidden) inlineVisualsRef.current?.querySelectorAll<HTMLMediaElement>("video, audio").forEach((media) => media.pause());
  }, [expanded, hidden]);

  const mergedState = useMemo(() => ({ ...uiState, ...localState }), [uiState, localState]);
  const handleStatePatch = (patch: Record<string, unknown>) => {
    setLocalState((prev) => ({ ...prev, ...patch }));
    onStateChange?.(patch);
  };

  const revisions = canvas?.revisions ?? [];
  const onResolve = decision?.onResolve;
  const canSendFeedback = Boolean(onResolve || onIterate);
  const canAnnotate = annotatable && canSendFeedback;
  const annotateActive = canAnnotate && annotateMode;
  const toggle = canAnnotate && <AnnotateToggle enabled={annotateMode} onChange={decision?.onAnnotateModeChange ?? review.setAnnotateMode} />;
  useLayoutEffect(() => { if (!annotateActive) cancelPin(); }, [annotateActive]);
  const numberedCanvasPins = useMemo(
    () => pins.map((p, i) => ({ ...p, num: i + 1 })).filter((p) => p.source === "canvas"),
    [pins],
  );
  const handlePinRequest = !expanded && decision ? decision.onPinRequest : requestPin;
  const inlineAnnotator = useDomAnnotator(review, annotateActive && !decision && !expanded, "openui", handlePinRequest);
  const modalAnnotator = useDomAnnotator(review, annotateActive && expanded && !hidden, "openui", handlePinRequest);

  const hasFeedback = pins.length > 0 || !!generalReply.trim();
  const submit = async (actionId?: string) => {
    if (busy || (actionId === undefined && !hasFeedback)) return;
    setBusy(true);
    setFeedbackSent(null);
    try {
      const payload = { annotations: pins, reply: generalReply.trim() || undefined, uiState: mergedState };
      if (onResolve) await onResolve(actionId, payload);
      else if (onIterate) await onIterate(payload);
      setPins([]);
      setGeneralReply("");
      if (onResolve) setExpanded(false);
      else setFeedbackSent(`Sent feedback to ${targetMateLabel}.`);
    } finally { setBusy(false); }
  };

  if (!openui && !canvas) return null;

  const renderVisualBlocks = (fullscreen: boolean) => {
    const inactive = (expanded || hidden) && !fullscreen;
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
              onStateUpdate={handleStatePatch}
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
              onPinRequest={handlePinRequest}
              onPinFocus={setFocusedPinId}
              revealPinRef={fullscreen ? modalRevealPin : inlineRevealPin}
              onStatePatch={handleStatePatch}
            />
          </div>
        )}
      </div>
    );
  };

  const actions = decision?.actions;
  const modalActions = actions?.length
    ? actions
    : [{ id: "approve", label: "Approve", style: "primary" as const, isDefault: true, declines: false, effect: "approve" as const }];

  const hasInteractiveState = Object.keys(mergedState).length > 0;
  const showAnnotationDetails = annotateActive || pins.length > 0;

  const modal = expanded && !hidden && typeof document !== "undefined" && createPortal(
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
          {toggle}
          <button type="button" onClick={() => setExpanded(false)} className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] px-2.5 py-1.5 text-[12.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer">
            <X className="h-4 w-4" /> Close
          </button>
        </div>
      </header>

      <div className="flex-1 min-h-0 flex flex-col lg:flex-row">
        <div {...modalAnnotator.bindings} className="relative flex-1 min-w-0 min-h-0 overflow-auto p-3 sm:p-5 bg-[var(--bg-canvas)]">
          {renderVisualBlocks(true)}
          {annotateActive && modalAnnotator.overlay}
        </div>
        {(showAnnotationDetails || hasInteractiveState || canSendFeedback) && (
          <aside className="w-full lg:w-[380px] shrink-0 max-h-[42vh] lg:max-h-none overflow-y-auto border-t lg:border-t-0 lg:border-l border-[var(--border-hairline)] bg-[var(--bg-sidebar)] flex flex-col min-h-0">
            {(showAnnotationDetails || canSendFeedback) && (
              <div className="shrink-0 px-4 py-3 border-b border-[var(--border-hairline)] flex items-center justify-between">
                <span className="text-[12.5px] font-semibold text-[var(--text-primary)]">{showAnnotationDetails ? `Annotations (${pins.length})` : "Feedback"}</span>
                <span className="rounded-full bg-[var(--brand-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--brand)]">To {targetMateLabel}</span>
              </div>
            )}
            {(showAnnotationDetails || hasInteractiveState) && (
              <div className="flex-1 p-4 space-y-3">
                {annotateActive && pins.length === 0 && (
                  <p className="text-[12.5px] text-[var(--text-muted)] leading-relaxed">
                    Click any screenshot, block, row, or diagram element - or highlight text - to stack annotations and send them together to {targetMateLabel}.
                  </p>
                )}
                <AnnotationsTray review={review} />
                {hasInteractiveState && (
                  <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
                    <div className="text-[11px] font-medium text-[var(--text-muted)] mb-1">Interactive state</div>
                    <pre className="text-[11px] font-mono text-[var(--text-secondary)] whitespace-pre-wrap break-all">{JSON.stringify(mergedState, null, 2)}</pre>
                  </div>
                )}
              </div>
            )}
            {canSendFeedback && (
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
                  {onResolve && hasFeedback && (
                    <button type="button" disabled={busy} onClick={() => void submit()} className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg border border-transparent bg-[var(--accent-bg)] px-3 py-2 text-center text-[12.5px] leading-snug font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] disabled:opacity-40 cursor-pointer">
                      <Send className="h-3.5 w-3.5 shrink-0" /> <span>{pins.length > 0 ? `Send ${pins.length} annotation${pins.length === 1 ? "" : "s"}` : "Send decision"}</span>
                    </button>
                  )}
                  {onIterate && (
                    <button type="button" disabled={busy || !hasFeedback} onClick={() => void submit()} className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-center text-[12.5px] leading-snug font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-40 cursor-pointer">
                      <RefreshCw className="h-3.5 w-3.5 shrink-0" /> <span>Send to {targetMateLabel}</span>
                    </button>
                  )}
                  {onResolve && (
                    <div className="flex flex-wrap items-stretch gap-2">
                      {modalActions.map((act) => {
                        const isPrimary = pins.length === 0 && (act.isDefault || act.style === "primary");
                        return (
                          <button
                            key={`${act.id}:${isPrimary ? "primary" : "secondary"}`}
                            type="button"
                            disabled={busy}
                            onClick={() => void submit(act.id)}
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
            )}
          </aside>
        )}
      </div>
    </div>,
    document.body,
  );

  if (decision) return <>{renderVisualBlocks(false)}{modal}{annotateActive && composer}</>;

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
            {toggle}
            <button type="button" onClick={() => setExpanded(true)} className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer shrink-0">
              <Expand className="h-3.5 w-3.5" /> Expand
            </button>
          </div>
        </div>
        <div {...inlineAnnotator.bindings} className={`relative ${canvas && !openui ? "" : "p-4"}`}>
          {renderVisualBlocks(false)}
          {annotateActive && inlineAnnotator.overlay}
        </div>
      </div>

      {annotateActive && composer}

      {canAnnotate && !expanded && (
        <AnnotationsTray review={review} />
      )}

      {onIterate && (pins.length > 0 || feedbackSent) && !expanded && (
        <div data-fleet-pin-ui className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 px-3 py-2">
          <span className="text-[12px] text-[var(--text-secondary)]">{feedbackSent ?? `${pins.length} annotation${pins.length === 1 ? "" : "s"} queued for ${targetMateLabel}`}</span>
          {pins.length > 0 && (
            <button type="button" disabled={busy} onClick={() => void submit()} className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-bg)] px-3 py-1.5 text-[12px] font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] disabled:opacity-50 cursor-pointer">
              <Send className="h-3.5 w-3.5" /> Send {pins.length} annotation{pins.length === 1 ? "" : "s"} to {targetMateLabel}
            </button>
          )}
        </div>
      )}

      {modal}
    </div>
  );
}
