import type { ServerWebSocket } from "bun";
import { z } from "zod";

const event = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("ready") }),
  z.object({ kind: z.literal("partial"), text: z.string() }),
  z.object({ kind: z.literal("final"), text: z.string() }),
]);

const frameBytes = 3200;
const maxFrames = 1200;
const recognizerTimeoutMs = 160_000;

export type VoiceSocket = { start: (socket: ServerWebSocket<VoiceSocket>) => void; input?: (frame: string | Buffer) => void; stop?: () => void };

export function streamVoice(socket: ServerWebSocket<VoiceSocket>, argv: string[], frame: string, released: () => void, scrub: (text: string) => string) {
  const proc = Bun.spawn(argv, { stdin: "pipe", stdout: "pipe", stderr: "pipe", timeout: recognizerTimeoutMs });
  const stderr = new Response(proc.stderr).text();
  let phase: "loading" | "recording" | "finishing" | "closed" = "loading", frames = 0;
  const finish = (error?: string) => {
    if (phase === "closed") return;
    phase = "closed";
    if (error) socket.send(JSON.stringify({ kind: "error", error }));
    socket.close();
    proc.kill();
  };
  const closed = () => phase === "closed";
  socket.data.stop = () => finish();
  socket.data.input = message => {
    if (phase === "closed" || phase === "finishing") return;
    try {
      if (phase !== "recording" || (message !== "stop" && (typeof message === "string" || message.length !== frameBytes))) {
        finish("Invalid streaming audio. Try recording again."); return;
      }
      if (message !== "stop") {
        proc.stdin.write(message);
        proc.stdin.flush();
        frames++;
      }
      if (message === "stop" || frames === maxFrames) {
        phase = "finishing";
        proc.stdin.end();
        socket.send(JSON.stringify({ kind: "stopped" }));
      }
    } catch { finish("Lost the streaming recognizer. Try recording again."); }
  };
  void (async () => {
    try {
      let pending = "", started = false;
      const reader = proc.stdout.pipeThrough(new TextDecoderStream()).getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        pending += value;
        let end: number;
        while ((end = pending.indexOf("\n")) !== -1) {
          const line = pending.slice(0, end).trim(); pending = pending.slice(end + 1);
          if (!started) { started = line === frame; continue; }
          const result = event.parse(JSON.parse(line));
          if (closed()) continue;
          if (result.kind === "ready") phase = "recording";
          if (result.kind === "final" && !result.text) { finish("No speech detected. Try recording again."); continue; }
          socket.send(JSON.stringify(result));
          if (result.kind === "final") finish();
        }
      }
      const detail = scrub((await stderr).trim().split("\n").at(-1)?.slice(0, 220) ?? "");
      finish(detail || "The streaming recognizer stopped. Check the model in Settings > Voice.");
    } catch { finish("The streaming recognizer failed. Try recording again."); }
    finally { await proc.exited; released(); }
  })();
}
