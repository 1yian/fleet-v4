import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Expand, X } from "lucide-react";
import { BuiltinActionType, Renderer, type ActionEvent } from "@openuidev/react-lang";
import { ThemeProvider } from "@openuidev/intelligent-ui-library";
import { fleetOpenUiLibrary, parseOpenUi } from "../../../src/ui/openIntelligentUi.tsx";
import { runLibraryAction } from "../../../src/ui/actions.ts";
import type { VisualAnnotation } from "../types.ts";
import { AnnotateToggle, AnnotationsTray, useDomAnnotator, usePinComposer, useReview } from "./annotationSurface.tsx";
import "katex/dist/katex.min.css";
import "../intelligent-ui-theme.css";

type UiState = Record<string, unknown>;
export type OpenUiReply = { message: string; context?: unknown; uiState: UiState; annotations: VisualAnnotation[] };
const noState: UiState = {};
const themeMode = () => document.documentElement.classList.contains("dark") ? "dark" as const : "light" as const;
const iconButton = "fleet-press inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]";

export function OpenUiSurface({ response, isStreaming, inert, uiState = noState, onStateChange, onReply, title, toolbar = false, hidden, footer, expansion, managedState, pins: controlledPins }: {
  response: string; isStreaming?: boolean; inert?: boolean; uiState?: UiState; onStateChange?: (patch: UiState) => void;
  onReply?: (reply: OpenUiReply) => Promise<void>; title?: string; toolbar?: boolean | "visual"; hidden?: boolean;
  footer?: (pins: VisualAnnotation[], snapshot: () => UiState) => ReactNode;
  expansion?: { expanded: boolean; setExpanded: (expanded: boolean) => void };
  managedState?: boolean;
  pins?: { pins: VisualAnnotation[]; onChange: (pins: VisualAnnotation[]) => void };
}) {
  const [theme, setTheme] = useState(themeMode);
  useEffect(() => {
    const observer = new MutationObserver(() => setTheme(themeMode()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);
  const { root, rootExpression, stateDeclarations: declared } = useMemo(() => parseOpenUi(response), [response]);
  const children = root?.props.children;
  const plain = root?.typeName === "Markdown" || (Array.isArray(children) && children.length === 1 && children[0]?.typeName === "Markdown");
  const frozen = isStreaming || inert;
  const hasTools = toolbar === true || (toolbar === "visual" && !!(root ?? rootExpression) && !plain);
  const showTools = !frozen && hasTools;
  const [edits, setEdits] = useState<UiState>(noState);
  const state = { ...uiState, ...edits };
  const latest = useRef<UiState>(state);
  latest.current = state;
  const initialStateKey = JSON.stringify([declared, state]);
  const initialized = useRef<string | undefined>(undefined);
  useEffect(() => { initialized.current = initialStateKey; }, [initialStateKey]);
  const update = (next: UiState) => {
    if (initialized.current !== initialStateKey) return;
    const current = { ...declared, ...latest.current };
    const patch = Object.fromEntries(Object.entries(next).filter(([key, value]) => JSON.stringify(current[key]) !== JSON.stringify(value)));
    if (!Object.keys(patch).length) return;
    latest.current = { ...latest.current, ...patch };
    if (!managedState) setEdits((prev) => ({ ...prev, ...patch }));
    onStateChange?.(patch);
  };
  const [localExpanded, setLocalExpanded] = useState(false);
  const { expanded, setExpanded } = expansion ?? { expanded: localExpanded, setExpanded: setLocalExpanded };
  const review = useReview(controlledPins);
  const mediaSurface = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const media = mediaSurface.current?.querySelectorAll<HTMLMediaElement>("video, audio");
    const pause = () => media?.forEach((el) => el.pause());
    if (hidden) pause();
    return pause;
  }, [hidden, expanded]);
  const { pins, setPins, annotateMode, setAnnotateMode } = review;
  const { composer, requestPin, cancelPin } = usePinComposer(review);
  const canAnnotate = showTools && Boolean(onReply);
  const active = canAnnotate && annotateMode && !hidden;
  const annotator = useDomAnnotator(review, active, "openui", requestPin);
  const [error, setError] = useState<string>();
  const sending = useRef(false);
  const [busy, setBusy] = useState(false);
  const clearSubmitted = (sent: VisualAnnotation[]) => { if (!controlledPins) setPins((current) => current.filter((pin) => !sent.some((submitted) => submitted.id === pin.id))); };
  useEffect(() => {
    if (!expanded || hidden || composer) return;
    const close = (event: KeyboardEvent) => { if (event.key === "Escape") setExpanded(false); };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [expanded, hidden, composer, setExpanded]);
  const send = (message: string, context?: unknown, formState?: UiState) => {
    if (!onReply || sending.current) return;
    sending.current = true;
    setBusy(true);
    setError(undefined);
    const sent = pins;
    void onReply({ message, context, uiState: { ...declared, ...latest.current, ...formState }, annotations: sent })
      .then(() => clearSubmitted(sent), (err: unknown) => setError(err instanceof Error ? err.message : "Could not send reply."))
      .finally(() => { sending.current = false; setBusy(false); });
  };
  const action = (event: ActionEvent) => {
    const custom = runLibraryAction(event);
    if (custom) { void custom.then((ok) => setError(ok ? undefined : "Could not copy to clipboard."), () => setError("Could not copy to clipboard.")); return; }
    if (event.type === BuiltinActionType.OpenUrl) {
      const url = (event.params as { url?: unknown }).url;
      if (url === "#browser") window.location.hash = "browser";
      else if (typeof url === "string" && /^https?:\/\//iu.test(url) && URL.canParse(url)) window.open(url, "_blank", "noopener,noreferrer");
      return;
    }
    if (event.type === BuiltinActionType.ContinueConversation) send(event.humanFriendlyMessage, (event.params as { context?: unknown }).context, event.formState);
  };
  const toggle = canAnnotate && <AnnotateToggle enabled={annotateMode} onChange={(next) => { if (!next) cancelPin(); setAnnotateMode(next); }} />;
  const content = <>
    <div {...annotator.bindings} data-fleet-openui inert={frozen || undefined} className="relative min-w-0">
      <div data-theme={theme} ref={mediaSurface}>
        <ThemeProvider mode={theme}>
          <Renderer response={response} library={fleetOpenUiLibrary} isStreaming={isStreaming} initialState={state} onStateUpdate={update} onAction={action} />
        </ThemeProvider>
      </div>
      {active && annotator.overlay}
    </div>
    {active && composer}
    {(active || pins.length > 0) && <AnnotationsTray review={review} />}
    {error && <p role="alert" className="text-sm text-[var(--danger)]">{error}</p>}
    {footer ? footer(pins, () => ({ ...declared, ...latest.current })) : canAnnotate && pins.length > 0 && <button type="button" disabled={busy} className={iconButton} onClick={() => send("")}>Send annotations</button>}
  </>;
  if (expanded && !hidden && !frozen) return createPortal(
    <div role="dialog" aria-modal="true" aria-label={title ?? "Expanded OpenUI"} className="fixed inset-0 z-50 flex flex-col bg-[var(--bg-canvas)]">
      <header className="flex items-center gap-2 border-b border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-3">
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">{title ?? "Expanded view"}</h2>{toggle}
        <button type="button" onClick={() => setExpanded(false)} className={iconButton}><X className="size-4" /> Close</button>
      </header>
      <div className="mx-auto w-full max-w-5xl flex-1 space-y-3 overflow-auto p-4 sm:p-6">{content}</div>
    </div>, document.body,
  );
  return <div className="min-w-0 space-y-3">
    {hasTools && <div inert={frozen || undefined} className={`flex flex-wrap justify-end gap-1 ${frozen ? "invisible" : ""}`}>{toggle}<button type="button" className={iconButton} onClick={() => setExpanded(true)}><Expand className="size-4" /> Expand</button></div>}
    {content}
  </div>;
}
