import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CheckCircle2, Lock } from "lucide-react";
import { ACTION_STEPS, BuiltinActionType, Renderer, type ActionEvent, type ActionPlan } from "@openuidev/react-lang";
import { ThemeProvider } from "@openuidev/intelligent-ui-library";
import { FleetOpenUiHost, fleetOpenUiLibrary, parseOpenUi } from "../../../src/ui/openIntelligentUi.tsx";
import { runLibraryAction } from "../../../src/ui/actions.ts";
import type { VisualAnnotation } from "../types.ts";
import { AnnotateToggle, AnnotationsTray, useDomAnnotator, usePinComposer, useReview } from "./annotationSurface.tsx";
import { MarkdownProse } from "./MarkdownProse.tsx";
import "katex/dist/katex.min.css";
import "../intelligent-ui-theme.css";

type UiState = Record<string, unknown>;
export type OpenUiReply = { message: string; context?: unknown; uiState: UiState; annotations: VisualAnnotation[] };
const noState: UiState = {};
const reviewLibrary = fleetOpenUiLibrary.extend({ components: { override: [
  "Input", "TextArea", "Select", "SegmentedControl", "Slider", "Checkbox", "RadioGroup", "DatePicker", "Timer", "Button", "IconButton", "Pressable",
].map((name) => {
  const binding = fleetOpenUiLibrary.components[name]!, Control = binding.component;
  return { ...binding, component: (args: Parameters<typeof Control>[0]) => {
    const action = args.props.action as ActionPlan | undefined;
    if (action?.steps?.length && action.steps.every((step) => step.type === ACTION_STEPS.OpenUrl || (step.type === "custom_action" && step.name === "CopyToClipboard"))) return <Control {...args} />;
    if (name === "Pressable") return <Control {...args} props={{ ...args.props, action: undefined }} />;
    return <fieldset disabled className={`contents [&_button]:opacity-50${name === "DatePicker" || name === "Select" ? " pointer-events-none" : ""}`}>
      <Control {...args} />
    </fieldset>;
  } };
}) } });
const pauseOnUnmount = (node: HTMLDivElement | null) => {
  if (node) return () => node.querySelectorAll<HTMLMediaElement>("video, audio").forEach((el) => el.pause());
};
const themeMode = () => document.documentElement.classList.contains("dark") ? "dark" as const : "light" as const;

export function OpenUiSurface({ response, isStreaming, inert, reviewStatus, uiState = noState, onStateChange, onReply, frame, footer, managedState, pins: controlledPins }: {
  response: string; reviewStatus?: "Already answered" | "Read only" | "Loading saved answer..." | "Saved answer unavailable"; isStreaming?: boolean; inert?: boolean; uiState?: UiState; onStateChange?: (patch: UiState) => void;
  onReply?: (reply: OpenUiReply) => Promise<void>;
  frame?: (body: ReactNode, annotate: ReactNode) => ReactNode;
  footer?: (pins: VisualAnnotation[], snapshot: () => UiState) => ReactNode;
  managedState?: boolean;
  pins?: { pins: VisualAnnotation[]; onChange: (pins: VisualAnnotation[]) => void };
}) {
  const [theme, setTheme] = useState(themeMode);
  useEffect(() => {
    const observer = new MutationObserver(() => setTheme(themeMode()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);
  const { stateDeclarations: declared, meta } = useMemo(() => parseOpenUi(response), [response]);
  const frozen = isStreaming || inert;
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
  const review = useReview(controlledPins);
  const { pins, annotateMode, setAnnotateMode } = review;
  const { composer, requestPin, cancelPin } = usePinComposer(review);
  const canAnnotate = Boolean(controlledPins && onReply && !frozen);
  const active = canAnnotate && annotateMode;
  const annotator = useDomAnnotator(review, active, "openui", requestPin);
  const [error, setError] = useState<string>();
  const sending = useRef(false);
  const send = (message: string, context?: unknown, formState?: UiState) => {
    if (!onReply || sending.current) return;
    sending.current = true;
    setError(undefined);
    void onReply({ message, context, uiState: { ...declared, ...latest.current, ...formState }, annotations: pins })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : "Could not send reply."))
      .finally(() => { sending.current = false; });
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
  const parentHost = useContext(FleetOpenUiHost);
  const hostValue = useMemo(() => ({
    ...parentHost,
    card: isStreaming && meta.incomplete ? undefined : parentHost.card,
    markdown: (text: string) => <MarkdownProse text={text} streaming={isStreaming} provisional={frozen} />,
  }), [parentHost, isStreaming, meta.incomplete, frozen]);
  const toggle = canAnnotate && <AnnotateToggle enabled={annotateMode} onChange={(next) => { if (!next) cancelPin(); setAnnotateMode(next); }} />;
  const StatusIcon = reviewStatus === "Already answered" ? CheckCircle2 : Lock;
  const content = <>
    {reviewStatus && <div role="status" className="flex items-center gap-2 rounded-lg bg-[var(--bg-elevated)] px-3 py-2 text-[13px] font-medium text-[var(--text-secondary)]">
      <StatusIcon className="size-4" />{reviewStatus}
    </div>}
    <div {...annotator.bindings} data-fleet-openui inert={frozen || undefined} className="relative min-w-0">
      <div data-theme={theme} ref={pauseOnUnmount}>
        <ThemeProvider mode={theme}>
          <FleetOpenUiHost.Provider value={hostValue}>
            <Renderer key={reviewStatus && initialStateKey} response={response} library={reviewStatus ? reviewLibrary : fleetOpenUiLibrary} isStreaming={isStreaming} initialState={state} onStateUpdate={update} onAction={action} />
          </FleetOpenUiHost.Provider>
        </ThemeProvider>
      </div>
      {active && annotator.overlay}
    </div>
    {active && composer}
    {(active || pins.length > 0) && <AnnotationsTray review={review} />}
    {error && <p role="alert" className="text-sm text-[var(--danger)]">{error}</p>}
    {footer?.(pins, () => ({ ...declared, ...latest.current }))}
  </>;
  return frame ? frame(content, toggle) : <div className="min-w-0 space-y-3">{content}</div>;
}
