import { useEffect, useRef, useState } from "react";
import { Loader2, Mic, Square, X } from "lucide-react";

export const microphoneHelp = "Microphone access requires HTTPS or localhost. Open Fleet using its HTTPS address, for example a Tailscale HTTPS address.";

export function VoiceMic({ onText, label = "Dictate message", route: bound }: { onText: (text: string, latency: number) => void; label?: string; route?: string }) {
  const [state, setState] = useState<"idle" | "opening" | "recording" | "transcribing">("idle"), [error, setError] = useState(""), [level, setLevel] = useState(0);
  const session = useRef<AbortController | null>(null), recorder = useRef<MediaRecorder | null>(null);
  useEffect(() => () => session.current?.abort(), []);
  const cancel = () => { session.current?.abort(); session.current = null; setState("idle"); };
  async function record() {
    if (session.current) return;
    setError("");
    if (!window.isSecureContext) { setError(microphoneHelp); return; }
    const control = new AbortController(); session.current = control; setState("opening");
    let release = () => {};
    let route = "";
    const fail = (e: unknown) => { if (!control.signal.aborted) { setError(e instanceof Error ? e.message : String(e)); cancel(); } };
    try {
      if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) throw Error("This browser does not support microphone recording.");
      if (bound === undefined) {
        const routed = await fetch("/api/voice/route", { signal: control.signal });
        if (!routed.ok) throw Error("Could not read voice settings.");
        route = (await routed.json()).route;
      } else route = bound;
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      release = () => stream.getTracks().forEach(t => t.stop());
      if (control.signal.aborted) { release(); return; }
      const rec = new MediaRecorder(stream), ctx = new AudioContext(), analyser = ctx.createAnalyser(); ctx.createMediaStreamSource(stream).connect(analyser);
      void ctx.resume().catch(() => {});
      setLevel(0);
      analyser.fftSize = 256; const points = new Uint8Array(analyser.fftSize);
      const timer = window.setInterval(() => { analyser.getByteTimeDomainData(points); setLevel(Math.min(1, Math.max(...points.map(p => Math.abs(p-128))) / 48)); }, 90);
      const limit = window.setTimeout(() => { if (rec.state === "recording") rec.stop(); }, 120_000);
      release = () => { clearTimeout(limit); clearInterval(timer); if (rec.state === "recording") rec.stop(); stream.getTracks().forEach(t => t.stop()); if (ctx.state !== "closed") void ctx.close(); };
      control.signal.addEventListener("abort", release, { once: true });
      const chunks: Blob[] = []; rec.ondataavailable = e => chunks.push(e.data); rec.onerror = () => fail(Error("Recording failed. Check your microphone and try again."));
      rec.onstop = async () => {
        control.signal.removeEventListener("abort", release); release(); if (control.signal.aborted) return;
        const started = performance.now();
        setState("transcribing");
        try {
          const res = await fetch("/api/voice/transcribe", { method: "POST", headers: { "x-voice-route": route }, body: new Blob(chunks, { type: rec.mimeType }), signal: control.signal });
          const data = await res.json(); if (!res.ok) throw Error(data.error || "Transcription failed.");
          if (!control.signal.aborted) { onText(data.text, performance.now()-started); session.current = null; setState("idle"); }
        } catch (e) { fail(e); }
      };
      recorder.current = rec; rec.start(); setState("recording");
    } catch (e) {
      release();
      fail(e instanceof DOMException && e.name === "NotAllowedError" ? Error("Microphone permission was denied. Allow access in your browser and try again.") : e);
    }
  }
  const buttonLabel = state === "recording" ? "Stop recording" : state === "opening" ? "Opening microphone" : state === "transcribing" ? "Transcribing" : label;
  return <div className={`flex min-w-0 flex-wrap items-center gap-1 text-[var(--text-secondary)] ${label === "Dictate message" ? "justify-end" : "justify-start"}`}>
    {error && <span role="alert" className="max-w-xs text-xs text-[var(--danger)]">{error}</span>}
    {state === "recording" && <div role="meter" aria-label="Microphone level" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(level * 100)} className="h-1.5 w-10 overflow-hidden rounded-full bg-[var(--bg-elevated)]">
      <div className="h-full origin-left rounded-full bg-[var(--danger)] transition-transform duration-100 motion-reduce:transition-none" style={{ transform: `scaleX(${level})` }} />
    </div>}
    {state === "transcribing" && <span role="status" className="text-xs">Transcribing</span>}
    <button type="button" aria-label={buttonLabel} title={buttonLabel} disabled={state === "opening" || state === "transcribing"} onClick={() => state === "recording" ? recorder.current?.stop() : void record()} className={`fleet-press inline-flex h-11 sm:h-9 items-center justify-center gap-2 rounded-full hover:bg-[var(--bg-hover)] cursor-pointer focus-visible:outline-2 focus-visible:outline-[var(--brand)] ${label !== "Dictate message" && state === "idle" ? "px-3 text-sm" : "w-11 sm:w-9"}`}>{state === "recording" ? <Square size={16} className="fill-current text-[var(--danger)]" /> : state === "idle" ? <Mic size={18} /> : <Loader2 size={16} className="animate-spin" />}{label !== "Dictate message" && state === "idle" && label}</button>
    {state !== "idle" && <button aria-label="Cancel dictation" title="Cancel dictation" type="button" className="fleet-press grid size-11 sm:size-9 place-items-center rounded-full hover:bg-[var(--bg-hover)] cursor-pointer focus-visible:outline-2 focus-visible:outline-[var(--brand)]" onClick={cancel}><X size={16} /></button>}
  </div>;
}
