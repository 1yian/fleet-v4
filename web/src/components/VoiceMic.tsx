import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { Loader2, Mic, Square, X } from "lucide-react";
import { Button, IconButton } from "./ui";

export const microphoneHelp = "Microphone access requires HTTPS or localhost. Open Fleet using its HTTPS address, for example a Tailscale HTTPS address.";

export type VoicePhase = "idle" | "opening" | "recording" | "holding" | "transcribing" | "awaiting-release";
export type VoiceMicHandle = { send: () => void };

let warmStream: MediaStream | undefined;
const releaseWarm = () => { warmStream?.getTracks().forEach(track => track.stop()); warmStream = undefined; };
const isStandalonePwa = () => {
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  return ios && ((navigator as Navigator & { standalone?: boolean }).standalone === true || window.matchMedia("(display-mode: standalone)").matches);
};
const isWarm = (stream: MediaStream) => stream.getAudioTracks().length > 0 && stream.getTracks().every(track => track.readyState === "live");

type Recording = { control: AbortController; pointer?: number; stop?: () => void; deliver?: () => void; send: boolean };

export function VoiceMic({ onText, onSendText, onPhase, sendControl, label = "Dictate message", route: bound }: {
  onText: (text: string, latency: number) => void; onSendText?: (text: string) => void; onPhase?: (phase: VoicePhase) => void;
  sendControl?: Ref<VoiceMicHandle>; label?: string; route?: string;
}) {
  const [state, setState] = useState<VoicePhase>("idle"), [error, setError] = useState(""), [level, setLevel] = useState(0);
  const session = useRef<Recording | null>(null), suppressClick = useRef(false);
  const phase = (next: VoicePhase) => { setState(next); onPhase?.(next); };
  const cancel = () => { session.current?.control.abort(); session.current = null; phase("idle"); };
  useEffect(() => {
    const hide = () => { cancel(); releaseWarm(); };
    const hidden = () => { if (document.hidden) hide(); };
    window.addEventListener("pagehide", hide);
    document.addEventListener("visibilitychange", hidden);
    return () => { window.removeEventListener("pagehide", hide); document.removeEventListener("visibilitychange", hidden); session.current?.control.abort(); };
  }, [onPhase]);
  useEffect(() => releaseWarm, []);
  const finish = (send: boolean) => {
    const active = session.current;
    if (!active?.stop) return;
    const stop = active.stop;
    active.stop = undefined;
    active.send = send;
    stop();
  };
  useImperativeHandle(sendControl, () => ({ send: () => { if (state === "recording") finish(true); } }));
  async function record(pointer?: number) {
    if (session.current) return;
    setError("");
    if (!window.isSecureContext) { setError(microphoneHelp); return; }
    const control = new AbortController(), active: Recording = { control, pointer, send: false };
    session.current = active; phase("opening");
    const fail = (e: unknown) => { if (!control.signal.aborted) { setError(e instanceof Error ? e.message : String(e)); cancel(); } };
    let stream: MediaStream | undefined, ctx: AudioContext | undefined, recorder: MediaRecorder | undefined, meter: number | undefined, limit: number | undefined;
    const release = () => {
      clearTimeout(limit); clearInterval(meter);
      stream?.getTracks().forEach(track => { if (stream === warmStream) track.enabled = false; else track.stop(); }); stream = undefined;
      if (ctx && ctx.state !== "closed") void ctx.close().catch(() => {});
      ctx = undefined;
    };
    control.signal.addEventListener("abort", () => { if (recorder?.state === "recording") recorder.stop(); release(); }, { once: true });
    try {
      if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) throw Error("This browser does not support microphone recording.");
      let route = bound ?? "";
      if (bound === undefined) {
        const routed = await fetch("/api/voice/route", { signal: control.signal, cache: "no-store" });
        if (!routed.ok) throw Error("Could not read voice settings.");
        route = (await routed.json()).route;
      }
      control.signal.throwIfAborted();
      const keepWarm = isStandalonePwa();
      if (warmStream && !(keepWarm && isWarm(warmStream))) releaseWarm();
      stream = warmStream ?? await navigator.mediaDevices.getUserMedia({ audio: true }).catch(e => {
        if (e instanceof DOMException && e.name === "NotAllowedError") throw Error("Microphone permission was denied. Allow access in your browser and try again.");
        throw e;
      });
      if (keepWarm) warmStream = stream;
      stream.getTracks().forEach(track => { track.enabled = true; });
      if (control.signal.aborted) { release(); return; }
      const rec = recorder = new MediaRecorder(stream), audio = ctx = new AudioContext(), analyser = audio.createAnalyser();
      audio.createMediaStreamSource(stream).connect(analyser); void audio.resume().catch(() => {});
      setLevel(0);
      analyser.fftSize = 256; const points = new Uint8Array(analyser.fftSize);
      meter = window.setInterval(() => { analyser.getByteTimeDomainData(points); setLevel(Math.min(1, Math.max(...points.map(p => Math.abs(p-128))) / 48)); }, 90);
      stream.getAudioTracks().forEach(track => track.addEventListener("ended", () => fail(Error("The microphone disconnected. Try recording again.")), { once: true }));
      const chunks: Blob[] = [];
      rec.ondataavailable = e => chunks.push(e.data);
      rec.onerror = () => fail(Error("Recording failed. Check your microphone and try again."));
      rec.onstop = async () => {
        release(); if (control.signal.aborted) return;
        active.stop = undefined; phase("transcribing");
        const started = performance.now();
        try {
          const res = await fetch("/api/voice/transcribe", { method: "POST", headers: { "x-voice-route": route }, body: new Blob(chunks, { type: rec.mimeType }), signal: control.signal });
          const data = await res.json(); if (!res.ok) throw Error(data.error || "Transcription failed.");
          if (control.signal.aborted) return;
          const latency = performance.now() - started;
          const deliver = () => {
            cancel();
            if (active.send && onSendText) onSendText(data.text);
            else onText(data.text, latency);
          };
          if (active.pointer !== undefined) { active.deliver = deliver; phase("awaiting-release"); }
          else deliver();
        } catch (e) { fail(e); }
      };
      rec.start();
      active.stop = () => { clearTimeout(limit); phase("transcribing"); if (rec.state === "recording") rec.stop(); };
      limit = window.setTimeout(() => finish(false), 120_000);
      phase(pointer === undefined ? "recording" : "holding");
    } catch (e) { fail(e); }
  }
  const recording = state === "recording" || state === "holding";
  const buttonLabel = (state === "holding" || state === "awaiting-release") ? "Release to send" : state === "recording" ? "Stop recording" : state === "opening" ? "Opening microphone" : state === "transcribing" ? "Transcribing" : label;
  return <div className={`flex min-w-0 flex-wrap items-center gap-1 text-[var(--text-secondary)] ${label === "Dictate message" ? "justify-end" : "justify-start"}`}>
    {error && <span role="alert" className="max-w-xs text-xs text-[var(--danger)]">{error}</span>}
    {(state === "holding" || state === "awaiting-release") && <span className="text-xs text-[var(--danger)]">Release to send</span>}
    {recording && <div role="meter" aria-label="Microphone level" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(level * 100)} className="h-1.5 w-10 overflow-hidden rounded-full bg-[var(--bg-elevated)]">
      <div className="h-full origin-left rounded-full bg-[var(--danger)] transition-transform duration-100 motion-reduce:transition-none" style={{ transform: `scaleX(${level})` }} />
    </div>}
    {state === "transcribing" && <span role="status" className="text-xs">Transcribing</span>}
    <Button variant="plain" aria-label={buttonLabel} title={buttonLabel} aria-disabled={state === "opening" || state === "transcribing"}
      onPointerDown={e => {
        if (!e.isPrimary) return;
        suppressClick.current = false;
        if (!onSendText || e.pointerType !== "touch" || state !== "idle") return;
        e.preventDefault(); suppressClick.current = true;
        e.currentTarget.setPointerCapture(e.pointerId); void record(e.pointerId);
      }}
      onPointerUp={e => {
        const active = session.current;
        if (active?.pointer !== e.pointerId) return;
        active.pointer = undefined;
        if (active.stop) finish(true);
        else if (state === "opening") { cancel(); setError("Hold until the microphone starts recording."); }
        else { active.send = true; active.deliver?.(); }
      }}
      onPointerCancel={e => { if (session.current?.pointer === e.pointerId) cancel(); }}
      onLostPointerCapture={e => { if (session.current?.pointer === e.pointerId) cancel(); }}
      onTouchEnd={e => { if (suppressClick.current) e.preventDefault(); }}
      onContextMenu={onSendText ? e => e.preventDefault() : undefined}
      onClick={e => {
        if (e.detail > 0 && suppressClick.current) { suppressClick.current = false; return; }
        if (state === "recording") finish(false);
        else if (state === "idle") void record();
      }}
      className={`fleet-press inline-flex h-11 sm:h-9 items-center justify-center gap-2 rounded-full hover:bg-[var(--bg-hover)] cursor-pointer focus-visible:outline-2 focus-visible:outline-[var(--brand)] ${onSendText ? "touch-none select-none [-webkit-touch-callout:none]" : ""} ${label !== "Dictate message" && state === "idle" ? "px-3 text-sm" : "w-11 sm:w-9"}`}>{recording ? <Square size={16} className="fill-current text-[var(--danger)]" /> : state === "idle" || state === "awaiting-release" ? <Mic size={18} /> : <Loader2 size={16} className="animate-spin" />}{label !== "Dictate message" && state === "idle" && label}</Button>
    {state !== "idle" && <IconButton size="auto" aria-label="Cancel dictation" title="Cancel dictation" className={`fleet-press grid size-11 sm:size-9 place-items-center rounded-full hover:bg-[var(--bg-hover)] cursor-pointer focus-visible:outline-2 focus-visible:outline-[var(--brand)] ${onSendText ? "order-first" : ""}`} onClick={cancel}><X size={16} /></IconButton>}
  </div>;
}
