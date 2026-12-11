import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { Loader2, Mic, Square, X } from "lucide-react";
import { streamCapture } from "../voiceCapture.ts";

type VoiceRoute = { route: string; streaming: boolean };

export const microphoneHelp = "Microphone access requires HTTPS or localhost. Open Fleet using its HTTPS address, for example a Tailscale HTTPS address.";

export type VoicePhase = "idle" | "opening" | "recording" | "holding" | "transcribing";
export type VoiceMicHandle = { send: () => void };

export function VoiceMic({ onText, onSendText, onPhase, onPreview, sendControl, label = "Dictate message", route: bound }: {
  onText: (text: string, latency: number) => void; onSendText?: (text: string) => void; onPhase?: (phase: VoicePhase) => void;
  onPreview?: (text: string | undefined) => void; sendControl?: Ref<VoiceMicHandle>; label?: string; route?: VoiceRoute;
}) {
  const [state, setState] = useState<VoicePhase>("idle"), [error, setError] = useState(""), [level, setLevel] = useState(0);
  const session = useRef<AbortController | null>(null), stop = useRef<() => void>(undefined);
  const held = useRef<number | undefined>(undefined), suppressClick = useRef(false), sendRequested = useRef(false);
  const phase = (next: VoicePhase) => { setState(next); onPhase?.(next); };
  const cancel = () => {
    session.current?.abort(); session.current = null; stop.current = undefined;
    held.current = undefined; sendRequested.current = false; onPreview?.(undefined); phase("idle");
  };
  useEffect(() => {
    window.addEventListener("pagehide", cancel);
    return () => { window.removeEventListener("pagehide", cancel); session.current?.abort(); };
  }, [onPreview, onPhase]);
  const finish = (send: boolean) => {
    if (!stop.current) {
      if (session.current) { cancel(); setError("Hold until the microphone starts recording."); }
      return;
    }
    const end = stop.current; stop.current = undefined; sendRequested.current = send; end();
  };
  useImperativeHandle(sendControl, () => ({ send: () => { if (state === "recording") finish(true); } }));
  async function record() {
    if (session.current) return;
    setError("");
    if (!window.isSecureContext) { setError(microphoneHelp); return; }
    const control = new AbortController(); session.current = control; phase("opening");
    const complete = (text: string, latency: number) => {
      const send = sendRequested.current;
      cancel();
      if (send && onSendText) onSendText(text);
      else onText(text, latency);
    };
    const capturing = () => phase(held.current === undefined ? "recording" : "holding");
    let release = () => {};
    let route: VoiceRoute;
    const fail = (e: unknown) => { if (!control.signal.aborted) { setError(e instanceof Error ? e.message : String(e)); cancel(); } };
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw Error("This browser does not support microphone recording.");
      const ctx = new AudioContext();
      const resumed = ctx.resume().catch(() => {});
      let stream: MediaStream | undefined, rec: MediaRecorder | undefined, meter: number | undefined, limit: number | undefined, finalLimit: number | undefined;
      release = () => {
        clearTimeout(limit); clearInterval(meter);
        if (rec?.state === "recording") rec.stop();
        stream?.getTracks().forEach(t => t.stop());
        stream = undefined;
        if (ctx.state !== "closed") void ctx.close().catch(() => {});
      };
      control.signal.addEventListener("abort", () => { clearTimeout(finalLimit); release(); }, { once: true });
      if (bound === undefined) {
        const routed = await fetch("/api/voice/route", { signal: control.signal, cache: "no-store" });
        if (!routed.ok) throw Error("Could not read voice settings.");
        route = await routed.json();
      } else route = bound;
      if (route.streaming) onPreview?.("");
      if (!route.streaming && !window.MediaRecorder) throw Error("This browser does not support microphone recording.");
      control.signal.throwIfAborted();
      stream = await navigator.mediaDevices.getUserMedia({ audio: true }).catch(e => {
        if (e instanceof DOMException && e.name === "NotAllowedError") throw Error("Microphone permission was denied. Allow access in your browser and try again.");
        throw e;
      });
      if (control.signal.aborted) { release(); return; }
      const source = ctx.createMediaStreamSource(stream), analyser = ctx.createAnalyser(); source.connect(analyser);
      setLevel(0);
      analyser.fftSize = 256; const points = new Uint8Array(analyser.fftSize);
      meter = window.setInterval(() => { analyser.getByteTimeDomainData(points); setLevel(Math.min(1, Math.max(...points.map(p => Math.abs(p-128))) / 48)); }, 90);
      stream.getAudioTracks().forEach(track => track.addEventListener("ended", () => fail(Error("The microphone disconnected. Try recording again.")), { once: true }));
      if (route.streaming) {
        let stoppedAt: number | undefined;
        const settling = () => {
          if (stoppedAt !== undefined) return;
          stoppedAt = performance.now(); stop.current = undefined; phase("transcribing");
          finalLimit = window.setTimeout(() => fail(Error("The live transcript did not finish. Try recording again.")), 10_000);
        };
        void resumed.then(() => { if (!control.signal.aborted && ctx.state !== "running") fail(Error("The microphone could not start. Try recording again.")); });
        const flush = await streamCapture({ route: route.route, context: ctx, source, signal: control.signal,
          onPartial: text => onPreview?.(text), onError: fail, onStopped: () => { settling(); release(); },
          onFinal: text => complete(text, stoppedAt === undefined ? 0 : performance.now() - stoppedAt),
        });
        stop.current = () => { settling(); flush(); };
        limit = window.setTimeout(() => finish(false), 120_000);
        capturing(); return;
      }
      const recorder = rec = new MediaRecorder(stream);
      stop.current = () => { if (recorder.state === "recording") { phase("transcribing"); recorder.stop(); } };
      limit = window.setTimeout(() => finish(false), 120_000);
      const chunks: Blob[] = []; rec.ondataavailable = e => chunks.push(e.data); rec.onerror = () => fail(Error("Recording failed. Check your microphone and try again."));
      rec.onstop = async () => {
        control.signal.removeEventListener("abort", release); release(); if (control.signal.aborted) return;
        const started = performance.now();
        phase("transcribing");
        try {
          const res = await fetch("/api/voice/transcribe", { method: "POST", headers: { "x-voice-route": route.route }, body: new Blob(chunks, { type: recorder.mimeType }), signal: control.signal });
          const data = await res.json(); if (!res.ok) throw Error(data.error || "Transcription failed.");
          if (!control.signal.aborted) complete(data.text, performance.now() - started);
        } catch (e) { fail(e); }
      };
      recorder.start(); capturing();
    } catch (e) {
      release();
      fail(e);
    }
  }
  const recording = state === "recording" || state === "holding";
  const buttonLabel = state === "holding" ? "Release to send" : state === "recording" ? "Stop recording" : state === "opening" ? "Opening microphone" : state === "transcribing" ? "Transcribing" : label;
  return <div className={`flex min-w-0 flex-wrap items-center gap-1 text-[var(--text-secondary)] ${label === "Dictate message" ? "justify-end" : "justify-start"}`}>
    {error && <span role="alert" className="max-w-xs text-xs text-[var(--danger)]">{error}</span>}
    {state === "holding" && <span className="text-xs text-[var(--danger)]">Release to send</span>}
    {recording && <div role="meter" aria-label="Microphone level" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(level * 100)} className="h-1.5 w-10 overflow-hidden rounded-full bg-[var(--bg-elevated)]">
      <div className="h-full origin-left rounded-full bg-[var(--danger)] transition-transform duration-100 motion-reduce:transition-none" style={{ transform: `scaleX(${level})` }} />
    </div>}
    {state === "transcribing" && <span role="status" className="text-xs">Transcribing</span>}
    <button type="button" aria-label={buttonLabel} title={buttonLabel} aria-disabled={state === "opening" || state === "transcribing"}
      onPointerDown={e => {
        if (!e.isPrimary) return;
        suppressClick.current = false;
        if (!onSendText || e.pointerType !== "touch" || state !== "idle") return;
        e.preventDefault(); suppressClick.current = true; held.current = e.pointerId;
        e.currentTarget.setPointerCapture(e.pointerId); void record();
      }}
      onPointerUp={e => { if (held.current === e.pointerId) { held.current = undefined; if (state === "opening" || state === "holding") finish(true); } }}
      onPointerCancel={e => { if (held.current === e.pointerId) cancel(); }}
      onLostPointerCapture={e => { if (held.current === e.pointerId) cancel(); }}
      onContextMenu={onSendText ? e => e.preventDefault() : undefined}
      onClick={e => {
        if (e.detail > 0 && suppressClick.current) { suppressClick.current = false; return; }
        if (state === "recording") finish(false);
        else if (state === "idle") void record();
      }}
      className={`fleet-press inline-flex h-11 sm:h-9 items-center justify-center gap-2 rounded-full hover:bg-[var(--bg-hover)] cursor-pointer focus-visible:outline-2 focus-visible:outline-[var(--brand)] ${onSendText ? "touch-none select-none [-webkit-touch-callout:none]" : ""} ${label !== "Dictate message" && state === "idle" ? "px-3 text-sm" : "w-11 sm:w-9"}`}>{recording ? <Square size={16} className="fill-current text-[var(--danger)]" /> : state === "idle" ? <Mic size={18} /> : <Loader2 size={16} className="animate-spin" />}{label !== "Dictate message" && state === "idle" && label}</button>
    {state !== "idle" && <button aria-label="Cancel dictation" title="Cancel dictation" type="button" className="fleet-press grid size-11 sm:size-9 place-items-center rounded-full hover:bg-[var(--bg-hover)] cursor-pointer focus-visible:outline-2 focus-visible:outline-[var(--brand)]" onClick={cancel}><X size={16} /></button>}
  </div>;
}
