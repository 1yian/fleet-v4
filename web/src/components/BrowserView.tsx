import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { ArrowLeft, ArrowRight, Globe, Keyboard, LoaderCircle, Monitor, Plus, RotateCw, Smartphone, X, ZoomIn, ZoomOut } from "lucide-react";
import type { BrowserCommand, BrowserFrame, BrowserInput, BrowserState } from "../../../src/browser/session.ts";
import { api } from "../api.ts";
import { errorMessage, SidebarOpenButton } from "./ui.tsx";

const iconButton = "fleet-press grid size-9 md:size-8 shrink-0 place-items-center rounded-lg text-[var(--text-secondary)] enabled:cursor-pointer enabled:hover:bg-[var(--bg-hover)] disabled:opacity-45";
const primary = "fleet-press shrink-0 rounded-lg bg-[var(--accent-bg)] px-3 py-2 text-[13px] font-medium leading-5 text-[var(--accent-fg)] enabled:hover:bg-[var(--accent-hover)] enabled:cursor-pointer disabled:opacity-50";
const flags = (e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) => Number(e.altKey) + (e.ctrlKey || e.metaKey ? 2 : 0) + (e.shiftKey ? 8 : 0);
type NativeInput<T = BrowserInput> = T extends unknown ? Omit<T, "surface"> : never;
const point = (canvas: HTMLCanvasElement, e: { clientX: number; clientY: number }) => {
  const box = canvas.getBoundingClientRect();
  return { x: (e.clientX - box.left) * canvas.width / box.width, y: (e.clientY - box.top) * canvas.height / box.height };
};

function useScreencast() {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [state, setState] = useState<BrowserState>(), [displayed, setDisplayed] = useState<string>();
  const [disconnected, setDisconnected] = useState(false), [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const stream = new EventSource("/api/browser/stream");
    let closed = false, decoding = false, surface: string | undefined, latest: BrowserFrame | undefined;
    const draw = async () => {
      if (!latest || decoding || closed) return;
      decoding = true;
      const frame = latest;
      latest = undefined;
      const image = new Image();
      image.src = `data:image/jpeg;base64,${frame.jpeg}`;
      try {
        await image.decode();
        const el = canvas.current;
        if (closed || surface !== frame.surface || !el) return;
        if (el.width !== frame.width) el.width = frame.width;
        if (el.height !== frame.height) el.height = frame.height;
        el.getContext("2d")?.drawImage(image, 0, 0, el.width, el.height);
        setDisplayed(frame.surface);
      } catch { setDisplayed(undefined); }
      finally { decoding = false; if (latest) void draw(); }
    };
    stream.addEventListener("state", (e) => {
      const next = JSON.parse(e.data) as BrowserState;
      if (surface !== next.surface) setDisplayed(undefined);
      surface = next.surface;
      setState(next); setDisconnected(false);
    });
    stream.addEventListener("frame", (e) => { latest = JSON.parse(e.data) as BrowserFrame; void draw(); });
    stream.onerror = () => { latest = surface = undefined; setDisconnected(true); setDisplayed(undefined); };
    return () => { closed = true; stream.close(); };
  }, [attempt]);
  return { canvas, state, displayed, disconnected, retry: () => setAttempt((n) => n + 1) };
}

export default function BrowserView() {
  const { canvas, state, displayed, disconnected, retry } = useScreencast();
  const [error, setError] = useState<string>(), [busy, setBusy] = useState(false);
  const keyboard = useRef<HTMLTextAreaElement>(null), activeTab = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(false), [pan, setPan] = useState({ x: 0, y: 0 });
  const resetZoom = () => { setZoom(false); setPan({ x: 0, y: 0 }); };
  const active = state?.tabs.find((t) => t.id === state.activeTabId), control = state?.controller === "captain";
  const ready = !disconnected && state?.status === "ready", canDrive = ready && control, live = ready && displayed === state.surface;
  const status = control ? "You have control" : state?.handoff ? "Needs you" : ready ? (state.worker ? `Card ${state.worker} driving` : "First Mate driving") : disconnected ? "Reconnecting" : state?.status === "error" ? "Offline" : "Starting";
  const sends = useRef(Promise.resolve()), waiting = useRef<BrowserInput[]>([]);
  const shown = useRef<string>(undefined);
  shown.current = canDrive && live ? displayed : undefined;
  const send = useCallback((input: NativeInput) => {
    const surface = shown.current;
    if (!surface) return;
    const event = { ...input, surface }, last = waiting.current.at(-1);
    const same = last?.surface === surface;
    if (same && last.type === "move" && event.type === "move") { Object.assign(last, event); return; }
    if (same && last.type === "wheel" && event.type === "wheel") {
      last.deltaX = (last.deltaX ?? 0) + (event.deltaX ?? 0); last.deltaY = (last.deltaY ?? 0) + (event.deltaY ?? 0);
      return;
    }
    waiting.current.push(event);
    sends.current = sends.current.then(async () => {
      const input = waiting.current.shift();
      if (input && input.surface === shown.current) await api.browserInput(input);
    }).catch((err) => { waiting.current = []; setError(errorMessage(err)); });
  }, []);
  useEffect(() => {
    if (!canDrive || !live) return;
    const el = canvas.current!;
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      send({ type: "wheel", ...point(el, e), deltaX: e.deltaX, deltaY: e.deltaY, modifiers: flags(e) });
    };
    const reset = () => send({ type: "reset" });
    window.addEventListener("blur", reset);
    el.addEventListener("wheel", wheel, { passive: false });
    return () => { el.removeEventListener("wheel", wheel); window.removeEventListener("blur", reset); waiting.current = []; };
  }, [canvas, live, canDrive, send, displayed]);
  useEffect(() => { resetZoom(); setError(undefined); }, [state?.surface]);
  useEffect(() => { activeTab.current?.scrollIntoView({ block: "nearest", inline: "nearest" }); }, [active?.id, control]);

  const run = async (task: () => Promise<unknown>) => {
    setBusy(true); setError(undefined);
    try { await sends.current; await task(); }
    catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  };
  const command = (cmd: BrowserCommand) => void run(() => api.browserCommand(cmd));
  const touch = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const gesture = useRef<string>(undefined), composing = useRef<string>(undefined);
  const pointer = (e: PointerEvent<HTMLCanvasElement>, type: "move" | "down" | "up") => {
    if (!e.isPrimary || !shown.current) return;
    const el = e.currentTarget, pos = point(el, e);
    if (type === "down") {
      el.setPointerCapture(e.pointerId);
      el.focus({ preventScroll: true });
      gesture.current = shown.current;
    } else if ((type === "up" || e.buttons) && gesture.current !== shown.current) return;
    if (type === "up") gesture.current = undefined;
    if (e.type === "pointercancel") {
      touch.current = null;
      send({ type: "reset" });
      return;
    }
    if (e.pointerType === "touch" || zoom) {
      const last = touch.current, x = e.clientX, y = e.clientY;
      if (type === "down") touch.current = { x, y, moved: false };
      else if (type === "move" && last && Math.hypot(x - last.x, y - last.y) > 3) {
        const box = el.getBoundingClientRect();
        if (zoom) {
          const parent = el.parentElement!.getBoundingClientRect();
          const limit = (value: number, size: number) => Math.sign(value) * Math.min(Math.abs(value), Math.max(0, size / 2));
          setPan(p => ({ x: limit(p.x + x - last.x, box.width - parent.width), y: limit(p.y + y - last.y, box.height - parent.height) }));
        } else send({ type: "wheel", ...pos, deltaX: (last.x - x) * el.width / box.width, deltaY: (last.y - y) * el.height / box.height });
        touch.current = { x, y, moved: true };
      } else if (type === "up") {
        if (last && !last.moved) send({ type: "click", ...pos });
        touch.current = null;
      }
      return;
    }
    send({ type, ...pos, modifiers: flags(e), button: e.button === 2 ? "right" : e.button === 1 ? "middle" : "left" });
  };
  const key = (e: KeyboardEvent) => {
    if (!shown.current || e.nativeEvent.isComposing || e.key === "Unidentified" || e.keyCode === 229) return;
    e.stopPropagation();
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "v") return;
    e.preventDefault();
    if (!["Control", "Meta", "Alt", "Shift"].includes(e.key)) send({ type: "key", key: e.key, modifiers: flags(e) });
  };
  const failed = disconnected || state?.status === "error" || !!state?.displayError;
  const take = () => api.browserControl("take", window.matchMedia("(max-width: 767px)").matches);
  return <section aria-label="Browser" className="flex h-full min-w-0 flex-col bg-[var(--bg-canvas)]">
    <header className="flex min-h-14 shrink-0 items-center gap-2 border-b border-[var(--border-hairline)] px-3 py-2 md:px-5">
      <SidebarOpenButton />
      <h1 className="text-[16px] font-semibold tracking-tight max-[355px]:hidden">Browser</h1>
      <span className={`ml-auto inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-1 text-[11.5px] font-medium ${control ? "bg-[var(--ok-soft)] text-[var(--ok)]" : state?.handoff ? "bg-[var(--warn-soft)] text-[var(--warn)]" : "bg-[var(--bg-elevated)] text-[var(--text-secondary)]"}`}><span className="size-1.5 rounded-full bg-current" />{status}</span>
      <button className={primary} disabled={busy || !state} onClick={() => void run(() => control ? api.browserControl("done") : take())}>{control ? "Done (hand back)" : "Take control"}</button>
    </header>
    {state?.handoff && <div className="max-h-24 shrink-0 overflow-auto bg-[var(--warn-soft)] px-4 py-2 text-[13px] wrap-anywhere text-[var(--warn)]">{state.handoff.note}</div>}
    {ready && !control && <div className="shrink-0 border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)]">
      <div className="flex items-center gap-1 px-2 pt-1.5 md:px-3">
        <div className="flex min-w-0 gap-1 overflow-x-auto [scrollbar-width:none]">
          {state.tabs.map(tab => <div key={tab.id} ref={active === tab ? activeTab : undefined} className={`flex h-9 w-36 shrink-0 items-center gap-2 rounded-lg pl-2.5 pr-1 text-[12.5px] md:w-48 ${active === tab ? "bg-[var(--bg-surface)] shadow-[var(--shadow-card)]" : "text-[var(--text-muted)]"}`}>
            <Globe className="size-3.5 shrink-0 text-[var(--text-muted)]" /><span className="truncate">{tab.url === "about:blank" ? "New tab" : tab.title || tab.url}</span>
          </div>)}
        </div>
        <button disabled className={iconButton} title="New tab"><Plus size={17} /></button>
      </div>
      <div className="flex items-center gap-0.5 px-2 py-2 md:px-3">
        <button disabled className={iconButton} title="Back"><ArrowLeft size={17} /></button>
        <button disabled className={iconButton} title="Forward"><ArrowRight size={17} /></button>
        <button disabled className={iconButton} title="Reload"><RotateCw size={15} /></button>
        <input aria-label="Address" readOnly className="mx-1 h-9 min-w-0 flex-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-[16px] text-[var(--text-secondary)] md:text-[13px]" value={active?.url === "about:blank" ? "" : active?.url ?? ""} placeholder="Enter a URL" />
        <button disabled className={iconButton} title="Phone viewport"><Smartphone size={17} /></button>
      </div>
    </div>}
    {control && <div className="flex shrink-0 items-center justify-end gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-3 py-1">
      {zoom && <span className="mr-auto text-xs text-[var(--text-muted)]">Drag to pan</span>}
      <button disabled={!live} className={`${iconButton} w-auto! border border-[var(--border-hairline)] px-3 text-[13px]`} onClick={() => send({ type: "key", key: "Escape", modifiers: 0 })}>Esc</button>
      <button disabled={!live} title="Show keyboard" className={`${iconButton} md:hidden`} onClick={() => keyboard.current?.focus()}><Keyboard size={18} /></button>
      <button disabled={!live} title={zoom ? "Fit to screen" : "Zoom in"} className={iconButton} onClick={() => zoom ? resetZoom() : setZoom(true)}>{zoom ? <ZoomOut size={18} /> : <ZoomIn size={18} />}</button>
      <button disabled={!live || busy} className={iconButton} title={state.mobile ? "Desktop viewport" : "Phone viewport"} onClick={() => command({ action: "viewport", surface: state.surface, mobile: !state.mobile })}>{state.mobile ? <Monitor size={17} /> : <Smartphone size={17} />}</button>
    </div>}
    {error && <div role="alert" className="flex items-center gap-2 bg-[var(--danger-soft)] px-4 py-1 text-[13px] text-[var(--danger)]">{error}<button onClick={() => setError(undefined)} className={`${iconButton} ml-auto`} title="Dismiss"><X size={15} /></button></div>}
    <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-[var(--bg-inset)] p-2 md:p-4" onKeyDown={key} onPaste={(e) => { if (canDrive && live) { e.preventDefault(); const text = e.clipboardData.getData("text/plain"); if (text) send({ type: "text", text }); } }}>
      <canvas style={zoom ? { transform: `translate(${pan.x}px, ${pan.y}px) scale(2.5)` } : undefined} ref={canvas} aria-label="Live browser" tabIndex={canDrive ? 0 : -1} className={`${live ? "block" : "hidden"} max-h-full max-w-full rounded-md shadow-[var(--shadow-card)] ${canDrive ? "touch-none" : "pointer-events-none"}`} onPointerDown={(e) => pointer(e, "down")} onPointerMove={(e) => pointer(e, "move")} onPointerUp={(e) => pointer(e, "up")} onPointerCancel={(e) => pointer(e, "up")} onContextMenu={(e) => e.preventDefault()} />
      <textarea ref={keyboard} aria-label="Type in browser" tabIndex={-1} disabled={!canDrive} className="pointer-events-none absolute top-0 left-1/2 size-px text-[16px] opacity-0" autoCapitalize="none" autoComplete="off" autoCorrect="off" spellCheck={false} onFocus={(e) => { e.currentTarget.value = " "; }} onCompositionStart={() => { composing.current = shown.current; }} onCompositionEnd={(e) => {
        const started = composing.current;
        composing.current = undefined;
        if (e.data && started === shown.current) send({ type: "text", text: e.data });
        e.currentTarget.value = " ";
      }} onInput={(e) => {
        const native = e.nativeEvent as InputEvent;
        if (native.isComposing) return;
        if (native.inputType === "deleteContentBackward" || native.inputType === "insertLineBreak") {
          send({ type: "key", key: native.inputType === "insertLineBreak" ? "Enter" : "Backspace", modifiers: 0 });
        } else if (native.data) send({ type: "text", text: native.data });
        e.currentTarget.value = " ";
      }} />
      {!live && <div role="status" className="flex max-w-sm flex-col items-center gap-3 text-center text-[13px] text-[var(--text-muted)]">
        {failed ? <><Globe size={24} /><p>{disconnected ? "Connection lost. Reconnecting to Fleet..." : state?.displayError ?? state?.error}</p><button className={primary} onClick={() => state?.displayError ? void run(take) : retry()}>Retry</button>{control && !state?.displayError && <button className="cursor-pointer underline" onClick={() => command({ action: "restart" })}>Restart browser</button>}</> : ready && !active && !control ? <><Globe size={24} />No tabs open</> : <><LoaderCircle size={22} className="animate-spin" />{canDrive ? "Connecting to Chrome..." : ready ? "Connecting to tab..." : "Starting browser..."}</>}
      </div>}
    </div>
  </section>;
}
