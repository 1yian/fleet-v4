type CaptureOptions = {
  route: string;
  context: AudioContext;
  source: MediaStreamAudioSourceNode;
  signal: AbortSignal;
  onPartial: (text: string) => void;
  onFinal: (text: string) => void;
  onError: (error: Error) => void;
  onStopped: () => void;
};

export async function streamCapture({ route, context, source, signal, onPartial, onFinal, onError, onStopped }: CaptureOptions) {
  if (!context.audioWorklet) throw Error("This browser does not support live dictation. Try a finished-clip mode in Settings > Voice.");
  const url = new URL("/api/voice/stream", location.href);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("route", route);
  const socket = new WebSocket(url);
  const close = () => socket.close();
  signal.addEventListener("abort", close, { once: true });
  let done = false, stopped = false;
  const stopCapture = () => { if (!stopped) { stopped = true; onStopped(); } };
  const ready = new Promise<void>((resolve, reject) => {
    const fail = (error: Error) => { if (!done && !signal.aborted) { reject(error); onError(error); } };
    socket.onclose = () => fail(Error("Live dictation disconnected. Try recording again."));
    socket.onerror = () => fail(Error("Could not connect to live dictation."));
    socket.onmessage = ({ data }) => {
      if (signal.aborted || done) return;
      const message = JSON.parse(data) as { kind: "ready" | "partial" | "stopped" | "final" | "error"; text: string; error: string };
      if (message.kind === "ready") resolve();
      else if (message.kind === "partial") onPartial(message.text);
      else if (message.kind === "stopped") stopCapture();
      else if (message.kind === "error") fail(Error(message.error));
      else { done = true; onFinal(message.text); }
    };
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  const timeout = window.setTimeout(() => onError(Error("The streaming model did not start. Check Settings > Voice.")), 25_000);
  try { await Promise.all([context.audioWorklet.addModule("/voice-pcm.js"), ready]); }
  finally { clearTimeout(timeout); }
  signal.throwIfAborted();
  const node = new AudioWorkletNode(context, "voice-pcm", { channelCount: 1, channelCountMode: "explicit", numberOfOutputs: 0 });
  node.onprocessorerror = () => onError(Error("Live microphone capture failed. Try recording again."));
  node.port.onmessage = ({ data }) => {
    if (signal.aborted || stopped || socket.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount > 32000) { onError(Error("The connection can't keep up with live dictation.")); return; }
    socket.send(data);
    if (data === "stop") stopCapture();
  };
  source.connect(node);
  return () => node.port.postMessage("stop");
}
