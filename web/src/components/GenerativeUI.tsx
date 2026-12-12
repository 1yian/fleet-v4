import { useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
import { createPortal } from "react-dom";
import { Expand, RefreshCw, Send, X } from "lucide-react";
import { Renderer, createParser } from "@openuidev/react-lang";
import type { CanvasAnnotation, CanvasMeta, CardAction } from "../types.ts";
import { fleetOpenUiLibrary, userEdit } from "./openuiLibrary.tsx";
import { AnnotateToggle, AnnotationsTray, useDomAnnotator, usePinComposer, useReview, type PendingPin, type Review } from "./annotationSurface.tsx";

type UiState = Record<string, unknown>;
type StateProps = { uiState: UiState; onStateChange: (patch: UiState) => void };

interface Props {
  openui?: string;
  canvas?: CanvasMeta;
  reply?: string;
  onReplyChange?: (next: string) => void;
  annotatable?: boolean;
  targetMateLabel?: string;
  title?: string;
  onIterate?: (payload: { annotations: CanvasAnnotation[]; reply?: string; uiState: UiState }) => Promise<void>;
}

interface Decision {
  actions: readonly CardAction[];
  onResolve?: (actionId?: string) => Promise<void>;
  locked?: boolean;
  onPinRequest: (pin: PendingPin) => void;
  onAnnotateModeChange: (next: boolean) => void;
}

export function RevisionButtons({ review, modal = false }: { review: Review; modal?: boolean }) {
  const size = modal ? "px-2 text-[11.5px] shrink-0" : "px-1.5 text-[11px]";
  return review.revisions.map(({ version, summary }) => (
    <button key={version} type="button" onClick={() => review.setVersion(version)}
      className={`rounded py-0.5 font-mono cursor-pointer ${size} ${review.activeVersion === version ? "bg-[var(--brand-soft)] text-[var(--brand)] font-semibold" : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"}`}>
      v{version}{modal && summary ? <span className="hidden sm:inline">{` · ${summary.length > 28 ? `${summary.slice(0, 27).trimEnd()}...` : summary}`}</span> : null}
    </button>
  ));
}

const approve: CardAction = { id: "approve", label: "Approve", style: "primary", isDefault: true, declines: false, effect: "approve" };
const decline: CardAction = { id: "decline", label: "Decline", style: "danger", isDefault: false, declines: true, effect: "decline" };
const primary = "border-transparent bg-[var(--accent-bg)] text-[var(--accent-fg)] hover:bg-[var(--accent-hover)]";
const secondary = "border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]";
const danger = "border-[var(--border-strong)] text-[var(--danger)] hover:bg-[var(--danger-soft)]";
const buttonBase = "inline-flex items-center justify-center gap-1.5 rounded-lg border py-2 text-center leading-snug font-medium cursor-pointer";
const modalButton = `${buttonBase} px-3 text-[12.5px] disabled:opacity-40`;

export function DecisionButtons({ actions, busy, count, onAction, todo, modal, showSend = count > 0 }: {
  actions: readonly CardAction[];
  busy: boolean;
  count: number;
  onAction: (id?: string) => Promise<void>;
  todo?: boolean;
  modal?: boolean;
  showSend?: boolean;
}) {
  const options = actions.length || todo ? actions : modal ? [approve] : [approve, decline];
  const base = modal ? modalButton : `fleet-press min-h-[44px] sm:min-h-0 max-w-full ${buttonBase} px-3.5 text-[13.5px] disabled:opacity-50`;
  const send = showSend && (
    <button type="button" disabled={busy} onClick={() => void onAction()} className={`${base} ${modal ? "w-full" : ""} ${primary}`}>
      <Send className="h-3.5 w-3.5 shrink-0" />
      <span>{count ? `Send ${count} annotation${count === 1 ? "" : "s"}` : "Send decision"}</span>
    </button>
  );
  const buttons = options.map((action) => {
    const isPrimary = !count && (action.isDefault || action.style === "primary");
    const tone = isPrimary ? primary : action.style === "danger" || action.declines ? danger : secondary;
    return (
      <button key={`${action.id}:${isPrimary ? "primary" : "secondary"}`} type="button" disabled={busy}
        onClick={() => void onAction(action.id)} className={`${base} ${modal ? "flex-auto min-w-0 max-w-full" : ""} [overflow-wrap:anywhere] ${tone}`}>
        <span className="min-w-0">{action.label}</span>
        {count > 0 && <span className={`shrink-0 whitespace-nowrap rounded-full bg-[var(--brand-soft)] px-1.5 py-0.5 leading-none font-semibold text-[var(--brand)] tabular-nums ${modal ? "text-[10.5px]" : "text-[11px]"}`}>+{count}</span>}
      </button>
    );
  });
  return <>{send}{modal ? <div className="flex flex-wrap items-stretch gap-2">{buttons}</div> : buttons}</>;
}

const currentTheme = () => (typeof document !== "undefined" && document.documentElement.classList.contains("dark") ? "dark" : "light");

function CanvasIframe(props: StateProps & {
  canvas: CanvasMeta; version: number; channel: string; annotateEnabled: boolean;
  pins: Array<CanvasAnnotation & { num: number }>;
  expanded: boolean; inactive: boolean;
  revealPinRef: Ref<(selector: string) => void>;
  onPinRequest: (pin: PendingPin) => void;
  onPinFocus: (id: string) => void;
}) {
  const { canvas, version, channel, annotateEnabled, pins, expanded, inactive, revealPinRef } = props;
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState<number | null>(260);
  const sizing = useRef<{ pending?: { height: number; from: string; width: number }; rejected?: string }>({});
  const [ready, setReady] = useState(false);
  const [initialTheme] = useState(currentTheme);
  const mode = expanded ? "expanded" : "inline";
  const src = `/api/canvas/${encodeURIComponent(canvas.scopeId)}/${version}?theme=${initialTheme}&mode=${mode}&channel=${encodeURIComponent(channel)}&mediaGate=1`;
  const latestRef = useRef(props);
  latestRef.current = props;

  const post = (msg: Record<string, unknown>) => { iframeRef.current?.contentWindow?.postMessage({ ...msg, channel }, "*"); };
  useImperativeHandle(revealPinRef, () => (selector: string) => post({ type: "fleet:scroll-pin", selector }), [channel]);

  useLayoutEffect(() => {
    const onMsg = (ev: MessageEvent) => {
      const d = ev.data as Record<string, unknown> | undefined;
      if (!d || d.channel !== channel || ev.source !== iframeRef.current?.contentWindow) return;
      const latest = latestRef.current;
      if (d.type === "fleet:media-startup") post({ type: "fleet:media-startup", inactive: latest.inactive });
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
        post({ type: "fleet:media-inactive", inactive: latest.inactive });
        post({ type: "fleet:theme", theme: currentTheme() });
        post({ type: "fleet:init-state", state: latest.uiState });
        post({ type: "fleet:annotate-mode", enabled: latest.annotateEnabled });
        post({ type: "fleet:pins", pins: latest.pins });
      }
      if (d.type === "fleet:state" && d.patch && typeof d.patch === "object") latest.onStateChange(d.patch as UiState);
      if (!latest.annotateEnabled) return;
      if (d.type === "fleet:pin-request") {
        const rect = iframeRef.current?.getBoundingClientRect();
        const anchor = rect && typeof d.clientX === "number" && typeof d.clientY === "number"
          ? { x: rect.left + d.clientX, y: rect.top + d.clientY }
          : rect ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } : undefined;
        latest.onPinRequest({
          source: "canvas",
          version,
          targetLabel: String(d.targetLabel || "Canvas"),
          selector: typeof d.selector === "string" ? d.selector : undefined,
          quote: typeof d.quote === "string" ? d.quote : undefined,
          anchor,
        });
      }
      if (d.type === "fleet:pin-focus" && typeof d.id === "string") latest.onPinFocus(d.id);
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

export function GenerativeUI({ uiState = {}, onStateChange, ...props }: Props & Partial<StateProps>) {
  const review = useReview(props.canvas);
  const [localState, setLocalState] = useState(uiState);
  const mergedState = useMemo(() => ({ ...uiState, ...localState }), [uiState, localState]);
  const patchState = (patch: UiState) => {
    setLocalState((prev) => ({ ...prev, ...patch }));
    onStateChange?.(patch);
  };
  return <Visuals {...props} review={review} uiState={mergedState} onStateChange={patchState} />;
}

export function Visuals({
  openui, canvas, uiState, onStateChange, annotatable = true, hidden = false, reply, onReplyChange,
  targetMateLabel = "First Mate", title, onIterate, decision, review,
}: Omit<Props, "onIterate"> & StateProps & { review: Review; hidden?: boolean } & (
  | { decision: Decision; onIterate?: undefined }
  | { decision?: undefined; onIterate?: Props["onIterate"] }
)) {
  const baseChannel = useId();
  const { pins, setPins, setFocusedPinId, inlineRevealPin, modalRevealPin, annotateMode, expanded, setExpanded, activeVersion } = review;
  const { composer, requestPin, cancelPin } = usePinComposer(review);
  const [localReply, setLocalReply] = useState("");
  const generalReply = reply ?? localReply;
  const setGeneralReply = (next: string) => { if (onReplyChange) onReplyChange(next); else setLocalReply(next); };
  const [busy, setBusy] = useState(false);
  const [feedbackSent, setFeedbackSent] = useState<string | null>(null);
  const inlineVisualsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (expanded || hidden) inlineVisualsRef.current?.querySelectorAll<HTMLMediaElement>("video, audio").forEach((media) => media.pause());
  }, [expanded, hidden]);

  const declaredState = useMemo(() => openui ? createParser(fleetOpenUiLibrary.toJSONSchema()).parse(openui).stateDeclarations ?? {} : {}, [openui]);
  const shownState = useRef({ ...declaredState, ...uiState });
  shownState.current = { ...declaredState, ...uiState };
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
    if (busy || decision?.locked || (actionId === undefined && !hasFeedback)) return;
    setBusy(true);
    setFeedbackSent(null);
    try {
      if (onResolve) { await onResolve(actionId); return; }
      if (onIterate) await onIterate({ annotations: pins, reply: generalReply.trim() || undefined, uiState });
      setPins([]);
      setGeneralReply("");
      setFeedbackSent(`Sent feedback to ${targetMateLabel}.`);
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
              initialState={uiState}
              onStateUpdate={(nextState) => {
                if (!userEdit.active) return;
                const edited = Object.fromEntries(Object.entries(nextState).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(shownState.current[key])));
                if (!Object.keys(edited).length) return;
                shownState.current = { ...shownState.current, ...edited };
                onStateChange(edited);
              }}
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
              uiState={uiState}
              expanded={fullscreen}
              inactive={inactive}
              onPinRequest={handlePinRequest}
              onPinFocus={setFocusedPinId}
              revealPinRef={fullscreen ? modalRevealPin : inlineRevealPin}
              onStateChange={(patch) => { if (activeVersion === canvas.version) onStateChange(patch); }}
            />
          </div>
        )}
      </div>
    );
  };

  const hasInteractiveState = Object.keys(uiState).length > 0;
  const showAnnotationDetails = annotateActive || pins.length > 0;

  const modal = expanded && !hidden && typeof document !== "undefined" && createPortal(
    <div role="dialog" aria-modal="true" aria-label={title ? `Canvas: ${title}` : "Fleet Interactive Canvas"} className="fixed inset-0 z-50 flex flex-col bg-[var(--bg-chrome)]">
      <header className="shrink-0 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 sm:px-5 py-2.5 min-h-14 border-b border-[var(--border-hairline)] bg-[var(--bg-sidebar)]">
        <div className="flex items-center gap-2.5 min-w-0 flex-1 basis-[180px]">
          <h2 className="text-[14.5px] font-semibold text-[var(--text-primary)] truncate">{title || "Review Canvas"}</h2>
          {review.revisions.length > 0 && (
            <div className="inline-flex items-center gap-1 overflow-x-auto"><RevisionButtons review={review} modal /></div>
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
                    <pre className="text-[11px] font-mono text-[var(--text-secondary)] whitespace-pre-wrap break-all">{JSON.stringify(uiState, null, 2)}</pre>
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
                  {decision && onResolve && (
                    <DecisionButtons modal actions={decision.actions} busy={busy || !!decision.locked} count={pins.length} showSend={hasFeedback} onAction={submit} />
                  )}
                  {onIterate && (
                    <button type="button" disabled={busy || !hasFeedback} onClick={() => void submit()} className={`${modalButton} w-full ${secondary}`}>
                      <RefreshCw className="h-3.5 w-3.5 shrink-0" /> <span>Send to {targetMateLabel}</span>
                    </button>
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
            <RevisionButtons review={review} />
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
