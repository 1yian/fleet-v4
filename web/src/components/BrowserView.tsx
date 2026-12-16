import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { ArrowLeft, ArrowRight, Globe, Keyboard, LoaderCircle, Monitor, Plus, RotateCw, Smartphone, X } from "lucide-react";
import type { BrowserCommand, BrowserFrame, BrowserInput, BrowserState } from "../../../src/browser/session.ts";
import { api } from "../api.ts";
import { errorMessage, SidebarOpenButton } from "./ui.tsx";

const iconButton = "fleet-press grid size-9 md:size-8 shrink-0 place-items-center rounded-lg text-[var(--text-secondary)] enabled:cursor-pointer enabled:hover:bg-[var(--bg-hover)] disabled:opacity-45";
const primary = "fleet-press shrink-0 rounded-lg bg-[var(--accent-bg)] px-3 py-2 text-[13px] font-medium leading-5 text-[var(--accent-fg)] enabled:hover:bg-[var(--accent-hover)] enabled:cursor-pointer disabled:opacity-50";
const flags = (e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) => Number(e.altKey) + (e.ctrlKey || e.metaKey ? 2 : 0) + (e.shiftKey ? 8 : 0);
type Untabbed<T> = T extends unknown ? Omit<T, "tab" | "mobile"> : never;
const viewKey = (tab: string | undefined, mobile: boolean) => `${tab}:${mobile}`;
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
    let closed = false, decoding = false, active: string | undefined, view = "", latest: { frame: BrowserFrame; view: string } | undefined;
    const draw = async () => {
      if (!latest || decoding || closed) return;
      decoding = true;
      const { frame, view: seen } = latest;
      latest = undefined;
      const image = new Image();
      image.src = `data:image/jpeg;base64,${frame.jpeg}`;
      try {
        await image.decode();
        const el = canvas.current;
        if (closed || active !== frame.id || view !== seen || !el) return;
        if (el.width !== frame.width) el.width = frame.width;
        if (el.height !== frame.height) el.height = frame.height;
        el.getContext("2d")?.drawImage(image, 0, 0, el.width, el.height);
        setDisplayed(seen);
      } catch { setDisplayed(undefined); }
      finally { decoding = false; if (latest) void draw(); }
    };
    stream.addEventListener("state", (e) => {
      const next = JSON.parse(e.data) as BrowserState;
      const nextView = viewKey(next.activeTabId, next.mobile);
      if (view !== nextView) setDisplayed(undefined);
      active = next.activeTabId; view = nextView;
      setState(next); setDisconnected(false);
    });
    stream.addEventListener("frame", (e) => { latest = { frame: JSON.parse(e.data) as BrowserFrame, view }; void draw(); });
    stream.onerror = () => { setDisconnected(true); setDisplayed(undefined); };
    return () => { closed = true; stream.close(); };
  }, [attempt]);
  return { canvas, state, displayed, disconnected, retry: () => setAttempt((n) => n + 1) };
}

export default function BrowserView() {
  const { canvas, state, displayed, disconnected, retry } = useScreencast();
  const [draft, setDraft] = useState<string>(), [error, setError] = useState<string>(), [busy, setBusy] = useState(false);
  const keyboard = useRef<HTMLTextAreaElement>(null), activeTab = useRef<HTMLDivElement>(null);
  const active = state?.tabs.find((t) => t.id === state.activeTabId), control = state?.controller === "captain";
  const ready = !disconnected && state?.status === "ready", canDrive = ready && control, live = ready && !!active && displayed === viewKey(active.id, state.mobile);
  const status = control ? "You have control" : state?.handoff ? "Needs you" : ready ? "First Mate driving" : disconnected ? "Reconnecting" : state?.status === "error" ? "Offline" : "Starting";
  const sends = useRef(Promise.resolve()), waiting = useRef<BrowserInput[]>([]);
  const shown = useRef<{ tab: string; mobile: boolean; key: string }>(undefined);
  shown.current = live ? { tab: active.id, mobile: state.mobile, key: viewKey(active.id, state.mobile) } : undefined;
  const send = useCallback((input: Untabbed<BrowserInput>) => {
    const view = shown.current;
    if (!view) return;
    const event = { ...input, tab: view.tab, mobile: view.mobile } as BrowserInput, last = waiting.current.at(-1);
    const same = last?.tab === view.tab && last.mobile === view.mobile;
    if (same && last.type === "move" && event.type === "move") { Object.assign(last, event); return; }
    if (same && last.type === "wheel" && event.type === "wheel") {
      last.deltaX = (last.deltaX ?? 0) + (event.deltaX ?? 0); last.deltaY = (last.deltaY ?? 0) + (event.deltaY ?? 0);
      return;
    }
    waiting.current.push(event);
    sends.current = sends.current.then(async () => {
      const input = waiting.current.shift();
      if (input) await api.browserInput(input);
    }).catch((err) => { waiting.current = []; setError(errorMessage(err)); });
  }, []);
  useEffect(() => {
    if (!canDrive || !live) return;
    const el = canvas.current!;
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      send({ type: "wheel", ...point(el, e), deltaX: e.deltaX, deltaY: e.deltaY, modifiers: flags(e) });
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => { el.removeEventListener("wheel", wheel); waiting.current = []; };
  }, [canvas, live, canDrive, send]);
  useEffect(() => { activeTab.current?.scrollIntoView({ block: "nearest", inline: "nearest" }); setDraft(undefined); }, [active?.id, control]);

  const run = async (task: () => Promise<unknown>) => {
    setBusy(true); setError(undefined);
    try { await sends.current; await task(); }
    catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  };
  const command = (cmd: BrowserCommand) => void run(() => api.browserCommand(cmd));
  const nav = canDrive && !!active;
  const touch = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const click = useRef({ x: 0, y: 0, ts: 0, count: 0, key: "" });
  const gesture = useRef<string>(undefined), composing = useRef<string>(undefined);
  const pointer = (e: PointerEvent<HTMLCanvasElement>, type: "move" | "down" | "up") => {
    if (!e.isPrimary) return;
    const key = shown.current?.key;
    if (type !== "down" && gesture.current && gesture.current !== key) { gesture.current = undefined; touch.current = null; }
    if (!canDrive || !live || !key) return;
    const el = e.currentTarget, pos = point(el, e), { x, y } = pos;
    if (type === "down") {
      el.setPointerCapture(e.pointerId);
      el.focus({ preventScroll: true });
      gesture.current = key;
      const last = click.current;
      click.current = { x, y, ts: e.timeStamp, key, count: last.key === key && e.timeStamp - last.ts < 450 && Math.hypot(last.x - x, last.y - y) < 6 ? last.count + 1 : 1 };
    } else if (e.pointerType !== "touch" && (type === "up" || e.buttons) && gesture.current !== key) return;
    if (type === "up") gesture.current = undefined;
    if (e.pointerType === "touch") {
      const last = touch.current;
      if (type === "down") touch.current = { x, y, moved: false };
      else if (type === "move" && last && Math.hypot(x - last.x, y - last.y) > 3) {
        send({ type: "wheel", x, y, deltaX: last.x - x, deltaY: last.y - y });
        touch.current = { x, y, moved: true };
      } else if (type === "up") {
        if (last && !last.moved && e.type !== "pointercancel") send({ type: "click", x, y, clickCount: click.current.count });
        touch.current = null;
      }
      return;
    }
    const button = e.button === 2 ? "right" : e.button === 1 ? "middle" : type === "move" && !e.buttons ? "none" : "left";
    send({ type, x, y, button, buttons: e.buttons, clickCount: type === "move" ? 0 : click.current.count, modifiers: flags(e) });
  };
  const key = (e: KeyboardEvent, up: boolean) => {
    if (!canDrive || !live || e.nativeEvent.isComposing || e.key === "Unidentified" || e.keyCode === 229) return;
    e.stopPropagation();
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "v") return;
    e.preventDefault();
    const text = !up && !e.ctrlKey && !e.metaKey && !e.altKey ? e.key === "Enter" ? "\r" : e.key.length === 1 ? e.key : undefined : undefined;
    send({ type: up ? "keyUp" : text ? "keyDown" : "rawKeyDown", key: e.key, code: e.code, text, windowsVirtualKeyCode: e.keyCode, modifiers: flags(e), autoRepeat: e.repeat });
  };
  const failed = disconnected || state?.status === "error";
  return <section aria-label="Browser" className="flex h-full min-w-0 flex-col bg-[var(--bg-canvas)]">
    <header className="flex min-h-14 shrink-0 items-center gap-2 border-b border-[var(--border-hairline)] px-3 py-2 md:px-5">
      <SidebarOpenButton />
      <h1 className="text-[16px] font-semibold tracking-tight max-[355px]:hidden">Browser</h1>
      <span className={`ml-auto inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-1 text-[11.5px] font-medium ${control ? "bg-[var(--ok-soft)] text-[var(--ok)]" : state?.handoff ? "bg-[var(--warn-soft)] text-[var(--warn)]" : "bg-[var(--bg-elevated)] text-[var(--text-secondary)]"}`}><span className="size-1.5 rounded-full bg-current" />{status}</span>
      <button className={primary} disabled={busy || !state} onClick={() => void run(() => api.browserControl(control ? "done" : "take"))}>{control ? "Done (hand back)" : "Take control"}</button>
    </header>
    {state?.handoff && <div className="max-h-24 shrink-0 overflow-auto bg-[var(--warn-soft)] px-4 py-2 text-[13px] wrap-anywhere text-[var(--warn)]">{state.handoff.note}</div>}
    {ready && <div className="shrink-0 border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)]">
      <div className="flex items-center gap-1 px-2 pt-1.5 md:px-3">
        <div className="flex min-w-0 gap-1 overflow-x-auto [scrollbar-width:none]">
          {state.tabs.map((tab) => {
            const selected = active === tab, name = tab.url === "about:blank" ? "New tab" : tab.title || tab.url;
            return <div key={tab.id} ref={selected ? activeTab : undefined} className={`flex w-36 shrink-0 items-center rounded-lg pl-2.5 pr-1 md:w-48 ${selected ? "bg-[var(--bg-surface)] shadow-[var(--shadow-card)]" : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"}`}>
              <button disabled={!canDrive} title={name} aria-pressed={selected} className="flex h-9 min-w-0 flex-1 items-center gap-2 text-[12.5px] enabled:cursor-pointer" onClick={() => command({ action: "tab", op: "activate", id: tab.id })}><Globe className="size-3.5 shrink-0 text-[var(--text-muted)]" /><span className="truncate">{name}</span></button>
              {canDrive && <button className={`${iconButton} size-7!`} aria-label={`Close ${name}`} onClick={() => command({ action: "tab", op: "close", id: tab.id })}><X size={14} /></button>}
            </div>;
          })}
        </div>
        <button disabled={!canDrive} className={iconButton} title="New tab" onClick={() => command({ action: "tab", op: "new" })}><Plus size={17} /></button>
      </div>
      <form className="flex items-center gap-0.5 px-2 py-2 md:gap-1 md:px-3" onSubmit={(e) => {
        e.preventDefault();
        if (draft?.trim() && active) command({ action: "navigate", tab: active.id, url: draft });
        setDraft(undefined); canvas.current?.focus();
      }}>
        <button type="button" disabled={!nav} className={iconButton} title="Back" onClick={() => command({ action: "back", tab: active!.id })}><ArrowLeft size={17} /></button>
        <button type="button" disabled={!nav} className={iconButton} title="Forward" onClick={() => command({ action: "forward", tab: active!.id })}><ArrowRight size={17} /></button>
        <button type="button" disabled={!nav} className={iconButton} title="Reload" onClick={() => command({ action: "reload", tab: active!.id })}><RotateCw size={15} /></button>
        <input aria-label="Address" readOnly={!canDrive} className="mx-1 h-9 min-w-0 flex-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-[16px] text-[var(--text-secondary)] md:text-[13px]" value={draft ?? (active?.url === "about:blank" ? "" : active?.url ?? "")} onFocus={(e) => e.target.select()} onChange={(e) => setDraft(e.target.value)} onBlur={() => setDraft(undefined)} onKeyDown={(e) => { if (e.key === "Escape") e.currentTarget.blur(); }} inputMode="url" autoCapitalize="none" spellCheck={false} placeholder="Enter a URL" />
        {canDrive && <button type="button" title="Show keyboard" className={`${iconButton} md:hidden`} onClick={() => keyboard.current?.focus()}><Keyboard size={18} /></button>}
        <button type="button" disabled={!nav} className={iconButton} title={state.mobile ? "Desktop viewport" : "Phone viewport"} onClick={() => command({ action: "viewport", tab: active!.id, mode: state.mobile ? "reset" : "mobile" })}>{state.mobile ? <Monitor size={17} /> : <Smartphone size={17} />}</button>
      </form>
    </div>}
    {error && <div role="alert" className="flex items-center gap-2 bg-[var(--danger-soft)] px-4 py-1 text-[13px] text-[var(--danger)]">{error}<button onClick={() => setError(undefined)} className={`${iconButton} ml-auto`} title="Dismiss"><X size={15} /></button></div>}
    <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-[var(--bg-inset)] p-2 md:p-4" onKeyDown={(e) => key(e, false)} onKeyUp={(e) => key(e, true)} onPaste={(e) => { if (canDrive && live) { e.preventDefault(); send({ type: "text", text: e.clipboardData.getData("text/plain") }); } }}>
      <canvas ref={canvas} aria-label="Live browser" tabIndex={canDrive ? 0 : -1} className={`${live ? "block" : "hidden"} max-h-full max-w-full rounded-md shadow-[var(--shadow-card)] ${canDrive ? "touch-none" : "pointer-events-none"}`} onPointerDown={(e) => pointer(e, "down")} onPointerMove={(e) => pointer(e, "move")} onPointerUp={(e) => pointer(e, "up")} onPointerCancel={(e) => pointer(e, "up")} onContextMenu={(e) => e.preventDefault()} />
      <textarea ref={keyboard} aria-label="Type in browser" tabIndex={-1} disabled={!canDrive} className="pointer-events-none absolute top-0 left-1/2 size-px text-[16px] opacity-0" autoCapitalize="none" autoComplete="off" autoCorrect="off" spellCheck={false} onFocus={(e) => { e.currentTarget.value = " "; }} onCompositionStart={() => { composing.current = shown.current?.key; }} onCompositionEnd={(e) => {
        const started = composing.current;
        composing.current = undefined;
        if (e.data && started === shown.current?.key) send({ type: "text", text: e.data });
        e.currentTarget.value = " ";
      }} onInput={(e) => {
        const native = e.nativeEvent as InputEvent;
        if (native.isComposing) return;
        if (native.inputType === "deleteContentBackward" || native.inputType === "insertLineBreak") {
          const key = native.inputType === "deleteContentBackward" ? { key: "Backspace", windowsVirtualKeyCode: 8 } : { key: "Enter", windowsVirtualKeyCode: 13 };
          send({ type: "keyDown", ...key, text: key.key === "Enter" ? "\r" : undefined });
          send({ type: "keyUp", ...key });
        } else if (native.data) send({ type: "text", text: native.data });
        e.currentTarget.value = " ";
      }} />
      {!live && <div role="status" className="flex max-w-sm flex-col items-center gap-3 text-center text-[13px] text-[var(--text-muted)]">
        {failed ? <><Globe size={24} /><p>{disconnected ? "Connection lost. Reconnecting to Fleet..." : state?.error}</p><button className={primary} onClick={retry}>Retry</button>{control && <button className="cursor-pointer underline" onClick={() => command({ action: "restart" })}>Restart browser</button>}</> : ready && !active ? <><Globe size={24} />No tabs open{control && <button className={primary} onClick={() => command({ action: "tab", op: "new" })}>Open a tab</button>}</> : <><LoaderCircle size={22} className="animate-spin" />{ready ? "Connecting to tab..." : "Starting browser..."}</>}
      </div>}
    </div>
  </section>;
}
